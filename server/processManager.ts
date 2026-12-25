import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  EnvVarEntry,
  FastApiInstance,
  FastApiLogEntry,
  FastApiState,
  ServerEvent,
  ServiceRecord,
  ServiceState,
} from '../src/shared/types.ts';
import {
  generateId,
  isValidAsgiModule,
  isValidEnvKey,
  isValidSlug,
  isValidSystemdUnit,
  isValidVenvName,
  resolveConfinedPath,
} from './security.ts';
import type { StoredFastApiDef, StoredServiceDef, StateStore } from './store.ts';
import type { TelemetryCollector } from './telemetry.ts';
import type { TelegramNotifier } from './telegram.ts';

const execFileAsync = promisify(execFile);
const MAX_LOGS_PER_APP = 300;

interface RuntimeHandle {
  process: ChildProcess | null;
  state: FastApiState;
  startedAt: string | null;
  lastError: string | null;
  logs: FastApiLogEntry[];
}

export class ProcessManager {
  private store: StateStore;
  private telemetry: TelemetryCollector;
  private telegram: TelegramNotifier;
  private fastapiBaseDir: string;
  private runtimes = new Map<string, RuntimeHandle>();
  private onEvent: (evt: ServerEvent) => void;
  private onServicesChange: () => void;
  private onFastApiChange: () => void;

  constructor(
    store: StateStore,
    telemetry: TelemetryCollector,
    telegram: TelegramNotifier,
    fastapiBaseDir: string,
    callbacks: {
      onEvent: (evt: ServerEvent) => void;
      onServicesChange: () => void;
      onFastApiChange: () => void;
    }
  ) {
    this.store = store;
    this.telemetry = telemetry;
    this.telegram = telegram;
    this.fastapiBaseDir = path.resolve(fastapiBaseDir);
    this.onEvent = callbacks.onEvent;
    this.onServicesChange = callbacks.onServicesChange;
    this.onFastApiChange = callbacks.onFastApiChange;

    if (!fs.existsSync(this.fastapiBaseDir)) {
      fs.mkdirSync(this.fastapiBaseDir, { recursive: true });
    }
  }

  getBaseDir(): string {
    return this.fastapiBaseDir;
  }

  private getRuntime(id: string): RuntimeHandle {
    let rt = this.runtimes.get(id);
    if (!rt) {
      rt = {
        process: null,
        state: 'stopped',
        startedAt: null,
        lastError: null,
        logs: [],
      };
      this.runtimes.set(id, rt);
    }
    return rt;
  }

  private appendLog(id: string, stream: FastApiLogEntry['stream'], message: string): void {
    const clean = message.replace(/\r/g, '').trimEnd();
    if (!clean) return;
    const rt = this.getRuntime(id);
    for (const line of clean.split('\n')) {
      if (!line) continue;
      rt.logs.push({
        timestamp: new Date().toISOString(),
        stream,
        message: line.slice(0, 600),
      });
    }
    if (rt.logs.length > MAX_LOGS_PER_APP) {
      rt.logs.splice(0, rt.logs.length - MAX_LOGS_PER_APP);
    }
  }

  private checkTcpPort(port: number, host = '127.0.0.1', timeoutMs = 450): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = new net.Socket();
      let settled = false;
      const done = (result: boolean) => {
        if (settled) return;
        settled = true;
        socket.destroy();
        resolve(result);
      };
      socket.setTimeout(timeoutMs);
      socket.once('connect', () => done(true));
      socket.once('timeout', () => done(false));
      socket.once('error', () => done(false));
      socket.connect(port, host);
    });
  }

  private async probeService(def: StoredServiceDef): Promise<ServiceRecord> {
    const nowIso = new Date().toISOString();
    const caps = this.telemetry.getCapabilities();
    let state: ServiceState = 'unavailable';
    let stateDetail = 'systemd no disponible en este entorno';
    let pid: number | null = null;
    let memoryBytes: number | null = null;

    if (def.kind === 'internal') {
      state = 'active';
      stateDetail = 'Activo en ejecución';
      pid = process.pid;
      memoryBytes = process.memoryUsage().rss;
    } else if (def.kind === 'tcp' && def.port) {
      const open = await this.checkTcpPort(def.port);
      state = open ? 'active' : 'inactive';
      stateDetail = open
        ? `Puerto local ${def.port} aceptando conexiones`
        : `Puerto local ${def.port} sin respuesta`;
    } else if (def.kind === 'systemd') {
      if (caps.systemctlAvailable && isValidSystemdUnit(def.unitName)) {
        try {
          const { stdout } = await execFileAsync('systemctl', ['is-active', def.unitName], {
            timeout: 2500,
          });
          const status = stdout.trim();
          if (status === 'active') {
            state = 'active';
            stateDetail = 'activo (systemd)';
            try {
              const show = await execFileAsync(
                'systemctl',
                ['show', '--property=MainPID,MemoryCurrent', '--value', def.unitName],
                { timeout: 2000 }
              );
              const lines = show.stdout.trim().split('\n');
              const parsedPid = Number(lines[0]);
              const parsedMem = Number(lines[1]);
              if (parsedPid > 0) pid = parsedPid;
              if (parsedMem > 0 && Number.isFinite(parsedMem)) memoryBytes = parsedMem;
            } catch {
              // Optional metadata
            }
          } else if (status === 'failed') {
            state = 'failed';
            stateDetail = 'falló en systemd';
          } else {
            state = 'inactive';
            stateDetail = `${status || 'inactivo'} (systemd)`;
          }
        } catch (err) {
          const out =
            err && typeof err === 'object' && 'stdout' in err
              ? String((err as { stdout: unknown }).stdout).trim()
              : '';
          if (out === 'failed') {
            state = 'failed';
            stateDetail = 'falló en systemd';
          } else if (out === 'inactive' || out === 'unknown') {
            state = 'inactive';
            stateDetail = `${out} (systemd)`;
          } else {
            state = 'unavailable';
            stateDetail = 'unidad no instalada o sin permisos';
          }
        }
      } else if (def.port) {
        const open = await this.checkTcpPort(def.port);
        if (open) {
          state = 'active';
          stateDetail = `Puerto ${def.port} activo (sin systemd)`;
        } else {
          state = 'unavailable';
          stateDetail = `Sin systemd · puerto ${def.port} cerrado`;
        }
      }
    }

    return {
      id: def.id,
      name: def.name,
      unitName: def.unitName,
      description: def.description,
      kind: def.kind,
      port: def.port,
      state,
      stateDetail,
      pid,
      memoryBytes,
      lastCheckedAt: nowIso,
      lastActionAt: def.lastActionAt,
      restartCount: def.restartCount,
    };
  }

  async listServices(): Promise<ServiceRecord[]> {
    const defs = this.store.getData().services;
    return Promise.all(defs.map((d) => this.probeService(d)));
  }

  addService(input: {
    name: string;
    unitName: string;
    description?: string;
    kind: 'systemd' | 'tcp';
    port?: number;
  }): StoredServiceDef {
    const name = input.name.trim();
    const unitName = input.unitName.trim();
    if (!name || name.length > 60) {
      throw new Error('El nombre del servicio debe tener entre 1 y 60 caracteres.');
    }
    if (!isValidSystemdUnit(unitName)) {
      throw new Error('El identificador de unidad contiene caracteres no permitidos.');
    }
    if (input.kind === 'tcp') {
      if (!input.port || input.port < 1 || input.port > 65535) {
        throw new Error('Los servicios de verificación TCP requieren un puerto válido (1-65535).');
      }
    }
    const def: StoredServiceDef = {
      id: generateId('svc'),
      name,
      unitName,
      description: (input.description || '').trim().slice(0, 180) || 'Servicio registrado manualmente.',
      kind: input.kind,
      port: input.port ? Math.floor(input.port) : undefined,
      restartCount: 0,
      lastActionAt: null,
    };
    this.store.getData().services.push(def);
    this.store.save();
    this.onServicesChange();
    return def;
  }

  deleteService(id: string): boolean {
    const list = this.store.getData().services;
    const idx = list.findIndex((s) => s.id === id);
    if (idx === -1) return false;
    if (list[idx].kind === 'internal') {
      throw new Error('El servicio principal del panel no puede eliminarse.');
    }
    list.splice(idx, 1);
    this.store.save();
    this.onServicesChange();
    return true;
  }

  async controlService(
    id: string,
    action: 'start' | 'stop' | 'restart',
    actor: string,
    actorRole: string
  ): Promise<{ ok: boolean; message: string; service?: ServiceRecord }> {
    const def = this.store.getData().services.find((s) => s.id === id);
    if (!def) {
      return { ok: false, message: 'Servicio no encontrado.' };
    }

    const nowIso = new Date().toISOString();

    if (def.kind === 'internal') {
      if (action === 'stop') {
        return {
          ok: false,
          message: 'No es posible detener el propio panel web desde esta interfaz.',
        };
      }
      // Refresh metrics cache and record soft reload action
      def.lastActionAt = nowIso;
      def.restartCount += 1;
      this.store.save();
      this.telemetry.sample();
      const evt = this.store.addEvent(
        'info',
        'servicios',
        actor,
        actorRole,
        `Reinicio lógico de ${def.name}`,
        'Se refrescó el estado del colector de métricas y el caché de servicios.'
      );
      this.onEvent(evt);
      this.onServicesChange();
      this.telegram.notifyEvent(
        'service',
        `Servicio actualizado: ${def.name}`,
        `Acción: ${action} · Actor: ${actor} (${actorRole})`
      );
      return {
        ok: true,
        message: 'Recolección y estado de Panel Ánodo reiniciados correctamente.',
        service: await this.probeService(def),
      };
    }

    if (def.kind === 'tcp') {
      def.lastActionAt = nowIso;
      this.store.save();
      const probed = await this.probeService(def);
      const evt = this.store.addEvent(
        'info',
        'servicios',
        actor,
        actorRole,
        `Verificación TCP en ${def.name}`,
        probed.stateDetail
      );
      this.onEvent(evt);
      this.onServicesChange();
      return {
        ok: true,
        message: `Comprobación completada: ${probed.stateDetail}.`,
        service: probed,
      };
    }

    const caps = this.telemetry.getCapabilities();
    if (!caps.systemctlAvailable) {
      const evt = this.store.addEvent(
        'warning',
        'servicios',
        actor,
        actorRole,
        `Control ${action} omitido en ${def.unitName}`,
        'Este entorno no cuenta con systemctl. Despliega el panel en un servidor Linux con systemd para ejecutar reinicios remotos.'
      );
      this.onEvent(evt);
      return {
        ok: false,
        message:
          'systemctl no está disponible en este entorno contenedor. Los servicios systemd se controlan automáticamente al desplegar en un host Linux.',
        service: await this.probeService(def),
      };
    }

    if (!isValidSystemdUnit(def.unitName)) {
      return { ok: false, message: 'Nombre de unidad systemd inválido.' };
    }

    try {
      await execFileAsync('systemctl', [action, def.unitName], { timeout: 15000 });
      def.lastActionAt = nowIso;
      if (action === 'restart') def.restartCount += 1;
      this.store.save();
      const evt = this.store.addEvent(
        'info',
        'servicios',
        actor,
        actorRole,
        `Servicio ${def.unitName}: ${action}`,
        `Acción ejecutada mediante systemctl por ${actor}.`
      );
      this.onEvent(evt);
      this.onServicesChange();
      this.telegram.notifyEvent(
        'service',
        `Servicio ${def.name}: ${action}`,
        `Unidad: ${def.unitName} · Ejecutado por ${actor} (${actorRole})`
      );
      return {
        ok: true,
        message: `Acción "${action}" ejecutada en ${def.name}.`,
        service: await this.probeService(def),
      };
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Error ejecutando systemctl';
      const evt = this.store.addEvent(
        'error',
        'servicios',
        actor,
        actorRole,
        `Fallo al ejecutar ${action} en ${def.unitName}`,
        detail.slice(0, 300)
      );
      this.onEvent(evt);
      this.telegram.notifyEvent(
        'service',
        `Fallo de servicio: ${def.name}`,
        `Acción: ${action} · ${detail.slice(0, 200)}`
      );
      return {
        ok: false,
        message: `No se pudo ejecutar "${action}" en ${def.name}: verifica permisos del usuario del servicio para systemctl.`,
        service: await this.probeService(def),
      };
    }
  }

  private getVenvBins(venvPath: string): { python: string; pip: string; uvicorn: string } {
    return {
      python: path.join(venvPath, 'bin', 'python'),
      pip: path.join(venvPath, 'bin', 'pip'),
      uvicorn: path.join(venvPath, 'bin', 'uvicorn'),
    };
  }

  private buildFastApiView(def: StoredFastApiDef): FastApiInstance {
    const rt = this.getRuntime(def.id);
    const bins = this.getVenvBins(def.venvPath);
    const pythonReady = fs.existsSync(bins.python);
    const uvicornReady = fs.existsSync(bins.uvicorn);
    const moduleFile = def.modulePath.split(':')[0].replace(/\./g, path.sep) + '.py';
    const hasMainFile = fs.existsSync(path.join(def.projectDir, moduleFile));
    const pid = rt.process && !rt.process.killed && rt.process.exitCode === null ? rt.process.pid ?? null : null;
    const memoryBytes = pid ? this.telemetry.readProcessMemoryBytes(pid) : null;

    return this.store.getPublicFastApiInstance(def, {
      state: rt.state,
      pid,
      cpuPercent: null,
      memoryBytes,
      pythonReady,
      uvicornReady,
      hasMainFile,
      startedAt: rt.startedAt,
      lastError: rt.lastError,
    });
  }

  listFastApiApps(): FastApiInstance[] {
    return this.store.getData().fastapiApps.map((def) => this.buildFastApiView(def));
  }

  getFastApiLogs(id: string): FastApiLogEntry[] {
    return [...this.getRuntime(id).logs];
  }

  createFastApiApp(input: {
    name: string;
    slug: string;
    modulePath?: string;
    venvName?: string;
    host?: string;
    port: number;
    workers?: number;
    description?: string;
    envVars?: EnvVarEntry[];
    scaffoldSample?: boolean;
  }): FastApiInstance {
    const name = input.name.trim();
    const slug = input.slug.trim().toLowerCase();
    const modulePath = (input.modulePath || 'main:app').trim();
    const venvName = (input.venvName || '.venv').trim();
    const host = input.host === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1';
    const port = Math.floor(Number(input.port));
    const workers = Math.min(8, Math.max(1, Math.floor(Number(input.workers || 1))));

    if (!name || name.length > 60) {
      throw new Error('El nombre debe tener entre 1 y 60 caracteres.');
    }
    if (!isValidSlug(slug)) {
      throw new Error('La carpeta del proyecto solo puede contener letras, números, guiones y guion bajo.');
    }
    if (!isValidAsgiModule(modulePath)) {
      throw new Error('El módulo ASGI debe tener el formato archivo:objeto (ejemplo: main:app).');
    }
    if (!isValidVenvName(venvName)) {
      throw new Error('Nombre de entorno virtual inválido (ejemplo: .venv o venv).');
    }
    if (!Number.isFinite(port) || port < 1024 || port > 65535 || port === 3000) {
      throw new Error('El puerto debe estar entre 1024 y 65535 (distinto de 3000).');
    }

    const apps = this.store.getData().fastapiApps;
    if (apps.some((a) => a.slug === slug)) {
      throw new Error(`Ya existe un backend configurado en la carpeta "${slug}".`);
    }
    if (apps.some((a) => a.port === port)) {
      throw new Error(`El puerto ${port} ya está asignado a otro backend FastAPI.`);
    }

    const projectDir = resolveConfinedPath(this.fastapiBaseDir, slug);
    if (!projectDir) {
      throw new Error('Ruta de proyecto fuera del directorio permitido.');
    }
    const venvPath = resolveConfinedPath(projectDir, venvName);
    if (!venvPath) {
      throw new Error('Ruta de entorno virtual fuera del proyecto.');
    }

    const cleanEnvVars: EnvVarEntry[] = [];
    if (Array.isArray(input.envVars)) {
      for (const entry of input.envVars.slice(0, 30)) {
        const key = String(entry.key || '').trim();
        if (!key) continue;
        if (!isValidEnvKey(key)) {
          throw new Error(`Variable de entorno inválida: "${key}". Usa MAYÚSCULAS y guion bajo.`);
        }
        cleanEnvVars.push({
          key,
          value: String(entry.value ?? ''),
          secret: Boolean(entry.secret),
        });
      }
    }

    fs.mkdirSync(projectDir, { recursive: true });

    if (input.scaffoldSample !== false) {
      this.writeSampleFastApiFiles(projectDir, modulePath, name);
    }

    const now = new Date().toISOString();
    const def: StoredFastApiDef = {
      id: generateId('api'),
      name,
      slug,
      projectDir,
      modulePath,
      venvName,
      venvPath,
      host,
      port,
      workers,
      description: (input.description || '').trim().slice(0, 200),
      envVars: cleanEnvVars,
      restartCount: 0,
      createdAt: now,
      updatedAt: now,
    };

    apps.push(def);
    this.store.save();
    this.appendLog(def.id, 'system', `Backend "${def.name}" registrado en ${def.projectDir}`);
    this.onFastApiChange();
    return this.buildFastApiView(def);
  }

  private writeSampleFastApiFiles(projectDir: string, modulePath: string, appName: string): void {
    const [modPart, appVar] = modulePath.split(':');
    const relFile = modPart.replace(/\./g, path.sep) + '.py';
    const targetFile = resolveConfinedPath(projectDir, relFile);
    if (!targetFile) return;

    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    if (!fs.existsSync(targetFile)) {
      const safeTitle = appName.replace(/["'\\]/g, '');
      const content = `import os
import time
from fastapi import FastAPI

${appVar} = FastAPI(title="${safeTitle}", version="1.0.0")
STARTED_AT = time.time()


@${appVar}.get("/")
def read_root():
    return {
        "service": "${safeTitle}",
        "status": "ok",
        "uptime_seconds": round(time.time() - STARTED_AT, 2),
        "pid": os.getpid(),
    }


@${appVar}.get("/health")
def health_check():
    return {"healthy": True}
`;
      fs.writeFileSync(targetFile, content, 'utf8');
    }

    const reqFile = path.join(projectDir, 'requirements.txt');
    if (!fs.existsSync(reqFile)) {
      fs.writeFileSync(reqFile, 'fastapi>=0.115.0\nuvicorn[standard]>=0.30.0\n', 'utf8');
    }
  }

  updateFastApiApp(
    id: string,
    patch: {
      name?: string;
      modulePath?: string;
      venvName?: string;
      host?: string;
      port?: number;
      workers?: number;
      description?: string;
      envVars?: EnvVarEntry[];
    }
  ): FastApiInstance {
    const apps = this.store.getData().fastapiApps;
    const def = apps.find((a) => a.id === id);
    if (!def) throw new Error('Backend FastAPI no encontrado.');

    if (typeof patch.name === 'string' && patch.name.trim()) {
      def.name = patch.name.trim().slice(0, 60);
    }
    if (typeof patch.description === 'string') {
      def.description = patch.description.trim().slice(0, 200);
    }
    if (typeof patch.modulePath === 'string') {
      const mod = patch.modulePath.trim();
      if (!isValidAsgiModule(mod)) {
        throw new Error('Módulo ASGI inválido (ejemplo: main:app).');
      }
      def.modulePath = mod;
    }
    if (typeof patch.venvName === 'string') {
      const vn = patch.venvName.trim();
      if (!isValidVenvName(vn)) {
        throw new Error('Nombre de entorno virtual inválido.');
      }
      const nextVenv = resolveConfinedPath(def.projectDir, vn);
      if (!nextVenv) throw new Error('Ruta de entorno virtual fuera del proyecto.');
      def.venvName = vn;
      def.venvPath = nextVenv;
    }
    if (patch.host === '0.0.0.0' || patch.host === '127.0.0.1') {
      def.host = patch.host;
    }
    if (typeof patch.port === 'number') {
      const p = Math.floor(patch.port);
      if (p < 1024 || p > 65535 || p === 3000) {
        throw new Error('El puerto debe estar entre 1024 y 65535 (distinto de 3000).');
      }
      if (apps.some((a) => a.id !== id && a.port === p)) {
        throw new Error(`El puerto ${p} ya está asignado a otro backend.`);
      }
      def.port = p;
    }
    if (typeof patch.workers === 'number') {
      def.workers = Math.min(8, Math.max(1, Math.floor(patch.workers)));
    }
    if (Array.isArray(patch.envVars)) {
      const existingSecrets = new Map(
        def.envVars.filter((v) => v.secret).map((v) => [v.key, v.value])
      );
      const nextVars: EnvVarEntry[] = [];
      for (const entry of patch.envVars.slice(0, 30)) {
        const key = String(entry.key || '').trim();
        if (!key) continue;
        if (!isValidEnvKey(key)) {
          throw new Error(`Variable de entorno inválida: "${key}".`);
        }
        const isMaskedPlaceholder = entry.secret && entry.value === '••••••';
        const val = isMaskedPlaceholder ? existingSecrets.get(key) || '' : String(entry.value ?? '');
        nextVars.push({ key, value: val, secret: Boolean(entry.secret) });
      }
      def.envVars = nextVars;
    }

    def.updatedAt = new Date().toISOString();
    this.store.save();
    this.onFastApiChange();
    return this.buildFastApiView(def);
  }

  async deleteFastApiApp(id: string): Promise<boolean> {
    const apps = this.store.getData().fastapiApps;
    const idx = apps.findIndex((a) => a.id === id);
    if (idx === -1) return false;
    await this.stopFastApiApp(id);
    apps.splice(idx, 1);
    this.runtimes.delete(id);
    this.store.save();
    this.onFastApiChange();
    return true;
  }

  async provisionVenv(
    id: string,
    actor: string,
    actorRole: string,
    packages?: string[]
  ): Promise<{ ok: boolean; message: string; app: FastApiInstance }> {
    const def = this.store.getData().fastapiApps.find((a) => a.id === id);
    if (!def) throw new Error('Backend FastAPI no encontrado.');
    const caps = this.telemetry.getCapabilities();
    if (!caps.pythonPath) {
      return {
        ok: false,
        message: 'python3 no está instalado en este servidor.',
        app: this.buildFastApiView(def),
      };
    }

    const rt = this.getRuntime(id);
    if (rt.state === 'running') {
      await this.stopFastApiApp(id);
    }

    rt.state = 'provisioning';
    rt.lastError = null;
    this.onFastApiChange();
    this.appendLog(id, 'system', `Preparando entorno virtual en ${def.venvPath}...`);

    try {
      fs.mkdirSync(def.projectDir, { recursive: true });
      const bins = this.getVenvBins(def.venvPath);

      if (!fs.existsSync(bins.python)) {
        await execFileAsync(caps.pythonPath, ['-m', 'venv', def.venvPath], {
          timeout: 60_000,
        });
        this.appendLog(id, 'system', 'Entorno virtual Python creado correctamente.');
      } else {
        this.appendLog(id, 'system', 'Entorno virtual existente detectado.');
      }

      if (!fs.existsSync(bins.pip)) {
        throw new Error(
          'El entorno virtual no incluye pip (instala python3-venv en el sistema host).'
        );
      }

      const defaultPkgs = ['fastapi', 'uvicorn'];
      const requested = Array.isArray(packages) && packages.length > 0 ? packages : defaultPkgs;
      const safePkgs = requested
        .map((p) => p.trim())
        .filter((p) => /^[a-zA-Z0-9][a-zA-Z0-9._\-\[\]<>=!]*$/.test(p))
        .slice(0, 15);

      if (safePkgs.length > 0) {
        this.appendLog(id, 'system', `Instalando paquetes: ${safePkgs.join(', ')}...`);
        const { stdout, stderr } = await execFileAsync(
          bins.pip,
          ['install', '--no-input', ...safePkgs],
          { timeout: 180_000 }
        );
        if (stdout) this.appendLog(id, 'stdout', stdout.slice(-1500));
        if (stderr) this.appendLog(id, 'stderr', stderr.slice(-1000));
      }

      rt.state = 'stopped';
      const evt = this.store.addEvent(
        'info',
        'fastapi',
        actor,
        actorRole,
        `Entorno virtual listo en ${def.name}`,
        `Ruta: ${def.venvName} · Paquetes: ${safePkgs.join(', ')}`
      );
      this.onEvent(evt);
      this.onFastApiChange();
      return {
        ok: true,
        message: 'Entorno virtual configurado correctamente.',
        app: this.buildFastApiView(def),
      };
    } catch (error) {
      const detail = error instanceof Error ? error.message : 'Error configurando venv';
      rt.state = 'error';
      rt.lastError = detail.slice(0, 350);
      this.appendLog(id, 'stderr', `Error en provisioning: ${rt.lastError}`);
      const evt = this.store.addEvent(
        'error',
        'fastapi',
        actor,
        actorRole,
        `Error configurando venv en ${def.name}`,
        rt.lastError
      );
      this.onEvent(evt);
      this.onFastApiChange();
      return {
        ok: false,
        message: rt.lastError,
        app: this.buildFastApiView(def),
      };
    }
  }

  async startFastApiApp(
    id: string,
    actor: string,
    actorRole: string
  ): Promise<{ ok: boolean; message: string; app: FastApiInstance }> {
    const def = this.store.getData().fastapiApps.find((a) => a.id === id);
    if (!def) throw new Error('Backend FastAPI no encontrado.');

    const rt = this.getRuntime(id);
    if (rt.process && !rt.process.killed && rt.process.exitCode === null) {
      return {
        ok: true,
        message: `El backend "${def.name}" ya está en ejecución.`,
        app: this.buildFastApiView(def),
      };
    }

    const bins = this.getVenvBins(def.venvPath);
    if (!fs.existsSync(bins.uvicorn)) {
      const msg = `uvicorn no encontrado en ${def.venvName}/bin/uvicorn. Configura primero el entorno virtual.`;
      rt.lastError = msg;
      this.appendLog(id, 'stderr', msg);
      this.onFastApiChange();
      return { ok: false, message: msg, app: this.buildFastApiView(def) };
    }

    const env: NodeJS.ProcessEnv = {
      PATH: `${path.join(def.venvPath, 'bin')}:${process.env.PATH || '/usr/bin:/bin'}`,
      VIRTUAL_ENV: def.venvPath,
      PYTHONUNBUFFERED: '1',
    };
    for (const v of def.envVars) {
      if (isValidEnvKey(v.key)) {
        env[v.key] = v.value;
      }
    }

    const args = [
      def.modulePath,
      '--host',
      def.host,
      '--port',
      String(def.port),
      '--workers',
      String(def.workers),
    ];

    rt.state = 'starting';
    rt.lastError = null;
    this.appendLog(id, 'system', `Ejecutando uvicorn ${args.join(' ')}`);
    this.onFastApiChange();

    const child = spawn(bins.uvicorn, args, {
      cwd: def.projectDir,
      env,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    rt.process = child;
    rt.startedAt = new Date().toISOString();

    child.stdout?.on('data', (chunk: Buffer) => {
      this.appendLog(id, 'stdout', chunk.toString('utf8'));
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      const txt = chunk.toString('utf8');
      this.appendLog(id, 'stderr', txt);
      if (txt.includes('Application startup complete') || txt.includes('Uvicorn running on')) {
        rt.state = 'running';
        this.onFastApiChange();
      }
    });

    child.once('spawn', () => {
      rt.state = 'running';
      const evt = this.store.addEvent(
        'info',
        'fastapi',
        actor,
        actorRole,
        `Backend FastAPI iniciado: ${def.name}`,
        `PID ${child.pid} · ${def.host}:${def.port} · venv ${def.venvName}`
      );
      this.onEvent(evt);
      this.onFastApiChange();
      this.telegram.notifyEvent(
        'fastapi',
        `FastAPI iniciado: ${def.name}`,
        `Puerto ${def.port} · Módulo ${def.modulePath} · PID ${child.pid}`
      );
    });

    child.once('error', (err) => {
      rt.state = 'error';
      rt.lastError = err.message;
      rt.process = null;
      this.appendLog(id, 'stderr', `Fallo al iniciar proceso: ${err.message}`);
      this.onFastApiChange();
    });

    child.once('exit', (code, signal) => {
      const expectedStop = rt.state === 'stopped';
      rt.process = null;
      rt.startedAt = null;
      if (!expectedStop && code !== 0 && code !== null) {
        rt.state = 'error';
        rt.lastError = `Proceso finalizado con código ${code}`;
        const evt = this.store.addEvent(
          'error',
          'fastapi',
          'sistema',
          'Supervisor',
          `Caída de backend FastAPI: ${def.name}`,
          `Código de salida: ${code}${signal ? ` · señal ${signal}` : ''}`
        );
        this.onEvent(evt);
        this.telegram.notifyEvent(
          'fastapi',
          `Backend FastAPI detenido por error: ${def.name}`,
          `Código ${code} · Puerto ${def.port}`
        );
      } else {
        rt.state = 'stopped';
      }
      this.appendLog(
        id,
        'system',
        `Proceso finalizado (código: ${code ?? 'N/A'}, señal: ${signal ?? 'ninguna'})`
      );
      this.onFastApiChange();
    });

    return {
      ok: true,
      message: `Iniciando backend "${def.name}" en el puerto ${def.port}.`,
      app: this.buildFastApiView(def),
    };
  }

  async stopFastApiApp(id: string): Promise<void> {
    const rt = this.getRuntime(id);
    const child = rt.process;
    rt.state = 'stopped';
    if (!child || child.killed || child.exitCode !== null) {
      rt.process = null;
      rt.startedAt = null;
      this.onFastApiChange();
      return;
    }

    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }, 4000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        child.kill('SIGTERM');
      } catch {
        clearTimeout(timer);
        resolve();
      }
    });

    rt.process = null;
    rt.startedAt = null;
    this.onFastApiChange();
  }

  async restartFastApiApp(
    id: string,
    actor: string,
    actorRole: string
  ): Promise<{ ok: boolean; message: string; app: FastApiInstance }> {
    const def = this.store.getData().fastapiApps.find((a) => a.id === id);
    if (!def) throw new Error('Backend FastAPI no encontrado.');
    await this.stopFastApiApp(id);
    def.restartCount += 1;
    def.updatedAt = new Date().toISOString();
    this.store.save();
    return this.startFastApiApp(id, actor, actorRole);
  }

  async shutdownAll(): Promise<void> {
    const ids = Array.from(this.runtimes.keys());
    await Promise.all(ids.map((id) => this.stopFastApiApp(id)));
  }
}

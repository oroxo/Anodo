import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { InitSystem, ServiceState } from '../src/shared/types.ts';
import { commandExists, isValidSystemdUnit } from './security.ts';

const execFileAsync = promisify(execFile);

const UNIT_ALIASES: Record<string, string[]> = {
  sshd: ['ssh', 'sshd'],
  ssh: ['ssh', 'sshd'],
  cron: ['cron', 'crond'],
  crond: ['crond', 'cron'],
  'openvpn-server@server': ['openvpn', 'openvpn-server'],
};

interface InitInfo {
  initSystem: InitSystem;
  systemctlPath: string | null;
  rcServicePath: string | null;
  servicePath: string | null;
}

export async function detectInitSystem(): Promise<InitInfo> {
  const [systemctlPath, rcServicePath, servicePath] = await Promise.all([
    commandExists('systemctl'),
    commandExists('rc-service'),
    commandExists('service'),
  ]);

  let initSystem: InitSystem = 'none';
  if (fs.existsSync('/run/systemd/system') && systemctlPath) {
    initSystem = 'systemd';
  } else if (
    rcServicePath &&
    (fs.existsSync('/run/openrc') ||
      fs.existsSync('/etc/openrc.conf') ||
      fs.existsSync('/sbin/openrc-run'))
  ) {
    initSystem = 'openrc';
  } else if (fs.existsSync('/etc/init.d') && (servicePath || hasInitScripts())) {
    initSystem = 'sysvinit';
  } else if (rcServicePath) {
    initSystem = 'openrc';
  }

  return { initSystem, systemctlPath, rcServicePath, servicePath };
}

function hasInitScripts(): boolean {
  try {
    return fs.readdirSync('/etc/init.d').length > 0;
  } catch {
    return false;
  }
}

function candidateInitNames(unitName: string): string[] {
  let clean = unitName.trim();
  if (clean.endsWith('.service')) {
    clean = clean.slice(0, -'.service'.length);
  }
  const candidates: string[] = [];
  if (UNIT_ALIASES[clean]) {
    candidates.push(...UNIT_ALIASES[clean]);
  }
  if (clean.includes('@')) {
    const base = clean.split('@')[0];
    if (UNIT_ALIASES[base]) candidates.push(...UNIT_ALIASES[base]);
    candidates.push(base);
    if (base.startsWith('openvpn-')) candidates.push('openvpn');
  }
  candidates.push(clean);

  const seen = new Set<string>();
  const out: string[] = [];
  for (const c of candidates) {
    if (c && !seen.has(c) && isValidSystemdUnit(c) && !c.includes('/') && !c.includes('..')) {
      seen.add(c);
      out.push(c);
    }
  }
  return out;
}

function resolveSysvScript(unitName: string): { name: string | null; script: string | null } {
  const initDir = '/etc/init.d';
  if (!fs.existsSync(initDir)) return { name: null, script: null };
  for (const name of candidateInitNames(unitName)) {
    const script = path.join(initDir, name);
    try {
      fs.accessSync(script, fs.constants.X_OK);
      if (fs.statSync(script).isFile()) {
        return { name, script };
      }
    } catch {
      // continue
    }
  }
  return { name: null, script: null };
}

function resolveOpenRcName(unitName: string): string | null {
  for (const name of candidateInitNames(unitName)) {
    if (fs.existsSync(path.join('/etc/init.d', name))) {
      return name;
    }
  }
  return candidateInitNames(unitName)[0] || null;
}

export async function probeUnitStatus(unitName: string): Promise<{
  state: ServiceState;
  detail: string;
  pid: number | null;
  memoryBytes: number | null;
  initSystem: InitSystem;
}> {
  if (!isValidSystemdUnit(unitName)) {
    return {
      state: 'unavailable',
      detail: 'Nombre de unidad inválido',
      pid: null,
      memoryBytes: null,
      initSystem: 'none',
    };
  }

  const info = await detectInitSystem();
  if (info.initSystem === 'systemd' && info.systemctlPath) {
    try {
      const { stdout } = await execFileAsync(info.systemctlPath, ['is-active', unitName], {
        timeout: 2500,
      });
      const status = stdout.trim();
      let pid: number | null = null;
      let memoryBytes: number | null = null;
      if (status === 'active') {
        try {
          const show = await execFileAsync(
            info.systemctlPath,
            ['show', '--property=MainPID,MemoryCurrent', '--value', unitName],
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
        return { state: 'active', detail: 'activo (systemd)', pid, memoryBytes, initSystem: 'systemd' };
      }
      if (status === 'failed') {
        return { state: 'failed', detail: 'falló en systemd', pid: null, memoryBytes: null, initSystem: 'systemd' };
      }
      return {
        state: 'inactive',
        detail: `${status || 'inactivo'} (systemd)`,
        pid: null,
        memoryBytes: null,
        initSystem: 'systemd',
      };
    } catch (err) {
      const out =
        err && typeof err === 'object' && 'stdout' in err
          ? String((err as { stdout: unknown }).stdout).trim()
          : '';
      if (out === 'failed') {
        return { state: 'failed', detail: 'falló en systemd', pid: null, memoryBytes: null, initSystem: 'systemd' };
      }
      if (out === 'inactive' || out === 'unknown') {
        return {
          state: 'inactive',
          detail: `${out} (systemd)`,
          pid: null,
          memoryBytes: null,
          initSystem: 'systemd',
        };
      }
      return {
        state: 'unavailable',
        detail: 'unidad no instalada o sin permisos',
        pid: null,
        memoryBytes: null,
        initSystem: 'systemd',
      };
    }
  }

  if (info.initSystem === 'openrc' && info.rcServicePath) {
    const name = resolveOpenRcName(unitName);
    if (!name) {
      return {
        state: 'unavailable',
        detail: 'Servicio no encontrado (OpenRC)',
        pid: null,
        memoryBytes: null,
        initSystem: 'openrc',
      };
    }
    try {
      const { stdout, stderr } = await execFileAsync(info.rcServicePath, [name, 'status'], {
        timeout: 4000,
      });
      const combined = `${stdout} ${stderr}`.toLowerCase();
      if (combined.includes('crashed') || combined.includes('failed')) {
        return { state: 'failed', detail: `falló (${name} · OpenRC)`, pid: null, memoryBytes: null, initSystem: 'openrc' };
      }
      return { state: 'active', detail: `activo (${name} · OpenRC)`, pid: null, memoryBytes: null, initSystem: 'openrc' };
    } catch (err) {
      const out =
        err && typeof err === 'object'
          ? `${String((err as { stdout?: unknown }).stdout || '')} ${String((err as { stderr?: unknown }).stderr || '')}`.toLowerCase()
          : '';
      if (out.includes('could not find') || out.includes('not found')) {
        return {
          state: 'unavailable',
          detail: `no instalado (${name} · OpenRC)`,
          pid: null,
          memoryBytes: null,
          initSystem: 'openrc',
        };
      }
      if (out.includes('crashed') || out.includes('failed')) {
        return { state: 'failed', detail: `falló (${name} · OpenRC)`, pid: null, memoryBytes: null, initSystem: 'openrc' };
      }
      return { state: 'inactive', detail: `inactivo (${name} · OpenRC)`, pid: null, memoryBytes: null, initSystem: 'openrc' };
    }
  }

  if (info.initSystem === 'sysvinit') {
    const { name, script } = resolveSysvScript(unitName);
    if (!name || !script) {
      return {
        state: 'unavailable',
        detail: 'Script no encontrado en /etc/init.d',
        pid: null,
        memoryBytes: null,
        initSystem: 'sysvinit',
      };
    }
    const bin = info.servicePath || script;
    const args = info.servicePath ? [name, 'status'] : ['status'];
    try {
      await execFileAsync(bin, args, { timeout: 4000 });
      return {
        state: 'active',
        detail: `activo (${name} · SysVinit)`,
        pid: null,
        memoryBytes: null,
        initSystem: 'sysvinit',
      };
    } catch (err) {
      const out =
        err && typeof err === 'object'
          ? `${String((err as { stdout?: unknown }).stdout || '')} ${String((err as { stderr?: unknown }).stderr || '')}`.toLowerCase()
          : '';
      if (out.includes('failed') || out.includes('dead')) {
        return {
          state: 'failed',
          detail: `falló (${name} · SysVinit)`,
          pid: null,
          memoryBytes: null,
          initSystem: 'sysvinit',
        };
      }
      return {
        state: 'inactive',
        detail: `inactivo (${name} · SysVinit)`,
        pid: null,
        memoryBytes: null,
        initSystem: 'sysvinit',
      };
    }
  }

  return {
    state: 'unavailable',
    detail: 'Gestor de servicios no disponible en este entorno',
    pid: null,
    memoryBytes: null,
    initSystem: 'none',
  };
}

export async function controlUnit(
  unitName: string,
  action: 'start' | 'stop' | 'restart' | 'reload'
): Promise<{ ok: boolean; message: string; initSystem: InitSystem }> {
  if (!isValidSystemdUnit(unitName)) {
    return { ok: false, message: 'Nombre de unidad inválido.', initSystem: 'none' };
  }

  const info = await detectInitSystem();
  let bin: string | null = null;
  let args: string[] = [];

  if (info.initSystem === 'systemd' && info.systemctlPath) {
    bin = info.systemctlPath;
    args = [action, unitName];
  } else if (info.initSystem === 'openrc' && info.rcServicePath) {
    const name = resolveOpenRcName(unitName);
    if (!name) {
      return {
        ok: false,
        message: `Servicio '${unitName}' no encontrado en OpenRC.`,
        initSystem: 'openrc',
      };
    }
    bin = info.rcServicePath;
    args = [name, action];
  } else if (info.initSystem === 'sysvinit') {
    const { name, script } = resolveSysvScript(unitName);
    if (!name || !script) {
      return {
        ok: false,
        message: `Script para '${unitName}' no encontrado en /etc/init.d.`,
        initSystem: 'sysvinit',
      };
    }
    bin = info.servicePath || script;
    args = info.servicePath ? [name, action] : [action];
  } else {
    return {
      ok: false,
      message: 'No hay gestor de servicios (systemd, SysVinit u OpenRC) disponible.',
      initSystem: 'none',
    };
  }

  try {
    await execFileAsync(bin, args, { timeout: 15000 });
    return {
      ok: true,
      message: `Ejecutado mediante ${info.initSystem}.`,
      initSystem: info.initSystem,
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : `Error ejecutando ${info.initSystem}`;
    return {
      ok: false,
      message: detail.slice(0, 220),
      initSystem: info.initSystem,
    };
  }
}

import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import type { EncryptedVault, ServerEvent } from '../src/shared/types.ts';
import { generateId, isValidSlug, resolveConfinedPath } from './security.ts';
import type { StoredVaultDef, StateStore } from './store.ts';

const execFileAsync = promisify(execFile);

const PROTECTED_SYSTEM_DIRS = new Set([
  '/',
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/home',
  '/lib',
  '/lib32',
  '/lib64',
  '/opt',
  '/proc',
  '/root',
  '/run',
  '/sbin',
  '/srv',
  '/sys',
  '/tmp',
  '/usr',
  '/var',
]);

export class VaultOwnershipError extends Error {
  readonly statusCode = 403;
  constructor(message = 'Acceso denegado: este baúl cifrado pertenece a otro usuario.') {
    super(message);
    this.name = 'VaultOwnershipError';
  }
}

export class VaultManager {
  private store: StateStore;
  private vaultBaseDir: string;
  private fileBrowserRoot: string;
  private encfsPath: string | null = null;
  private fusermountPath: string | null = null;
  private onEvent: (evt: ServerEvent) => void;

  constructor(
    store: StateStore,
    vaultBaseDir: string,
    fileBrowserRoot: string,
    onEvent: (evt: ServerEvent) => void
  ) {
    this.store = store;
    this.vaultBaseDir = path.resolve(vaultBaseDir);
    this.fileBrowserRoot = path.resolve(fileBrowserRoot);
    this.onEvent = onEvent;

    if (!fs.existsSync(this.vaultBaseDir)) {
      fs.mkdirSync(this.vaultBaseDir, { recursive: true, mode: 0o700 });
    }
  }

  setCapabilities(encfsPath: string | null, fusermountPath: string | null): void {
    this.encfsPath = encfsPath;
    this.fusermountPath = fusermountPath;
  }

  getBaseDir(): string {
    return this.vaultBaseDir;
  }

  private getMountedPaths(): Set<string> {
    const mounted = new Set<string>();
    try {
      const raw = fs.readFileSync('/proc/mounts', 'utf8');
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        const parts = line.split(/\s+/);
        if (parts[1]) {
          // Decode \040 escaped spaces in /proc/mounts
          mounted.add(parts[1].replace(/\\040/g, ' '));
        }
      }
    } catch {
      // ignore
    }
    return mounted;
  }

  private toView(def: StoredVaultDef, mountedSet: Set<string>): EncryptedVault {
    const cipherExists = fs.existsSync(def.cipherDir);
    const mountExists = fs.existsSync(def.mountDir);
    const hasEncfsXml =
      fs.existsSync(path.join(def.cipherDir, '.encfs6.xml')) ||
      fs.existsSync(path.join(def.cipherDir, 'encfs6.xml'));
    const mounted = mountedSet.has(path.resolve(def.mountDir));

    let relativeMountPath: string | null = null;
    try {
      const realRoot = fs.realpathSync(this.fileBrowserRoot);
      const resolvedMount = fs.existsSync(def.mountDir)
        ? fs.realpathSync(def.mountDir)
        : path.resolve(def.mountDir);
      if (resolvedMount.startsWith(realRoot + path.sep)) {
        relativeMountPath = path.relative(realRoot, resolvedMount).split(path.sep).join('/');
      }
    } catch {
      relativeMountPath = null;
    }

    return {
      ...def,
      relativeMountPath,
      mounted,
      cipherExists,
      mountExists,
      hasEncfsXml,
    };
  }

  private isSameOrInside(targetPath: string, baseDir: string): boolean {
    if (targetPath === baseDir) return true;
    return targetPath.startsWith(baseDir + path.sep);
  }

  private matchesVaultDir(targetAbsPath: string, vaultDir: string): boolean {
    const resolvedTarget = path.resolve(targetAbsPath);
    const resolvedDir = path.resolve(vaultDir);
    if (this.isSameOrInside(resolvedTarget, resolvedDir)) return true;

    let realTarget = resolvedTarget;
    let realDir = resolvedDir;
    try {
      if (fs.existsSync(resolvedTarget)) realTarget = fs.realpathSync(resolvedTarget);
    } catch {
      // ignore
    }
    try {
      if (fs.existsSync(resolvedDir)) realDir = fs.realpathSync(resolvedDir);
    } catch {
      // ignore
    }
    return this.isSameOrInside(realTarget, realDir);
  }

  isPathOwnedByOther(targetAbsPath: string, username: string): boolean {
    const vaults = this.store.getData().vaults;
    for (const def of vaults) {
      if (def.ownerUsername && def.ownerUsername === username) continue;
      if (!def.ownerUsername && !username) continue;
      if (
        this.matchesVaultDir(targetAbsPath, def.cipherDir) ||
        this.matchesVaultDir(targetAbsPath, def.mountDir)
      ) {
        return true;
      }
    }
    return false;
  }

  listVaults(ownerUsername: string): EncryptedVault[] {
    const mountedSet = this.getMountedPaths();
    return this.store
      .getData()
      .vaults.filter((def) => def.ownerUsername === ownerUsername)
      .map((def) => this.toView(def, mountedSet));
  }

  private isProtectedInternalPath(absPath: string): boolean {
    const normalizedRoot = path.resolve(this.fileBrowserRoot);
    const rel = path.relative(normalizedRoot, absPath);
    if (!rel || rel.startsWith('..')) return false;
    const parts = rel.split(path.sep);
    if (parts[0] === '.anodo') return true;
    const baseName = parts[parts.length - 1] || '';
    if ((baseName === '.env' || baseName.startsWith('.env.')) && baseName !== '.env.example') {
      return true;
    }
    return false;
  }

  private validateCustomDir(rawPath: string, ownerUsername: string, label: string): string {
    const clean = rawPath.trim();
    if (!clean || clean.includes('\0') || !path.isAbsolute(clean)) {
      throw new Error(`La ruta de ${label} debe ser una ruta absoluta válida.`);
    }
    const resolved = path.resolve(clean);
    if (PROTECTED_SYSTEM_DIRS.has(resolved)) {
      throw new Error(`No puedes usar la carpeta de sistema '${resolved}' como ${label}.`);
    }
    if (this.isProtectedInternalPath(resolved)) {
      throw new Error(`La ruta de ${label} apunta a un archivo o carpeta interna protegida.`);
    }
    if (this.isPathOwnedByOther(resolved, ownerUsername)) {
      throw new VaultOwnershipError();
    }
    return resolved;
  }

  private async runEncfsMount(
    cipherDir: string,
    mountDir: string,
    passphrase: string,
    isNew: boolean
  ): Promise<{ ok: boolean; stderr: string }> {
    const args = isNew
      ? ['--standard', '--stdinpass', cipherDir, mountDir]
      : ['--stdinpass', cipherDir, mountDir];

    return new Promise<{ ok: boolean; stderr: string }>((resolve) => {
      const child = spawn(this.encfsPath!, args, {
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let stderr = '';
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });

      const timer = setTimeout(() => {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
        resolve({ ok: false, stderr: 'Tiempo de espera agotado al montar encfs.' });
      }, 15_000);

      child.on('error', (err) => {
        clearTimeout(timer);
        resolve({ ok: false, stderr: err.message });
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ ok: code === 0, stderr: stderr.trim() });
      });

      // Strictly pass passphrase via stdin (never logged or passed as CLI arg)
      if (child.stdin) {
        child.stdin.write(`${passphrase}\n`);
        child.stdin.end();
      }
    });
  }

  async createVault(input: {
    name: string;
    slug: string;
    description?: string;
    ownerUsername: string;
    createDirs?: boolean;
    mode?: 'create' | 'existing';
    cipherDir?: string;
    mountDir?: string;
    passphrase?: string;
  }): Promise<{ vault: EncryptedVault; initializedNow: boolean; message: string }> {
    const name = input.name.trim();
    const slug = input.slug.trim().toLowerCase();
    const ownerUsername = input.ownerUsername.trim();
    const mode = input.mode === 'existing' ? 'existing' : 'create';

    if (!ownerUsername) {
      throw new Error('Se requiere un usuario propietario para registrar el baúl.');
    }
    if (!name || name.length > 60) {
      throw new Error('El nombre del baúl cifrado debe tener entre 1 y 60 caracteres.');
    }
    if (!isValidSlug(slug)) {
      throw new Error('El identificador solo permite letras, números, guiones y guion bajo.');
    }

    const list = this.store.getData().vaults;
    if (list.some((v) => v.slug === slug)) {
      throw new Error('Ese identificador de baúl ya está en uso. Elige otro.');
    }

    let cipherDir: string;
    let mountDir: string;

    if (input.cipherDir && input.cipherDir.trim()) {
      cipherDir = this.validateCustomDir(input.cipherDir, ownerUsername, 'datos cifrados');
    } else {
      const defCipher = resolveConfinedPath(this.vaultBaseDir, `${slug}.enc`);
      if (!defCipher) throw new Error('Ruta de baúl cifrado fuera del directorio permitido.');
      cipherDir = defCipher;
    }

    if (input.mountDir && input.mountDir.trim()) {
      mountDir = this.validateCustomDir(input.mountDir, ownerUsername, 'punto de montaje');
    } else if (input.cipherDir && input.cipherDir.trim()) {
      mountDir = this.validateCustomDir(
        path.join(path.dirname(cipherDir), slug),
        ownerUsername,
        'punto de montaje'
      );
    } else {
      const defMount = resolveConfinedPath(this.vaultBaseDir, slug);
      if (!defMount) throw new Error('Ruta de montaje fuera del directorio permitido.');
      mountDir = defMount;
    }

    if (
      this.isSameOrInside(cipherDir, mountDir) ||
      this.isSameOrInside(mountDir, cipherDir)
    ) {
      throw new Error(
        'La carpeta cifrada y el punto de montaje deben ser carpetas separadas (no una dentro de la otra).'
      );
    }

    const hasConfig =
      fs.existsSync(path.join(cipherDir, '.encfs6.xml')) ||
      fs.existsSync(path.join(cipherDir, 'encfs6.xml'));

    if (mode === 'existing') {
      if (!fs.existsSync(cipherDir) || !fs.statSync(cipherDir).isDirectory()) {
        throw new Error('La carpeta cifrada seleccionada no existe en el servidor.');
      }
      if (input.createDirs !== false && !fs.existsSync(mountDir)) {
        fs.mkdirSync(mountDir, { recursive: true, mode: 0o700 });
      }
    } else {
      if (hasConfig) {
        throw new Error(
          'Esa carpeta ya contiene un baúl EncFS (.encfs6.xml). Usa la opción "Vincular existente".'
        );
      }
      if (input.passphrase !== undefined && input.passphrase.length > 0 && input.passphrase.length < 4) {
        throw new Error('La contraseña inicial debe tener al menos 4 caracteres.');
      }
      if (input.createDirs !== false) {
        fs.mkdirSync(cipherDir, { recursive: true, mode: 0o700 });
        fs.mkdirSync(mountDir, { recursive: true, mode: 0o700 });
      }
    }

    let initializedNow = false;
    let lastOpenedAt: string | null = null;
    let message =
      mode === 'existing'
        ? `Baúl cifrado "${name}" vinculado correctamente.`
        : `Baúl cifrado "${name}" creado correctamente.`;

    if (mode === 'create' && input.passphrase) {
      if (!this.encfsPath) {
        message = `Baúl "${name}" registrado. Como encfs no está instalado aquí, se inicializará al abrirlo en tu servidor Linux.`;
      } else {
        const res = await this.runEncfsMount(cipherDir, mountDir, input.passphrase, true);
        if (!res.ok) {
          throw new Error(
            res.stderr
              ? `No se pudo inicializar encfs: ${res.stderr.slice(0, 220)}`
              : 'No se pudo inicializar el baúl cifrado con encfs (verifica FUSE).'
          );
        }
        initializedNow = true;
        lastOpenedAt = new Date().toISOString();
        message = `Baúl cifrado "${name}" creado, inicializado y abierto correctamente.`;
      }
    }

    const def: StoredVaultDef = {
      id: generateId('vault'),
      name,
      slug,
      description: (input.description || '').trim().slice(0, 180),
      ownerUsername,
      cipherDir,
      mountDir,
      lastOpenedAt,
      lastClosedAt: null,
      createdAt: new Date().toISOString(),
    };

    list.push(def);
    this.store.save();
    return { vault: this.toView(def, this.getMountedPaths()), initializedNow, message };
  }

  async openVault(
    id: string,
    passphrase: string,
    actor: string,
    actorRole: string
  ): Promise<{ ok: boolean; message: string; vault: EncryptedVault }> {
    const def = this.store.getData().vaults.find((v) => v.id === id);
    if (!def) throw new Error('Baúl cifrado no encontrado.');
    if (def.ownerUsername !== actor) {
      throw new VaultOwnershipError();
    }

    if (!passphrase || passphrase.length < 1 || passphrase.length > 512) {
      throw new Error('Ingresa la contraseña del baúl cifrado.');
    }

    if (!this.encfsPath) {
      return {
        ok: false,
        message:
          'encfs no está instalado en este servidor. Ejecuta sudo bash install.sh (o instala encfs y fuse3) para abrir baúles cifrados.',
        vault: this.toView(def, this.getMountedPaths()),
      };
    }

    const mountedBefore = this.getMountedPaths();
    if (mountedBefore.has(path.resolve(def.mountDir))) {
      return {
        ok: true,
        message: `El baúl "${def.name}" ya está abierto.`,
        vault: this.toView(def, mountedBefore),
      };
    }

    fs.mkdirSync(def.cipherDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(def.mountDir, { recursive: true, mode: 0o700 });

    const isNew =
      !fs.existsSync(path.join(def.cipherDir, '.encfs6.xml')) &&
      !fs.existsSync(path.join(def.cipherDir, 'encfs6.xml'));

    const result = await this.runEncfsMount(def.cipherDir, def.mountDir, passphrase, isNew);

    if (!result.ok) {
      const errEvt = this.store.addEvent(
        'warning',
        'baul',
        actor,
        actorRole,
        `No se pudo abrir el baúl cifrado: ${def.name}`,
        'Contraseña incorrecta o error de montaje FUSE/encfs.'
      );
      this.onEvent(errEvt);
      return {
        ok: false,
        message: result.stderr
          ? `Error de encfs: ${result.stderr.slice(0, 220)}`
          : 'Contraseña incorrecta o permisos FUSE insuficientes.',
        vault: this.toView(def, this.getMountedPaths()),
      };
    }

    def.lastOpenedAt = new Date().toISOString();
    this.store.save();
    const evt = this.store.addEvent(
      'info',
      'baul',
      actor,
      actorRole,
      `Baúl cifrado abierto: ${def.name}`,
      `Punto de montaje: ${def.mountDir}${isNew ? ' (baúl inicializado)' : ''}`
    );
    this.onEvent(evt);

    return {
      ok: true,
      message: isNew
        ? `Baúl cifrado "${def.name}" creado y abierto correctamente.`
        : `Baúl cifrado "${def.name}" abierto correctamente.`,
      vault: this.toView(def, this.getMountedPaths()),
    };
  }

  async closeVault(
    id: string,
    actor: string,
    actorRole: string
  ): Promise<{ ok: boolean; message: string; vault: EncryptedVault }> {
    const def = this.store.getData().vaults.find((v) => v.id === id);
    if (!def) throw new Error('Baúl cifrado no encontrado.');
    if (def.ownerUsername !== actor) {
      throw new VaultOwnershipError();
    }

    const mountedBefore = this.getMountedPaths();
    if (!mountedBefore.has(path.resolve(def.mountDir))) {
      return {
        ok: true,
        message: `El baúl "${def.name}" ya se encontraba cerrado.`,
        vault: this.toView(def, mountedBefore),
      };
    }

    try {
      if (this.fusermountPath) {
        await execFileAsync(this.fusermountPath, ['-u', def.mountDir], { timeout: 10_000 });
      } else {
        await execFileAsync('umount', [def.mountDir], { timeout: 10_000 });
      }
      def.lastClosedAt = new Date().toISOString();
      this.store.save();
      const evt = this.store.addEvent(
        'info',
        'baul',
        actor,
        actorRole,
        `Baúl cifrado cerrado: ${def.name}`,
        'Carpeta desmontada correctamente.'
      );
      this.onEvent(evt);
      return {
        ok: true,
        message: `Baúl cifrado "${def.name}" cerrado y desmontado.`,
        vault: this.toView(def, this.getMountedPaths()),
      };
    } catch (err) {
      const detail = err instanceof Error ? err.message : 'Error desmontando carpeta';
      const evt = this.store.addEvent(
        'warning',
        'baul',
        actor,
        actorRole,
        `No se pudo cerrar el baúl: ${def.name}`,
        detail.slice(0, 200)
      );
      this.onEvent(evt);
      return {
        ok: false,
        message: `No se pudo desmontar "${def.name}": verifica que no haya archivos en uso.`,
        vault: this.toView(def, this.getMountedPaths()),
      };
    }
  }

  async deleteVaultRecord(
    id: string,
    actor: string,
    actorRole: string
  ): Promise<boolean> {
    const list = this.store.getData().vaults;
    const idx = list.findIndex((v) => v.id === id);
    if (idx === -1) return false;
    const def = list[idx];
    if (def.ownerUsername !== actor) {
      throw new VaultOwnershipError();
    }
    if (this.getMountedPaths().has(path.resolve(def.mountDir))) {
      await this.closeVault(id, actor, actorRole);
    }
    list.splice(idx, 1);
    this.store.save();
    return true;
  }
}

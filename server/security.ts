import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Permission } from '../src/shared/types.ts';

const execFileAsync = promisify(execFile);

const SESSION_SECRET =
  process.env.SESSION_SECRET && process.env.SESSION_SECRET.length >= 16
    ? process.env.SESSION_SECRET
    : crypto.randomBytes(32).toString('hex');

const TOKEN_TTL_MS = 1000 * 60 * 60 * 12; // 12 hours
const PAM_HELPER_SCRIPT = path.resolve(process.cwd(), 'scripts', 'verify_os_auth.py');

export interface TokenPayload {
  sub: string;
  roleId: string;
  authSource: 'local' | 'pam' | 'env';
  iat: number;
  exp: number;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, keyHex] = parts;
  if (!salt || !keyHex) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(keyHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function timingSafeStringEqual(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function signSessionToken(
  username: string,
  roleId: string,
  authSource: 'local' | 'pam' | 'env'
): string {
  const now = Date.now();
  const payload: TokenPayload = {
    sub: username,
    roleId,
    authSource,
    iat: now,
    exp: now + TOKEN_TTL_MS,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${signature}`;
}

export function verifySessionToken(token: string | undefined | null): TokenPayload | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, signature] = parts;
  if (!encoded || !signature) return null;
  const expected = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(encoded)
    .digest('base64url');
  const sigBuf = Buffer.from(signature, 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  if (sigBuf.length !== expBuf.length) return null;
  if (!crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as TokenPayload;
    if (!payload.sub || !payload.roleId || typeof payload.exp !== 'number') return null;
    if (Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

export function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  return token.length > 0 ? token : null;
}

export interface MediaTicketPayload {
  sub: string;
  path: string;
  authSource: 'local' | 'pam' | 'env';
  exp: number;
  purpose: 'media';
}

export function signMediaTicket(
  username: string,
  relativePath: string,
  authSource: 'local' | 'pam' | 'env' = 'local',
  ttlMs = 1000 * 60 * 5
): string {
  const payload: MediaTicketPayload = {
    sub: username,
    path: relativePath,
    authSource,
    exp: Date.now() + ttlMs,
    purpose: 'media',
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(`media:${encoded}`)
    .digest('base64url');
  return `${encoded}.${signature}`;
}

export function verifyMediaTicket(ticket: string | undefined | null): MediaTicketPayload | null {
  if (!ticket || typeof ticket !== 'string') return null;
  const parts = ticket.split('.');
  if (parts.length !== 2) return null;
  const [encoded, signature] = parts;
  if (!encoded || !signature) return null;
  const expected = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(`media:${encoded}`)
    .digest('base64url');
  const sigBuf = Buffer.from(signature, 'utf8');
  const expBuf = Buffer.from(expected, 'utf8');
  if (sigBuf.length !== expBuf.length) return null;
  if (!crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as MediaTicketPayload;
    if (
      payload.purpose !== 'media' ||
      !payload.sub ||
      typeof payload.path !== 'string' ||
      !payload.path ||
      typeof payload.exp !== 'number'
    ) {
      return null;
    }
    if (Date.now() > payload.exp) return null;
    return {
      ...payload,
      authSource:
        payload.authSource === 'env' || payload.authSource === 'pam' ? payload.authSource : 'local',
    };
  } catch {
    return null;
  }
}

export class LoginRateLimiter {
  private attempts = new Map<string, number[]>();
  private maxAttempts: number;
  private windowMs: number;

  constructor(maxAttempts = 10, windowMs = 5 * 60 * 1000) {
    this.maxAttempts = maxAttempts;
    this.windowMs = windowMs;
  }

  private prune(key: string, now: number): number[] {
    const list = (this.attempts.get(key) || []).filter((t) => now - t < this.windowMs);
    if (list.length === 0) {
      this.attempts.delete(key);
    } else {
      this.attempts.set(key, list);
    }
    return list;
  }

  isBlocked(key: string): boolean {
    const now = Date.now();
    return this.prune(key, now).length >= this.maxAttempts;
  }

  recordFailure(key: string): void {
    const now = Date.now();
    const list = this.prune(key, now);
    list.push(now);
    this.attempts.set(key, list);
  }

  reset(key: string): void {
    this.attempts.delete(key);
  }
}

export function maskSecret(value: string | undefined | null): string | null {
  if (!value || value.trim().length === 0) return null;
  const clean = value.trim();
  if (clean.length <= 4) return '••••';
  return `••••${clean.slice(-4)}`;
}

export function resolveConfinedPath(baseDir: string, relativeOrName: string): string | null {
  const normalizedBase = path.resolve(baseDir);
  if (!relativeOrName || relativeOrName.includes('\0')) return null;
  const target = path.resolve(normalizedBase, relativeOrName);
  if (target === normalizedBase) return null;
  if (!target.startsWith(normalizedBase + path.sep)) return null;
  return target;
}

export function isValidUsername(name: string): boolean {
  return /^[a-z_][a-z0-9_.-]{0,31}$/i.test(name);
}

export function isValidPamService(name: string): boolean {
  return /^[a-zA-Z0-9._-]{1,32}$/.test(name);
}

export function isValidSlug(slug: string): boolean {
  return /^[a-z0-9][a-z0-9_-]{1,40}$/i.test(slug);
}

export function isValidSystemdUnit(unit: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9._@-]{0,64}$/.test(unit);
}

export function isValidAsgiModule(modulePath: string): boolean {
  return /^[a-zA-Z_][a-zA-Z0-9_.]*:[a-zA-Z_][a-zA-Z0-9_]*$/.test(modulePath);
}

export function isValidVenvName(name: string): boolean {
  return /^[.]?[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/.test(name) && !name.includes('..');
}

export function isValidEnvKey(key: string): boolean {
  return /^[A-Z_][A-Z0-9_]{0,63}$/.test(key);
}

export const ALL_PERMISSIONS: Permission[] = [
  'metrics:read',
  'services:control',
  'fastapi:manage',
  'events:read',
  'telegram:manage',
  'users:manage',
  'files:read',
  'files:manage',
  'vault:manage',
  'power:manage',
  'openvpn:manage',
];

export function isValidVpnUsername(name: string): boolean {
  return /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,40}$/.test(name) && !name.includes('..');
}

export function sanitizePermissions(perms: unknown): Permission[] {
  if (!Array.isArray(perms)) return [];
  const allowed = new Set<string>(ALL_PERMISSIONS);
  const result = new Set<Permission>();
  for (const p of perms) {
    if (typeof p === 'string' && allowed.has(p)) {
      result.add(p as Permission);
    }
  }
  return Array.from(result);
}

export function detectLibPam(): boolean {
  const candidates = [
    '/lib/x86_64-linux-gnu/libpam.so.0',
    '/usr/lib/x86_64-linux-gnu/libpam.so.0',
    '/lib/aarch64-linux-gnu/libpam.so.0',
    '/usr/lib/aarch64-linux-gnu/libpam.so.0',
    '/lib64/libpam.so.0',
    '/usr/lib64/libpam.so.0',
    '/usr/lib/libpam.so.0',
    '/lib/libpam.so.0',
  ];
  return candidates.some((p) => fs.existsSync(p));
}

export function canReadShadow(): boolean {
  try {
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      return true;
    }
    fs.accessSync('/etc/shadow', fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

export function osUserExists(username: string): boolean {
  if (!isValidUsername(username)) return false;
  try {
    const raw = fs.readFileSync('/etc/passwd', 'utf8');
    return raw.split('\n').some((line) => line.startsWith(`${username}:`));
  } catch {
    return false;
  }
}

export function isPrivilegedOsUser(username: string): boolean {
  if (username === 'root') return true;
  try {
    const raw = fs.readFileSync('/etc/group', 'utf8');
    for (const line of raw.split('\n')) {
      const parts = line.split(':');
      if (parts.length < 4) continue;
      const groupName = parts[0];
      if (groupName === 'sudo' || groupName === 'wheel' || groupName === 'admin') {
        const members = parts[3].split(',').map((m) => m.trim());
        if (members.includes(username)) return true;
      }
    }
  } catch {
    // ignore
  }
  return false;
}

/**
 * Verifies OS username & password against Linux PAM via `pamtester` (preferred).
 * Strictly uses execFile (no shell) and passes password via stdin.
 */
export async function verifyPamCredentials(
  username: string,
  password: string,
  service = 'login'
): Promise<boolean> {
  if (!isValidUsername(username) || !isValidPamService(service) || !password || password.length > 256) {
    return false;
  }
  return new Promise((resolve) => {
    const child = execFile(
      'pamtester',
      [service, username, 'authenticate'],
      { timeout: 5000 },
      (error, stdout) => {
        if (error) {
          resolve(false);
          return;
        }
        resolve(stdout.toLowerCase().includes('successfully authenticated'));
      }
    );
    child.on('error', () => resolve(false));
    if (child.stdin) {
      child.stdin.write(`${password}\n`);
      child.stdin.end();
    }
  });
}

/**
 * Verifies OS credentials via Python 3 ctypes calling libpam.so.0 directly.
 * Sends credentials via stdin JSON so passwords never appear in argv / ps aux.
 */
export async function verifyLibPamViaPython(
  pythonPath: string,
  username: string,
  password: string,
  service = 'login'
): Promise<boolean> {
  if (
    !pythonPath ||
    !fs.existsSync(PAM_HELPER_SCRIPT) ||
    !isValidUsername(username) ||
    !isValidPamService(service) ||
    !password ||
    password.length > 256
  ) {
    return false;
  }
  return new Promise((resolve) => {
    const child = execFile(
      pythonPath,
      [PAM_HELPER_SCRIPT],
      { timeout: 6000 },
      (error, stdout) => {
        if (error) {
          resolve(false);
          return;
        }
        try {
          const parsed = JSON.parse(stdout.trim()) as { ok?: boolean };
          resolve(Boolean(parsed.ok));
        } catch {
          resolve(false);
        }
      }
    );
    child.on('error', () => resolve(false));
    if (child.stdin) {
      child.stdin.write(JSON.stringify({ username, password, service }));
      child.stdin.end();
    }
  });
}

export async function verifyOsCredentials(
  username: string,
  password: string,
  options: {
    pamtesterAvailable: boolean;
    libpamAvailable: boolean;
    pythonPath: string | null;
    pamService?: string;
  }
): Promise<{ ok: boolean; method: 'pamtester' | 'libpam' | 'none' }> {
  const service = options.pamService && isValidPamService(options.pamService)
    ? options.pamService
    : 'login';

  if (!osUserExists(username)) {
    return { ok: false, method: 'none' };
  }

  if (options.pamtesterAvailable) {
    const ok = await verifyPamCredentials(username, password, service);
    return { ok, method: 'pamtester' };
  }

  if (options.libpamAvailable && options.pythonPath) {
    const ok = await verifyLibPamViaPython(options.pythonPath, username, password, service);
    return { ok, method: 'libpam' };
  }

  return { ok: false, method: 'none' };
}

const FALLBACK_BIN_DIRS = [
  '/usr/local/sbin',
  '/usr/local/bin',
  '/usr/sbin',
  '/usr/bin',
  '/sbin',
  '/bin',
];

export async function commandExists(bin: string): Promise<string | null> {
  if (!/^[a-zA-Z0-9_-]+$/.test(bin)) return null;
  try {
    const { stdout } = await execFileAsync('which', [bin], { timeout: 2000 });
    const found = stdout.trim().split('\n')[0];
    if (found) return found;
  } catch {
    // Fall through to standard system binary directories
  }
  for (const dir of FALLBACK_BIN_DIRS) {
    const candidate = path.join(dir, bin);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // continue
    }
  }
  return null;
}

export function generateId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

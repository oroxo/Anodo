import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AdminAccount,
  BatteryDischargeSession,
  EnvVarEntry,
  EventCategory,
  EventLevel,
  FastApiInstance,
  OpenVpnAccessLogEntry,
  OpenVpnUser,
  RoleDefinition,
  ServerEvent,
  ServiceKind,
  TelegramRules,
} from '../src/shared/types.ts';
import { ALL_PERMISSIONS, generateId } from './security.ts';

export function normalizeTelegramUsername(raw: string): string {
  return (raw || '').trim().replace(/^@+/, '').toLowerCase();
}

export function isValidTelegramUsername(username: string): boolean {
  return /^[a-z][a-z0-9_]{4,31}$/.test(username);
}

export interface StoredAdmin extends AdminAccount {
  passwordHash: string | null;
}

export interface StoredServiceDef {
  id: string;
  name: string;
  unitName: string;
  description: string;
  kind: ServiceKind;
  port?: number;
  restartCount: number;
  lastActionAt: string | null;
}

export interface StoredFastApiDef {
  id: string;
  name: string;
  slug: string;
  projectDir: string;
  modulePath: string;
  venvName: string;
  venvPath: string;
  host: string;
  port: number;
  workers: number;
  description: string;
  envVars: EnvVarEntry[];
  restartCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface StoredVaultDef {
  id: string;
  name: string;
  slug: string;
  description: string;
  ownerUsername: string;
  cipherDir: string;
  mountDir: string;
  lastOpenedAt: string | null;
  lastClosedAt: string | null;
  createdAt: string;
}

export interface StoredTelegramConfig {
  enabled: boolean;
  botToken: string;
  chatId: string;
  enabledUsers: string[];
  linkedChatIds: Record<string, string>;
  rules: TelegramRules;
  lastSentAt: string | null;
  lastStatus: string | null;
}

export interface PersistedState {
  roles: RoleDefinition[];
  admins: StoredAdmin[];
  services: StoredServiceDef[];
  fastapiApps: StoredFastApiDef[];
  vaults: StoredVaultDef[];
  batterySessions: BatteryDischargeSession[];
  activeBatterySession: BatteryDischargeSession | null;
  vpnUsers: OpenVpnUser[];
  vpnAccessLog: OpenVpnAccessLogEntry[];
  telegram: StoredTelegramConfig;
  events: ServerEvent[];
}

const DEFAULT_STATE_DIR = path.resolve(process.cwd(), '.anodo');
const DEFAULT_DB_FILE = path.join(DEFAULT_STATE_DIR, 'anodo.db');
const MAX_EVENTS = 500;
const MAX_BATTERY_SESSIONS = 200;
const MAX_VPN_ACCESS_LOG = 400;

function createDefaultRoles(): RoleDefinition[] {
  const now = new Date().toISOString();
  return [
    {
      id: 'superadmin',
      name: 'Superadministrador',
      description:
        'Control completo sobre servicios, entornos FastAPI, archivos, baúles cifrados, energía, OpenVPN, alertas y roles.',
      permissions: [...ALL_PERMISSIONS],
      isSystem: true,
      createdAt: now,
    },
    {
      id: 'operator',
      name: 'Operador',
      description:
        'Monitoreo en tiempo real, reinicio remoto de servicios, FastAPI y lectura de archivos.',
      permissions: ['metrics:read', 'services:control', 'fastapi:manage', 'events:read', 'files:read'],
      isSystem: true,
      createdAt: now,
    },
    {
      id: 'viewer',
      name: 'Observador',
      description:
        'Acceso de solo lectura a métricas del servidor, estado de servicios y registro de eventos.',
      permissions: ['metrics:read', 'events:read'],
      isSystem: true,
      createdAt: now,
    },
  ];
}

function createDefaultServices(): StoredServiceDef[] {
  return [
    {
      id: 'svc_anodo_panel',
      name: 'Panel Ánodo',
      unitName: 'anodo-panel',
      description: 'API FastAPI/Node y flujo WebSocket de telemetría en tiempo real.',
      kind: 'internal',
      port: 3000,
      restartCount: 0,
      lastActionAt: null,
    },
    {
      id: 'svc_nginx',
      name: 'Nginx',
      unitName: 'nginx',
      description: 'Proxy inverso HTTP/HTTPS y balanceo de carga.',
      kind: 'systemd',
      port: 80,
      restartCount: 0,
      lastActionAt: null,
    },
    {
      id: 'svc_postgresql',
      name: 'PostgreSQL',
      unitName: 'postgresql',
      description: 'Motor de base de datos relacional principal.',
      kind: 'systemd',
      port: 5432,
      restartCount: 0,
      lastActionAt: null,
    },
    {
      id: 'svc_redis',
      name: 'Redis',
      unitName: 'redis-server',
      description: 'Almacén en memoria para caché y colas de tareas.',
      kind: 'systemd',
      port: 6379,
      restartCount: 0,
      lastActionAt: null,
    },
    {
      id: 'svc_docker',
      name: 'Docker Engine',
      unitName: 'docker',
      description: 'Demonio de ejecución para contenedores Linux.',
      kind: 'systemd',
      restartCount: 0,
      lastActionAt: null,
    },
    {
      id: 'svc_ssh',
      name: 'OpenSSH',
      unitName: 'ssh',
      description: 'Acceso remoto cifrado para administración del host.',
      kind: 'systemd',
      port: 22,
      restartCount: 0,
      lastActionAt: null,
    },
  ];
}

function createDefaultState(): PersistedState {
  return {
    roles: createDefaultRoles(),
    admins: [],
    services: createDefaultServices(),
    fastapiApps: [],
    vaults: [],
    batterySessions: [],
    activeBatterySession: null,
    vpnUsers: [],
    vpnAccessLog: [],
    telegram: {
      enabled: false,
      botToken: '',
      chatId: '',
      enabledUsers: [],
      linkedChatIds: {},
      rules: {
        cpuThresholdPercent: 85,
        cpuSustainedSamples: 3,
        memoryThresholdPercent: 85,
        diskThresholdPercent: 90,
        cooldownMinutes: 5,
        alertOnServiceEvent: true,
        alertOnFastApiEvent: true,
        alertOnAuthFailure: true,
        alertOnPowerDisconnect: true,
        batteryLowThresholdPercent: 20,
        batteryCriticalThresholdPercent: 10,
        autoShutdownOnCriticalBattery: false,
        enableCommands: true,
      },
      lastSentAt: null,
      lastStatus: null,
    },
    events: [
      {
        id: generateId('evt'),
        timestamp: new Date().toISOString(),
        level: 'info',
        category: 'sistema',
        actor: 'sistema',
        actorRole: 'Núcleo',
        action: 'Base SQLite3 inicializada',
        detail: 'Ánodo almacena configuración, eventos, sesiones de energía y accesos OpenVPN en SQLite3.',
      },
    ],
  };
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS roles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  permissions_json TEXT NOT NULL,
  is_system INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS admins (
  username TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  role_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  auth_source TEXT NOT NULL DEFAULT 'local',
  language TEXT NOT NULL DEFAULT 'es',
  password_hash TEXT,
  created_at TEXT NOT NULL,
  last_login_at TEXT,
  FOREIGN KEY (role_id) REFERENCES roles(id) ON UPDATE CASCADE
);

CREATE TABLE IF NOT EXISTS services (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  unit_name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'systemd',
  port INTEGER,
  restart_count INTEGER NOT NULL DEFAULT 0,
  last_action_at TEXT
);

CREATE TABLE IF NOT EXISTS fastapi_apps (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  project_dir TEXT NOT NULL,
  module_path TEXT NOT NULL,
  venv_name TEXT NOT NULL,
  venv_path TEXT NOT NULL,
  host TEXT NOT NULL DEFAULT '127.0.0.1',
  port INTEGER NOT NULL,
  workers INTEGER NOT NULL DEFAULT 1,
  description TEXT NOT NULL DEFAULT '',
  env_vars_json TEXT NOT NULL DEFAULT '[]',
  restart_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS vaults (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  owner_username TEXT NOT NULL,
  cipher_dir TEXT NOT NULL,
  mount_dir TEXT NOT NULL,
  last_opened_at TEXT,
  last_closed_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS battery_sessions (
  id TEXT PRIMARY KEY,
  device_name TEXT NOT NULL,
  source TEXT NOT NULL,
  disconnected_at TEXT NOT NULL,
  ended_at TEXT,
  start_percent REAL,
  end_percent REAL,
  min_percent REAL,
  duration_seconds INTEGER NOT NULL DEFAULT 0,
  reason TEXT NOT NULL,
  shutdown_triggered INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_battery_sessions_time ON battery_sessions(disconnected_at DESC);

CREATE TABLE IF NOT EXISTS vpn_users (
  username TEXT PRIMARY KEY,
  email TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  last_connected_at TEXT,
  has_profile INTEGER NOT NULL DEFAULT 0,
  cert_source TEXT NOT NULL DEFAULT 'registro'
);

CREATE TABLE IF NOT EXISTS vpn_access_log (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  action TEXT NOT NULL,
  real_address TEXT NOT NULL DEFAULT '',
  virtual_address TEXT NOT NULL DEFAULT '',
  bytes_received INTEGER NOT NULL DEFAULT 0,
  bytes_sent INTEGER NOT NULL DEFAULT 0,
  timestamp TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_vpn_log_time ON vpn_access_log(timestamp DESC);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  timestamp TEXT NOT NULL,
  level TEXT NOT NULL,
  category TEXT NOT NULL,
  actor TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_time ON events(timestamp DESC);
`;

function safeParseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class StateStore {
  private dbPath: string;
  private stateDir: string;
  private legacyStateFile: string;
  private db: DatabaseSync;
  private state: PersistedState;

  constructor(stateDirOverride?: string) {
    const envDb = (process.env.ANODO_DB_PATH || '').trim();
    if (stateDirOverride) {
      this.stateDir = path.resolve(stateDirOverride);
      this.dbPath = path.join(this.stateDir, 'anodo.db');
    } else if (envDb) {
      this.dbPath = path.resolve(envDb);
      this.stateDir = path.dirname(this.dbPath);
    } else {
      this.stateDir = DEFAULT_STATE_DIR;
      this.dbPath = DEFAULT_DB_FILE;
    }
    this.legacyStateFile = path.join(this.stateDir, 'state.json');

    this.ensureDir();
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA_SQL);
    this.ensureSchemaMigrations();
    this.secureFileModes();

    this.state = this.loadOrMigrate();
  }

  private ensureSchemaMigrations(): void {
    const adminCols = this.db.prepare('PRAGMA table_info(admins)').all() as Array<{
      name: string;
    }>;
    if (!adminCols.some((c) => c.name === 'language')) {
      this.db.exec("ALTER TABLE admins ADD COLUMN language TEXT NOT NULL DEFAULT 'es';");
    }
  }

  private ensureDir(): void {
    if (!fs.existsSync(this.stateDir)) {
      fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    }
    try {
      fs.chmodSync(this.stateDir, 0o700);
    } catch {
      // ignore if filesystem does not support chmod
    }
  }

  private secureFileModes(): void {
    for (const candidate of [this.dbPath, `${this.dbPath}-wal`, `${this.dbPath}-shm`]) {
      if (fs.existsSync(candidate)) {
        try {
          fs.chmodSync(candidate, 0o600);
        } catch {
          // ignore
        }
      }
    }
  }

  getDbPath(): string {
    return this.dbPath;
  }

  private runInTransaction(fn: () => void): void {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      fn();
      this.db.exec('COMMIT;');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  private loadOrMigrate(): PersistedState {
    const roleCountRow = this.db.prepare('SELECT COUNT(*) AS c FROM roles').get() as
      | { c: number }
      | undefined;
    const hasData = (roleCountRow?.c || 0) > 0;

    if (!hasData) {
      const legacy = this.tryLoadLegacyJson();
      const initial = legacy || createDefaultState();
      this.applyRoleMigrations(initial);
      this.persistAll(initial);
      this.db
        .prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)')
        .run('schema_version', '1');
      if (legacy) {
        this.addEventToMemoryAndDb(
          initial,
          'info',
          'sistema',
          'sistema',
          'Núcleo',
          'Migración a SQLite3 completada',
          'Se importaron los datos previos desde state.json hacia anodo.db.'
        );
      }
      return initial;
    }

    const loaded = this.readAllFromDb();
    const migrated = this.applyRoleMigrations(loaded);
    if (migrated) {
      this.persistAll(loaded);
    }
    return loaded;
  }

  private tryLoadLegacyJson(): PersistedState | null {
    if (!fs.existsSync(this.legacyStateFile)) return null;
    try {
      const raw = fs.readFileSync(this.legacyStateFile, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedState>;
      const fallback = createDefaultState();
      const admins: StoredAdmin[] = (Array.isArray(parsed.admins) ? parsed.admins : []).map(
        (a) => ({
          ...a,
          language: a.language === 'en' ? 'en' : 'es',
        })
      );
      const fallbackOwner = admins[0]?.username || '';
      const vaults: StoredVaultDef[] = (Array.isArray(parsed.vaults) ? parsed.vaults : []).map(
        (v) => ({
          ...v,
          ownerUsername: v.ownerUsername || fallbackOwner,
        })
      );

      return {
        roles:
          Array.isArray(parsed.roles) && parsed.roles.length > 0 ? parsed.roles : fallback.roles,
        admins,
        services:
          Array.isArray(parsed.services) && parsed.services.length > 0
            ? parsed.services
            : fallback.services,
        fastapiApps: Array.isArray(parsed.fastapiApps) ? parsed.fastapiApps : [],
        vaults,
        batterySessions: Array.isArray(parsed.batterySessions)
          ? parsed.batterySessions.slice(0, MAX_BATTERY_SESSIONS)
          : [],
        activeBatterySession: parsed.activeBatterySession || null,
        vpnUsers: Array.isArray(parsed.vpnUsers) ? parsed.vpnUsers : [],
        vpnAccessLog: Array.isArray(parsed.vpnAccessLog)
          ? parsed.vpnAccessLog.slice(0, MAX_VPN_ACCESS_LOG)
          : [],
        telegram: {
          ...fallback.telegram,
          ...(parsed.telegram || {}),
          enabledUsers: Array.isArray(parsed.telegram?.enabledUsers)
            ? parsed.telegram.enabledUsers.filter((u): u is string => typeof u === 'string')
            : [],
          linkedChatIds:
            parsed.telegram?.linkedChatIds && typeof parsed.telegram.linkedChatIds === 'object'
              ? parsed.telegram.linkedChatIds
              : {},
          rules: {
            ...fallback.telegram.rules,
            ...(parsed.telegram?.rules || {}),
          },
        },
        events: Array.isArray(parsed.events) ? parsed.events.slice(0, MAX_EVENTS) : fallback.events,
      };
    } catch {
      return null;
    }
  }

  private applyRoleMigrations(data: PersistedState): boolean {
    let migrated = false;
    const superRole = data.roles.find((r) => r.id === 'superadmin');
    const isPreFilesState = superRole ? !superRole.permissions.includes('files:read') : false;

    if (superRole) {
      const permSet = new Set(superRole.permissions);
      for (const p of ALL_PERMISSIONS) {
        if (!permSet.has(p)) {
          permSet.add(p);
          migrated = true;
        }
      }
      superRole.permissions = Array.from(permSet);
    }

    if (isPreFilesState) {
      const operatorRole = data.roles.find((r) => r.id === 'operator');
      if (operatorRole && !operatorRole.permissions.includes('files:read')) {
        operatorRole.permissions = [...operatorRole.permissions, 'files:read'];
        migrated = true;
      }
    }

    return migrated;
  }

  private readAllFromDb(): PersistedState {
    const fallback = createDefaultState();

    const rolesRows = this.db.prepare('SELECT * FROM roles ORDER BY is_system DESC, name ASC').all() as Array<{
      id: string;
      name: string;
      description: string;
      permissions_json: string;
      is_system: number;
      created_at: string;
    }>;
    const roles: RoleDefinition[] = rolesRows.map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description,
      permissions: safeParseJson(r.permissions_json, []),
      isSystem: Boolean(r.is_system),
      createdAt: r.created_at,
    }));

    const adminRows = this.db.prepare('SELECT * FROM admins ORDER BY username ASC').all() as Array<{
      username: string;
      display_name: string;
      role_id: string;
      enabled: number;
      auth_source: 'local' | 'pam';
      language?: string | null;
      password_hash: string | null;
      created_at: string;
      last_login_at: string | null;
    }>;
    const admins: StoredAdmin[] = adminRows.map((a) => ({
      username: a.username,
      displayName: a.display_name,
      roleId: a.role_id,
      enabled: Boolean(a.enabled),
      authSource: a.auth_source === 'pam' ? 'pam' : 'local',
      language: a.language === 'en' ? 'en' : 'es',
      passwordHash: a.password_hash || null,
      hasPassword: Boolean(a.password_hash),
      createdAt: a.created_at,
      lastLoginAt: a.last_login_at || null,
    }));

    const serviceRows = this.db.prepare('SELECT * FROM services').all() as Array<{
      id: string;
      name: string;
      unit_name: string;
      description: string;
      kind: ServiceKind;
      port: number | null;
      restart_count: number;
      last_action_at: string | null;
    }>;
    const services: StoredServiceDef[] =
      serviceRows.length > 0
        ? serviceRows.map((s) => ({
            id: s.id,
            name: s.name,
            unitName: s.unit_name,
            description: s.description,
            kind: s.kind,
            port: s.port ?? undefined,
            restartCount: s.restart_count || 0,
            lastActionAt: s.last_action_at || null,
          }))
        : fallback.services;

    const appRows = this.db.prepare('SELECT * FROM fastapi_apps ORDER BY created_at DESC').all() as Array<{
      id: string;
      name: string;
      slug: string;
      project_dir: string;
      module_path: string;
      venv_name: string;
      venv_path: string;
      host: string;
      port: number;
      workers: number;
      description: string;
      env_vars_json: string;
      restart_count: number;
      created_at: string;
      updated_at: string;
    }>;
    const fastapiApps: StoredFastApiDef[] = appRows.map((f) => ({
      id: f.id,
      name: f.name,
      slug: f.slug,
      projectDir: f.project_dir,
      modulePath: f.module_path,
      venvName: f.venv_name,
      venvPath: f.venv_path,
      host: f.host,
      port: f.port,
      workers: f.workers,
      description: f.description,
      envVars: safeParseJson(f.env_vars_json, []),
      restartCount: f.restart_count || 0,
      createdAt: f.created_at,
      updatedAt: f.updated_at,
    }));

    const vaultRows = this.db.prepare('SELECT * FROM vaults ORDER BY created_at DESC').all() as Array<{
      id: string;
      name: string;
      slug: string;
      description: string;
      owner_username: string;
      cipher_dir: string;
      mount_dir: string;
      last_opened_at: string | null;
      last_closed_at: string | null;
      created_at: string;
    }>;
    const vaults: StoredVaultDef[] = vaultRows.map((v) => ({
      id: v.id,
      name: v.name,
      slug: v.slug,
      description: v.description,
      ownerUsername: v.owner_username,
      cipherDir: v.cipher_dir,
      mountDir: v.mount_dir,
      lastOpenedAt: v.last_opened_at || null,
      lastClosedAt: v.last_closed_at || null,
      createdAt: v.created_at,
    }));

    const batRows = this.db
      .prepare('SELECT * FROM battery_sessions ORDER BY disconnected_at DESC LIMIT ?')
      .all(MAX_BATTERY_SESSIONS) as Array<{
      id: string;
      device_name: string;
      source: BatteryDischargeSession['source'];
      disconnected_at: string;
      ended_at: string | null;
      start_percent: number | null;
      end_percent: number | null;
      min_percent: number | null;
      duration_seconds: number;
      reason: BatteryDischargeSession['reason'];
      shutdown_triggered: number;
    }>;
    const batterySessions: BatteryDischargeSession[] = batRows.map((b) => ({
      id: b.id,
      deviceName: b.device_name,
      source: b.source,
      disconnectedAt: b.disconnected_at,
      endedAt: b.ended_at || null,
      startPercent: b.start_percent,
      endPercent: b.end_percent,
      minPercent: b.min_percent,
      durationSeconds: b.duration_seconds,
      reason: b.reason,
      shutdownTriggered: Boolean(b.shutdown_triggered),
    }));

    const vpnUserRows = this.db
      .prepare('SELECT * FROM vpn_users ORDER BY username ASC')
      .all() as Array<{
      username: string;
      email: string;
      notes: string;
      status: 'active' | 'revoked';
      created_at: string;
      revoked_at: string | null;
      last_connected_at: string | null;
      has_profile: number;
      cert_source: 'easyrsa' | 'registro';
    }>;
    const vpnUsers: OpenVpnUser[] = vpnUserRows.map((u) => ({
      username: u.username,
      email: u.email,
      notes: u.notes,
      status: u.status === 'revoked' ? 'revoked' : 'active',
      createdAt: u.created_at,
      revokedAt: u.revoked_at || null,
      lastConnectedAt: u.last_connected_at || null,
      hasProfile: Boolean(u.has_profile),
      certSource: u.cert_source === 'easyrsa' ? 'easyrsa' : 'registro',
    }));

    const vpnLogRows = this.db
      .prepare('SELECT * FROM vpn_access_log ORDER BY timestamp DESC LIMIT ?')
      .all(MAX_VPN_ACCESS_LOG) as Array<{
      id: string;
      username: string;
      action: OpenVpnAccessLogEntry['action'];
      real_address: string;
      virtual_address: string;
      bytes_received: number;
      bytes_sent: number;
      timestamp: string;
      detail: string;
    }>;
    const vpnAccessLog: OpenVpnAccessLogEntry[] = vpnLogRows.map((l) => ({
      id: l.id,
      username: l.username,
      action: l.action,
      realAddress: l.real_address,
      virtualAddress: l.virtual_address,
      bytesReceived: l.bytes_received,
      bytesSent: l.bytes_sent,
      timestamp: l.timestamp,
      detail: l.detail,
    }));

    const tgRow = this.db
      .prepare('SELECT value_json FROM settings WHERE key = ?')
      .get('telegram') as { value_json: string } | undefined;
    const parsedTg = tgRow ? safeParseJson<Partial<StoredTelegramConfig>>(tgRow.value_json, {}) : {};
    const telegram: StoredTelegramConfig = {
      ...fallback.telegram,
      ...parsedTg,
      enabledUsers: Array.isArray(parsedTg.enabledUsers)
        ? parsedTg.enabledUsers.filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
        : [],
      linkedChatIds:
        parsedTg.linkedChatIds && typeof parsedTg.linkedChatIds === 'object'
          ? Object.fromEntries(
              Object.entries(parsedTg.linkedChatIds)
                .filter(([k, v]) => typeof k === 'string' && typeof v === 'string' && v.trim().length > 0)
                .map(([k, v]) => [normalizeTelegramUsername(k), v.trim()])
            )
          : {},
      rules: {
        ...fallback.telegram.rules,
        ...(parsedTg.rules || {}),
      },
    };

    const activeBatRow = this.db
      .prepare('SELECT value_json FROM settings WHERE key = ?')
      .get('active_battery_session') as { value_json: string } | undefined;
    const activeBatterySession = activeBatRow
      ? safeParseJson<BatteryDischargeSession | null>(activeBatRow.value_json, null)
      : null;

    const eventRows = this.db
      .prepare('SELECT * FROM events ORDER BY timestamp DESC LIMIT ?')
      .all(MAX_EVENTS) as Array<{
      id: string;
      timestamp: string;
      level: EventLevel;
      category: EventCategory;
      actor: string;
      actor_role: string;
      action: string;
      detail: string;
    }>;
    const events: ServerEvent[] = eventRows.map((e) => ({
      id: e.id,
      timestamp: e.timestamp,
      level: e.level,
      category: e.category,
      actor: e.actor,
      actorRole: e.actor_role,
      action: e.action,
      detail: e.detail,
    }));

    return {
      roles: roles.length > 0 ? roles : fallback.roles,
      admins,
      services,
      fastapiApps,
      vaults,
      batterySessions,
      activeBatterySession,
      vpnUsers,
      vpnAccessLog,
      telegram,
      events,
    };
  }

  private persistAll(data: PersistedState): void {
    this.runInTransaction(() => {
      // Roles first (foreign key parent for admins)
      const upsertRole = this.db.prepare(
        `INSERT INTO roles (id, name, description, permissions_json, is_system, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name=excluded.name,
           description=excluded.description,
           permissions_json=excluded.permissions_json,
           is_system=excluded.is_system`
      );
      const roleIds = new Set(data.roles.map((r) => r.id));
      for (const r of data.roles) {
        upsertRole.run(
          r.id,
          r.name,
          r.description || '',
          JSON.stringify(r.permissions),
          r.isSystem ? 1 : 0,
          r.createdAt
        );
      }

      // Admins
      this.db.exec('DELETE FROM admins;');
      const insertAdmin = this.db.prepare(
        `INSERT INTO admins (username, display_name, role_id, enabled, auth_source, language, password_hash, created_at, last_login_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const a of data.admins) {
        const safeRoleId = roleIds.has(a.roleId) ? a.roleId : 'viewer';
        insertAdmin.run(
          a.username,
          a.displayName || a.username,
          safeRoleId,
          a.enabled ? 1 : 0,
          a.authSource === 'pam' ? 'pam' : 'local',
          a.language === 'en' ? 'en' : 'es',
          a.passwordHash ?? null,
          a.createdAt,
          a.lastLoginAt ?? null
        );
      }

      // Remove deleted roles after admins are synced
      const existingRoleRows = this.db.prepare('SELECT id FROM roles').all() as Array<{ id: string }>;
      const deleteRole = this.db.prepare('DELETE FROM roles WHERE id = ?');
      for (const row of existingRoleRows) {
        if (!roleIds.has(row.id)) {
          deleteRole.run(row.id);
        }
      }

      // Services
      this.db.exec('DELETE FROM services;');
      const insertService = this.db.prepare(
        `INSERT INTO services (id, name, unit_name, description, kind, port, restart_count, last_action_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const s of data.services) {
        insertService.run(
          s.id,
          s.name,
          s.unitName,
          s.description || '',
          s.kind,
          s.port ?? null,
          s.restartCount || 0,
          s.lastActionAt ?? null
        );
      }

      // FastAPI apps
      this.db.exec('DELETE FROM fastapi_apps;');
      const insertApp = this.db.prepare(
        `INSERT INTO fastapi_apps (id, name, slug, project_dir, module_path, venv_name, venv_path, host, port, workers, description, env_vars_json, restart_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const f of data.fastapiApps) {
        insertApp.run(
          f.id,
          f.name,
          f.slug,
          f.projectDir,
          f.modulePath,
          f.venvName,
          f.venvPath,
          f.host,
          f.port,
          f.workers,
          f.description || '',
          JSON.stringify(f.envVars || []),
          f.restartCount || 0,
          f.createdAt,
          f.updatedAt
        );
      }

      // Vaults
      this.db.exec('DELETE FROM vaults;');
      const insertVault = this.db.prepare(
        `INSERT INTO vaults (id, name, slug, description, owner_username, cipher_dir, mount_dir, last_opened_at, last_closed_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const v of data.vaults) {
        insertVault.run(
          v.id,
          v.name,
          v.slug,
          v.description || '',
          v.ownerUsername,
          v.cipherDir,
          v.mountDir,
          v.lastOpenedAt ?? null,
          v.lastClosedAt ?? null,
          v.createdAt
        );
      }

      // Battery sessions
      this.db.exec('DELETE FROM battery_sessions;');
      const insertBat = this.db.prepare(
        `INSERT INTO battery_sessions (id, device_name, source, disconnected_at, ended_at, start_percent, end_percent, min_percent, duration_seconds, reason, shutdown_triggered)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const b of data.batterySessions.slice(0, MAX_BATTERY_SESSIONS)) {
        insertBat.run(
          b.id,
          b.deviceName,
          b.source,
          b.disconnectedAt,
          b.endedAt ?? null,
          b.startPercent ?? null,
          b.endPercent ?? null,
          b.minPercent ?? null,
          b.durationSeconds || 0,
          b.reason,
          b.shutdownTriggered ? 1 : 0
        );
      }

      // OpenVPN users
      this.db.exec('DELETE FROM vpn_users;');
      const insertVpnUser = this.db.prepare(
        `INSERT INTO vpn_users (username, email, notes, status, created_at, revoked_at, last_connected_at, has_profile, cert_source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const u of data.vpnUsers) {
        insertVpnUser.run(
          u.username,
          u.email || '',
          u.notes || '',
          u.status,
          u.createdAt,
          u.revokedAt ?? null,
          u.lastConnectedAt ?? null,
          u.hasProfile ? 1 : 0,
          u.certSource || 'registro'
        );
      }

      // OpenVPN access log
      this.db.exec('DELETE FROM vpn_access_log;');
      const insertVpnLog = this.db.prepare(
        `INSERT INTO vpn_access_log (id, username, action, real_address, virtual_address, bytes_received, bytes_sent, timestamp, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const l of data.vpnAccessLog.slice(0, MAX_VPN_ACCESS_LOG)) {
        insertVpnLog.run(
          l.id,
          l.username,
          l.action,
          l.realAddress || '',
          l.virtualAddress || '',
          l.bytesReceived || 0,
          l.bytesSent || 0,
          l.timestamp,
          l.detail || ''
        );
      }

      // Settings (telegram + active battery session)
      const upsertSetting = this.db.prepare(
        `INSERT INTO settings (key, value_json) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json`
      );
      upsertSetting.run('telegram', JSON.stringify(data.telegram));
      upsertSetting.run('active_battery_session', JSON.stringify(data.activeBatterySession));

      // Events
      this.db.exec('DELETE FROM events;');
      const insertEvent = this.db.prepare(
        `INSERT INTO events (id, timestamp, level, category, actor, actor_role, action, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const e of data.events.slice(0, MAX_EVENTS)) {
        insertEvent.run(
          e.id,
          e.timestamp,
          e.level,
          e.category,
          e.actor,
          e.actorRole,
          e.action,
          e.detail
        );
      }
    });
    this.secureFileModes();
  }

  private addEventToMemoryAndDb(
    data: PersistedState,
    level: EventLevel,
    category: EventCategory,
    actor: string,
    actorRole: string,
    action: string,
    detail: string
  ): ServerEvent {
    const evt: ServerEvent = {
      id: generateId('evt'),
      timestamp: new Date().toISOString(),
      level,
      category,
      actor,
      actorRole,
      action,
      detail,
    };
    data.events.unshift(evt);
    if (data.events.length > MAX_EVENTS) {
      data.events.length = MAX_EVENTS;
    }
    this.db
      .prepare(
        `INSERT OR REPLACE INTO events (id, timestamp, level, category, actor, actor_role, action, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(evt.id, evt.timestamp, evt.level, evt.category, evt.actor, evt.actorRole, evt.action, evt.detail);
    this.db
      .prepare(
        `DELETE FROM events WHERE id NOT IN (SELECT id FROM events ORDER BY timestamp DESC LIMIT ?)`
      )
      .run(MAX_EVENTS);
    return evt;
  }

  save(): void {
    this.persistAll(this.state);
  }

  getData(): PersistedState {
    return this.state;
  }

  addBatterySession(session: BatteryDischargeSession): void {
    this.state.batterySessions.unshift(session);
    if (this.state.batterySessions.length > MAX_BATTERY_SESSIONS) {
      this.state.batterySessions.length = MAX_BATTERY_SESSIONS;
    }
    this.db
      .prepare(
        `INSERT OR REPLACE INTO battery_sessions (id, device_name, source, disconnected_at, ended_at, start_percent, end_percent, min_percent, duration_seconds, reason, shutdown_triggered)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        session.id,
        session.deviceName,
        session.source,
        session.disconnectedAt,
        session.endedAt ?? null,
        session.startPercent ?? null,
        session.endPercent ?? null,
        session.minPercent ?? null,
        session.durationSeconds || 0,
        session.reason,
        session.shutdownTriggered ? 1 : 0
      );
    this.db
      .prepare(
        `DELETE FROM battery_sessions WHERE id NOT IN (SELECT id FROM battery_sessions ORDER BY disconnected_at DESC LIMIT ?)`
      )
      .run(MAX_BATTERY_SESSIONS);
    this.db
      .prepare(
        `INSERT INTO settings (key, value_json) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json`
      )
      .run('active_battery_session', JSON.stringify(this.state.activeBatterySession));
  }

  addVpnAccessLog(entry: Omit<OpenVpnAccessLogEntry, 'id'>): OpenVpnAccessLogEntry {
    const full: OpenVpnAccessLogEntry = {
      id: generateId('vpn'),
      ...entry,
    };
    this.state.vpnAccessLog.unshift(full);
    if (this.state.vpnAccessLog.length > MAX_VPN_ACCESS_LOG) {
      this.state.vpnAccessLog.length = MAX_VPN_ACCESS_LOG;
    }
    this.db
      .prepare(
        `INSERT INTO vpn_access_log (id, username, action, real_address, virtual_address, bytes_received, bytes_sent, timestamp, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        full.id,
        full.username,
        full.action,
        full.realAddress || '',
        full.virtualAddress || '',
        full.bytesReceived || 0,
        full.bytesSent || 0,
        full.timestamp,
        full.detail || ''
      );
    this.db
      .prepare(
        `DELETE FROM vpn_access_log WHERE id NOT IN (SELECT id FROM vpn_access_log ORDER BY timestamp DESC LIMIT ?)`
      )
      .run(MAX_VPN_ACCESS_LOG);
    return full;
  }

  needsBootstrap(): boolean {
    const hasEnvPasscode = Boolean(
      process.env.ADMIN_PASSCODE && process.env.ADMIN_PASSCODE.trim().length > 0
    );
    if (hasEnvPasscode) return false;
    return this.state.admins.length === 0;
  }

  addEvent(
    level: EventLevel,
    category: EventCategory,
    actor: string,
    actorRole: string,
    action: string,
    detail: string
  ): ServerEvent {
    return this.addEventToMemoryAndDb(this.state, level, category, actor, actorRole, action, detail);
  }

  getPublicAdmins(): AdminAccount[] {
    return this.state.admins.map(({ passwordHash, ...rest }) => ({
      ...rest,
      hasPassword: Boolean(passwordHash),
    }));
  }

  findRole(roleId: string): RoleDefinition | undefined {
    return this.state.roles.find((r) => r.id === roleId);
  }

  findAdmin(username: string): StoredAdmin | undefined {
    return this.state.admins.find((a) => a.username === username);
  }

  getUserLanguageOverride(username: string): 'es' | 'en' {
    const row = this.db
      .prepare('SELECT value_json FROM settings WHERE key = ?')
      .get(`user_lang:${username}`) as { value_json: string } | undefined;
    const val = row ? safeParseJson<string>(row.value_json, 'es') : 'es';
    return val === 'en' ? 'en' : 'es';
  }

  setUserLanguageOverride(username: string, language: 'es' | 'en'): void {
    const safeLang = language === 'en' ? 'en' : 'es';
    this.db
      .prepare(
        `INSERT INTO settings (key, value_json) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json`
      )
      .run(`user_lang:${username}`, JSON.stringify(safeLang));
  }

  getUserFilePrefs(username: string): {
    fileSortBy: 'name' | 'modified' | 'size' | 'type';
    fileSortDir: 'asc' | 'desc';
    showHiddenFiles: boolean;
  } {
    const row = this.db
      .prepare('SELECT value_json FROM settings WHERE key = ?')
      .get(`user_file_prefs:${username}`) as { value_json: string } | undefined;
    const raw = row ? safeParseJson<Record<string, unknown>>(row.value_json, {}) : {};
    const fileSortBy =
      raw.fileSortBy === 'modified' ||
      raw.fileSortBy === 'size' ||
      raw.fileSortBy === 'type'
        ? raw.fileSortBy
        : 'name';
    const fileSortDir = raw.fileSortDir === 'desc' ? 'desc' : 'asc';
    const showHiddenFiles = raw.showHiddenFiles === true;
    return { fileSortBy, fileSortDir, showHiddenFiles };
  }

  setUserFilePrefs(
    username: string,
    prefs: Partial<{
      fileSortBy: 'name' | 'modified' | 'size' | 'type';
      fileSortDir: 'asc' | 'desc';
      showHiddenFiles: boolean;
    }>
  ): {
    fileSortBy: 'name' | 'modified' | 'size' | 'type';
    fileSortDir: 'asc' | 'desc';
    showHiddenFiles: boolean;
  } {
    const current = this.getUserFilePrefs(username);
    const next = {
      fileSortBy:
        prefs.fileSortBy === 'name' ||
        prefs.fileSortBy === 'modified' ||
        prefs.fileSortBy === 'size' ||
        prefs.fileSortBy === 'type'
          ? prefs.fileSortBy
          : current.fileSortBy,
      fileSortDir:
        prefs.fileSortDir === 'asc' || prefs.fileSortDir === 'desc'
          ? prefs.fileSortDir
          : current.fileSortDir,
      showHiddenFiles:
        typeof prefs.showHiddenFiles === 'boolean'
          ? prefs.showHiddenFiles
          : current.showHiddenFiles,
    };
    this.db
      .prepare(
        `INSERT INTO settings (key, value_json) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json`
      )
      .run(`user_file_prefs:${username}`, JSON.stringify(next));
    return next;
  }

  getUserTelegramUsername(username: string): string {
    const row = this.db
      .prepare('SELECT value_json FROM settings WHERE key = ?')
      .get(`user_telegram_username:${username}`) as { value_json: string } | undefined;
    if (!row) return '';
    const raw = safeParseJson<unknown>(row.value_json, '');
    return typeof raw === 'string' ? normalizeTelegramUsername(raw) : '';
  }

  setUserTelegramUsername(username: string, rawTgUsername: string): string {
    const previous = this.getUserTelegramUsername(username);
    const next = normalizeTelegramUsername(rawTgUsername);
    if (next && !isValidTelegramUsername(next)) {
      throw new Error(
        'Nombre de usuario de Telegram inválido (5-32 caracteres, inicia con letra, solo letras, números y _).'
      );
    }
    if (next) {
      this.db
        .prepare(
          `INSERT INTO settings (key, value_json) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json`
        )
        .run(`user_telegram_username:${username}`, JSON.stringify(next));
    } else {
      this.db
        .prepare('DELETE FROM settings WHERE key = ?')
        .run(`user_telegram_username:${username}`);
    }

    if (previous && previous !== next) {
      const stillUsed = this.isTelegramUsernameInUse(previous);
      const tg = this.getData().telegram;
      if (!stillUsed && tg.linkedChatIds?.[previous]) {
        delete tg.linkedChatIds[previous];
        this.save();
      }
    }
    return next;
  }

  isTelegramUsernameInUse(tgUsername: string): boolean {
    const target = normalizeTelegramUsername(tgUsername);
    if (!target) return false;
    const rows = this.db
      .prepare("SELECT key, value_json FROM settings WHERE key LIKE 'user_telegram_username:%'")
      .all() as { key: string; value_json: string }[];
    return rows.some((r) => normalizeTelegramUsername(String(safeParseJson(r.value_json, ''))) === target);
  }

  removeUserTelegramData(username: string): void {
    const prev = this.getUserTelegramUsername(username);
    this.db
      .prepare('DELETE FROM settings WHERE key = ?')
      .run(`user_telegram_username:${username}`);
    const tg = this.getData().telegram;
    let changed = false;
    if (tg.enabledUsers.includes(username)) {
      tg.enabledUsers = tg.enabledUsers.filter((u) => u !== username);
      changed = true;
    }
    if (prev && !this.isTelegramUsernameInUse(prev) && tg.linkedChatIds?.[prev]) {
      delete tg.linkedChatIds[prev];
      changed = true;
    }
    if (changed) this.save();
  }

  getPublicFastApiInstance(
    def: StoredFastApiDef,
    runtime: Omit<FastApiInstance, keyof StoredFastApiDef>
  ): FastApiInstance {
    return {
      ...def,
      envVars: def.envVars.map((v) => ({
        key: v.key,
        value: v.secret ? (v.value ? '••••••' : '') : v.value,
        secret: v.secret,
      })),
      ...runtime,
    };
  }
}

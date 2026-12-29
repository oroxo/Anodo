export type Permission =
  | 'metrics:read'
  | 'services:control'
  | 'fastapi:manage'
  | 'events:read'
  | 'telegram:manage'
  | 'users:manage'
  | 'files:read'
  | 'files:manage'
  | 'vault:manage'
  | 'power:manage'
  | 'openvpn:manage'
  | 'hosts:manage';

export interface RoleDefinition {
  id: string;
  name: string;
  description: string;
  permissions: Permission[];
  isSystem: boolean;
  createdAt: string;
}

export interface OsUser {
  username: string;
  uid: number;
  gid: number;
  homeDir: string;
  shell: string;
  isSystemAccount: boolean;
}

export type AppLanguage = 'es' | 'en';
export type FileSortBy = 'name' | 'modified' | 'size' | 'type';
export type FileSortDir = 'asc' | 'desc';

export interface UserFilePrefs {
  fileSortBy: FileSortBy;
  fileSortDir: FileSortDir;
  showHiddenFiles: boolean;
}

export interface AdminAccount {
  username: string;
  displayName: string;
  roleId: string;
  enabled: boolean;
  authSource: 'local' | 'pam';
  language: AppLanguage;
  hasPassword: boolean;
  createdAt: string;
  lastLoginAt: string | null;
}

export interface AuthSessionUser {
  username: string;
  displayName: string;
  roleId: string;
  roleName: string;
  permissions: Permission[];
  authSource: 'local' | 'pam' | 'env';
  language: AppLanguage;
  fileSortBy: FileSortBy;
  fileSortDir: FileSortDir;
  showHiddenFiles: boolean;
  telegramUsername: string;
}

export interface AuthStatusResponse {
  needsBootstrap: boolean;
  envOverrideActive: boolean;
  pamAvailable: boolean;
  libpamAvailable: boolean;
  shadowReadable: boolean;
  osAuthReady: boolean;
  pamService: string;
  authMode: 'local' | 'pam';
  suggestedOsUser: string;
  osUsers: OsUser[];
}

export interface DiskPartition {
  mount: string;
  fsType: string;
  device: string;
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  usagePercent: number;
}

export interface CpuSnapshot {
  usagePercent: number;
  cores: number[];
  model: string;
  coreCount: number;
  freqMhz?: number | null;
  loadAvg1m: number;
  loadAvg5m: number;
  loadAvg15m: number;
}

export interface MemorySnapshot {
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  freeBytes?: number;
  cachedBytes: number;
  swapTotalBytes: number;
  swapUsedBytes: number;
  usagePercent: number;
  swapPercent: number;
}

export type BatterySource = 'sysfs' | 'nut' | 'apcupsd' | 'none';
export type BatteryChargeState = 'charging' | 'discharging' | 'full' | 'ac_online' | 'unknown' | 'not_detected';

export interface BatteryStatus {
  detected: boolean;
  source: BatterySource;
  deviceName: string | null;
  model: string | null;
  manufacturer: string | null;
  percent: number | null;
  state: BatteryChargeState;
  acOnline: boolean | null;
  powerWatts: number | null;
  voltageVolts: number | null;
  estimatedMinutesLeft: number | null;
  cycleCount: number | null;
  technology: string | null;
  checkedAt: string;
}

export type BatterySessionReason = 'active' | 'power_restored' | 'low_battery_shutdown';

export interface BatteryDischargeSession {
  id: string;
  deviceName: string;
  source: BatterySource;
  disconnectedAt: string;
  endedAt: string | null;
  startPercent: number | null;
  endPercent: number | null;
  minPercent: number | null;
  durationSeconds: number;
  reason: BatterySessionReason;
  shutdownTriggered: boolean;
}

export interface BatterySummary {
  current: BatteryStatus;
  activeSession: BatteryDischargeSession | null;
  sessions: BatteryDischargeSession[];
  totalCycles: number;
  avgDurationSeconds: number;
  maxDurationSeconds: number;
  lowBatteryShutdownCount: number;
}

export type TemperatureSource = 'hwmon' | 'thermal_zone' | 'none';

export interface TemperatureSensorReading {
  label: string;
  chip: string;
  source: TemperatureSource;
  celsius: number;
  maxCelsius: number | null;
  criticalCelsius: number | null;
}

export interface TemperatureStatus {
  detected: boolean;
  source: TemperatureSource;
  sensorName: string | null;
  celsius: number | null;
  maxCelsius: number | null;
  criticalCelsius: number | null;
  sensors: TemperatureSensorReading[];
  checkedAt: string;
}

export interface NetworkInterfaceStats {
  name: string;
  rxBytes: number;
  txBytes: number;
  rxPackets?: number;
  txPackets?: number;
  rxBytesPerSec: number;
  txBytesPerSec: number;
}

export interface NetworkSnapshot {
  rxBytesPerSec: number;
  txBytesPerSec: number;
  totalRxBytes: number;
  totalTxBytes: number;
  interfaces: NetworkInterfaceStats[];
}

export interface TelemetryPoint {
  timestamp: number;
  label: string;
  cpuPercent: number;
  memoryPercent: number;
  diskPercent: number;
  load1m: number;
  batteryPercent: number | null;
  temperatureCelsius?: number | null;
  netRxBytesPerSec?: number;
  netTxBytesPerSec?: number;
}

export type InitSystem = 'systemd' | 'sysvinit' | 'openrc' | 'none';

export interface HostInfo {
  hostname: string;
  platform: string;
  release: string;
  arch: string;
  uptimeSeconds: number;
  nodeVersion: string;
  pythonVersion: string | null;
  pythonPath: string | null;
  systemctlAvailable: boolean;
  initSystem?: InitSystem;
  serviceManagerAvailable?: boolean;
  pamtesterAvailable: boolean;
  fastapiBaseDir: string;
  primaryIp: string;
}

export interface TelemetrySnapshot {
  timestamp: number;
  cpu: CpuSnapshot;
  memory: MemorySnapshot;
  disks: DiskPartition[];
  primaryDiskPercent: number;
  battery: BatteryStatus;
  temperature: TemperatureStatus;
  network?: NetworkSnapshot;
  host: HostInfo;
  history: TelemetryPoint[];
}

export interface RemoteHostNotifications {
  enabled: boolean;
  notifyOffline: boolean;
  notifyRecovery: boolean;
  notifyHighCpu: boolean;
  cpuThresholdPercent: number;
  notifyHighMemory: boolean;
  memoryThresholdPercent: number;
  notifyHighDisk: boolean;
  diskThresholdPercent: number;
  notifyHighTemperature: boolean;
  temperatureThresholdCelsius: number;
}

export interface RemoteHostHistoryPoint {
  timestamp: number;
  label: string;
  cpuPercent: number;
  memoryPercent: number;
  diskPercent: number;
  temperatureCelsius: number | null;
  netRxBytesPerSec: number;
  netTxBytesPerSec: number;
}

export interface RemoteBlockDisk {
  name: string;
  sizeBytes: number;
  type: 'SSD' | 'HDD' | 'unknown';
  model: string | null;
}

export interface RemoteHostMetrics {
  checkedAt: string;
  hostname: string | null;
  osInfo: string | null;
  kernel: string | null;
  arch: string | null;
  uptimeSeconds: number;
  loadAvg1m: number;
  loadAvg5m: number;
  loadAvg15m: number;
  cpuPercent: number;
  cpuCores: number;
  cpuModel?: string | null;
  cpuFreqMhz?: number | null;
  memory: {
    totalBytes: number;
    usedBytes: number;
    availableBytes: number;
    freeBytes?: number;
    cachedBytes?: number;
    swapTotalBytes: number;
    swapUsedBytes: number;
    usagePercent: number;
    swapPercent: number;
  };
  disks: DiskPartition[];
  blockDisks?: RemoteBlockDisk[];
  primaryDiskPercent: number;
  temperature: TemperatureStatus;
  network: NetworkSnapshot;
}

export interface RemoteHost {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  ownerUsername?: string | null;
  hostKeyFingerprint: string | null;
  hostKeyType: string | null;
  osInfo: string | null;
  hostname: string | null;
  sshStatus: 'pending' | 'configured' | 'error';
  online: boolean;
  lastSetupAt: string | null;
  lastSetupSummary: string | null;
  lastSeenAt: string | null;
  lastError: string | null;
  notifications: RemoteHostNotifications;
  metrics: RemoteHostMetrics | null;
  history: RemoteHostHistoryPoint[];
  createdAt: string;
  updatedAt: string;
}

export interface RemoteHostsPayload {
  hosts: RemoteHost[];
  publicKey: string | null;
  publicKeyFingerprint: string | null;
  paramikoAvailable: boolean;
  sshCliAvailable: boolean;
  pollIntervalSeconds?: number;
  cpuCount?: number;
}

export type ServiceKind = 'systemd' | 'internal' | 'tcp';
export type ServiceState = 'active' | 'inactive' | 'failed' | 'degraded' | 'unavailable';

export interface ServiceRecord {
  id: string;
  name: string;
  unitName: string;
  description: string;
  kind: ServiceKind;
  port?: number;
  state: ServiceState;
  stateDetail: string;
  pid: number | null;
  memoryBytes: number | null;
  installed?: boolean;
  enabled?: boolean | null;
  initSystem?: InitSystem;
  lastCheckedAt: string;
  lastActionAt: string | null;
  restartCount: number;
}

export interface DiscoveredService {
  unitName: string;
  name: string;
  description: string;
  state: 'active' | 'inactive' | 'failed' | 'degraded';
  subState: string;
  loadState: string;
  unitFileState: string | null;
  enabled: boolean | null;
  installed: boolean;
  initSystem: InitSystem;
  monitored: boolean;
  serviceId: string | null;
}

export interface ServiceDiscoveryResponse {
  initSystem: InitSystem;
  available: boolean;
  services: DiscoveredService[];
  summary: {
    total: number;
    running: number;
    stopped: number;
    failed: number;
  };
}

export interface EnvVarEntry {
  key: string;
  value: string;
  secret: boolean;
}

export type FastApiState = 'running' | 'stopped' | 'starting' | 'error' | 'provisioning';

export interface FastApiInstance {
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
  state: FastApiState;
  pid: number | null;
  cpuPercent: number | null;
  memoryBytes: number | null;
  pythonReady: boolean;
  uvicornReady: boolean;
  hasMainFile: boolean;
  startedAt: string | null;
  lastError: string | null;
  restartCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface FastApiLogEntry {
  timestamp: string;
  stream: 'stdout' | 'stderr' | 'system';
  message: string;
}

export interface TelegramRules {
  cpuThresholdPercent: number;
  cpuSustainedSamples: number;
  memoryThresholdPercent: number;
  diskThresholdPercent: number;
  cooldownMinutes: number;
  alertOnServiceEvent: boolean;
  alertOnFastApiEvent: boolean;
  alertOnAuthFailure: boolean;
  alertOnSshFailure?: boolean;
  alertOnPowerDisconnect: boolean;
  batteryLowThresholdPercent: number;
  batteryCriticalThresholdPercent: number;
  autoShutdownOnCriticalBattery: boolean;
  alertOnHighTemperature: boolean;
  temperatureThresholdCelsius: number;
  enableCommands: boolean;
}

export interface TelegramAuthorizedUserView {
  username: string;
  displayName: string;
  roleName: string;
  accountEnabled: boolean;
  telegramUsername: string;
  enabledInTelegram: boolean;
  linked: boolean;
}

export interface TelegramConfigView {
  enabled: boolean;
  tokenConfigured: boolean;
  tokenMasked: string | null;
  envOverride: boolean;
  enabledUsers: string[];
  authorizedUsers: TelegramAuthorizedUserView[];
  linkedCount: number;
  enabledUserCount: number;
  rules: TelegramRules;
  lastSentAt: string | null;
  lastStatus: string | null;
  commandsActive: boolean;
  commandsStatus: string | null;
}

export type EventLevel = 'info' | 'warning' | 'error' | 'critical';
export type EventCategory =
  | 'sistema'
  | 'servicios'
  | 'fastapi'
  | 'telegram'
  | 'seguridad'
  | 'usuarios'
  | 'energia'
  | 'archivos'
  | 'baul'
  | 'openvpn'
  | 'red';

export interface ServerEvent {
  id: string;
  timestamp: string;
  level: EventLevel;
  category: EventCategory;
  actor: string;
  actorRole: string;
  action: string;
  detail: string;
}

export type FileMediaKind = 'text' | 'image' | 'video' | 'archive' | 'other';

export interface FileEntry {
  name: string;
  relativePath: string;
  isDir: boolean;
  sizeBytes: number;
  modifiedAt: string;
  mode: string;
  previewable: boolean;
  mediaKind: FileMediaKind;
  language?: string;
  mimeType?: string;
  archiveFormat?: string;
}

export interface FileListResponse {
  rootLabel: string;
  currentPath: string;
  absolutePath?: string;
  homeDir?: string;
  parentPath: string | null;
  entries: FileEntry[];
}

export interface FilePreviewResponse {
  name: string;
  relativePath: string;
  sizeBytes: number;
  modifiedAt: string;
  truncated: boolean;
  content: string;
  language: string;
  editable: boolean;
}

export type VaultEngine = 'gocryptfs' | 'encfs';
export type VaultKeyMode = 'envelope' | 'legacy';

export interface VaultBackup {
  id: string;
  vaultId: string;
  engine: VaultEngine;
  keyMode: VaultKeyMode;
  keyfileFingerprint: string | null;
  sizeBytes: number;
  sha256: string;
  reason: 'weekly' | 'manual' | 'pre_convert' | string;
  createdAt: string;
  exists: boolean;
}

export interface VaultBackupProgress {
  vaultId: string;
  active: boolean;
  phase: 'scanning' | 'archiving' | 'finalizing' | 'done' | 'error';
  percent: number;
  processedFiles: number;
  totalFiles: number;
  processedBytes: number;
  totalBytes: number;
  currentFile: string;
  error: string | null;
  backupId: string | null;
  startedAt?: string;
  updatedAt?: string;
}

export interface KeyfileDownload {
  filename: string;
  fingerprint: string;
  content: string;
}

export interface VaultMountBlocker {
  pid: number;
  name: string;
  command: string;
  paths: string[];
  isAnodo: boolean;
  canKill: boolean;
}

export interface VaultBusyPayload {
  error: string;
  code: 'vault_busy';
  vaultId: string;
  vaultName: string;
  blockers: VaultMountBlocker[];
  canKillExternal: boolean;
  releasedAnodoCount: number;
  permissionDenied?: boolean;
}

export interface EncryptedVault {
  id: string;
  name: string;
  slug: string;
  description: string;
  ownerUsername: string;
  cipherDir: string;
  mountDir: string;
  engine: VaultEngine;
  keyMode: VaultKeyMode;
  keyfileFingerprint: string | null;
  keyfileCreatedAt: string | null;
  autoLockMinutes: number;
  idleSecondsRemaining: number | null;
  lastAccessedAt: string | null;
  lastBackupAt: string | null;
  backupCount: number;
  backupProgress?: VaultBackupProgress | null;
  hasKeyfileRecovery: boolean;
  hasKeyfileDownload?: boolean;
  keyfileBackupAvailable?: boolean;
  hasGocryptfsConf: boolean;
  initialized: boolean;
  relativeMountPath: string | null;
  mounted: boolean;
  cipherExists: boolean;
  mountExists: boolean;
  hasEncfsXml: boolean;
  lastOpenedAt: string | null;
  lastClosedAt: string | null;
  createdAt: string;
}

export interface SystemCapabilities {
  pythonPath: string | null;
  pythonVersion: string | null;
  systemctlAvailable: boolean;
  initSystem?: InitSystem;
  serviceManagerAvailable?: boolean;
  pamtesterAvailable: boolean;
  libpamAvailable: boolean;
  shadowReadable: boolean;
  osAuthReady: boolean;
  encfsAvailable: boolean;
  gocryptfsAvailable?: boolean;
  fusermountAvailable: boolean;
  upscAvailable: boolean;
  apcaccessAvailable: boolean;
  powerprofilesctlAvailable: boolean;
  cpupowerAvailable: boolean;
  tunedAvailable: boolean;
  openvpnAvailable: boolean;
  easyrsaAvailable: boolean;
  fastapiBaseDir: string;
  fileBrowserRoot: string;
  vaultBaseDir: string;
}

export type PowerProfileId = 'power-saver' | 'balanced' | 'performance';
export type PowerBackend = 'powerprofilesctl' | 'cpufreq' | 'tuned' | 'none';

export interface PowerStatusResponse {
  backend: PowerBackend;
  canChangeProfile: boolean;
  canShutdown: boolean;
  currentProfile: PowerProfileId | null;
  currentRaw: string | null;
  availableProfiles: PowerProfileId[];
  cpuGovernor: string | null;
  cpuFreq?: {
    supported: boolean;
    adjustable: boolean;
    driver: string | null;
    currentMhz: number | null;
    minMhz: number | null;
    maxMhz: number | null;
    availableGovernors: string[];
  };
  battery: BatterySummary;
  rules: {
    batteryLowThresholdPercent: number;
    batteryCriticalThresholdPercent: number;
    autoShutdownOnCriticalBattery: boolean;
    alertOnPowerDisconnect: boolean;
  };
}

export interface OpenVpnUser {
  username: string;
  email: string;
  notes: string;
  status: 'active' | 'revoked';
  createdAt: string;
  revokedAt: string | null;
  lastConnectedAt: string | null;
  hasProfile: boolean;
  certSource: 'easyrsa' | 'registro';
}

export interface OpenVpnActiveClient {
  commonName: string;
  realAddress: string;
  virtualAddress: string;
  bytesReceived: number;
  bytesSent: number;
  connectedSince: string;
}

export interface OpenVpnAccessLogEntry {
  id: string;
  username: string;
  action: 'connected' | 'disconnected' | 'created' | 'revoked' | 'restored';
  realAddress: string;
  virtualAddress: string;
  bytesReceived: number;
  bytesSent: number;
  timestamp: string;
  detail: string;
}

export interface OpenVpnStatusResponse {
  serviceState: ServiceState;
  serviceUnit: string;
  openvpnAvailable: boolean;
  easyrsaAvailable: boolean;
  systemctlAvailable: boolean;
  initSystem?: InitSystem;
  statusLogPath: string;
  statusLogReadable: boolean;
  easyrsaDir: string;
  activeClients: OpenVpnActiveClient[];
  users: OpenVpnUser[];
  accessLog: OpenVpnAccessLogEntry[];
}

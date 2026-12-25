import fs from 'node:fs';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  BatteryStatus,
  CpuSnapshot,
  DiskPartition,
  HostInfo,
  MemorySnapshot,
  OsUser,
  SystemCapabilities,
  TelemetryPoint,
  TelemetrySnapshot,
} from '../src/shared/types.ts';
import { canReadShadow, commandExists, detectLibPam } from './security.ts';
import { detectInitSystem } from './serviceControl.ts';

const execFileAsync = promisify(execFile);

interface CpuStatCounters {
  total: number;
  idle: number;
}

const HISTORY_LIMIT = 60;

export class TelemetryCollector {
  private prevTotal: CpuStatCounters | null = null;
  private prevCores: CpuStatCounters[] = [];
  private history: TelemetryPoint[] = [];
  private latestSnapshot: TelemetrySnapshot | null = null;
  private capabilities: SystemCapabilities;
  private encfsPath: string | null = null;
  private fusermountPath: string | null = null;
  private batteryProvider: (() => BatteryStatus) | null = null;

  constructor(fastapiBaseDir: string, fileBrowserRoot = process.cwd(), vaultBaseDir = process.cwd()) {
    this.capabilities = {
      pythonPath: null,
      pythonVersion: null,
      systemctlAvailable: false,
      initSystem: 'none',
      serviceManagerAvailable: false,
      pamtesterAvailable: false,
      libpamAvailable: false,
      shadowReadable: false,
      osAuthReady: false,
      encfsAvailable: false,
      fusermountAvailable: false,
      upscAvailable: false,
      apcaccessAvailable: false,
      powerprofilesctlAvailable: false,
      cpupowerAvailable: false,
      tunedAvailable: false,
      openvpnAvailable: false,
      easyrsaAvailable: false,
      fastapiBaseDir,
      fileBrowserRoot,
      vaultBaseDir,
    };
  }

  setBatteryProvider(provider: () => BatteryStatus): void {
    this.batteryProvider = provider;
  }

  getToolPaths(): { encfsPath: string | null; fusermountPath: string | null } {
    return { encfsPath: this.encfsPath, fusermountPath: this.fusermountPath };
  }

  async initCapabilities(): Promise<SystemCapabilities> {
    const [
      pythonPath,
      initInfo,
      pamtesterPath,
      encfsPath,
      fusermount3Path,
      fusermountPath,
      upscPath,
      apcaccessPath,
      powerprofilesctlPath,
      cpupowerPath,
      tunedPath,
      openvpnPath,
      easyrsaPath,
    ] = await Promise.all([
      commandExists('python3'),
      detectInitSystem(),
      commandExists('pamtester'),
      commandExists('encfs'),
      commandExists('fusermount3'),
      commandExists('fusermount'),
      commandExists('upsc'),
      commandExists('apcaccess'),
      commandExists('powerprofilesctl'),
      commandExists('cpupower'),
      commandExists('tuned-adm'),
      commandExists('openvpn'),
      commandExists('easyrsa'),
    ]);

    let pythonVersion: string | null = null;
    if (pythonPath) {
      try {
        const { stdout, stderr } = await execFileAsync(pythonPath, ['--version'], {
          timeout: 3000,
        });
        pythonVersion = (stdout || stderr).trim().replace(/^Python\s+/i, '') || null;
      } catch {
        pythonVersion = null;
      }
    }

    this.encfsPath = encfsPath;
    this.fusermountPath = fusermount3Path || fusermountPath;

    const pamtesterAvailable = Boolean(pamtesterPath);
    const libpamAvailable = detectLibPam();
    const shadowReadable = canReadShadow();
    const osAuthReady = shadowReadable && (pamtesterAvailable || (libpamAvailable && Boolean(pythonPath)));
    const serviceManagerAvailable = initInfo.initSystem !== 'none';

    this.capabilities = {
      pythonPath,
      pythonVersion,
      systemctlAvailable: serviceManagerAvailable,
      initSystem: initInfo.initSystem,
      serviceManagerAvailable,
      pamtesterAvailable,
      libpamAvailable,
      shadowReadable,
      osAuthReady,
      encfsAvailable: Boolean(encfsPath),
      fusermountAvailable: Boolean(this.fusermountPath),
      upscAvailable: Boolean(upscPath),
      apcaccessAvailable: Boolean(apcaccessPath),
      powerprofilesctlAvailable: Boolean(powerprofilesctlPath),
      cpupowerAvailable: Boolean(cpupowerPath),
      tunedAvailable: Boolean(tunedPath),
      openvpnAvailable: Boolean(openvpnPath),
      easyrsaAvailable: Boolean(easyrsaPath),
      fastapiBaseDir: this.capabilities.fastapiBaseDir,
      fileBrowserRoot: this.capabilities.fileBrowserRoot,
      vaultBaseDir: this.capabilities.vaultBaseDir,
    };

    return this.capabilities;
  }

  getCapabilities(): SystemCapabilities {
    return { ...this.capabilities };
  }

  private readProcCpuCounters(): { overall: CpuStatCounters; cores: CpuStatCounters[] } | null {
    try {
      const raw = fs.readFileSync('/proc/stat', 'utf8');
      const lines = raw.split('\n');
      let overall: CpuStatCounters | null = null;
      const cores: CpuStatCounters[] = [];

      for (const line of lines) {
        if (!line.startsWith('cpu')) continue;
        const parts = line.trim().split(/\s+/);
        const label = parts[0];
        const values = parts.slice(1).map((n) => Number(n) || 0);
        if (values.length < 4) continue;
        const idle = values[3] + (values[4] || 0);
        const total = values.reduce((acc, v) => acc + v, 0);
        if (label === 'cpu') {
          overall = { total, idle };
        } else if (/^cpu\d+$/.test(label)) {
          cores.push({ total, idle });
        }
      }

      if (!overall) return null;
      return { overall, cores };
    } catch {
      return null;
    }
  }

  private calcUsage(prev: CpuStatCounters | undefined, curr: CpuStatCounters): number {
    if (!prev) return 0;
    const totalDelta = curr.total - prev.total;
    const idleDelta = curr.idle - prev.idle;
    if (totalDelta <= 0) return 0;
    const pct = ((totalDelta - idleDelta) / totalDelta) * 100;
    return Math.max(0, Math.min(100, Number(pct.toFixed(1))));
  }

  private collectCpu(): CpuSnapshot {
    const cpuList = os.cpus();
    const load = os.loadavg();
    const counters = this.readProcCpuCounters();
    let usagePercent = 0;
    let cores: number[] = [];

    if (counters) {
      if (this.prevTotal) {
        usagePercent = this.calcUsage(this.prevTotal, counters.overall);
        cores = counters.cores.map((c, idx) => this.calcUsage(this.prevCores[idx], c));
      } else {
        // First sample baseline from cumulative counters
        usagePercent = this.calcUsage({ total: 0, idle: 0 }, counters.overall);
        cores = counters.cores.map((c) => this.calcUsage({ total: 0, idle: 0 }, c));
      }
      this.prevTotal = counters.overall;
      this.prevCores = counters.cores;
    } else {
      const ratios = cpuList.map((cpu) => {
        const times = cpu.times;
        const total = times.user + times.nice + times.sys + times.idle + times.irq;
        return total > 0 ? Number((((total - times.idle) / total) * 100).toFixed(1)) : 0;
      });
      cores = ratios;
      usagePercent =
        ratios.length > 0
          ? Number((ratios.reduce((a, b) => a + b, 0) / ratios.length).toFixed(1))
          : 0;
    }

    return {
      usagePercent,
      cores,
      model: cpuList[0]?.model || 'CPU genérica',
      coreCount: cpuList.length || 1,
      loadAvg1m: Number((load[0] || 0).toFixed(2)),
      loadAvg5m: Number((load[1] || 0).toFixed(2)),
      loadAvg15m: Number((load[2] || 0).toFixed(2)),
    };
  }

  private collectMemory(): MemorySnapshot {
    try {
      const raw = fs.readFileSync('/proc/meminfo', 'utf8');
      const map = new Map<string, number>();
      for (const line of raw.split('\n')) {
        const match = /^([A-Za-z_()]+):\s+(\d+)/.exec(line);
        if (match) {
          map.set(match[1], Number(match[2]) * 1024);
        }
      }
      const totalBytes = map.get('MemTotal') || os.totalmem();
      const availableBytes = map.get('MemAvailable') || map.get('MemFree') || os.freemem();
      const buffers = map.get('Buffers') || 0;
      const cached = map.get('Cached') || 0;
      const swapTotalBytes = map.get('SwapTotal') || 0;
      const swapFreeBytes = map.get('SwapFree') || 0;
      const usedBytes = Math.max(0, totalBytes - availableBytes);
      const swapUsedBytes = Math.max(0, swapTotalBytes - swapFreeBytes);

      return {
        totalBytes,
        usedBytes,
        availableBytes,
        cachedBytes: buffers + cached,
        swapTotalBytes,
        swapUsedBytes,
        usagePercent:
          totalBytes > 0 ? Number(((usedBytes / totalBytes) * 100).toFixed(1)) : 0,
        swapPercent:
          swapTotalBytes > 0 ? Number(((swapUsedBytes / swapTotalBytes) * 100).toFixed(1)) : 0,
      };
    } catch {
      const totalBytes = os.totalmem();
      const availableBytes = os.freemem();
      const usedBytes = Math.max(0, totalBytes - availableBytes);
      return {
        totalBytes,
        usedBytes,
        availableBytes,
        cachedBytes: 0,
        swapTotalBytes: 0,
        swapUsedBytes: 0,
        usagePercent:
          totalBytes > 0 ? Number(((usedBytes / totalBytes) * 100).toFixed(1)) : 0,
        swapPercent: 0,
      };
    }
  }

  private collectDisks(): DiskPartition[] {
    const partitions: DiskPartition[] = [];
    const seenMounts = new Set<string>();
    const virtualFs = new Set([
      'proc',
      'sysfs',
      'tmpfs',
      'devtmpfs',
      'devpts',
      'cgroup',
      'cgroup2',
      'mqueue',
      'hugetlbfs',
      'debugfs',
      'tracefs',
      'securityfs',
      'fusectl',
      'configfs',
      'binfmt_misc',
      'autofs',
      'pstore',
      'bpf',
      'nsfs',
      'ramfs',
      'squashfs',
      'rpc_pipefs',
    ]);

    try {
      const mountsRaw = fs.readFileSync('/proc/mounts', 'utf8');
      for (const line of mountsRaw.split('\n')) {
        if (!line.trim()) continue;
        const parts = line.split(/\s+/);
        const device = parts[0];
        const mount = parts[1];
        const fsType = parts[2];
        if (!device || !mount || !fsType) continue;
        if (virtualFs.has(fsType)) continue;
        if (seenMounts.has(mount)) continue;
        if (
          mount.startsWith('/proc') ||
          mount.startsWith('/sys') ||
          mount.startsWith('/dev') ||
          mount.startsWith('/etc/')
        ) {
          continue;
        }
        try {
          const stat = fs.statfsSync(mount);
          const totalBytes = Number(stat.blocks) * Number(stat.bsize);
          const availableBytes = Number(stat.bavail) * Number(stat.bsize);
          if (totalBytes <= 0) continue;
          const usedBytes = Math.max(0, totalBytes - Number(stat.bfree) * Number(stat.bsize));
          seenMounts.add(mount);
          partitions.push({
            mount,
            fsType,
            device,
            totalBytes,
            usedBytes,
            availableBytes,
            usagePercent: Number(((usedBytes / totalBytes) * 100).toFixed(1)),
          });
        } catch {
          // Ignore unreadable mounts
        }
      }
    } catch {
      // Fallback below
    }

    if (partitions.length === 0) {
      try {
        const stat = fs.statfsSync('/');
        const totalBytes = Number(stat.blocks) * Number(stat.bsize);
        const availableBytes = Number(stat.bavail) * Number(stat.bsize);
        const usedBytes = Math.max(0, totalBytes - Number(stat.bfree) * Number(stat.bsize));
        if (totalBytes > 0) {
          partitions.push({
            mount: '/',
            fsType: 'rootfs',
            device: '/',
            totalBytes,
            usedBytes,
            availableBytes,
            usagePercent: Number(((usedBytes / totalBytes) * 100).toFixed(1)),
          });
        }
      } catch {
        // Leave empty
      }
    }

    return partitions.sort((a, b) => (a.mount === '/' ? -1 : b.mount === '/' ? 1 : a.mount.localeCompare(b.mount)));
  }

  private getPrimaryIp(): string {
    const nets = os.networkInterfaces();
    for (const entries of Object.values(nets)) {
      if (!entries) continue;
      for (const info of entries) {
        if (info.family === 'IPv4' && !info.internal) {
          return info.address;
        }
      }
    }
    return '127.0.0.1';
  }

  private collectHostInfo(): HostInfo {
    return {
      hostname: os.hostname(),
      platform: os.type(),
      release: os.release(),
      arch: os.arch(),
      uptimeSeconds: Math.floor(os.uptime()),
      nodeVersion: process.version,
      pythonVersion: this.capabilities.pythonVersion,
      pythonPath: this.capabilities.pythonPath,
      systemctlAvailable: this.capabilities.systemctlAvailable,
      initSystem: this.capabilities.initSystem || 'none',
      serviceManagerAvailable: this.capabilities.serviceManagerAvailable ?? this.capabilities.systemctlAvailable,
      pamtesterAvailable: this.capabilities.pamtesterAvailable,
      fastapiBaseDir: this.capabilities.fastapiBaseDir,
      primaryIp: this.getPrimaryIp(),
    };
  }

  sample(): TelemetrySnapshot {
    const timestamp = Date.now();
    const cpu = this.collectCpu();
    const memory = this.collectMemory();
    const disks = this.collectDisks();
    const rootDisk = disks.find((d) => d.mount === '/') || disks[0];
    const primaryDiskPercent = rootDisk ? rootDisk.usagePercent : 0;

    const d = new Date(timestamp);
    const label = d.toLocaleTimeString('es-ES', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });

    const battery: BatteryStatus = this.batteryProvider
      ? this.batteryProvider()
      : {
          detected: false,
          source: 'none',
          deviceName: null,
          model: null,
          manufacturer: null,
          percent: null,
          state: 'not_detected',
          acOnline: null,
          powerWatts: null,
          voltageVolts: null,
          estimatedMinutesLeft: null,
          cycleCount: null,
          technology: null,
          checkedAt: new Date(timestamp).toISOString(),
        };

    const point: TelemetryPoint = {
      timestamp,
      label,
      cpuPercent: cpu.usagePercent,
      memoryPercent: memory.usagePercent,
      diskPercent: primaryDiskPercent,
      load1m: cpu.loadAvg1m,
      batteryPercent: battery.detected ? battery.percent : null,
    };

    this.history.push(point);
    if (this.history.length > HISTORY_LIMIT) {
      this.history.shift();
    }

    const snapshot: TelemetrySnapshot = {
      timestamp,
      cpu,
      memory,
      disks,
      primaryDiskPercent,
      battery,
      host: this.collectHostInfo(),
      history: [...this.history],
    };

    this.latestSnapshot = snapshot;
    return snapshot;
  }

  getLatest(): TelemetrySnapshot {
    if (!this.latestSnapshot) {
      return this.sample();
    }
    return this.latestSnapshot;
  }

  readProcessMemoryBytes(pid: number): number | null {
    try {
      const raw = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
      const match = /^VmRSS:\s+(\d+)\s+kB/m.exec(raw);
      if (match) {
        return Number(match[1]) * 1024;
      }
      return null;
    } catch {
      return null;
    }
  }
}

export function listOsUsers(): OsUser[] {
  const users: OsUser[] = [];
  const interactiveShells = ['/bin/bash', '/bin/sh', '/bin/zsh', '/usr/bin/zsh', '/usr/bin/fish'];

  try {
    const raw = fs.readFileSync('/etc/passwd', 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim() || line.startsWith('#')) continue;
      const parts = line.split(':');
      if (parts.length < 7) continue;
      const username = parts[0];
      const uid = Number(parts[2]);
      const gid = Number(parts[3]);
      const homeDir = parts[5];
      const shell = parts[6];
      if (!username || Number.isNaN(uid) || Number.isNaN(gid)) continue;

      const isRoot = uid === 0;
      const isHuman = uid >= 1000 && uid < 65000;
      const hasInteractiveShell = interactiveShells.includes(shell);

      if (isRoot || isHuman || hasInteractiveShell) {
        users.push({
          username,
          uid,
          gid,
          homeDir,
          shell,
          isSystemAccount: !isRoot && !isHuman,
        });
      }
    }
  } catch {
    // Fallback to current process user
    const info = os.userInfo();
    users.push({
      username: info.username,
      uid: info.uid,
      gid: info.gid,
      homeDir: info.homedir,
      shell: info.shell || '/bin/sh',
      isSystemAccount: info.uid !== 0 && info.uid < 1000,
    });
  }

  return users.sort((a, b) => {
    if (a.uid === 0) return -1;
    if (b.uid === 0) return 1;
    if (a.isSystemAccount !== b.isSystemAccount) return a.isSystemAccount ? 1 : -1;
    return a.username.localeCompare(b.username);
  });
}

export function getSuggestedOsUser(): string {
  try {
    return os.userInfo().username || process.env.USER || 'root';
  } catch {
    return process.env.USER || 'root';
  }
}

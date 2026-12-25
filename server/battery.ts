import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  BatteryChargeState,
  BatteryDischargeSession,
  BatteryStatus,
  BatterySummary,
  ServerEvent,
} from '../src/shared/types.ts';
import { generateId } from './security.ts';
import type { StateStore } from './store.ts';
import type { TelegramNotifier } from './telegram.ts';

const execFileAsync = promisify(execFile);

function readTrimmed(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch {
    return null;
  }
}

function readNumber(filePath: string): number | null {
  const val = readTrimmed(filePath);
  if (val === null) return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

export class BatteryMonitor {
  private store: StateStore;
  private telegram: TelegramNotifier;
  private onEvent: (evt: ServerEvent) => void;
  private upscAvailable = false;
  private apcaccessAvailable = false;
  private prevAcOnline: boolean | null = null;
  private lowAlertSentForCycle = false;
  private criticalAlertSentForCycle = false;
  private lastStatus: BatteryStatus;
  private lastPollTime = 0;

  constructor(
    store: StateStore,
    telegram: TelegramNotifier,
    onEvent: (evt: ServerEvent) => void
  ) {
    this.store = store;
    this.telegram = telegram;
    this.onEvent = onEvent;
    this.lastStatus = this.emptyStatus();
  }

  setCapabilities(opts: { upscAvailable: boolean; apcaccessAvailable: boolean }): void {
    this.upscAvailable = opts.upscAvailable;
    this.apcaccessAvailable = opts.apcaccessAvailable;
  }

  private emptyStatus(): BatteryStatus {
    return {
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
      checkedAt: new Date().toISOString(),
    };
  }

  private readFromSysfs(): BatteryStatus | null {
    const base = '/sys/class/power_supply';
    let entries: string[] = [];
    try {
      if (!fs.existsSync(base)) return null;
      entries = fs.readdirSync(base);
    } catch {
      return null;
    }

    let acOnline: boolean | null = null;
    let batDir: string | null = null;
    let batName: string | null = null;

    for (const name of entries) {
      const dir = path.join(base, name);
      const type = (readTrimmed(path.join(dir, 'type')) || '').toLowerCase();
      if (type === 'mains' || name.startsWith('AC') || name.startsWith('ADP')) {
        const online = readNumber(path.join(dir, 'online'));
        if (online !== null) {
          acOnline = acOnline === true ? true : online === 1;
        }
      } else if (type === 'battery' || type === 'ups') {
        const present = readNumber(path.join(dir, 'present'));
        if (present === 0) continue;
        if (!batDir) {
          batDir = dir;
          batName = name;
        }
      }
    }

    if (!batDir || !batName) return null;

    const rawStatus = (readTrimmed(path.join(batDir, 'status')) || '').toLowerCase();
    let percent = readNumber(path.join(batDir, 'capacity'));
    const energyNow = readNumber(path.join(batDir, 'energy_now'));
    const energyFull = readNumber(path.join(batDir, 'energy_full'));
    const chargeNow = readNumber(path.join(batDir, 'charge_now'));
    const chargeFull = readNumber(path.join(batDir, 'charge_full'));

    if (percent === null) {
      if (energyNow !== null && energyFull && energyFull > 0) {
        percent = Number(((energyNow / energyFull) * 100).toFixed(1));
      } else if (chargeNow !== null && chargeFull && chargeFull > 0) {
        percent = Number(((chargeNow / chargeFull) * 100).toFixed(1));
      }
    }
    if (percent !== null) {
      percent = Math.max(0, Math.min(100, Number(percent.toFixed(1))));
    }

    const voltageUw = readNumber(path.join(batDir, 'voltage_now'));
    const currentUa = readNumber(path.join(batDir, 'current_now'));
    const powerUw = readNumber(path.join(batDir, 'power_now'));

    const voltageVolts = voltageUw !== null ? Number((voltageUw / 1_000_000).toFixed(2)) : null;
    let powerWatts: number | null = null;
    if (powerUw !== null && powerUw > 0) {
      powerWatts = Number((powerUw / 1_000_000).toFixed(2));
    } else if (voltageUw !== null && currentUa !== null && currentUa > 0) {
      powerWatts = Number(((voltageUw / 1_000_000) * (currentUa / 1_000_000)).toFixed(2));
    }

    let state: BatteryChargeState = 'unknown';
    if (rawStatus.includes('discharg')) {
      state = 'discharging';
      if (acOnline === null) acOnline = false;
    } else if (rawStatus.includes('charg')) {
      state = 'charging';
      if (acOnline === null) acOnline = true;
    } else if (rawStatus.includes('full')) {
      state = 'full';
      if (acOnline === null) acOnline = true;
    } else if (acOnline === true) {
      state = 'ac_online';
    } else if (acOnline === false) {
      state = 'discharging';
    }

    let estimatedMinutesLeft: number | null = null;
    if (state === 'discharging') {
      if (energyNow !== null && powerUw && powerUw > 0) {
        estimatedMinutesLeft = Math.max(0, Math.round((energyNow / powerUw) * 60));
      } else if (chargeNow !== null && currentUa && currentUa > 0) {
        estimatedMinutesLeft = Math.max(0, Math.round((chargeNow / currentUa) * 60));
      }
    }

    return {
      detected: true,
      source: 'sysfs',
      deviceName: batName,
      model: readTrimmed(path.join(batDir, 'model_name')),
      manufacturer: readTrimmed(path.join(batDir, 'manufacturer')),
      percent,
      state,
      acOnline,
      powerWatts,
      voltageVolts,
      estimatedMinutesLeft,
      cycleCount: readNumber(path.join(batDir, 'cycle_count')),
      technology: readTrimmed(path.join(batDir, 'technology')),
      checkedAt: new Date().toISOString(),
    };
  }

  private async readFromNut(): Promise<BatteryStatus | null> {
    if (!this.upscAvailable) return null;
    try {
      let upsName = (process.env.NUT_UPS_NAME || '').trim();
      if (!upsName) {
        const list = await execFileAsync('upsc', ['-l'], { timeout: 3000 });
        upsName = list.stdout.trim().split('\n')[0]?.trim() || '';
      }
      if (!upsName || !/^[a-zA-Z0-9._@-]+$/.test(upsName)) return null;

      const { stdout } = await execFileAsync('upsc', [upsName], { timeout: 3000 });
      const map = new Map<string, string>();
      for (const line of stdout.split('\n')) {
        const idx = line.indexOf(':');
        if (idx === -1) continue;
        map.set(line.slice(0, idx).trim(), line.slice(idx + 1).trim());
      }

      const upsStatus = (map.get('ups.status') || '').toUpperCase();
      const onBattery = upsStatus.includes('OB');
      const online = upsStatus.includes('OL') && !onBattery;
      const charging = upsStatus.includes('CHRG');
      const percentRaw = Number(map.get('battery.charge'));
      const runtimeSec = Number(map.get('battery.runtime'));
      const voltage = Number(map.get('battery.voltage'));
      const power = Number(map.get('ups.realpower'));

      let state: BatteryChargeState = 'unknown';
      if (onBattery) state = 'discharging';
      else if (charging) state = 'charging';
      else if (online && percentRaw >= 99) state = 'full';
      else if (online) state = 'ac_online';

      return {
        detected: true,
        source: 'nut',
        deviceName: upsName,
        model: map.get('ups.model') || map.get('device.model') || null,
        manufacturer: map.get('ups.mfr') || map.get('device.mfr') || null,
        percent: Number.isFinite(percentRaw) ? Math.max(0, Math.min(100, percentRaw)) : null,
        state,
        acOnline: onBattery ? false : online ? true : null,
        powerWatts: Number.isFinite(power) ? power : null,
        voltageVolts: Number.isFinite(voltage) ? voltage : null,
        estimatedMinutesLeft: Number.isFinite(runtimeSec) ? Math.round(runtimeSec / 60) : null,
        cycleCount: null,
        technology: map.get('battery.type') || 'UPS',
        checkedAt: new Date().toISOString(),
      };
    } catch {
      return null;
    }
  }

  private async readFromApcAccess(): Promise<BatteryStatus | null> {
    if (!this.apcaccessAvailable) return null;
    try {
      const { stdout } = await execFileAsync('apcaccess', ['status'], { timeout: 3000 });
      const map = new Map<string, string>();
      for (const line of stdout.split('\n')) {
        const idx = line.indexOf(':');
        if (idx === -1) continue;
        map.set(line.slice(0, idx).trim().toUpperCase(), line.slice(idx + 1).trim());
      }
      const statusText = (map.get('STATUS') || '').toUpperCase();
      const onBattery = statusText.includes('ONBATT');
      const online = statusText.includes('ONLINE') && !onBattery;
      const bcharge = parseFloat(map.get('BCHARGE') || '');
      const timeLeft = parseFloat(map.get('TIMELEFT') || '');
      const battv = parseFloat(map.get('BATTV') || '');
      const nompower = parseFloat(map.get('NOMPOWER') || '');
      const loadpct = parseFloat(map.get('LOADPCT') || '');
      const watts =
        Number.isFinite(nompower) && Number.isFinite(loadpct)
          ? Number(((nompower * loadpct) / 100).toFixed(1))
          : null;

      return {
        detected: true,
        source: 'apcupsd',
        deviceName: map.get('UPSNAME') || 'APC UPS',
        model: map.get('MODEL') || null,
        manufacturer: 'APC',
        percent: Number.isFinite(bcharge) ? Math.max(0, Math.min(100, bcharge)) : null,
        state: onBattery ? 'discharging' : online ? (bcharge >= 99 ? 'full' : 'ac_online') : 'unknown',
        acOnline: onBattery ? false : online ? true : null,
        powerWatts: watts,
        voltageVolts: Number.isFinite(battv) ? battv : null,
        estimatedMinutesLeft: Number.isFinite(timeLeft) ? Math.round(timeLeft) : null,
        cycleCount: null,
        technology: 'UPS',
        checkedAt: new Date().toISOString(),
      };
    } catch {
      return null;
    }
  }

  async poll(force = false): Promise<BatteryStatus> {
    const now = Date.now();
    // Avoid hammering external upsc/apcaccess commands every 2s
    if (!force && now - this.lastPollTime < 4000 && this.lastStatus.source !== 'sysfs') {
      return this.lastStatus;
    }
    this.lastPollTime = now;

    let status = this.readFromSysfs();
    if (!status) status = await this.readFromNut();
    if (!status) status = await this.readFromApcAccess();
    if (!status) status = this.emptyStatus();

    this.lastStatus = status;
    this.evaluateTransitions(status);
    return status;
  }

  private evaluateTransitions(status: BatteryStatus): void {
    const data = this.store.getData();
    const rules = data.telegram.rules;

    if (!status.detected) {
      this.prevAcOnline = null;
      return;
    }

    const isOnBattery = status.acOnline === false || status.state === 'discharging';
    const isPluggedIn = status.acOnline === true;
    const nowIso = new Date().toISOString();

    // AC power disconnected -> start discharge cycle
    if (isOnBattery && this.prevAcOnline !== false) {
      this.lowAlertSentForCycle = false;
      this.criticalAlertSentForCycle = false;

      if (!data.activeBatterySession) {
        data.activeBatterySession = {
          id: generateId('bat'),
          deviceName: status.deviceName || status.model || 'Batería',
          source: status.source,
          disconnectedAt: nowIso,
          endedAt: null,
          startPercent: status.percent,
          endPercent: null,
          minPercent: status.percent,
          durationSeconds: 0,
          reason: 'active',
          shutdownTriggered: false,
        };
        this.store.save();
      }

      const detail = `Alimentación externa desconectada en ${status.deviceName || 'batería'}${
        status.percent !== null ? ` · Carga actual: ${status.percent}%` : ''
      }`;
      const evt = this.store.addEvent('warning', 'energia', 'sistema', 'Energía', 'Corte de alimentación / cargador desconectado', detail);
      this.onEvent(evt);
      if (rules.alertOnPowerDisconnect) {
        this.telegram.notifyEvent('power', '⚡ Alimentación desconectada', detail, 'power_unplugged');
      }
    }

    // Update active discharge session duration & min %
    if (data.activeBatterySession && isOnBattery) {
      const startMs = new Date(data.activeBatterySession.disconnectedAt).getTime();
      data.activeBatterySession.durationSeconds = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
      if (status.percent !== null) {
        if (
          data.activeBatterySession.minPercent === null ||
          status.percent < data.activeBatterySession.minPercent
        ) {
          data.activeBatterySession.minPercent = status.percent;
        }
      }
    }

    // Low battery warning
    if (
      isOnBattery &&
      status.percent !== null &&
      status.percent <= rules.batteryLowThresholdPercent &&
      !this.lowAlertSentForCycle
    ) {
      this.lowAlertSentForCycle = true;
      const detail = `Batería baja: ${status.percent}% (umbral ${rules.batteryLowThresholdPercent}%)${
        status.estimatedMinutesLeft !== null ? ` · ~${status.estimatedMinutesLeft} min restantes` : ''
      }`;
      const evt = this.store.addEvent('warning', 'energia', 'sistema', 'Energía', 'Nivel bajo de batería', detail);
      this.onEvent(evt);
      this.telegram.notifyEvent('power', '🪫 Batería baja', detail, 'battery_low');
    }

    // Critical battery threshold & optional shutdown
    if (
      isOnBattery &&
      status.percent !== null &&
      status.percent <= rules.batteryCriticalThresholdPercent &&
      !this.criticalAlertSentForCycle
    ) {
      this.criticalAlertSentForCycle = true;
      const shutdownEnabled = rules.autoShutdownOnCriticalBattery;
      const session = data.activeBatterySession;
      if (session) {
        const startMs = new Date(session.disconnectedAt).getTime();
        const completed: BatteryDischargeSession = {
          ...session,
          endedAt: nowIso,
          endPercent: status.percent,
          minPercent: Math.min(session.minPercent ?? status.percent, status.percent),
          durationSeconds: Math.max(0, Math.floor((Date.now() - startMs) / 1000)),
          reason: 'low_battery_shutdown',
          shutdownTriggered: shutdownEnabled,
        };
        data.activeBatterySession = null;
        this.store.addBatterySession(completed);
      }

      const detail = `Batería crítica: ${status.percent}% (umbral ${rules.batteryCriticalThresholdPercent}%)${
        shutdownEnabled ? ' · Orden de apagado iniciada.' : ' · Apagado automático desactivado.'
      }`;
      const evt = this.store.addEvent('critical', 'energia', 'sistema', 'Energía', 'Nivel crítico de batería', detail);
      this.onEvent(evt);

      if (shutdownEnabled) {
        const tgMsg = `🛑 [Ánodo] Apagado automático por batería crítica\n${detail}`;
        void this.telegram.sendMessage(tgMsg, { force: true, actor: 'sistema' }).finally(() => {
          if (typeof process.getuid === 'function' && process.getuid() === 0) {
            setTimeout(() => {
              execFile('shutdown', ['-h', 'now', 'Apagado por batería baja (Ánodo)'], { timeout: 5000 }, () => {});
            }, 1000);
          }
        });
      } else {
        this.telegram.notifyEvent('power', '🚨 Batería crítica', detail);
      }
    }

    // AC power restored -> close active discharge session
    if (isPluggedIn && this.prevAcOnline === false && data.activeBatterySession) {
      const session = data.activeBatterySession;
      const startMs = new Date(session.disconnectedAt).getTime();
      const durationSeconds = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
      const completed: BatteryDischargeSession = {
        ...session,
        endedAt: nowIso,
        endPercent: status.percent,
        minPercent: status.percent !== null
          ? Math.min(session.minPercent ?? status.percent, status.percent)
          : session.minPercent,
        durationSeconds,
        reason: 'power_restored',
        shutdownTriggered: false,
      };
      data.activeBatterySession = null;
      this.store.addBatterySession(completed);

      const mins = Math.floor(durationSeconds / 60);
      const secs = durationSeconds % 60;
      const detail = `Alimentación restaurada tras ${mins}m ${secs}s en batería${
        status.percent !== null ? ` · Carga actual: ${status.percent}%` : ''
      }`;
      const evt = this.store.addEvent('info', 'energia', 'sistema', 'Energía', 'Alimentación eléctrica restaurada', detail);
      this.onEvent(evt);
      if (rules.alertOnPowerDisconnect) {
        this.telegram.notifyEvent('power', '🔌 Alimentación restaurada', detail, 'power_restored');
      }
    }

    this.prevAcOnline = status.acOnline;
  }

  getLatest(): BatteryStatus {
    return this.lastStatus;
  }

  getSummary(): BatterySummary {
    const data = this.store.getData();
    const sessions = data.batterySessions;
    const totalCycles = sessions.length;
    const durations = sessions.map((s) => s.durationSeconds);
    const avgDurationSeconds =
      totalCycles > 0 ? Math.round(durations.reduce((a, b) => a + b, 0) / totalCycles) : 0;
    const maxDurationSeconds = totalCycles > 0 ? Math.max(...durations) : 0;
    const lowBatteryShutdownCount = sessions.filter((s) => s.reason === 'low_battery_shutdown').length;

    return {
      current: this.lastStatus,
      activeSession: data.activeBatterySession,
      sessions,
      totalCycles,
      avgDurationSeconds,
      maxDurationSeconds,
      lowBatteryShutdownCount,
    };
  }
}

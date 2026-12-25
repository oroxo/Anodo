import fs from 'node:fs';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  PowerBackend,
  PowerProfileId,
  PowerStatusResponse,
  ServerEvent,
} from '../src/shared/types.ts';
import type { StateStore } from './store.ts';
import type { BatteryMonitor } from './battery.ts';
import type { TelegramNotifier } from './telegram.ts';

const execFileAsync = promisify(execFile);

const VALID_PROFILES: PowerProfileId[] = ['power-saver', 'balanced', 'performance'];

const PROFILE_LABELS: Record<PowerProfileId, string> = {
  'power-saver': 'Ahorro de energía',
  balanced: 'Equilibrado',
  performance: 'Alto rendimiento',
};

const GOVERNOR_PATH = '/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor';
const AVAILABLE_GOV_PATH = '/sys/devices/system/cpu/cpu0/cpufreq/scaling_available_governors';

export function mapProfileAlias(raw: string): PowerProfileId | null {
  const clean = raw.trim().toLowerCase();
  if (clean === 'power-saver' || clean === 'ahorro' || clean === 'powersave' || clean === 'eco') {
    return 'power-saver';
  }
  if (clean === 'balanced' || clean === 'equilibrado' || clean === 'balance' || clean === 'normal') {
    return 'balanced';
  }
  if (clean === 'performance' || clean === 'rendimiento' || clean === 'alto' || clean === 'perf') {
    return 'performance';
  }
  return null;
}

export class PowerManager {
  private store: StateStore;
  private batteryMonitor: BatteryMonitor;
  private telegram: TelegramNotifier;
  private onEvent: (evt: ServerEvent) => void;
  private powerprofilesctlAvailable = false;
  private cpupowerAvailable = false;
  private tunedAvailable = false;

  constructor(
    store: StateStore,
    batteryMonitor: BatteryMonitor,
    telegram: TelegramNotifier,
    onEvent: (evt: ServerEvent) => void
  ) {
    this.store = store;
    this.batteryMonitor = batteryMonitor;
    this.telegram = telegram;
    this.onEvent = onEvent;
  }

  setCapabilities(opts: {
    powerprofilesctlAvailable: boolean;
    cpupowerAvailable: boolean;
    tunedAvailable: boolean;
  }): void {
    this.powerprofilesctlAvailable = opts.powerprofilesctlAvailable;
    this.cpupowerAvailable = opts.cpupowerAvailable;
    this.tunedAvailable = opts.tunedAvailable;
  }

  private readTrimmed(filePath: string): string | null {
    try {
      return fs.readFileSync(filePath, 'utf8').trim() || null;
    } catch {
      return null;
    }
  }

  private governorToProfile(gov: string | null): PowerProfileId | null {
    if (!gov) return null;
    const lower = gov.toLowerCase();
    if (lower === 'powersave') return 'power-saver';
    if (lower === 'performance') return 'performance';
    if (lower === 'schedutil' || lower === 'ondemand' || lower === 'conservative') return 'balanced';
    return null;
  }

  private profileToGovernor(profile: PowerProfileId, available: string[]): string | null {
    if (profile === 'power-saver') {
      if (available.includes('powersave')) return 'powersave';
      if (available.includes('conservative')) return 'conservative';
      return available[0] || null;
    }
    if (profile === 'performance') {
      if (available.includes('performance')) return 'performance';
      return available[0] || null;
    }
    if (available.includes('schedutil')) return 'schedutil';
    if (available.includes('ondemand')) return 'ondemand';
    if (available.includes('balanced')) return 'balanced';
    return available.includes('powersave') ? 'powersave' : available[0] || null;
  }

  private isRoot(): boolean {
    return typeof process.getuid === 'function' && process.getuid() === 0;
  }

  async getStatus(): Promise<PowerStatusResponse> {
    const cpuGovernor = this.readTrimmed(GOVERNOR_PATH);
    let backend: PowerBackend = 'none';
    let currentProfile: PowerProfileId | null = null;
    let currentRaw: string | null = cpuGovernor;
    let availableProfiles: PowerProfileId[] = [];
    let canChangeProfile = false;

    if (this.powerprofilesctlAvailable) {
      try {
        const { stdout } = await execFileAsync('powerprofilesctl', ['get'], { timeout: 3000 });
        const raw = stdout.trim().toLowerCase();
        backend = 'powerprofilesctl';
        currentRaw = raw;
        currentProfile = mapProfileAlias(raw);
        availableProfiles = ['power-saver', 'balanced', 'performance'];
        canChangeProfile = true;
      } catch {
        // Fall through to next backend
      }
    }

    if (backend === 'none' && this.tunedAvailable) {
      try {
        const { stdout } = await execFileAsync('tuned-adm', ['active'], { timeout: 3000 });
        const match = /Current active profile:\s*(.+)/i.exec(stdout);
        const raw = match?.[1]?.trim() || '';
        backend = 'tuned';
        currentRaw = raw || null;
        if (/powersave|power-saver/i.test(raw)) currentProfile = 'power-saver';
        else if (/performance|latency/i.test(raw)) currentProfile = 'performance';
        else if (raw) currentProfile = 'balanced';
        availableProfiles = ['power-saver', 'balanced', 'performance'];
        canChangeProfile = this.isRoot();
      } catch {
        // Fall through
      }
    }

    if (backend === 'none' && cpuGovernor) {
      backend = 'cpufreq';
      currentRaw = cpuGovernor;
      currentProfile = this.governorToProfile(cpuGovernor);
      const availRaw = this.readTrimmed(AVAILABLE_GOV_PATH);
      const availList = availRaw ? availRaw.split(/\s+/).filter(Boolean) : [cpuGovernor];
      const set = new Set<PowerProfileId>();
      for (const g of availList) {
        const mapped = this.governorToProfile(g);
        if (mapped) set.add(mapped);
      }
      availableProfiles = VALID_PROFILES.filter((p) => set.has(p));
      canChangeProfile = this.isRoot() || this.cpupowerAvailable;
    }

    const rules = this.store.getData().telegram.rules;
    const battery = this.batteryMonitor.getSummary();

    return {
      backend,
      canChangeProfile,
      canShutdown: this.isRoot(),
      currentProfile,
      currentRaw,
      availableProfiles,
      cpuGovernor,
      battery,
      rules: {
        batteryLowThresholdPercent: rules.batteryLowThresholdPercent,
        batteryCriticalThresholdPercent: rules.batteryCriticalThresholdPercent,
        autoShutdownOnCriticalBattery: rules.autoShutdownOnCriticalBattery,
        alertOnPowerDisconnect: rules.alertOnPowerDisconnect,
      },
    };
  }

  async setProfile(
    profile: PowerProfileId,
    actor: string,
    actorRole: string
  ): Promise<{ ok: boolean; message: string; status: PowerStatusResponse }> {
    if (!VALID_PROFILES.includes(profile)) {
      throw new Error('Perfil de energía inválido.');
    }

    const statusBefore = await this.getStatus();
    if (statusBefore.backend === 'none') {
      return {
        ok: false,
        message:
          'Este entorno no expone control de perfiles de energía (powerprofilesctl, tuned-adm o cpufreq).',
        status: statusBefore,
      };
    }

    try {
      if (statusBefore.backend === 'powerprofilesctl') {
        await execFileAsync('powerprofilesctl', ['set', profile], { timeout: 5000 });
      } else if (statusBefore.backend === 'tuned') {
        const tunedName =
          profile === 'power-saver'
            ? 'powersave'
            : profile === 'performance'
              ? 'throughput-performance'
              : 'balanced';
        await execFileAsync('tuned-adm', ['profile', tunedName], { timeout: 6000 });
      } else if (statusBefore.backend === 'cpufreq') {
        const availRaw = this.readTrimmed(AVAILABLE_GOV_PATH) || '';
        const availList = availRaw.split(/\s+/).filter(Boolean);
        const targetGov = this.profileToGovernor(profile, availList);
        if (!targetGov) {
          throw new Error('No hay un gobernador de CPU compatible para ese perfil.');
        }
        if (this.cpupowerAvailable) {
          await execFileAsync('cpupower', ['frequency-set', '-g', targetGov], { timeout: 5000 });
        } else {
          // Write directly to each cpu scaling_governor file (requires root)
          const cpuRoot = '/sys/devices/system/cpu';
          const entries = fs.readdirSync(cpuRoot).filter((e) => /^cpu\d+$/.test(e));
          for (const cpu of entries) {
            const govFile = `${cpuRoot}/${cpu}/cpufreq/scaling_governor`;
            if (fs.existsSync(govFile)) {
              fs.writeFileSync(govFile, targetGov, 'utf8');
            }
          }
        }
      }

      const label = PROFILE_LABELS[profile];
      const evt = this.store.addEvent(
        'info',
        'energia',
        actor,
        actorRole,
        `Perfil de energía cambiado: ${label}`,
        `Backend: ${statusBefore.backend}`
      );
      this.onEvent(evt);
      const statusAfter = await this.getStatus();
      return {
        ok: true,
        message: `Perfil cambiado a "${label}".`,
        status: statusAfter,
      };
    } catch (err) {
      const detail = err instanceof Error ? err.message : 'Error aplicando perfil de energía.';
      const evt = this.store.addEvent(
        'warning',
        'energia',
        actor,
        actorRole,
        'No se pudo cambiar el perfil de energía',
        detail.slice(0, 180)
      );
      this.onEvent(evt);
      return {
        ok: false,
        message:
          'No se pudo cambiar el perfil de energía (verifica privilegios del servicio o power-profiles-daemon).',
        status: await this.getStatus(),
      };
    }
  }

  updateBatterySettings(
    patch: {
      batteryLowThresholdPercent?: number;
      batteryCriticalThresholdPercent?: number;
      autoShutdownOnCriticalBattery?: boolean;
      alertOnPowerDisconnect?: boolean;
    },
    actor: string,
    actorRole: string
  ): PowerStatusResponse['rules'] {
    const rules = this.store.getData().telegram.rules;
    if (typeof patch.batteryLowThresholdPercent === 'number') {
      rules.batteryLowThresholdPercent = Math.min(
        95,
        Math.max(5, Math.round(patch.batteryLowThresholdPercent))
      );
    }
    if (typeof patch.batteryCriticalThresholdPercent === 'number') {
      rules.batteryCriticalThresholdPercent = Math.min(
        50,
        Math.max(2, Math.round(patch.batteryCriticalThresholdPercent))
      );
    }
    if (rules.batteryCriticalThresholdPercent >= rules.batteryLowThresholdPercent) {
      rules.batteryCriticalThresholdPercent = Math.max(2, rules.batteryLowThresholdPercent - 1);
    }
    if (typeof patch.autoShutdownOnCriticalBattery === 'boolean') {
      rules.autoShutdownOnCriticalBattery = patch.autoShutdownOnCriticalBattery;
    }
    if (typeof patch.alertOnPowerDisconnect === 'boolean') {
      rules.alertOnPowerDisconnect = patch.alertOnPowerDisconnect;
    }
    this.store.save();

    const evt = this.store.addEvent(
      'info',
      'energia',
      actor,
      actorRole,
      'Reglas de energía actualizadas',
      `Aviso bajo: ${rules.batteryLowThresholdPercent}% · Apagado crítico: ${rules.batteryCriticalThresholdPercent}% · Auto-apagado: ${rules.autoShutdownOnCriticalBattery ? 'sí' : 'no'}`
    );
    this.onEvent(evt);
    return {
      batteryLowThresholdPercent: rules.batteryLowThresholdPercent,
      batteryCriticalThresholdPercent: rules.batteryCriticalThresholdPercent,
      autoShutdownOnCriticalBattery: rules.autoShutdownOnCriticalBattery,
      alertOnPowerDisconnect: rules.alertOnPowerDisconnect,
    };
  }

  async requestShutdown(
    reason: string,
    actor: string,
    actorRole: string
  ): Promise<{ ok: boolean; notified: boolean; message: string }> {
    const host = os.hostname();
    const battery = this.batteryMonitor.getLatest();
    const batteryLine = battery.detected
      ? `Batería: ${battery.percent ?? '—'}% (${battery.state})`
      : null;

    const cleanReason = reason.trim().slice(0, 160) || 'Orden manual desde Ánodo';
    const detail = [cleanReason, `Solicitado por: ${actor} (${actorRole})`, batteryLine]
      .filter(Boolean)
      .join(' · ');

    const evt = this.store.addEvent(
      'critical',
      'energia',
      actor,
      actorRole,
      'Orden de apagado del servidor',
      detail
    );
    this.onEvent(evt);

    const tgMessage = [
      `🛑 [Ánodo · ${host}] Apagado del servidor iniciado`,
      `Motivo: ${cleanReason}`,
      `Solicitado por: ${actor} (${actorRole})`,
      batteryLine,
    ]
      .filter(Boolean)
      .join('\n');

    const tgRes = await this.telegram.sendMessage(tgMessage, { force: true, actor });

    if (!this.isRoot()) {
      return {
        ok: false,
        notified: tgRes.ok,
        message: tgRes.ok
          ? 'Se envió el aviso de apagado por Telegram, pero este proceso no tiene privilegios root para apagar la máquina.'
          : 'Este proceso no tiene privilegios root para apagar la máquina (ejecuta Ánodo como servicio systemd con permisos).',
      };
    }

    // Schedule graceful poweroff 2s later so HTTP/Telegram responses flush cleanly
    setTimeout(() => {
      execFile('shutdown', ['-h', 'now', `Apagado solicitado por ${actor}`], { timeout: 5000 }, (err) => {
        if (!err) return;
        execFile('systemctl', ['poweroff'], { timeout: 5000 }, (err2) => {
          if (!err2) return;
          execFile('poweroff', [], { timeout: 5000 }, () => {});
        });
      });
    }, 2000);

    return {
      ok: true,
      notified: tgRes.ok,
      message: 'Notificación enviada y orden de apagado programada en el servidor.',
    };
  }
}

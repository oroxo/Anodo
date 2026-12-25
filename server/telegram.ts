import type {
  ServerEvent,
  TelegramConfigView,
  TelegramRules,
  TelemetrySnapshot,
} from '../src/shared/types.ts';
import { maskSecret, timingSafeStringEqual } from './security.ts';
import type { StateStore } from './store.ts';

export type TelegramCommandHandler = (
  command: string,
  args: string,
  chatId: string
) => Promise<string | null>;

interface TelegramUpdate {
  update_id: number;
  message?: {
    chat?: { id?: number | string };
    from?: { username?: string; first_name?: string };
    text?: string;
    date?: number;
  };
}

export class TelegramNotifier {
  private store: StateStore;
  private cooldowns = new Map<string, number>();
  private sustainedCpuCount = 0;
  private onEvent: (evt: ServerEvent) => void;
  private commandHandler: TelegramCommandHandler | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private pollingInFlight = false;
  private pollingStopped = false;
  private lastUpdateId = 0;
  private offsetInitialized = false;
  private commandsStatus: string | null = 'En espera de configuración';

  constructor(store: StateStore, onEvent: (evt: ServerEvent) => void) {
    this.store = store;
    this.onEvent = onEvent;
  }

  setCommandHandler(handler: TelegramCommandHandler): void {
    this.commandHandler = handler;
  }

  private getEffectiveCredentials(): {
    token: string;
    chatId: string;
    envOverride: boolean;
  } {
    const envToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
    const envChatId = (process.env.TELEGRAM_CHAT_ID || '').trim();
    const stored = this.store.getData().telegram;
    if (envToken && envChatId) {
      return { token: envToken, chatId: envChatId, envOverride: true };
    }
    return {
      token: stored.botToken.trim(),
      chatId: stored.chatId.trim(),
      envOverride: false,
    };
  }

  private isCommandsActive(): boolean {
    const stored = this.store.getData().telegram;
    const creds = this.getEffectiveCredentials();
    return Boolean(
      stored.enabled &&
        stored.rules.enableCommands &&
        creds.token.length > 0 &&
        creds.chatId.length > 0
    );
  }

  startPolling(): void {
    if (this.pollTimer) return;
    this.pollingStopped = false;
    this.scheduleNextPoll(1500);
  }

  stopPolling(): void {
    this.pollingStopped = true;
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private scheduleNextPoll(delayMs: number): void {
    if (this.pollingStopped) return;
    if (this.pollTimer) clearTimeout(this.pollTimer);
    this.pollTimer = setTimeout(() => {
      void this.pollOnce();
    }, delayMs);
  }

  private async pollOnce(): Promise<void> {
    if (this.pollingStopped || this.pollingInFlight) {
      this.scheduleNextPoll(4000);
      return;
    }

    if (!this.isCommandsActive() || !this.commandHandler) {
      this.commandsStatus = this.store.getData().telegram.rules.enableCommands
        ? 'En pausa (activa Telegram y configura token/Chat ID)'
        : 'Comandos desactivados por el administrador';
      this.offsetInitialized = false;
      this.scheduleNextPoll(5000);
      return;
    }

    const { token, chatId: authorizedChatId } = this.getEffectiveCredentials();
    this.pollingInFlight = true;

    try {
      // On first poll, skip historical backlog so stale commands (e.g. /apagar confirmar) never replay on boot.
      const offsetParam = this.offsetInitialized ? `&offset=${this.lastUpdateId + 1}` : '&offset=-1';
      const url = `https://api.telegram.org/bot${encodeURIComponent(token)}/getUpdates?timeout=0&limit=10${offsetParam}`;
      const response = await fetch(url, {
        method: 'GET',
        signal: AbortSignal.timeout(8000),
      });

      if (!response.ok) {
        this.commandsStatus = `Error consultando updates (HTTP ${response.status})`;
        this.scheduleNextPoll(10_000);
        return;
      }

      const body = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        result?: TelegramUpdate[];
      };

      if (!body.ok || !Array.isArray(body.result)) {
        this.commandsStatus = 'Respuesta inválida de api.telegram.org';
        this.scheduleNextPoll(10_000);
        return;
      }

      this.commandsStatus = 'Escuchando comandos del chat autorizado';

      if (!this.offsetInitialized) {
        if (body.result.length > 0) {
          this.lastUpdateId = body.result[body.result.length - 1].update_id;
        }
        this.offsetInitialized = true;
        this.scheduleNextPoll(3500);
        return;
      }

      for (const update of body.result) {
        if (update.update_id > this.lastUpdateId) {
          this.lastUpdateId = update.update_id;
        }
        const msg = update.message;
        const text = (msg?.text || '').trim();
        const incomingChatId = String(msg?.chat?.id ?? '');
        if (!text.startsWith('/') || !incomingChatId) continue;

        // Strict authorization check: only the configured Chat ID may run commands
        if (!timingSafeStringEqual(incomingChatId, authorizedChatId)) {
          const lastWarn = this.cooldowns.get(`tg_unauth_${incomingChatId}`) || 0;
          if (Date.now() - lastWarn > 5 * 60_000) {
            this.cooldowns.set(`tg_unauth_${incomingChatId}`, Date.now());
            const evt = this.store.addEvent(
              'warning',
              'seguridad',
              msg?.from?.username || `chat:${incomingChatId}`,
              'Telegram',
              'Comando Telegram no autorizado bloqueado',
              `Se ignoró un comando proveniente de un Chat ID distinto al autorizado.`
            );
            this.onEvent(evt);
          }
          continue;
        }

        const spaceIdx = text.indexOf(' ');
        const rawCmd = (spaceIdx === -1 ? text : text.slice(0, spaceIdx)).toLowerCase();
        const command = rawCmd.split('@')[0];
        const args = spaceIdx === -1 ? '' : text.slice(spaceIdx + 1).trim();

        const evt = this.store.addEvent(
          'info',
          'telegram',
          msg?.from?.username || 'telegram-admin',
          'Bot Telegram',
          `Comando recibido: ${command}`,
          args ? `Parámetros: ${args.slice(0, 80)}` : 'Sin parámetros'
        );
        this.onEvent(evt);

        try {
          const reply = await this.commandHandler(command, args, incomingChatId);
          if (reply) {
            await this.sendMessage(reply, { force: true, actor: 'telegram-bot' });
          }
        } catch (err) {
          const errText = err instanceof Error ? err.message : 'Error ejecutando comando.';
          await this.sendMessage(`⚠️ Error ejecutando ${command}: ${errText}`, {
            force: true,
            actor: 'telegram-bot',
          });
        }
      }

      this.scheduleNextPoll(3500);
    } catch {
      this.commandsStatus = 'Sin conexión con api.telegram.org';
      this.scheduleNextPoll(12_000);
    } finally {
      this.pollingInFlight = false;
    }
  }

  getConfigView(): TelegramConfigView {
    const stored = this.store.getData().telegram;
    const effective = this.getEffectiveCredentials();
    return {
      enabled: stored.enabled,
      tokenConfigured: effective.token.length > 0,
      tokenMasked: maskSecret(effective.token),
      chatIdConfigured: effective.chatId.length > 0,
      chatIdMasked: maskSecret(effective.chatId),
      envOverride: effective.envOverride,
      rules: {
        ...stored.rules,
        enableCommands: stored.rules.enableCommands !== false,
      },
      lastSentAt: stored.lastSentAt,
      lastStatus: stored.lastStatus,
      commandsActive: this.isCommandsActive(),
      commandsStatus: this.commandsStatus,
    };
  }

  updateConfig(patch: {
    enabled?: boolean;
    botToken?: string;
    chatId?: string;
    rules?: Partial<TelegramRules>;
  }): TelegramConfigView {
    const tg = this.store.getData().telegram;
    if (typeof patch.enabled === 'boolean') tg.enabled = patch.enabled;
    if (typeof patch.botToken === 'string' && patch.botToken.trim().length > 0) {
      tg.botToken = patch.botToken.trim();
      this.offsetInitialized = false;
    }
    if (typeof patch.chatId === 'string' && patch.chatId.trim().length > 0) {
      tg.chatId = patch.chatId.trim();
      this.offsetInitialized = false;
    }
    if (patch.rules) {
      const r = patch.rules;
      if (typeof r.cpuThresholdPercent === 'number') {
        tg.rules.cpuThresholdPercent = Math.min(100, Math.max(10, Math.round(r.cpuThresholdPercent)));
      }
      if (typeof r.cpuSustainedSamples === 'number') {
        tg.rules.cpuSustainedSamples = Math.min(30, Math.max(1, Math.round(r.cpuSustainedSamples)));
      }
      if (typeof r.memoryThresholdPercent === 'number') {
        tg.rules.memoryThresholdPercent = Math.min(
          100,
          Math.max(10, Math.round(r.memoryThresholdPercent))
        );
      }
      if (typeof r.diskThresholdPercent === 'number') {
        tg.rules.diskThresholdPercent = Math.min(
          100,
          Math.max(10, Math.round(r.diskThresholdPercent))
        );
      }
      if (typeof r.cooldownMinutes === 'number') {
        tg.rules.cooldownMinutes = Math.min(120, Math.max(1, Math.round(r.cooldownMinutes)));
      }
      if (typeof r.alertOnServiceEvent === 'boolean') {
        tg.rules.alertOnServiceEvent = r.alertOnServiceEvent;
      }
      if (typeof r.alertOnFastApiEvent === 'boolean') {
        tg.rules.alertOnFastApiEvent = r.alertOnFastApiEvent;
      }
      if (typeof r.alertOnAuthFailure === 'boolean') {
        tg.rules.alertOnAuthFailure = r.alertOnAuthFailure;
      }
      if (typeof r.alertOnPowerDisconnect === 'boolean') {
        tg.rules.alertOnPowerDisconnect = r.alertOnPowerDisconnect;
      }
      if (typeof r.batteryLowThresholdPercent === 'number') {
        tg.rules.batteryLowThresholdPercent = Math.min(
          95,
          Math.max(5, Math.round(r.batteryLowThresholdPercent))
        );
      }
      if (typeof r.batteryCriticalThresholdPercent === 'number') {
        tg.rules.batteryCriticalThresholdPercent = Math.min(
          50,
          Math.max(2, Math.round(r.batteryCriticalThresholdPercent))
        );
      }
      if (typeof r.autoShutdownOnCriticalBattery === 'boolean') {
        tg.rules.autoShutdownOnCriticalBattery = r.autoShutdownOnCriticalBattery;
      }
      if (typeof r.enableCommands === 'boolean') {
        tg.rules.enableCommands = r.enableCommands;
      }
    }
    this.store.save();
    return this.getConfigView();
  }

  async sendMessage(
    text: string,
    options?: { cooldownKey?: string; force?: boolean; actor?: string }
  ): Promise<{ ok: boolean; statusText: string }> {
    const stored = this.store.getData().telegram;
    if (!options?.force && !stored.enabled) {
      return { ok: false, statusText: 'Alertas de Telegram desactivadas.' };
    }

    const { token, chatId } = this.getEffectiveCredentials();
    if (!token || !chatId) {
      const msg = 'Falta configurar el token del bot o el Chat ID de Telegram.';
      stored.lastStatus = msg;
      this.store.save();
      return { ok: false, statusText: msg };
    }

    if (options?.cooldownKey && !options.force) {
      const last = this.cooldowns.get(options.cooldownKey) || 0;
      const cooldownMs = Math.max(1, stored.rules.cooldownMinutes) * 60_000;
      if (Date.now() - last < cooldownMs) {
        return { ok: false, statusText: 'Enfriamiento anti-spam activo.' };
      }
      this.cooldowns.set(options.cooldownKey, Date.now());
    }

    try {
      // Strictly fixed Telegram API origin (no SSRF risk).
      const url = `https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`;
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text,
          disable_web_page_preview: true,
        }),
        signal: AbortSignal.timeout(8000),
      });

      const body = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        description?: string;
      };

      const nowIso = new Date().toISOString();
      stored.lastSentAt = nowIso;

      if (!response.ok || !body.ok) {
        const statusText = `Error de Telegram: ${body.description || `HTTP ${response.status}`}`;
        stored.lastStatus = statusText;
        this.store.save();
        const evt = this.store.addEvent(
          'warning',
          'telegram',
          options?.actor || 'sistema',
          'Alerta',
          'Fallo al enviar alerta a Telegram',
          statusText
        );
        this.onEvent(evt);
        return { ok: false, statusText };
      }

      stored.lastStatus = 'Enviado correctamente';
      this.store.save();
      if (options?.actor !== 'telegram-bot') {
        const evt = this.store.addEvent(
          'info',
          'telegram',
          options?.actor || 'sistema',
          'Alerta',
          'Alerta enviada por Telegram',
          text.split('\n')[0].slice(0, 140)
        );
        this.onEvent(evt);
      }
      return { ok: true, statusText: 'Mensaje enviado correctamente.' };
    } catch (error) {
      const msg =
        error instanceof Error
          ? `No se pudo contactar api.telegram.org: ${error.message}`
          : 'Error de red al enviar alerta a Telegram.';
      stored.lastStatus = msg;
      this.store.save();
      const evt = this.store.addEvent(
        'warning',
        'telegram',
        options?.actor || 'sistema',
        'Alerta',
        'Error de conexión con Telegram',
        msg
      );
      this.onEvent(evt);
      return { ok: false, statusText: msg };
    }
  }

  evaluateTelemetry(snapshot: TelemetrySnapshot): void {
    const tg = this.store.getData().telegram;
    if (!tg.enabled) return;

    const { rules } = tg;
    const host = snapshot.host.hostname;

    if (snapshot.cpu.usagePercent >= rules.cpuThresholdPercent) {
      this.sustainedCpuCount += 1;
      if (this.sustainedCpuCount >= rules.cpuSustainedSamples) {
        this.sustainedCpuCount = 0;
        const msg = `⚠️ [Ánodo · ${host}] Uso alto de CPU: ${snapshot.cpu.usagePercent}% (umbral ${rules.cpuThresholdPercent}%) · Carga 1m: ${snapshot.cpu.loadAvg1m}`;
        void this.sendMessage(msg, { cooldownKey: 'cpu_high' });
      }
    } else {
      this.sustainedCpuCount = 0;
    }

    if (snapshot.memory.usagePercent >= rules.memoryThresholdPercent) {
      const msg = `⚠️ [Ánodo · ${host}] Uso alto de memoria RAM: ${snapshot.memory.usagePercent}% (umbral ${rules.memoryThresholdPercent}%)`;
      void this.sendMessage(msg, { cooldownKey: 'mem_high' });
    }

    if (snapshot.primaryDiskPercent >= rules.diskThresholdPercent) {
      const msg = `🚨 [Ánodo · ${host}] Almacenamiento crítico en /: ${snapshot.primaryDiskPercent}% (umbral ${rules.diskThresholdPercent}%)`;
      void this.sendMessage(msg, { cooldownKey: 'disk_high' });
    }
  }

  notifyEvent(
    kind: 'service' | 'fastapi' | 'auth' | 'power',
    title: string,
    detail: string,
    cooldownKey?: string
  ): void {
    const tg = this.store.getData().telegram;
    if (!tg.enabled) return;
    if (kind === 'service' && !tg.rules.alertOnServiceEvent) return;
    if (kind === 'fastapi' && !tg.rules.alertOnFastApiEvent) return;
    if (kind === 'auth' && !tg.rules.alertOnAuthFailure) return;
    if (kind === 'power' && !tg.rules.alertOnPowerDisconnect) return;
    void this.sendMessage(`[Ánodo] ${title}\n${detail}`, { cooldownKey });
  }
}

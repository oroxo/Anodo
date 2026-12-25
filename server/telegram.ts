import type {
  ServerEvent,
  TelegramAuthorizedUserView,
  TelegramConfigView,
  TelegramRules,
  TelemetrySnapshot,
} from '../src/shared/types.ts';
import { maskSecret } from './security.ts';
import { normalizeTelegramUsername, type StateStore } from './store.ts';

export type TelegramCommandHandler = (
  command: string,
  args: string,
  chatId: string
) => Promise<string | null>;

interface TelegramUpdate {
  update_id: number;
  message?: {
    chat?: { id?: number | string; type?: string };
    from?: { username?: string; first_name?: string };
    text?: string;
    date?: number;
  };
}

interface AuthorizedRecipient {
  panelUsername: string;
  telegramUsername: string;
  chatId: string;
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
  private knownEnvUsers = new Set<string>();

  constructor(store: StateStore, onEvent: (evt: ServerEvent) => void) {
    this.store = store;
    this.onEvent = onEvent;
  }

  setCommandHandler(handler: TelegramCommandHandler): void {
    this.commandHandler = handler;
  }

  registerKnownEnvUser(username: string): void {
    const clean = (username || '').trim();
    if (clean) this.knownEnvUsers.add(clean);
  }

  private getEffectiveCredentials(): {
    token: string;
    envOverride: boolean;
  } {
    const envToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
    const stored = this.store.getData().telegram;
    if (envToken) {
      return { token: envToken, envOverride: true };
    }
    return {
      token: stored.botToken.trim(),
      envOverride: false,
    };
  }

  private buildAuthorizedUsersView(): TelegramAuthorizedUserView[] {
    const data = this.store.getData();
    const tg = data.telegram;
    const enabledSet = new Set(tg.enabledUsers || []);
    const linkedMap = tg.linkedChatIds || {};
    const seen = new Set<string>();
    const list: TelegramAuthorizedUserView[] = [];

    for (const admin of data.admins) {
      seen.add(admin.username);
      const role = data.roles.find((r) => r.id === admin.roleId);
      const tgUser = this.store.getUserTelegramUsername(admin.username);
      list.push({
        username: admin.username,
        displayName: admin.displayName || admin.username,
        roleName: role?.name || admin.roleId,
        accountEnabled: Boolean(admin.enabled),
        telegramUsername: tgUser,
        enabledInTelegram: enabledSet.has(admin.username),
        linked: Boolean(tgUser && linkedMap[tgUser]),
      });
    }

    const superRole = data.roles.find((r) => r.id === 'superadmin');
    for (const envUser of this.knownEnvUsers) {
      if (seen.has(envUser)) continue;
      seen.add(envUser);
      const tgUser = this.store.getUserTelegramUsername(envUser);
      list.push({
        username: envUser,
        displayName: envUser,
        roleName: superRole?.name || 'Superadministrador',
        accountEnabled: true,
        telegramUsername: tgUser,
        enabledInTelegram: enabledSet.has(envUser),
        linked: Boolean(tgUser && linkedMap[tgUser]),
      });
    }

    return list.sort((a, b) => a.username.localeCompare(b.username, 'es'));
  }

  private getAuthorizedRecipients(): AuthorizedRecipient[] {
    const linkedMap = this.store.getData().telegram.linkedChatIds || {};
    return this.buildAuthorizedUsersView()
      .filter((u) => u.accountEnabled && u.enabledInTelegram && u.telegramUsername.length > 0)
      .map((u) => ({
        panelUsername: u.username,
        telegramUsername: u.telegramUsername,
        chatId: linkedMap[u.telegramUsername] || '',
      }));
  }

  private isCommandsActive(): boolean {
    const stored = this.store.getData().telegram;
    const creds = this.getEffectiveCredentials();
    const hasRecipients = this.getAuthorizedRecipients().length > 0;
    return Boolean(stored.rules.enableCommands && creds.token.length > 0 && hasRecipients);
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

  refreshPolling(): void {
    if (this.pollingStopped) return;
    if (this.pollingInFlight) return;
    this.scheduleNextPoll(150);
  }

  private async processUpdates(
    updates: TelegramUpdate[],
    allowCommands: boolean
  ): Promise<void> {
    const stored = this.store.getData().telegram;
    const currentRecipients = this.getAuthorizedRecipients();
    const nowSec = Math.floor(Date.now() / 1000);

    for (const update of updates) {
      if (update.update_id > this.lastUpdateId) {
        this.lastUpdateId = update.update_id;
      }
      const msg = update.message;
      const chatType = msg?.chat?.type || '';
      const incomingChatId = String(msg?.chat?.id ?? '').trim();
      const fromUsername = normalizeTelegramUsername(msg?.from?.username || '');
      const text = (msg?.text || '').trim();
      const msgDate = msg?.date;
      const isFresh = typeof msgDate !== 'number' || nowSec - msgDate <= 600;

      if (!incomingChatId || chatType !== 'private') continue;

      // Match strictly against enabled + active panel users by normalized Telegram @username
      const matched = fromUsername
        ? currentRecipients.filter((r) => r.telegramUsername === fromUsername)
        : [];

      if (matched.length === 0) {
        if (allowCommands && isFresh && text.startsWith('/')) {
          const warnKey = `tg_unauth_${fromUsername || incomingChatId}`;
          const lastWarn = this.cooldowns.get(warnKey) || 0;
          if (Date.now() - lastWarn > 5 * 60_000) {
            this.cooldowns.set(warnKey, Date.now());
            const evt = this.store.addEvent(
              'warning',
              'seguridad',
              fromUsername ? `@${fromUsername}` : 'telegram-desconocido',
              'Telegram',
              'Comando Telegram no autorizado bloqueado',
              'El usuario de Telegram no está habilitado o no coincide con ningún perfil activo.'
            );
            this.onEvent(evt);
          }
        }
        continue;
      }

      // Auto-link / refresh chat_id for the authorized Telegram username
      if (!stored.linkedChatIds || typeof stored.linkedChatIds !== 'object') {
        stored.linkedChatIds = {};
      }
      if (stored.linkedChatIds[fromUsername] !== incomingChatId) {
        stored.linkedChatIds[fromUsername] = incomingChatId;
        this.store.save();
        const evt = this.store.addEvent(
          'info',
          'telegram',
          matched[0].panelUsername,
          'Bot Telegram',
          `Usuario de Telegram vinculado: @${fromUsername}`,
          `Chat privado enlazado para alertas y comandos.`
        );
        this.onEvent(evt);
      }

      if (!text.startsWith('/')) continue;

      const spaceIdx = text.indexOf(' ');
      const rawCmd = (spaceIdx === -1 ? text : text.slice(0, spaceIdx)).toLowerCase();
      const command = rawCmd.split('@')[0];
      const args = spaceIdx === -1 ? '' : text.slice(spaceIdx + 1).trim();

      if (command === '/start') {
        if (allowCommands || isFresh) {
          const welcome = [
            `✅ Vinculado correctamente a Ánodo.`,
            `Cuenta: ${matched[0].panelUsername} (@${fromUsername})`,
            `Envía /ayuda para ver los comandos disponibles.`,
          ].join('\n');
          await this.sendMessage(welcome, {
            force: true,
            targetChatId: incomingChatId,
            actor: 'telegram-bot',
          });
        }
        continue;
      }

      if (!allowCommands || !this.commandHandler) continue;

      const evt = this.store.addEvent(
        'info',
        'telegram',
        `${matched[0].panelUsername} (@${fromUsername})`,
        'Bot Telegram',
        `Comando recibido: ${command}`,
        args ? `Parámetros: ${args.slice(0, 80)}` : 'Sin parámetros'
      );
      this.onEvent(evt);

      try {
        const reply = await this.commandHandler(command, args, incomingChatId);
        if (reply) {
          await this.sendMessage(reply, {
            force: true,
            targetChatId: incomingChatId,
            actor: 'telegram-bot',
          });
        }
      } catch (err) {
        const errText = err instanceof Error ? err.message : 'Error ejecutando comando.';
        await this.sendMessage(`⚠️ Error ejecutando ${command}: ${errText}`, {
          force: true,
          targetChatId: incomingChatId,
          actor: 'telegram-bot',
        });
      }
    }
  }

  private async syncPendingLinks(token: string): Promise<void> {
    if (this.pollingInFlight) return;
    this.pollingInFlight = true;
    try {
      const offsetParam = this.offsetInitialized && this.lastUpdateId > 0 ? `&offset=${this.lastUpdateId + 1}` : '';
      const url = `https://api.telegram.org/bot${encodeURIComponent(token)}/getUpdates?timeout=0&limit=100${offsetParam}`;
      const response = await fetch(url, {
        method: 'GET',
        signal: AbortSignal.timeout(8000),
      });
      const body = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        error_code?: number;
        description?: string;
        result?: TelegramUpdate[];
      };
      if (!response.ok || !body.ok || !Array.isArray(body.result)) {
        const desc = body.description || `HTTP ${response.status}`;
        this.commandsStatus = `Error de Telegram: ${desc} (HTTP ${body.error_code || response.status})`;
        return;
      }
      if (body.result.length > 0) {
        await this.processUpdates(body.result, false);
      }
      this.offsetInitialized = true;
    } catch {
      this.commandsStatus = 'Sin conexión con api.telegram.org';
    } finally {
      this.pollingInFlight = false;
    }
  }

  private async pollOnce(): Promise<void> {
    if (this.pollingStopped || this.pollingInFlight) {
      this.scheduleNextPoll(4000);
      return;
    }

    const stored = this.store.getData().telegram;
    const { token } = this.getEffectiveCredentials();
    const recipients = this.getAuthorizedRecipients();

    if (!stored.rules.enableCommands || !token || recipients.length === 0 || !this.commandHandler) {
      if (!stored.rules.enableCommands) {
        this.commandsStatus = 'Comandos desactivados por el administrador';
      } else if (!token) {
        this.commandsStatus = 'En pausa (configura el token del bot)';
      } else {
        this.commandsStatus = 'En pausa (habilita al menos un usuario con @usuario de Telegram)';
      }
      this.scheduleNextPoll(5000);
      return;
    }

    this.pollingInFlight = true;

    try {
      const isInitial = !this.offsetInitialized;
      const offsetParam = isInitial ? '' : `&offset=${this.lastUpdateId + 1}`;
      const limit = isInitial ? 100 : 20;
      const url = `https://api.telegram.org/bot${encodeURIComponent(token)}/getUpdates?timeout=0&limit=${limit}${offsetParam}`;
      const response = await fetch(url, {
        method: 'GET',
        signal: AbortSignal.timeout(8000),
      });

      const body = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        error_code?: number;
        description?: string;
        result?: TelegramUpdate[];
      };

      if (!response.ok || !body.ok || !Array.isArray(body.result)) {
        const desc = body.description || `HTTP ${response.status}`;
        this.commandsStatus = `Error de Telegram: ${desc} (HTTP ${body.error_code || response.status})`;
        this.scheduleNextPoll(10_000);
        return;
      }

      if (body.result.length > 0) {
        await this.processUpdates(body.result, !isInitial);
      }
      this.offsetInitialized = true;

      const updatedRecipients = this.getAuthorizedRecipients();
      const linkedCount = updatedRecipients.filter((r) => Boolean(r.chatId)).length;
      this.commandsStatus =
        linkedCount > 0
          ? `Escuchando comandos (${linkedCount}/${updatedRecipients.length} usuario(s) vinculados)`
          : `Esperando /start de ${updatedRecipients.length} usuario(s) habilitado(s)`;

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
    const authorizedUsers = this.buildAuthorizedUsersView();
    const enabledUsersList = authorizedUsers.filter((u) => u.enabledInTelegram && u.accountEnabled);
    const linkedCount = enabledUsersList.filter((u) => u.telegramUsername && u.linked).length;
    return {
      enabled: stored.enabled,
      tokenConfigured: effective.token.length > 0,
      tokenMasked: maskSecret(effective.token),
      envOverride: effective.envOverride,
      enabledUsers: [...(stored.enabledUsers || [])],
      authorizedUsers,
      linkedCount,
      enabledUserCount: enabledUsersList.length,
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
    enabledUsers?: string[];
    rules?: Partial<TelegramRules>;
  }): TelegramConfigView {
    const tg = this.store.getData().telegram;
    if (typeof patch.enabled === 'boolean') tg.enabled = patch.enabled;
    if (typeof patch.botToken === 'string' && patch.botToken.trim().length > 0) {
      const nextToken = patch.botToken.trim();
      const prevToken = tg.botToken.trim();
      tg.botToken = nextToken;
      if (nextToken !== prevToken) {
        this.offsetInitialized = false;
        this.lastUpdateId = 0;
      }
    }
    if (Array.isArray(patch.enabledUsers)) {
      const allowedUsernames = new Set(this.buildAuthorizedUsersView().map((u) => u.username));
      const cleanList = Array.from(
        new Set(
          patch.enabledUsers
            .filter((u): u is string => typeof u === 'string')
            .map((u) => u.trim())
            .filter((u) => u.length > 0 && allowedUsernames.has(u))
        )
      );
      tg.enabledUsers = cleanList;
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
    this.refreshPolling();
    return this.getConfigView();
  }

  private async postTelegramText(
    token: string,
    chatId: string,
    text: string
  ): Promise<{ ok: boolean; errorText?: string }> {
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

    if (!response.ok || !body.ok) {
      return { ok: false, errorText: body.description || `HTTP ${response.status}` };
    }
    return { ok: true };
  }

  async sendMessage(
    text: string,
    options?: { cooldownKey?: string; force?: boolean; actor?: string; targetChatId?: string }
  ): Promise<{ ok: boolean; statusText: string }> {
    const stored = this.store.getData().telegram;
    if (!options?.force && !stored.enabled) {
      return { ok: false, statusText: 'Alertas de Telegram desactivadas.' };
    }

    const { token } = this.getEffectiveCredentials();
    if (!token) {
      const msg = 'Falta configurar el token del bot de Telegram.';
      stored.lastStatus = msg;
      this.store.save();
      return { ok: false, statusText: msg };
    }

    let targets: string[];
    const missingTgUsers: string[] = [];
    const pendingStartUsers: string[] = [];
    if (options?.targetChatId) {
      targets = [options.targetChatId];
    } else {
      for (const u of this.buildAuthorizedUsersView()) {
        if (u.accountEnabled && u.enabledInTelegram && !u.telegramUsername) {
          missingTgUsers.push(u.username);
        }
      }
      let recipients = this.getAuthorizedRecipients();
      if (recipients.length === 0) {
        const msg =
          missingTgUsers.length > 0
            ? `Los usuarios habilitados no tienen @usuario de Telegram configurado (${missingTgUsers.join(', ')}). Configúralo en Parámetros de usuario.`
            : 'No hay usuarios habilitados con nombre de usuario de Telegram configurado.';
        stored.lastStatus = msg;
        this.store.save();
        return { ok: false, statusText: msg };
      }
      if (options?.force && recipients.some((r) => !r.chatId)) {
        await this.syncPendingLinks(token);
        recipients = this.getAuthorizedRecipients();
      }
      const seenIds = new Set<string>();
      targets = [];
      for (const r of recipients) {
        if (r.chatId) {
          if (!seenIds.has(r.chatId)) {
            seenIds.add(r.chatId);
            targets.push(r.chatId);
          }
        } else {
          pendingStartUsers.push(`@${r.telegramUsername}`);
        }
      }
      if (targets.length === 0) {
        const pendingLabel = Array.from(new Set(pendingStartUsers)).join(', ');
        const msg = `Ningún usuario habilitado ha enviado /start al bot todavía (${pendingLabel}). Abre el bot en Telegram y envía /start desde tu cuenta.`;
        stored.lastStatus = msg;
        this.store.save();
        return { ok: false, statusText: msg };
      }
    }

    if (options?.cooldownKey && !options.force) {
      const last = this.cooldowns.get(options.cooldownKey) || 0;
      const cooldownMs = Math.max(1, stored.rules.cooldownMinutes) * 60_000;
      if (Date.now() - last < cooldownMs) {
        return { ok: false, statusText: 'Enfriamiento anti-spam activo.' };
      }
      this.cooldowns.set(options.cooldownKey, Date.now());
    }

    let sentOk = 0;
    let lastError = '';
    try {
      for (const chatId of targets) {
        const res = await this.postTelegramText(token, chatId, text);
        if (res.ok) {
          sentOk += 1;
        } else {
          lastError = res.errorText || 'Error desconocido';
        }
      }

      stored.lastSentAt = new Date().toISOString();
      if (sentOk === 0) {
        const statusText = `Error de Telegram: ${lastError || 'No se pudo enviar'}`;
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

      const baseStatus =
        sentOk === targets.length
          ? `Enviado correctamente a ${sentOk} usuario(s).`
          : `Enviado a ${sentOk}/${targets.length} usuario(s) (${lastError}).`;
      const notes: string[] = [];
      if (pendingStartUsers.length > 0) {
        notes.push(`pendientes de /start: ${Array.from(new Set(pendingStartUsers)).join(', ')}`);
      }
      if (missingTgUsers.length > 0) {
        notes.push(`sin @usuario: ${missingTgUsers.join(', ')}`);
      }
      const statusText = notes.length > 0 ? `${baseStatus} (${notes.join('; ')})` : baseStatus;
      stored.lastStatus = statusText;
      this.store.save();

      if (options?.actor !== 'telegram-bot') {
        const evt = this.store.addEvent(
          'info',
          'telegram',
          options?.actor || 'sistema',
          'Alerta',
          'Alerta enviada por Telegram',
          `${text.split('\n')[0].slice(0, 110)} · ${sentOk} destino(s)`
        );
        this.onEvent(evt);
      }
      return { ok: true, statusText };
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

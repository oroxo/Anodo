import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import fs from 'node:fs';
import { WebSocket, WebSocketServer } from 'ws';
import { createServer as createViteServer } from 'vite';
import type {
  AuthSessionUser,
  AuthStatusResponse,
  Permission,
  ServerEvent,
} from './src/shared/types.ts';
import {
  ALL_PERMISSIONS,
  extractBearerToken,
  generateId,
  hashPassword,
  isPrivilegedOsUser,
  isValidPamService,
  isValidUsername,
  LoginRateLimiter,
  sanitizePermissions,
  signMediaTicket,
  signSessionToken,
  timingSafeStringEqual,
  verifyMediaTicket,
  verifyOsCredentials,
  verifyPassword,
  verifySessionToken,
} from './server/security.ts';
import { getSuggestedOsUser, listOsUsers, TelemetryCollector } from './server/telemetry.ts';
import { StateStore } from './server/store.ts';
import { TelegramNotifier } from './server/telegram.ts';
import { ProcessManager } from './server/processManager.ts';
import { BatteryMonitor } from './server/battery.ts';
import { FileAccessError, FileBrowserService, MAX_UPLOAD_BYTES } from './server/fileBrowser.ts';
import { VaultManager, VaultOwnershipError } from './server/vaultManager.ts';
import { mapProfileAlias, PowerManager } from './server/powerManager.ts';
import { OpenVpnManager } from './server/openVpnManager.ts';

declare global {
  namespace Express {
    interface Request {
      authUser?: AuthSessionUser;
    }
  }
}

function resolveListenPort(): number {
  if (process.env.APP_PORT) {
    return Number(process.env.APP_PORT);
  }
  if (process.env.NGINX_PORT && process.env.PORT === process.env.NGINX_PORT) {
    return Number(process.env.DEFAULT_APP_PORT || 3000);
  }
  return Number(process.env.PORT || 3000);
}
const PORT = resolveListenPort();
const RAW_AUTH_MODE = (process.env.AUTH_MODE || 'auto').toLowerCase();
const PAM_SERVICE =
  process.env.PAM_SERVICE && isValidPamService(process.env.PAM_SERVICE)
    ? process.env.PAM_SERVICE
    : 'login';
const INITIAL_SUPERADMINS = (process.env.INITIAL_SUPERADMIN || '')
  .split(',')
  .map((s) => s.trim())
  .filter((s) => s.length > 0);
const FASTAPI_BASE_DIR = path.resolve(process.cwd(), process.env.FASTAPI_BASE_DIR || 'fastapi_apps');
const FILE_BROWSER_ROOT = path.resolve(process.cwd(), process.env.FILE_BROWSER_ROOT || '.');
const VAULT_BASE_DIR = path.resolve(
  process.cwd(),
  process.env.VAULT_BASE_DIR || path.join(FILE_BROWSER_ROOT, 'baules_cifrados')
);

const store = new StateStore();
const telemetry = new TelemetryCollector(FASTAPI_BASE_DIR, FILE_BROWSER_ROOT, VAULT_BASE_DIR);

function getEffectiveAuthMode(): 'local' | 'pam' {
  const caps = telemetry.getCapabilities();
  if (RAW_AUTH_MODE === 'local') return 'local';
  if (RAW_AUTH_MODE === 'pam') return caps.osAuthReady ? 'pam' : 'local';
  return caps.osAuthReady ? 'pam' : 'local';
}

const wsClients = new Map<WebSocket, { canReadEvents: boolean; username: string }>();
const loginLimiter = new LoginRateLimiter(10, 5 * 60 * 1000);

function broadcastWs(type: string, payload: unknown): void {
  if (wsClients.size === 0) return;
  const message = JSON.stringify({ type, payload });
  for (const [client, meta] of wsClients.entries()) {
    if (type === 'event:new' && !meta.canReadEvents) continue;
    if (client.readyState === WebSocket.OPEN) {
      client.send(message);
    }
  }
}

function emitEvent(evt: ServerEvent): void {
  broadcastWs('event:new', evt);
}

const telegram = new TelegramNotifier(store, emitEvent);
for (const envAdmin of INITIAL_SUPERADMINS) {
  telegram.registerKnownEnvUser(envAdmin);
}
const batteryMonitor = new BatteryMonitor(store, telegram, emitEvent);
const powerManager = new PowerManager(store, batteryMonitor, telegram, emitEvent);
const openVpnManager = new OpenVpnManager(store, emitEvent);
const fileBrowser = new FileBrowserService(FILE_BROWSER_ROOT);
const vaultManager = new VaultManager(store, VAULT_BASE_DIR, FILE_BROWSER_ROOT, emitEvent);

telemetry.setBatteryProvider(() => batteryMonitor.getLatest());

const processManager = new ProcessManager(store, telemetry, telegram, FASTAPI_BASE_DIR, {
  onEvent: emitEvent,
  onServicesChange: () => {
    void processManager.listServices().then((services) => broadcastWs('services:update', services));
  },
  onFastApiChange: () => {
    broadcastWs('fastapi:update', processManager.listFastApiApps());
  },
});

telegram.setCommandHandler(async (command, args) => {
  const latest = telemetry.getLatest();
  switch (command) {
    case '/start':
    case '/ayuda':
    case '/help':
      return [
        `Comandos disponibles — Ánodo (${latest.host.hostname})`,
        '/estado — CPU, RAM, disco, uptime y batería',
        '/energia — Perfil de energía y estado de batería',
        '/perfil <ahorro|equilibrado|rendimiento> — Cambiar perfil',
        '/servicios — Estado de los servicios',
        '/reiniciar <servicio> — Reiniciar servicio',
        '/fastapi — Estado de backends FastAPI',
        '/restartapi <slug> — Reiniciar backend FastAPI',
        '/openvpn — Estado y clientes conectados',
        '/baules — Resumen de baúles cifrados',
        '/apagar confirmar — Enviar aviso y apagar el host',
      ].join('\n');

    case '/estado': {
      const bat = latest.battery.detected
        ? `\nBatería: ${latest.battery.percent ?? '—'}% (${latest.battery.state})`
        : '';
      const upHours = Math.floor(latest.host.uptimeSeconds / 3600);
      const upMins = Math.floor((latest.host.uptimeSeconds % 3600) / 60);
      return [
        `📊 Estado — ${latest.host.hostname}`,
        `CPU: ${latest.cpu.usagePercent.toFixed(1)}% (carga ${latest.cpu.loadAvg1m})`,
        `RAM: ${latest.memory.usagePercent.toFixed(1)}%`,
        `Disco (/): ${latest.primaryDiskPercent.toFixed(1)}%`,
        `Uptime: ${upHours}h ${upMins}m${bat}`,
      ].join('\n');
    }

    case '/energia': {
      const p = await powerManager.getStatus();
      const profileLabel =
        p.currentProfile === 'power-saver'
          ? 'Ahorro de energía'
          : p.currentProfile === 'performance'
            ? 'Alto rendimiento'
            : p.currentProfile === 'balanced'
              ? 'Equilibrado'
              : p.currentRaw || 'No detectado';
      const batLine = p.battery.current.detected
        ? `Batería: ${p.battery.current.percent ?? '—'}% (${p.battery.current.state})\nUmbral apagado: ${p.rules.batteryCriticalThresholdPercent}% · Auto-apagado: ${p.rules.autoShutdownOnCriticalBattery ? 'sí' : 'no'}`
        : 'Batería/UPS: no detectada';
      return [
        `⚡ Energía — ${latest.host.hostname}`,
        `Perfil: ${profileLabel} (${p.backend})`,
        batLine,
      ].join('\n');
    }

    case '/perfil': {
      if (!args) {
        return 'Uso: /perfil ahorro | equilibrado | rendimiento';
      }
      const mapped = mapProfileAlias(args);
      if (!mapped) {
        return 'Perfil no válido. Usa: ahorro, equilibrado o rendimiento.';
      }
      const res = await powerManager.setProfile(mapped, 'telegram-bot', 'Bot Telegram');
      return res.ok ? `✅ ${res.message}` : `⚠️ ${res.message}`;
    }

    case '/servicios': {
      const list = await processManager.listServices();
      if (list.length === 0) return 'No hay servicios registrados.';
      return [
        'Servicios registrados:',
        ...list.map((s) => `• ${s.name} (${s.unitName}): ${s.state}`),
      ].join('\n');
    }

    case '/reiniciar': {
      const target = args.trim().toLowerCase();
      if (!target) return 'Uso: /reiniciar <nombre-o-unidad>';
      const list = await processManager.listServices();
      const match = list.find(
        (s) =>
          s.id.toLowerCase() === target ||
          s.unitName.toLowerCase() === target ||
          s.name.toLowerCase() === target
      );
      if (!match) {
        return `Servicio "${args}" no encontrado. Consulta /servicios.`;
      }
      const res = await processManager.controlService(
        match.id,
        'restart',
        'telegram-bot',
        'Bot Telegram'
      );
      return res.ok ? `✅ ${res.message}` : `⚠️ ${res.message}`;
    }

    case '/fastapi': {
      const apps = processManager.listFastApiApps();
      if (apps.length === 0) return 'No hay backends FastAPI registrados.';
      return [
        'Backends FastAPI:',
        ...apps.map((a) => `• ${a.name} (${a.slug}): ${a.state} · puerto ${a.port}`),
      ].join('\n');
    }

    case '/restartapi': {
      const target = args.trim().toLowerCase();
      if (!target) return 'Uso: /restartapi <slug>';
      const apps = processManager.listFastApiApps();
      const match = apps.find(
        (a) => a.slug.toLowerCase() === target || a.name.toLowerCase() === target
      );
      if (!match) return `Backend FastAPI "${args}" no encontrado. Consulta /fastapi.`;
      const res = await processManager.restartFastApiApp(match.id, 'telegram-bot', 'Bot Telegram');
      return res.ok ? `✅ ${res.message}` : `⚠️ ${res.message}`;
    }

    case '/openvpn': {
      const vpn = await openVpnManager.getStatus();
      const lines = [
        `🛡️ OpenVPN (${vpn.serviceUnit}): ${vpn.serviceState}`,
        `Clientes conectados: ${vpn.activeClients.length}`,
      ];
      for (const c of vpn.activeClients.slice(0, 10)) {
        lines.push(`• ${c.commonName} (${c.realAddress || '—'} → ${c.virtualAddress || '—'})`);
      }
      return lines.join('\n');
    }

    case '/baules': {
      const all = store.getData().vaults;
      const mountedCount = all.filter((v) => v.lastOpenedAt && (!v.lastClosedAt || v.lastOpenedAt > v.lastClosedAt)).length;
      return `🔐 Baúles cifrados registrados: ${all.length} (último estado abierto aprox.: ${mountedCount}). Para abrir/cerrar usa el panel web por seguridad.`;
    }

    case '/apagar': {
      if (args.trim().toLowerCase() !== 'confirmar') {
        return 'Por seguridad, confirma el apagado enviando:\n/apagar confirmar';
      }
      const res = await powerManager.requestShutdown(
        'Apagado remoto solicitado desde Telegram',
        'telegram-bot',
        'Bot Telegram'
      );
      return res.message;
    }

    default:
      return 'Comando no reconocido. Envía /ayuda para ver las opciones disponibles.';
  }
});

function resolveSessionUser(token: string | null): AuthSessionUser | null {
  const payload = verifySessionToken(token);
  if (!payload) return null;

  if (payload.authSource === 'env') {
    telegram.registerKnownEnvUser(payload.sub);
    const superRole = store.findRole('superadmin');
    const filePrefs = store.getUserFilePrefs(payload.sub);
    return {
      username: payload.sub,
      displayName: payload.sub,
      roleId: 'superadmin',
      roleName: superRole?.name || 'Superadministrador',
      permissions: superRole?.permissions || ALL_PERMISSIONS,
      authSource: 'env',
      language: store.getUserLanguageOverride(payload.sub),
      telegramUsername: store.getUserTelegramUsername(payload.sub),
      ...filePrefs,
    };
  }

  const admin = store.findAdmin(payload.sub);
  if (!admin || !admin.enabled) return null;
  const role = store.findRole(admin.roleId);
  if (!role) return null;
  const filePrefs = store.getUserFilePrefs(admin.username);

  return {
    username: admin.username,
    displayName: admin.displayName || admin.username,
    roleId: role.id,
    roleName: role.name,
    permissions: role.permissions,
    authSource: admin.authSource,
    language: admin.language === 'en' ? 'en' : 'es',
    telegramUsername: store.getUserTelegramUsername(admin.username),
    ...filePrefs,
  };
}

function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const token = extractBearerToken(req.header('authorization'));
  const user = resolveSessionUser(token);
  if (!user) {
    res.status(401).json({ error: 'Sesión no válida o expirada. Inicia sesión nuevamente.' });
    return;
  }
  req.authUser = user;
  next();
}

function requirePermission(perm: Permission) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const user = req.authUser;
    if (!user || !user.permissions.includes(perm)) {
      res.status(403).json({
        error: `Permiso insuficiente (${perm}) para el rol ${user?.roleName || 'desconocido'}.`,
      });
      return;
    }
    next();
  };
}

async function startServer(): Promise<void> {
  const caps = await telemetry.initCapabilities();
  batteryMonitor.setCapabilities({
    upscAvailable: caps.upscAvailable,
    apcaccessAvailable: caps.apcaccessAvailable,
  });
  powerManager.setCapabilities({
    powerprofilesctlAvailable: caps.powerprofilesctlAvailable,
    cpupowerAvailable: caps.cpupowerAvailable,
    tunedAvailable: caps.tunedAvailable,
  });
  openVpnManager.setCapabilities({
    openvpnAvailable: caps.openvpnAvailable,
    easyrsaAvailable: caps.easyrsaAvailable,
    systemctlAvailable: caps.systemctlAvailable,
  });
  const toolPaths = telemetry.getToolPaths();
  vaultManager.setCapabilities(toolPaths.encfsPath, toolPaths.fusermountPath);
  await batteryMonitor.poll(true);
  openVpnManager.pollConnections();
  // Warm up first CPU delta baseline sample so initial chart is populated
  telemetry.sample();
  telegram.startPolling();

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '2mb' }));

  // Security headers (no X-Frame-Options to remain compatible with preview iframe)
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (req.path.startsWith('/api/')) {
      res.setHeader('Cache-Control', 'no-store');
    }
    next();
  });

  // ---- Auth routes (public status/bootstrap/login) ----
  app.get('/api/auth/status', (_req, res) => {
    const envOverrideActive = Boolean((process.env.ADMIN_PASSCODE || '').trim());
    const caps = telemetry.getCapabilities();
    const effectiveMode = getEffectiveAuthMode();
    const response: AuthStatusResponse = {
      needsBootstrap: effectiveMode === 'pam' ? false : store.needsBootstrap(),
      envOverrideActive,
      pamAvailable: caps.pamtesterAvailable || caps.libpamAvailable,
      libpamAvailable: caps.libpamAvailable,
      shadowReadable: caps.shadowReadable,
      osAuthReady: caps.osAuthReady,
      pamService: PAM_SERVICE,
      authMode: effectiveMode,
      suggestedOsUser: getSuggestedOsUser(),
      osUsers: listOsUsers().map((u) => ({
        ...u,
        homeDir: '',
      })),
    };
    res.json(response);
  });

  app.post('/api/auth/bootstrap', (req, res) => {
    if (getEffectiveAuthMode() === 'pam') {
      res.status(409).json({
        error:
          'La autenticación nativa del sistema operativo (PAM) está activa. Inicia sesión directamente con tu usuario y contraseña de Linux.',
      });
      return;
    }
    if (!store.needsBootstrap()) {
      res.status(409).json({
        error: 'El panel ya fue inicializado. Utiliza el inicio de sesión habitual.',
      });
      return;
    }

    const username = String(req.body?.username || getSuggestedOsUser()).trim();
    const password = String(req.body?.password || '');
    const displayName = String(req.body?.displayName || username).trim().slice(0, 60);

    if (!isValidUsername(username)) {
      res.status(400).json({ error: 'Nombre de usuario del sistema inválido.' });
      return;
    }
    if (password.length < 8) {
      res.status(400).json({ error: 'La contraseña debe tener al menos 8 caracteres.' });
      return;
    }

    const language = req.body?.language === 'en' ? 'en' : 'es';
    const now = new Date().toISOString();
    store.getData().admins.push({
      username,
      displayName: displayName || username,
      roleId: 'superadmin',
      enabled: true,
      authSource: 'local',
      language,
      passwordHash: hashPassword(password),
      hasPassword: true,
      createdAt: now,
      lastLoginAt: now,
    });
    store.save();

    const evt = store.addEvent(
      'info',
      'seguridad',
      username,
      'Superadministrador',
      'Cuenta principal reclamada',
      `Se inicializó el acceso seguro vinculado al usuario del SO "${username}".`
    );
    emitEvent(evt);

    const token = signSessionToken(username, 'superadmin', 'local');
    const user = resolveSessionUser(token);
    res.status(201).json({ token, user });
  });

  app.post('/api/auth/login', async (req, res) => {
    const username = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '');
    const clientIp = String(req.ip || req.socket.remoteAddress || 'unknown');
    const rateKey = `${clientIp}:${username.toLowerCase()}`;

    if (loginLimiter.isBlocked(rateKey)) {
      res.status(429).json({
        error: 'Demasiados intentos fallidos. Espera 5 minutos antes de volver a intentar.',
      });
      return;
    }

    if (!isValidUsername(username) || !password) {
      res.status(400).json({ error: 'Ingresa tu usuario del sistema y contraseña.' });
      return;
    }

    const envPasscode = (process.env.ADMIN_PASSCODE || '').trim();
    if (envPasscode && timingSafeStringEqual(password, envPasscode)) {
      const evt = store.addEvent(
        'info',
        'seguridad',
        username,
        'Superadministrador',
        'Inicio de sesión (clave de entorno)',
        'Autenticación correcta mediante ADMIN_PASSCODE del servidor.'
      );
      emitEvent(evt);
      loginLimiter.reset(rateKey);
      const token = signSessionToken(username, 'superadmin', 'env');
      const user = resolveSessionUser(token);
      res.json({ token, user });
      return;
    }

    const caps = telemetry.getCapabilities();
    const effectiveMode = getEffectiveAuthMode();
    let admin = store.findAdmin(username);

    // Native OS PAM auto-bootstrap: if no admins exist yet and host PAM is ready,
    // allow an explicitly listed INITIAL_SUPERADMIN or root/sudo/wheel OS account to log in.
    if (!admin && effectiveMode === 'pam' && store.getData().admins.length === 0) {
      const allowedInitial =
        INITIAL_SUPERADMINS.length > 0
          ? INITIAL_SUPERADMINS.includes(username)
          : isPrivilegedOsUser(username);

      if (!allowedInitial) {
        const evt = store.addEvent(
          'warning',
          'seguridad',
          username,
          'Desconocido',
          'Acceso inicial bloqueado',
          `El usuario "${username}" no pertenece a root/sudo/wheel ni a INITIAL_SUPERADMIN.`
        );
        emitEvent(evt);
        res.status(401).json({
          error: 'Usuario sin privilegios iniciales. Usa una cuenta root/sudo o configúrala en INITIAL_SUPERADMIN.',
        });
        return;
      }

      const osCheck = await verifyOsCredentials(username, password, {
        pamtesterAvailable: caps.pamtesterAvailable,
        libpamAvailable: caps.libpamAvailable,
        pythonPath: caps.pythonPath,
        pamService: PAM_SERVICE,
      });

      if (!osCheck.ok) {
        const evt = store.addEvent(
          'warning',
          'seguridad',
          username,
          'Desconocido',
          'Fallo de autenticación del sistema operativo',
          `Método: ${osCheck.method} (${PAM_SERVICE})`
        );
        emitEvent(evt);
        telegram.notifyEvent(
          'auth',
          'Fallo de autenticación PAM',
          `Usuario del SO: ${username}`,
          `auth_fail_${username}`
        );
        loginLimiter.recordFailure(rateKey);
        res.status(401).json({ error: 'Usuario o contraseña del sistema incorrectos.' });
        return;
      }

      const preferredLang = req.body?.language === 'en' ? 'en' : 'es';
      const now = new Date().toISOString();
      admin = {
        username,
        displayName: username,
        roleId: 'superadmin',
        enabled: true,
        authSource: 'pam',
        language: preferredLang,
        passwordHash: null,
        hasPassword: false,
        createdAt: now,
        lastLoginAt: now,
      };
      store.getData().admins.push(admin);
      store.save();

      const evt = store.addEvent(
        'info',
        'seguridad',
        username,
        'Superadministrador',
        'Superadministrador vinculado al SO',
        `Autenticación inicial validada contra PAM (${osCheck.method} · ${PAM_SERVICE}).`
      );
      emitEvent(evt);

      const token = signSessionToken(admin.username, admin.roleId, 'pam');
      const user = resolveSessionUser(token);
      res.json({ token, user });
      return;
    }

    if (!admin || !admin.enabled) {
      const evt = store.addEvent(
        'warning',
        'seguridad',
        username,
        'Desconocido',
        'Intento de acceso denegado',
        `Usuario "${username}" no autorizado o deshabilitado.`
      );
      emitEvent(evt);
      telegram.notifyEvent(
        'auth',
        'Intento de acceso denegado',
        `Usuario: ${username} (no registrado o deshabilitado)`,
        `auth_fail_${username}`
      );
      loginLimiter.recordFailure(rateKey);
      res.status(401).json({ error: 'Credenciales inválidas o usuario sin acceso.' });
      return;
    }

    let authenticated = false;
    let usedMethod = 'local';

    if ((admin.authSource === 'pam' || effectiveMode === 'pam') && caps.osAuthReady) {
      const osCheck = await verifyOsCredentials(username, password, {
        pamtesterAvailable: caps.pamtesterAvailable,
        libpamAvailable: caps.libpamAvailable,
        pythonPath: caps.pythonPath,
        pamService: PAM_SERVICE,
      });
      authenticated = osCheck.ok;
      usedMethod = `PAM (${osCheck.method})`;
    } else if (admin.passwordHash) {
      authenticated = verifyPassword(password, admin.passwordHash);
      usedMethod = 'Credencial cifrada local';
    }

    if (!authenticated) {
      const evt = store.addEvent(
        'warning',
        'seguridad',
        username,
        store.findRole(admin.roleId)?.name || admin.roleId,
        'Contraseña incorrecta',
        `Fallo de autenticación para "${username}" (${usedMethod}).`
      );
      emitEvent(evt);
      telegram.notifyEvent(
        'auth',
        'Fallo de autenticación',
        `Usuario del SO: ${username}`,
        `auth_fail_${username}`
      );
      loginLimiter.recordFailure(rateKey);
      res.status(401).json({ error: 'Usuario o contraseña incorrectos.' });
      return;
    }

    loginLimiter.reset(rateKey);
    admin.lastLoginAt = new Date().toISOString();
    store.save();
    const role = store.findRole(admin.roleId);
    const evt = store.addEvent(
      'info',
      'seguridad',
      admin.username,
      role?.name || admin.roleId,
      'Inicio de sesión correcto',
      `Método: ${usedMethod}.`
    );
    emitEvent(evt);

    const token = signSessionToken(
      admin.username,
      admin.roleId,
      caps.osAuthReady && effectiveMode === 'pam' ? 'pam' : admin.authSource
    );
    const user = resolveSessionUser(token);
    res.json({ token, user });
  });

  app.get('/api/auth/me', requireAuth, (req, res) => {
    res.json({ user: req.authUser });
  });

  app.put('/api/auth/preferences', requireAuth, (req, res) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const hasLang = 'language' in body;
    const hasSortBy = 'fileSortBy' in body;
    const hasSortDir = 'fileSortDir' in body;
    const hasHidden = 'showHiddenFiles' in body;
    const hasTelegramUsername = 'telegramUsername' in body;

    if (!hasLang && !hasSortBy && !hasSortDir && !hasHidden && !hasTelegramUsername) {
      res.status(400).json({ error: 'No se proporcionaron preferencias válidas.' });
      return;
    }

    const authUser = req.authUser!;
    if (hasLang) {
      const rawLang = body.language;
      if (rawLang !== 'es' && rawLang !== 'en') {
        res.status(400).json({ error: 'Idioma inválido. Usa "es" o "en".' });
        return;
      }
      if (authUser.authSource === 'env') {
        store.setUserLanguageOverride(authUser.username, rawLang);
      } else {
        const admin = store.findAdmin(authUser.username);
        if (!admin) {
          res.status(404).json({ error: 'Usuario no encontrado.' });
          return;
        }
        admin.language = rawLang;
        store.save();
      }
    }

    if (hasSortBy || hasSortDir || hasHidden) {
      if (
        hasSortBy &&
        body.fileSortBy !== 'name' &&
        body.fileSortBy !== 'modified' &&
        body.fileSortBy !== 'size' &&
        body.fileSortBy !== 'type'
      ) {
        res.status(400).json({ error: 'Criterio de orden inválido.' });
        return;
      }
      if (hasSortDir && body.fileSortDir !== 'asc' && body.fileSortDir !== 'desc') {
        res.status(400).json({ error: 'Dirección de orden inválida.' });
        return;
      }
      if (hasHidden && typeof body.showHiddenFiles !== 'boolean') {
        res.status(400).json({ error: 'Valor inválido para showHiddenFiles.' });
        return;
      }
      store.setUserFilePrefs(authUser.username, {
        fileSortBy: hasSortBy ? (body.fileSortBy as 'name' | 'modified' | 'size' | 'type') : undefined,
        fileSortDir: hasSortDir ? (body.fileSortDir as 'asc' | 'desc') : undefined,
        showHiddenFiles: hasHidden ? (body.showHiddenFiles as boolean) : undefined,
      });
    }

    if (hasTelegramUsername) {
      if (typeof body.telegramUsername !== 'string') {
        res.status(400).json({ error: 'Nombre de usuario de Telegram inválido.' });
        return;
      }
      try {
        store.setUserTelegramUsername(authUser.username, body.telegramUsername);
        telegram.refreshPolling();
      } catch (err) {
        res.status(400).json({
          error: err instanceof Error ? err.message : 'Nombre de usuario de Telegram inválido.',
        });
        return;
      }
    }

    const token = extractBearerToken(req.header('authorization'));
    const updatedUser = resolveSessionUser(token);
    res.json({ user: updatedUser });
  });

  // ---- Telemetry ----
  app.get('/api/telemetry', requireAuth, requirePermission('metrics:read'), (_req, res) => {
    res.json(telemetry.getLatest());
  });

  app.get('/api/capabilities', requireAuth, (_req, res) => {
    res.json(telemetry.getCapabilities());
  });

  // ---- Services Control ----
  app.get('/api/services', requireAuth, requirePermission('metrics:read'), async (_req, res) => {
    const services = await processManager.listServices();
    res.json({ services });
  });

  app.post('/api/services', requireAuth, requirePermission('services:control'), async (req, res) => {
    try {
      const def = processManager.addService({
        name: String(req.body?.name || ''),
        unitName: String(req.body?.unitName || ''),
        description: String(req.body?.description || ''),
        kind: req.body?.kind === 'tcp' ? 'tcp' : 'systemd',
        port: req.body?.port ? Number(req.body.port) : undefined,
      });
      const evt = store.addEvent(
        'info',
        'servicios',
        req.authUser!.username,
        req.authUser!.roleName,
        `Servicio registrado: ${def.name}`,
        `Tipo: ${def.kind} · Identificador: ${def.unitName}`
      );
      emitEvent(evt);
      res.status(201).json({ services: await processManager.listServices() });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Error al registrar servicio.' });
    }
  });

  app.delete('/api/services/:id', requireAuth, requirePermission('services:control'), (req, res) => {
    try {
      const ok = processManager.deleteService(req.params.id);
      if (!ok) {
        res.status(404).json({ error: 'Servicio no encontrado.' });
        return;
      }
      const evt = store.addEvent(
        'info',
        'servicios',
        req.authUser!.username,
        req.authUser!.roleName,
        'Servicio eliminado',
        `ID: ${req.params.id}`
      );
      emitEvent(evt);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'No se pudo eliminar el servicio.' });
    }
  });

  app.post(
    '/api/services/:id/:action',
    requireAuth,
    requirePermission('services:control'),
    async (req, res) => {
      const action = req.params.action;
      if (action !== 'start' && action !== 'stop' && action !== 'restart') {
        res.status(400).json({ error: 'Acción inválida. Usa start, stop o restart.' });
        return;
      }
      const result = await processManager.controlService(
        req.params.id,
        action,
        req.authUser!.username,
        req.authUser!.roleName
      );
      res.status(result.ok ? 200 : 400).json(result);
    }
  );

  // ---- FastAPI & Dynamic venv Manager ----
  app.get('/api/fastapi', requireAuth, requirePermission('metrics:read'), (_req, res) => {
    res.json({ apps: processManager.listFastApiApps() });
  });

  app.get('/api/fastapi/:id/logs', requireAuth, requirePermission('events:read'), (req, res) => {
    res.json({ logs: processManager.getFastApiLogs(req.params.id) });
  });

  app.post('/api/fastapi', requireAuth, requirePermission('fastapi:manage'), (req, res) => {
    try {
      const created = processManager.createFastApiApp(req.body || {});
      const evt = store.addEvent(
        'info',
        'fastapi',
        req.authUser!.username,
        req.authUser!.roleName,
        `Backend FastAPI creado: ${created.name}`,
        `Puerto ${created.port} · Módulo ${created.modulePath} · venv ${created.venvName}`
      );
      emitEvent(evt);
      res.status(201).json({ app: created });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Error al crear backend FastAPI.' });
    }
  });

  app.put('/api/fastapi/:id', requireAuth, requirePermission('fastapi:manage'), (req, res) => {
    try {
      const updated = processManager.updateFastApiApp(req.params.id, req.body || {});
      const evt = store.addEvent(
        'info',
        'fastapi',
        req.authUser!.username,
        req.authUser!.roleName,
        `Configuración FastAPI actualizada: ${updated.name}`,
        `Puerto ${updated.port} · Workers ${updated.workers} · venv ${updated.venvName}`
      );
      emitEvent(evt);
      res.json({ app: updated });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Error al actualizar backend.' });
    }
  });

  app.delete('/api/fastapi/:id', requireAuth, requirePermission('fastapi:manage'), async (req, res) => {
    const ok = await processManager.deleteFastApiApp(req.params.id);
    if (!ok) {
      res.status(404).json({ error: 'Backend FastAPI no encontrado.' });
      return;
    }
    const evt = store.addEvent(
      'info',
      'fastapi',
      req.authUser!.username,
      req.authUser!.roleName,
      'Backend FastAPI eliminado',
      `ID: ${req.params.id}`
    );
    emitEvent(evt);
    res.json({ ok: true });
  });

  app.post(
    '/api/fastapi/:id/venv',
    requireAuth,
    requirePermission('fastapi:manage'),
    async (req, res) => {
      try {
        const packages = Array.isArray(req.body?.packages) ? req.body.packages : undefined;
        const result = await processManager.provisionVenv(
          req.params.id,
          req.authUser!.username,
          req.authUser!.roleName,
          packages
        );
        res.status(result.ok ? 200 : 400).json(result);
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Error preparando venv.' });
      }
    }
  );

  app.post(
    '/api/fastapi/:id/:action',
    requireAuth,
    requirePermission('fastapi:manage'),
    async (req, res) => {
      const action = req.params.action;
      try {
        if (action === 'start') {
          const result = await processManager.startFastApiApp(
            req.params.id,
            req.authUser!.username,
            req.authUser!.roleName
          );
          res.status(result.ok ? 200 : 400).json(result);
          return;
        }
        if (action === 'restart') {
          const result = await processManager.restartFastApiApp(
            req.params.id,
            req.authUser!.username,
            req.authUser!.roleName
          );
          res.status(result.ok ? 200 : 400).json(result);
          return;
        }
        if (action === 'stop') {
          await processManager.stopFastApiApp(req.params.id);
          const evt = store.addEvent(
            'info',
            'fastapi',
            req.authUser!.username,
            req.authUser!.roleName,
            'Backend FastAPI detenido',
            `ID: ${req.params.id}`
          );
          emitEvent(evt);
          res.json({ ok: true, message: 'Backend detenido.', apps: processManager.listFastApiApps() });
          return;
        }
        res.status(400).json({ error: 'Acción inválida.' });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Error controlando backend.' });
      }
    }
  );

  // ---- Telegram Alerts ----
  app.get('/api/telegram', requireAuth, requirePermission('metrics:read'), (_req, res) => {
    res.json({ config: telegram.getConfigView() });
  });

  app.put('/api/telegram', requireAuth, requirePermission('telegram:manage'), (req, res) => {
    const config = telegram.updateConfig(req.body || {});
    const evt = store.addEvent(
      'info',
      'telegram',
      req.authUser!.username,
      req.authUser!.roleName,
      'Reglas de alerta Telegram actualizadas',
      `Alertas ${config.enabled ? 'activadas' : 'desactivadas'} · Usuarios ${config.enabledUserCount} · CPU ${config.rules.cpuThresholdPercent}% · RAM ${config.rules.memoryThresholdPercent}% · Disco ${config.rules.diskThresholdPercent}%`
    );
    emitEvent(evt);
    res.json({ config });
  });

  app.post('/api/telegram/test', requireAuth, requirePermission('telegram:manage'), async (req, res) => {
    const latest = telemetry.getLatest();
    const message = [
      `✅ Prueba de alerta — Panel Ánodo`,
      `Host: ${latest.host.hostname}`,
      `CPU: ${latest.cpu.usagePercent}% · RAM: ${latest.memory.usagePercent}% · Disco: ${latest.primaryDiskPercent}%`,
      `Enviado por: ${req.authUser!.username} (${req.authUser!.roleName})`,
    ].join('\n');
    const result = await telegram.sendMessage(message, {
      force: true,
      actor: req.authUser!.username,
    });
    res.status(result.ok ? 200 : 400).json({ ...result, config: telegram.getConfigView() });
  });

  // ---- Events Log ----
  app.get('/api/events', requireAuth, requirePermission('events:read'), (req, res) => {
    const level = typeof req.query.level === 'string' ? req.query.level : 'all';
    const category = typeof req.query.category === 'string' ? req.query.category : 'all';
    const search = typeof req.query.search === 'string' ? req.query.search.trim().toLowerCase() : '';

    let events = store.getData().events;
    if (level !== 'all') {
      events = events.filter((e) => e.level === level);
    }
    if (category !== 'all') {
      events = events.filter((e) => e.category === category);
    }
    if (search) {
      events = events.filter(
        (e) =>
          e.action.toLowerCase().includes(search) ||
          e.detail.toLowerCase().includes(search) ||
          e.actor.toLowerCase().includes(search)
      );
    }
    res.json({ events });
  });

  // ---- OS Users, Admins & Custom RBAC Roles ----
  app.get('/api/users', requireAuth, requirePermission('users:manage'), (_req, res) => {
    const caps = telemetry.getCapabilities();
    res.json({
      admins: store.getPublicAdmins(),
      roles: store.getData().roles,
      osUsers: listOsUsers(),
      pamAvailable: caps.osAuthReady,
    });
  });

  app.post('/api/users', requireAuth, requirePermission('users:manage'), (req, res) => {
    const username = String(req.body?.username || '').trim();
    const displayName = String(req.body?.displayName || username).trim().slice(0, 60);
    const roleId = String(req.body?.roleId || 'viewer').trim();
    const authSource = req.body?.authSource === 'pam' ? 'pam' : 'local';
    const language = req.body?.language === 'en' ? 'en' : 'es';
    const password = String(req.body?.password || '');

    if (!isValidUsername(username)) {
      res.status(400).json({ error: 'Nombre de usuario del sistema operativo inválido.' });
      return;
    }
    if (!store.findRole(roleId)) {
      res.status(400).json({ error: 'El rol seleccionado no existe.' });
      return;
    }
    if (store.findAdmin(username)) {
      res.status(409).json({ error: `El usuario "${username}" ya tiene acceso asignado.` });
      return;
    }
    if (authSource === 'local' && password.length < 8) {
      res.status(400).json({ error: 'Define una contraseña de al menos 8 caracteres.' });
      return;
    }

    store.getData().admins.push({
      username,
      displayName: displayName || username,
      roleId,
      enabled: true,
      authSource,
      language,
      passwordHash: authSource === 'local' ? hashPassword(password) : null,
      hasPassword: authSource === 'local',
      createdAt: new Date().toISOString(),
      lastLoginAt: null,
    });
    store.save();

    const roleName = store.findRole(roleId)?.name || roleId;
    const evt = store.addEvent(
      'info',
      'usuarios',
      req.authUser!.username,
      req.authUser!.roleName,
      `Administrador asignado: ${username}`,
      `Rol: ${roleName} · Autenticación: ${authSource === 'pam' ? 'PAM del SO' : 'Local cifrada'}`
    );
    emitEvent(evt);
    res.status(201).json({ admins: store.getPublicAdmins() });
  });

  app.put('/api/users/:username', requireAuth, requirePermission('users:manage'), (req, res) => {
    const admin = store.findAdmin(req.params.username);
    if (!admin) {
      res.status(404).json({ error: 'Usuario no encontrado.' });
      return;
    }
    if (typeof req.body?.displayName === 'string' && req.body.displayName.trim()) {
      admin.displayName = req.body.displayName.trim().slice(0, 60);
    }
    if (typeof req.body?.roleId === 'string') {
      if (!store.findRole(req.body.roleId)) {
        res.status(400).json({ error: 'El rol especificado no existe.' });
        return;
      }
      admin.roleId = req.body.roleId;
    }
    if (typeof req.body?.enabled === 'boolean') {
      if (admin.username === req.authUser!.username && !req.body.enabled) {
        res.status(400).json({ error: 'No puedes deshabilitar tu propia cuenta activa.' });
        return;
      }
      admin.enabled = req.body.enabled;
    }
    if (typeof req.body?.password === 'string' && req.body.password.length > 0) {
      if (req.body.password.length < 8) {
        res.status(400).json({ error: 'La nueva contraseña debe tener al menos 8 caracteres.' });
        return;
      }
      admin.passwordHash = hashPassword(req.body.password);
      admin.hasPassword = true;
    }
    if (req.body?.authSource === 'pam' || req.body?.authSource === 'local') {
      admin.authSource = req.body.authSource;
    }
    if (req.body?.language === 'es' || req.body?.language === 'en') {
      admin.language = req.body.language;
    }
    store.save();

    const evt = store.addEvent(
      'info',
      'usuarios',
      req.authUser!.username,
      req.authUser!.roleName,
      `Perfil actualizado: ${admin.username}`,
      `Rol: ${store.findRole(admin.roleId)?.name || admin.roleId} · Estado: ${admin.enabled ? 'activo' : 'deshabilitado'}`
    );
    emitEvent(evt);
    res.json({ admins: store.getPublicAdmins() });
  });

  app.delete('/api/users/:username', requireAuth, requirePermission('users:manage'), (req, res) => {
    const username = req.params.username;
    if (username === req.authUser!.username) {
      res.status(400).json({ error: 'No puedes eliminar tu propia cuenta activa.' });
      return;
    }
    const admins = store.getData().admins;
    const idx = admins.findIndex((a) => a.username === username);
    if (idx === -1) {
      res.status(404).json({ error: 'Usuario no encontrado.' });
      return;
    }
    admins.splice(idx, 1);
    store.removeUserTelegramData(username);
    store.save();
    telegram.refreshPolling();
    const evt = store.addEvent(
      'warning',
      'usuarios',
      req.authUser!.username,
      req.authUser!.roleName,
      `Acceso revocado: ${username}`,
      'El usuario del sistema operativo ya no tiene permisos en el panel.'
    );
    emitEvent(evt);
    res.json({ admins: store.getPublicAdmins() });
  });

  app.post('/api/roles', requireAuth, requirePermission('users:manage'), (req, res) => {
    const name = String(req.body?.name || '').trim().slice(0, 50);
    const description = String(req.body?.description || '').trim().slice(0, 180);
    const permissions = sanitizePermissions(req.body?.permissions);

    if (!name) {
      res.status(400).json({ error: 'Ingresa un nombre para el rol.' });
      return;
    }
    if (permissions.length === 0) {
      res.status(400).json({ error: 'Selecciona al menos un permiso para el rol.' });
      return;
    }
    const role = {
      id: generateId('role'),
      name,
      description,
      permissions,
      isSystem: false,
      createdAt: new Date().toISOString(),
    };
    store.getData().roles.push(role);
    store.save();

    const evt = store.addEvent(
      'info',
      'usuarios',
      req.authUser!.username,
      req.authUser!.roleName,
      `Rol personalizado creado: ${name}`,
      `Permisos: ${permissions.join(', ')}`
    );
    emitEvent(evt);
    res.status(201).json({ roles: store.getData().roles });
  });

  app.put('/api/roles/:id', requireAuth, requirePermission('users:manage'), (req, res) => {
    const role = store.findRole(req.params.id);
    if (!role) {
      res.status(404).json({ error: 'Rol no encontrado.' });
      return;
    }
    if (role.id === 'superadmin') {
      res.status(400).json({ error: 'El rol Superadministrador mantiene acceso total por seguridad.' });
      return;
    }
    if (typeof req.body?.name === 'string' && req.body.name.trim()) {
      role.name = req.body.name.trim().slice(0, 50);
    }
    if (typeof req.body?.description === 'string') {
      role.description = req.body.description.trim().slice(0, 180);
    }
    if (Array.isArray(req.body?.permissions)) {
      const nextPerms = sanitizePermissions(req.body.permissions);
      if (nextPerms.length === 0) {
        res.status(400).json({ error: 'El rol debe conservar al menos un permiso.' });
        return;
      }
      role.permissions = nextPerms;
    }
    store.save();

    const evt = store.addEvent(
      'info',
      'usuarios',
      req.authUser!.username,
      req.authUser!.roleName,
      `Rol actualizado: ${role.name}`,
      `Permisos: ${role.permissions.join(', ')}`
    );
    emitEvent(evt);
    res.json({ roles: store.getData().roles });
  });

  app.delete('/api/roles/:id', requireAuth, requirePermission('users:manage'), (req, res) => {
    const roles = store.getData().roles;
    const idx = roles.findIndex((r) => r.id === req.params.id);
    if (idx === -1) {
      res.status(404).json({ error: 'Rol no encontrado.' });
      return;
    }
    if (roles[idx].isSystem) {
      res.status(400).json({ error: 'Los roles base del sistema no pueden eliminarse.' });
      return;
    }
    const inUse = store.getData().admins.some((a) => a.roleId === roles[idx].id);
    if (inUse) {
      res.status(400).json({
        error: 'Reasigna primero los usuarios que utilizan este rol antes de eliminarlo.',
      });
      return;
    }
    const removed = roles.splice(idx, 1)[0];
    store.save();

    const evt = store.addEvent(
      'warning',
      'usuarios',
      req.authUser!.username,
      req.authUser!.roleName,
      `Rol personalizado eliminado: ${removed.name}`,
      `ID: ${removed.id}`
    );
    emitEvent(evt);
    res.json({ roles: store.getData().roles });
  });

  // ---- Battery & UPS Statistics ----
  app.get('/api/battery', requireAuth, requirePermission('metrics:read'), async (_req, res) => {
    await batteryMonitor.poll(true);
    res.json(batteryMonitor.getSummary());
  });

  // ---- Responsive File Browser, Editor & Media Streaming ----
  const makeFileAccess = (username: string) => ({
    isForbiddenPath: (absPath: string) => vaultManager.isPathOwnedByOther(absPath, username),
  });

  const handleFileRouteError = (res: Response, err: unknown, fallbackMessage: string) => {
    const status =
      err instanceof FileAccessError || err instanceof VaultOwnershipError ? err.statusCode : 400;
    res.status(status).json({ error: err instanceof Error ? err.message : fallbackMessage });
  };

  app.get('/api/files', requireAuth, requirePermission('files:read'), (req, res) => {
    try {
      const target = typeof req.query.path === 'string' ? req.query.path : '';
      res.json(
        fileBrowser.listDirectory(target, makeFileAccess(req.authUser!.username), {
          username: req.authUser!.username,
          defaultToHome: true,
        })
      );
    } catch (err) {
      handleFileRouteError(res, err, 'Error listando carpeta.');
    }
  });

  app.get('/api/files/preview', requireAuth, requirePermission('files:read'), (req, res) => {
    try {
      const target = typeof req.query.path === 'string' ? req.query.path : '';
      res.json(
        fileBrowser.previewFile(target, makeFileAccess(req.authUser!.username), req.authUser!.username)
      );
    } catch (err) {
      handleFileRouteError(res, err, 'Error abriendo archivo.');
    }
  });

  app.put('/api/files/save', requireAuth, requirePermission('files:manage'), (req, res) => {
    try {
      const target = typeof req.body?.path === 'string' ? req.body.path : '';
      const content = typeof req.body?.content === 'string' ? req.body.content : '';
      const updated = fileBrowser.saveFile(
        target,
        content,
        makeFileAccess(req.authUser!.username),
        req.authUser!.username
      );
      const evt = store.addEvent(
        'info',
        'archivos',
        req.authUser!.username,
        req.authUser!.roleName,
        `Archivo editado: ${updated.name}`,
        `Ruta: ${updated.relativePath} · Lenguaje: ${updated.language}`
      );
      emitEvent(evt);
      res.json(updated);
    } catch (err) {
      handleFileRouteError(res, err, 'No se pudo guardar el archivo.');
    }
  });

  app.post('/api/files/media-ticket', requireAuth, requirePermission('files:read'), (req, res) => {
    try {
      const target = typeof req.body?.path === 'string' ? req.body.path : '';
      const info = fileBrowser.getMediaInfo(
        target,
        makeFileAccess(req.authUser!.username),
        req.authUser!.username
      );
      const ticket = signMediaTicket(req.authUser!.username, target, req.authUser!.authSource);
      res.json({
        ticket,
        mimeType: info.mimeType,
        sizeBytes: info.sizeBytes,
        name: info.name,
        mediaKind: info.mediaKind,
      });
    } catch (err) {
      handleFileRouteError(res, err, 'No se pudo preparar la vista multimedia.');
    }
  });

  app.get('/api/files/stream', (req, res) => {
    const ticketRaw = typeof req.query.ticket === 'string' ? req.query.ticket : '';
    const payload = verifyMediaTicket(ticketRaw);
    if (!payload) {
      res.status(401).json({ error: 'Enlace multimedia no válido o expirado.' });
      return;
    }

    const envOverrideActive = Boolean((process.env.ADMIN_PASSCODE || '').trim());
    if (payload.authSource === 'env') {
      if (!envOverrideActive) {
        res.status(401).json({ error: 'Sesión no válida.' });
        return;
      }
    } else {
      const admin = store.findAdmin(payload.sub);
      const role = admin ? store.findRole(admin.roleId) : undefined;
      if (!admin || !admin.enabled || !role || !role.permissions.includes('files:read')) {
        res.status(403).json({ error: 'Permiso revocado para acceder a este archivo.' });
        return;
      }
    }

    try {
      const info = fileBrowser.getMediaInfo(payload.path, makeFileAccess(payload.sub), payload.sub);
      const total = info.sizeBytes;
      const rangeHeader = req.headers.range;

      res.setHeader('Content-Type', info.mimeType);
      res.setHeader('Content-Disposition', 'inline');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'");
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Accept-Ranges', 'bytes');

      if (rangeHeader && /^bytes=\d*-\d*$/.test(rangeHeader)) {
        const parts = rangeHeader.replace(/^bytes=/, '').split('-');
        const start = parts[0] ? Number.parseInt(parts[0], 10) : 0;
        const end = parts[1] ? Number.parseInt(parts[1], 10) : total - 1;

        if (
          Number.isNaN(start) ||
          Number.isNaN(end) ||
          start < 0 ||
          end >= total ||
          start > end
        ) {
          res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
          return;
        }

        const chunkSize = end - start + 1;
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
        res.setHeader('Content-Length', String(chunkSize));
        fs.createReadStream(info.fullPath, { start, end }).pipe(res);
        return;
      }

      res.setHeader('Content-Length', String(total));
      fs.createReadStream(info.fullPath).pipe(res);
    } catch (err) {
      handleFileRouteError(res, err, 'Error transmitiendo archivo multimedia.');
    }
  });

  app.get('/api/files/download', requireAuth, requirePermission('files:read'), (req, res) => {
    try {
      const target = typeof req.query.path === 'string' ? req.query.path : '';
      const { fullPath, name } = fileBrowser.getDownloadPath(
        target,
        makeFileAccess(req.authUser!.username),
        req.authUser!.username
      );
      res.download(fullPath, name);
    } catch (err) {
      handleFileRouteError(res, err, 'No se pudo descargar el archivo.');
    }
  });

  app.post('/api/files/mkdir', requireAuth, requirePermission('files:manage'), (req, res) => {
    try {
      const parentPath = typeof req.body?.parentPath === 'string' ? req.body.parentPath : '';
      const name = typeof req.body?.name === 'string' ? req.body.name : '';
      const access = makeFileAccess(req.authUser!.username);
      fileBrowser.createDirectory(parentPath, name, access, req.authUser!.username);
      const evt = store.addEvent(
        'info',
        'archivos',
        req.authUser!.username,
        req.authUser!.roleName,
        `Carpeta creada: ${name}`,
        `Ubicación: ${parentPath || '~'}`
      );
      emitEvent(evt);
      res.status(201).json(
        fileBrowser.listDirectory(parentPath, access, {
          username: req.authUser!.username,
          defaultToHome: true,
        })
      );
    } catch (err) {
      handleFileRouteError(res, err, 'No se pudo crear la carpeta.');
    }
  });

  app.post('/api/files/upload', requireAuth, requirePermission('files:manage'), (req, res) => {
    const dirPath = typeof req.query.path === 'string' ? req.query.path : '';
    const rawName = typeof req.query.name === 'string' ? req.query.name : '';
    const access = makeFileAccess(req.authUser!.username);

    let target: { targetDir: string; targetFull: string; tmpPath: string; fileName: string; mode: number };
    try {
      target = fileBrowser.prepareUploadTarget(dirPath, rawName, access, req.authUser!.username);
    } catch (err) {
      handleFileRouteError(res, err, 'No se pudo preparar la carga del archivo.');
      return;
    }

    const contentLengthHeader = req.headers['content-length'];
    if (contentLengthHeader) {
      const declared = Number.parseInt(String(contentLengthHeader), 10);
      if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES) {
        res.status(413).json({
          error: `El archivo supera el límite máximo de ${Math.round(MAX_UPLOAD_BYTES / (1024 * 1024))} MB.`,
        });
        return;
      }
    }

    let bytesWritten = 0;
    let finished = false;
    const writeStream = fs.createWriteStream(target.tmpPath, { mode: target.mode });

    const cleanup = () => {
      try {
        if (fs.existsSync(target.tmpPath)) fs.unlinkSync(target.tmpPath);
      } catch {
        // ignore cleanup error
      }
    };

    const fail = (statusCode: number, message: string) => {
      if (finished) return;
      finished = true;
      writeStream.destroy();
      cleanup();
      if (!res.headersSent) {
        res.status(statusCode).json({ error: message });
      }
    };

    req.on('data', (chunk: Buffer) => {
      if (finished) return;
      bytesWritten += chunk.length;
      if (bytesWritten > MAX_UPLOAD_BYTES) {
        fail(
          413,
          `El archivo supera el límite máximo de ${Math.round(MAX_UPLOAD_BYTES / (1024 * 1024))} MB.`
        );
        req.destroy();
        return;
      }
      if (!writeStream.write(chunk)) {
        req.pause();
        writeStream.once('drain', () => req.resume());
      }
    });

    req.on('aborted', () => {
      fail(499, 'Carga cancelada por el cliente.');
    });

    req.on('close', () => {
      if (!finished && !req.complete) {
        fail(499, 'Carga cancelada por el cliente.');
      }
    });

    req.on('error', () => {
      fail(400, 'Error recibiendo el archivo.');
    });

    writeStream.on('error', (err) => {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'EACCES' || code === 'EPERM') {
        fail(403, 'Permiso denegado para escribir en esta carpeta.');
      } else {
        fail(500, 'No se pudo guardar el archivo cargado.');
      }
    });

    req.on('end', () => {
      if (finished) return;
      writeStream.end(() => {
        if (finished) return;
        finished = true;
        try {
          fs.renameSync(target.tmpPath, target.targetFull);
          const evt = store.addEvent(
            'info',
            'archivos',
            req.authUser!.username,
            req.authUser!.roleName,
            `Archivo cargado: ${target.fileName}`,
            `Ubicación: ${target.targetDir} (${bytesWritten} bytes)`
          );
          emitEvent(evt);
          res.status(201).json({
            ok: true,
            file: {
              name: target.fileName,
              relativePath: target.targetFull.split(path.sep).join('/'),
              sizeBytes: bytesWritten,
            },
            listing: fileBrowser.listDirectory(target.targetDir, access, {
              username: req.authUser!.username,
              defaultToHome: true,
            }),
          });
        } catch (err) {
          cleanup();
          handleFileRouteError(res, err, 'No se pudo finalizar la carga del archivo.');
        }
      });
    });
  });

  app.post('/api/files/compress', requireAuth, requirePermission('files:manage'), (req, res) => {
    try {
      const paths = Array.isArray(req.body?.paths)
        ? (req.body.paths as unknown[]).filter((p): p is string => typeof p === 'string')
        : [];
      const format = typeof req.body?.format === 'string' ? req.body.format : 'zip';
      const name = typeof req.body?.name === 'string' ? req.body.name : '';
      const destDir = typeof req.body?.destDir === 'string' ? req.body.destDir : '';
      const access = makeFileAccess(req.authUser!.username);
      const info = fileBrowser.compressEntries(
        paths,
        format,
        name,
        destDir,
        access,
        req.authUser!.username
      );
      const evt = store.addEvent(
        'info',
        'archivos',
        req.authUser!.username,
        req.authUser!.roleName,
        `Archivo comprimido: ${info.name}`,
        `${info.entryCount} elemento(s) · ${info.format} · ${info.relativePath}`
      );
      emitEvent(evt);
      res.status(201).json({
        ok: true,
        archive: {
          name: info.name,
          relativePath: info.relativePath,
          sizeBytes: info.sizeBytes,
          entryCount: info.entryCount,
          format: info.format,
        },
        listing: fileBrowser.listDirectory(info.destDir, access, {
          username: req.authUser!.username,
          defaultToHome: true,
        }),
      });
    } catch (err) {
      handleFileRouteError(res, err, 'No se pudo comprimir.');
    }
  });

  app.post('/api/files/extract', requireAuth, requirePermission('files:manage'), (req, res) => {
    try {
      const archivePath = typeof req.body?.path === 'string' ? req.body.path : '';
      const createSubfolder = Boolean(req.body?.createSubfolder);
      const destDir = typeof req.body?.destDir === 'string' ? req.body.destDir : '';
      const access = makeFileAccess(req.authUser!.username);
      const info = fileBrowser.extractArchive(
        archivePath,
        createSubfolder,
        destDir,
        access,
        req.authUser!.username
      );
      const evt = store.addEvent(
        'info',
        'archivos',
        req.authUser!.username,
        req.authUser!.roleName,
        `Archivo descomprimido: ${path.basename(archivePath)}`,
        `${info.extractedCount} archivo(s) en ${info.destination}`
      );
      emitEvent(evt);
      const listTarget =
        createSubfolder && !destDir ? path.posix.dirname(archivePath) : info.destination;
      res.json({
        ok: true,
        destination: info.destination,
        extractedCount: info.extractedCount,
        listing: fileBrowser.listDirectory(listTarget, access, {
          username: req.authUser!.username,
          defaultToHome: true,
        }),
      });
    } catch (err) {
      handleFileRouteError(res, err, 'No se pudo descomprimir.');
    }
  });

  app.delete('/api/files', requireAuth, requirePermission('files:manage'), (req, res) => {
    try {
      const target = typeof req.query.path === 'string' ? req.query.path : '';
      fileBrowser.deleteEntry(target, makeFileAccess(req.authUser!.username), req.authUser!.username);
      const evt = store.addEvent(
        'warning',
        'archivos',
        req.authUser!.username,
        req.authUser!.roleName,
        'Elemento eliminado',
        `Ruta: ${target}`
      );
      emitEvent(evt);
      res.json({ ok: true });
    } catch (err) {
      handleFileRouteError(res, err, 'No se pudo eliminar.');
    }
  });

  app.post('/api/files/rename', requireAuth, requirePermission('files:manage'), (req, res) => {
    try {
      const target = typeof req.body?.path === 'string' ? req.body.path : '';
      const newName = typeof req.body?.newName === 'string' ? req.body.newName : '';
      const renamed = fileBrowser.renameEntry(
        target,
        newName,
        makeFileAccess(req.authUser!.username),
        req.authUser!.username
      );
      const evt = store.addEvent(
        'info',
        'archivos',
        req.authUser!.username,
        req.authUser!.roleName,
        `Elemento renombrado: ${renamed.name}`,
        `Nueva ruta: ${renamed.relativePath}`
      );
      emitEvent(evt);
      res.json({ ok: true, entry: renamed });
    } catch (err) {
      handleFileRouteError(res, err, 'No se pudo renombrar.');
    }
  });

  // ---- Power Profiles & Shutdown Management ----
  app.get('/api/power', requireAuth, requirePermission('metrics:read'), async (_req, res) => {
    await batteryMonitor.poll(true);
    res.json(await powerManager.getStatus());
  });

  app.put('/api/power/profile', requireAuth, requirePermission('power:manage'), async (req, res) => {
    try {
      const raw = typeof req.body?.profile === 'string' ? req.body.profile : '';
      const profile = mapProfileAlias(raw);
      if (!profile) {
        res.status(400).json({ error: 'Perfil de energía inválido.' });
        return;
      }
      const result = await powerManager.setProfile(
        profile,
        req.authUser!.username,
        req.authUser!.roleName
      );
      res.status(result.ok ? 200 : 400).json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Error cambiando perfil.' });
    }
  });

  app.put('/api/power/settings', requireAuth, requirePermission('power:manage'), async (req, res) => {
    powerManager.updateBatterySettings(
      req.body || {},
      req.authUser!.username,
      req.authUser!.roleName
    );
    res.json(await powerManager.getStatus());
  });

  app.post('/api/power/shutdown', requireAuth, requirePermission('power:manage'), async (req, res) => {
    const confirm = req.body?.confirm === true;
    if (!confirm) {
      res.status(400).json({ error: 'Confirma explícitamente la orden de apagado.' });
      return;
    }
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : 'Apagado manual desde el módulo de energía';
    const result = await powerManager.requestShutdown(
      reason,
      req.authUser!.username,
      req.authUser!.roleName
    );
    res.status(result.ok ? 200 : 400).json(result);
  });

  // ---- OpenVPN Users & Access Monitor ----
  app.get('/api/openvpn', requireAuth, requirePermission('metrics:read'), async (_req, res) => {
    openVpnManager.pollConnections();
    res.json(await openVpnManager.getStatus());
  });

  app.post(
    '/api/openvpn/service/:action',
    requireAuth,
    requirePermission('openvpn:manage'),
    async (req, res) => {
      const action = req.params.action;
      if (action !== 'start' && action !== 'stop' && action !== 'restart') {
        res.status(400).json({ error: 'Acción inválida. Usa start, stop o restart.' });
        return;
      }
      const result = await openVpnManager.controlService(
        action,
        req.authUser!.username,
        req.authUser!.roleName
      );
      res.status(result.ok ? 200 : 400).json(result);
    }
  );

  app.post('/api/openvpn/users', requireAuth, requirePermission('openvpn:manage'), async (req, res) => {
    try {
      const result = await openVpnManager.createUser(
        {
          username: String(req.body?.username || ''),
          email: String(req.body?.email || ''),
          notes: String(req.body?.notes || ''),
        },
        req.authUser!.username,
        req.authUser!.roleName
      );
      res.status(result.ok ? 201 : 400).json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Error creando usuario VPN.' });
    }
  });

  app.post(
    '/api/openvpn/users/:username/revoke',
    requireAuth,
    requirePermission('openvpn:manage'),
    async (req, res) => {
      try {
        const result = await openVpnManager.revokeUser(
          req.params.username,
          req.authUser!.username,
          req.authUser!.roleName
        );
        res.status(result.ok ? 200 : 400).json(result);
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Error revocando usuario.' });
      }
    }
  );

  app.delete(
    '/api/openvpn/users/:username',
    requireAuth,
    requirePermission('openvpn:manage'),
    async (req, res) => {
      try {
        const ok = openVpnManager.deleteUserRecord(
          req.params.username,
          req.authUser!.username,
          req.authUser!.roleName
        );
        if (!ok) {
          res.status(404).json({ error: 'Usuario VPN no encontrado.' });
          return;
        }
        res.json({ ok: true, status: await openVpnManager.getStatus() });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Error eliminando usuario.' });
      }
    }
  );

  app.get(
    '/api/openvpn/users/:username/profile',
    requireAuth,
    requirePermission('openvpn:manage'),
    (req, res) => {
      try {
        const { fullPath, filename } = openVpnManager.getClientProfileDownload(req.params.username);
        res.download(fullPath, filename);
      } catch (err) {
        res.status(404).json({ error: err instanceof Error ? err.message : 'Perfil .ovpn no disponible.' });
      }
    }
  );

  // ---- EncFS Encrypted Vaults (Baúl cifrado — propiedad exclusiva del creador) ----
  app.get('/api/vaults', requireAuth, requirePermission('metrics:read'), (req, res) => {
    res.json({
      vaults: vaultManager.listVaults(req.authUser!.username),
      baseDir: vaultManager.getBaseDir(),
      encfsAvailable: telemetry.getCapabilities().encfsAvailable,
      fusermountAvailable: telemetry.getCapabilities().fusermountAvailable,
    });
  });

  app.post('/api/vaults', requireAuth, requirePermission('vault:manage'), async (req, res) => {
    try {
      const mode = req.body?.mode === 'existing' ? 'existing' : 'create';
      const passphrase =
        typeof req.body?.passphrase === 'string'
          ? req.body.passphrase
          : typeof req.body?.password === 'string'
            ? req.body.password
            : '';
      const result = await vaultManager.createVault({
        name: String(req.body?.name || ''),
        slug: String(req.body?.slug || ''),
        description: String(req.body?.description || ''),
        ownerUsername: req.authUser!.username,
        createDirs: req.body?.createDirs !== false,
        mode,
        cipherDir: typeof req.body?.cipherDir === 'string' ? req.body.cipherDir : undefined,
        mountDir: typeof req.body?.mountDir === 'string' ? req.body.mountDir : undefined,
        passphrase: passphrase || undefined,
      });
      const evt = store.addEvent(
        'info',
        'baul',
        req.authUser!.username,
        req.authUser!.roleName,
        mode === 'existing'
          ? `Baúl cifrado vinculado: ${result.vault.name}`
          : result.initializedNow
            ? `Baúl cifrado creado e inicializado: ${result.vault.name}`
            : `Baúl cifrado registrado: ${result.vault.name}`,
        `Identificador: ${result.vault.slug} · Acceso exclusivo de ${req.authUser!.username}`
      );
      emitEvent(evt);
      res.status(201).json({
        vault: result.vault,
        initializedNow: result.initializedNow,
        message: result.message,
        vaults: vaultManager.listVaults(req.authUser!.username),
        baseDir: vaultManager.getBaseDir(),
        encfsAvailable: telemetry.getCapabilities().encfsAvailable,
        fusermountAvailable: telemetry.getCapabilities().fusermountAvailable,
      });
    } catch (err) {
      handleFileRouteError(res, err, 'Error creando baúl cifrado.');
    }
  });

  app.post('/api/vaults/:id/open', requireAuth, requirePermission('vault:manage'), async (req, res) => {
    try {
      const passphrase =
        typeof req.body?.passphrase === 'string'
          ? req.body.passphrase
          : typeof req.body?.password === 'string'
            ? req.body.password
            : '';
      const result = await vaultManager.openVault(
        req.params.id,
        passphrase,
        req.authUser!.username,
        req.authUser!.roleName
      );
      res
        .status(result.ok ? 200 : 400)
        .json({ ...result, vaults: vaultManager.listVaults(req.authUser!.username) });
    } catch (err) {
      handleFileRouteError(res, err, 'Error abriendo baúl cifrado.');
    }
  });

  app.post('/api/vaults/:id/close', requireAuth, requirePermission('vault:manage'), async (req, res) => {
    try {
      const result = await vaultManager.closeVault(
        req.params.id,
        req.authUser!.username,
        req.authUser!.roleName
      );
      res
        .status(result.ok ? 200 : 400)
        .json({ ...result, vaults: vaultManager.listVaults(req.authUser!.username) });
    } catch (err) {
      handleFileRouteError(res, err, 'Error cerrando baúl cifrado.');
    }
  });

  app.delete('/api/vaults/:id', requireAuth, requirePermission('vault:manage'), async (req, res) => {
    try {
      const ok = await vaultManager.deleteVaultRecord(
        req.params.id,
        req.authUser!.username,
        req.authUser!.roleName
      );
      if (!ok) {
        res.status(404).json({ error: 'Baúl cifrado no encontrado.' });
        return;
      }
      res.json({ ok: true, vaults: vaultManager.listVaults(req.authUser!.username) });
    } catch (err) {
      handleFileRouteError(res, err, 'Error eliminando registro.');
    }
  });

  // ---- HTTP/HTTPS + WebSocket Server ----
  const sslCertPath = (process.env.SSL_CERT_PATH || '').trim();
  const sslKeyPath = (process.env.SSL_KEY_PATH || '').trim();
  const useHttps = Boolean(
    sslCertPath && sslKeyPath && fs.existsSync(sslCertPath) && fs.existsSync(sslKeyPath)
  );
  const server = useHttps
    ? https.createServer(
        {
          cert: fs.readFileSync(sslCertPath),
          key: fs.readFileSync(sslKeyPath),
        },
        app
      )
    : http.createServer(app);
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 64 * 1024 });

  wss.on('connection', (ws) => {
    let authenticated = false;
    const authTimer = setTimeout(() => {
      if (!authenticated) {
        ws.close(4001, 'No autenticado');
      }
    }, 6000);

    ws.on('message', async (raw) => {
      try {
        const msg = JSON.parse(String(raw)) as { type?: string; token?: string };
        if (msg.type === 'auth' && typeof msg.token === 'string') {
          const user = resolveSessionUser(msg.token);
          if (!user) {
            ws.close(4001, 'Token inválido');
            return;
          }
          authenticated = true;
          clearTimeout(authTimer);
          const canReadEvents = user.permissions.includes('events:read');
          wsClients.set(ws, { canReadEvents, username: user.username });
          const services = await processManager.listServices();
          ws.send(
            JSON.stringify({
              type: 'init',
              payload: {
                telemetry: telemetry.getLatest(),
                services,
                fastapiApps: processManager.listFastApiApps(),
                events: canReadEvents ? store.getData().events.slice(0, 50) : [],
              },
            })
          );
        } else if (msg.type === 'ping' && authenticated) {
          ws.send('{"type":"pong"}');
        }
      } catch {
        // Ignore malformed packets
      }
    });

    ws.on('close', () => {
      clearTimeout(authTimer);
      wsClients.delete(ws);
    });
  });

  // Real-time OS telemetry + battery/UPS loop (every 2 seconds)
  const telemetryInterval = setInterval(() => {
    void batteryMonitor.poll().then(() => {
      const snap = telemetry.sample();
      telegram.evaluateTelemetry(snap);
      if (wsClients.size > 0) {
        broadcastWs('telemetry:tick', snap);
      }
    });
  }, 2000);

  // Periodic service & OpenVPN health broadcast (every 10 seconds)
  const servicesInterval = setInterval(() => {
    openVpnManager.pollConnections();
    if (wsClients.size > 0) {
      void processManager.listServices().then((services) => {
        broadcastWs('services:update', services);
      });
      broadcastWs('fastapi:update', processManager.listFastApiApps());
    }
  }, 10_000);

  // ---- Let's Encrypt HTTP-01 Challenge ----
  const acmeWebroot = path.resolve(
    process.env.ACME_WEBROOT || path.join(process.cwd(), 'acme-webroot')
  );
  app.get('/.well-known/acme-challenge/:token', (req, res) => {
    const token = String(req.params.token || '');
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(token)) {
      res.status(400).type('text/plain').send('Token ACME inválido.');
      return;
    }
    const challengeDir = path.resolve(acmeWebroot, '.well-known', 'acme-challenge');
    const challengeFile = path.resolve(challengeDir, token);
    if (!challengeFile.startsWith(challengeDir + path.sep) || !fs.existsSync(challengeFile)) {
      res.status(404).type('text/plain').send('Challenge no encontrado.');
      return;
    }
    res.type('text/plain').send(fs.readFileSync(challengeFile, 'utf8'));
  });

  // ---- Frontend Serving (Vite dev middleware vs production dist) ----
  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    // Prevent vite.config.ts from enabling HMR WebSocket on port 24678 when proxied behind nginx/iframe
    process.env.DISABLE_HMR = 'true';
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: 'spa',
    });
    // Vite 8 still serves /@vite/client with an unconditional vite-hmr WebSocket connect()
    // even when hmr: false / ws: false. Intercept it with a clean, WebSocket-free shim that
    // preserves CSS injection/removal for dev stylesheets.
    app.get('/@vite/client', (_req, res) => {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.send(`
const sheetsMap = new Map();
export function updateStyle(id, content) {
  let style = sheetsMap.get(id);
  if (!style) {
    style = document.createElement('style');
    style.setAttribute('type', 'text/css');
    style.setAttribute('data-vite-dev-id', id);
    style.textContent = content;
    document.head.appendChild(style);
    sheetsMap.set(id, style);
  } else {
    style.textContent = content;
  }
}
export function removeStyle(id) {
  const style = sheetsMap.get(id);
  if (style) {
    document.head.removeChild(style);
    sheetsMap.delete(id);
  }
}
export function createHotContext(_moduleUrl) {
  return {
    data: {},
    accept() {},
    acceptExports() {},
    dispose() {},
    prune() {},
    invalidate() {},
    decline() {},
    on() {},
    off() {},
    send() {},
  };
}
export function injectQuery(url, queryToInject) {
  if (url[0] !== '.' && url[0] !== '/') return url;
  const pathname = url.replace(/[?#].*$/, '');
  const { search, hash } = new URL(url, 'http://vite.dev');
  return pathname + '?' + queryToInject + (search ? '&' + search.slice(1) : '') + hash;
}
export class ErrorOverlay extends (typeof HTMLElement !== 'undefined' ? HTMLElement : Object) {}
`);
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  server.listen(PORT, '0.0.0.0', () => {
    const scheme = useHttps ? 'https' : 'http';
    const host = useHttps && process.env.SSL_DOMAIN ? process.env.SSL_DOMAIN.trim() : 'localhost';
    console.log(`Ánodo Server Dashboard activo en ${scheme}://${host}:${PORT}`);
  });

  const cleanup = async () => {
    clearInterval(telemetryInterval);
    clearInterval(servicesInterval);
    telegram.stopPolling();
    await processManager.shutdownAll();
    server.close(() => process.exit(0));
  };

  process.on('SIGTERM', () => void cleanup());
  process.on('SIGINT', () => void cleanup());
}

void startServer();

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type {
  OpenVpnActiveClient,
  OpenVpnStatusResponse,
  OpenVpnUser,
  ServerEvent,
  ServiceState,
} from '../src/shared/types.ts';
import { isValidSystemdUnit, isValidVpnUsername, resolveConfinedPath } from './security.ts';
import type { StateStore } from './store.ts';

const execFileAsync = promisify(execFile);

const CANDIDATE_STATUS_LOGS = [
  '/var/log/openvpn/openvpn-status.log',
  '/var/log/openvpn-status.log',
  '/run/openvpn-server/status-server.log',
  '/run/openvpn/server.status',
  '/etc/openvpn/openvpn-status.log',
];

const CANDIDATE_EASYRSA_DIRS = [
  '/etc/openvpn/easy-rsa',
  '/etc/openvpn/server/easy-rsa',
  '/usr/share/easy-rsa',
];

export class OpenVpnManager {
  private store: StateStore;
  private onEvent: (evt: ServerEvent) => void;
  private openvpnAvailable = false;
  private easyrsaAvailable = false;
  private systemctlAvailable = false;
  private statusLogPath: string;
  private easyrsaDir: string;
  private serviceUnit: string;
  private clientsDir: string;
  private prevActive = new Map<string, OpenVpnActiveClient>();
  private initialized = false;

  constructor(store: StateStore, onEvent: (evt: ServerEvent) => void) {
    this.store = store;
    this.onEvent = onEvent;

    const envLog = (process.env.OPENVPN_STATUS_LOG || '').trim();
    this.statusLogPath =
      envLog || CANDIDATE_STATUS_LOGS.find((p) => fs.existsSync(p)) || CANDIDATE_STATUS_LOGS[0];

    const envEasyRsa = (process.env.OPENVPN_EASYRSA_DIR || '').trim();
    this.easyrsaDir =
      envEasyRsa || CANDIDATE_EASYRSA_DIRS.find((p) => fs.existsSync(p)) || CANDIDATE_EASYRSA_DIRS[0];

    const envUnit = (process.env.OPENVPN_SERVICE || '').trim();
    this.serviceUnit =
      envUnit && isValidSystemdUnit(envUnit) ? envUnit : 'openvpn-server@server';

    const envClients = (process.env.OPENVPN_CLIENTS_DIR || '').trim();
    this.clientsDir = envClients || '/etc/openvpn/client';
  }

  setCapabilities(opts: {
    openvpnAvailable: boolean;
    easyrsaAvailable: boolean;
    systemctlAvailable: boolean;
  }): void {
    this.openvpnAvailable = opts.openvpnAvailable;
    this.easyrsaAvailable = opts.easyrsaAvailable;
    this.systemctlAvailable = opts.systemctlAvailable;
  }

  private getProfilePath(username: string): string | null {
    if (!isValidVpnUsername(username)) return null;
    const dirs = [this.clientsDir, path.join(this.easyrsaDir, 'clients')];
    for (const dir of dirs) {
      const candidate = resolveConfinedPath(dir, `${username}.ovpn`);
      if (candidate && fs.existsSync(candidate)) {
        try {
          const realDir = fs.realpathSync(dir);
          const realTarget = fs.realpathSync(candidate);
          if (realTarget.startsWith(realDir + path.sep)) {
            return realTarget;
          }
        } catch {
          // ignore
        }
      }
    }
    return null;
  }

  getClientProfileDownload(username: string): { fullPath: string; filename: string } {
    if (!isValidVpnUsername(username)) {
      throw new Error('Nombre de usuario VPN inválido.');
    }
    const found = this.getProfilePath(username);
    if (!found) {
      throw new Error('No se encontró el archivo .ovpn para este usuario en el servidor.');
    }
    return { fullPath: found, filename: `${username}.ovpn` };
  }

  private parseStatusLog(): { readable: boolean; clients: OpenVpnActiveClient[] } {
    if (!this.statusLogPath || !fs.existsSync(this.statusLogPath)) {
      return { readable: false, clients: [] };
    }
    let raw = '';
    try {
      raw = fs.readFileSync(this.statusLogPath, 'utf8');
    } catch {
      return { readable: false, clients: [] };
    }

    const clients: OpenVpnActiveClient[] = [];
    const routingMap = new Map<string, string>();
    const lines = raw.split(/\r?\n/);

    // First pass: check STATUS 2 / STATUS 3 structured format
    const hasClientListHeader = lines.some((l) => l.startsWith('CLIENT_LIST'));
    if (hasClientListHeader) {
      for (const line of lines) {
        if (!line.startsWith('CLIENT_LIST')) continue;
        const sep = line.includes('\t') ? '\t' : ',';
        const parts = line.split(sep);
        // CLIENT_LIST,Common Name,Real Address,Virtual Address,Virtual IPv6,Bytes Received,Bytes Sent,Connected Since,...
        const commonName = (parts[1] || '').trim();
        if (!commonName || commonName === 'Common Name') continue;
        clients.push({
          commonName,
          realAddress: (parts[2] || '').trim(),
          virtualAddress: (parts[3] || '').trim(),
          bytesReceived: Number(parts[5]) || 0,
          bytesSent: Number(parts[6]) || 0,
          connectedSince: (parts[7] || '').trim(),
        });
      }
      return { readable: true, clients };
    }

    // Classic OpenVPN CLIENT LIST + ROUTING TABLE format
    let section: 'none' | 'clients' | 'routing' = 'none';
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('OpenVPN CLIENT LIST')) {
        section = 'clients';
        continue;
      }
      if (trimmed.startsWith('ROUTING TABLE')) {
        section = 'routing';
        continue;
      }
      if (trimmed.startsWith('GLOBAL STATS') || trimmed === 'END') {
        section = 'none';
        continue;
      }
      if (section === 'clients') {
        if (trimmed.startsWith('Common Name') || trimmed.startsWith('Updated,')) continue;
        const parts = trimmed.split(',');
        if (parts.length < 5) continue;
        clients.push({
          commonName: parts[0].trim(),
          realAddress: parts[1].trim(),
          virtualAddress: '',
          bytesReceived: Number(parts[2]) || 0,
          bytesSent: Number(parts[3]) || 0,
          connectedSince: parts[4].trim(),
        });
      } else if (section === 'routing') {
        if (trimmed.startsWith('Virtual Address')) continue;
        const parts = trimmed.split(',');
        if (parts.length >= 2) {
          routingMap.set(parts[1].trim(), parts[0].trim());
        }
      }
    }

    for (const c of clients) {
      if (!c.virtualAddress && routingMap.has(c.commonName)) {
        c.virtualAddress = routingMap.get(c.commonName) || '';
      }
    }

    return { readable: true, clients };
  }

  private readEasyRsaIndex(): Map<string, 'active' | 'revoked'> {
    const map = new Map<string, 'active' | 'revoked'>();
    const indexPath = path.join(this.easyrsaDir, 'pki', 'index.txt');
    if (!fs.existsSync(indexPath)) return map;
    try {
      const raw = fs.readFileSync(indexPath, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const status = line[0];
        const cnMatch = /\/CN=([^/\s]+)/.exec(line);
        const cn = cnMatch?.[1]?.trim();
        if (!cn || cn === 'server' || !isValidVpnUsername(cn)) continue;
        if (status === 'V') map.set(cn, 'active');
        else if (status === 'R') map.set(cn, 'revoked');
      }
    } catch {
      // ignore unreadable index.txt
    }
    return map;
  }

  private mergedUsers(): OpenVpnUser[] {
    const stored = this.store.getData().vpnUsers;
    const byName = new Map<string, OpenVpnUser>();

    for (const u of stored) {
      byName.set(u.username, {
        ...u,
        hasProfile: Boolean(this.getProfilePath(u.username)),
      });
    }

    const indexMap = this.readEasyRsaIndex();
    for (const [cn, status] of indexMap.entries()) {
      const existing = byName.get(cn);
      if (existing) {
        existing.status = status;
        existing.certSource = 'easyrsa';
        existing.hasProfile = Boolean(this.getProfilePath(cn));
      } else {
        byName.set(cn, {
          username: cn,
          email: '',
          notes: 'Certificado detectado en EasyRSA',
          status,
          createdAt: new Date().toISOString(),
          revokedAt: status === 'revoked' ? new Date().toISOString() : null,
          lastConnectedAt: null,
          hasProfile: Boolean(this.getProfilePath(cn)),
          certSource: 'easyrsa',
        });
      }
    }

    return Array.from(byName.values()).sort((a, b) => a.username.localeCompare(b.username, 'es'));
  }

  pollConnections(): OpenVpnActiveClient[] {
    const { readable, clients } = this.parseStatusLog();
    if (!readable) return [];

    const currentMap = new Map<string, OpenVpnActiveClient>();
    for (const c of clients) {
      currentMap.set(c.commonName, c);
    }

    const nowIso = new Date().toISOString();

    if (this.initialized) {
      // Newly connected clients
      for (const [cn, client] of currentMap.entries()) {
        if (!this.prevActive.has(cn)) {
          const user = this.store.getData().vpnUsers.find((u) => u.username === cn);
          if (user) {
            user.lastConnectedAt = nowIso;
          }
          this.store.addVpnAccessLog({
            username: cn,
            action: 'connected',
            realAddress: client.realAddress,
            virtualAddress: client.virtualAddress,
            bytesReceived: client.bytesReceived,
            bytesSent: client.bytesSent,
            timestamp: nowIso,
            detail: `Conectado desde ${client.realAddress || 'desconocida'}${
              client.virtualAddress ? ` · IP VPN ${client.virtualAddress}` : ''
            }`,
          });
          const evt = this.store.addEvent(
            'info',
            'openvpn',
            cn,
            'Cliente VPN',
            `Conexión OpenVPN: ${cn}`,
            `Origen: ${client.realAddress || '—'} · IP VPN: ${client.virtualAddress || '—'}`
          );
          this.onEvent(evt);
        }
      }

      // Disconnected clients
      for (const [cn, prev] of this.prevActive.entries()) {
        if (!currentMap.has(cn)) {
          this.store.addVpnAccessLog({
            username: cn,
            action: 'disconnected',
            realAddress: prev.realAddress,
            virtualAddress: prev.virtualAddress,
            bytesReceived: prev.bytesReceived,
            bytesSent: prev.bytesSent,
            timestamp: nowIso,
            detail: `Desconectado (${prev.realAddress || '—'})`,
          });
          const evt = this.store.addEvent(
            'info',
            'openvpn',
            cn,
            'Cliente VPN',
            `Desconexión OpenVPN: ${cn}`,
            `IP VPN: ${prev.virtualAddress || '—'}`
          );
          this.onEvent(evt);
        }
      }
    }

    this.prevActive = currentMap;
    this.initialized = true;
    return clients;
  }

  private async getServiceState(): Promise<ServiceState> {
    if (!this.systemctlAvailable) {
      return this.openvpnAvailable ? 'inactive' : 'unavailable';
    }
    try {
      const { stdout } = await execFileAsync('systemctl', ['is-active', this.serviceUnit], {
        timeout: 3000,
      });
      const s = stdout.trim().toLowerCase();
      if (s === 'active') return 'active';
      if (s === 'failed') return 'failed';
      return 'inactive';
    } catch {
      return 'inactive';
    }
  }

  async getStatus(): Promise<OpenVpnStatusResponse> {
    const { readable, clients } = this.parseStatusLog();
    const serviceState = await this.getServiceState();
    return {
      serviceState,
      serviceUnit: this.serviceUnit,
      openvpnAvailable: this.openvpnAvailable,
      easyrsaAvailable: this.easyrsaAvailable,
      systemctlAvailable: this.systemctlAvailable,
      statusLogPath: this.statusLogPath,
      statusLogReadable: readable,
      easyrsaDir: this.easyrsaDir,
      activeClients: clients,
      users: this.mergedUsers(),
      accessLog: this.store.getData().vpnAccessLog.slice(0, 120),
    };
  }

  async controlService(
    action: 'start' | 'stop' | 'restart',
    actor: string,
    actorRole: string
  ): Promise<{ ok: boolean; message: string; status: OpenVpnStatusResponse }> {
    if (!this.systemctlAvailable) {
      return {
        ok: false,
        message: 'systemctl no está disponible en este entorno para controlar OpenVPN.',
        status: await this.getStatus(),
      };
    }
    try {
      await execFileAsync('systemctl', [action, this.serviceUnit], { timeout: 10_000 });
      const labels = { start: 'iniciado', stop: 'detenido', restart: 'reiniciado' };
      const evt = this.store.addEvent(
        'info',
        'openvpn',
        actor,
        actorRole,
        `Servicio OpenVPN ${labels[action]}`,
        `Unidad: ${this.serviceUnit}`
      );
      this.onEvent(evt);
      return {
        ok: true,
        message: `OpenVPN (${this.serviceUnit}) ${labels[action]} correctamente.`,
        status: await this.getStatus(),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Error ejecutando systemctl.';
      return {
        ok: false,
        message: `No se pudo ejecutar "${action}" sobre ${this.serviceUnit}: ${msg.slice(0, 160)}`,
        status: await this.getStatus(),
      };
    }
  }

  async createUser(
    input: { username: string; email?: string; notes?: string },
    actor: string,
    actorRole: string
  ): Promise<{ ok: boolean; message: string; status: OpenVpnStatusResponse }> {
    const username = input.username.trim();
    const email = (input.email || '').trim().slice(0, 100);
    const notes = (input.notes || '').trim().slice(0, 180);

    if (!isValidVpnUsername(username)) {
      throw new Error(
        'Usuario VPN inválido: usa solo letras, números, puntos, guiones y guion bajo (2–41 caracteres).'
      );
    }

    const existing = this.store.getData().vpnUsers.find((u) => u.username === username);
    if (existing) {
      throw new Error(`El usuario VPN "${username}" ya está registrado.`);
    }

    let certSource: 'easyrsa' | 'registro' = 'registro';
    let noteSuffix = 'Registrado en Ánodo';

    if (this.easyrsaAvailable && fs.existsSync(path.join(this.easyrsaDir, 'pki'))) {
      try {
        await execFileAsync(
          'easyrsa',
          ['--batch', 'build-client-full', username, 'nopass'],
          { cwd: this.easyrsaDir, timeout: 25_000 }
        );
        certSource = 'easyrsa';
        noteSuffix = 'Certificado emitido con EasyRSA';
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Error en EasyRSA';
        return {
          ok: false,
          message: `No se pudo emitir el certificado con EasyRSA: ${msg.slice(0, 180)}`,
          status: await this.getStatus(),
        };
      }
    }

    const nowIso = new Date().toISOString();
    this.store.getData().vpnUsers.push({
      username,
      email,
      notes,
      status: 'active',
      createdAt: nowIso,
      revokedAt: null,
      lastConnectedAt: null,
      hasProfile: Boolean(this.getProfilePath(username)),
      certSource,
    });
    this.store.save();

    this.store.addVpnAccessLog({
      username,
      action: 'created',
      realAddress: '',
      virtualAddress: '',
      bytesReceived: 0,
      bytesSent: 0,
      timestamp: nowIso,
      detail: `${noteSuffix} por ${actor}`,
    });

    const evt = this.store.addEvent(
      'info',
      'openvpn',
      actor,
      actorRole,
      `Usuario OpenVPN creado: ${username}`,
      noteSuffix
    );
    this.onEvent(evt);

    return {
      ok: true,
      message:
        certSource === 'easyrsa'
          ? `Usuario "${username}" creado y certificado emitido con EasyRSA.`
          : `Usuario "${username}" registrado en Ánodo (EasyRSA no detectado en este entorno).`,
      status: await this.getStatus(),
    };
  }

  async revokeUser(
    username: string,
    actor: string,
    actorRole: string
  ): Promise<{ ok: boolean; message: string; status: OpenVpnStatusResponse }> {
    if (!isValidVpnUsername(username)) {
      throw new Error('Nombre de usuario VPN inválido.');
    }

    let revokedInPki = false;
    if (this.easyrsaAvailable && fs.existsSync(path.join(this.easyrsaDir, 'pki'))) {
      try {
        await execFileAsync('easyrsa', ['--batch', 'revoke', username], {
          cwd: this.easyrsaDir,
          timeout: 15_000,
        });
        await execFileAsync('easyrsa', ['--batch', 'gen-crl'], {
          cwd: this.easyrsaDir,
          timeout: 15_000,
        });
        revokedInPki = true;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Error revocando certificado';
        return {
          ok: false,
          message: `EasyRSA no pudo revocar "${username}": ${msg.slice(0, 180)}`,
          status: await this.getStatus(),
        };
      }
    }

    const nowIso = new Date().toISOString();
    const list = this.store.getData().vpnUsers;
    const found = list.find((u) => u.username === username);
    if (found) {
      found.status = 'revoked';
      found.revokedAt = nowIso;
    } else {
      list.push({
        username,
        email: '',
        notes: 'Revocado desde Ánodo',
        status: 'revoked',
        createdAt: nowIso,
        revokedAt: nowIso,
        lastConnectedAt: null,
        hasProfile: false,
        certSource: revokedInPki ? 'easyrsa' : 'registro',
      });
    }
    this.store.save();

    this.store.addVpnAccessLog({
      username,
      action: 'revoked',
      realAddress: '',
      virtualAddress: '',
      bytesReceived: 0,
      bytesSent: 0,
      timestamp: nowIso,
      detail: revokedInPki
        ? `Certificado revocado y CRL regenerada por ${actor}`
        : `Acceso marcado como revocado por ${actor}`,
    });

    const evt = this.store.addEvent(
      'warning',
      'openvpn',
      actor,
      actorRole,
      `Usuario OpenVPN revocado: ${username}`,
      revokedInPki ? 'Certificado revocado en EasyRSA y CRL actualizada.' : 'Marcado como revocado en Ánodo.'
    );
    this.onEvent(evt);

    return {
      ok: true,
      message: revokedInPki
        ? `Certificado de "${username}" revocado y lista CRL actualizada.`
        : `Usuario "${username}" marcado como revocado.`,
      status: await this.getStatus(),
    };
  }

  deleteUserRecord(
    username: string,
    actor: string,
    actorRole: string
  ): boolean {
    if (!isValidVpnUsername(username)) {
      throw new Error('Nombre de usuario VPN inválido.');
    }
    const list = this.store.getData().vpnUsers;
    const idx = list.findIndex((u) => u.username === username);
    if (idx === -1) return false;
    list.splice(idx, 1);
    this.store.save();
    const evt = this.store.addEvent(
      'info',
      'openvpn',
      actor,
      actorRole,
      `Registro OpenVPN eliminado: ${username}`,
      'Se eliminó únicamente del listado del panel.'
    );
    this.onEvent(evt);
    return true;
  }
}

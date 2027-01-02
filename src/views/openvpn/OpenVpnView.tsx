import React, { useCallback, useEffect, useState } from 'react';
import {
  Ban,
  Download,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Shield,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import type { OpenVpnStatusResponse } from '../../types/index.ts';
import { apiFetch } from '../../services/api.ts';
import { formatBytes, formatDateTime } from '../../utils/format.ts';
import { useI18n } from '../../i18n/I18nContext.tsx';
import type { TranslationDict } from '../../i18n/translations.ts';

interface OpenVpnViewProps {
  token: string;
  canManage: boolean;
  onNotify: (message: string, tone?: 'info' | 'error') => void;
}

function getActionMeta(action: string, dict: TranslationDict): { label: string; color: string } {
  switch (action) {
    case 'connected':
      return { label: dict.openvpn.actionConnected, color: 'text-[#5EEAD4]' };
    case 'disconnected':
      return { label: dict.openvpn.actionDisconnected, color: 'text-[#94A3B8]' };
    case 'created':
      return { label: dict.openvpn.actionCreated, color: 'text-[#60A5FA]' };
    case 'revoked':
      return { label: dict.openvpn.actionRevoked, color: 'text-[#F87171]' };
    case 'restored':
      return { label: dict.openvpn.actionRestored, color: 'text-[#FBBF24]' };
    default:
      return { label: action, color: 'text-[#CBD5E1]' };
  }
}

export function OpenVpnView({ token, canManage, onNotify }: OpenVpnViewProps) {
  const { dict, locale, fmt } = useI18n();
  const [status, setStatus] = useState<OpenVpnStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);

  const [showCreate, setShowCreate] = useState(false);
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [notes, setNotes] = useState('');

  const loadStatus = useCallback(async () => {
    try {
      const res = await apiFetch<OpenVpnStatusResponse>('/api/openvpn', { token });
      setStatus(res);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.openvpn.errLoad, 'error');
    } finally {
      setLoading(false);
    }
  }, [token, onNotify, dict.openvpn.errLoad]);

  useEffect(() => {
    void loadStatus();
    const timer = window.setInterval(() => void loadStatus(), 10_000);
    return () => window.clearInterval(timer);
  }, [loadStatus]);

  async function handleServiceAction(action: 'start' | 'stop' | 'restart') {
    setBusy(`svc:${action}`);
    try {
      const res = await apiFetch<{ message: string; status: OpenVpnStatusResponse }>(
        `/api/openvpn/service/${action}`,
        { method: 'POST', token }
      );
      setStatus(res.status);
      onNotify(res.message, 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.openvpn.errControl, 'error');
    } finally {
      setBusy(null);
    }
  }

  async function handleCreateUser(e: React.FormEvent) {
    e.preventDefault();
    setBusy('create-user');
    try {
      const res = await apiFetch<{ message: string; status: OpenVpnStatusResponse }>(
        '/api/openvpn/users',
        {
          method: 'POST',
          token,
          body: { username, email, notes },
        }
      );
      setStatus(res.status);
      setUsername('');
      setEmail('');
      setNotes('');
      setShowCreate(false);
      onNotify(res.message, 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.openvpn.errCreate, 'error');
    } finally {
      setBusy(null);
    }
  }

  async function handleRevoke(user: string) {
    setBusy(`revoke:${user}`);
    try {
      const res = await apiFetch<{ message: string; status: OpenVpnStatusResponse }>(
        `/api/openvpn/users/${encodeURIComponent(user)}/revoke`,
        { method: 'POST', token }
      );
      setStatus(res.status);
      onNotify(res.message, 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.openvpn.errRevoke, 'error');
    } finally {
      setBusy(null);
    }
  }

  async function handleDelete(user: string) {
    setBusy(`del:${user}`);
    try {
      const res = await apiFetch<{ status: OpenVpnStatusResponse }>(
        `/api/openvpn/users/${encodeURIComponent(user)}`,
        { method: 'DELETE', token }
      );
      setStatus(res.status);
      onNotify(fmt(dict.openvpn.deletedToast, { user }), 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.openvpn.errDelete, 'error');
    } finally {
      setBusy(null);
    }
  }

  async function handleDownloadProfile(user: string) {
    try {
      const response = await fetch(
        `/api/openvpn/users/${encodeURIComponent(user)}/profile`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || dict.openvpn.errProfileNotFound);
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${user}.ovpn`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.openvpn.errProfileDownload, 'error');
    }
  }

  if (loading || !status) {
    return <div className="surface-card rounded-2xl h-80 animate-pulse" />;
  }

  const stateColor =
    status.serviceState === 'active'
      ? 'text-[#5EEAD4]'
      : status.serviceState === 'failed'
        ? 'text-[#F87171]'
        : 'text-[#FBBF24]';

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-white">{dict.openvpn.title}</h2>
          <p className="text-sm text-[#8A96A8] mt-0.5">{dict.openvpn.subtitle}</p>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() => void loadStatus()}
            className="flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-700/70 text-[#CBD5E1] hover:text-white transition-colors whitespace-nowrap"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            {dict.common.refresh}
          </button>
          {canManage && (
            <button
              onClick={() => setShowCreate((v) => !v)}
              className="flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] transition-colors whitespace-nowrap"
            >
              {showCreate ? <X className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
              {showCreate ? dict.common.cancel : dict.openvpn.newUser}
            </button>
          )}
        </div>
      </div>

      {/* Service Control Strip */}
      <div className="surface-card rounded-2xl p-5 flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-sm">
            <Shield className="w-4 h-4 text-[#14B8A6]" />
            <span className="font-mono text-white font-medium">{status.serviceUnit}</span>
            <span className="text-slate-600">·</span>
            <span className={`font-medium capitalize ${stateColor}`}>{status.serviceState}</span>
          </div>
          <div className="text-xs text-[#8A96A8] flex flex-wrap gap-x-3 gap-y-1">
            <span>
              openvpn:{' '}
              {status.openvpnAvailable ? dict.common.available : dict.common.notInstalled}
            </span>
            <span>·</span>
            <span>
              easyrsa:{' '}
              {status.easyrsaAvailable ? dict.common.available : dict.common.notInstalled}
            </span>
            <span>·</span>
            <span className="font-mono truncate max-w-xs" title={status.statusLogPath}>
              log:{' '}
              {status.statusLogReadable ? status.statusLogPath : dict.openvpn.unreadableLog}
            </span>
          </div>
        </div>

        {canManage && (
          <div className="flex items-center gap-2">
            <button
              disabled={busy !== null}
              onClick={() => void handleServiceAction('start')}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-700/70 text-[#CBD5E1] hover:text-white disabled:opacity-50"
            >
              <Play className="w-3.5 h-3.5 text-[#14B8A6]" />
              {dict.openvpn.start}
            </button>
            <button
              disabled={busy !== null}
              onClick={() => void handleServiceAction('restart')}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-700/70 text-[#CBD5E1] hover:text-white disabled:opacity-50"
            >
              <RotateCw className="w-3.5 h-3.5 text-[#FBBF24]" />
              {dict.openvpn.restart}
            </button>
            <button
              disabled={busy !== null}
              onClick={() => void handleServiceAction('stop')}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-[#EF4444]/35 text-[#FCA5A5] hover:bg-[#EF4444]/10 disabled:opacity-50"
            >
              <Square className="w-3.5 h-3.5" />
              {dict.openvpn.stop}
            </button>
          </div>
        )}
      </div>

      {!status.openvpnAvailable && (
        <div className="surface-card rounded-2xl px-5 py-3.5 text-xs text-[#94A3B8] leading-relaxed">
          <span className="text-[#FBBF24] font-medium">{dict.openvpn.missingTitle}</span>{' '}
          {dict.openvpn.missingBody1} <span className="font-mono text-white">openvpn</span>{' '}
          {dict.openvpn.missingBody2} <span className="font-mono text-white">easy-rsa</span>{' '}
          {dict.openvpn.missingBody3}{' '}
          <span className="font-mono text-white">openvpn-status.log</span>{' '}
          {dict.openvpn.missingBody4}
        </div>
      )}

      {showCreate && canManage && (
        <form onSubmit={handleCreateUser} className="surface-card rounded-2xl p-6 space-y-4">
          <h3 className="text-sm font-semibold text-white">{dict.openvpn.createTitle}</h3>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label className="block text-xs text-[#8A96A8] mb-1.5">{dict.openvpn.cnLabel}</label>
              <input
                required
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder={dict.openvpn.cnPlaceholder}
                className="w-full px-3 py-2 text-sm font-mono rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
              />
            </div>
            <div>
              <label className="block text-xs text-[#8A96A8] mb-1.5">
                {dict.openvpn.emailLabel}
              </label>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="ana@dominio.com"
                className="w-full px-3 py-2 text-sm rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
              />
            </div>
            <div>
              <label className="block text-xs text-[#8A96A8] mb-1.5">
                {dict.openvpn.notesLabel}
              </label>
              <input
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder={dict.openvpn.notesPlaceholder}
                className="w-full px-3 py-2 text-sm rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
              />
            </div>
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowCreate(false)}
              className="px-4 py-2 text-xs font-medium rounded-lg border border-slate-700/70 text-[#CBD5E1] hover:text-white"
            >
              {dict.common.cancel}
            </button>
            <button
              type="submit"
              disabled={busy === 'create-user'}
              className="px-4 py-2 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] disabled:opacity-60"
            >
              {busy === 'create-user' ? dict.common.creating : dict.openvpn.saveUser}
            </button>
          </div>
        </form>
      )}

      {/* Active Connected Clients */}
      <section className="surface-card rounded-2xl overflow-hidden">
        <div className="px-5 py-3.5 border-b border-white/[0.08] flex items-center justify-between">
          <h3 className="text-sm font-semibold text-white">{dict.openvpn.activeClientsTitle}</h3>
          <span className="font-mono text-xs tabular-nums text-[#5EEAD4]">
            {fmt(dict.openvpn.onlineCount, { count: status.activeClients.length })}
          </span>
        </div>
        {status.activeClients.length === 0 ? (
          <div className="px-5 py-8 text-center text-xs text-[#8A96A8]">
            {status.statusLogReadable
              ? dict.openvpn.noClientsReadable
              : dict.openvpn.noClientsUnreadable}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-white/[0.08] text-[#8A96A8] bg-[#0D1117]/60">
                  <th className="text-left font-medium px-5 py-2.5">{dict.openvpn.colUser}</th>
                  <th className="text-left font-medium px-4 py-2.5">{dict.openvpn.colRealIp}</th>
                  <th className="text-left font-medium px-4 py-2.5">{dict.openvpn.colVpnIp}</th>
                  <th className="text-right font-medium px-4 py-2.5">{dict.openvpn.colTraffic}</th>
                  <th className="text-left font-medium px-5 py-2.5">{dict.openvpn.colSince}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.06] font-mono tabular-nums">
                {status.activeClients.map((client) => (
                  <tr key={`${client.commonName}-${client.realAddress}`} className="hover:bg-[#141A23]/80">
                    <td className="px-5 py-2.5 text-[#5EEAD4] font-medium">{client.commonName}</td>
                    <td className="px-4 py-2.5 text-[#CBD5E1]">{client.realAddress || '—'}</td>
                    <td className="px-4 py-2.5 text-white">{client.virtualAddress || '—'}</td>
                    <td className="px-4 py-2.5 text-right text-[#A5B4C7]">
                      {formatBytes(client.bytesReceived)} / {formatBytes(client.bytesSent)}
                    </td>
                    <td className="px-5 py-2.5 text-[#8A96A8]">{client.connectedSince || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Users Management & Access Log */}
      <section className="grid grid-cols-1 xl:grid-cols-12 gap-6">
        <div className="surface-card rounded-2xl overflow-hidden xl:col-span-7">
          <div className="px-5 py-3.5 border-b border-white/[0.08] flex items-center justify-between">
            <h3 className="text-sm font-semibold text-white">
              {dict.openvpn.registeredUsersTitle}
            </h3>
            <span className="font-mono text-xs tabular-nums text-[#8A96A8]">
              {fmt(dict.openvpn.totalCount, { count: status.users.length })}
            </span>
          </div>
          {status.users.length === 0 ? (
            <div className="px-5 py-10 text-center text-xs text-[#8A96A8]">
              {dict.openvpn.noUsers}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-white/[0.08] text-[#8A96A8] bg-[#0D1117]/60">
                    <th className="text-left font-medium px-5 py-2.5">{dict.openvpn.colUser}</th>
                    <th className="text-left font-medium px-3 py-2.5">{dict.openvpn.colStatus}</th>
                    <th className="text-left font-medium px-3 py-2.5 hidden sm:table-cell">
                      {dict.openvpn.colLastAccess}
                    </th>
                    <th className="text-right font-medium px-5 py-2.5">
                      {dict.openvpn.colActions}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/[0.06]">
                  {status.users.map((u) => (
                    <tr key={u.username} className="hover:bg-[#141A23]/80">
                      <td className="px-5 py-3">
                        <div className="font-mono font-medium text-white">{u.username}</div>
                        <div className="text-[11px] text-[#7C8BA1]">
                          {u.email || u.notes || u.certSource}
                        </div>
                      </td>
                      <td className="px-3 py-3">
                        <span
                          className={`font-medium ${
                            u.status === 'active' ? 'text-[#5EEAD4]' : 'text-[#F87171]'
                          }`}
                        >
                          {u.status === 'active'
                            ? dict.openvpn.statusActive
                            : dict.openvpn.statusRevoked}
                        </span>
                      </td>
                      <td className="px-3 py-3 font-mono text-[11px] tabular-nums text-[#8A96A8] hidden sm:table-cell">
                        {formatDateTime(u.lastConnectedAt, locale)}
                      </td>
                      <td className="px-5 py-3">
                        <div className="flex items-center justify-end gap-1">
                          {canManage && u.hasProfile && (
                            <button
                              onClick={() => void handleDownloadProfile(u.username)}
                              title={dict.openvpn.downloadProfile}
                              className="p-1.5 rounded-md text-[#94A3B8] hover:text-white hover:bg-slate-800/70"
                            >
                              <Download className="w-3.5 h-3.5" />
                            </button>
                          )}
                          {canManage && u.status === 'active' && (
                            <button
                              disabled={busy !== null}
                              onClick={() => void handleRevoke(u.username)}
                              title={dict.openvpn.revokeAccess}
                              className="p-1.5 rounded-md text-[#FBBF24] hover:bg-[#F59E0B]/10 disabled:opacity-40"
                            >
                              <Ban className="w-3.5 h-3.5" />
                            </button>
                          )}
                          {canManage && (
                            <button
                              disabled={busy !== null}
                              onClick={() => void handleDelete(u.username)}
                              title={dict.openvpn.removeRecord}
                              className="p-1.5 rounded-md text-[#64748B] hover:text-[#F87171] hover:bg-[#EF4444]/10 disabled:opacity-40"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="surface-card rounded-2xl overflow-hidden xl:col-span-5">
          <div className="px-5 py-3.5 border-b border-white/[0.08]">
            <h3 className="text-sm font-semibold text-white">{dict.openvpn.accessLogTitle}</h3>
          </div>
          {status.accessLog.length === 0 ? (
            <div className="px-5 py-10 text-center text-xs text-[#8A96A8]">
              {dict.openvpn.noLogs}
            </div>
          ) : (
            <div className="divide-y divide-white/[0.06] max-h-[420px] overflow-y-auto">
              {status.accessLog.slice(0, 40).map((log) => {
                const meta = getActionMeta(log.action, dict);
                return (
                  <div key={log.id} className="px-5 py-3 flex items-start justify-between gap-3 text-xs">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className={`font-medium ${meta.color}`}>{meta.label}</span>
                        <span className="text-slate-600">·</span>
                        <span className="font-mono text-white truncate">{log.username}</span>
                      </div>
                      <p className="text-[#8A96A8] mt-0.5 truncate">{log.detail}</p>
                    </div>
                    <span className="font-mono text-[11px] tabular-nums text-[#7C8BA1] shrink-0">
                      {formatDateTime(log.timestamp, locale)}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

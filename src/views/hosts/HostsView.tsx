import React, { useEffect, useState } from 'react';
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { GLASS_TOOLTIP_STYLE, GrowingChartFrame } from '../../components/charts/GrowingChartFrame.tsx';
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Bell,
  BellOff,
  ChevronDown,
  ChevronUp,
  Copy,
  Cpu,
  HardDrive,
  KeyRound,
  MemoryStick,
  Monitor,
  Network,
  Plus,
  RefreshCw,
  Thermometer,
  Trash2,
  X,
} from 'lucide-react';
import type {
  RemoteHost,
  RemoteHostNotifications,
  RemoteHostsPayload,
  TelemetrySnapshot,
} from '../../types/index.ts';
import { ApiError, apiFetch } from '../../services/api.ts';
import {
  computeMemoryBreakdown,
  formatBytes,
  formatCpuFreq,
  formatDateTime,
  formatUptime,
} from '../../utils/format.ts';
import { useI18n } from '../../i18n/I18nContext.tsx';

interface HostsViewProps {
  token: string;
  canManage: boolean;
  serverTelemetry: TelemetrySnapshot | null;
  liveHosts: RemoteHost[] | null;
  onHostsChanged: (hosts: RemoteHost[]) => void;
  onNotify: (message: string, tone?: 'info' | 'error') => void;
}

function formatRate(bytesPerSec: number): string {
  const safe = Number.isFinite(bytesPerSec) && bytesPerSec > 0 ? bytesPerSec : 0;
  return `${formatBytes(safe)}/s`;
}

function defaultNotifState(): RemoteHostNotifications {
  return {
    enabled: false,
    notifyOffline: true,
    notifyRecovery: true,
    notifyHighCpu: false,
    cpuThresholdPercent: 85,
    notifyHighMemory: false,
    memoryThresholdPercent: 85,
    notifyHighDisk: false,
    diskThresholdPercent: 90,
    notifyHighTemperature: true,
    temperatureThresholdCelsius: 80,
  };
}

export function HostsView({
  token,
  canManage,
  serverTelemetry,
  liveHosts,
  onHostsChanged,
  onNotify,
}: HostsViewProps) {
  const { dict, locale, fmt } = useI18n();
  const [hosts, setHosts] = useState<RemoteHost[]>(liveHosts || []);
  const [publicKey, setPublicKey] = useState<string | null>(null);
  const [publicKeyFp, setPublicKeyFp] = useState<string | null>(null);
  const [paramikoAvailable, setParamikoAvailable] = useState(true);
  const [sshCliAvailable, setSshCliAvailable] = useState(true);
  const [pollInterval, setPollInterval] = useState<number>(10);
  const [loading, setLoading] = useState(true);

  const [showAdd, setShowAdd] = useState(false);
  const [name, setName] = useState('');
  const [hostAddr, setHostAddr] = useState('');
  const [port, setPort] = useState('22');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [installSensors, setInstallSensors] = useState(false);
  const [enableNotifOnAdd, setEnableNotifOnAdd] = useState(false);

  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [notifTarget, setNotifTarget] = useState<RemoteHost | null>(null);
  const [notifDraft, setNotifDraft] = useState<RemoteHostNotifications>(defaultNotifState());

  const [reprovTarget, setReprovTarget] = useState<RemoteHost | null>(null);
  const [reprovPassword, setReprovPassword] = useState('');
  const [reprovInstallSensors, setReprovInstallSensors] = useState(false);
  const [reprovTrustNewKey, setReprovTrustNewKey] = useState(false);

  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [animateCharts, setAnimateCharts] = useState(true);

  useEffect(() => {
    const timer = window.setTimeout(() => setAnimateCharts(false), 900);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const res = await apiFetch<RemoteHostsPayload>('/api/hosts', { token });
        if (!active) return;
        setHosts(res.hosts);
        onHostsChanged(res.hosts);
        setPublicKey(res.publicKey);
        setPublicKeyFp(res.publicKeyFingerprint);
        setParamikoAvailable(res.paramikoAvailable);
        setSshCliAvailable(res.sshCliAvailable);
        if (typeof res.pollIntervalSeconds === 'number') {
          setPollInterval(res.pollIntervalSeconds);
        }
      } catch (err) {
        if (active) {
          onNotify(err instanceof Error ? err.message : dict.hosts.errLoad, 'error');
        }
      } finally {
        if (active) setLoading(false);
      }
    }
    void load();
    return () => {
      active = false;
    };
  }, [token, onHostsChanged, onNotify, dict.hosts.errLoad]);

  useEffect(() => {
    if (liveHosts) {
      setHosts(liveHosts);
    }
  }, [liveHosts]);

  function applyPayload(res: RemoteHostsPayload) {
    setHosts(res.hosts);
    onHostsChanged(res.hosts);
    setPublicKey(res.publicKey);
    setPublicKeyFp(res.publicKeyFingerprint);
    setParamikoAvailable(res.paramikoAvailable);
    setSshCliAvailable(res.sshCliAvailable);
    if (typeof res.pollIntervalSeconds === 'number') {
      setPollInterval(res.pollIntervalSeconds);
    }
  }

  async function handlePollIntervalChange(nextSeconds: number) {
    setBusyKey('poll-interval');
    try {
      const res = await apiFetch<RemoteHostsPayload>('/api/hosts/settings', {
        method: 'PUT',
        token,
        body: { pollIntervalSeconds: nextSeconds },
      });
      applyPayload(res);
      onNotify(fmt(dict.hosts.pollSaved, { seconds: res.pollIntervalSeconds ?? nextSeconds }), 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.hosts.errUpdate, 'error');
    } finally {
      setBusyKey(null);
    }
  }

  async function handleCopyKey() {
    if (!publicKey) return;
    try {
      await navigator.clipboard.writeText(publicKey);
      onNotify(dict.hosts.copiedKey, 'info');
    } catch {
      onNotify(dict.hosts.copiedKey, 'error');
    }
  }

  async function handleAddHost(e: React.FormEvent) {
    e.preventDefault();
    setBusyKey('add');
    try {
      const res = await apiFetch<RemoteHostsPayload & { message: string }>('/api/hosts', {
        method: 'POST',
        token,
        body: {
          name: name.trim(),
          host: hostAddr.trim(),
          port: Number(port) || 22,
          username: username.trim(),
          password,
          installSensors,
          notifications: {
            ...defaultNotifState(),
            enabled: enableNotifOnAdd,
          },
        },
      });
      applyPayload(res);
      setName('');
      setHostAddr('');
      setPort('22');
      setUsername('');
      setPassword('');
      setInstallSensors(false);
      setEnableNotifOnAdd(false);
      setShowAdd(false);
      onNotify(res.message, 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.hosts.errCreate, 'error');
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRefreshAll() {
    setBusyKey('refresh-all');
    try {
      const res = await apiFetch<RemoteHostsPayload>('/api/hosts/refresh-all', {
        method: 'POST',
        token,
      });
      applyPayload(res);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.hosts.errRefresh, 'error');
    } finally {
      setBusyKey(null);
    }
  }

  async function handleRefreshOne(host: RemoteHost) {
    setBusyKey(`refresh:${host.id}`);
    try {
      const res = await apiFetch<RemoteHostsPayload>(`/api/hosts/${host.id}/refresh`, {
        method: 'POST',
        token,
      });
      applyPayload(res);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.hosts.errRefresh, 'error');
    } finally {
      setBusyKey(null);
    }
  }

  async function handleSaveNotifications(e: React.FormEvent) {
    e.preventDefault();
    if (!notifTarget) return;
    setBusyKey(`notif:${notifTarget.id}`);
    try {
      const res = await apiFetch<RemoteHostsPayload & { message: string }>(
        `/api/hosts/${notifTarget.id}`,
        {
          method: 'PATCH',
          token,
          body: { notifications: notifDraft },
        }
      );
      applyPayload(res);
      setNotifTarget(null);
      onNotify(res.message, 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.hosts.errUpdate, 'error');
    } finally {
      setBusyKey(null);
    }
  }

  async function handleQuickToggleNotif(host: RemoteHost) {
    if (!canManage) return;
    setBusyKey(`notif-toggle:${host.id}`);
    try {
      const res = await apiFetch<RemoteHostsPayload & { message: string }>(
        `/api/hosts/${host.id}`,
        {
          method: 'PATCH',
          token,
          body: {
            notifications: {
              ...host.notifications,
              enabled: !host.notifications.enabled,
            },
          },
        }
      );
      applyPayload(res);
      onNotify(res.message, 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.hosts.errUpdate, 'error');
    } finally {
      setBusyKey(null);
    }
  }

  async function handleReprovision(e: React.FormEvent) {
    e.preventDefault();
    if (!reprovTarget) return;
    setBusyKey(`reprov:${reprovTarget.id}`);
    try {
      const res = await apiFetch<RemoteHostsPayload & { message: string }>(
        `/api/hosts/${reprovTarget.id}/provision`,
        {
          method: 'POST',
          token,
          body: {
            password: reprovPassword,
            installSensors: reprovInstallSensors,
            trustNewHostKey: reprovTrustNewKey,
          },
        }
      );
      applyPayload(res);
      setReprovTarget(null);
      setReprovPassword('');
      setReprovInstallSensors(false);
      setReprovTrustNewKey(false);
      onNotify(res.message, 'info');
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        onNotify(err.message, 'error');
      } else {
        onNotify(err instanceof Error ? err.message : dict.hosts.errCreate, 'error');
      }
    } finally {
      setBusyKey(null);
    }
  }

  async function handleDelete(host: RemoteHost) {
    setBusyKey(`del:${host.id}`);
    try {
      const res = await apiFetch<RemoteHostsPayload>(`/api/hosts/${host.id}`, {
        method: 'DELETE',
        token,
      });
      applyPayload(res);
      setConfirmDeleteId(null);
      if (expandedId === host.id) setExpandedId(null);
      onNotify(fmt(dict.hosts.deletedToast, { name: host.name }), 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.hosts.errDelete, 'error');
    } finally {
      setBusyKey(null);
    }
  }

  const onlineCount = hosts.filter((h) => h.online).length;
  const serverNet = serverTelemetry?.network;
  const serverNetHistory = (serverTelemetry?.history || []).map((p) => ({
    label: p.label,
    rx: Number(p.netRxBytesPerSec || 0),
    tx: Number(p.netTxBytesPerSec || 0),
  }));
  const sshAvailable = paramikoAvailable || sshCliAvailable;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-white">{dict.hosts.title}</h2>
          <p className="text-sm text-[#8A96A8] mt-0.5 max-w-3xl">{dict.hosts.subtitle}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          <span className="text-xs font-mono tabular-nums text-[#94A3B8] mr-1">
            {fmt(dict.hosts.onlineSummary, { online: onlineCount, total: hosts.length })}
          </span>
          {canManage && (
            <select
              aria-label={dict.hosts.pollIntervalLabel}
              title={dict.hosts.pollIntervalLabel}
              value={pollInterval}
              disabled={busyKey === 'poll-interval'}
              onChange={(e) => void handlePollIntervalChange(Number(e.target.value))}
              className="px-2.5 py-2 text-xs font-mono rounded-lg bg-[#0D1117] border border-slate-700/80 text-[#CBD5E1] focus:outline-none focus:border-[#14B8A6] disabled:opacity-50"
            >
              <option value={10}>10 s</option>
              <option value={15}>15 s</option>
              <option value={30}>30 s</option>
              <option value={60}>60 s</option>
              <option value={120}>2 min</option>
              <option value={300}>5 min</option>
            </select>
          )}
          <button
            type="button"
            disabled={busyKey === 'refresh-all' || hosts.length === 0}
            onClick={() => void handleRefreshAll()}
            className="flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-700/80 text-[#CBD5E1] hover:text-white hover:border-slate-500 disabled:opacity-50 transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${busyKey === 'refresh-all' ? 'animate-spin' : ''}`} />
            {busyKey === 'refresh-all' ? dict.hosts.refreshing : dict.hosts.refreshAll}
          </button>
          {canManage && (
            <button
              type="button"
              onClick={() => setShowAdd((prev) => !prev)}
              className="flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] transition-colors"
            >
              {showAdd ? <X className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
              {dict.hosts.addHost}
            </button>
          )}
        </div>
      </div>

      {!sshAvailable && (
        <div className="surface-card rounded-2xl px-5 py-4 border border-[#F59E0B]/40 flex items-start gap-3 text-xs text-[#FCD34D]">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <p className="leading-relaxed">
            <strong className="text-white">{dict.hosts.missingBackendTitle}</strong>{' '}
            {dict.hosts.missingBackendBody}
          </p>
        </div>
      )}

      {/* Server Network Traffic Card */}
      <section className="surface-card rounded-2xl p-6 space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-start gap-3">
            <div className="h-9 w-9 rounded-lg bg-[#14B8A6]/12 border border-[#14B8A6]/25 flex items-center justify-center text-[#5EEAD4] shrink-0">
              <Network className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-semibold text-white">{dict.hosts.serverNetTitle}</h3>
              <p className="text-xs text-[#8A96A8] mt-0.5">{dict.hosts.serverNetSubtitle}</p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-5 text-xs font-mono tabular-nums">
            <div>
              <div className="flex items-center gap-1 text-[#8A96A8] font-sans">
                <ArrowDown className="w-3.5 h-3.5 text-[#14B8A6]" />
                {dict.hosts.rxRate}
              </div>
              <div className="text-sm font-semibold text-white mt-0.5">
                {formatRate(serverNet?.rxBytesPerSec || 0)}
              </div>
            </div>
            <div>
              <div className="flex items-center gap-1 text-[#8A96A8] font-sans">
                <ArrowUp className="w-3.5 h-3.5 text-[#38BDF8]" />
                {dict.hosts.txRate}
              </div>
              <div className="text-sm font-semibold text-white mt-0.5">
                {formatRate(serverNet?.txBytesPerSec || 0)}
              </div>
            </div>
            <div className="hidden sm:block">
              <div className="text-[#8A96A8] font-sans">{dict.hosts.totalRx}</div>
              <div className="text-xs text-[#CBD5E1] mt-1">
                {formatBytes(serverNet?.totalRxBytes || 0)}
              </div>
            </div>
            <div className="hidden sm:block">
              <div className="text-[#8A96A8] font-sans">{dict.hosts.totalTx}</div>
              <div className="text-xs text-[#CBD5E1] mt-1">
                {formatBytes(serverNet?.totalTxBytes || 0)}
              </div>
            </div>
          </div>
        </div>

        <GrowingChartFrame
          compact
          title={dict.hosts.serverNetTitle}
          defaultHeight={195}
          minHeight={140}
          maxHeight={560}
          legend={
            <div className="flex items-center gap-3 text-[11px] text-[#94A3B8]">
              <span className="inline-flex items-center gap-1.5">
                <span className="inline-block w-2 h-0.5 bg-[#14B8A6]" />
                {dict.hosts.rxLegend}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="inline-block w-2 h-0.5 bg-[#38BDF8]" />
                {dict.hosts.txLegend}
              </span>
            </div>
          }
        >
          {() => (
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={serverNetHistory} margin={{ top: 6, right: 12, left: -12, bottom: 0 }}>
                <defs>
                  <linearGradient id="hostsServerRx" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#14B8A6" stopOpacity={0.32} />
                    <stop offset="95%" stopColor="#14B8A6" stopOpacity={0.01} />
                  </linearGradient>
                  <linearGradient id="hostsServerTx" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="5%" stopColor="#38BDF8" stopOpacity={0.26} />
                    <stop offset="95%" stopColor="#38BDF8" stopOpacity={0.01} />
                  </linearGradient>
                </defs>
                <CartesianGrid stroke="rgba(255,255,255,0.06)" vertical={false} />
                <XAxis
                  dataKey="label"
                  stroke="#64748B"
                  tick={{ fill: '#8A96A8', fontSize: 11, fontFamily: 'JetBrains Mono' }}
                  tickLine={false}
                  axisLine={false}
                  minTickGap={28}
                />
                <YAxis
                  stroke="#64748B"
                  width={68}
                  tick={{ fill: '#8A96A8', fontSize: 11, fontFamily: 'JetBrains Mono' }}
                  tickLine={false}
                  axisLine={false}
                  tickFormatter={(v) => formatBytes(Number(v))}
                />
                <Tooltip
                  contentStyle={GLASS_TOOLTIP_STYLE}
                  formatter={(value: unknown, key: unknown) => [
                    formatRate(Number(value)),
                    key === 'rx' ? dict.hosts.rxLegend : dict.hosts.txLegend,
                  ]}
                />
                <Area
                  type="monotone"
                  dataKey="rx"
                  stroke="#14B8A6"
                  strokeWidth={2}
                  fill="url(#hostsServerRx)"
                  isAnimationActive={animateCharts}
                  animationDuration={650}
                  animationEasing="ease-out"
                />
                <Area
                  type="monotone"
                  dataKey="tx"
                  stroke="#38BDF8"
                  strokeWidth={1.75}
                  fill="url(#hostsServerTx)"
                  isAnimationActive={animateCharts}
                  animationDuration={720}
                  animationEasing="ease-out"
                />
              </AreaChart>
            </ResponsiveContainer>
          )}
        </GrowingChartFrame>

        {serverNet && serverNet.interfaces.length > 0 && (
          <div className="overflow-x-auto border-t border-white/[0.08] pt-3">
            <table className="w-full text-xs">
              <thead>
                <tr className="text-left text-[#7C8BA1]">
                  <th className="py-1.5 pr-4 font-medium">{dict.hosts.interfacesTitle}</th>
                  <th className="py-1.5 px-3 font-medium">{dict.hosts.rxRate}</th>
                  <th className="py-1.5 px-3 font-medium">{dict.hosts.txRate}</th>
                  <th className="py-1.5 px-3 font-medium">{dict.hosts.totalRx}</th>
                  <th className="py-1.5 pl-3 font-medium">{dict.hosts.totalTx}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.06] font-mono tabular-nums">
                {serverNet.interfaces.map((iface) => (
                  <tr key={iface.name} className="text-[#CBD5E1]">
                    <td className="py-1.5 pr-4 text-white">{iface.name}</td>
                    <td className="py-1.5 px-3 text-[#5EEAD4]">{formatRate(iface.rxBytesPerSec)}</td>
                    <td className="py-1.5 px-3 text-[#7DD3FC]">{formatRate(iface.txBytesPerSec)}</td>
                    <td className="py-1.5 px-3 text-[#94A3B8]">{formatBytes(iface.rxBytes)}</td>
                    <td className="py-1.5 pl-3 text-[#94A3B8]">{formatBytes(iface.txBytes)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Add host form */}
      {showAdd && canManage && (
        <form onSubmit={handleAddHost} className="surface-card rounded-2xl p-6 space-y-4">
          <div>
            <h3 className="text-sm font-semibold text-white">{dict.hosts.addTitle}</h3>
            <p className="text-xs text-[#8A96A8] mt-1 leading-relaxed">{dict.hosts.addHint}</p>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3.5">
            <div className="space-y-1">
              <label className="text-xs text-[#94A3B8]">{dict.hosts.nameLabel}</label>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={dict.hosts.namePlaceholder}
                className="w-full px-3 py-2 text-xs rounded-lg bg-[#0D1117] border border-slate-700/80 text-white focus:outline-none focus:border-[#14B8A6]"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs text-[#94A3B8]">{dict.hosts.hostLabel}</label>
              <input
                type="text"
                required
                value={hostAddr}
                onChange={(e) => setHostAddr(e.target.value)}
                placeholder={dict.hosts.hostPlaceholder}
                className="w-full px-3 py-2 text-xs font-mono rounded-lg bg-[#0D1117] border border-slate-700/80 text-white focus:outline-none focus:border-[#14B8A6]"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs text-[#94A3B8]">{dict.hosts.portLabel}</label>
              <input
                type="number"
                min={1}
                max={65535}
                value={port}
                onChange={(e) => setPort(e.target.value)}
                className="w-full px-3 py-2 text-xs font-mono tabular-nums rounded-lg bg-[#0D1117] border border-slate-700/80 text-white focus:outline-none focus:border-[#14B8A6]"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs text-[#94A3B8]">{dict.hosts.userLabel}</label>
              <input
                type="text"
                required
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                placeholder={dict.hosts.userPlaceholder}
                className="w-full px-3 py-2 text-xs font-mono rounded-lg bg-[#0D1117] border border-slate-700/80 text-white focus:outline-none focus:border-[#14B8A6]"
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs text-[#94A3B8]">{dict.hosts.passLabel}</label>
              <input
                type="password"
                required
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={dict.hosts.passPlaceholder}
                className="w-full px-3 py-2 text-xs rounded-lg bg-[#0D1117] border border-slate-700/80 text-white focus:outline-none focus:border-[#14B8A6]"
              />
            </div>
          </div>

          <div className="flex flex-col gap-2 text-xs text-[#CBD5E1]">
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={installSensors}
                onChange={(e) => setInstallSensors(e.target.checked)}
                className="rounded border-slate-600 bg-[#0D1117] accent-[#14B8A6]"
              />
              <span>{dict.hosts.installSensorsLabel}</span>
            </label>
            <label className="inline-flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={enableNotifOnAdd}
                onChange={(e) => setEnableNotifOnAdd(e.target.checked)}
                className="rounded border-slate-600 bg-[#0D1117] accent-[#14B8A6]"
              />
              <span>{dict.hosts.enableNotifNowLabel}</span>
            </label>
          </div>

          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => setShowAdd(false)}
              className="px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-700 text-[#94A3B8] hover:text-white"
            >
              {dict.common.cancel}
            </button>
            <button
              type="submit"
              disabled={busyKey === 'add'}
              className="px-4 py-2 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] disabled:opacity-60"
            >
              {busyKey === 'add' ? dict.hosts.configuring : dict.hosts.configureBtn}
            </button>
          </div>
        </form>
      )}

      {/* Remote Hosts List */}
      {loading ? (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 animate-pulse">
          <div className="surface-card rounded-2xl h-56" />
          <div className="surface-card rounded-2xl h-56" />
        </div>
      ) : hosts.length === 0 ? (
        <div className="surface-card rounded-2xl p-10 text-center space-y-2.5">
          <Monitor className="w-7 h-7 text-[#64748B] mx-auto" />
          <h3 className="text-base font-medium text-white">{dict.hosts.emptyTitle}</h3>
          <p className="text-xs text-[#8A96A8] max-w-lg mx-auto leading-relaxed">
            {dict.hosts.emptyDesc}
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          {hosts.map((h) => {
            const m = h.metrics;
            const expanded = expandedId === h.id;
            const tempInfo = m?.temperature;
            const hasTemp = Boolean(tempInfo?.detected && typeof tempInfo.celsius === 'number');
            const tempC = hasTemp ? (tempInfo!.celsius as number) : 0;
            const tempHot = tempC >= (h.notifications.temperatureThresholdCelsius || 80);
            const tempWarm = !tempHot && tempC >= 65;
            const tempColor = tempHot
              ? 'text-[#EF4444]'
              : tempWarm
                ? 'text-[#F59E0B]'
                : 'text-[#5EEAD4]';
            const tempBarBg = tempHot
              ? 'bg-[#EF4444]'
              : tempWarm
                ? 'bg-[#F59E0B]'
                : 'bg-[#14B8A6]';
            const tempScaleMax =
              tempInfo?.criticalCelsius ?? tempInfo?.maxCelsius ?? 100;
            const tempBarPct = hasTemp
              ? Math.max(0, Math.min(100, (tempC / Math.max(1, tempScaleMax)) * 100))
              : 0;
            const tempStateLabel = hasTemp
              ? tempHot
                ? dict.overview.tempHot
                : tempWarm
                  ? dict.overview.tempWarm
                  : dict.overview.tempNormal
              : dict.hosts.tempNone;
            const primaryDisk = m?.disks.find((d) => d.mount === '/') || m?.disks[0] || null;
            const memBreakdown = m ? computeMemoryBreakdown(m.memory) : null;
            const blockDisks = m?.blockDisks ?? [];
            const totalPhysicalBytes = blockDisks.reduce((sum, b) => sum + b.sizeBytes, 0);
            const totalMountedBytes = (m?.disks ?? []).reduce((sum, d) => sum + d.totalBytes, 0);
            const statusText = h.online
              ? dict.hosts.stateOnline
              : h.sshStatus === 'pending'
                ? dict.hosts.statePending
                : dict.hosts.stateOffline;
            const statusDot = h.online ? 'bg-[#14B8A6]' : 'bg-[#F59E0B]';

            return (
              <div key={h.id} className="surface-card rounded-2xl p-5 flex flex-col gap-4">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className={`inline-block w-2 h-2 rounded-full shrink-0 ${statusDot}`} />
                      <h3 className="text-base font-semibold text-white truncate">{h.name}</h3>
                      <span className="text-slate-600" aria-hidden="true">·</span>
                      <span className={`text-xs font-medium ${h.online ? 'text-[#5EEAD4]' : 'text-[#FBBF24]'}`}>
                        {statusText}
                      </span>
                    </div>
                    <div className="text-xs font-mono text-[#8A96A8] mt-1 truncate">
                      {h.username}@{h.host}:{h.port}
                      {h.osInfo ? ` · ${h.osInfo}` : ''}
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      disabled={busyKey === `refresh:${h.id}`}
                      onClick={() => void handleRefreshOne(h)}
                      title={dict.hosts.refreshOne}
                      className="p-1.5 rounded-lg text-[#94A3B8] hover:text-white hover:bg-slate-800/60 disabled:opacity-50"
                    >
                      <RefreshCw
                        className={`w-3.5 h-3.5 ${busyKey === `refresh:${h.id}` ? 'animate-spin' : ''}`}
                      />
                    </button>
                    {canManage && (
                      <button
                        type="button"
                        disabled={busyKey === `notif-toggle:${h.id}`}
                        onClick={() => void handleQuickToggleNotif(h)}
                        title={h.notifications.enabled ? dict.hosts.notifEnabled : dict.hosts.notifDisabled}
                        className={`p-1.5 rounded-lg hover:bg-slate-800/60 ${
                          h.notifications.enabled ? 'text-[#5EEAD4]' : 'text-[#64748B]'
                        }`}
                      >
                        {h.notifications.enabled ? (
                          <Bell className="w-3.5 h-3.5" />
                        ) : (
                          <BellOff className="w-3.5 h-3.5" />
                        )}
                      </button>
                    )}
                  </div>
                </div>

                {h.lastError && !h.online && (
                  <div className="text-xs text-[#FCA5A5] bg-red-500/10 border border-red-500/25 rounded-lg px-3 py-2 break-words">
                    {h.lastError}
                  </div>
                )}

                {m ? (
                  <>
                    <div className="flex flex-col gap-2.5 text-xs">
                      {/* CPU */}
                      <div className="glass-subtle rounded-xl px-3.5 py-3 flex flex-col gap-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2 text-[#8A96A8]">
                            <Cpu className="w-3.5 h-3.5 text-[#14B8A6] shrink-0" />
                            <span className="font-medium text-[#CBD5E1]">{dict.hosts.cpu}</span>
                            <span className="text-slate-600" aria-hidden="true">·</span>
                            <span className="font-mono tabular-nums">
                              {fmt(
                                m.cpuCores === 1
                                  ? dict.overview.coreSingular
                                  : dict.overview.cores,
                                { count: m.cpuCores }
                              )}
                            </span>
                          </div>
                          <span className="text-[11px] font-mono tabular-nums text-[#CBD5E1]">
                            {fmt(dict.overview.cpuFreq, { freq: formatCpuFreq(m.cpuFreqMhz) })}
                          </span>
                        </div>
                        <div className="flex items-center gap-3">
                          <span className="font-mono tabular-nums text-base font-semibold text-white w-16 shrink-0">
                            {m.cpuPercent.toFixed(1)}%
                          </span>
                          <div className="h-1.5 flex-1 rounded-full bg-white/[0.08] overflow-hidden">
                            <div
                              className="bar-grow h-full rounded-full bg-gradient-to-r from-[#14B8A6] to-[#5EEAD4] transition-[width] duration-300"
                              style={{ width: `${Math.min(100, m.cpuPercent)}%` }}
                            />
                          </div>
                        </div>
                      </div>

                      {/* RAM */}
                      {memBreakdown && (
                        <div className="glass-subtle rounded-xl px-3.5 py-3 flex flex-col gap-2">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2 text-[#8A96A8]">
                              <MemoryStick className="w-3.5 h-3.5 text-[#38BDF8] shrink-0" />
                              <span className="font-medium text-[#CBD5E1]">{dict.overview.memoryRam}</span>
                              <span className="text-slate-600" aria-hidden="true">·</span>
                              <span className="font-mono tabular-nums">
                                {fmt(dict.overview.ramTotalShort, {
                                  total: formatBytes(m.memory.totalBytes),
                                })}
                              </span>
                            </div>
                            <span className="text-[11px] font-mono tabular-nums text-[#CBD5E1]">
                              {fmt(dict.overview.ramFreeFull, {
                                pct: memBreakdown.freePercent.toFixed(1),
                                free: formatBytes(memBreakdown.freeBytes),
                              })}
                            </span>
                          </div>
                          <div className="flex items-center gap-3">
                            <span className="font-mono tabular-nums text-base font-semibold text-white w-16 shrink-0">
                              {memBreakdown.usedPercent.toFixed(1)}%
                            </span>
                            <div className="h-1.5 flex-1 rounded-full bg-white/[0.08] overflow-hidden flex">
                              <div
                                className="bar-grow h-full bg-[#38BDF8] transition-[width] duration-300"
                                style={{ width: `${Math.min(100, memBreakdown.usedPercent)}%` }}
                              />
                              <div
                                className="bar-grow h-full bg-[#818CF8] transition-[width] duration-300"
                                style={{
                                  width: `${Math.min(
                                    Math.max(0, 100 - memBreakdown.usedPercent),
                                    memBreakdown.cachePercent
                                  )}%`,
                                }}
                              />
                            </div>
                          </div>
                          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] font-mono tabular-nums text-[#94A3B8]">
                            <span className="inline-flex items-center gap-1.5">
                              <span className="inline-block w-2 h-2 rounded-full bg-[#38BDF8] shrink-0" />
                              {fmt(dict.overview.ramUsedShort, {
                                value: `${formatBytes(memBreakdown.usedBytes)} (${memBreakdown.usedPercent.toFixed(1)}%)`,
                              })}
                            </span>
                            <span className="inline-flex items-center gap-1.5">
                              <span className="inline-block w-2 h-2 rounded-full bg-[#818CF8] shrink-0" />
                              {fmt(dict.overview.ramCacheShort, {
                                value: `${formatBytes(memBreakdown.cacheBytes)} (${memBreakdown.cachePercent.toFixed(1)}%)`,
                              })}
                            </span>
                          </div>
                        </div>
                      )}

                      {/* Storage */}
                      <div className="glass-subtle rounded-xl px-3.5 py-3 flex flex-col gap-2">
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="flex items-center gap-2 text-[#8A96A8]">
                            <HardDrive className="w-3.5 h-3.5 text-[#F59E0B] shrink-0" />
                            <span className="font-medium text-[#CBD5E1]">
                              {primaryDisk
                                ? `${dict.hosts.disk} (${primaryDisk.mount})`
                                : dict.hosts.disk}
                            </span>
                            {primaryDisk && (
                              <>
                                <span className="text-slate-600" aria-hidden="true">·</span>
                                <span className="font-mono tabular-nums">
                                  {formatBytes(primaryDisk.usedBytes)}
                                </span>
                              </>
                            )}
                          </div>
                          <div className="text-[11px] font-mono tabular-nums sm:text-right leading-snug">
                            {primaryDisk ? (
                              <>
                                <div className="text-[#CBD5E1]">
                                  {fmt(dict.overview.storageCapacity, {
                                    total: formatBytes(primaryDisk.totalBytes),
                                  })}
                                </div>
                                <div className="text-[#8A96A8]">
                                  {fmt(
                                    m.disks.length === 1
                                      ? dict.overview.storagePartitionSingular
                                      : dict.overview.storagePartitionPlural,
                                    { count: m.disks.length }
                                  )}
                                </div>
                              </>
                            ) : (
                              <div className="text-[#8A96A8]">{dict.overview.noPartitions}</div>
                            )}
                          </div>
                        </div>
                        <div className="flex items-center gap-3">
                          <span className="font-mono tabular-nums text-base font-semibold text-white w-16 shrink-0">
                            {m.primaryDiskPercent.toFixed(1)}%
                          </span>
                          <div className="h-1.5 flex-1 rounded-full bg-white/[0.08] overflow-hidden">
                            <div
                              className="bar-grow h-full rounded-full bg-gradient-to-r from-[#F59E0B] to-[#FCD34D] transition-[width] duration-300"
                              style={{ width: `${Math.min(100, m.primaryDiskPercent)}%` }}
                            />
                          </div>
                        </div>
                      </div>

                      {/* Temperature */}
                      <div className="glass-subtle rounded-xl px-3.5 py-3 flex flex-col gap-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2 text-[#8A96A8]">
                            <Thermometer
                              className={`w-3.5 h-3.5 shrink-0 ${hasTemp ? tempColor : 'text-[#64748B]'}`}
                            />
                            <span className="font-medium text-[#CBD5E1]">
                              {dict.overview.temperatureTitle}
                            </span>
                            <span className="text-slate-600" aria-hidden="true">·</span>
                            <span
                              className={`font-medium ${
                                hasTemp ? tempColor : 'text-[#64748B]'
                              }`}
                            >
                              {tempStateLabel}
                            </span>
                          </div>
                          <span className="text-[11px] font-mono tabular-nums text-[#8A96A8]">
                            {hasTemp
                              ? tempInfo?.maxCelsius != null && tempInfo?.criticalCelsius != null
                                ? fmt(dict.overview.tempMaxCrit, {
                                    max: tempInfo.maxCelsius.toFixed(0),
                                    crit: tempInfo.criticalCelsius.toFixed(0),
                                  })
                                : tempInfo?.criticalCelsius != null
                                  ? fmt(dict.overview.tempCritOnly, {
                                      crit: tempInfo.criticalCelsius.toFixed(0),
                                    })
                                  : tempInfo?.maxCelsius != null
                                    ? fmt(dict.overview.tempMaxOnly, {
                                        max: tempInfo.maxCelsius.toFixed(0),
                                      })
                                    : fmt(dict.overview.tempSensorSource, {
                                        source: tempInfo?.sensorName || tempInfo?.source || '—',
                                      })
                              : '—'}
                          </span>
                        </div>
                        <div className="flex items-center gap-3">
                          <span
                            className={`font-mono tabular-nums text-base font-semibold w-16 shrink-0 ${
                              hasTemp ? 'text-white' : 'text-[#64748B]'
                            }`}
                          >
                            {hasTemp ? `${tempC.toFixed(1)}°C` : '—'}
                          </span>
                          <div className="h-1.5 flex-1 rounded-full bg-white/[0.08] overflow-hidden">
                            <div
                              className={`h-full rounded-full transition-[width] duration-300 ${
                                hasTemp ? tempBarBg : 'bg-transparent'
                              }`}
                              style={{ width: `${tempBarPct}%` }}
                            />
                          </div>
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-3 glass-subtle rounded-xl px-3.5 py-2.5 text-xs font-mono tabular-nums">
                      <div className="flex items-center gap-4">
                        <span className="inline-flex items-center gap-1 text-[#5EEAD4]">
                          <ArrowDown className="w-3.5 h-3.5" />
                          {formatRate(m.network.rxBytesPerSec)}
                        </span>
                        <span className="inline-flex items-center gap-1 text-[#7DD3FC]">
                          <ArrowUp className="w-3.5 h-3.5" />
                          {formatRate(m.network.txBytesPerSec)}
                        </span>
                      </div>
                      <span className="text-[#8A96A8]">
                        {dict.hosts.uptime}: {formatUptime(m.uptimeSeconds)}
                      </span>
                    </div>

                    {h.history.length > 1 && (() => {
                      const hasTempHistory = h.history.some(
                        (pt) => typeof pt.temperatureCelsius === 'number'
                      );
                      return (
                        <GrowingChartFrame
                          compact
                          title={dict.hosts.resourceChartTitle}
                          defaultHeight={150}
                          minHeight={110}
                          maxHeight={460}
                          legend={
                            <div className="flex items-center gap-3 text-[11px] text-[#8A96A8]">
                              <span className="inline-flex items-center gap-1">
                                <span className="inline-block w-2 h-0.5 bg-[#14B8A6]" />
                                {dict.hosts.cpu}
                              </span>
                              <span className="inline-flex items-center gap-1">
                                <span className="inline-block w-2 h-0.5 bg-[#38BDF8]" />
                                {dict.hosts.ram}
                              </span>
                              {hasTempHistory && (
                                <span className="inline-flex items-center gap-1">
                                  <span className="inline-block w-2 h-0.5 bg-[#F87171]" />
                                  {dict.hosts.tempLegend}
                                </span>
                              )}
                            </div>
                          }
                        >
                          {() => (
                            <ResponsiveContainer width="100%" height="100%">
                              <AreaChart
                                data={h.history}
                                margin={{
                                  top: 4,
                                  right: hasTempHistory ? 2 : 6,
                                  left: -24,
                                  bottom: 0,
                                }}
                              >
                                <CartesianGrid stroke="rgba(255,255,255,0.06)" vertical={false} />
                                <XAxis
                                  dataKey="label"
                                  stroke="#64748B"
                                  tick={{ fill: '#8A96A8', fontSize: 10, fontFamily: 'JetBrains Mono' }}
                                  tickLine={false}
                                  axisLine={false}
                                  minTickGap={24}
                                />
                                <YAxis
                                  yAxisId="pct"
                                  domain={[0, 100]}
                                  stroke="#64748B"
                                  tick={{ fill: '#8A96A8', fontSize: 10, fontFamily: 'JetBrains Mono' }}
                                  tickLine={false}
                                  axisLine={false}
                                  tickFormatter={(v) => `${v}%`}
                                />
                                {hasTempHistory && (
                                  <YAxis
                                    yAxisId="temp"
                                    orientation="right"
                                    domain={[0, 110]}
                                    width={36}
                                    stroke="#64748B"
                                    tick={{ fill: '#F87171', fontSize: 10, fontFamily: 'JetBrains Mono' }}
                                    tickLine={false}
                                    axisLine={false}
                                    tickFormatter={(v) => `${v}°`}
                                  />
                                )}
                                <Tooltip
                                  contentStyle={GLASS_TOOLTIP_STYLE}
                                  formatter={(value: unknown, key: unknown) => {
                                    if (key === 'temperatureCelsius') {
                                      return [`${Number(value).toFixed(1)}°C`, dict.hosts.temp];
                                    }
                                    return [
                                      `${Number(value).toFixed(1)}%`,
                                      key === 'cpuPercent' ? dict.hosts.cpu : dict.hosts.ram,
                                    ];
                                  }}
                                />
                                <Area
                                  yAxisId="pct"
                                  type="monotone"
                                  dataKey="cpuPercent"
                                  stroke="#14B8A6"
                                  strokeWidth={1.75}
                                  fill="#14B8A6"
                                  fillOpacity={0.18}
                                  isAnimationActive={animateCharts}
                                  animationDuration={620}
                                  animationEasing="ease-out"
                                />
                                <Area
                                  yAxisId="pct"
                                  type="monotone"
                                  dataKey="memoryPercent"
                                  stroke="#38BDF8"
                                  strokeWidth={1.5}
                                  fill="#38BDF8"
                                  fillOpacity={0.12}
                                  isAnimationActive={animateCharts}
                                  animationDuration={700}
                                  animationEasing="ease-out"
                                />
                                {hasTempHistory && (
                                  <Area
                                    yAxisId="temp"
                                    type="monotone"
                                    dataKey="temperatureCelsius"
                                    stroke="#F87171"
                                    strokeWidth={1.6}
                                    fill="none"
                                    connectNulls
                                    isAnimationActive={animateCharts}
                                    animationDuration={760}
                                    animationEasing="ease-out"
                                  />
                                )}
                              </AreaChart>
                            </ResponsiveContainer>
                          )}
                        </GrowingChartFrame>
                      );
                    })()}
                  </>
                ) : (
                  <p className="text-xs text-[#8A96A8] py-3">{dict.hosts.noMetricsYet}</p>
                )}

                <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-white/[0.08]">
                  <button
                    type="button"
                    onClick={() => setExpandedId(expanded ? null : h.id)}
                    className="flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-700/70 text-[#CBD5E1] hover:text-white"
                  >
                    {expanded ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                    {expanded ? dict.hosts.hideDetailsBtn : dict.hosts.detailsBtn}
                  </button>
                  {canManage && (
                    <button
                      type="button"
                      onClick={() => {
                        setNotifTarget(h);
                        setNotifDraft({ ...defaultNotifState(), ...h.notifications });
                      }}
                      className={`flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-lg border transition-colors ${
                        h.notifications.enabled
                          ? 'border-[#14B8A6]/40 text-[#5EEAD4] hover:bg-[#14B8A6]/10'
                          : 'border-slate-700/70 text-[#94A3B8] hover:text-white'
                      }`}
                    >
                      {h.notifications.enabled ? (
                        <Bell className="w-3.5 h-3.5" />
                      ) : (
                        <BellOff className="w-3.5 h-3.5" />
                      )}
                      {dict.hosts.notifBtn}
                    </button>
                  )}
                  {canManage && (
                    <button
                      type="button"
                      onClick={() => {
                        setReprovTarget(h);
                        setReprovPassword('');
                        setReprovInstallSensors(false);
                        setReprovTrustNewKey(false);
                      }}
                      className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-700/70 text-[#CBD5E1] hover:text-white"
                    >
                      <KeyRound className="w-3.5 h-3.5" />
                      {dict.hosts.reprovisionBtn}
                    </button>
                  )}
                  {canManage && (
                    confirmDeleteId === h.id ? (
                      <div className="ml-auto flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="px-2 py-1 text-xs rounded-md border border-slate-700 text-[#94A3B8] hover:text-white"
                        >
                          {dict.common.cancel}
                        </button>
                        <button
                          type="button"
                          disabled={busyKey === `del:${h.id}`}
                          onClick={() => void handleDelete(h)}
                          className="px-2.5 py-1 text-xs font-medium rounded-md bg-red-500 text-white hover:bg-red-400 disabled:opacity-60"
                        >
                          {dict.hosts.confirmDelete}
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(h.id)}
                        className="ml-auto p-1.5 rounded-lg text-[#64748B] hover:text-red-400 hover:bg-red-500/10"
                        aria-label={dict.hosts.deleteBtn}
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )
                  )}
                </div>

                {expanded && m && (
                  <div className="space-y-4 pt-3 border-t border-white/[0.08] text-xs">
                    {/* Hardware Summary */}
                    <div className="glass-subtle rounded-xl p-3.5 space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-medium text-[#CBD5E1]">{dict.hosts.hardwareTitle}</span>
                        {(m.arch || m.kernel) && (
                          <span className="text-[11px] font-mono text-[#64748B]">
                            {[m.arch, m.kernel].filter(Boolean).join(' · ')}
                          </span>
                        )}
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        <div className="rounded-md bg-[#121821] border border-slate-800/60 px-3 py-2 space-y-1 min-w-0">
                          <div className="flex items-center gap-1.5 text-[11px] text-[#8A96A8]">
                            <Cpu className="w-3.5 h-3.5 text-[#14B8A6] shrink-0" />
                            <span>{dict.hosts.hwCpuLabel}</span>
                          </div>
                          <div
                            className="text-xs font-medium text-white truncate"
                            title={m.cpuModel || undefined}
                          >
                            {m.cpuModel || dict.hosts.hwUnknown}
                          </div>
                          <div className="text-[11px] font-mono tabular-nums text-[#8A96A8]">
                            {fmt(
                              m.cpuCores === 1
                                ? dict.overview.coreSingular
                                : dict.overview.cores,
                              { count: m.cpuCores }
                            )}
                            {' · '}
                            {fmt(dict.hosts.hwLoadShort, {
                              l1: m.loadAvg1m,
                              l5: m.loadAvg5m,
                              l15: m.loadAvg15m,
                            })}
                          </div>
                        </div>

                        <div className="rounded-md bg-[#121821] border border-slate-800/60 px-3 py-2 space-y-1 min-w-0">
                          <div className="flex items-center gap-1.5 text-[11px] text-[#8A96A8]">
                            <MemoryStick className="w-3.5 h-3.5 text-[#38BDF8] shrink-0" />
                            <span>{dict.hosts.hwRamLabel}</span>
                          </div>
                          <div className="text-xs font-mono tabular-nums font-semibold text-white">
                            {formatBytes(m.memory.totalBytes)}
                          </div>
                          <div className="text-[11px] font-mono tabular-nums text-[#8A96A8]">
                            {fmt(dict.hosts.hwRamSummary, {
                              used: formatBytes(m.memory.usedBytes),
                              free: formatBytes(m.memory.availableBytes),
                            })}
                            {' · '}
                            {dict.hosts.hwSwapLabel}:{' '}
                            {m.memory.swapTotalBytes > 0
                              ? `${formatBytes(m.memory.swapUsedBytes)} / ${formatBytes(m.memory.swapTotalBytes)}`
                              : dict.hosts.hwSwapDisabled}
                          </div>
                        </div>
                      </div>

                      {blockDisks.length > 0 && (
                        <div className="space-y-1.5 pt-1 border-t border-slate-800/60">
                          <div className="flex items-center justify-between gap-2 text-[11px]">
                            <span className="flex items-center gap-1.5 text-[#94A3B8] font-medium">
                              <HardDrive className="w-3.5 h-3.5 text-[#F59E0B] shrink-0" />
                              {dict.hosts.hwBlockDisksTitle}
                            </span>
                            <span className="font-mono tabular-nums text-[#CBD5E1]">
                              {fmt(dict.hosts.hwCombinedStorage, {
                                total: formatBytes(totalPhysicalBytes),
                              })}
                            </span>
                          </div>
                          <div className="space-y-1 font-mono tabular-nums text-[11px]">
                            {blockDisks.map((bd) => (
                              <div
                                key={bd.name}
                                className="flex items-center justify-between gap-2 rounded bg-[#121821] px-2.5 py-1.5"
                              >
                                <div className="min-w-0 flex items-center gap-2">
                                  <span className="text-white shrink-0">/dev/{bd.name}</span>
                                  <span className="text-[#64748B] shrink-0">
                                    {bd.type === 'unknown'
                                      ? dict.hosts.hwDiskTypeUnknown
                                      : bd.type}
                                  </span>
                                  {bd.model && (
                                    <span className="text-[#8A96A8] truncate font-sans">
                                      {bd.model}
                                    </span>
                                  )}
                                </div>
                                <span className="text-[#E2E8F0] font-semibold shrink-0">
                                  {formatBytes(bd.sizeBytes)}
                                </span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>

                    {h.history.length > 1 && (
                      <GrowingChartFrame
                        compact
                        title={dict.hosts.historyTitle}
                        defaultHeight={150}
                        minHeight={110}
                        maxHeight={460}
                      >
                        {() => (
                          <ResponsiveContainer width="100%" height="100%">
                            <AreaChart data={h.history} margin={{ top: 4, right: 8, left: -20, bottom: 0 }}>
                              <CartesianGrid stroke="rgba(255,255,255,0.06)" vertical={false} />
                              <XAxis
                                dataKey="label"
                                stroke="#64748B"
                                tick={{ fill: '#8A96A8', fontSize: 10, fontFamily: 'JetBrains Mono' }}
                                tickLine={false}
                                axisLine={false}
                                minTickGap={24}
                              />
                              <YAxis
                                stroke="#64748B"
                                tick={{ fill: '#8A96A8', fontSize: 10, fontFamily: 'JetBrains Mono' }}
                                tickLine={false}
                                axisLine={false}
                                tickFormatter={(v) => formatBytes(Number(v))}
                              />
                              <Tooltip
                                contentStyle={GLASS_TOOLTIP_STYLE}
                                formatter={(value: unknown, key: unknown) => [
                                  formatRate(Number(value)),
                                  key === 'netRxBytesPerSec' ? dict.hosts.rxLegend : dict.hosts.txLegend,
                                ]}
                              />
                              <Area
                                type="monotone"
                                dataKey="netRxBytesPerSec"
                                stroke="#14B8A6"
                                fill="#14B8A6"
                                fillOpacity={0.18}
                                isAnimationActive={animateCharts}
                                animationDuration={620}
                                animationEasing="ease-out"
                              />
                              <Area
                                type="monotone"
                                dataKey="netTxBytesPerSec"
                                stroke="#38BDF8"
                                fill="#38BDF8"
                                fillOpacity={0.12}
                                isAnimationActive={animateCharts}
                                animationDuration={700}
                                animationEasing="ease-out"
                              />
                            </AreaChart>
                          </ResponsiveContainer>
                        )}
                      </GrowingChartFrame>
                    )}

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      <div>
                        <div className="font-medium text-[#CBD5E1] mb-1.5">{dict.hosts.interfacesTitle}</div>
                        {m.network.interfaces.length === 0 ? (
                          <div className="text-[#64748B]">{dict.hosts.noInterfaces}</div>
                        ) : (
                          <div className="space-y-1 font-mono tabular-nums">
                            {m.network.interfaces.map((it) => (
                              <div key={it.name} className="flex items-center justify-between gap-2 text-[11px]">
                                <span className="text-white truncate">{it.name}</span>
                                <span className="text-[#94A3B8] shrink-0">
                                  ↓{formatRate(it.rxBytesPerSec)} · ↑{formatRate(it.txBytesPerSec)}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>

                      <div>
                        <div className="font-medium text-[#CBD5E1] mb-1.5">{dict.hosts.sensorsTitle}</div>
                        {m.temperature.sensors.length === 0 ? (
                          <div className="text-[#64748B]">{dict.hosts.noSensors}</div>
                        ) : (
                          <div className="space-y-1 font-mono tabular-nums">
                            {m.temperature.sensors.slice(0, 6).map((s, idx) => (
                              <div key={`${s.chip}:${s.label}:${idx}`} className="flex items-center justify-between gap-2 text-[11px]">
                                <span className="text-[#94A3B8] truncate">{s.label}</span>
                                <span className="text-white shrink-0">{s.celsius.toFixed(1)}°C</span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>

                    {m.disks.length > 0 && (
                      <div className="space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium text-[#CBD5E1]">{dict.hosts.disksTitle}</span>
                          <span className="text-[11px] font-mono tabular-nums text-[#8A96A8]">
                            {fmt(dict.hosts.hwPartitionsSummary, {
                              count: m.disks.length,
                              total: formatBytes(totalMountedBytes),
                            })}
                          </span>
                        </div>
                        <div className="space-y-2 font-mono tabular-nums text-[11px]">
                          {m.disks.map((d) => (
                            <div
                              key={d.mount}
                              className="rounded-md bg-[#0D1117]/70 border border-slate-800/60 px-3 py-2 space-y-1.5"
                            >
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <div className="min-w-0 flex items-center gap-2">
                                  <span className="text-white font-medium truncate">{d.mount}</span>
                                  {d.device && (
                                    <span className="text-[#64748B] truncate">{d.device}</span>
                                  )}
                                </div>
                                <span className="text-[#E2E8F0] shrink-0">
                                  {formatBytes(d.usedBytes)} / {formatBytes(d.totalBytes)} ({d.usagePercent.toFixed(1)}%)
                                </span>
                              </div>
                              <div className="h-1 w-full rounded-full bg-white/[0.08] overflow-hidden">
                                <div
                                  className={`h-full rounded-full ${
                                    d.usagePercent >= 90
                                      ? 'bg-[#EF4444]'
                                      : d.usagePercent >= 75
                                        ? 'bg-[#F59E0B]'
                                        : 'bg-[#14B8A6]'
                                  }`}
                                  style={{ width: `${Math.min(100, d.usagePercent)}%` }}
                                />
                              </div>
                              <div className="flex items-center justify-between text-[10px] text-[#8A96A8]">
                                <span>
                                  {fmt(dict.hosts.hwDiskTotal, { total: formatBytes(d.totalBytes) })}
                                </span>
                                <span>
                                  {fmt(dict.hosts.hwDiskFree, { free: formatBytes(d.availableBytes) })}
                                </span>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}

                    <div className="text-[11px] font-mono text-[#64748B] flex flex-wrap gap-x-4 gap-y-1 pt-1">
                      {h.hostKeyFingerprint && (
                        <span>
                          {dict.hosts.pinnedKey}: {h.hostKeyFingerprint}
                        </span>
                      )}
                      {h.lastSeenAt && (
                        <span>
                          {dict.hosts.lastSeen}: {formatDateTime(h.lastSeenAt, locale)}
                        </span>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Ánodo SSH public key reference */}
      {publicKey && (
        <div className="surface-card rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 space-y-0.5">
            <div className="text-xs font-medium text-[#CBD5E1]">{dict.hosts.keyTitle}</div>
            <div className="text-[11px] font-mono text-[#64748B] truncate max-w-2xl">
              {publicKeyFp || publicKey}
            </div>
          </div>
          <button
            type="button"
            onClick={() => void handleCopyKey()}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-700/80 text-[#CBD5E1] hover:text-white"
          >
            <Copy className="w-3.5 h-3.5" />
            {dict.hosts.copyKey}
          </button>
        </div>
      )}

      {/* Per-host Notifications Modal */}
      {notifTarget && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <form
            onSubmit={handleSaveNotifications}
            className="surface-card w-full max-w-lg rounded-xl p-6 space-y-4 border border-slate-700/80 shadow-2xl"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-white">
                  {fmt(dict.hosts.notifTitle, { name: notifTarget.name })}
                </h3>
                <p className="text-xs text-[#8A96A8] mt-1 leading-relaxed">
                  {dict.hosts.notifSubtitle}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setNotifTarget(null)}
                className="p-1 text-[#8A96A8] hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <label className="flex items-center justify-between gap-3 rounded-lg bg-[#0D1117] border border-slate-800 px-3.5 py-2.5 text-xs text-white cursor-pointer">
              <span className="font-medium">{dict.hosts.notifMaster}</span>
              <input
                type="checkbox"
                checked={notifDraft.enabled}
                onChange={(e) => setNotifDraft((d) => ({ ...d, enabled: e.target.checked }))}
                className="accent-[#14B8A6] w-4 h-4"
              />
            </label>

            <div className={`space-y-2.5 text-xs ${notifDraft.enabled ? '' : 'opacity-50'}`}>
              <label className="flex items-center gap-2 text-[#CBD5E1] cursor-pointer">
                <input
                  type="checkbox"
                  disabled={!notifDraft.enabled}
                  checked={notifDraft.notifyOffline}
                  onChange={(e) => setNotifDraft((d) => ({ ...d, notifyOffline: e.target.checked }))}
                  className="accent-[#14B8A6]"
                />
                <span>{dict.hosts.notifOffline}</span>
              </label>
              <label className="flex items-center gap-2 text-[#CBD5E1] cursor-pointer">
                <input
                  type="checkbox"
                  disabled={!notifDraft.enabled}
                  checked={notifDraft.notifyRecovery}
                  onChange={(e) => setNotifDraft((d) => ({ ...d, notifyRecovery: e.target.checked }))}
                  className="accent-[#14B8A6]"
                />
                <span>{dict.hosts.notifRecovery}</span>
              </label>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                <label className="flex items-center justify-between gap-2 rounded-lg bg-[#0D1117] border border-slate-800 px-3 py-2">
                  <span className="flex items-center gap-2 text-[#CBD5E1]">
                    <input
                      type="checkbox"
                      disabled={!notifDraft.enabled}
                      checked={notifDraft.notifyHighCpu}
                      onChange={(e) => setNotifDraft((d) => ({ ...d, notifyHighCpu: e.target.checked }))}
                      className="accent-[#14B8A6]"
                    />
                    {dict.hosts.notifHighCpu}
                  </span>
                  <input
                    type="number"
                    min={20}
                    max={100}
                    disabled={!notifDraft.enabled || !notifDraft.notifyHighCpu}
                    value={notifDraft.cpuThresholdPercent}
                    onChange={(e) =>
                      setNotifDraft((d) => ({
                        ...d,
                        cpuThresholdPercent: Number(e.target.value) || 85,
                      }))
                    }
                    className="w-16 px-2 py-1 rounded bg-[#141A23] border border-slate-700 font-mono tabular-nums text-white text-right"
                  />
                </label>

                <label className="flex items-center justify-between gap-2 rounded-lg bg-[#0D1117] border border-slate-800 px-3 py-2">
                  <span className="flex items-center gap-2 text-[#CBD5E1]">
                    <input
                      type="checkbox"
                      disabled={!notifDraft.enabled}
                      checked={notifDraft.notifyHighMemory}
                      onChange={(e) => setNotifDraft((d) => ({ ...d, notifyHighMemory: e.target.checked }))}
                      className="accent-[#14B8A6]"
                    />
                    {dict.hosts.notifHighMem}
                  </span>
                  <input
                    type="number"
                    min={20}
                    max={100}
                    disabled={!notifDraft.enabled || !notifDraft.notifyHighMemory}
                    value={notifDraft.memoryThresholdPercent}
                    onChange={(e) =>
                      setNotifDraft((d) => ({
                        ...d,
                        memoryThresholdPercent: Number(e.target.value) || 85,
                      }))
                    }
                    className="w-16 px-2 py-1 rounded bg-[#141A23] border border-slate-700 font-mono tabular-nums text-white text-right"
                  />
                </label>

                <label className="flex items-center justify-between gap-2 rounded-lg bg-[#0D1117] border border-slate-800 px-3 py-2">
                  <span className="flex items-center gap-2 text-[#CBD5E1]">
                    <input
                      type="checkbox"
                      disabled={!notifDraft.enabled}
                      checked={notifDraft.notifyHighDisk}
                      onChange={(e) => setNotifDraft((d) => ({ ...d, notifyHighDisk: e.target.checked }))}
                      className="accent-[#14B8A6]"
                    />
                    {dict.hosts.notifHighDisk}
                  </span>
                  <input
                    type="number"
                    min={20}
                    max={100}
                    disabled={!notifDraft.enabled || !notifDraft.notifyHighDisk}
                    value={notifDraft.diskThresholdPercent}
                    onChange={(e) =>
                      setNotifDraft((d) => ({
                        ...d,
                        diskThresholdPercent: Number(e.target.value) || 90,
                      }))
                    }
                    className="w-16 px-2 py-1 rounded bg-[#141A23] border border-slate-700 font-mono tabular-nums text-white text-right"
                  />
                </label>

                <label className="flex items-center justify-between gap-2 rounded-lg bg-[#0D1117] border border-slate-800 px-3 py-2">
                  <span className="flex items-center gap-2 text-[#CBD5E1]">
                    <input
                      type="checkbox"
                      disabled={!notifDraft.enabled}
                      checked={notifDraft.notifyHighTemperature}
                      onChange={(e) =>
                        setNotifDraft((d) => ({ ...d, notifyHighTemperature: e.target.checked }))
                      }
                      className="accent-[#14B8A6]"
                    />
                    {dict.hosts.notifHighTemp}
                  </span>
                  <input
                    type="number"
                    min={40}
                    max={115}
                    disabled={!notifDraft.enabled || !notifDraft.notifyHighTemperature}
                    value={notifDraft.temperatureThresholdCelsius}
                    onChange={(e) =>
                      setNotifDraft((d) => ({
                        ...d,
                        temperatureThresholdCelsius: Number(e.target.value) || 80,
                      }))
                    }
                    className="w-16 px-2 py-1 rounded bg-[#141A23] border border-slate-700 font-mono tabular-nums text-white text-right"
                  />
                </label>
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setNotifTarget(null)}
                className="px-3.5 py-1.5 text-xs font-medium rounded-lg border border-slate-700 text-[#94A3B8] hover:text-white"
              >
                {dict.common.cancel}
              </button>
              <button
                type="submit"
                disabled={busyKey === `notif:${notifTarget.id}`}
                className="px-4 py-1.5 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] disabled:opacity-60"
              >
                {busyKey === `notif:${notifTarget.id}` ? dict.common.saving : dict.common.save}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Re-provision SSH modal */}
      {reprovTarget && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <form
            onSubmit={handleReprovision}
            className="surface-card w-full max-w-md rounded-xl p-6 space-y-4 border border-slate-700/80 shadow-2xl"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-white">
                  {fmt(dict.hosts.reprovisionTitle, { name: reprovTarget.name })}
                </h3>
                <p className="text-xs text-[#8A96A8] mt-1">{dict.hosts.reprovisionHint}</p>
              </div>
              <button
                type="button"
                onClick={() => setReprovTarget(null)}
                className="p-1 text-[#8A96A8] hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-1">
              <label className="text-xs text-[#94A3B8]">{dict.hosts.passLabel}</label>
              <input
                type="password"
                required
                autoComplete="new-password"
                value={reprovPassword}
                onChange={(e) => setReprovPassword(e.target.value)}
                placeholder={dict.hosts.passPlaceholder}
                className="w-full px-3 py-2 text-xs rounded-lg bg-[#0D1117] border border-slate-700/80 text-white focus:outline-none focus:border-[#14B8A6]"
              />
            </div>

            <div className="space-y-2 text-xs text-[#CBD5E1]">
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={reprovInstallSensors}
                  onChange={(e) => setReprovInstallSensors(e.target.checked)}
                  className="accent-[#14B8A6]"
                />
                <span>{dict.hosts.installSensorsLabel}</span>
              </label>
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={reprovTrustNewKey}
                  onChange={(e) => setReprovTrustNewKey(e.target.checked)}
                  className="accent-[#14B8A6]"
                />
                <span>{dict.hosts.trustNewKeyLabel}</span>
              </label>
            </div>

            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setReprovTarget(null)}
                className="px-3.5 py-1.5 text-xs font-medium rounded-lg border border-slate-700 text-[#94A3B8] hover:text-white"
              >
                {dict.common.cancel}
              </button>
              <button
                type="submit"
                disabled={busyKey === `reprov:${reprovTarget.id}`}
                className="px-4 py-1.5 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] disabled:opacity-60"
              >
                {busyKey === `reprov:${reprovTarget.id}`
                  ? dict.hosts.configuring
                  : dict.hosts.reprovisionSubmit}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

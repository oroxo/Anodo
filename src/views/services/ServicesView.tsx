import React, { useCallback, useEffect, useState } from 'react';
import {
  Check,
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Search,
  Server,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import type {
  DiscoveredService,
  ServiceDiscoveryResponse,
  ServiceRecord,
} from '../../types/index.ts';
import { apiFetch } from '../../services/api.ts';
import { formatBytes, formatDateTime } from '../../utils/format.ts';
import { useI18n } from '../../i18n/I18nContext.tsx';
import type { TranslationDict } from '../../i18n/translations.ts';

interface ServicesViewProps {
  token: string;
  services: ServiceRecord[];
  systemctlAvailable: boolean;
  canControl: boolean;
  onRefresh: () => void;
  onNotify: (message: string, tone?: 'info' | 'error') => void;
}

function stateDisplay(
  state: ServiceRecord['state'] | DiscoveredService['state'],
  dict: TranslationDict
): { label: string; className: string; dotClass: string } {
  switch (state) {
    case 'active':
      return {
        label: dict.services.stateActive,
        className: 'text-[#5EEAD4]',
        dotClass: 'bg-[#14B8A6]',
      };
    case 'inactive':
      return {
        label: dict.services.stateInactive,
        className: 'text-[#94A3B8]',
        dotClass: 'bg-[#64748B]',
      };
    case 'failed':
      return {
        label: dict.services.stateFailed,
        className: 'text-[#F87171]',
        dotClass: 'bg-[#EF4444]',
      };
    case 'degraded':
      return {
        label: dict.services.stateDegraded,
        className: 'text-[#FBBF24]',
        dotClass: 'bg-[#F59E0B]',
      };
    default:
      return {
        label: dict.services.stateUnavailable,
        className: 'text-[#FBBF24]',
        dotClass: 'bg-[#F59E0B]',
      };
  }
}

function bootLabel(
  enabled: boolean | null | undefined,
  unitFileState: string | null | undefined,
  dict: TranslationDict
): { text: string; className: string } {
  if (unitFileState === 'static' || unitFileState === 'indirect') {
    return { text: dict.services.bootStatic, className: 'text-[#7C8BA1]' };
  }
  if (unitFileState === 'masked' || unitFileState === 'masked-runtime') {
    return { text: dict.services.bootMasked, className: 'text-[#F87171]' };
  }
  if (enabled === true) {
    return { text: dict.services.bootEnabled, className: 'text-[#5EEAD4]' };
  }
  if (enabled === false) {
    return { text: dict.services.bootDisabled, className: 'text-[#94A3B8]' };
  }
  return { text: '—', className: 'text-[#64748B]' };
}

function formatInitName(init: string | undefined, dict: TranslationDict): string {
  switch (init) {
    case 'systemd':
      return 'systemd';
    case 'openrc':
      return 'OpenRC';
    case 'sysvinit':
      return 'SysVinit';
    default:
      return dict.services.initNone;
  }
}

export function ServicesView({
  token,
  services,
  systemctlAvailable,
  canControl,
  onRefresh,
  onNotify,
}: ServicesViewProps) {
  const { dict, locale, fmt } = useI18n();
  const [mode, setMode] = useState<'monitored' | 'discovered'>('monitored');
  const [monitoredFilter, setMonitoredFilter] = useState<
    'all' | 'active' | 'inactive' | 'failed' | 'unavailable'
  >('all');
  const [discoveredFilter, setDiscoveredFilter] = useState<
    'all' | 'active' | 'inactive' | 'failed' | 'monitored' | 'unmonitored'
  >('all');
  const [search, setSearch] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [showAdd, setShowAdd] = useState(false);

  const [discovery, setDiscovery] = useState<ServiceDiscoveryResponse | null>(null);
  const [scanning, setScanning] = useState(false);

  const [newName, setNewName] = useState('');
  const [newUnit, setNewUnit] = useState('');
  const [newKind, setNewKind] = useState<'systemd' | 'tcp'>('systemd');
  const [newPort, setNewPort] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [saving, setSaving] = useState(false);

  const scanSystem = useCallback(async () => {
    setScanning(true);
    try {
      const res = await apiFetch<ServiceDiscoveryResponse>('/api/services/discover', { token });
      setDiscovery(res);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.services.errDiscover, 'error');
    } finally {
      setScanning(false);
    }
  }, [token, onNotify, dict.services.errDiscover]);

  // Escanear bajo demanda al abrir "Detectados" o el formulario de registro
  useEffect(() => {
    if ((mode === 'discovered' || showAdd) && discovery === null && !scanning) {
      void scanSystem();
    }
  }, [mode, showAdd, discovery, scanning, scanSystem]);

  const monitoredRunning = services.filter((s) => s.state === 'active').length;
  const monitoredStopped = services.filter((s) => s.state === 'inactive').length;
  const monitoredFailed = services.filter(
    (s) => s.state === 'failed' || s.state === 'degraded'
  ).length;
  const monitoredUnavailable = services.filter(
    (s) => s.state === 'unavailable' || s.installed === false
  ).length;

  const detectedInit =
    discovery?.initSystem ||
    services.find((s) => s.initSystem && s.initSystem !== 'none')?.initSystem ||
    (systemctlAvailable ? 'systemd' : 'none');

  const q = search.trim().toLowerCase();

  const filteredMonitored = services.filter((s) => {
    if (monitoredFilter === 'active' && s.state !== 'active') return false;
    if (monitoredFilter === 'inactive' && s.state !== 'inactive') return false;
    if (monitoredFilter === 'failed' && s.state !== 'failed' && s.state !== 'degraded') {
      return false;
    }
    if (
      monitoredFilter === 'unavailable' &&
      s.state !== 'unavailable' &&
      s.installed !== false
    ) {
      return false;
    }
    if (q) {
      return (
        s.name.toLowerCase().includes(q) ||
        s.unitName.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q)
      );
    }
    return true;
  });

  const discoveredList = discovery?.services ?? [];
  const filteredDiscovered = discoveredList.filter((s) => {
    if (discoveredFilter === 'active' && s.state !== 'active') return false;
    if (discoveredFilter === 'inactive' && s.state !== 'inactive') return false;
    if (discoveredFilter === 'failed' && s.state !== 'failed' && s.state !== 'degraded') {
      return false;
    }
    if (discoveredFilter === 'monitored' && !s.monitored) return false;
    if (discoveredFilter === 'unmonitored' && s.monitored) return false;
    if (q) {
      return (
        s.name.toLowerCase().includes(q) ||
        s.unitName.toLowerCase().includes(q) ||
        s.description.toLowerCase().includes(q)
      );
    }
    return true;
  });

  async function handleAction(id: string, action: 'start' | 'stop' | 'restart') {
    setBusyId(`${id}:${action}`);
    try {
      const res = await apiFetch<{ ok: boolean; message: string }>(
        `/api/services/${id}/${action}`,
        { method: 'POST', token }
      );
      onNotify(res.message, 'info');
      onRefresh();
      if (discovery !== null) {
        void scanSystem();
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.services.errControl, 'error');
    } finally {
      setBusyId(null);
    }
  }

  async function handleDiscoveredAction(
    unitName: string,
    action: 'start' | 'stop' | 'restart'
  ) {
    setBusyId(`unit:${unitName}:${action}`);
    try {
      const res = await apiFetch<{
        ok: boolean;
        message: string;
        discovery?: ServiceDiscoveryResponse;
      }>(`/api/services/unit/${encodeURIComponent(unitName)}/${action}`, {
        method: 'POST',
        token,
      });
      onNotify(res.message, 'info');
      if (res.discovery) {
        setDiscovery(res.discovery);
      }
      onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.services.errControl, 'error');
    } finally {
      setBusyId(null);
    }
  }

  async function handleQuickAdd(svc: DiscoveredService) {
    setBusyId(`add:${svc.unitName}`);
    try {
      await apiFetch('/api/services', {
        method: 'POST',
        token,
        body: {
          name: svc.name.slice(0, 60),
          unitName: svc.unitName,
          kind: 'systemd',
          description: svc.description.slice(0, 200),
        },
      });
      onNotify(fmt(dict.services.createdToast, { name: svc.name }), 'info');
      onRefresh();
      void scanSystem();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.services.errCreate, 'error');
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(svc: ServiceRecord) {
    setBusyId(`${svc.id}:delete`);
    try {
      await apiFetch(`/api/services/${svc.id}`, { method: 'DELETE', token });
      onNotify(fmt(dict.services.deletedToast, { name: svc.name }), 'info');
      onRefresh();
      if (discovery !== null) {
        void scanSystem();
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.services.errDelete, 'error');
    } finally {
      setBusyId(null);
    }
  }

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    try {
      await apiFetch('/api/services', {
        method: 'POST',
        token,
        body: {
          name: newName,
          unitName: newUnit,
          kind: newKind,
          port: newPort ? Number(newPort) : undefined,
          description: newDesc,
        },
      });
      onNotify(fmt(dict.services.createdToast, { name: newName }), 'info');
      setNewName('');
      setNewUnit('');
      setNewPort('');
      setNewDesc('');
      setShowAdd(false);
      onRefresh();
      if (discovery !== null) {
        void scanSystem();
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.services.errCreate, 'error');
    } finally {
      setSaving(false);
    }
  }

  const statCards =
    mode === 'discovered' && discovery
      ? [
          {
            label: dict.services.statInstalledTotal,
            value: discovery.summary.total,
            color: 'text-white',
          },
          {
            label: dict.services.statRunning,
            value: discovery.summary.running,
            color: 'text-[#5EEAD4]',
          },
          {
            label: dict.services.statStopped,
            value: discovery.summary.stopped,
            color: 'text-[#94A3B8]',
          },
          {
            label: dict.services.statFailed,
            value: discovery.summary.failed,
            color: 'text-[#F87171]',
          },
        ]
      : [
          {
            label: dict.services.statRunning,
            value: monitoredRunning,
            color: 'text-[#5EEAD4]',
          },
          {
            label: dict.services.statStopped,
            value: monitoredStopped,
            color: 'text-[#94A3B8]',
          },
          {
            label: dict.services.statFailed,
            value: monitoredFailed,
            color: 'text-[#F87171]',
          },
          {
            label: dict.services.statUnavailable,
            value: monitoredUnavailable,
            color: 'text-[#FBBF24]',
          },
        ];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-white">{dict.services.title}</h2>
          <p className="text-sm text-[#8A96A8] mt-0.5">{dict.services.subtitle}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <span className="text-xs text-[#8A96A8] font-mono mr-1">
            {dict.services.initLabel}{' '}
            <span className="text-[#CBD5E1]">{formatInitName(detectedInit, dict)}</span>
          </span>
          <button
            type="button"
            disabled={scanning}
            onClick={() => {
              onRefresh();
              void scanSystem();
            }}
            className="flex items-center gap-2 px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-700/70 text-[#CBD5E1] hover:text-white hover:border-slate-600 disabled:opacity-50 transition-colors whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${scanning ? 'animate-spin' : ''}`} />
            {scanning ? dict.services.scanning : dict.services.scanSystem}
          </button>
          {canControl && (
            <button
              type="button"
              onClick={() => setShowAdd((v) => !v)}
              className="flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] transition-colors whitespace-nowrap"
            >
              {showAdd ? <X className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
              {showAdd ? dict.common.cancel : dict.services.register}
            </button>
          )}
        </div>
      </div>

      {/* Summary strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
        {statCards.map((st) => (
          <div
            key={st.label}
            className="surface-card rounded-2xl px-4 py-3.5 flex flex-col gap-1"
          >
            <span className="text-xs text-[#8A96A8]">{st.label}</span>
            <span className={`text-2xl font-semibold font-mono tabular-nums ${st.color}`}>
              {st.value}
            </span>
          </div>
        ))}
      </div>

      {!systemctlAvailable && (
        <div className="surface-card rounded-2xl px-5 py-3.5 text-xs text-[#E2E8F0] leading-relaxed">
          <span className="font-medium text-[#FBBF24]">{dict.services.containerWarningTitle}</span>{' '}
          <span className="text-[#94A3B8]">{dict.services.containerWarningBody}</span>
        </div>
      )}

      {showAdd && canControl && (
        <form onSubmit={handleCreate} className="surface-card rounded-2xl p-6 space-y-4">
          <h3 className="text-sm font-semibold text-white">{dict.services.newTitle}</h3>
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
            <div>
              <label className="block text-xs text-[#8A96A8] mb-1.5">
                {dict.services.visibleName}
              </label>
              <input
                required
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder={dict.services.visibleNamePlaceholder}
                className="w-full px-3 py-2 text-sm rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
              />
            </div>
            <div>
              <label className="block text-xs text-[#8A96A8] mb-1.5">
                {dict.services.unitLabel}
              </label>
              <input
                required
                list="anodo-discovered-units"
                value={newUnit}
                onChange={(e) => {
                  const val = e.target.value;
                  setNewUnit(val);
                  const match = discoveredList.find((d) => d.unitName === val);
                  if (match) {
                    if (!newName.trim()) setNewName(match.name);
                    if (!newDesc.trim() && match.description) setNewDesc(match.description);
                  }
                }}
                placeholder={dict.services.unitPlaceholder}
                className="w-full px-3 py-2 text-sm font-mono rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
              />
              {discoveredList.length > 0 && (
                <>
                  <datalist id="anodo-discovered-units">
                    {discoveredList.map((d) => (
                      <option key={d.unitName} value={d.unitName}>
                        {d.description || d.name}
                      </option>
                    ))}
                  </datalist>
                  <p className="text-[11px] text-[#64748B] mt-1">{dict.services.unitHint}</p>
                </>
              )}
            </div>
            <div>
              <label className="block text-xs text-[#8A96A8] mb-1.5">
                {dict.services.kindLabel}
              </label>
              <select
                value={newKind}
                onChange={(e) => setNewKind(e.target.value === 'tcp' ? 'tcp' : 'systemd')}
                className="w-full px-3 py-2 text-sm rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
              >
                <option value="systemd">{dict.services.kindSystemd}</option>
                <option value="tcp">{dict.services.kindTcp}</option>
              </select>
            </div>
            <div>
              <label className="block text-xs text-[#8A96A8] mb-1.5">
                {dict.services.portLabel}{' '}
                {newKind === 'tcp' ? dict.services.required : dict.services.optional}
              </label>
              <input
                type="number"
                min={1}
                max={65535}
                required={newKind === 'tcp'}
                value={newPort}
                onChange={(e) => setNewPort(e.target.value)}
                placeholder={dict.services.portPlaceholder}
                className="w-full px-3 py-2 text-sm font-mono tabular-nums rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
              />
            </div>
          </div>
          <div>
            <label className="block text-xs text-[#8A96A8] mb-1.5">
              {dict.common.description}
            </label>
            <input
              value={newDesc}
              onChange={(e) => setNewDesc(e.target.value)}
              placeholder={dict.services.descPlaceholder}
              className="w-full px-3 py-2 text-sm rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
            />
          </div>
          <div className="flex justify-end gap-2.5 pt-2">
            <button
              type="button"
              onClick={() => setShowAdd(false)}
              className="px-4 py-2 text-xs font-medium rounded-lg border border-slate-700/70 text-[#CBD5E1] hover:text-white transition-colors"
            >
              {dict.common.cancel}
            </button>
            <button
              type="submit"
              disabled={saving}
              className="px-4 py-2 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] disabled:opacity-60 transition-colors"
            >
              {saving ? dict.common.saving : dict.services.saveService}
            </button>
          </div>
        </form>
      )}

      {/* Mode Switch + Filters + Search */}
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-1 p-1 rounded-lg bg-[#10151C] border border-slate-800/80">
            <button
              type="button"
              onClick={() => setMode('monitored')}
              className={`px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                mode === 'monitored'
                  ? 'bg-[#1C2432] text-white'
                  : 'text-[#8A96A8] hover:text-[#E6ECF5]'
              }`}
            >
              {fmt(dict.services.modeMonitored, { count: services.length })}
            </button>
            <button
              type="button"
              onClick={() => setMode('discovered')}
              className={`flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                mode === 'discovered'
                  ? 'bg-[#1C2432] text-white'
                  : 'text-[#8A96A8] hover:text-[#E6ECF5]'
              }`}
            >
              <Server className="w-3.5 h-3.5" />
              {discovery
                ? fmt(dict.services.modeDiscovered, { count: discovery.summary.total })
                : dict.services.modeDiscoveredNoCount}
            </button>
          </div>

          <div className="relative w-full sm:w-72">
            <Search className="w-3.5 h-3.5 text-[#64748B] absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={dict.services.filterPlaceholder}
              className="w-full pl-9 pr-3 py-2 text-xs rounded-lg bg-[#10151C] border border-slate-800/80 text-white placeholder:text-[#64748B] focus:outline-none focus:border-[#14B8A6]"
            />
          </div>
        </div>

        {/* Dynamic state filters */}
        <div className="flex flex-wrap items-center gap-1.5">
          {mode === 'monitored'
            ? (
                [
                  { id: 'all', label: fmt(dict.services.tabAll, { count: services.length }) },
                  { id: 'active', label: fmt(dict.services.tabActive, { count: monitoredRunning }) },
                  {
                    id: 'inactive',
                    label: fmt(dict.services.tabInactive, { count: monitoredStopped }),
                  },
                  { id: 'failed', label: fmt(dict.services.tabFailed, { count: monitoredFailed }) },
                  {
                    id: 'unavailable',
                    label: fmt(dict.services.tabUnavailable, { count: monitoredUnavailable }),
                  },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setMonitoredFilter(tab.id)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md border transition-colors whitespace-nowrap ${
                    monitoredFilter === tab.id
                      ? 'bg-[#14B8A6]/12 border-[#14B8A6]/40 text-[#5EEAD4]'
                      : 'border-slate-800/80 bg-[#0D1117]/60 text-[#8A96A8] hover:text-white hover:border-slate-700'
                  }`}
                >
                  {tab.label}
                </button>
              ))
            : (
                [
                  {
                    id: 'all',
                    label: fmt(dict.services.tabAll, { count: discoveredList.length }),
                  },
                  {
                    id: 'active',
                    label: fmt(dict.services.tabActive, {
                      count: discoveredList.filter((s) => s.state === 'active').length,
                    }),
                  },
                  {
                    id: 'inactive',
                    label: fmt(dict.services.tabInactive, {
                      count: discoveredList.filter((s) => s.state === 'inactive').length,
                    }),
                  },
                  {
                    id: 'failed',
                    label: fmt(dict.services.tabFailed, {
                      count: discoveredList.filter(
                        (s) => s.state === 'failed' || s.state === 'degraded'
                      ).length,
                    }),
                  },
                  {
                    id: 'monitored',
                    label: fmt(dict.services.tabMonitored, {
                      count: discoveredList.filter((s) => s.monitored).length,
                    }),
                  },
                  {
                    id: 'unmonitored',
                    label: fmt(dict.services.tabUnmonitored, {
                      count: discoveredList.filter((s) => !s.monitored).length,
                    }),
                  },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setDiscoveredFilter(tab.id)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md border transition-colors whitespace-nowrap ${
                    discoveredFilter === tab.id
                      ? 'bg-[#14B8A6]/12 border-[#14B8A6]/40 text-[#5EEAD4]'
                      : 'border-slate-800/80 bg-[#0D1117]/60 text-[#8A96A8] hover:text-white hover:border-slate-700'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
        </div>
      </div>

      {/* Monitored Table */}
      {mode === 'monitored' && (
        <div className="surface-card rounded-2xl overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-white/[0.08] text-xs text-[#8A96A8] bg-[#0D1117]/60">
                  <th className="text-left font-medium px-5 py-3">{dict.services.colService}</th>
                  <th className="text-left font-medium px-4 py-3">{dict.services.colState}</th>
                  <th className="text-left font-medium px-4 py-3">{dict.services.colBoot}</th>
                  <th className="text-right font-medium px-4 py-3">{dict.services.colPid}</th>
                  <th className="text-right font-medium px-4 py-3">{dict.services.colMemory}</th>
                  <th className="text-right font-medium px-4 py-3">{dict.services.colRestarts}</th>
                  <th className="text-left font-medium px-4 py-3">{dict.services.colLastAction}</th>
                  <th className="text-right font-medium px-5 py-3">{dict.services.colActions}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {filteredMonitored.map((svc) => {
                  const st = stateDisplay(svc.state, dict);
                  const isInstalled = svc.installed !== false && svc.state !== 'unavailable';
                  const boot = bootLabel(svc.enabled, null, dict);
                  const canOperate = canControl && isInstalled && busyId === null;
                  return (
                    <tr key={svc.id} className="hover:bg-[#141A23]/80 transition-colors">
                      <td className="px-5 py-3.5">
                        <div className="font-medium text-white">{svc.name}</div>
                        <div className="text-xs text-[#8A96A8] font-mono mt-0.5">
                          {svc.unitName} · {svc.kind}
                          {svc.port ? ` · :${svc.port}` : ''}
                        </div>
                      </td>
                      <td className="px-4 py-3.5">
                        <div className={`flex items-center gap-1.5 text-xs font-medium ${st.className}`}>
                          <span className={`inline-block w-1.5 h-1.5 rounded-full shrink-0 ${st.dotClass}`} />
                          {st.label}
                        </div>
                        <div className="text-[11px] text-[#7C8BA1] mt-0.5 max-w-[230px] truncate">
                          {svc.stateDetail}
                        </div>
                      </td>
                      <td className="px-4 py-3.5 text-xs">
                        {isInstalled ? (
                          <span className={boot.className}>{boot.text}</span>
                        ) : (
                          <span className="text-[#FBBF24]">{dict.services.notInstalledTag}</span>
                        )}
                      </td>
                      <td className="px-4 py-3.5 text-right font-mono text-xs tabular-nums text-[#CBD5E1]">
                        {svc.pid ?? '—'}
                      </td>
                      <td className="px-4 py-3.5 text-right font-mono text-xs tabular-nums text-[#CBD5E1]">
                        {formatBytes(svc.memoryBytes)}
                      </td>
                      <td className="px-4 py-3.5 text-right font-mono text-xs tabular-nums text-[#CBD5E1]">
                        {svc.restartCount}
                      </td>
                      <td className="px-4 py-3.5 font-mono text-[11px] tabular-nums text-[#8A96A8] whitespace-nowrap">
                        {formatDateTime(svc.lastActionAt, locale)}
                      </td>
                      <td className="px-5 py-3.5">
                        <div className="flex items-center justify-end gap-1.5">
                          <button
                            disabled={!canOperate || svc.state === 'active' || svc.kind === 'tcp'}
                            onClick={() => void handleAction(svc.id, 'start')}
                            title={
                              !isInstalled ? dict.services.actionUnavailableHint : dict.services.start
                            }
                            className="p-2 rounded-lg text-[#94A3B8] hover:text-[#5EEAD4] hover:bg-[#14B8A6]/10 disabled:opacity-30 transition-colors"
                          >
                            <Play className="w-3.5 h-3.5" />
                          </button>
                          <button
                            disabled={!canOperate || svc.kind === 'tcp'}
                            onClick={() => void handleAction(svc.id, 'restart')}
                            title={
                              !isInstalled
                                ? dict.services.actionUnavailableHint
                                : dict.services.restart
                            }
                            className="p-2 rounded-lg text-[#94A3B8] hover:text-white hover:bg-slate-700/40 disabled:opacity-30 transition-colors"
                          >
                            <RotateCw
                              className={`w-3.5 h-3.5 ${
                                busyId === `${svc.id}:restart` ? 'animate-spin' : ''
                              }`}
                            />
                          </button>
                          <button
                            disabled={!canOperate || svc.kind === 'internal' || svc.kind === 'tcp'}
                            onClick={() => void handleAction(svc.id, 'stop')}
                            title={
                              !isInstalled ? dict.services.actionUnavailableHint : dict.services.stop
                            }
                            className="p-2 rounded-lg text-[#94A3B8] hover:text-[#FBBF24] hover:bg-[#F59E0B]/10 disabled:opacity-30 transition-colors"
                          >
                            <Square className="w-3.5 h-3.5" />
                          </button>
                          {svc.kind !== 'internal' && canControl && (
                            <button
                              disabled={busyId !== null}
                              onClick={() => void handleDelete(svc)}
                              title={dict.services.removeFromPanel}
                              className="p-2 rounded-lg text-[#64748B] hover:text-[#F87171] hover:bg-[#EF4444]/10 disabled:opacity-30 transition-colors"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {filteredMonitored.length === 0 && (
                  <tr>
                    <td colSpan={8} className="px-5 py-10 text-center text-xs text-[#8A96A8]">
                      {dict.services.empty}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Discovered System Services Table */}
      {mode === 'discovered' && (
        <div className="surface-card rounded-2xl overflow-hidden">
          <div className="overflow-x-auto">
            {scanning && discovery === null ? (
              <div className="px-5 py-12 text-center text-xs text-[#8A96A8]">
                {dict.services.loadingDiscovered}
              </div>
            ) : (
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-white/[0.08] text-xs text-[#8A96A8] bg-[#0D1117]/60">
                    <th className="text-left font-medium px-5 py-3">{dict.services.colService}</th>
                    <th className="text-left font-medium px-4 py-3">{dict.services.colState}</th>
                    <th className="text-left font-medium px-4 py-3">{dict.services.colBoot}</th>
                    <th className="text-right font-medium px-5 py-3">{dict.services.colActions}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/60">
                  {filteredDiscovered.map((svc) => {
                    const st = stateDisplay(svc.state, dict);
                    const boot = bootLabel(svc.enabled, svc.unitFileState, dict);
                    const busyPrefix = `unit:${svc.unitName}:`;
                    return (
                      <tr key={svc.unitName} className="hover:bg-[#141A23]/80 transition-colors">
                        <td className="px-5 py-3">
                          <div className="font-medium text-white">{svc.unitName}</div>
                          <div className="text-xs text-[#8A96A8] mt-0.5 max-w-md truncate">
                            {svc.description || svc.name}
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          <div className={`flex items-center gap-1.5 text-xs font-medium ${st.className}`}>
                            <span className={`inline-block w-1.5 h-1.5 rounded-full shrink-0 ${st.dotClass}`} />
                            {st.label}
                          </div>
                          <div className="text-[11px] font-mono text-[#7C8BA1] mt-0.5">
                            {svc.subState}
                          </div>
                        </td>
                        <td className={`px-4 py-3 text-xs ${boot.className}`}>{boot.text}</td>
                        <td className="px-5 py-3">
                          <div className="flex items-center justify-end gap-1.5">
                            <button
                              disabled={!canControl || busyId !== null || svc.state === 'active'}
                              onClick={() => void handleDiscoveredAction(svc.unitName, 'start')}
                              title={dict.services.start}
                              className="p-2 rounded-lg text-[#94A3B8] hover:text-[#5EEAD4] hover:bg-[#14B8A6]/10 disabled:opacity-30 transition-colors"
                            >
                              <Play className="w-3.5 h-3.5" />
                            </button>
                            <button
                              disabled={!canControl || busyId !== null}
                              onClick={() => void handleDiscoveredAction(svc.unitName, 'restart')}
                              title={dict.services.restart}
                              className="p-2 rounded-lg text-[#94A3B8] hover:text-white hover:bg-slate-700/40 disabled:opacity-30 transition-colors"
                            >
                              <RotateCw
                                className={`w-3.5 h-3.5 ${
                                  busyId === `${busyPrefix}restart` ? 'animate-spin' : ''
                                }`}
                              />
                            </button>
                            <button
                              disabled={!canControl || busyId !== null || svc.state !== 'active'}
                              onClick={() => void handleDiscoveredAction(svc.unitName, 'stop')}
                              title={dict.services.stop}
                              className="p-2 rounded-lg text-[#94A3B8] hover:text-[#FBBF24] hover:bg-[#F59E0B]/10 disabled:opacity-30 transition-colors"
                            >
                              <Square className="w-3.5 h-3.5" />
                            </button>
                            {canControl &&
                              (svc.monitored ? (
                                <span className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-medium text-[#5EEAD4] whitespace-nowrap">
                                  <Check className="w-3.5 h-3.5" />
                                  {dict.services.alreadyMonitored}
                                </span>
                              ) : (
                                <button
                                  disabled={busyId !== null}
                                  onClick={() => void handleQuickAdd(svc)}
                                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-700/80 text-[#CBD5E1] hover:text-white hover:border-[#14B8A6]/60 disabled:opacity-40 transition-colors whitespace-nowrap"
                                >
                                  <Plus className="w-3.5 h-3.5" />
                                  {dict.services.addToPanel}
                                </button>
                              ))}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                  {filteredDiscovered.length === 0 && (
                    <tr>
                      <td colSpan={4} className="px-5 py-10 text-center text-xs text-[#8A96A8]">
                        {discovery && !discovery.available
                          ? dict.services.emptyDiscovered
                          : dict.services.empty}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

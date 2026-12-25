import React, { useState } from 'react';
import {
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Search,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import type { ServiceRecord } from '../shared/types.ts';
import { apiFetch } from '../lib/api.ts';
import { formatBytes, formatDateTime } from '../lib/format.ts';
import { useI18n } from '../i18n/I18nContext.tsx';
import type { TranslationDict } from '../i18n/translations.ts';

interface ServicesViewProps {
  token: string;
  services: ServiceRecord[];
  systemctlAvailable: boolean;
  canControl: boolean;
  onRefresh: () => void;
  onNotify: (message: string, tone?: 'info' | 'error') => void;
}

function stateDisplay(
  state: ServiceRecord['state'],
  dict: TranslationDict
): { label: string; className: string } {
  switch (state) {
    case 'active':
      return { label: dict.services.stateActive, className: 'text-[#5EEAD4]' };
    case 'inactive':
      return { label: dict.services.stateInactive, className: 'text-[#94A3B8]' };
    case 'failed':
      return { label: dict.services.stateFailed, className: 'text-[#F87171]' };
    case 'degraded':
      return { label: dict.services.stateDegraded, className: 'text-[#FBBF24]' };
    default:
      return { label: dict.services.stateUnavailable, className: 'text-[#FBBF24]' };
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
  const [filter, setFilter] = useState<'all' | 'active' | 'other'>('all');
  const [search, setSearch] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [showAdd, setShowAdd] = useState(false);

  const [newName, setNewName] = useState('');
  const [newUnit, setNewUnit] = useState('');
  const [newKind, setNewKind] = useState<'systemd' | 'tcp'>('systemd');
  const [newPort, setNewPort] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [saving, setSaving] = useState(false);

  const filtered = services.filter((s) => {
    if (filter === 'active' && s.state !== 'active') return false;
    if (filter === 'other' && s.state === 'active') return false;
    if (search.trim()) {
      const q = search.trim().toLowerCase();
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
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.services.errControl, 'error');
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
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.services.errCreate, 'error');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-white">{dict.services.title}</h2>
          <p className="text-sm text-[#8A96A8] mt-0.5">{dict.services.subtitle}</p>
        </div>

        <div className="flex items-center gap-2.5">
          <button
            onClick={onRefresh}
            className="flex items-center gap-2 px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-700/70 text-[#CBD5E1] hover:text-white hover:border-slate-600 transition-colors whitespace-nowrap"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            {dict.common.refresh}
          </button>
          {canControl && (
            <button
              onClick={() => setShowAdd((v) => !v)}
              className="flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] transition-colors whitespace-nowrap"
            >
              {showAdd ? <X className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
              {showAdd ? dict.common.cancel : dict.services.register}
            </button>
          )}
        </div>
      </div>

      {!systemctlAvailable && (
        <div className="surface-card rounded-xl px-5 py-3.5 text-xs text-[#E2E8F0] leading-relaxed">
          <span className="font-medium text-[#FBBF24]">{dict.services.containerWarningTitle}</span>{' '}
          <span className="text-[#94A3B8]">{dict.services.containerWarningBody}</span>
        </div>
      )}

      {showAdd && canControl && (
        <form onSubmit={handleCreate} className="surface-card rounded-xl p-6 space-y-4">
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
                value={newUnit}
                onChange={(e) => setNewUnit(e.target.value)}
                placeholder={dict.services.unitPlaceholder}
                className="w-full px-3 py-2 text-sm font-mono rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
              />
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

      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1 p-1 rounded-lg bg-[#10151C] border border-slate-800/80">
          {(
            [
              { id: 'all', label: fmt(dict.services.tabAll, { count: services.length }) },
              {
                id: 'active',
                label: fmt(dict.services.tabActive, {
                  count: services.filter((s) => s.state === 'active').length,
                }),
              },
              {
                id: 'other',
                label: fmt(dict.services.tabOther, {
                  count: services.filter((s) => s.state !== 'active').length,
                }),
              },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              onClick={() => setFilter(tab.id)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                filter === tab.id
                  ? 'bg-[#1C2432] text-white'
                  : 'text-[#8A96A8] hover:text-[#E6ECF5]'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="relative w-full sm:w-64">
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

      {/* Table */}
      <div className="surface-card rounded-xl overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-slate-800/80 text-xs text-[#8A96A8] bg-[#0D1117]/60">
                <th className="text-left font-medium px-5 py-3">{dict.services.colService}</th>
                <th className="text-left font-medium px-4 py-3">{dict.services.colState}</th>
                <th className="text-right font-medium px-4 py-3">{dict.services.colPid}</th>
                <th className="text-right font-medium px-4 py-3">{dict.services.colMemory}</th>
                <th className="text-right font-medium px-4 py-3">{dict.services.colRestarts}</th>
                <th className="text-left font-medium px-4 py-3">{dict.services.colLastAction}</th>
                <th className="text-right font-medium px-5 py-3">{dict.services.colActions}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {filtered.map((svc) => {
                const st = stateDisplay(svc.state, dict);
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
                      <div className={`text-xs font-medium ${st.className}`}>{st.label}</div>
                      <div className="text-[11px] text-[#7C8BA1] mt-0.5 max-w-[220px] truncate">
                        {svc.stateDetail}
                      </div>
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
                          disabled={!canControl || busyId !== null}
                          onClick={() => void handleAction(svc.id, 'start')}
                          title={dict.services.start}
                          className="p-2 rounded-lg text-[#94A3B8] hover:text-[#5EEAD4] hover:bg-[#14B8A6]/10 disabled:opacity-35 transition-colors"
                        >
                          <Play className="w-3.5 h-3.5" />
                        </button>
                        <button
                          disabled={!canControl || busyId !== null}
                          onClick={() => void handleAction(svc.id, 'restart')}
                          title={dict.services.restart}
                          className="p-2 rounded-lg text-[#94A3B8] hover:text-white hover:bg-slate-700/40 disabled:opacity-35 transition-colors"
                        >
                          <RotateCw
                            className={`w-3.5 h-3.5 ${
                              busyId === `${svc.id}:restart` ? 'animate-spin' : ''
                            }`}
                          />
                        </button>
                        <button
                          disabled={!canControl || svc.kind === 'internal' || busyId !== null}
                          onClick={() => void handleAction(svc.id, 'stop')}
                          title={dict.services.stop}
                          className="p-2 rounded-lg text-[#94A3B8] hover:text-[#FBBF24] hover:bg-[#F59E0B]/10 disabled:opacity-35 transition-colors"
                        >
                          <Square className="w-3.5 h-3.5" />
                        </button>
                        {svc.kind !== 'internal' && canControl && (
                          <button
                            disabled={busyId !== null}
                            onClick={() => void handleDelete(svc)}
                            title={dict.services.removeFromPanel}
                            className="p-2 rounded-lg text-[#64748B] hover:text-[#F87171] hover:bg-[#EF4444]/10 disabled:opacity-35 transition-colors"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
              {filtered.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-5 py-10 text-center text-xs text-[#8A96A8]">
                    {dict.services.empty}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

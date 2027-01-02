import React, { useEffect, useState } from 'react';
import {
  Play,
  Plus,
  RefreshCw,
  RotateCw,
  Settings2,
  Square,
  Terminal,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import type {
  EnvVarEntry,
  FastApiInstance,
  FastApiLogEntry,
  SystemCapabilities,
} from '../../types/index.ts';
import { apiFetch } from '../../services/api.ts';
import { formatBytes, formatTimeShort } from '../../utils/format.ts';
import { useI18n } from '../../i18n/I18nContext.tsx';
import type { TranslationDict } from '../../i18n/translations.ts';

interface FastApiViewProps {
  token: string;
  apps: FastApiInstance[];
  capabilities: SystemCapabilities | null;
  canManage: boolean;
  onRefresh: () => void;
  onNotify: (message: string, tone?: 'info' | 'error') => void;
}

function stateLabel(
  state: FastApiInstance['state'],
  dict: TranslationDict
): { text: string; color: string } {
  switch (state) {
    case 'running':
      return { text: dict.fastapi.stateRunning, color: 'text-[#5EEAD4]' };
    case 'starting':
      return { text: dict.fastapi.stateStarting, color: 'text-[#38BDF8]' };
    case 'provisioning':
      return { text: dict.fastapi.stateProvisioning, color: 'text-[#FBBF24]' };
    case 'error':
      return { text: dict.fastapi.stateError, color: 'text-[#F87171]' };
    default:
      return { text: dict.fastapi.stateStopped, color: 'text-[#94A3B8]' };
  }
}

export function FastApiView({
  token,
  apps,
  capabilities,
  canManage,
  onRefresh,
  onNotify,
}: FastApiViewProps) {
  const { dict, locale, fmt } = useI18n();
  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [selectedLogApp, setSelectedLogApp] = useState<FastApiInstance | null>(null);
  const [logs, setLogs] = useState<FastApiLogEntry[]>([]);
  const [loadingLogs, setLoadingLogs] = useState(false);
  const [extraPackages, setExtraPackages] = useState('fastapi, uvicorn');

  // Form state
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [modulePath, setModulePath] = useState('main:app');
  const [venvName, setVenvName] = useState('.venv');
  const [host, setHost] = useState<'127.0.0.1' | '0.0.0.0'>('127.0.0.1');
  const [port, setPort] = useState('8001');
  const [workers, setWorkers] = useState('1');
  const [description, setDescription] = useState('');
  const [scaffoldSample, setScaffoldSample] = useState(true);
  const [envVars, setEnvVars] = useState<EnvVarEntry[]>([]);

  useEffect(() => {
    if (!selectedLogApp) return;
    let active = true;
    const load = async () => {
      setLoadingLogs(true);
      try {
        const res = await apiFetch<{ logs: FastApiLogEntry[] }>(
          `/api/fastapi/${selectedLogApp.id}/logs`,
          { token }
        );
        if (active) setLogs(res.logs);
      } catch {
        // Ignore transient errors
      } finally {
        if (active) setLoadingLogs(false);
      }
    };
    void load();
    const timer = setInterval(() => void load(), 2500);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [selectedLogApp, token]);

  function openCreate() {
    setEditingId(null);
    setName('');
    setSlug('');
    setModulePath('main:app');
    setVenvName('.venv');
    setHost('127.0.0.1');
    setPort(String(8001 + apps.length));
    setWorkers('1');
    setDescription('');
    setScaffoldSample(true);
    setEnvVars([]);
    setShowForm(true);
  }

  function openEdit(app: FastApiInstance) {
    setEditingId(app.id);
    setName(app.name);
    setSlug(app.slug);
    setModulePath(app.modulePath);
    setVenvName(app.venvName);
    setHost(app.host === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1');
    setPort(String(app.port));
    setWorkers(String(app.workers));
    setDescription(app.description);
    setScaffoldSample(false);
    setEnvVars(app.envVars.map((e) => ({ ...e })));
    setShowForm(true);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusyKey('form');
    try {
      const payload = {
        name,
        slug,
        modulePath,
        venvName,
        host,
        port: Number(port),
        workers: Number(workers),
        description,
        envVars: envVars.filter((v) => v.key.trim().length > 0),
        scaffoldSample,
      };
      if (editingId) {
        await apiFetch(`/api/fastapi/${editingId}`, {
          method: 'PUT',
          token,
          body: payload,
        });
        onNotify(fmt(dict.fastapi.updatedToast, { name }), 'info');
      } else {
        await apiFetch('/api/fastapi', {
          method: 'POST',
          token,
          body: payload,
        });
        onNotify(fmt(dict.fastapi.createdToast, { name }), 'info');
      }
      setShowForm(false);
      onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.fastapi.errSave, 'error');
    } finally {
      setBusyKey(null);
    }
  }

  async function runAction(id: string, action: 'start' | 'stop' | 'restart' | 'delete') {
    setBusyKey(`${id}:${action}`);
    try {
      if (action === 'delete') {
        await apiFetch(`/api/fastapi/${id}`, { method: 'DELETE', token });
        if (selectedLogApp?.id === id) setSelectedLogApp(null);
        onNotify(dict.fastapi.deletedToast, 'info');
      } else {
        const res = await apiFetch<{ message?: string }>(`/api/fastapi/${id}/${action}`, {
          method: 'POST',
          token,
        });
        onNotify(res.message || fmt(dict.fastapi.actionDone, { action }), 'info');
      }
      onRefresh();
    } catch (err) {
      onNotify(
        err instanceof Error ? err.message : fmt(dict.fastapi.errAction, { action }),
        'error'
      );
    } finally {
      setBusyKey(null);
    }
  }

  async function handleProvisionVenv(app: FastApiInstance) {
    setBusyKey(`${app.id}:venv`);
    try {
      const pkgs = extraPackages
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean);
      const res = await apiFetch<{ message: string }>(`/api/fastapi/${app.id}/venv`, {
        method: 'POST',
        token,
        body: { packages: pkgs.length > 0 ? pkgs : ['fastapi', 'uvicorn'] },
      });
      onNotify(res.message, 'info');
      onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.fastapi.errVenv, 'error');
    } finally {
      setBusyKey(null);
    }
  }

  function addEnvRow() {
    setEnvVars((prev) => [...prev, { key: '', value: '', secret: false }]);
  }

  function updateEnvRow(idx: number, patch: Partial<EnvVarEntry>) {
    setEnvVars((prev) => prev.map((row, i) => (i === idx ? { ...row, ...patch } : row)));
  }

  function removeEnvRow(idx: number) {
    setEnvVars((prev) => prev.filter((_, i) => i !== idx));
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-white">{dict.fastapi.title}</h2>
          <p className="text-sm text-[#8A96A8] mt-0.5">{dict.fastapi.subtitle}</p>
        </div>

        <div className="flex items-center gap-2.5">
          <button
            onClick={onRefresh}
            className="flex items-center gap-2 px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-700/70 text-[#CBD5E1] hover:text-white transition-colors whitespace-nowrap"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            {dict.common.refresh}
          </button>
          {canManage && (
            <button
              onClick={showForm ? () => setShowForm(false) : openCreate}
              className="flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] transition-colors whitespace-nowrap"
            >
              {showForm ? <X className="w-3.5 h-3.5" /> : <Plus className="w-3.5 h-3.5" />}
              {showForm ? dict.common.close : dict.fastapi.newBackend}
            </button>
          )}
        </div>
      </div>

      {/* Host Python summary */}
      <div className="surface-card rounded-2xl px-5 py-3.5 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-[#8A96A8]">
        <span>
          {dict.fastapi.pythonInterpreter}{' '}
          <strong className="text-white font-mono">
            {capabilities?.pythonVersion
              ? `Python ${capabilities.pythonVersion}`
              : dict.common.notDetected}
          </strong>
        </span>
        <span aria-hidden="true">·</span>
        <span className="font-mono truncate max-w-md" title={capabilities?.fastapiBaseDir}>
          {dict.fastapi.baseDir} {capabilities?.fastapiBaseDir || './fastapi_apps'}
        </span>
        <span aria-hidden="true">·</span>
        <div className="flex items-center gap-2 ml-auto">
          <label htmlFor="pkg-list" className="text-[#8A96A8]">
            {dict.fastapi.venvPackages}
          </label>
          <input
            id="pkg-list"
            value={extraPackages}
            onChange={(e) => setExtraPackages(e.target.value)}
            className="w-48 px-2.5 py-1 text-xs font-mono rounded bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
          />
        </div>
      </div>

      {/* Create / Edit form */}
      {showForm && canManage && (
        <form onSubmit={handleSubmit} className="surface-card rounded-2xl p-6 space-y-5">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-white">
              {editingId ? dict.fastapi.editTitle : dict.fastapi.createTitle}
            </h3>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
            <div>
              <label className="block text-xs text-[#8A96A8] mb-1.5">
                {dict.fastapi.serviceName}
              </label>
              <input
                required
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  if (!editingId && !slug) {
                    setSlug(
                      e.target.value
                        .toLowerCase()
                        .replace(/[^a-z0-9]+/g, '-')
                        .replace(/^-|-$/g, '')
                    );
                  }
                }}
                placeholder={dict.fastapi.serviceNamePlaceholder}
                className="w-full px-3 py-2 text-sm rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
              />
            </div>

            <div>
              <label className="block text-xs text-[#8A96A8] mb-1.5">
                {dict.fastapi.projectDir}
              </label>
              <input
                required
                disabled={Boolean(editingId)}
                value={slug}
                onChange={(e) => setSlug(e.target.value)}
                placeholder="api-facturacion"
                className="w-full px-3 py-2 text-sm font-mono rounded-lg bg-[#0D1117] border border-slate-700/70 text-white disabled:opacity-50 focus:outline-none focus:border-[#14B8A6]"
              />
            </div>

            <div>
              <label className="block text-xs text-[#8A96A8] mb-1.5">
                {dict.fastapi.modulePath}
              </label>
              <input
                required
                value={modulePath}
                onChange={(e) => setModulePath(e.target.value)}
                placeholder="main:app"
                className="w-full px-3 py-2 text-sm font-mono rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
              />
            </div>

            <div>
              <label className="block text-xs text-[#8A96A8] mb-1.5">
                {dict.fastapi.venvName}
              </label>
              <input
                required
                value={venvName}
                onChange={(e) => setVenvName(e.target.value)}
                placeholder=".venv"
                className="w-full px-3 py-2 text-sm font-mono rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
              />
            </div>

            <div>
              <label className="block text-xs text-[#8A96A8] mb-1.5">
                {dict.fastapi.hostInterface}
              </label>
              <select
                value={host}
                onChange={(e) => setHost(e.target.value === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1')}
                className="w-full px-3 py-2 text-sm font-mono rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
              >
                <option value="127.0.0.1">{dict.fastapi.hostLocal}</option>
                <option value="0.0.0.0">{dict.fastapi.hostAll}</option>
              </select>
            </div>

            <div>
              <label className="block text-xs text-[#8A96A8] mb-1.5">{dict.fastapi.port}</label>
              <input
                required
                type="number"
                min={1024}
                max={65535}
                value={port}
                onChange={(e) => setPort(e.target.value)}
                className="w-full px-3 py-2 text-sm font-mono tabular-nums rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
              />
            </div>

            <div>
              <label className="block text-xs text-[#8A96A8] mb-1.5">{dict.fastapi.workers}</label>
              <input
                required
                type="number"
                min={1}
                max={8}
                value={workers}
                onChange={(e) => setWorkers(e.target.value)}
                className="w-full px-3 py-2 text-sm font-mono tabular-nums rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
              />
            </div>

            <div>
              <label className="block text-xs text-[#8A96A8] mb-1.5">
                {dict.common.description}
              </label>
              <input
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={dict.fastapi.descPlaceholder}
                className="w-full px-3 py-2 text-sm rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
              />
            </div>
          </div>

          {/* Environment variables */}
          <div className="pt-3 border-t border-white/[0.08] space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-[#C7D2E0]">{dict.fastapi.envVars}</span>
              <button
                type="button"
                onClick={addEnvRow}
                className="text-xs text-[#14B8A6] hover:text-[#2DD4BF] transition-colors"
              >
                {dict.fastapi.addVar}
              </button>
            </div>
            {envVars.map((row, idx) => (
              <div key={idx} className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 items-center">
                <input
                  value={row.key}
                  onChange={(e) => updateEnvRow(idx, { key: e.target.value.toUpperCase() })}
                  placeholder="DATABASE_URL"
                  className="sm:col-span-4 px-3 py-2 text-xs font-mono rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
                />
                <input
                  type={row.secret ? 'password' : 'text'}
                  value={row.value}
                  onChange={(e) => updateEnvRow(idx, { value: e.target.value })}
                  placeholder={dict.fastapi.valuePlaceholder}
                  className="sm:col-span-5 px-3 py-2 text-xs font-mono rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
                />
                <label className="sm:col-span-2 flex items-center gap-1.5 text-xs text-[#94A3B8]">
                  <input
                    type="checkbox"
                    checked={row.secret}
                    onChange={(e) => updateEnvRow(idx, { secret: e.target.checked })}
                    className="accent-[#14B8A6]"
                  />
                  {dict.fastapi.hide}
                </label>
                <button
                  type="button"
                  onClick={() => removeEnvRow(idx)}
                  className="sm:col-span-1 p-1.5 text-[#64748B] hover:text-[#F87171] justify-self-end"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>

          {!editingId && (
            <label className="flex items-center gap-2 text-xs text-[#CBD5E1]">
              <input
                type="checkbox"
                checked={scaffoldSample}
                onChange={(e) => setScaffoldSample(e.target.checked)}
                className="accent-[#14B8A6]"
              />
              {dict.fastapi.scaffoldSample}
            </label>
          )}

          <div className="flex justify-end gap-2.5 pt-2">
            <button
              type="button"
              onClick={() => setShowForm(false)}
              className="px-4 py-2 text-xs font-medium rounded-lg border border-slate-700/70 text-[#CBD5E1] hover:text-white transition-colors"
            >
              {dict.common.cancel}
            </button>
            <button
              type="submit"
              disabled={busyKey === 'form'}
              className="px-4 py-2 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] disabled:opacity-60 transition-colors"
            >
              {busyKey === 'form'
                ? dict.common.saving
                : editingId
                  ? dict.common.update
                  : dict.fastapi.createBackend}
            </button>
          </div>
        </form>
      )}

      {/* Apps list */}
      {apps.length === 0 ? (
        <div className="surface-card rounded-2xl p-10 text-center space-y-3">
          <h3 className="text-base font-medium text-white">{dict.fastapi.emptyTitle}</h3>
          <p className="text-xs text-[#8A96A8] max-w-md mx-auto leading-relaxed">
            {dict.fastapi.emptyDesc}
          </p>
          {canManage && (
            <button
              onClick={openCreate}
              className="mt-2 inline-flex items-center gap-2 px-4 py-2 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] transition-colors"
            >
              <Plus className="w-3.5 h-3.5" />
              {dict.fastapi.registerFirst}
            </button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          {apps.map((app) => {
            const st = stateLabel(app.state, dict);
            const busy = busyKey?.startsWith(`${app.id}:`);
            return (
              <div key={app.id} className="surface-card rounded-2xl p-5 flex flex-col gap-4">
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <h3 className="text-base font-semibold text-white truncate">{app.name}</h3>
                      <span className="text-slate-600" aria-hidden="true">·</span>
                      <span className={`text-xs font-medium whitespace-nowrap ${st.color}`}>
                        {st.text}
                      </span>
                    </div>
                    <p className="text-xs font-mono text-[#8A96A8] mt-1">
                      {app.modulePath} · {app.host}:{app.port} · {app.workers} worker(s)
                    </p>
                    {app.description && (
                      <p className="text-xs text-[#94A3B8] mt-1.5">{app.description}</p>
                    )}
                  </div>

                  {canManage && (
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        onClick={() => openEdit(app)}
                        title={dict.fastapi.configure}
                        className="p-2 rounded-lg text-[#94A3B8] hover:text-white hover:bg-slate-800/60 transition-colors"
                      >
                        <Settings2 className="w-4 h-4" />
                      </button>
                      <button
                        disabled={Boolean(busy)}
                        onClick={() => void runAction(app.id, 'delete')}
                        title={dict.common.delete}
                        className="p-2 rounded-lg text-[#64748B] hover:text-[#F87171] hover:bg-[#EF4444]/10 transition-colors"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  )}
                </div>

                {/* Venv & runtime metadata */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-3 border-t border-white/[0.08] text-xs">
                  <div>
                    <div className="text-[#7C8BA1]">{dict.fastapi.venvEnv}</div>
                    <div className="font-mono text-white mt-0.5">{app.venvName}</div>
                  </div>
                  <div>
                    <div className="text-[#7C8BA1]">{dict.fastapi.venvState}</div>
                    <div
                      className={`mt-0.5 font-medium ${
                        app.uvicornReady
                          ? 'text-[#5EEAD4]'
                          : app.pythonReady
                            ? 'text-[#FBBF24]'
                            : 'text-[#94A3B8]'
                      }`}
                    >
                      {app.uvicornReady
                        ? dict.fastapi.venvReady
                        : app.pythonReady
                          ? dict.fastapi.venvNoUvicorn
                          : dict.fastapi.venvMissing}
                    </div>
                  </div>
                  <div>
                    <div className="text-[#7C8BA1]">{dict.fastapi.pidRam}</div>
                    <div className="font-mono tabular-nums text-white mt-0.5">
                      {app.pid ? `${app.pid} · ${formatBytes(app.memoryBytes)}` : '—'}
                    </div>
                  </div>
                  <div>
                    <div className="text-[#7C8BA1]">{dict.fastapi.restarts}</div>
                    <div className="font-mono tabular-nums text-white mt-0.5">
                      {app.restartCount}
                    </div>
                  </div>
                </div>

                {app.lastError && (
                  <p className="text-xs text-[#FCA5A5] bg-[#EF4444]/10 border border-[#EF4444]/20 rounded-lg px-3 py-2 font-mono break-all">
                    {app.lastError}
                  </p>
                )}

                <div className="flex flex-wrap items-center gap-2 pt-2">
                  {canManage && (
                    <>
                      <button
                        disabled={Boolean(busy)}
                        onClick={() => void handleProvisionVenv(app)}
                        className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-700/80 text-[#CBD5E1] hover:text-white hover:border-slate-500 disabled:opacity-40 transition-colors whitespace-nowrap"
                      >
                        <Wrench className="w-3.5 h-3.5" />
                        {busyKey === `${app.id}:venv`
                          ? dict.fastapi.preparingVenv
                          : dict.fastapi.prepareVenv}
                      </button>

                      {app.state !== 'running' ? (
                        <button
                          disabled={Boolean(busy)}
                          onClick={() => void runAction(app.id, 'start')}
                          className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] disabled:opacity-40 transition-colors whitespace-nowrap"
                        >
                          <Play className="w-3.5 h-3.5" />
                          {dict.fastapi.start}
                        </button>
                      ) : (
                        <>
                          <button
                            disabled={Boolean(busy)}
                            onClick={() => void runAction(app.id, 'restart')}
                            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] disabled:opacity-40 transition-colors whitespace-nowrap"
                          >
                            <RotateCw className="w-3.5 h-3.5" />
                            {dict.fastapi.restart}
                          </button>
                          <button
                            disabled={Boolean(busy)}
                            onClick={() => void runAction(app.id, 'stop')}
                            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-[#F59E0B]/40 text-[#FBBF24] hover:bg-[#F59E0B]/10 disabled:opacity-40 transition-colors whitespace-nowrap"
                          >
                            <Square className="w-3.5 h-3.5" />
                            {dict.fastapi.stop}
                          </button>
                        </>
                      )}
                    </>
                  )}

                  <button
                    onClick={() => setSelectedLogApp(app)}
                    className="ml-auto flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg text-[#94A3B8] hover:text-white hover:bg-slate-800/60 transition-colors whitespace-nowrap"
                  >
                    <Terminal className="w-3.5 h-3.5" />
                    {dict.fastapi.viewConsole}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Console Log Drawer */}
      {selectedLogApp && (
        <div className="surface-card rounded-2xl overflow-hidden">
          <div className="px-5 py-3 border-b border-white/[0.08] flex items-center justify-between bg-[#0D1117]/80">
            <div className="flex items-center gap-2 text-xs">
              <Terminal className="w-3.5 h-3.5 text-[#14B8A6]" />
              <span className="font-semibold text-white">{selectedLogApp.name}</span>
              <span className="text-slate-600" aria-hidden="true">·</span>
              <span className="text-[#8A96A8] font-mono">{dict.fastapi.liveOutput}</span>
              {loadingLogs && <span className="text-[#64748B]">{dict.fastapi.updating}</span>}
            </div>
            <button
              onClick={() => setSelectedLogApp(null)}
              className="p-1 text-[#8A96A8] hover:text-white transition-colors"
              aria-label={dict.fastapi.closeConsole}
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="p-4 bg-[#070A0F] font-mono text-xs leading-relaxed max-h-72 overflow-y-auto space-y-1">
            {logs.length === 0 ? (
              <p className="text-[#64748B]">{dict.fastapi.noLogs}</p>
            ) : (
              logs.map((entry, idx) => (
                <div key={idx} className="flex gap-3">
                  <span className="text-[#475569] tabular-nums shrink-0">
                    {formatTimeShort(entry.timestamp, locale)}
                  </span>
                  <span
                    className={
                      entry.stream === 'stderr'
                        ? 'text-[#FCA5A5]'
                        : entry.stream === 'system'
                          ? 'text-[#5EEAD4]'
                          : 'text-[#CBD5E1]'
                    }
                  >
                    {entry.message}
                  </span>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}

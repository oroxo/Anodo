import React, { useEffect, useState } from 'react';
import {
  FolderOpen,
  Lock,
  LockOpen,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import type { EncryptedVault } from '../shared/types.ts';
import { apiFetch } from '../lib/api.ts';
import { formatDateTime } from '../lib/format.ts';
import { useI18n } from '../i18n/I18nContext.tsx';

interface VaultsViewProps {
  token: string;
  canManage: boolean;
  onOpenInFiles: (relativePath: string) => void;
  onNotify: (message: string, tone?: 'info' | 'error') => void;
}

export function VaultsView({
  token,
  canManage,
  onOpenInFiles,
  onNotify,
}: VaultsViewProps) {
  const { dict, locale, fmt } = useI18n();
  const [vaults, setVaults] = useState<EncryptedVault[]>([]);
  const [baseDir, setBaseDir] = useState('');
  const [encfsAvailable, setEncfsAvailable] = useState(false);
  const [fusermountAvailable, setFusermountAvailable] = useState(false);
  const [loading, setLoading] = useState(true);

  const [showCreate, setShowCreate] = useState(false);
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [description, setDescription] = useState('');

  const [unlockTarget, setUnlockTarget] = useState<EncryptedVault | null>(null);
  const [passphrase, setPassphrase] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);

  async function loadVaults() {
    try {
      const res = await apiFetch<{
        vaults: EncryptedVault[];
        baseDir: string;
        encfsAvailable: boolean;
        fusermountAvailable: boolean;
      }>('/api/vaults', { token });
      setVaults(res.vaults);
      setBaseDir(res.baseDir);
      setEncfsAvailable(res.encfsAvailable);
      setFusermountAvailable(res.fusermountAvailable);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.vaults.errLoad, 'error');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadVaults();
  }, [token]);

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    setBusyId('create');
    try {
      const res = await apiFetch<{ vaults: EncryptedVault[] }>('/api/vaults', {
        method: 'POST',
        token,
        body: { name, slug, description, createDirs: true },
      });
      setVaults(res.vaults);
      setName('');
      setSlug('');
      setDescription('');
      setShowCreate(false);
      onNotify(dict.vaults.createdToast, 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.vaults.errCreate, 'error');
    } finally {
      setBusyId(null);
    }
  }

  async function handleUnlock(e: React.FormEvent) {
    e.preventDefault();
    if (!unlockTarget) return;
    setBusyId(`open:${unlockTarget.id}`);
    try {
      const res = await apiFetch<{ message: string; vaults: EncryptedVault[] }>(
        `/api/vaults/${unlockTarget.id}/open`,
        {
          method: 'POST',
          token,
          body: { passphrase },
        }
      );
      setVaults(res.vaults);
      setPassphrase('');
      setUnlockTarget(null);
      onNotify(res.message, 'info');
    } catch (err) {
      setPassphrase('');
      onNotify(err instanceof Error ? err.message : dict.vaults.errOpen, 'error');
    } finally {
      setBusyId(null);
    }
  }

  async function handleClose(vault: EncryptedVault) {
    setBusyId(`close:${vault.id}`);
    try {
      const res = await apiFetch<{ message: string; vaults: EncryptedVault[] }>(
        `/api/vaults/${vault.id}/close`,
        { method: 'POST', token }
      );
      setVaults(res.vaults);
      onNotify(res.message, 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.vaults.errClose, 'error');
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(vault: EncryptedVault) {
    setBusyId(`del:${vault.id}`);
    try {
      const res = await apiFetch<{ vaults: EncryptedVault[] }>(`/api/vaults/${vault.id}`, {
        method: 'DELETE',
        token,
      });
      setVaults(res.vaults);
      onNotify(fmt(dict.vaults.deletedToast, { name: vault.name }), 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.vaults.errDelete, 'error');
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-white">{dict.vaults.title}</h2>
          <p className="text-sm text-[#8A96A8] mt-0.5">{dict.vaults.subtitle}</p>
        </div>

        <div className="flex items-center gap-2">
          <button
            onClick={() => void loadVaults()}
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
              {showCreate ? dict.common.cancel : dict.vaults.newVault}
            </button>
          )}
        </div>
      </div>

      {/* Host capabilities summary */}
      <div className="surface-card rounded-xl px-5 py-3.5 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-[#8A96A8]">
        <span>
          encfs:{' '}
          <strong className={encfsAvailable ? 'text-[#5EEAD4]' : 'text-[#FBBF24]'}>
            {encfsAvailable ? dict.common.available : dict.common.notInstalled}
          </strong>
        </span>
        <span aria-hidden="true">·</span>
        <span>
          fusermount:{' '}
          <strong className={fusermountAvailable ? 'text-[#5EEAD4]' : 'text-[#FBBF24]'}>
            {fusermountAvailable ? dict.common.available : dict.common.notInstalled}
          </strong>
        </span>
        <span aria-hidden="true">·</span>
        <span className="font-mono truncate max-w-md" title={baseDir}>
          {dict.vaults.baseLabel} {baseDir || './baules_cifrados'}
        </span>
      </div>

      {!encfsAvailable && (
        <div className="surface-card rounded-xl px-5 py-3.5 text-xs text-[#94A3B8] leading-relaxed">
          <span className="text-[#FBBF24] font-medium">{dict.vaults.missingDepTitle}</span>{' '}
          {dict.vaults.missingDepBody1} <span className="font-mono text-white">encfs</span>.{' '}
          {dict.vaults.missingDepBody2}{' '}
          <span className="font-mono text-white">sudo bash install.sh</span>{' '}
          {dict.vaults.missingDepBody3}{' '}
          <span className="font-mono text-white">encfs</span> {dict.vaults.missingDepBody4}{' '}
          <span className="font-mono text-white">fuse3</span> {dict.vaults.missingDepBody5}
        </div>
      )}

      {showCreate && canManage && (
        <form onSubmit={handleCreate} className="surface-card rounded-xl p-6 space-y-4">
          <h3 className="text-sm font-semibold text-white">{dict.vaults.createTitle}</h3>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label className="block text-xs text-[#8A96A8] mb-1.5">
                {dict.vaults.nameLabel}
              </label>
              <input
                required
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  if (!slug) {
                    setSlug(
                      e.target.value
                        .toLowerCase()
                        .replace(/[^a-z0-9]+/g, '-')
                        .replace(/^-|-$/g, '')
                    );
                  }
                }}
                placeholder={dict.vaults.namePlaceholder}
                className="w-full px-3 py-2 text-sm rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
              />
            </div>
            <div>
              <label className="block text-xs text-[#8A96A8] mb-1.5">
                {dict.vaults.slugLabel}
              </label>
              <input
                required
                value={slug}
                onChange={(e) => setSlug(e.target.value)}
                placeholder="documentos-fiscales"
                className="w-full px-3 py-2 text-sm font-mono rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
              />
            </div>
            <div>
              <label className="block text-xs text-[#8A96A8] mb-1.5">
                {dict.common.description}
              </label>
              <input
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={dict.vaults.descPlaceholder}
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
              disabled={busyId === 'create'}
              className="px-4 py-2 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] disabled:opacity-60"
            >
              {dict.vaults.saveVault}
            </button>
          </div>
        </form>
      )}

      {unlockTarget && (
        <form onSubmit={handleUnlock} className="surface-card rounded-xl p-6 space-y-4 border-[#14B8A6]/40">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-semibold text-white">
                {fmt(dict.vaults.unlockTitle, { name: unlockTarget.name })}
              </h3>
              <p className="text-xs text-[#8A96A8] mt-0.5">
                {unlockTarget.hasEncfsXml
                  ? dict.vaults.unlockExisting
                  : dict.vaults.unlockNew}
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                setUnlockTarget(null);
                setPassphrase('');
              }}
              className="p-1 text-[#8A96A8] hover:text-white"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="flex flex-wrap gap-3 items-center">
            <input
              type="password"
              required
              autoFocus
              value={passphrase}
              onChange={(e) => setPassphrase(e.target.value)}
              placeholder={dict.vaults.passphrasePlaceholder}
              className="flex-1 min-w-0 w-full sm:w-auto sm:min-w-[240px] px-3.5 py-2 text-sm rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
            />
            <button
              type="submit"
              disabled={busyId === `open:${unlockTarget.id}`}
              className="flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] disabled:opacity-60 whitespace-nowrap"
            >
              <LockOpen className="w-3.5 h-3.5" />
              {busyId === `open:${unlockTarget.id}` ? dict.vaults.opening : dict.vaults.openBtn}
            </button>
          </div>
          <p className="text-[11px] text-[#7C8BA1]">{dict.vaults.passphraseNote}</p>
        </form>
      )}

      {loading ? (
        <div className="surface-card rounded-xl h-44 animate-pulse" />
      ) : vaults.length === 0 ? (
        <div className="surface-card rounded-xl p-10 text-center space-y-2.5">
          <h3 className="text-base font-medium text-white">{dict.vaults.emptyTitle}</h3>
          <p className="text-xs text-[#8A96A8] max-w-md mx-auto">{dict.vaults.emptyDesc}</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          {vaults.map((vault) => (
            <div key={vault.id} className="surface-card rounded-xl p-5 flex flex-col gap-4">
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    {vault.mounted ? (
                      <LockOpen className="w-4 h-4 text-[#5EEAD4] shrink-0" />
                    ) : (
                      <Lock className="w-4 h-4 text-[#94A3B8] shrink-0" />
                    )}
                    <h3 className="text-base font-semibold text-white truncate">{vault.name}</h3>
                    <span className="text-slate-600" aria-hidden="true">·</span>
                    <span
                      className={`text-xs font-medium whitespace-nowrap ${
                        vault.mounted ? 'text-[#5EEAD4]' : 'text-[#94A3B8]'
                      }`}
                    >
                      {vault.mounted ? dict.vaults.stateOpen : dict.vaults.stateClosed}
                    </span>
                  </div>
                  {vault.description && (
                    <p className="text-xs text-[#94A3B8] mt-1">{vault.description}</p>
                  )}
                </div>

                {canManage && (
                  <button
                    disabled={busyId === `del:${vault.id}`}
                    onClick={() => void handleDelete(vault)}
                    title={dict.vaults.removeRecord}
                    className="p-2 rounded-lg text-[#64748B] hover:text-[#F87171] hover:bg-[#EF4444]/10 transition-colors"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-3 border-t border-slate-800/70 text-xs">
                <div className="min-w-0">
                  <div className="text-[#7C8BA1]">{dict.vaults.cipherData}</div>
                  <div className="font-mono text-[#CBD5E1] truncate mt-0.5" title={vault.cipherDir}>
                    {vault.slug}.enc
                  </div>
                </div>
                <div className="min-w-0">
                  <div className="text-[#7C8BA1]">{dict.vaults.encfsState}</div>
                  <div className="text-white mt-0.5">
                    {vault.hasEncfsXml ? dict.vaults.initialized : dict.vaults.pendingInit}
                  </div>
                </div>
                <div className="min-w-0">
                  <div className="text-[#7C8BA1]">{dict.vaults.exclusiveOwner}</div>
                  <div className="font-mono text-[#5EEAD4] truncate mt-0.5">
                    {vault.ownerUsername}
                  </div>
                </div>
                <div>
                  <div className="text-[#7C8BA1]">{dict.vaults.lastOpened}</div>
                  <div className="font-mono text-[11px] tabular-nums text-[#8A96A8] mt-0.5">
                    {formatDateTime(vault.lastOpenedAt, locale)}
                  </div>
                </div>
                <div className="sm:col-span-2">
                  <div className="text-[#7C8BA1]">{dict.vaults.lastClosed}</div>
                  <div className="font-mono text-[11px] tabular-nums text-[#8A96A8] mt-0.5">
                    {formatDateTime(vault.lastClosedAt, locale)}
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-1">
                {canManage && !vault.mounted && (
                  <button
                    onClick={() => {
                      setUnlockTarget(vault);
                      setPassphrase('');
                    }}
                    className="flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] transition-colors whitespace-nowrap"
                  >
                    <LockOpen className="w-3.5 h-3.5" />
                    {dict.vaults.openBtn}
                  </button>
                )}
                {canManage && vault.mounted && (
                  <button
                    disabled={busyId === `close:${vault.id}`}
                    onClick={() => void handleClose(vault)}
                    className="flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium rounded-lg border border-[#F59E0B]/40 text-[#FBBF24] hover:bg-[#F59E0B]/10 transition-colors whitespace-nowrap"
                  >
                    <Lock className="w-3.5 h-3.5" />
                    {dict.vaults.closeBtn}
                  </button>
                )}
                {vault.mounted && vault.relativeMountPath && (
                  <button
                    onClick={() => onOpenInFiles(vault.relativeMountPath!)}
                    className="ml-auto flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg text-[#94A3B8] hover:text-white hover:bg-slate-800/60 transition-colors whitespace-nowrap"
                  >
                    <FolderOpen className="w-3.5 h-3.5" />
                    {dict.vaults.exploreFiles}
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

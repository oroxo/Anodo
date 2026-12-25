import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  FolderOpen,
  FolderPlus,
  FolderSearch,
  Link2,
  Lock,
  LockOpen,
  Plus,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import type { EncryptedVault, UserFilePrefs } from '../shared/types.ts';
import { apiFetch } from '../lib/api.ts';
import { formatDateTime } from '../lib/format.ts';
import { useI18n } from '../i18n/I18nContext.tsx';
import { FolderPickerModal } from './FolderPickerModal.tsx';

type VaultCreateMode = 'create' | 'existing';

function slugifyVaultName(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
}

function getBaseName(p: string): string {
  const clean = p.replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function getParentDir(p: string): string {
  const clean = p.replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  if (idx <= 0) return '/';
  return clean.slice(0, idx);
}

function joinPosixPath(parent: string, child: string): string {
  const base = parent.endsWith('/') ? parent : `${parent}/`;
  return `${base}${child.replace(/^\/+/, '')}`;
}

function formatShortPath(fullPath: string): string {
  const parts = fullPath.split('/').filter(Boolean);
  if (parts.length <= 2) return fullPath;
  return `…/${parts.slice(-2).join('/')}`;
}

interface VaultsViewProps {
  token: string;
  canManage: boolean;
  canManageFiles: boolean;
  filePrefs: UserFilePrefs;
  onUpdateFilePrefs: (next: Partial<UserFilePrefs>) => void;
  onOpenInFiles: (targetPath: string) => void;
  onNotify: (message: string, tone?: 'info' | 'error') => void;
}

export function VaultsView({
  token,
  canManage,
  canManageFiles,
  filePrefs,
  onUpdateFilePrefs,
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
  const [mode, setMode] = useState<VaultCreateMode>('create');
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [slugTouched, setSlugTouched] = useState(false);
  const [description, setDescription] = useState('');
  const [cipherDir, setCipherDir] = useState('');
  const [mountDir, setMountDir] = useState('');
  const [initPassphrase, setInitPassphrase] = useState('');
  const [confirmPassphrase, setConfirmPassphrase] = useState('');
  const [cipherHasXml, setCipherHasXml] = useState<boolean | null>(null);
  const [pickerTarget, setPickerTarget] = useState<null | 'cipher' | 'mount'>(null);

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

  function resetCreateForm() {
    setName('');
    setSlug('');
    setSlugTouched(false);
    setDescription('');
    setCipherDir('');
    setMountDir('');
    setInitPassphrase('');
    setConfirmPassphrase('');
    setCipherHasXml(null);
    setPickerTarget(null);
  }

  function handlePickerSelect(selectedPath: string, info: { hasEncfsXml: boolean }) {
    if (pickerTarget === 'cipher') {
      setCipherHasXml(info.hasEncfsXml);
      const baseName = getBaseName(selectedPath);
      const parent = getParentDir(selectedPath);
      const stripped = baseName.replace(/\.enc$/i, '');

      if (mode === 'existing') {
        setCipherDir(selectedPath);
        if (!name.trim() && stripped) {
          setName(stripped.replace(/[-_]+/g, ' '));
        }
        if (!slug.trim() && stripped) {
          setSlug(slugifyVaultName(stripped));
          setSlugTouched(true);
        }
        if (!mountDir.trim() && baseName) {
          const suggestedMountName = /\.enc$/i.test(baseName)
            ? stripped
            : `${baseName}-montaje`;
          setMountDir(joinPosixPath(parent, suggestedMountName));
        }
      } else {
        if (info.hasEncfsXml) {
          setCipherDir(selectedPath);
        } else {
          const activeSlug = slug.trim();
          const shouldAppend =
            Boolean(activeSlug) &&
            baseName !== activeSlug &&
            baseName !== `${activeSlug}.enc`;
          const nextCipher = shouldAppend
            ? joinPosixPath(selectedPath, `${activeSlug}.enc`)
            : selectedPath;
          setCipherDir(nextCipher);
          if (!mountDir.trim()) {
            const mountTarget = shouldAppend
              ? joinPosixPath(selectedPath, activeSlug)
              : joinPosixPath(
                  parent,
                  /\.enc$/i.test(baseName) ? stripped : `${baseName}-montaje`
                );
            setMountDir(mountTarget);
          }
        }
      }
    } else if (pickerTarget === 'mount') {
      const activeSlug = slug.trim();
      const baseName = getBaseName(selectedPath);
      if (
        mode === 'create' &&
        activeSlug &&
        cipherDir.trim() &&
        getParentDir(cipherDir.trim()) === selectedPath &&
        baseName !== activeSlug
      ) {
        setMountDir(joinPosixPath(selectedPath, activeSlug));
      } else {
        setMountDir(selectedPath);
      }
    }
  }

  async function handleCreate(e: React.FormEvent) {
    e.preventDefault();
    if (mode === 'create' && (initPassphrase || confirmPassphrase)) {
      if (initPassphrase.length < 4) {
        onNotify(dict.vaults.passphraseTooShort, 'error');
        return;
      }
      if (initPassphrase !== confirmPassphrase) {
        onNotify(dict.vaults.passphraseMismatch, 'error');
        return;
      }
    }
    setBusyId('create');
    try {
      const res = await apiFetch<{ vaults: EncryptedVault[]; message?: string }>('/api/vaults', {
        method: 'POST',
        token,
        body: {
          name,
          slug,
          description,
          mode,
          cipherDir: cipherDir.trim() || undefined,
          mountDir: mountDir.trim() || undefined,
          passphrase: mode === 'create' && initPassphrase ? initPassphrase : undefined,
          createDirs: true,
        },
      });
      setVaults(res.vaults);
      resetCreateForm();
      setShowCreate(false);
      onNotify(res.message || dict.vaults.createdToast, 'info');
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
        <form onSubmit={handleCreate} className="surface-card rounded-xl p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="text-sm font-semibold text-white">{dict.vaults.createTitle}</h3>

            <div className="flex items-center p-0.5 rounded-lg bg-[#0D1117] border border-slate-800">
              <button
                type="button"
                onClick={() => {
                  setMode('create');
                  setCipherHasXml(null);
                }}
                className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  mode === 'create'
                    ? 'bg-[#14B8A6]/15 text-[#5EEAD4]'
                    : 'text-[#8A96A8] hover:text-white'
                }`}
              >
                <FolderPlus className="w-3.5 h-3.5" />
                {dict.vaults.modeCreate}
              </button>
              <button
                type="button"
                onClick={() => {
                  setMode('existing');
                  setInitPassphrase('');
                  setConfirmPassphrase('');
                }}
                className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  mode === 'existing'
                    ? 'bg-[#14B8A6]/15 text-[#5EEAD4]'
                    : 'text-[#8A96A8] hover:text-white'
                }`}
              >
                <Link2 className="w-3.5 h-3.5" />
                {dict.vaults.modeExisting}
              </button>
            </div>
          </div>

          <p className="text-xs text-[#8A96A8]">
            {mode === 'create' ? dict.vaults.createNewHint : dict.vaults.existingHint}
          </p>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label className="block text-xs text-[#8A96A8] mb-1.5">
                {dict.vaults.nameLabel}
              </label>
              <input
                required
                value={name}
                onChange={(e) => {
                  const next = e.target.value;
                  setName(next);
                  if (!slugTouched) {
                    setSlug(slugifyVaultName(next));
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
                onChange={(e) => {
                  setSlugTouched(true);
                  setSlug(e.target.value);
                }}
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

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs text-[#8A96A8] mb-1.5">
                {dict.vaults.cipherDirLabel}
              </label>
              <div className="flex items-center gap-2">
                <input
                  value={cipherDir}
                  onChange={(e) => {
                    setCipherDir(e.target.value);
                    setCipherHasXml(null);
                  }}
                  placeholder={dict.vaults.cipherDirPlaceholder}
                  spellCheck={false}
                  className="flex-1 min-w-0 px-3 py-2 text-xs font-mono rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
                />
                <button
                  type="button"
                  onClick={() => setPickerTarget('cipher')}
                  className="flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-700/80 text-[#CBD5E1] hover:text-white hover:border-[#14B8A6]/60 transition-colors whitespace-nowrap shrink-0"
                >
                  <FolderSearch className="w-3.5 h-3.5 text-[#14B8A6]" />
                  {dict.vaults.browseBtn}
                </button>
              </div>
            </div>

            <div>
              <label className="block text-xs text-[#8A96A8] mb-1.5">
                {dict.vaults.mountDirLabel}
              </label>
              <div className="flex items-center gap-2">
                <input
                  value={mountDir}
                  onChange={(e) => setMountDir(e.target.value)}
                  placeholder={dict.vaults.mountDirPlaceholder}
                  spellCheck={false}
                  className="flex-1 min-w-0 px-3 py-2 text-xs font-mono rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
                />
                <button
                  type="button"
                  onClick={() => setPickerTarget('mount')}
                  className="flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-700/80 text-[#CBD5E1] hover:text-white hover:border-[#14B8A6]/60 transition-colors whitespace-nowrap shrink-0"
                >
                  <FolderSearch className="w-3.5 h-3.5 text-[#14B8A6]" />
                  {dict.vaults.browseBtn}
                </button>
              </div>
            </div>
          </div>

          {mode === 'create' && cipherHasXml === true && (
            <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5 rounded-lg bg-[#14B8A6]/10 border border-[#14B8A6]/30 text-xs text-[#5EEAD4]">
              <span className="flex items-center gap-2">
                <Lock className="w-3.5 h-3.5 shrink-0" />
                {dict.vaults.pickerEncfsDetected}
              </span>
              <button
                type="button"
                onClick={() => setMode('existing')}
                className="font-medium underline underline-offset-2 hover:text-white whitespace-nowrap"
              >
                {dict.vaults.switchToExisting}
              </button>
            </div>
          )}

          {mode === 'existing' && cipherHasXml === false && cipherDir.trim() && (
            <div className="flex items-start gap-2 px-3.5 py-2.5 rounded-lg bg-[#F59E0B]/10 border border-[#F59E0B]/30 text-xs text-[#FCD34D]">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span>{dict.vaults.existingNoXmlWarning}</span>
            </div>
          )}

          {mode === 'create' && (
            <div className="pt-3 border-t border-slate-800/70 space-y-3">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs text-[#8A96A8] mb-1.5">
                    {dict.vaults.initPassphraseLabel}
                  </label>
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={initPassphrase}
                    onChange={(e) => setInitPassphrase(e.target.value)}
                    placeholder={dict.vaults.initPassphrasePlaceholder}
                    className="w-full px-3 py-2 text-sm rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
                  />
                </div>
                <div>
                  <label className="block text-xs text-[#8A96A8] mb-1.5">
                    {dict.vaults.confirmPassphraseLabel}
                  </label>
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={confirmPassphrase}
                    onChange={(e) => setConfirmPassphrase(e.target.value)}
                    placeholder={dict.vaults.confirmPassphrasePlaceholder}
                    className="w-full px-3 py-2 text-sm rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
                  />
                </div>
              </div>
              <p className="text-[11px] text-[#7C8BA1]">{dict.vaults.passphraseOptionalHint}</p>
            </div>
          )}

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => {
                resetCreateForm();
                setShowCreate(false);
              }}
              className="px-4 py-2 text-xs font-medium rounded-lg border border-slate-700/70 text-[#CBD5E1] hover:text-white"
            >
              {dict.common.cancel}
            </button>
            <button
              type="submit"
              disabled={busyId === 'create'}
              className="px-4 py-2 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] disabled:opacity-60"
            >
              {busyId === 'create'
                ? dict.common.saving
                : mode === 'create'
                  ? dict.vaults.createVaultSubmit
                  : dict.vaults.linkVaultSubmit}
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
                    {formatShortPath(vault.cipherDir)}
                  </div>
                </div>
                <div className="min-w-0">
                  <div className="text-[#7C8BA1]">{dict.vaults.mountData}</div>
                  <div className="font-mono text-[#CBD5E1] truncate mt-0.5" title={vault.mountDir}>
                    {formatShortPath(vault.mountDir)}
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
                <div>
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
                {vault.mounted && (
                  <button
                    onClick={() => onOpenInFiles(vault.mountDir || vault.relativeMountPath || '')}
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

      <FolderPickerModal
        open={pickerTarget !== null}
        title={
          pickerTarget === 'mount'
            ? dict.vaults.pickerMountTitle
            : dict.vaults.pickerCipherTitle
        }
        token={token}
        initialPath={
          pickerTarget === 'mount'
            ? mountDir.trim()
              ? getParentDir(mountDir.trim())
              : baseDir
            : cipherDir.trim()
              ? getParentDir(cipherDir.trim())
              : baseDir
        }
        vaultBaseDir={baseDir}
        canCreateFolder={canManageFiles}
        filePrefs={filePrefs}
        onUpdateFilePrefs={onUpdateFilePrefs}
        onSelect={handlePickerSelect}
        onClose={() => setPickerTarget(null)}
      />
    </div>
  );
}

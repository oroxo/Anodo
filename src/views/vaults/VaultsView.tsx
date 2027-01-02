import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArchiveRestore,
  Clock,
  Download,
  FolderOpen,
  FolderPlus,
  FolderSearch,
  KeyRound,
  Link2,
  Lock,
  LockOpen,
  Plus,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type {
  EncryptedVault,
  KeyfileDownload,
  UserFilePrefs,
  VaultBackup,
  VaultBackupProgress,
  VaultEngine,
  VaultMountBlocker,
} from '../../types/index.ts';
import { ApiError, apiFetch } from '../../services/api.ts';
import { formatBytes, formatDateTime } from '../../utils/format.ts';
import { useI18n } from '../../i18n/I18nContext.tsx';
import { FolderPickerModal } from '../../components/FolderPickerModal.tsx';

type VaultCreateMode = 'create' | 'existing';
type UnlockMethod = 'password' | 'keyfile' | 'reset';
type ResetAuthMethod = 'password' | 'keyfile';

const MIN_PW_LEN = 10;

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

function formatCountdown(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, '0')}`;
}

function triggerKeyfileDownload(kf: KeyfileDownload) {
  const blob = new Blob([kf.content], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = kf.filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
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
  const [gocryptfsAvailable, setGocryptfsAvailable] = useState(false);
  const [fusermountAvailable, setFusermountAvailable] = useState(false);
  const [loading, setLoading] = useState(true);

  const [showCreate, setShowCreate] = useState(false);
  const [mode, setMode] = useState<VaultCreateMode>('create');
  const [engine, setEngine] = useState<VaultEngine>('gocryptfs');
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
  const [unlockMethod, setUnlockMethod] = useState<UnlockMethod>('password');
  const [resetAuthMethod, setResetAuthMethod] = useState<ResetAuthMethod>('keyfile');
  const [passphrase, setPassphrase] = useState('');
  const [resetCurrentPw, setResetCurrentPw] = useState('');
  const [keyfileContent, setKeyfileContent] = useState('');
  const [keyfileName, setKeyfileName] = useState('');
  const [resetNewPw, setResetNewPw] = useState('');
  const [resetConfirmPw, setResetConfirmPw] = useState('');

  const [regenTarget, setRegenTarget] = useState<EncryptedVault | null>(null);
  const [regenPassword, setRegenPassword] = useState('');

  const [changePwTarget, setChangePwTarget] = useState<EncryptedVault | null>(null);
  const [changePwMethod, setChangePwMethod] = useState<ResetAuthMethod>('password');
  const [changePwCurrent, setChangePwCurrent] = useState('');
  const [changePwKeyfile, setChangePwKeyfile] = useState('');
  const [changePwKeyfileName, setChangePwKeyfileName] = useState('');
  const [changePwNew, setChangePwNew] = useState('');
  const [changePwConfirm, setChangePwConfirm] = useState('');

  const [convertTarget, setConvertTarget] = useState<EncryptedVault | null>(null);
  const [convertCurrentPw, setConvertCurrentPw] = useState('');
  const [convertNewPw, setConvertNewPw] = useState('');
  const [convertConfirmPw, setConvertConfirmPw] = useState('');
  const [convertEngine, setConvertEngine] = useState<VaultEngine>('gocryptfs');

  const [backupTarget, setBackupTarget] = useState<EncryptedVault | null>(null);
  const [backups, setBackups] = useState<VaultBackup[]>([]);
  const [backupsLoading, setBackupsLoading] = useState(false);
  const [confirmRestoreId, setConfirmRestoreId] = useState<string | null>(null);
  const [backupProgressByVault, setBackupProgressByVault] = useState<
    Record<string, VaultBackupProgress>
  >({});

  const [createAutoLockEnabled, setCreateAutoLockEnabled] = useState(true);
  const [createAutoLockMinutes, setCreateAutoLockMinutes] = useState('10');

  const [settingsTarget, setSettingsTarget] = useState<EncryptedVault | null>(null);
  const [editAutoLockEnabled, setEditAutoLockEnabled] = useState(true);
  const [editAutoLockMinutes, setEditAutoLockMinutes] = useState('10');

  const [generatedKeyfile, setGeneratedKeyfile] = useState<KeyfileDownload | null>(null);
  const [busyUnmountModal, setBusyUnmountModal] = useState<{
    vault: EncryptedVault;
    message: string;
    blockers: VaultMountBlocker[];
    canKillExternal: boolean;
    releasedAnodoCount: number;
    permissionDenied: boolean;
  } | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  async function loadVaults() {
    try {
      const res = await apiFetch<{
        vaults: EncryptedVault[];
        baseDir: string;
        encfsAvailable: boolean;
        gocryptfsAvailable?: boolean;
        fusermountAvailable: boolean;
      }>('/api/vaults', { token });
      setVaults(res.vaults);
      setBaseDir(res.baseDir);
      setEncfsAvailable(res.encfsAvailable);
      const gcAvail = Boolean(res.gocryptfsAvailable);
      setGocryptfsAvailable(gcAvail);
      setFusermountAvailable(res.fusermountAvailable);
      setEngine((prev) => (prev === 'gocryptfs' && !gcAvail && res.encfsAvailable ? 'encfs' : prev));
      setBackupProgressByVault((prev) => {
        const next = { ...prev };
        for (const v of res.vaults) {
          if (v.backupProgress && v.backupProgress.active) {
            next[v.id] = v.backupProgress;
          }
        }
        return next;
      });
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.vaults.errLoad, 'error');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadVaults();
    const timer = window.setInterval(() => {
      void loadVaults();
    }, 30000);
    return () => window.clearInterval(timer);
  }, [token]);

  const activeBackupIdsKey = Object.values(backupProgressByVault)
    .filter((p) => p.active)
    .map((p) => p.vaultId)
    .sort()
    .join(',');

  useEffect(() => {
    if (!activeBackupIdsKey) return;
    const ids = activeBackupIdsKey.split(',');
    let cancelled = false;
    const poll = async () => {
      for (const vid of ids) {
        try {
          const res = await apiFetch<{ progress: VaultBackupProgress | null }>(
            `/api/vaults/${vid}/backups/progress`,
            { token }
          );
          if (cancelled || !res.progress) continue;
          const prog = res.progress;
          setBackupProgressByVault((prev) => ({ ...prev, [vid]: prog }));
          if (!prog.active) {
            if (prog.phase === 'done') {
              onNotify(dict.vaults.backupCreatedToast, 'info');
            } else if (prog.phase === 'error') {
              onNotify(
                fmt(dict.vaults.backupFailedToast, { error: prog.error || 'Error' }),
                'error'
              );
            }
            void loadVaults();
            if (backupTarget?.id === vid) {
              try {
                const listRes = await apiFetch<{ backups: VaultBackup[] }>(
                  `/api/vaults/${vid}/backups`,
                  { token }
                );
                if (!cancelled) setBackups(listRes.backups);
              } catch {
                // ignore refresh failure
              }
            }
          }
        } catch {
          // keep polling next tick
        }
      }
    };
    const timer = window.setInterval(() => {
      void poll();
    }, 800);
    void poll();
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeBackupIdsKey, token, backupTarget?.id]);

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
    setCreateAutoLockEnabled(true);
    setCreateAutoLockMinutes('10');
  }

  function resetUnlockForm() {
    setUnlockTarget(null);
    setUnlockMethod('password');
    setResetAuthMethod('keyfile');
    setPassphrase('');
    setResetCurrentPw('');
    setKeyfileContent('');
    setKeyfileName('');
    setResetNewPw('');
    setResetConfirmPw('');
  }

  function resetChangePasswordForm() {
    setChangePwTarget(null);
    setChangePwMethod('password');
    setChangePwCurrent('');
    setChangePwKeyfile('');
    setChangePwKeyfileName('');
    setChangePwNew('');
    setChangePwConfirm('');
  }

  async function handleReadKeyfile(file: File | null) {
    if (!file) return;
    if (file.size > 16 * 1024) {
      onNotify('Key file too large (max 16 KB).', 'error');
      return;
    }
    const text = await file.text();
    setKeyfileContent(text);
    setKeyfileName(file.name);
  }

  async function handleReadChangePwKeyfile(file: File | null) {
    if (!file) return;
    if (file.size > 16 * 1024) {
      onNotify('Key file too large (max 16 KB).', 'error');
      return;
    }
    const text = await file.text();
    setChangePwKeyfile(text);
    setChangePwKeyfileName(file.name);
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
    if (mode === 'create') {
      if (initPassphrase.length < MIN_PW_LEN) {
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
      const res = await apiFetch<{
        vaults: EncryptedVault[];
        keyfileDownload?: KeyfileDownload | null;
        message?: string;
      }>('/api/vaults', {
        method: 'POST',
        token,
        body: {
          name,
          slug,
          description,
          mode,
          engine: mode === 'create' ? engine : undefined,
          cipherDir: cipherDir.trim() || undefined,
          mountDir: mountDir.trim() || undefined,
          passphrase: mode === 'create' ? initPassphrase : undefined,
          autoLockMinutes: createAutoLockEnabled
            ? Math.max(1, Math.min(1440, parseInt(createAutoLockMinutes, 10) || 10))
            : 0,
          createDirs: true,
        },
      });
      setVaults(res.vaults);
      resetCreateForm();
      setShowCreate(false);
      if (res.keyfileDownload) {
        setGeneratedKeyfile(res.keyfileDownload);
      }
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
      if (unlockMethod === 'reset') {
        if (resetAuthMethod === 'keyfile' && !keyfileContent.trim()) {
          onNotify(dict.vaults.keyfileRequired, 'error');
          setBusyId(null);
          return;
        }
        if (resetAuthMethod === 'password' && !resetCurrentPw) {
          onNotify(dict.vaults.passphrasePlaceholder, 'error');
          setBusyId(null);
          return;
        }
        if (resetNewPw.length < MIN_PW_LEN) {
          onNotify(dict.vaults.passphraseTooShort, 'error');
          setBusyId(null);
          return;
        }
        if (resetNewPw !== resetConfirmPw) {
          onNotify(dict.vaults.passphraseMismatch, 'error');
          setBusyId(null);
          return;
        }
        const res = await apiFetch<{ message: string; vaults: EncryptedVault[] }>(
          `/api/vaults/${unlockTarget.id}/reset-password`,
          {
            method: 'POST',
            token,
            body:
              resetAuthMethod === 'keyfile'
                ? { keyfileContent, newPassword: resetNewPw }
                : { currentPassword: resetCurrentPw, newPassword: resetNewPw },
          }
        );
        setVaults(res.vaults);
        resetUnlockForm();
        onNotify(res.message || dict.vaults.resetPasswordSuccess, 'info');
        return;
      }

      if (unlockMethod === 'keyfile' && !keyfileContent.trim()) {
        onNotify(dict.vaults.keyfileRequired, 'error');
        setBusyId(null);
        return;
      }

      const res = await apiFetch<{ message: string; vaults: EncryptedVault[] }>(
        `/api/vaults/${unlockTarget.id}/open`,
        {
          method: 'POST',
          token,
          body:
            unlockMethod === 'keyfile'
              ? { keyfileContent }
              : { passphrase },
        }
      );
      setVaults(res.vaults);
      resetUnlockForm();
      onNotify(res.message, 'info');
    } catch (err) {
      setPassphrase('');
      onNotify(err instanceof Error ? err.message : dict.vaults.errOpen, 'error');
    } finally {
      setBusyId(null);
    }
  }

  async function handleDownloadKeyfile(vault: EncryptedVault) {
    setBusyId(`kf-dl:${vault.id}`);
    try {
      const res = await apiFetch<{ keyfileDownload: KeyfileDownload }>(
        `/api/vaults/${vault.id}/keyfile/download`,
        { method: 'POST', token }
      );
      if (res.keyfileDownload) {
        setGeneratedKeyfile(res.keyfileDownload);
        triggerKeyfileDownload(res.keyfileDownload);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.vaults.errOpen, 'error');
      setRegenTarget(vault);
      setRegenPassword('');
    } finally {
      setBusyId(null);
    }
  }

  async function handleRegenerateKeyfile(e: React.FormEvent) {
    e.preventDefault();
    if (!regenTarget) return;
    setBusyId(`kf-regen:${regenTarget.id}`);
    try {
      const res = await apiFetch<{
        message: string;
        vaults: EncryptedVault[];
        keyfileDownload: KeyfileDownload;
      }>(`/api/vaults/${regenTarget.id}/keyfile/regenerate`, {
        method: 'POST',
        token,
        body: { currentPassword: regenPassword },
      });
      setVaults(res.vaults);
      setRegenTarget(null);
      setRegenPassword('');
      if (res.keyfileDownload) {
        setGeneratedKeyfile(res.keyfileDownload);
      }
      onNotify(res.message || dict.vaults.regenerateKeyfileSuccess, 'info');
    } catch (err) {
      setRegenPassword('');
      onNotify(err instanceof Error ? err.message : dict.vaults.errOpen, 'error');
    } finally {
      setBusyId(null);
    }
  }

  async function handleChangePassword(e: React.FormEvent) {
    e.preventDefault();
    if (!changePwTarget) return;
    if (changePwMethod === 'keyfile' && !changePwKeyfile.trim()) {
      onNotify(dict.vaults.keyfileRequired, 'error');
      return;
    }
    if (changePwMethod === 'password' && !changePwCurrent) {
      onNotify(dict.vaults.passphrasePlaceholder, 'error');
      return;
    }
    if (changePwNew.length < MIN_PW_LEN) {
      onNotify(dict.vaults.passphraseTooShort, 'error');
      return;
    }
    if (changePwNew !== changePwConfirm) {
      onNotify(dict.vaults.passphraseMismatch, 'error');
      return;
    }
    setBusyId(`chpw:${changePwTarget.id}`);
    try {
      const res = await apiFetch<{ message: string; vaults: EncryptedVault[] }>(
        `/api/vaults/${changePwTarget.id}/reset-password`,
        {
          method: 'POST',
          token,
          body:
            changePwMethod === 'keyfile'
              ? { keyfileContent: changePwKeyfile, newPassword: changePwNew, requireOpen: true }
              : { currentPassword: changePwCurrent, newPassword: changePwNew, requireOpen: true },
        }
      );
      setVaults(res.vaults);
      resetChangePasswordForm();
      onNotify(res.message || dict.vaults.changePasswordSuccess, 'info');
    } catch (err) {
      setChangePwCurrent('');
      onNotify(err instanceof Error ? err.message : dict.vaults.errOpen, 'error');
    } finally {
      setBusyId(null);
    }
  }

  async function handleConvert(e: React.FormEvent) {
    e.preventDefault();
    if (!convertTarget) return;
    if (convertNewPw.length < MIN_PW_LEN) {
      onNotify(dict.vaults.passphraseTooShort, 'error');
      return;
    }
    if (convertNewPw !== convertConfirmPw) {
      onNotify(dict.vaults.passphraseMismatch, 'error');
      return;
    }
    setBusyId(`convert:${convertTarget.id}`);
    try {
      const res = await apiFetch<{
        message: string;
        vaults: EncryptedVault[];
        keyfileDownload?: KeyfileDownload | null;
      }>(`/api/vaults/${convertTarget.id}/convert`, {
        method: 'POST',
        token,
        body: {
          currentPassword: convertCurrentPw,
          newPassword: convertNewPw,
          targetEngine: convertEngine,
        },
      });
      setVaults(res.vaults);
      setConvertTarget(null);
      setConvertCurrentPw('');
      setConvertNewPw('');
      setConvertConfirmPw('');
      if (res.keyfileDownload) {
        setGeneratedKeyfile(res.keyfileDownload);
      }
      onNotify(res.message, 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.vaults.errOpen, 'error');
    } finally {
      setBusyId(null);
    }
  }

  async function openBackupsPanel(vault: EncryptedVault) {
    setBackupTarget(vault);
    setConfirmRestoreId(null);
    setBackupsLoading(true);
    try {
      const res = await apiFetch<{
        backups: VaultBackup[];
        progress?: VaultBackupProgress | null;
      }>(`/api/vaults/${vault.id}/backups`, { token });
      setBackups(res.backups);
      if (res.progress) {
        const prog = res.progress;
        setBackupProgressByVault((prev) => ({ ...prev, [vault.id]: prog }));
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.vaults.errLoad, 'error');
    } finally {
      setBackupsLoading(false);
    }
  }

  async function handleCreateBackup() {
    if (!backupTarget) return;
    setBusyId(`backup:${backupTarget.id}`);
    try {
      const res = await apiFetch<{
        started?: boolean;
        progress?: VaultBackupProgress | null;
        backups: VaultBackup[];
        vaults: EncryptedVault[];
      }>(`/api/vaults/${backupTarget.id}/backups`, { method: 'POST', token });
      setBackups(res.backups);
      setVaults(res.vaults);
      if (res.progress) {
        const prog = res.progress;
        setBackupProgressByVault((prev) => ({ ...prev, [backupTarget.id]: prog }));
      }
      if (res.started) {
        onNotify(dict.vaults.backupStartedToast, 'info');
      } else {
        onNotify(dict.vaults.backupCreatedToast, 'info');
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.vaults.errCreate, 'error');
    } finally {
      setBusyId(null);
    }
  }

  async function handleSaveAutoLockSettings(e: React.FormEvent) {
    e.preventDefault();
    if (!settingsTarget) return;
    const minutes = editAutoLockEnabled
      ? Math.max(1, Math.min(1440, parseInt(editAutoLockMinutes, 10) || 10))
      : 0;
    setBusyId(`settings:${settingsTarget.id}`);
    try {
      const res = await apiFetch<{ vaults: EncryptedVault[] }>(
        `/api/vaults/${settingsTarget.id}/settings`,
        {
          method: 'PATCH',
          token,
          body: { autoLockMinutes: minutes },
        }
      );
      setVaults(res.vaults);
      setSettingsTarget(null);
      onNotify(dict.vaults.autoLockSettingsSaved, 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.vaults.errCreate, 'error');
    } finally {
      setBusyId(null);
    }
  }

  function backupPhaseLabel(phase: VaultBackupProgress['phase']) {
    if (phase === 'scanning') return dict.vaults.backupPhaseScanning;
    if (phase === 'archiving') return dict.vaults.backupPhaseArchiving;
    if (phase === 'finalizing') return dict.vaults.backupPhaseFinalizing;
    if (phase === 'done') return dict.vaults.backupPhaseDone;
    return dict.vaults.backupPhaseError;
  }

  function renderBackupProgressBar(progress: VaultBackupProgress) {
    const pct = Math.max(0, Math.min(100, Math.round(progress.percent || 0)));
    const isError = progress.phase === 'error';
    const isDone = progress.phase === 'done';
    return (
      <div
        className={`rounded-lg border px-3.5 py-3 space-y-2 text-xs ${
          isError
            ? 'bg-red-500/10 border-red-500/30'
            : 'bg-[#0D1117] border-[#14B8A6]/30'
        }`}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className={isError ? 'text-red-300 font-medium' : 'text-[#CBD5E1] font-medium'}>
            {backupPhaseLabel(progress.phase)}
          </span>
          <span className="font-mono tabular-nums text-white">{pct}%</span>
        </div>
        <div className="h-2 w-full rounded-full bg-slate-800/90 overflow-hidden">
          <div
            className={`h-full transition-all duration-300 ${
              isError ? 'bg-red-500' : isDone ? 'bg-emerald-400' : 'bg-[#14B8A6]'
            }`}
            style={{ width: `${pct}%` }}
          />
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#8A96A8] font-mono tabular-nums">
          <span>
            {progress.totalFiles > 0
              ? fmt(dict.vaults.backupFilesProgress, {
                  done: progress.processedFiles,
                  total: progress.totalFiles,
                })
              : '—'}
          </span>
          <span>
            {progress.totalBytes > 0
              ? `${formatBytes(progress.processedBytes)} / ${formatBytes(progress.totalBytes)}`
              : formatBytes(progress.processedBytes || 0)}
          </span>
        </div>
        {progress.currentFile && progress.active && (
          <div className="text-[11px] text-[#64748B] font-mono truncate" title={progress.currentFile}>
            {progress.currentFile}
          </div>
        )}
        {isError && progress.error && (
          <div className="text-[11px] text-red-300">{progress.error}</div>
        )}
      </div>
    );
  }

  async function handleRestoreBackup(backupId: string) {
    if (!backupTarget) return;
    setBusyId(`restore:${backupId}`);
    try {
      const res = await apiFetch<{
        message: string;
        backups: VaultBackup[];
        vaults: EncryptedVault[];
      }>(`/api/vaults/${backupTarget.id}/backups/${backupId}/restore`, {
        method: 'POST',
        token,
      });
      setBackups(res.backups);
      setVaults(res.vaults);
      setConfirmRestoreId(null);
      onNotify(res.message || dict.vaults.restoreSuccessToast, 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.vaults.errOpen, 'error');
    } finally {
      setBusyId(null);
    }
  }

  async function handleClose(vault: EncryptedVault, forceKillPids?: number[]) {
    setBusyId(`close:${vault.id}`);
    try {
      const res = await apiFetch<{ message: string; vaults: EncryptedVault[] }>(
        `/api/vaults/${vault.id}/close`,
        {
          method: 'POST',
          token,
          body: forceKillPids && forceKillPids.length > 0 ? { forceKillPids } : undefined,
        }
      );
      setVaults(res.vaults);
      setBusyUnmountModal(null);
      onNotify(res.message, 'info');
    } catch (err) {
      if (err instanceof ApiError && err.status === 409 && err.data?.code === 'vault_busy') {
        const rawBlockers = Array.isArray(err.data.blockers) ? err.data.blockers : [];
        const blockers = rawBlockers.filter(
          (item): item is VaultMountBlocker =>
            Boolean(item) && typeof item === 'object' && typeof (item as VaultMountBlocker).pid === 'number'
        );
        setBusyUnmountModal({
          vault,
          message: err.message,
          blockers,
          canKillExternal: Boolean(err.data.canKillExternal),
          releasedAnodoCount: Number(err.data.releasedAnodoCount || 0),
          permissionDenied: Boolean(err.data.permissionDenied),
        });
      } else {
        onNotify(err instanceof Error ? err.message : dict.vaults.errClose, 'error');
      }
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
      if (backupTarget?.id === vault.id) {
        setBackupTarget(null);
      }
      onNotify(fmt(dict.vaults.deletedToast, { name: vault.name }), 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.vaults.errDelete, 'error');
    } finally {
      setBusyId(null);
    }
  }

  function backupReasonLabel(reason: string): string {
    if (reason === 'manual') return dict.vaults.backupReasonManual;
    if (reason === 'pre_convert') return dict.vaults.backupReasonPreConvert;
    return dict.vaults.backupReasonWeekly;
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
      <div className="surface-card rounded-2xl px-5 py-3.5 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-[#8A96A8]">
        <span>
          gocryptfs:{' '}
          <strong className={gocryptfsAvailable ? 'text-[#5EEAD4]' : 'text-[#94A3B8]'}>
            {gocryptfsAvailable ? dict.common.available : dict.common.notInstalled}
          </strong>
        </span>
        <span aria-hidden="true">·</span>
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

      {!encfsAvailable && !gocryptfsAvailable && (
        <div className="surface-card rounded-2xl px-5 py-3.5 text-xs text-[#94A3B8] leading-relaxed">
          <span className="text-[#FBBF24] font-medium">{dict.vaults.missingDepTitle}</span>{' '}
          {dict.vaults.missingDepBody1}{' '}
          <span className="font-mono text-white">gocryptfs / encfs</span>.{' '}
          {dict.vaults.missingDepBody2}{' '}
          <span className="font-mono text-white">sudo bash install.sh</span>{' '}
          {dict.vaults.missingDepBody3}{' '}
          <span className="font-mono text-white">gocryptfs</span>,{' '}
          <span className="font-mono text-white">encfs</span> {dict.vaults.missingDepBody4}{' '}
          <span className="font-mono text-white">fuse3</span> {dict.vaults.missingDepBody5}
        </div>
      )}

      {/* One-time Key File download banner */}
      {generatedKeyfile && (
        <div className="surface-card rounded-2xl p-6 border border-[#14B8A6]/50 bg-[#071A19]/70 space-y-4">
          <div className="flex items-start justify-between gap-4">
            <div className="flex items-start gap-3">
              <KeyRound className="w-5 h-5 text-[#5EEAD4] shrink-0 mt-0.5" />
              <div>
                <h3 className="text-sm font-semibold text-white">
                  {dict.vaults.keyfileDownloadTitle}
                </h3>
                <p className="text-xs text-[#CBD5E1] mt-1 leading-relaxed">
                  {dict.vaults.keyfileDownloadWarning}
                </p>
                <p className="text-xs text-[#8A96A8] mt-2 font-mono">
                  {dict.vaults.keyfileFingerprintLabel}:{' '}
                  <span className="text-[#5EEAD4]">{generatedKeyfile.fingerprint}</span>
                  {' · '}
                  {generatedKeyfile.filename}
                </p>
              </div>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={() => triggerKeyfileDownload(generatedKeyfile)}
              className="flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] transition-colors"
            >
              <Download className="w-3.5 h-3.5" />
              {dict.vaults.downloadKeyfileBtn}
            </button>
            <button
              type="button"
              onClick={() => setGeneratedKeyfile(null)}
              className="px-4 py-2 text-xs font-medium rounded-lg border border-slate-700/80 text-[#CBD5E1] hover:text-white transition-colors"
            >
              {dict.vaults.keyfileSavedAck}
            </button>
          </div>
        </div>
      )}

      {showCreate && canManage && (
        <form onSubmit={handleCreate} className="surface-card rounded-2xl p-6 space-y-5">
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
            <div className="pt-3 border-t border-white/[0.08] space-y-4">
              <div>
                <label className="block text-xs text-[#8A96A8] mb-1.5">
                  {dict.vaults.engineLabel}
                </label>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={!gocryptfsAvailable}
                    onClick={() => setEngine('gocryptfs')}
                    className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors ${
                      engine === 'gocryptfs'
                        ? 'border-[#14B8A6] bg-[#14B8A6]/15 text-[#5EEAD4]'
                        : 'border-slate-700/70 text-[#8A96A8] hover:text-white disabled:opacity-40'
                    }`}
                  >
                    {dict.vaults.engineGocryptfs}
                  </button>
                  <button
                    type="button"
                    onClick={() => setEngine('encfs')}
                    className={`px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors ${
                      engine === 'encfs'
                        ? 'border-[#14B8A6] bg-[#14B8A6]/15 text-[#5EEAD4]'
                        : 'border-slate-700/70 text-[#8A96A8] hover:text-white'
                    }`}
                  >
                    {dict.vaults.engineEncfs}
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs text-[#8A96A8] mb-1.5">
                    {dict.vaults.initPassphraseLabel}
                  </label>
                  <input
                    type="password"
                    required
                    minLength={MIN_PW_LEN}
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
                    required
                    minLength={MIN_PW_LEN}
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

          {/* Optional auto-lock configuration on create/link */}
          <div className="pt-3 border-t border-white/[0.08] flex flex-wrap items-center justify-between gap-3">
            <label className="flex items-center gap-2.5 text-xs text-[#CBD5E1] cursor-pointer select-none">
              <input
                type="checkbox"
                checked={createAutoLockEnabled}
                onChange={(e) => setCreateAutoLockEnabled(e.target.checked)}
                className="accent-[#14B8A6] w-4 h-4 rounded"
              />
              <span>{dict.vaults.autoLockEnableLabel}</span>
            </label>
            {createAutoLockEnabled && (
              <div className="flex items-center gap-2 text-xs">
                <label className="text-[#8A96A8]">{dict.vaults.autoLockMinutesLabel}:</label>
                <input
                  type="number"
                  min={1}
                  max={1440}
                  value={createAutoLockMinutes}
                  onChange={(e) => setCreateAutoLockMinutes(e.target.value)}
                  className="w-20 px-2.5 py-1 text-xs font-mono tabular-nums rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
                />
              </div>
            )}
          </div>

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

      {/* Unlock / Keyfile / Reset Password panel */}
      {unlockTarget && (
        <form onSubmit={handleUnlock} className="surface-card rounded-2xl p-6 space-y-4 border-[#14B8A6]/40">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-white">
                {unlockMethod === 'reset'
                  ? dict.vaults.resetPasswordTitle
                  : fmt(dict.vaults.unlockTitle, { name: unlockTarget.name })}
              </h3>
              <p className="text-xs text-[#8A96A8] mt-0.5">
                {unlockMethod === 'reset'
                  ? dict.vaults.resetPasswordHint
                  : unlockTarget.initialized
                    ? dict.vaults.unlockExisting
                    : dict.vaults.unlockNew}
              </p>
            </div>
            <button
              type="button"
              onClick={resetUnlockForm}
              className="p-1 text-[#8A96A8] hover:text-white"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {unlockTarget.hasKeyfileRecovery && (
            <div className="flex flex-wrap items-center gap-1 p-0.5 rounded-lg bg-[#0D1117] border border-slate-800 w-fit">
              {(['password', 'keyfile', 'reset'] as UnlockMethod[]).map((m) => (
                <button
                  key={m}
                  type="button"
                  onClick={() => setUnlockMethod(m)}
                  className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                    unlockMethod === m
                      ? 'bg-[#14B8A6]/15 text-[#5EEAD4]'
                      : 'text-[#8A96A8] hover:text-white'
                  }`}
                >
                  {m === 'password'
                    ? dict.vaults.unlockMethodPassword
                    : m === 'keyfile'
                      ? dict.vaults.unlockMethodKeyfile
                      : dict.vaults.unlockMethodReset}
                </button>
              ))}
            </div>
          )}

          {unlockMethod === 'password' && (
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
          )}

          {(unlockMethod === 'keyfile' || unlockMethod === 'reset') && (
            <div className="space-y-3">
              {unlockMethod === 'reset' && (
                <div className="flex flex-wrap items-center gap-1 p-0.5 rounded-lg bg-[#0D1117] border border-slate-800 w-fit">
                  <button
                    type="button"
                    onClick={() => setResetAuthMethod('password')}
                    className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                      resetAuthMethod === 'password'
                        ? 'bg-[#14B8A6]/15 text-[#5EEAD4]'
                        : 'text-[#8A96A8] hover:text-white'
                    }`}
                  >
                    {dict.vaults.resetMethodPassword}
                  </button>
                  <button
                    type="button"
                    onClick={() => setResetAuthMethod('keyfile')}
                    className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                      resetAuthMethod === 'keyfile'
                        ? 'bg-[#14B8A6]/15 text-[#5EEAD4]'
                        : 'text-[#8A96A8] hover:text-white'
                    }`}
                  >
                    {dict.vaults.resetMethodKeyfile}
                  </button>
                </div>
              )}

              {(unlockMethod === 'keyfile' || resetAuthMethod === 'keyfile') && (
                <label className="flex items-center gap-2.5 px-4 py-3 rounded-lg border border-dashed border-slate-600/80 bg-[#0D1117] text-xs text-[#CBD5E1] hover:border-[#14B8A6]/60 cursor-pointer transition-colors">
                  <Upload className="w-4 h-4 text-[#14B8A6] shrink-0" />
                  <span className="truncate">
                    {keyfileName
                      ? fmt(dict.vaults.keyfileLoaded, { name: keyfileName })
                      : dict.vaults.keyfileUploadLabel}
                  </span>
                  <input
                    type="file"
                    accept=".anodokey,.json,.key,.txt"
                    className="hidden"
                    onChange={(e) => void handleReadKeyfile(e.target.files?.[0] || null)}
                  />
                </label>
              )}

              {unlockMethod === 'reset' && resetAuthMethod === 'password' && (
                <input
                  type="password"
                  required
                  value={resetCurrentPw}
                  onChange={(e) => setResetCurrentPw(e.target.value)}
                  placeholder={dict.vaults.passphrasePlaceholder}
                  className="w-full px-3.5 py-2 text-sm rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
                />
              )}

              {unlockMethod === 'reset' && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <input
                    type="password"
                    required
                    minLength={MIN_PW_LEN}
                    autoComplete="new-password"
                    value={resetNewPw}
                    onChange={(e) => setResetNewPw(e.target.value)}
                    placeholder={dict.vaults.newPasswordLabel}
                    className="w-full px-3 py-2 text-sm rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
                  />
                  <input
                    type="password"
                    required
                    minLength={MIN_PW_LEN}
                    autoComplete="new-password"
                    value={resetConfirmPw}
                    onChange={(e) => setResetConfirmPw(e.target.value)}
                    placeholder={dict.vaults.confirmPassphrasePlaceholder}
                    className="w-full px-3 py-2 text-sm rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
                  />
                </div>
              )}

              <button
                type="submit"
                disabled={busyId === `open:${unlockTarget.id}`}
                className="flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] disabled:opacity-60 whitespace-nowrap"
              >
                {unlockMethod === 'reset' ? (
                  <KeyRound className="w-3.5 h-3.5" />
                ) : (
                  <LockOpen className="w-3.5 h-3.5" />
                )}
                {unlockMethod === 'reset' ? dict.vaults.resetPasswordBtn : dict.vaults.openBtn}
              </button>
            </div>
          )}

          <p className="text-[11px] text-[#7C8BA1]">{dict.vaults.passphraseNote}</p>
        </form>
      )}

      {/* Regenerate Key File panel (requires current password) */}
      {regenTarget && (
        <form
          onSubmit={handleRegenerateKeyfile}
          className="surface-card rounded-2xl p-6 space-y-4 border-[#14B8A6]/40"
        >
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-white">
                {fmt(dict.vaults.regenerateKeyfileTitle, { name: regenTarget.name })}
              </h3>
              <p className="text-xs text-[#8A96A8] mt-1 leading-relaxed">
                {dict.vaults.regenerateKeyfileHint}
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                setRegenTarget(null);
                setRegenPassword('');
              }}
              className="p-1 text-[#8A96A8] hover:text-white"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <input
              type="password"
              required
              autoFocus
              value={regenPassword}
              onChange={(e) => setRegenPassword(e.target.value)}
              placeholder={dict.vaults.passphrasePlaceholder}
              className="flex-1 min-w-0 w-full sm:w-auto sm:min-w-[240px] px-3.5 py-2 text-sm rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
            />
            <button
              type="submit"
              disabled={busyId === `kf-regen:${regenTarget.id}`}
              className="flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] disabled:opacity-60 whitespace-nowrap"
            >
              <KeyRound className="w-3.5 h-3.5" />
              {busyId === `kf-regen:${regenTarget.id}`
                ? dict.common.saving
                : dict.vaults.regenerateKeyfileSubmit}
            </button>
          </div>
        </form>
      )}

      {/* Change Password panel (only for open vaults, accepts password OR key file) */}
      {changePwTarget && (
        <form
          onSubmit={handleChangePassword}
          className="surface-card rounded-2xl p-6 space-y-4 border-[#14B8A6]/40"
        >
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-white">
                {fmt(dict.vaults.changePasswordTitle, { name: changePwTarget.name })}
              </h3>
              <p className="text-xs text-[#8A96A8] mt-1 leading-relaxed">
                {dict.vaults.changePasswordHint}
              </p>
            </div>
            <button
              type="button"
              onClick={resetChangePasswordForm}
              className="p-1 text-[#8A96A8] hover:text-white"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-1 p-0.5 rounded-lg bg-[#0D1117] border border-slate-800 w-fit">
            <button
              type="button"
              onClick={() => setChangePwMethod('password')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                changePwMethod === 'password'
                  ? 'bg-[#14B8A6]/15 text-[#5EEAD4]'
                  : 'text-[#8A96A8] hover:text-white'
              }`}
            >
              {dict.vaults.resetMethodPassword}
            </button>
            <button
              type="button"
              onClick={() => setChangePwMethod('keyfile')}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                changePwMethod === 'keyfile'
                  ? 'bg-[#14B8A6]/15 text-[#5EEAD4]'
                  : 'text-[#8A96A8] hover:text-white'
              }`}
            >
              {dict.vaults.resetMethodKeyfile}
            </button>
          </div>

          {changePwMethod === 'password' ? (
            <input
              type="password"
              required
              autoFocus
              value={changePwCurrent}
              onChange={(e) => setChangePwCurrent(e.target.value)}
              placeholder={dict.vaults.passphrasePlaceholder}
              className="w-full px-3.5 py-2 text-sm rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
            />
          ) : (
            <label className="flex items-center gap-2.5 px-4 py-3 rounded-lg border border-dashed border-slate-600/80 bg-[#0D1117] text-xs text-[#CBD5E1] hover:border-[#14B8A6]/60 cursor-pointer transition-colors">
              <Upload className="w-4 h-4 text-[#14B8A6] shrink-0" />
              <span className="truncate">
                {changePwKeyfileName
                  ? fmt(dict.vaults.keyfileLoaded, { name: changePwKeyfileName })
                  : dict.vaults.keyfileUploadLabel}
              </span>
              <input
                type="file"
                accept=".anodokey,.json,.key,.txt"
                className="hidden"
                onChange={(e) => void handleReadChangePwKeyfile(e.target.files?.[0] || null)}
              />
            </label>
          )}

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <input
              type="password"
              required
              minLength={MIN_PW_LEN}
              autoComplete="new-password"
              value={changePwNew}
              onChange={(e) => setChangePwNew(e.target.value)}
              placeholder={dict.vaults.newPasswordLabel}
              className="w-full px-3 py-2 text-sm rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
            />
            <input
              type="password"
              required
              minLength={MIN_PW_LEN}
              autoComplete="new-password"
              value={changePwConfirm}
              onChange={(e) => setChangePwConfirm(e.target.value)}
              placeholder={dict.vaults.confirmPassphrasePlaceholder}
              className="w-full px-3 py-2 text-sm rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
            />
          </div>

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={resetChangePasswordForm}
              className="px-4 py-1.5 text-xs font-medium rounded-lg border border-slate-700/70 text-[#CBD5E1] hover:text-white"
            >
              {dict.common.cancel}
            </button>
            <button
              type="submit"
              disabled={busyId === `chpw:${changePwTarget.id}`}
              className="flex items-center gap-1.5 px-4 py-1.5 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] disabled:opacity-60 whitespace-nowrap"
            >
              <KeyRound className="w-3.5 h-3.5" />
              {busyId === `chpw:${changePwTarget.id}`
                ? dict.common.saving
                : dict.vaults.changePasswordSubmit}
            </button>
          </div>
        </form>
      )}

      {/* Convert Legacy EncFS Vault panel */}
      {convertTarget && (
        <form onSubmit={handleConvert} className="surface-card rounded-2xl p-6 space-y-4 border-[#14B8A6]/40">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-white">
                {fmt(dict.vaults.convertTitle, { name: convertTarget.name })}
              </h3>
              <p className="text-xs text-[#8A96A8] mt-1 leading-relaxed">
                {dict.vaults.convertSubtitle}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setConvertTarget(null)}
              className="p-1 text-[#8A96A8] hover:text-white"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label className="block text-xs text-[#8A96A8] mb-1.5">
                {dict.vaults.currentPasswordLabel}
              </label>
              <input
                type="password"
                required
                value={convertCurrentPw}
                onChange={(e) => setConvertCurrentPw(e.target.value)}
                className="w-full px-3 py-2 text-sm rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
              />
            </div>
            <div>
              <label className="block text-xs text-[#8A96A8] mb-1.5">
                {dict.vaults.newPasswordLabel}
              </label>
              <input
                type="password"
                required
                minLength={MIN_PW_LEN}
                autoComplete="new-password"
                value={convertNewPw}
                onChange={(e) => setConvertNewPw(e.target.value)}
                className="w-full px-3 py-2 text-sm rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
              />
            </div>
            <div>
              <label className="block text-xs text-[#8A96A8] mb-1.5">
                {dict.vaults.confirmPassphraseLabel}
              </label>
              <input
                type="password"
                required
                minLength={MIN_PW_LEN}
                autoComplete="new-password"
                value={convertConfirmPw}
                onChange={(e) => setConvertConfirmPw(e.target.value)}
                className="w-full px-3 py-2 text-sm rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <span className="text-xs text-[#8A96A8]">{dict.vaults.targetEngineLabel}:</span>
              <button
                type="button"
                disabled={!gocryptfsAvailable}
                onClick={() => setConvertEngine('gocryptfs')}
                className={`px-2.5 py-1 text-xs font-medium rounded-md border ${
                  convertEngine === 'gocryptfs'
                    ? 'border-[#14B8A6] bg-[#14B8A6]/15 text-[#5EEAD4]'
                    : 'border-slate-700/70 text-[#8A96A8] disabled:opacity-40'
                }`}
              >
                gocryptfs
              </button>
              <button
                type="button"
                onClick={() => setConvertEngine('encfs')}
                className={`px-2.5 py-1 text-xs font-medium rounded-md border ${
                  convertEngine === 'encfs'
                    ? 'border-[#14B8A6] bg-[#14B8A6]/15 text-[#5EEAD4]'
                    : 'border-slate-700/70 text-[#8A96A8]'
                }`}
              >
                EncFS + Key file
              </button>
            </div>

            <button
              type="submit"
              disabled={busyId === `convert:${convertTarget.id}`}
              className="flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] disabled:opacity-60"
            >
              <ShieldCheck className="w-3.5 h-3.5" />
              {busyId === `convert:${convertTarget.id}`
                ? dict.vaults.converting
                : dict.vaults.convertSubmit}
            </button>
          </div>
        </form>
      )}

      {/* Auto-lock settings panel */}
      {settingsTarget && (
        <form
          onSubmit={handleSaveAutoLockSettings}
          className="surface-card rounded-2xl p-6 space-y-4 border-[#14B8A6]/40"
        >
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-white">
                {fmt(dict.vaults.autoLockSettingsTitle, { name: settingsTarget.name })}
              </h3>
              <p className="text-xs text-[#8A96A8] mt-0.5">{dict.vaults.autoLockSettingsHint}</p>
            </div>
            <button
              type="button"
              onClick={() => setSettingsTarget(null)}
              className="p-1 text-[#8A96A8] hover:text-white"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-4">
            <label className="flex items-center gap-2.5 text-xs text-[#CBD5E1] cursor-pointer select-none">
              <input
                type="checkbox"
                checked={editAutoLockEnabled}
                onChange={(e) => setEditAutoLockEnabled(e.target.checked)}
                className="accent-[#14B8A6] w-4 h-4 rounded"
              />
              <span>{dict.vaults.autoLockEnableLabel}</span>
            </label>
            {editAutoLockEnabled && (
              <div className="flex items-center gap-2 text-xs">
                <label className="text-[#8A96A8]">{dict.vaults.autoLockMinutesLabel}:</label>
                <input
                  type="number"
                  min={1}
                  max={1440}
                  value={editAutoLockMinutes}
                  onChange={(e) => setEditAutoLockMinutes(e.target.value)}
                  className="w-24 px-2.5 py-1.5 text-xs font-mono tabular-nums rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
                />
              </div>
            )}
            <button
              type="submit"
              disabled={busyId === `settings:${settingsTarget.id}`}
              className="ml-auto px-4 py-1.5 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] disabled:opacity-60"
            >
              {busyId === `settings:${settingsTarget.id}` ? dict.common.saving : dict.common.save}
            </button>
          </div>
        </form>
      )}

      {/* Immutable Weekly Backups panel (restore-only, no delete) */}
      {backupTarget && (
        <div className="surface-card rounded-2xl p-6 space-y-4 border-slate-700/80">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h3 className="text-sm font-semibold text-white">
                {fmt(dict.vaults.backupsTitle, { name: backupTarget.name })}
              </h3>
              <p className="text-xs text-[#8A96A8] mt-1 leading-relaxed">
                {dict.vaults.backupsSubtitle}
              </p>
            </div>
            <div className="flex items-center gap-2">
              {canManage && (
                <button
                  type="button"
                  disabled={
                    busyId === `backup:${backupTarget.id}` ||
                    Boolean(backupProgressByVault[backupTarget.id]?.active)
                  }
                  onClick={() => void handleCreateBackup()}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] disabled:opacity-60 whitespace-nowrap"
                >
                  <ArchiveRestore className="w-3.5 h-3.5" />
                  {busyId === `backup:${backupTarget.id}` ||
                  backupProgressByVault[backupTarget.id]?.active
                    ? dict.vaults.creatingBackup
                    : dict.vaults.createBackupNow}
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setBackupTarget(null);
                  setConfirmRestoreId(null);
                }}
                className="p-1 text-[#8A96A8] hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          </div>

          <div className="text-[11px] text-[#5EEAD4]">{dict.vaults.immutableNotice}</div>

          {backupProgressByVault[backupTarget.id] &&
            renderBackupProgressBar(backupProgressByVault[backupTarget.id])}

          {backupsLoading ? (
            <div className="h-20 rounded-lg bg-[#0D1117] animate-pulse" />
          ) : backups.length === 0 ? (
            <p className="text-xs text-[#8A96A8] py-4 text-center">{dict.vaults.noBackups}</p>
          ) : (
            <div className="divide-y divide-slate-800/70 rounded-lg border border-slate-800/80 overflow-hidden bg-[#0D1117]">
              {backups.map((b) => (
                <div
                  key={b.id}
                  className="px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2 text-white font-medium">
                      <span>{formatDateTime(b.createdAt, locale)}</span>
                      <span className="text-slate-600">·</span>
                      <span className="text-[#94A3B8] font-normal">
                        {backupReasonLabel(b.reason)}
                      </span>
                      <span className="text-slate-600">·</span>
                      <span className="text-[#8A96A8] font-mono font-normal">
                        {b.engine}
                      </span>
                    </div>
                    <div className="font-mono text-[11px] text-[#64748B]">
                      {formatBytes(b.sizeBytes)} · SHA-256: {b.sha256.slice(0, 16)}…
                    </div>
                  </div>

                  {canManage && b.exists && (
                    confirmRestoreId === b.id ? (
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setConfirmRestoreId(null)}
                          className="px-2.5 py-1 text-xs rounded-md border border-slate-700 text-[#94A3B8] hover:text-white"
                        >
                          {dict.common.cancel}
                        </button>
                        <button
                          type="button"
                          disabled={busyId === `restore:${b.id}`}
                          onClick={() => void handleRestoreBackup(b.id)}
                          className="px-3 py-1 text-xs font-medium rounded-md bg-[#F59E0B] text-[#1A1002] hover:bg-[#FBBF24] disabled:opacity-60"
                        >
                          {busyId === `restore:${b.id}`
                            ? dict.vaults.restoring
                            : dict.vaults.confirmRestoreBtn}
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmRestoreId(b.id)}
                        className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md border border-[#14B8A6]/40 text-[#5EEAD4] hover:bg-[#14B8A6]/10 transition-colors"
                      >
                        <ArchiveRestore className="w-3.5 h-3.5" />
                        {dict.vaults.restoreBtn}
                      </button>
                    )
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {loading ? (
        <div className="surface-card rounded-2xl h-44 animate-pulse" />
      ) : vaults.length === 0 ? (
        <div className="surface-card rounded-2xl p-10 text-center space-y-2.5">
          <h3 className="text-base font-medium text-white">{dict.vaults.emptyTitle}</h3>
          <p className="text-xs text-[#8A96A8] max-w-md mx-auto">{dict.vaults.emptyDesc}</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          {vaults.map((vault) => {
            const needsUpgrade = vault.keyMode !== 'envelope' || vault.engine === 'encfs';
            return (
              <div key={vault.id} className="surface-card rounded-2xl p-5 flex flex-col gap-4">
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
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

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-3 border-t border-white/[0.08] text-xs">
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
                    <div className="text-white mt-0.5 flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-[11px] text-[#5EEAD4]">{vault.engine}</span>
                      <span className="text-slate-600">·</span>
                      <span>
                        {vault.hasKeyfileRecovery
                          ? dict.vaults.keyModeEnvelope
                          : dict.vaults.keyModeLegacy}
                      </span>
                    </div>
                  </div>
                  <div className="min-w-0">
                    <div className="text-[#7C8BA1]">{dict.vaults.autoLockLabel}</div>
                    <div className="text-[#CBD5E1] mt-0.5 flex items-center gap-1.5 tabular-nums">
                      <Clock className="w-3 h-3 text-[#7C8BA1] shrink-0" />
                      {vault.autoLockMinutes === 0
                        ? dict.vaults.autoLockDisabled
                        : vault.mounted && vault.idleSecondsRemaining !== null
                          ? fmt(dict.vaults.autoLockRemaining, {
                              time: formatCountdown(vault.idleSecondsRemaining),
                            })
                          : fmt(dict.vaults.autoLockValue, { min: vault.autoLockMinutes })}
                    </div>
                  </div>
                  <div>
                    <div className="text-[#7C8BA1]">{dict.vaults.lastOpened}</div>
                    <div className="font-mono text-[11px] tabular-nums text-[#8A96A8] mt-0.5">
                      {formatDateTime(vault.lastOpenedAt, locale)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[#7C8BA1]">{dict.vaults.backupsLabel}</div>
                    <div className="font-mono text-[11px] tabular-nums text-[#8A96A8] mt-0.5">
                      {fmt(dict.vaults.backupsCountValue, { count: vault.backupCount || 0 })}
                      {vault.lastBackupAt ? ` · ${formatDateTime(vault.lastBackupAt, locale)}` : ''}
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  {canManage && !vault.mounted && (
                    <button
                      onClick={() => {
                        setUnlockTarget(vault);
                        setUnlockMethod('password');
                        setPassphrase('');
                        setKeyfileContent('');
                        setKeyfileName('');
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
                  {canManage && vault.mounted && vault.hasKeyfileRecovery && (
                    <button
                      type="button"
                      disabled={busyId === `kf-dl:${vault.id}`}
                      onClick={() =>
                        vault.hasKeyfileDownload
                          ? void handleDownloadKeyfile(vault)
                          : (setRegenTarget(vault), setRegenPassword(''))
                      }
                      className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-[#14B8A6]/40 text-[#5EEAD4] hover:bg-[#14B8A6]/10 disabled:opacity-60 transition-colors whitespace-nowrap"
                    >
                      <Download className="w-3.5 h-3.5" />
                      {dict.vaults.redownloadKeyfileBtn}
                    </button>
                  )}
                  {canManage && vault.mounted && vault.hasKeyfileRecovery && (
                    <button
                      type="button"
                      onClick={() => {
                        setChangePwTarget(vault);
                        setChangePwMethod('password');
                        setChangePwCurrent('');
                        setChangePwKeyfile('');
                        setChangePwKeyfileName('');
                        setChangePwNew('');
                        setChangePwConfirm('');
                      }}
                      className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-700/70 text-[#CBD5E1] hover:text-white hover:border-[#14B8A6]/60 transition-colors whitespace-nowrap"
                    >
                      <KeyRound className="w-3.5 h-3.5" />
                      {dict.vaults.changePasswordBtn}
                    </button>
                  )}
                  {canManage && vault.hasKeyfileRecovery && (
                    <button
                      type="button"
                      onClick={() => {
                        setRegenTarget(vault);
                        setRegenPassword('');
                      }}
                      className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-700/70 text-[#CBD5E1] hover:text-white hover:border-slate-500 transition-colors whitespace-nowrap"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      {dict.vaults.regenerateKeyfileBtn}
                    </button>
                  )}
                  {canManage && (
                    <button
                      type="button"
                      onClick={() => void openBackupsPanel(vault)}
                      className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-700/70 text-[#CBD5E1] hover:text-white hover:border-slate-500 transition-colors whitespace-nowrap"
                    >
                      <ArchiveRestore className="w-3.5 h-3.5" />
                      {fmt(dict.vaults.backupsBtn, { count: vault.backupCount || 0 })}
                    </button>
                  )}
                  {canManage && (
                    <button
                      type="button"
                      onClick={() => {
                        setSettingsTarget(vault);
                        setEditAutoLockEnabled(vault.autoLockMinutes > 0);
                        setEditAutoLockMinutes(String(vault.autoLockMinutes > 0 ? vault.autoLockMinutes : 10));
                      }}
                      className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-700/70 text-[#CBD5E1] hover:text-white hover:border-slate-500 transition-colors whitespace-nowrap"
                    >
                      <SlidersHorizontal className="w-3.5 h-3.5" />
                      {dict.vaults.autoLockSettingsBtn}
                    </button>
                  )}
                  {canManage && needsUpgrade && vault.initialized && (
                    <button
                      type="button"
                      onClick={() => {
                        setConvertTarget(vault);
                        setConvertCurrentPw('');
                        setConvertNewPw('');
                        setConvertConfirmPw('');
                        setConvertEngine(gocryptfsAvailable ? 'gocryptfs' : 'encfs');
                      }}
                      className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-[#14B8A6]/40 text-[#5EEAD4] hover:bg-[#14B8A6]/10 transition-colors whitespace-nowrap"
                    >
                      <ShieldCheck className="w-3.5 h-3.5" />
                      {dict.vaults.convertBtn}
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

                {backupProgressByVault[vault.id]?.active &&
                  renderBackupProgressBar(backupProgressByVault[vault.id])}
              </div>
            );
          })}
        </div>
      )}

      {busyUnmountModal && (
        <div
          className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="surface-card w-full max-w-lg rounded-xl p-6 space-y-4 border border-[#F59E0B]/40 shadow-2xl">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3 min-w-0">
                <AlertTriangle className="w-5 h-5 text-[#FBBF24] shrink-0 mt-0.5" />
                <div className="min-w-0">
                  <h3 className="text-sm font-semibold text-white">
                    {fmt(dict.vaults.busyUnmountTitle, { name: busyUnmountModal.vault.name })}
                  </h3>
                  <p className="text-xs text-[#CBD5E1] mt-1 leading-relaxed">
                    {busyUnmountModal.message}
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={busyId === `close:${busyUnmountModal.vault.id}`}
                onClick={() => setBusyUnmountModal(null)}
                className="p-1 text-[#8A96A8] hover:text-white disabled:opacity-50"
                aria-label={dict.common.cancel}
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {busyUnmountModal.releasedAnodoCount > 0 && (
              <div className="text-xs text-[#5EEAD4] bg-[#14B8A6]/10 border border-[#14B8A6]/25 rounded-lg px-3 py-2">
                {fmt(dict.vaults.busyUnmountReleasedAnodo, {
                  count: busyUnmountModal.releasedAnodoCount,
                })}
              </div>
            )}

            {busyUnmountModal.permissionDenied && (
              <div className="text-xs text-red-300 bg-red-500/10 border border-red-500/30 rounded-lg px-3 py-2">
                {dict.vaults.busyUnmountPermError}
              </div>
            )}

            {busyUnmountModal.blockers.length > 0 && (
              <div className="rounded-lg border border-slate-800/80 bg-[#0D1117] divide-y divide-slate-800/70 max-h-60 overflow-y-auto">
                {busyUnmountModal.blockers.map((blocker) => (
                  <div key={`${blocker.pid}:${blocker.name}`} className="px-3.5 py-2.5 space-y-1">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="font-semibold text-white">
                        {blocker.name}
                      </span>
                      <span className="font-mono text-[11px] text-[#94A3B8]">
                        {blocker.isAnodo
                          ? dict.vaults.busyUnmountAnodoTag
                          : `PID ${blocker.pid}`}
                      </span>
                    </div>
                    {blocker.command && !blocker.isAnodo && (
                      <div className="font-mono text-[11px] text-[#8A96A8] break-all">
                        {blocker.command}
                      </div>
                    )}
                    {blocker.paths.length > 0 && (
                      <div className="space-y-0.5 pt-0.5">
                        {blocker.paths.map((p) => (
                          <div key={p} className="font-mono text-[11px] text-[#64748B] break-all">
                            {p}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            <p className="text-xs text-[#94A3B8] leading-relaxed">
              {busyUnmountModal.canKillExternal
                ? dict.vaults.busyUnmountAskKill
                : dict.vaults.busyUnmountNoKillable}
            </p>

            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={busyId === `close:${busyUnmountModal.vault.id}`}
                onClick={() => setBusyUnmountModal(null)}
                className="px-3.5 py-1.5 text-xs font-medium rounded-lg border border-slate-700 text-[#CBD5E1] hover:text-white disabled:opacity-50"
              >
                {dict.common.cancel}
              </button>
              {busyUnmountModal.canKillExternal ? (
                <button
                  type="button"
                  disabled={busyId === `close:${busyUnmountModal.vault.id}`}
                  onClick={() => {
                    const killPids = busyUnmountModal.blockers
                      .filter((b) => !b.isAnodo && b.canKill)
                      .map((b) => b.pid);
                    void handleClose(busyUnmountModal.vault, killPids);
                  }}
                  className="px-3.5 py-1.5 text-xs font-medium rounded-lg bg-[#F59E0B] text-[#1A1002] hover:bg-[#FBBF24] disabled:opacity-60"
                >
                  {busyId === `close:${busyUnmountModal.vault.id}`
                    ? dict.vaults.busyUnmountKilling
                    : dict.vaults.busyUnmountKillBtn}
                </button>
              ) : (
                <button
                  type="button"
                  disabled={busyId === `close:${busyUnmountModal.vault.id}`}
                  onClick={() => void handleClose(busyUnmountModal.vault)}
                  className="px-3.5 py-1.5 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] disabled:opacity-60"
                >
                  {dict.vaults.busyUnmountRetryBtn}
                </button>
              )}
            </div>
          </div>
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

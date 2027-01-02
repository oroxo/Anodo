import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Folder,
  FolderPlus,
  HardDrive,
  Home,
  Lock,
  Search,
  X,
} from 'lucide-react';
import type { FileListResponse, UserFilePrefs } from '../types/index.ts';
import { apiFetch } from '../services/api.ts';
import { sortAndFilterEntries } from '../utils/fileSort.ts';
import { formatDateTime } from '../utils/format.ts';
import { useI18n } from '../i18n/I18nContext.tsx';
import { FileSortMenu } from './FileSortMenu.tsx';

interface FolderPickerModalProps {
  open: boolean;
  title: string;
  token: string;
  initialPath?: string;
  vaultBaseDir?: string;
  canCreateFolder: boolean;
  filePrefs: UserFilePrefs;
  onUpdateFilePrefs: (next: Partial<UserFilePrefs>) => void;
  onSelect: (selectedPath: string, info: { hasEncfsXml: boolean }) => void;
  onClose: () => void;
}

export function FolderPickerModal({
  open,
  title,
  token,
  initialPath = '',
  vaultBaseDir = '',
  canCreateFolder,
  filePrefs,
  onUpdateFilePrefs,
  onSelect,
  onClose,
}: FolderPickerModalProps) {
  const { dict, locale } = useI18n();
  const [data, setData] = useState<FileListResponse | null>(null);
  const [addressInput, setAddressInput] = useState(initialPath || '~');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [showMkdir, setShowMkdir] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [creating, setCreating] = useState(false);

  const loadDir = useCallback(
    async (targetPath: string) => {
      setLoading(true);
      setError(null);
      try {
        const clean = targetPath.trim();
        const qs = clean ? `?path=${encodeURIComponent(clean)}` : '';
        const res = await apiFetch<FileListResponse>(`/api/files${qs}`, { token });
        setData(res);
        setAddressInput(res.absolutePath || res.currentPath || '/');
      } catch (err) {
        setError(err instanceof Error ? err.message : dict.files.errReadDir);
      } finally {
        setLoading(false);
      }
    },
    [token, dict.files.errReadDir]
  );

  useEffect(() => {
    if (!open) return;
    setSearch('');
    setShowMkdir(false);
    setNewFolderName('');
    void loadDir(initialPath || vaultBaseDir || '');
  }, [open, initialPath, vaultBaseDir, loadDir]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const hasEncfsXml = useMemo(
    () =>
      Boolean(
        data?.entries.some(
          (entry) =>
            !entry.isDir && (entry.name === '.encfs6.xml' || entry.name === 'encfs6.xml')
        )
      ),
    [data]
  );

  const visibleFolders = useMemo(
    () =>
      sortAndFilterEntries(data?.entries || [], {
        sortBy: filePrefs.fileSortBy,
        sortDir: filePrefs.fileSortDir,
        showHidden: filePrefs.showHiddenFiles,
        search,
        dirsOnly: true,
      }),
    [data, filePrefs, search]
  );

  async function handleCreateFolder(e: React.FormEvent) {
    e.preventDefault();
    const cleanName = newFolderName.trim();
    if (!cleanName || !data) return;
    setCreating(true);
    setError(null);
    try {
      const parentPath = data.absolutePath || data.currentPath;
      const res = await apiFetch<FileListResponse>('/api/files/mkdir', {
        method: 'POST',
        token,
        body: { parentPath, name: cleanName },
      });
      setData(res);
      setNewFolderName('');
      setShowMkdir(false);
      // Enter newly created folder immediately for streamlined UX
      const sep = parentPath.endsWith('/') ? '' : '/';
      const createdPath = `${parentPath}${sep}${cleanName}`;
      await loadDir(createdPath);
    } catch (err) {
      setError(err instanceof Error ? err.message : dict.files.errMkdir);
    } finally {
      setCreating(false);
    }
  }

  if (!open) return null;

  const currentResolved = data?.absolutePath || data?.currentPath || '';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl rounded-2xl bg-[#0B0F16] border border-slate-700/80 shadow-2xl overflow-hidden flex flex-col max-h-[85vh]"
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-white/[0.08] flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-white truncate">{title}</h3>
            <p className="text-xs text-[#8A96A8] mt-0.5">{dict.vaults.pickerSubtitle}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={dict.common.cancel}
            className="p-1.5 rounded-lg text-[#8A96A8] hover:text-white hover:bg-slate-800/70 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Navigation Bar */}
        <div className="px-5 py-3 border-b border-slate-800/60 bg-[#0D1117]/70 space-y-2.5">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void loadDir(addressInput);
            }}
            className="flex items-center gap-2"
          >
            <button
              type="button"
              disabled={data?.parentPath === null || data?.parentPath === undefined}
              onClick={() => {
                if (data?.parentPath !== null && data?.parentPath !== undefined) {
                  void loadDir(data.parentPath);
                }
              }}
              title={dict.files.goUp}
              className="p-2 rounded-lg bg-[#070A0F] border border-slate-800 text-[#94A3B8] hover:text-white disabled:opacity-40 shrink-0"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => void loadDir(data?.homeDir || '~')}
              title={dict.files.homeDir}
              className="p-2 rounded-lg bg-[#070A0F] border border-slate-800 text-[#14B8A6] hover:text-[#2DD4BF] shrink-0"
            >
              <Home className="w-3.5 h-3.5" />
            </button>
            {vaultBaseDir && (
              <button
                type="button"
                onClick={() => void loadDir(vaultBaseDir)}
                title={dict.vaults.pickerBaseBtn}
                className="p-2 rounded-lg bg-[#070A0F] border border-slate-800 text-[#94A3B8] hover:text-white shrink-0"
              >
                <HardDrive className="w-3.5 h-3.5" />
              </button>
            )}
            <input
              type="text"
              value={addressInput}
              onChange={(e) => setAddressInput(e.target.value)}
              placeholder={dict.files.addressPlaceholder}
              spellCheck={false}
              className="flex-1 min-w-0 px-3 py-1.5 text-xs font-mono rounded-lg bg-[#070A0F] border border-slate-800 text-white focus:outline-none focus:border-[#14B8A6]"
            />
            <button
              type="submit"
              disabled={loading}
              className="flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg bg-[#14B8A6]/15 border border-[#14B8A6]/40 text-[#5EEAD4] hover:bg-[#14B8A6]/25 shrink-0"
            >
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </form>

          <div className="flex flex-wrap items-center gap-2 justify-between">
            <div className="relative flex-1 min-w-[160px]">
              <Search className="w-3.5 h-3.5 text-[#64748B] absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={dict.files.filterPlaceholder}
                className="w-full pl-8 pr-3 py-1.5 text-xs rounded-lg bg-[#070A0F] border border-slate-800 text-white placeholder:text-[#64748B] focus:outline-none focus:border-[#14B8A6]"
              />
            </div>

            <div className="flex items-center gap-2">
              <FileSortMenu prefs={filePrefs} onChange={onUpdateFilePrefs} align="right" />
              {canCreateFolder && (
                <button
                  type="button"
                  onClick={() => setShowMkdir((v) => !v)}
                  className="flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-700/80 text-[#CBD5E1] hover:text-white hover:border-[#14B8A6]/50 whitespace-nowrap"
                >
                  <FolderPlus className="w-3.5 h-3.5 text-[#14B8A6]" />
                  <span>{dict.files.newFolder}</span>
                </button>
              )}
            </div>
          </div>

          {showMkdir && canCreateFolder && (
            <form onSubmit={handleCreateFolder} className="flex items-center gap-2 pt-1">
              <input
                type="text"
                required
                autoFocus
                value={newFolderName}
                onChange={(e) => setNewFolderName(e.target.value)}
                placeholder={dict.vaults.pickerNewFolderPlaceholder}
                className="flex-1 min-w-0 px-3 py-1.5 text-xs font-mono rounded-lg bg-[#070A0F] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
              />
              <button
                type="submit"
                disabled={creating}
                className="px-3 py-1.5 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] disabled:opacity-60 whitespace-nowrap"
              >
                {dict.common.create}
              </button>
            </form>
          )}
        </div>

        {/* Status / EncFS Detection */}
        {hasEncfsXml && (
          <div className="px-5 py-2 bg-[#14B8A6]/10 border-b border-[#14B8A6]/25 flex items-center gap-2 text-xs text-[#5EEAD4]">
            <Lock className="w-3.5 h-3.5 shrink-0" />
            <span>{dict.vaults.pickerEncfsDetected}</span>
          </div>
        )}

        {error && (
          <div className="px-5 py-2.5 bg-[#EF4444]/10 border-b border-[#EF4444]/25 text-xs text-[#FCA5A5]">
            {error}
          </div>
        )}

        {/* Folders list */}
        <div className="flex-1 overflow-y-auto min-h-[220px] divide-y divide-slate-800/40">
          {loading ? (
            <div className="p-5 space-y-2.5 animate-pulse">
              {[1, 2, 3, 4].map((i) => (
                <div key={i} className="h-9 rounded-lg bg-[#161D28]" />
              ))}
            </div>
          ) : visibleFolders.length === 0 ? (
            <div className="px-5 py-12 text-center text-xs text-[#8A96A8]">
              {dict.vaults.pickerNoSubfolders}
            </div>
          ) : (
            visibleFolders.map((folder) => (
              <button
                key={folder.relativePath}
                type="button"
                onClick={() => void loadDir(folder.relativePath)}
                className="w-full px-5 py-2.5 flex items-center justify-between gap-3 text-left hover:bg-[#141A23] transition-colors group"
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <Folder className="w-4 h-4 text-[#14B8A6] shrink-0" />
                  <span className="text-xs font-medium text-white truncate group-hover:text-[#5EEAD4]">
                    {folder.name}
                  </span>
                </span>
                <span className="text-[11px] font-mono tabular-nums text-[#64748B] shrink-0">
                  {formatDateTime(folder.modifiedAt, locale)}
                </span>
              </button>
            ))
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-white/[0.08] bg-[#0D1117]/80 flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1 text-xs">
            <div className="text-[10px] uppercase tracking-wider text-[#64748B]">
              {dict.vaults.pickerCurrentLabel}
            </div>
            <div className="font-mono text-[#CBD5E1] truncate" title={currentResolved}>
              {currentResolved || '—'}
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-2 text-xs font-medium rounded-lg border border-slate-700/70 text-[#CBD5E1] hover:text-white"
            >
              {dict.common.cancel}
            </button>
            <button
              type="button"
              disabled={!currentResolved || loading}
              onClick={() => {
                onSelect(currentResolved, { hasEncfsXml });
                onClose();
              }}
              className="flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] disabled:opacity-50 whitespace-nowrap"
            >
              <Check className="w-3.5 h-3.5" />
              {dict.vaults.pickerSelectBtn}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

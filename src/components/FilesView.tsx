import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Code2,
  Copy,
  Download,
  Eye,
  FileCode2,
  FileText,
  Film,
  Folder,
  FolderPlus,
  Home,
  Image as ImageIcon,
  LayoutGrid,
  List,
  Lock,
  LockOpen,
  Maximize2,
  Minimize2,
  MoreVertical,
  Pencil,
  RefreshCw,
  Save,
  Search,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type {
  EncryptedVault,
  FileEntry,
  FileListResponse,
  FilePreviewResponse,
  UserFilePrefs,
} from '../shared/types.ts';
import { apiFetch } from '../lib/api.ts';
import { sortAndFilterEntries } from '../lib/fileSort.ts';
import { formatBytes, formatDateTime } from '../lib/format.ts';
import { renderHighlightedCode } from '../lib/highlight.tsx';
import { useI18n } from '../i18n/I18nContext.tsx';
import { FileSortMenu } from './FileSortMenu.tsx';

interface FilesViewProps {
  token: string;
  initialPath?: string;
  canManage: boolean;
  canManageVaults: boolean;
  filePrefs: UserFilePrefs;
  onUpdateFilePrefs: (next: Partial<UserFilePrefs>) => void;
  onNotify: (message: string, tone?: 'info' | 'error') => void;
}

type ViewerState =
  | { kind: 'text'; data: FilePreviewResponse }
  | { kind: 'image'; entry: FileEntry; objectUrl: string }
  | { kind: 'video'; entry: FileEntry; streamUrl: string };

function renderEntryIcon(entry: FileEntry, sizeClass = 'w-4 h-4') {
  if (entry.isDir) return <Folder className={`${sizeClass} text-[#14B8A6] shrink-0`} />;
  if (entry.mediaKind === 'image') return <ImageIcon className={`${sizeClass} text-[#60A5FA] shrink-0`} />;
  if (entry.mediaKind === 'video') return <Film className={`${sizeClass} text-[#C084FC] shrink-0`} />;
  if (
    entry.language &&
    entry.language !== 'Texto plano' &&
    entry.language !== 'Plain text' &&
    entry.language !== 'Logs'
  ) {
    return <FileCode2 className={`${sizeClass} text-[#5EEAD4] shrink-0`} />;
  }
  return <FileText className={`${sizeClass} text-[#94A3B8] shrink-0`} />;
}

export function FilesView({
  token,
  initialPath = '',
  canManage,
  canManageVaults,
  filePrefs,
  onUpdateFilePrefs,
  onNotify,
}: FilesViewProps) {
  const { dict, locale, fmt } = useI18n();
  const [currentPath, setCurrentPath] = useState(initialPath);
  const [addressInput, setAddressInput] = useState(initialPath);
  const [data, setData] = useState<FileListResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [viewMode, setViewMode] = useState<'list' | 'grid'>('list');

  // Vaults quick bar
  const [vaults, setVaults] = useState<EncryptedVault[]>([]);
  const [unlockVault, setUnlockVault] = useState<EncryptedVault | null>(null);
  const [vaultPassphrase, setVaultPassphrase] = useState('');
  const [vaultBusyId, setVaultBusyId] = useState<string | null>(null);

  // Unified viewer (text/code editor, image, video)
  const [viewer, setViewer] = useState<ViewerState | null>(null);
  const [viewerLoading, setViewerLoading] = useState(false);
  const [editMode, setEditMode] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [imageZoomed, setImageZoomed] = useState(false);

  const [showMkdir, setShowMkdir] = useState(false);
  const [folderName, setFolderName] = useState('');
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [openSeq, setOpenSeq] = useState(0);

  // Right-click context menu & inline rename
  const [contextMenu, setContextMenu] = useState<{
    x: number;
    y: number;
    entry: FileEntry | null;
  } | null>(null);
  const [renameTarget, setRenameTarget] = useState<FileEntry | null>(null);
  const [renameValue, setRenameValue] = useState('');

  const imageUrlRef = useRef<string | null>(null);
  const gutterRef = useRef<HTMLDivElement | null>(null);
  const editorRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const uploadDirRef = useRef<string>('');
  const viewerPanelRef = useRef<HTMLDivElement | null>(null);

  const clearViewer = useCallback(() => {
    if (imageUrlRef.current) {
      URL.revokeObjectURL(imageUrlRef.current);
      imageUrlRef.current = null;
    }
    setViewer(null);
    setEditMode(false);
    setDraft('');
    setImageZoomed(false);
  }, []);

  useEffect(() => {
    return () => {
      if (imageUrlRef.current) {
        URL.revokeObjectURL(imageUrlRef.current);
        imageUrlRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    setCurrentPath(initialPath);
  }, [initialPath]);

  const loadVaults = useCallback(async () => {
    try {
      const res = await apiFetch<{ vaults: EncryptedVault[] }>('/api/vaults', { token });
      setVaults(res.vaults);
    } catch {
      // Silently ignore if vaults endpoint unavailable
    }
  }, [token]);

  const loadDir = useCallback(
    async (relPath: string) => {
      setLoading(true);
      try {
        const qs = relPath ? `?path=${encodeURIComponent(relPath)}` : '';
        const res = await apiFetch<FileListResponse>(`/api/files${qs}`, { token });
        setData(res);
        setCurrentPath(res.currentPath);
        setAddressInput(res.absolutePath || res.currentPath || '/');
      } catch (err) {
        onNotify(err instanceof Error ? err.message : dict.files.errReadDir, 'error');
      } finally {
        setLoading(false);
      }
    },
    [token, onNotify, dict.files.errReadDir]
  );

  const navigateTo = useCallback(
    (target: string) => {
      const clean = target.trim();
      setAddressInput(clean || '~');
      void loadDir(clean);
    },
    [loadDir]
  );

  useEffect(() => {
    void loadDir(initialPath);
  }, [initialPath, loadDir]);

  useEffect(() => {
    void loadVaults();
  }, [loadVaults]);

  // Close context menu on outside click, Escape, or scroll
  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
    };
    window.addEventListener('click', close);
    window.addEventListener('scroll', close, true);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('keydown', onKey);
    };
  }, [contextMenu]);

  function openEntryContextMenu(e: React.MouseEvent, entry: FileEntry) {
    e.preventDefault();
    e.stopPropagation();
    const menuWidth = 220;
    const menuHeight = 270;
    const x = Math.min(e.clientX, window.innerWidth - menuWidth - 12);
    const y = Math.min(e.clientY, window.innerHeight - menuHeight - 12);
    setContextMenu({ x: Math.max(8, x), y: Math.max(8, y), entry });
  }

  function openDirContextMenu(e: React.MouseEvent) {
    if (!canManage) return;
    e.preventDefault();
    e.stopPropagation();
    const menuWidth = 220;
    const menuHeight = 140;
    const x = Math.min(e.clientX, window.innerWidth - menuWidth - 12);
    const y = Math.min(e.clientY, window.innerHeight - menuHeight - 12);
    setContextMenu({ x: Math.max(8, x), y: Math.max(8, y), entry: null });
  }

  function triggerUpload(targetDir: string) {
    if (!canManage || uploading) return;
    uploadDirRef.current = targetDir;
    fileInputRef.current?.click();
  }

  async function handleFileInputChange(e: React.ChangeEvent<HTMLInputElement>) {
    const selectedFiles = Array.from(e.target.files || []);
    e.target.value = '';
    if (selectedFiles.length === 0) return;

    const targetDir = uploadDirRef.current || currentPath || data?.homeDir || '';
    setUploading(true);
    let uploadedCount = 0;
    let lastUploadedName = '';
    let lastListing: FileListResponse | null = null;
    try {
      for (const file of selectedFiles) {
        const qs = new URLSearchParams({ path: targetDir, name: file.name }).toString();
        const response = await fetch(`/api/files/upload?${qs}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/octet-stream',
          },
          body: file,
        });
        const body = (await response.json().catch(() => ({}))) as {
          error?: string;
          detail?: string;
          listing?: FileListResponse;
        };
        if (!response.ok) {
          throw new Error(body.error || body.detail || dict.files.errUpload);
        }
        uploadedCount += 1;
        lastUploadedName = file.name;
        if (body.listing) {
          lastListing = body.listing;
        }
      }
      if (lastListing && lastListing.currentPath === currentPath) {
        setData(lastListing);
      } else {
        await loadDir(currentPath);
      }
      if (uploadedCount === 1) {
        onNotify(fmt(dict.files.uploadedToast, { name: lastUploadedName }), 'info');
      } else if (uploadedCount > 1) {
        onNotify(fmt(dict.files.uploadedMultipleToast, { count: uploadedCount }), 'info');
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.files.errUpload, 'error');
      if (uploadedCount > 0) {
        await loadDir(currentPath);
      }
    } finally {
      setUploading(false);
    }
  }

  async function handleCopyPath(relPath: string) {
    const formatted = relPath.startsWith('/') ? relPath : `/${relPath}`;
    try {
      await navigator.clipboard.writeText(formatted);
      onNotify(dict.files.copiedPath, 'info');
    } catch {
      onNotify(formatted, 'info');
    }
  }

  async function handleRenameSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!renameTarget || !renameValue.trim()) return;
    setBusy(true);
    try {
      const res = await apiFetch<{ entry: { relativePath: string; name: string } }>(
        '/api/files/rename',
        {
          method: 'POST',
          token,
          body: { path: renameTarget.relativePath, newName: renameValue.trim() },
        }
      );
      if (activeViewerRelPath === renameTarget.relativePath) {
        clearViewer();
      }
      setRenameTarget(null);
      setRenameValue('');
      onNotify(fmt(dict.files.renamedToast, { name: res.entry.name }), 'info');
      await loadDir(currentPath);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.files.errRename, 'error');
    } finally {
      setBusy(false);
    }
  }

  const handleSave = useCallback(async () => {
    if (!viewer || viewer.kind !== 'text' || !viewer.data.editable || !canManage) return;
    setSaving(true);
    try {
      const updated = await apiFetch<FilePreviewResponse>('/api/files/save', {
        method: 'PUT',
        token,
        body: { path: viewer.data.relativePath, content: draft },
      });
      setViewer({ kind: 'text', data: updated });
      setDraft(updated.content);
      onNotify(fmt(dict.files.savedToast, { name: updated.name }), 'info');
      void loadDir(currentPath);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.files.errSave, 'error');
    } finally {
      setSaving(false);
    }
  }, [viewer, canManage, token, draft, onNotify, loadDir, currentPath, dict.files.savedToast, dict.files.errSave, fmt]);

  // Ctrl+S / Cmd+S shortcut while editing
  useEffect(() => {
    if (!editMode || !viewer || viewer.kind !== 'text') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (!saving && draft !== viewer.data.content) {
          void handleSave();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [editMode, viewer, saving, draft, handleSave]);

  async function handleOpenFile(entry: FileEntry, startInEdit = false) {
    if (entry.isDir) {
      clearViewer();
      navigateTo(entry.relativePath);
      return;
    }

    if (entry.mediaKind === 'image') {
      clearViewer();
      setViewerLoading(true);
      setOpenSeq((n) => n + 1);
      try {
        const response = await fetch(
          `/api/files/download?path=${encodeURIComponent(entry.relativePath)}`,
          { headers: { Authorization: `Bearer ${token}` } }
        );
        if (!response.ok) {
          const body = (await response.json().catch(() => ({}))) as { error?: string };
          throw new Error(body.error || dict.files.errImage);
        }
        const blob = await response.blob();
        const objectUrl = URL.createObjectURL(blob);
        imageUrlRef.current = objectUrl;
        setViewer({ kind: 'image', entry, objectUrl });
      } catch (err) {
        onNotify(err instanceof Error ? err.message : dict.files.errImage, 'error');
      } finally {
        setViewerLoading(false);
      }
      return;
    }

    if (entry.mediaKind === 'video') {
      clearViewer();
      setViewerLoading(true);
      setOpenSeq((n) => n + 1);
      try {
        const res = await apiFetch<{ ticket: string }>('/api/files/media-ticket', {
          method: 'POST',
          token,
          body: { path: entry.relativePath },
        });
        setViewer({
          kind: 'video',
          entry,
          streamUrl: `/api/files/stream?ticket=${encodeURIComponent(res.ticket)}`,
        });
      } catch (err) {
        onNotify(err instanceof Error ? err.message : dict.files.errVideo, 'error');
      } finally {
        setViewerLoading(false);
      }
      return;
    }

    if (!entry.previewable) {
      onNotify(dict.files.binaryNotice, 'info');
      return;
    }

    clearViewer();
    setViewerLoading(true);
    setOpenSeq((n) => n + 1);
    try {
      const res = await apiFetch<FilePreviewResponse>(
        `/api/files/preview?path=${encodeURIComponent(entry.relativePath)}`,
        { token }
      );
      setViewer({ kind: 'text', data: res });
      setDraft(res.content);
      setEditMode(Boolean(startInEdit && canManage && res.editable));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.files.errPreview, 'error');
    } finally {
      setViewerLoading(false);
    }
  }

  async function handleDownload(entry: { relativePath: string; name: string }) {
    try {
      const response = await fetch(
        `/api/files/download?path=${encodeURIComponent(entry.relativePath)}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || dict.files.errDownload);
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = entry.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.files.errDownload, 'error');
    }
  }

  async function handleMkdir(e: React.FormEvent) {
    e.preventDefault();
    if (!folderName.trim()) return;
    setBusy(true);
    try {
      const res = await apiFetch<FileListResponse>('/api/files/mkdir', {
        method: 'POST',
        token,
        body: { parentPath: currentPath, name: folderName.trim() },
      });
      setData(res);
      setFolderName('');
      setShowMkdir(false);
      onNotify(dict.files.folderCreated, 'info');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.files.errMkdir, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleDelete(entry: FileEntry) {
    setBusy(true);
    try {
      await apiFetch(`/api/files?path=${encodeURIComponent(entry.relativePath)}`, {
        method: 'DELETE',
        token,
      });
      if (
        (viewer?.kind === 'text' && viewer.data.relativePath === entry.relativePath) ||
        ((viewer?.kind === 'image' || viewer?.kind === 'video') &&
          viewer.entry.relativePath === entry.relativePath)
      ) {
        clearViewer();
      }
      onNotify(fmt(dict.files.deletedToast, { name: entry.name }), 'info');
      await loadDir(currentPath);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.files.errDelete, 'error');
    } finally {
      setBusy(false);
    }
  }

  async function handleOpenVault(e: React.FormEvent) {
    e.preventDefault();
    if (!unlockVault) return;
    setVaultBusyId(`open:${unlockVault.id}`);
    try {
      const res = await apiFetch<{ message: string; vaults: EncryptedVault[] }>(
        `/api/vaults/${unlockVault.id}/open`,
        {
          method: 'POST',
          token,
          body: { passphrase: vaultPassphrase },
        }
      );
      setVaults(res.vaults);
      setVaultPassphrase('');
      setUnlockVault(null);
      onNotify(res.message, 'info');
      await loadDir(currentPath);
    } catch (err) {
      setVaultPassphrase('');
      onNotify(err instanceof Error ? err.message : dict.files.errOpenVault, 'error');
    } finally {
      setVaultBusyId(null);
    }
  }

  async function handleCloseVault(vault: EncryptedVault) {
    setVaultBusyId(`close:${vault.id}`);
    try {
      const res = await apiFetch<{ message: string; vaults: EncryptedVault[] }>(
        `/api/vaults/${vault.id}/close`,
        { method: 'POST', token }
      );
      setVaults(res.vaults);
      onNotify(res.message, 'info');
      if (
        (vault.relativeMountPath &&
          (currentPath === vault.relativeMountPath ||
            currentPath.startsWith(`${vault.relativeMountPath}/`))) ||
        currentPath === vault.mountDir ||
        currentPath.startsWith(`${vault.mountDir}/`)
      ) {
        clearViewer();
        void loadDir(data?.homeDir || '');
      } else {
        await loadDir(currentPath);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : dict.files.errCloseVault, 'error');
    } finally {
      setVaultBusyId(null);
    }
  }

  function handleEditorKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Tab') {
      e.preventDefault();
      const target = e.currentTarget;
      const start = target.selectionStart;
      const end = target.selectionEnd;
      const next = `${draft.slice(0, start)}  ${draft.slice(end)}`;
      setDraft(next);
      window.requestAnimationFrame(() => {
        if (editorRef.current) {
          editorRef.current.selectionStart = start + 2;
          editorRef.current.selectionEnd = start + 2;
        }
      });
    }
  }

  const isAbsCurrent = currentPath.startsWith('/');
  const breadcrumbs = currentPath && currentPath !== '/'
    ? currentPath
        .split('/')
        .filter(Boolean)
        .map((part, idx, arr) => ({
          label: part,
          path: `${isAbsCurrent ? '/' : ''}${arr.slice(0, idx + 1).join('/')}`,
        }))
    : [];

  const filteredEntries = useMemo(
    () =>
      sortAndFilterEntries(data?.entries || [], {
        sortBy: filePrefs.fileSortBy,
        sortDir: filePrefs.fileSortDir,
        showHidden: filePrefs.showHiddenFiles,
        search,
      }),
    [data, filePrefs, search]
  );

  const isDirty = viewer?.kind === 'text' && draft !== viewer.data.content;
  const lineCount = useMemo(() => draft.split('\n').length, [draft]);
  const hasViewerPanel = Boolean(viewer || viewerLoading);

  const activeViewerName =
    viewer?.kind === 'text'
      ? viewer.data.name
      : viewer?.kind === 'image' || viewer?.kind === 'video'
        ? viewer.entry.name
        : dict.common.loading;

  const activeViewerRelPath =
    viewer?.kind === 'text'
      ? viewer.data.relativePath
      : viewer?.kind === 'image' || viewer?.kind === 'video'
        ? viewer.entry.relativePath
        : null;

  // On mobile/stacked layout (< xl), scroll smoothly down to the viewer panel when a file is opened
  useEffect(() => {
    if (!hasViewerPanel || openSeq === 0) return;
    if (typeof window === 'undefined' || window.innerWidth >= 1280) return;
    const frame = window.requestAnimationFrame(() => {
      viewerPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [hasViewerPanel, openSeq]);

  return (
    <div className="space-y-5">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={handleFileInputChange}
      />

      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-white">{dict.files.title}</h2>
          <p className="text-sm text-[#8A96A8] mt-0.5">{dict.files.subtitle}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={() => {
              void loadDir(currentPath);
              void loadVaults();
            }}
            className="flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-slate-700/70 text-[#CBD5E1] hover:text-white transition-colors whitespace-nowrap"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            {dict.common.refresh}
          </button>
          {canManage && (
            <>
              <button
                type="button"
                disabled={uploading}
                onClick={() => triggerUpload(currentPath)}
                className="flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg border border-[#14B8A6]/45 bg-[#14B8A6]/12 text-[#5EEAD4] hover:bg-[#14B8A6]/22 disabled:opacity-60 transition-colors whitespace-nowrap"
              >
                <Upload className="w-3.5 h-3.5" />
                {uploading ? dict.files.uploading : dict.files.uploadBtn}
              </button>
              <button
                onClick={() => setShowMkdir((v) => !v)}
                className="flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] transition-colors whitespace-nowrap"
              >
                {showMkdir ? <X className="w-3.5 h-3.5" /> : <FolderPlus className="w-3.5 h-3.5" />}
                {showMkdir ? dict.common.cancel : dict.files.newFolder}
              </button>
            </>
          )}
        </div>
      </div>

      {/* Private EncFS Vaults Quick Bar */}
      {vaults.length > 0 && (
        <div className="surface-card rounded-xl p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-medium text-[#CBD5E1]">
              <Lock className="w-3.5 h-3.5 text-[#14B8A6]" />
              <span>{dict.files.myVaults}</span>
              <span className="text-[#64748B]">·</span>
              <span className="text-[#7C8BA1] font-normal">{dict.files.exclusiveAccess}</span>
            </div>
          </div>

          <div className="flex flex-wrap gap-2.5">
            {vaults.map((vault) => (
              <div
                key={vault.id}
                className="flex items-center gap-2.5 px-3 py-2 rounded-lg bg-[#0D1117] border border-slate-800/80 text-xs"
              >
                {vault.mounted ? (
                  <LockOpen className="w-3.5 h-3.5 text-[#5EEAD4] shrink-0" />
                ) : (
                  <Lock className="w-3.5 h-3.5 text-[#7C8BA1] shrink-0" />
                )}
                <span className="font-medium text-white truncate max-w-[160px]">{vault.name}</span>
                <span className="text-slate-700" aria-hidden="true">·</span>
                <span className={vault.mounted ? 'text-[#5EEAD4]' : 'text-[#8A96A8]'}>
                  {vault.mounted ? dict.files.open : dict.files.closed}
                </span>

                {vault.mounted && (
                  <button
                    onClick={() => {
                      clearViewer();
                      navigateTo(vault.mountDir || vault.relativeMountPath || '');
                    }}
                    className="ml-1 text-[#5EEAD4] hover:text-[#99F6E4] font-medium whitespace-nowrap"
                  >
                    {dict.files.explore}
                  </button>
                )}

                {canManageVaults && !vault.mounted && (
                  <button
                    onClick={() => {
                      setUnlockVault(vault);
                      setVaultPassphrase('');
                    }}
                    className="ml-1 px-2.5 py-1 rounded-md bg-[#14B8A6]/15 text-[#5EEAD4] hover:bg-[#14B8A6]/25 transition-colors whitespace-nowrap"
                  >
                    {dict.files.unlock}
                  </button>
                )}

                {canManageVaults && vault.mounted && (
                  <button
                    disabled={vaultBusyId === `close:${vault.id}`}
                    onClick={() => void handleCloseVault(vault)}
                    className="ml-1 px-2.5 py-1 rounded-md border border-[#F59E0B]/35 text-[#FBBF24] hover:bg-[#F59E0B]/10 transition-colors disabled:opacity-50 whitespace-nowrap"
                  >
                    {vaultBusyId === `close:${vault.id}` ? dict.files.locking : dict.files.lock}
                  </button>
                )}
              </div>
            ))}
          </div>

          {unlockVault && (
            <form
              onSubmit={handleOpenVault}
              className="pt-3 border-t border-slate-800/70 flex flex-wrap items-center gap-2.5"
            >
              <span className="text-xs text-[#CBD5E1] whitespace-nowrap">
                {dict.files.unlockVaultPrefix} <strong className="text-white">{unlockVault.name}</strong>:
              </span>
              <input
                type="password"
                required
                autoFocus
                value={vaultPassphrase}
                onChange={(e) => setVaultPassphrase(e.target.value)}
                placeholder={dict.files.passphrasePlaceholder}
                className="flex-1 min-w-0 w-full sm:w-auto sm:min-w-[200px] px-3 py-1.5 text-xs rounded-lg bg-[#070A0F] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
              />
              <button
                type="submit"
                disabled={vaultBusyId === `open:${unlockVault.id}`}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] disabled:opacity-60 whitespace-nowrap"
              >
                <LockOpen className="w-3.5 h-3.5" />
                {vaultBusyId === `open:${unlockVault.id}` ? dict.files.unlocking : dict.files.unlockBtn}
              </button>
              <button
                type="button"
                onClick={() => {
                  setUnlockVault(null);
                  setVaultPassphrase('');
                }}
                className="p-1.5 text-[#8A96A8] hover:text-white"
                aria-label={dict.files.cancelUnlock}
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </form>
          )}
        </div>
      )}

      {renameTarget && canManage && (
        <form
          onSubmit={handleRenameSubmit}
          className="surface-card rounded-xl p-4 flex flex-wrap gap-3 items-end border-[#14B8A6]/40"
        >
          <div className="flex-1 min-w-0 w-full sm:w-auto sm:min-w-[200px]">
            <label className="block text-xs text-[#8A96A8] mb-1.5">
              {dict.files.renameTitle} <span className="font-mono text-white">{renameTarget.name}</span>
            </label>
            <input
              required
              autoFocus
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              className="w-full px-3 py-2 text-sm font-mono rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
            />
          </div>
          <button
            type="submit"
            disabled={busy}
            className="px-4 py-2 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] disabled:opacity-60"
          >
            {dict.files.saveName}
          </button>
          <button
            type="button"
            onClick={() => {
              setRenameTarget(null);
              setRenameValue('');
            }}
            className="px-3 py-2 text-xs font-medium rounded-lg border border-slate-700/70 text-[#CBD5E1] hover:text-white"
          >
            {dict.common.cancel}
          </button>
        </form>
      )}

      {showMkdir && canManage && (
        <form onSubmit={handleMkdir} className="surface-card rounded-xl p-4 flex flex-wrap gap-3 items-end">
          <div className="flex-1 min-w-0 w-full sm:w-auto sm:min-w-[200px]">
            <label className="block text-xs text-[#8A96A8] mb-1.5">{dict.files.folderNameLabel}</label>
            <input
              required
              autoFocus
              value={folderName}
              onChange={(e) => setFolderName(e.target.value)}
              placeholder={dict.files.folderPlaceholder}
              className="w-full px-3 py-2 text-sm rounded-lg bg-[#0D1117] border border-slate-700/70 text-white focus:outline-none focus:border-[#14B8A6]"
            />
          </div>
          <button
            type="submit"
            disabled={busy}
            className="px-4 py-2 text-xs font-medium rounded-lg bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] disabled:opacity-60 transition-colors"
          >
            {dict.common.create}
          </button>
        </form>
      )}

      {/* Address Bar, Breadcrumbs & Toolbar */}
      <div className="surface-card rounded-xl px-4 py-3 space-y-2.5">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            navigateTo(addressInput);
          }}
          className="flex items-center gap-2"
        >
          <button
            type="button"
            disabled={data?.parentPath === null || data?.parentPath === undefined}
            onClick={() => {
              if (data?.parentPath !== null && data?.parentPath !== undefined) {
                navigateTo(data.parentPath);
              }
            }}
            title={dict.files.goUp}
            className="p-2 rounded-lg bg-[#0D1117] border border-slate-800 text-[#94A3B8] hover:text-white hover:border-slate-700 disabled:opacity-40 transition-colors shrink-0"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => navigateTo(data?.homeDir || '~')}
            title={dict.files.homeDir}
            className="p-2 rounded-lg bg-[#0D1117] border border-slate-800 text-[#14B8A6] hover:text-[#2DD4BF] hover:border-slate-700 transition-colors shrink-0"
          >
            <Home className="w-3.5 h-3.5" />
          </button>
          <input
            type="text"
            aria-label={dict.files.addressBarAria}
            value={addressInput}
            onChange={(e) => setAddressInput(e.target.value)}
            placeholder={dict.files.addressPlaceholder}
            spellCheck={false}
            className="flex-1 min-w-0 px-3 py-1.5 text-xs font-mono rounded-lg bg-[#0D1117] border border-slate-800 text-white placeholder:text-[#64748B] focus:outline-none focus:border-[#14B8A6]"
          />
          <button
            type="submit"
            disabled={loading}
            className="flex items-center gap-1 px-3 py-1.5 text-xs font-medium rounded-lg bg-[#14B8A6]/15 border border-[#14B8A6]/40 text-[#5EEAD4] hover:bg-[#14B8A6]/25 disabled:opacity-50 transition-colors shrink-0"
          >
            <span>{dict.files.goToPath}</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </form>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-1.5 flex-wrap text-xs font-mono min-w-0">
            <button
              onClick={() => navigateTo('/')}
              className="text-[#14B8A6] hover:text-[#2DD4BF] font-medium"
            >
              {data?.rootLabel || '/'}
            </button>
            {breadcrumbs.map((bc) => (
              <React.Fragment key={bc.path}>
                <span className="text-slate-600">/</span>
                <button
                  onClick={() => navigateTo(bc.path)}
                  className="text-[#CBD5E1] hover:text-white truncate max-w-[160px]"
                >
                  {bc.label}
                </button>
              </React.Fragment>
            ))}
          </div>

        <div className="flex items-center gap-2 w-full sm:w-auto">
          <div className="relative flex-1 sm:w-52">
            <Search className="w-3.5 h-3.5 text-[#64748B] absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={dict.files.filterPlaceholder}
              className="w-full pl-8 pr-3 py-1.5 text-xs rounded-lg bg-[#0D1117] border border-slate-800 text-white placeholder:text-[#64748B] focus:outline-none focus:border-[#14B8A6]"
            />
          </div>
          <FileSortMenu prefs={filePrefs} onChange={onUpdateFilePrefs} align="right" />
          <div className="flex items-center p-0.5 rounded-lg bg-[#0D1117] border border-slate-800 shrink-0">
            <button
              onClick={() => setViewMode('list')}
              aria-label={dict.files.listView}
              className={`p-1.5 rounded-md transition-colors ${
                viewMode === 'list' ? 'bg-[#1C2432] text-white' : 'text-[#64748B] hover:text-white'
              }`}
            >
              <List className="w-3.5 h-3.5" />
            </button>
            <button
              onClick={() => setViewMode('grid')}
              aria-label={dict.files.gridView}
              className={`p-1.5 rounded-md transition-colors ${
                viewMode === 'grid' ? 'bg-[#1C2432] text-white' : 'text-[#64748B] hover:text-white'
              }`}
            >
              <LayoutGrid className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
        </div>
      </div>

      {/* Main Responsive Layout */}
      <div className={`grid gap-5 ${hasViewerPanel ? 'grid-cols-1 xl:grid-cols-12' : 'grid-cols-1'}`}>
        <div
          onContextMenu={openDirContextMenu}
          className={`surface-card rounded-xl overflow-hidden ${hasViewerPanel ? 'xl:col-span-5' : ''}`}
        >
          {loading ? (
            <div className="p-6 space-y-3 animate-pulse">
              {[1, 2, 3, 4].map((i) => (
                <div key={i} className="h-9 bg-[#161D28] rounded" />
              ))}
            </div>
          ) : filteredEntries.length === 0 ? (
            <div className="px-6 py-12 text-center text-xs text-[#8A96A8]">
              {dict.files.emptyDir}
            </div>
          ) : viewMode === 'grid' ? (
            <div className="p-4 grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
              {filteredEntries.map((entry) => {
                const selected = activeViewerRelPath === entry.relativePath;
                return (
                  <button
                    key={entry.relativePath}
                    onClick={() => void handleOpenFile(entry)}
                    onContextMenu={(e) => openEntryContextMenu(e, entry)}
                    className={`text-left p-3.5 rounded-lg border transition-colors flex flex-col gap-2 min-w-0 ${
                      selected
                        ? 'bg-[#14B8A6]/12 border-[#14B8A6]/70'
                        : 'bg-[#0D1117] border-slate-800/80 hover:border-[#14B8A6]/45 hover:bg-[#141D2A]'
                    }`}
                  >
                    {renderEntryIcon(entry, 'w-5 h-5')}
                    <div
                      className={`text-xs truncate w-full ${
                        selected ? 'font-semibold text-[#5EEAD4]' : 'font-medium text-white'
                      }`}
                    >
                      {entry.name}
                    </div>
                    <div className="text-[11px] font-mono tabular-nums text-[#7C8BA1] truncate">
                      {entry.isDir
                        ? dict.files.folder
                        : entry.language &&
                            entry.language !== 'Texto plano' &&
                            entry.language !== 'Plain text'
                          ? `${entry.language} · ${formatBytes(entry.sizeBytes)}`
                          : formatBytes(entry.sizeBytes)}
                    </div>
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-slate-800/80 text-xs text-[#8A96A8] bg-[#0D1117]/60">
                    <th className="text-left font-medium px-4 py-2.5">{dict.files.colName}</th>
                    <th className="text-right font-medium px-3 py-2.5 hidden sm:table-cell">
                      {dict.files.colSize}
                    </th>
                    {!hasViewerPanel && (
                      <>
                        <th className="text-left font-medium px-3 py-2.5 hidden md:table-cell">
                          {dict.files.colType}
                        </th>
                        <th className="text-left font-medium px-3 py-2.5 hidden lg:table-cell">
                          {dict.files.colModified}
                        </th>
                      </>
                    )}
                    <th className="text-right font-medium px-4 py-2.5">{dict.files.colActions}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/50">
                  {filteredEntries.map((entry) => {
                    const selected = activeViewerRelPath === entry.relativePath;
                    return (
                      <tr
                        key={entry.relativePath}
                        onClick={() => void handleOpenFile(entry)}
                        onContextMenu={(e) => openEntryContextMenu(e, entry)}
                        aria-selected={selected}
                        className={`group/row cursor-pointer transition-colors duration-150 ${
                          selected
                            ? 'bg-[#14B8A6]/16 hover:bg-[#14B8A6]/22'
                            : 'hover:bg-[#1A2433]'
                        }`}
                      >
                        <td
                          className={`px-4 py-2.5 transition-shadow duration-150 ${
                            selected
                              ? 'shadow-[inset_3px_0_0_#14B8A6]'
                              : 'group-hover/row:shadow-[inset_2px_0_0_rgba(20,184,166,0.55)]'
                          }`}
                        >
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleOpenFile(entry);
                            }}
                            className="flex items-center gap-2.5 text-left min-w-0 w-full"
                          >
                            {renderEntryIcon(entry)}
                            <span
                              className={`text-xs truncate max-w-[160px] sm:max-w-[300px] ${
                                selected
                                  ? 'font-semibold text-[#5EEAD4]'
                                  : 'font-medium text-white group-hover/row:text-[#5EEAD4]'
                              }`}
                            >
                              {entry.name}
                            </span>
                          </button>
                        </td>
                        <td
                          className={`px-3 py-2.5 text-right font-mono text-xs tabular-nums hidden sm:table-cell whitespace-nowrap ${
                            selected ? 'text-[#CCFBF1]/85' : 'text-[#94A3B8] group-hover/row:text-[#E2E8F0]'
                          }`}
                        >
                          {entry.isDir ? '—' : formatBytes(entry.sizeBytes)}
                        </td>
                        {!hasViewerPanel && (
                          <>
                            <td
                              className={`px-3 py-2.5 text-xs hidden md:table-cell whitespace-nowrap ${
                                selected ? 'text-[#CCFBF1]/80' : 'text-[#7C8BA1] group-hover/row:text-[#CBD5E1]'
                              }`}
                            >
                              {entry.isDir
                                ? dict.files.folder
                                : entry.mediaKind === 'image'
                                  ? dict.files.image
                                  : entry.mediaKind === 'video'
                                    ? dict.files.video
                                    : entry.language || dict.files.binary}
                            </td>
                            <td
                              className={`px-3 py-2.5 font-mono text-[11px] tabular-nums hidden lg:table-cell whitespace-nowrap ${
                                selected ? 'text-[#CCFBF1]/75' : 'text-[#8A96A8] group-hover/row:text-[#CBD5E1]'
                              }`}
                            >
                              {formatDateTime(entry.modifiedAt, locale)}
                            </td>
                          </>
                        )}
                        <td
                          className="px-4 py-2.5"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <div className="flex items-center justify-end gap-1">
                            {!entry.isDir && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleDownload(entry);
                                }}
                                title={dict.files.download}
                                className="p-1.5 rounded-md text-[#94A3B8] hover:text-white hover:bg-slate-800/80 transition-colors"
                              >
                                <Download className="w-3.5 h-3.5" />
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                openEntryContextMenu(e, entry);
                              }}
                              title={dict.files.moreOptions}
                              aria-label={dict.files.moreOptions}
                              className="p-1.5 rounded-md text-[#94A3B8] hover:text-white hover:bg-slate-800/80 transition-colors"
                            >
                              <MoreVertical className="w-3.5 h-3.5" />
                            </button>
                            {canManage && (
                              <button
                                type="button"
                                disabled={busy}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleDelete(entry);
                                }}
                                title={dict.common.delete}
                                className="hidden sm:inline-flex p-1.5 rounded-md text-[#64748B] hover:text-[#F87171] hover:bg-[#EF4444]/10 transition-colors disabled:opacity-40"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Unified File Viewer / Code Editor / Media Player */}
        {hasViewerPanel && (
          <div
            ref={viewerPanelRef}
            className="surface-card rounded-xl overflow-hidden xl:col-span-7 flex flex-col max-h-[700px] min-h-[380px] scroll-mt-20"
          >
            <div className="px-4 py-3 border-b border-slate-800/80 bg-[#0D1117]/80 flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="text-xs font-semibold text-white truncate">
                    {activeViewerName}
                  </span>
                  {isDirty && (
                    <span className="text-[11px] font-medium text-[#FBBF24] whitespace-nowrap">
                      {dict.files.unsaved}
                    </span>
                  )}
                </div>
                <div className="text-[11px] font-mono tabular-nums text-[#7C8BA1] mt-0.5 truncate">
                  {viewer?.kind === 'text' && (
                    <>
                      {viewer.data.language} · {formatBytes(viewer.data.sizeBytes)}
                      {viewer.data.truncated ? dict.files.truncatedNote : ''}
                    </>
                  )}
                  {viewer?.kind === 'image' && (
                    <>
                      {dict.files.image} · {viewer.entry.mimeType || 'image'} ·{' '}
                      {formatBytes(viewer.entry.sizeBytes)}
                    </>
                  )}
                  {viewer?.kind === 'video' && (
                    <>
                      {dict.files.video} · {viewer.entry.mimeType || 'video'} ·{' '}
                      {formatBytes(viewer.entry.sizeBytes)}
                    </>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                {viewer?.kind === 'text' && canManage && viewer.data.editable && (
                  <>
                    <div className="flex items-center p-0.5 rounded-lg bg-[#070A0F] border border-slate-800 mr-1">
                      <button
                        onClick={() => setEditMode(false)}
                        className={`flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-md transition-colors ${
                          !editMode ? 'bg-[#1C2432] text-white' : 'text-[#8A96A8] hover:text-white'
                        }`}
                      >
                        <Eye className="w-3 h-3" />
                        {dict.files.viewTab}
                      </button>
                      <button
                        onClick={() => setEditMode(true)}
                        className={`flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-md transition-colors ${
                          editMode ? 'bg-[#1C2432] text-white' : 'text-[#8A96A8] hover:text-white'
                        }`}
                      >
                        <Code2 className="w-3 h-3" />
                        {dict.files.editTab}
                      </button>
                    </div>
                    {editMode && isDirty && (
                      <button
                        onClick={() => setDraft(viewer.data.content)}
                        className="px-2.5 py-1.5 text-[11px] font-medium rounded-md border border-slate-700/70 text-[#CBD5E1] hover:text-white whitespace-nowrap"
                      >
                        {dict.files.discard}
                      </button>
                    )}
                    {editMode && (
                      <button
                        disabled={saving || !isDirty}
                        onClick={() => void handleSave()}
                        className="flex items-center gap-1 px-3 py-1.5 text-[11px] font-medium rounded-md bg-[#14B8A6] text-[#051B18] hover:bg-[#2DD4BF] disabled:opacity-45 transition-colors whitespace-nowrap"
                      >
                        <Save className="w-3 h-3" />
                        {saving ? dict.common.saving : dict.common.save}
                      </button>
                    )}
                  </>
                )}

                {viewer?.kind === 'image' && (
                  <button
                    onClick={() => setImageZoomed((z) => !z)}
                    className="p-1.5 rounded-md text-[#94A3B8] hover:text-white hover:bg-slate-800/70"
                    title={imageZoomed ? dict.files.fitScreen : dict.files.actualSize}
                  >
                    {imageZoomed ? (
                      <Minimize2 className="w-4 h-4" />
                    ) : (
                      <Maximize2 className="w-4 h-4" />
                    )}
                  </button>
                )}

                {activeViewerRelPath && (
                  <button
                    onClick={() =>
                      void handleDownload({
                        relativePath: activeViewerRelPath,
                        name: activeViewerName,
                      })
                    }
                    className="p-1.5 rounded-md text-[#94A3B8] hover:text-white hover:bg-slate-800/70"
                    title={dict.files.downloadFile}
                  >
                    <Download className="w-4 h-4" />
                  </button>
                )}
                <button
                  onClick={clearViewer}
                  className="p-1.5 rounded-md text-[#94A3B8] hover:text-white hover:bg-slate-800/70"
                  title={dict.files.closeViewer}
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-auto bg-[#070A0F]">
              {viewerLoading ? (
                <div className="p-6 text-xs text-[#8A96A8]">{dict.files.loadingContent}</div>
              ) : viewer?.kind === 'image' ? (
                <div
                  className={`min-h-[320px] p-4 flex ${
                    imageZoomed ? 'overflow-auto items-start justify-start' : 'items-center justify-center'
                  }`}
                >
                  <img
                    src={viewer.objectUrl}
                    alt={viewer.entry.name}
                    referrerPolicy="no-referrer"
                    className={
                      imageZoomed
                        ? 'max-w-none rounded'
                        : 'max-h-[560px] max-w-full object-contain rounded'
                    }
                  />
                </div>
              ) : viewer?.kind === 'video' ? (
                <div className="min-h-[320px] p-4 flex items-center justify-center bg-black">
                  <video
                    controls
                    playsInline
                    preload="metadata"
                    src={viewer.streamUrl}
                    className="w-full max-h-[560px] rounded bg-black outline-none"
                  />
                </div>
              ) : viewer?.kind === 'text' ? (
                editMode ? (
                  <div className="flex h-[540px] bg-[#070A0F]">
                    <div
                      ref={gutterRef}
                      className="overflow-hidden select-none text-right pr-3 pl-3 py-3 text-[12px] leading-6 font-mono text-[#475569] tabular-nums border-r border-slate-800/60 shrink-0"
                    >
                      {Array.from({ length: lineCount }, (_, idx) => (
                        <div key={idx}>{idx + 1}</div>
                      ))}
                    </div>
                    <textarea
                      ref={editorRef}
                      value={draft}
                      onChange={(e) => setDraft(e.target.value)}
                      onKeyDown={handleEditorKeyDown}
                      onScroll={(e) => {
                        if (gutterRef.current) {
                          gutterRef.current.scrollTop = e.currentTarget.scrollTop;
                        }
                      }}
                      spellCheck={false}
                      aria-label={fmt(dict.files.editorAria, { name: viewer.data.name })}
                      className="flex-1 w-full h-full resize-none bg-transparent text-[#E2E8F0] font-mono text-[12px] leading-6 p-3 focus:outline-none whitespace-pre overflow-auto"
                    />
                  </div>
                ) : (
                  <div className="py-3">
                    {renderHighlightedCode(viewer.data.content, viewer.data.language)}
                  </div>
                )
              ) : null}
            </div>

            {viewer?.kind === 'text' && editMode && (
              <div className="px-4 py-2 border-t border-slate-800/70 bg-[#0D1117]/70 flex items-center justify-between text-[11px] text-[#7C8BA1] font-mono">
                <span>
                  {viewer.data.language} · {fmt(dict.files.linesCount, { count: lineCount })}
                </span>
                <span>{dict.files.editorHint}</span>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Right-click Context Menu */}
      {contextMenu && (
        <div
          role="menu"
          onClick={(e) => e.stopPropagation()}
          style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
          className="fixed z-50 w-56 rounded-xl bg-[#11161F] border border-slate-700/80 shadow-2xl py-1.5 text-xs"
        >
          <div className="px-3 py-1.5 text-[11px] font-mono text-[#7C8BA1] truncate border-b border-slate-800/80 mb-1">
            {contextMenu.entry ? contextMenu.entry.name : currentPath || '/'}
          </div>

          {contextMenu.entry && (
            <>
              <button
                role="menuitem"
                onClick={() => {
                  const target = contextMenu.entry!;
                  setContextMenu(null);
                  void handleOpenFile(target);
                }}
                className="w-full px-3 py-2 flex items-center gap-2 text-[#E2E8F0] hover:bg-slate-800/70 hover:text-white text-left"
              >
                {contextMenu.entry.isDir ? (
                  <Folder className="w-3.5 h-3.5 text-[#14B8A6]" />
                ) : (
                  <Eye className="w-3.5 h-3.5 text-[#14B8A6]" />
                )}
                <span>
                  {contextMenu.entry.isDir ? dict.files.ctxOpenFolder : dict.files.ctxViewOpen}
                </span>
              </button>

              {!contextMenu.entry.isDir &&
                canManage &&
                contextMenu.entry.mediaKind === 'text' &&
                contextMenu.entry.previewable && (
                  <button
                    role="menuitem"
                    onClick={() => {
                      const target = contextMenu.entry!;
                      setContextMenu(null);
                      void handleOpenFile(target, true);
                    }}
                    className="w-full px-3 py-2 flex items-center gap-2 text-[#E2E8F0] hover:bg-slate-800/70 hover:text-white text-left"
                  >
                    <Code2 className="w-3.5 h-3.5 text-[#5EEAD4]" />
                    <span>{dict.files.ctxEditCode}</span>
                  </button>
                )}

              {!contextMenu.entry.isDir && (
                <button
                  role="menuitem"
                  onClick={() => {
                    const target = contextMenu.entry!;
                    setContextMenu(null);
                    void handleDownload(target);
                  }}
                  className="w-full px-3 py-2 flex items-center gap-2 text-[#E2E8F0] hover:bg-slate-800/70 hover:text-white text-left"
                >
                  <Download className="w-3.5 h-3.5 text-[#94A3B8]" />
                  <span>{dict.files.ctxDownload}</span>
                </button>
              )}

              <button
                role="menuitem"
                onClick={() => {
                  const target = contextMenu.entry!;
                  setContextMenu(null);
                  void handleCopyPath(target.relativePath);
                }}
                className="w-full px-3 py-2 flex items-center gap-2 text-[#E2E8F0] hover:bg-slate-800/70 hover:text-white text-left"
              >
                <Copy className="w-3.5 h-3.5 text-[#94A3B8]" />
                <span>{dict.files.ctxCopyPath}</span>
              </button>
            </>
          )}

          {canManage && (
            <>
              <button
                role="menuitem"
                onClick={() => {
                  const destDir = contextMenu.entry?.isDir
                    ? contextMenu.entry.relativePath
                    : currentPath;
                  setContextMenu(null);
                  triggerUpload(destDir);
                }}
                className="w-full px-3 py-2 flex items-center gap-2 text-[#E2E8F0] hover:bg-slate-800/70 hover:text-white text-left"
              >
                <Upload className="w-3.5 h-3.5 text-[#5EEAD4]" />
                <span>
                  {contextMenu.entry?.isDir
                    ? dict.files.ctxUploadIntoFolder
                    : dict.files.ctxUploadHere}
                </span>
              </button>

              {!contextMenu.entry && (
                <button
                  role="menuitem"
                  onClick={() => {
                    setContextMenu(null);
                    setShowMkdir(true);
                  }}
                  className="w-full px-3 py-2 flex items-center gap-2 text-[#E2E8F0] hover:bg-slate-800/70 hover:text-white text-left"
                >
                  <FolderPlus className="w-3.5 h-3.5 text-[#14B8A6]" />
                  <span>{dict.files.newFolder}</span>
                </button>
              )}

              {contextMenu.entry && (
                <>
                  <div className="my-1 border-t border-slate-800/80" />
                  <button
                    role="menuitem"
                    onClick={() => {
                      const target = contextMenu.entry!;
                      setContextMenu(null);
                      setRenameTarget(target);
                      setRenameValue(target.name);
                    }}
                    className="w-full px-3 py-2 flex items-center gap-2 text-[#E2E8F0] hover:bg-slate-800/70 hover:text-white text-left"
                  >
                    <Pencil className="w-3.5 h-3.5 text-[#FBBF24]" />
                    <span>{dict.files.ctxRename}</span>
                  </button>
                  <button
                    role="menuitem"
                    onClick={() => {
                      const target = contextMenu.entry!;
                      setContextMenu(null);
                      void handleDelete(target);
                    }}
                    className="w-full px-3 py-2 flex items-center gap-2 text-[#FCA5A5] hover:bg-[#EF4444]/15 text-left"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>{dict.files.ctxDelete}</span>
                  </button>
                </>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

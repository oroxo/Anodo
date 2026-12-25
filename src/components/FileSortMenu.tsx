import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Check,
  Eye,
  EyeOff,
} from 'lucide-react';
import type { FileSortBy, FileSortDir, UserFilePrefs } from '../shared/types.ts';
import { useI18n } from '../i18n/I18nContext.tsx';

interface FileSortMenuProps {
  prefs: UserFilePrefs;
  onChange: (next: Partial<UserFilePrefs>) => void;
  align?: 'left' | 'right';
}

export function FileSortMenu({ prefs, onChange, align = 'right' }: FileSortMenuProps) {
  const { dict } = useI18n();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const sortOptions: Array<{ id: FileSortBy; label: string }> = [
    { id: 'name', label: dict.files.sortName },
    { id: 'modified', label: dict.files.sortModified },
    { id: 'size', label: dict.files.sortSize },
    { id: 'type', label: dict.files.sortType },
  ];

  const activeLabel =
    sortOptions.find((o) => o.id === prefs.fileSortBy)?.label || dict.files.sortName;

  function selectSort(id: FileSortBy) {
    if (prefs.fileSortBy === id) {
      const toggled: FileSortDir = prefs.fileSortDir === 'asc' ? 'desc' : 'asc';
      onChange({ fileSortDir: toggled });
    } else {
      onChange({ fileSortBy: id });
    }
  }

  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        title={dict.files.sortMenuAria}
        className={`flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap ${
          open || prefs.showHiddenFiles
            ? 'bg-[#141C28] border-[#14B8A6]/50 text-[#E2E8F0]'
            : 'bg-[#0D1117] border-slate-800 text-[#94A3B8] hover:text-white hover:border-slate-700'
        }`}
      >
        <ArrowUpDown className="w-3.5 h-3.5 text-[#14B8A6] shrink-0" />
        <span className="hidden sm:inline">{activeLabel}</span>
        {prefs.fileSortDir === 'asc' ? (
          <ArrowUp className="w-3 h-3 text-[#64748B] shrink-0" />
        ) : (
          <ArrowDown className="w-3 h-3 text-[#64748B] shrink-0" />
        )}
      </button>

      {open && (
        <div
          role="menu"
          className={`absolute z-40 mt-1.5 w-60 rounded-xl bg-[#0D1117] border border-slate-700/80 shadow-2xl py-2 ${
            align === 'right' ? 'right-0' : 'left-0'
          }`}
        >
          <div className="px-3 pb-1.5 text-[10px] font-semibold uppercase tracking-wider text-[#64748B]">
            {dict.files.sortByLabel}
          </div>
          {sortOptions.map((opt) => {
            const active = prefs.fileSortBy === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                role="menuitemradio"
                aria-checked={active}
                onClick={() => selectSort(opt.id)}
                className={`w-full flex items-center justify-between px-3 py-2 text-xs transition-colors ${
                  active
                    ? 'bg-[#14B8A6]/12 text-[#5EEAD4]'
                    : 'text-[#CBD5E1] hover:bg-slate-800/70 hover:text-white'
                }`}
              >
                <span>{opt.label}</span>
                {active && <Check className="w-3.5 h-3.5 text-[#5EEAD4]" />}
              </button>
            );
          })}

          <div className="my-2 border-t border-slate-800/80" />

          <div className="px-3 pb-1.5 text-[10px] font-semibold uppercase tracking-wider text-[#64748B]">
            {dict.files.sortDirectionLabel}
          </div>
          <div className="px-2 grid grid-cols-2 gap-1.5">
            <button
              type="button"
              onClick={() => onChange({ fileSortDir: 'asc' })}
              className={`flex items-center justify-center gap-1 px-2 py-1.5 text-[11px] font-medium rounded-lg border transition-colors ${
                prefs.fileSortDir === 'asc'
                  ? 'bg-[#14B8A6]/15 border-[#14B8A6]/50 text-[#5EEAD4]'
                  : 'border-slate-800 text-[#94A3B8] hover:text-white hover:border-slate-700'
              }`}
            >
              <ArrowUp className="w-3 h-3" />
              {dict.files.sortAsc}
            </button>
            <button
              type="button"
              onClick={() => onChange({ fileSortDir: 'desc' })}
              className={`flex items-center justify-center gap-1 px-2 py-1.5 text-[11px] font-medium rounded-lg border transition-colors ${
                prefs.fileSortDir === 'desc'
                  ? 'bg-[#14B8A6]/15 border-[#14B8A6]/50 text-[#5EEAD4]'
                  : 'border-slate-800 text-[#94A3B8] hover:text-white hover:border-slate-700'
              }`}
            >
              <ArrowDown className="w-3 h-3" />
              {dict.files.sortDesc}
            </button>
          </div>

          <div className="my-2 border-t border-slate-800/80" />

          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={prefs.showHiddenFiles}
            onClick={() => onChange({ showHiddenFiles: !prefs.showHiddenFiles })}
            className="w-full flex items-center justify-between px-3 py-2 text-xs text-[#CBD5E1] hover:bg-slate-800/70 hover:text-white transition-colors"
          >
            <span className="flex items-center gap-2">
              {prefs.showHiddenFiles ? (
                <Eye className="w-3.5 h-3.5 text-[#5EEAD4]" />
              ) : (
                <EyeOff className="w-3.5 h-3.5 text-[#64748B]" />
              )}
              {dict.files.showHiddenFiles}
            </span>
            <span
              className={`w-7 h-4 rounded-full p-0.5 transition-colors flex items-center ${
                prefs.showHiddenFiles ? 'bg-[#14B8A6] justify-end' : 'bg-slate-700 justify-start'
              }`}
            >
              <span className="w-3 h-3 rounded-full bg-white shadow-sm" />
            </span>
          </button>
          <div className="px-3 pt-0.5 text-[10px] text-[#64748B]">
            {dict.files.prefsSavedHint}
          </div>
        </div>
      )}
    </div>
  );
}

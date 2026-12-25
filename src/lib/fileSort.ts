import type { FileEntry, FileSortBy, FileSortDir, UserFilePrefs } from '../shared/types.ts';

export const DEFAULT_FILE_PREFS: UserFilePrefs = {
  fileSortBy: 'name',
  fileSortDir: 'asc',
  showHiddenFiles: false,
};

function getTypeKey(entry: FileEntry): string {
  if (entry.isDir) return '';
  const dot = entry.name.lastIndexOf('.');
  if (dot > 0 && dot < entry.name.length - 1) {
    return entry.name.slice(dot + 1).toLowerCase();
  }
  return (entry.language || entry.mediaKind || '').toLowerCase();
}

export function sortAndFilterEntries(
  entries: FileEntry[],
  options: {
    sortBy: FileSortBy;
    sortDir: FileSortDir;
    showHidden: boolean;
    search?: string;
    dirsOnly?: boolean;
  }
): FileEntry[] {
  const query = (options.search || '').trim().toLowerCase();
  const dirFactor = options.sortDir === 'desc' ? -1 : 1;

  const filtered = entries.filter((entry) => {
    if (options.dirsOnly && !entry.isDir) return false;
    if (!options.showHidden && entry.name.startsWith('.')) return false;
    if (query && !entry.name.toLowerCase().includes(query)) return false;
    return true;
  });

  return filtered.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;

    let cmp = 0;
    switch (options.sortBy) {
      case 'modified': {
        const ta = Date.parse(a.modifiedAt) || 0;
        const tb = Date.parse(b.modifiedAt) || 0;
        cmp = ta - tb;
        break;
      }
      case 'size': {
        cmp = (a.sizeBytes || 0) - (b.sizeBytes || 0);
        break;
      }
      case 'type': {
        cmp = getTypeKey(a).localeCompare(getTypeKey(b), undefined, { sensitivity: 'base' });
        break;
      }
      case 'name':
      default: {
        cmp = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
        break;
      }
    }

    if (cmp === 0) {
      cmp = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    }
    return cmp * dirFactor;
  });
}

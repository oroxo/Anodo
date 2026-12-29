export function formatBytes(bytes: number | null | undefined, decimals = 1): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return '—';
  }
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(sizes.length - 1, Math.floor(Math.log(bytes) / Math.log(k)));
  return `${(bytes / Math.pow(k, i)).toFixed(i === 0 ? 0 : decimals)} ${sizes[i]}`;
}

export function formatCpuFreq(mhz: number | null | undefined): string {
  if (mhz === null || mhz === undefined || !Number.isFinite(mhz) || mhz <= 0) {
    return '—';
  }
  if (mhz >= 1000) {
    return `${(mhz / 1000).toFixed(2)} GHz`;
  }
  return `${Math.round(mhz)} MHz`;
}

export interface MemoryBreakdown {
  usedBytes: number;
  usedPercent: number;
  cacheBytes: number;
  cachePercent: number;
  freeBytes: number;
  freePercent: number;
}

export function computeMemoryBreakdown(mem: {
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  cachedBytes?: number;
  freeBytes?: number;
}): MemoryBreakdown {
  const total = Math.max(0, Number(mem.totalBytes) || 0);
  if (total <= 0) {
    return {
      usedBytes: 0,
      usedPercent: 0,
      cacheBytes: 0,
      cachePercent: 0,
      freeBytes: 0,
      freePercent: 0,
    };
  }
  const activeUsed = Math.max(0, Math.min(total, Number(mem.usedBytes) || 0));
  let freeBytes: number;
  if (typeof mem.freeBytes === 'number' && Number.isFinite(mem.freeBytes)) {
    freeBytes = Math.max(0, Math.min(total - activeUsed, mem.freeBytes));
  } else if (typeof mem.cachedBytes === 'number' && Number.isFinite(mem.cachedBytes)) {
    freeBytes = Math.max(0, total - activeUsed - Math.max(0, mem.cachedBytes));
  } else {
    freeBytes = Math.max(0, Math.min(total, Number(mem.availableBytes) || 0));
  }
  const cacheBytes = Math.max(0, total - activeUsed - freeBytes);
  const usedPercent = Math.round((activeUsed / total) * 1000) / 10;
  const cachePercent = Math.round((cacheBytes / total) * 1000) / 10;
  const freePercent = Math.max(0, Math.round((freeBytes / total) * 1000) / 10);
  return {
    usedBytes: activeUsed,
    usedPercent,
    cacheBytes,
    cachePercent,
    freeBytes,
    freePercent,
  };
}

export function formatUptime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '—';
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${Math.floor(seconds % 60)}s`;
}

export function formatDateTime(iso: string | null | undefined, locale = 'es-ES'): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString(locale, {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

export function formatTimeShort(iso: string | null | undefined, locale = 'es-ES'): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString(locale, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

export function downloadTextFile(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

import type { AssetLoadProgress } from '@/contracts';

const MIB = 1024 * 1024;
const KIB = 1024;

export function formatFileProgress(progress?: AssetLoadProgress | null): string {
  if (!progress?.totalFileCount) return '';
  const ready = progress.cachedFileCount + (progress.downloadedFileCount ?? 0);
  return `${ready}/${progress.totalFileCount}`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0.00 MB';
  if (bytes >= MIB) {
    return `${(bytes / MIB).toFixed(2)} MB`;
  }
  if (bytes >= KIB) {
    return `${(bytes / KIB).toFixed(1)} KB`;
  }
  return `${Math.round(bytes)} B`;
}

export function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return '0.0 MB/s';
  if (bytesPerSec >= MIB) {
    return `${(bytesPerSec / MIB).toFixed(1)} MB/s`;
  }
  if (bytesPerSec >= KIB) {
    return `${(bytesPerSec / KIB).toFixed(0)} KB/s`;
  }
  return `${Math.round(bytesPerSec)} B/s`;
}

export function normalizeAssetPath(relPath: string): string {
  return relPath
    .replaceAll('\\', '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '');
}

export function basenameOfPath(relPath: string): string {
  const normalized = normalizeAssetPath(relPath);
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

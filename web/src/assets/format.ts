import { formatByteCount, formatByteRate, type AssetLoadProgress } from '@/contracts';

export function formatFileProgress(progress?: AssetLoadProgress | null): string {
  if (!progress?.totalFileCount) return '';
  const ready = progress.cachedFileCount + (progress.downloadedFileCount ?? 0);
  return `${ready}/${progress.totalFileCount}`;
}

export function formatBytes(bytes: number): string {
  return formatByteCount(bytes, { zeroText: '0.00 MB', kbDecimals: 1, mbDecimals: 2 });
}

export function formatSpeed(bytesPerSec: number): string {
  return formatByteRate(bytesPerSec, { zeroText: '0.0 MB/s', kbDecimals: 0, mbDecimals: 1 });
}

export function normalizeAssetPath(relPath: string): string {
  return relPath
    .replaceAll('\\', '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '');
}

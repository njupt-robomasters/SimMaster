import { formatByteCount } from '@/contracts';

export function formatBytes(bytes: number): string {
  return formatByteCount(bytes, { roundBytes: false });
}

export function formatCompactBytes(bytes: number): string {
  return formatByteCount(bytes, { compact: true, roundBytes: false });
}

export function formatInlineAssetPath(currentFile: string | null | undefined): string {
  const raw = typeof currentFile === 'string' ? currentFile.trim().replaceAll('\\', '/') : '';
  if (!raw) return '';
  if (raw.startsWith('assets/')) return raw;
  if (raw.startsWith('./assets/')) return raw.slice(2);
  if (raw.startsWith('/assets/')) return raw.slice(1);
  return `assets/${raw.replace(/^\.?\/*/, '')}`;
}

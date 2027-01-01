export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatCompactBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  const mb = bytes / (1024 * 1024);
  return `${mb >= 10 ? mb.toFixed(1) : mb.toFixed(2)} MB`;
}

export function formatInlineAssetPath(currentFile: string | null | undefined): string {
  const raw = typeof currentFile === 'string' ? currentFile.trim().replaceAll('\\', '/') : '';
  if (!raw) return '';
  if (raw.startsWith('assets/')) return raw;
  if (raw.startsWith('./assets/')) return raw.slice(2);
  if (raw.startsWith('/assets/')) return raw.slice(1);
  return `assets/${raw.replace(/^\.?\/*/, '')}`;
}

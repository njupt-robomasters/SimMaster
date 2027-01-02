import { AlertTriangle, CheckCircle2, Download, Loader2, RefreshCw, X } from 'lucide-react';
import type { AssetLoadProgress } from '@/contracts';
import { localizeRuntimeError, useI18n } from '@/i18n';
import { formatBytes, formatFileProgress, formatSpeed } from './format';

export interface AssetLoadingOverlayProps {
  progress: AssetLoadProgress | null;
  onCancel?: () => void;
  onRetry?: () => void;
  className?: string;
}

const ASSET_FILE_EXT_RE = /\.[a-z0-9]{1,8}(?:[?#].*)?$/i;

/**
 * Resolves a concrete loading asset path (e.g. `arenas/rmuc2027_7v7/field.glb`,
 * `assets/arenas/rmuc2027_7v7.glb`, `/assets/...`, or `https://...`) into a single
 * clean `assets/...` display path. Returns `null` for non-asset status labels.
 */
export function resolveSplashAssetPath(
  currentFile: string | null | undefined,
  assetBaseUrl = './assets',
): string | null {
  const raw = typeof currentFile === 'string' ? currentFile.trim().replaceAll('\\', '/') : '';
  if (!raw || /\s|\[|\]/.test(raw)) {
    return null;
  }

  if (/^https?:\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw);
      const cleanPathname = parsed.pathname.replace(/^\/+/, '');
      if (!ASSET_FILE_EXT_RE.test(cleanPathname)) return null;
      return cleanPathname || raw;
    } catch {
      return null;
    }
  }

  if (!ASSET_FILE_EXT_RE.test(raw)) {
    return null;
  }

  const normalizedBase = assetBaseUrl.replace(/\/+$/, '') || './assets';
  let displayPath: string;

  if (raw.startsWith('/assets/')) {
    displayPath = raw.replace(/^\/+/, '');
  } else if (raw.startsWith('./assets/')) {
    displayPath = raw.slice(2);
  } else if (raw.startsWith('assets/')) {
    displayPath = raw;
  } else {
    const cleanRel = raw.replace(/^\.\/+/, '').replace(/^\/+/, '');
    displayPath = `${normalizedBase.replace(/^\.?\/*/, '')}/${cleanRel}`;
  }

  return displayPath.split(/[?#]/)[0];
}

function isDownloading(progress: AssetLoadProgress) {
  return !progress.error && progress.speedBytesPerSec > 0 && progress.downloadedBytes < progress.totalBytes;
}

function isDuplicateStatusLine(phaseLabel: string | undefined, detail: string): boolean {
  const top = (phaseLabel ?? '').replace(/[….\s]+$/g, '').trim();
  const bottom = detail.replace(/[….\s]+$/g, '').trim();
  if (!top || !bottom) return false;
  return top === bottom || top.includes(bottom);
}

export function AssetTransferDetails({ progress, assetBaseUrl, fallback = '' }: {
  progress?: AssetLoadProgress | null;
  assetBaseUrl?: string;
  fallback?: string;
}) {
  const path = resolveSplashAssetPath(progress?.currentFile, assetBaseUrl);
  const rawLabel = path || progress?.currentFile?.trim() || fallback;
  const label = rawLabel && !isDuplicateStatusLine(progress?.phaseLabel, rawLabel) ? rawLabel : '';
  const showTransfer = Boolean(progress && isDownloading(progress));
  const fileProgress = formatFileProgress(progress);
  if (!showTransfer && !label) return null;
  return (
    <div className="space-y-1.5 text-[11px] font-mono text-[#9CB3CC]">
      {showTransfer && progress && (
        <div className="flex items-center justify-between gap-2 whitespace-nowrap tabular-nums max-[380px]:text-[10px]">
          <span className="min-w-0 truncate text-[#CBD9EA]" data-asset-transfer-metrics>
            {formatBytes(progress.downloadedBytes)} / {formatBytes(progress.totalBytes)}
            <span className="text-[#7CE6FC]"> ({formatSpeed(progress.speedBytesPerSec)})</span>
          </span>
          {fileProgress && <span className="shrink-0" data-asset-file-progress>{fileProgress}</span>}
        </div>
      )}
      {label && (
        <span data-splash-asset-path={path ? true : undefined} className="block min-h-4 truncate" title={label}>
          {label}
        </span>
      )}
    </div>
  );
}

export function AssetLoadingOverlay({
  progress,
  onCancel,
  onRetry,
  className = '',
}: AssetLoadingOverlayProps) {
  const { t, language } = useI18n();
  if (!progress) return null;

  const percent = Math.max(0, Math.min(100, progress.percent));
  const hasError = Boolean(progress.error);
  const isComplete = !hasError && percent >= 100;
  const card = (
    <div
      role="status"
      aria-live="polite"
      data-asset-switch-overlay={!progress.isBlocking || undefined}
      className={`${progress.isBlocking ? '' : 'fixed bottom-12 left-1/2 -translate-x-1/2 z-[60]'} w-[440px] max-w-[92vw] rounded-lg px-4 py-3 bg-[#0B121F]/94 backdrop-blur-md text-slate-100 shadow-[0_14px_40px_rgba(2,6,14,0.72)] border border-[#2C415C] ${className}`}
    >
      {progress.isBlocking && <h1 className="mb-4 text-center text-xl font-semibold">SimMaster 2027</h1>}
      <div className="flex items-center justify-between gap-2.5 mb-2">
        <div className="min-w-0 flex items-center gap-2 text-[13px] font-medium tracking-[0.01em] text-slate-100">
          {hasError ? (
            <AlertTriangle className="w-4 h-4 shrink-0 text-red-400" />
          ) : isComplete ? (
            <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />
          ) : !isDownloading(progress) ? (
            <Loader2 className="w-4 h-4 shrink-0 text-sky-300 animate-spin" />
          ) : (
            <Download className="w-4 h-4 shrink-0 text-sky-400" />
          )}
          <span className="truncate">{progress.phaseLabel}</span>
        </div>
        <div className="shrink-0 flex items-center gap-2">
          <span className="text-[12px] font-mono font-semibold text-sky-300 tabular-nums">
            {percent.toFixed(0)}%
          </span>
          {progress.canCancel && onCancel && (
            <button
              type="button"
              onClick={onCancel}
              aria-label={t('web.assets.cancelSwitch')}
              className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded text-[11px] font-medium text-slate-300 hover:text-white bg-slate-800/85 hover:bg-slate-700/85 border border-slate-600/50 transition-colors cursor-pointer"
            >
              <X className="w-3 h-3" />
              {t('web.common.cancel')}
            </button>
          )}
        </div>
      </div>

      <div className="h-1.5 w-full rounded-full bg-slate-900/95 overflow-hidden border border-slate-800/80">
        <div
          className={`h-full rounded-full transition-all duration-150 ${
            hasError
              ? 'bg-red-500'
              : 'bg-gradient-to-r from-sky-500 via-cyan-300 to-sky-400 shadow-[0_0_8px_rgba(56,189,248,0.45)]'
          }`}
          style={{ width: `${percent}%` }}
        />
      </div>

      <div className="mt-2"><AssetTransferDetails progress={progress} /></div>

      {hasError && (
        <div className="mt-2 flex items-center justify-between gap-2 text-[11px] text-red-300 bg-red-950/50 border border-red-500/35 rounded px-2 py-1">
          <span className="truncate">{localizeRuntimeError(progress.error, t('web.loading.assetLoadFailed'), language)}</span>
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="shrink-0 text-sky-300 hover:text-sky-200 underline cursor-pointer"
            >
              <RefreshCw className="inline h-3 w-3" /> {t('web.common.retry')}
            </button>
          )}
        </div>
      )}
    </div>
  );
  return progress.isBlocking ? (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#070b12]/95 sm-tactical-grid">{card}</div>
  ) : card;
}

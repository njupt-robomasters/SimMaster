import React, { useState } from 'react';
import { AlertTriangle, CheckCircle2, Download, Loader2, RefreshCw, X } from 'lucide-react';
import type { AssetLoadProgress } from '@/contracts';
import { formatBytes, formatSpeed } from './format';

export interface AssetLoadingOverlayProps {
  progress: AssetLoadProgress | null;
  emblemUrl?: string;
  onCancel?: () => void;
  onRetry?: () => void;
  className?: string;
}

function EmblemMark({ emblemUrl }: { emblemUrl: string }) {
  const [imgFailed, setImgFailed] = useState(false);

  if (imgFailed) {
    return (
      <svg
        viewBox="0 0 64 64"
        className="w-12 h-12 text-sky-400"
        fill="none"
        stroke="currentColor"
        strokeWidth={2.2}
        aria-hidden="true"
      >
        <polygon points="32,6 56,20 56,44 32,58 8,44 8,20" className="fill-sky-500/10" />
        <polygon points="32,16 46,24 46,40 32,48 18,40 18,24" className="stroke-sky-300/70" />
        <circle cx="32" cy="32" r="5" className="fill-sky-400 stroke-none" />
      </svg>
    );
  }

  return (
    <img
      src={emblemUrl}
      alt="SimMaster"
      className="w-14 h-14 object-contain drop-shadow-[0_0_16px_rgba(56,189,248,0.45)]"
      onError={() => setImgFailed(true)}
    />
  );
}

/**
 * Dual-mode asset loading overlay:
 * - Stage 0 / blocking: Full-screen tactical launch screen with SimMaster emblem and live telemetry.
 * - Stage 2 / non-blocking: Compact floating corner progress card with Cancel button.
 */
export function AssetLoadingOverlay({
  progress,
  emblemUrl = './assets/images/brand/emblem.png',
  onCancel,
  onRetry,
  className = '',
}: AssetLoadingOverlayProps) {
  if (!progress) return null;

  const percent = Math.max(0, Math.min(100, progress.percent));
  const hasError = Boolean(progress.error);
  const transferredText = `${formatBytes(progress.downloadedBytes)} / ${formatBytes(progress.totalBytes)}`;
  const speedText = formatSpeed(progress.speedBytesPerSec);

  if (progress.isBlocking) {
    return (
      <div
        role="status"
        aria-live="polite"
        className={`fixed inset-0 z-50 flex flex-col items-center justify-center bg-[#070b12]/95 sm-tactical-grid text-slate-100 p-6 select-none ${className}`}
      >
        {/* Subtle radial glow backdrop */}
        <div
          className="pointer-events-none absolute inset-0"
          style={{
            background:
              'radial-gradient(circle at 50% 42%, rgba(56, 189, 248, 0.14) 0%, rgba(7, 11, 18, 0) 56%)',
          }}
        />

        <div className="relative sm-glass rounded-2xl px-8 py-9 w-full max-w-md shadow-[0_24px_80px_rgba(0,0,0,0.6)] border border-sky-400/20">
          {/* Animated tactical reticle around SimMaster emblem */}
          <div className="relative mx-auto mb-6 w-28 h-28 flex items-center justify-center">
            <span className="absolute inset-0 rounded-full border border-sky-400/25 border-t-sky-400 animate-spin" style={{ animationDuration: '4.5s' }} />
            <span
              className="absolute inset-2.5 rounded-full border border-dashed border-slate-500/40 animate-spin"
              style={{ animationDuration: '9s', animationDirection: 'reverse' }}
            />
            <span className="absolute inset-5 rounded-full bg-sky-500/5 border border-sky-400/20" />
            <EmblemMark emblemUrl={emblemUrl} />
          </div>

          <div className="text-center space-y-1.5 mb-6">
            <h1 className="text-xl font-bold tracking-[0.22em] text-slate-50">SIMMASTER 2027</h1>
            <p className="text-xs uppercase tracking-[0.18em] text-sky-400/90 font-mono">
              {progress.phaseLabel}
            </p>
          </div>

          {/* Progress bar */}
          <div className="space-y-2.5">
            <div className="h-2 w-full rounded-full bg-slate-900/90 overflow-hidden border border-slate-700/60">
              <div
                className={`h-full rounded-full transition-all duration-150 ${
                  hasError
                    ? 'bg-red-500'
                    : 'bg-gradient-to-r from-sky-500 via-cyan-300 to-sky-400 shadow-[0_0_12px_rgba(56,189,248,0.65)]'
                }`}
                style={{ width: `${percent}%` }}
              />
            </div>

            {/* Live telemetry row */}
            <div className="flex items-center justify-between text-xs font-mono text-slate-300">
              <span>{transferredText}</span>
              <span className="flex items-center gap-2">
                <span className="text-sky-300 font-semibold">{percent.toFixed(0)}%</span>
                <span className="text-slate-500">·</span>
                <span className="text-slate-300">{speedText}</span>
              </span>
            </div>

            {/* Active file and cache hit stats */}
            <div className="flex items-center justify-between gap-3 text-[11px] font-mono text-slate-400 pt-1 border-t border-slate-800/80">
              <span className="truncate flex-1" title={progress.currentFile}>
                {progress.currentFile || (hasError ? '加载中断' : '校验资源哈希…')}
              </span>
              <span className="shrink-0 flex items-center gap-2">
                <span className="inline-flex items-center gap-1 text-emerald-400/90">
                  <CheckCircle2 className="w-3 h-3" />
                  缓存 {progress.cachedFileCount}/{progress.totalFileCount}
                </span>
                {progress.updatedFileCount > 0 && (
                  <span className="inline-flex items-center gap-1 text-amber-400">
                    <Download className="w-3 h-3" />
                    更新 {progress.updatedFileCount}
                  </span>
                )}
              </span>
            </div>
          </div>

          {/* Error state & actions */}
          {hasError && (
            <div className="mt-5 rounded-lg bg-red-950/50 border border-red-500/40 px-3.5 py-2.5 text-xs text-red-200 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
              <span className="break-all">{progress.error}</span>
            </div>
          )}

          {(hasError && onRetry) || (progress.canCancel && onCancel) ? (
            <div className="mt-5 flex items-center justify-center gap-3">
              {hasError && onRetry && (
                <button
                  type="button"
                  onClick={onRetry}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-xs font-medium bg-sky-500 hover:bg-sky-400 text-slate-950 transition-colors cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  重试加载
                </button>
              )}
              {progress.canCancel && onCancel && (
                <button
                  type="button"
                  onClick={onCancel}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-600/60 transition-colors cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                  取消
                </button>
              )}
            </div>
          ) : null}
        </div>
      </div>
    );
  }

  // Non-blocking Stage 2 mid-session arena/robot switch progress card.
  const isAssembling3d =
    !hasError && progress.speedBytesPerSec <= 0 && /装配|3D|初始化/i.test(progress.phaseLabel);
  const showCachedOnlySummary = !hasError && progress.totalBytes <= 0;
  const cachedSummaryLabel =
    progress.cachedFileCount > 0
      ? `本地缓存就绪 · ${percent.toFixed(0)}%`
      : `准备场景 · ${percent.toFixed(0)}%`;
  const rightStatusText = isAssembling3d
    ? '3D 装配中'
    : progress.totalBytes <= 0 && progress.speedBytesPerSec <= 0
      ? '读取缓存'
      : speedText;

  return (
    <div
      role="status"
      aria-live="polite"
      data-asset-switch-overlay
      className={`fixed bottom-14 left-1/2 -translate-x-1/2 z-[60] w-[360px] max-w-[92vw] sm-glass rounded-xl p-3.5 text-slate-100 shadow-[0_14px_40px_rgba(0,0,0,0.58)] border border-sky-400/35 ${className}`}
    >
      <div className="flex items-start justify-between gap-2 mb-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-100">
            {isAssembling3d ? (
              <Loader2 className="w-3.5 h-3.5 shrink-0 text-sky-300 animate-spin" />
            ) : (
              <Download className={`w-3.5 h-3.5 shrink-0 ${hasError ? 'text-red-400' : 'text-sky-400'}`} />
            )}
            <span className="truncate">{progress.phaseLabel}</span>
          </div>
          <div className="text-[10px] font-mono text-slate-400 truncate mt-0.5" title={progress.currentFile}>
            {progress.bundleId}
            {progress.currentFile ? ` · ${progress.currentFile}` : ''}
          </div>
        </div>
        {progress.canCancel && onCancel && (
          <button
            type="button"
            onClick={onCancel}
            aria-label="取消资源切换"
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium text-slate-300 hover:text-white bg-slate-800/80 hover:bg-slate-700/80 border border-slate-600/50 transition-colors shrink-0 cursor-pointer"
          >
            <X className="w-3 h-3" />
            取消
          </button>
        )}
      </div>

      <div className="h-1.5 w-full rounded-full bg-slate-900 overflow-hidden border border-slate-700/50">
        <div
          className={`h-full rounded-full transition-all duration-150 ${
            hasError
              ? 'bg-red-500'
              : 'bg-gradient-to-r from-sky-500 via-cyan-300 to-sky-400 shadow-[0_0_8px_rgba(56,189,248,0.5)]'
          }`}
          style={{ width: `${percent}%` }}
        />
      </div>

      <div className="mt-2 flex items-center justify-between text-[11px] font-mono text-slate-300">
        <span>
          {showCachedOnlySummary ? cachedSummaryLabel : `${transferredText} · ${percent.toFixed(0)}%`}
        </span>
        <span className="text-sky-300">{rightStatusText}</span>
      </div>

      <div className="mt-1 flex items-center justify-between text-[10px] font-mono text-slate-400">
        <span>
          缓存命中 {progress.cachedFileCount}/{progress.totalFileCount}
        </span>
        {progress.updatedFileCount > 0 && (
          <span className="text-amber-400">增量更新 {progress.updatedFileCount}</span>
        )}
      </div>

      {hasError && (
        <div className="mt-2 flex items-center justify-between gap-2 text-[11px] text-red-300 bg-red-950/50 border border-red-500/35 rounded px-2 py-1">
          <span className="truncate">{progress.error}</span>
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="shrink-0 text-sky-300 hover:text-sky-200 underline cursor-pointer"
            >
              重试
            </button>
          )}
        </div>
      )}
    </div>
  );
}

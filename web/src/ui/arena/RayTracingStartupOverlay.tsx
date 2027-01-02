import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Loader2, Sparkles } from 'lucide-react';
import type { RenderBackendId, RenderStatus } from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import {
  beginRtStartupCompletion,
  computeRealProgressPercent,
  createRtStartupProgressState,
  didRayTracingStartupSucceed,
  isRayTracingStarting,
  resolveRtStartupStageText,
  stepRtStartupProgress,
  type RtStartupProgressState,
} from './rtStartupProgress';

export interface RayTracingStartupOverlayProps {
  /** Optional store overrides for isolated preview & deterministic unit tests. */
  renderStartingOverride?: boolean;
  renderStatusOverride?: RenderStatus;
  activeRenderBackendIdOverride?: RenderBackendId;
  className?: string;
}

/**
 * Non-blocking ray tracing startup & shader compilation progress overlay.
 * Displays a smooth 30-second progress bar blended with real native shader/arena/BVH telemetry,
 * caps strictly at 99% while pending, and smoothly accelerates to 100% before fading out on ready.
 */
export function RayTracingStartupOverlay({
  renderStartingOverride,
  renderStatusOverride,
  activeRenderBackendIdOverride,
  className = '',
}: RayTracingStartupOverlayProps) {
  const { t } = useI18n();
  const storeStarting = useAppStore((s) => s.renderStarting);
  const storeStatus = useAppStore((s) => s.renderStatus);
  const storeBackendId = useAppStore((s) => s.activeRenderBackendId);

  const renderStarting = renderStartingOverride ?? storeStarting;
  const renderStatus = renderStatusOverride ?? storeStatus;
  const activeRenderBackendId = activeRenderBackendIdOverride ?? storeBackendId;

  const startingNow = isRayTracingStarting({
    renderStarting,
    renderStatus,
    activeRenderBackendId,
  });

  const [progressState, setProgressState] = useState<RtStartupProgressState>(() =>
    startingNow
      ? createRtStartupProgressState('running', computeRealProgressPercent(renderStatus))
      : createRtStartupProgressState('idle'),
  );

  const statusRef = useRef(renderStatus);
  statusRef.current = renderStatus;
  const prevStartingRef = useRef(startingNow);
  const liveProgressRef = useRef<RtStartupProgressState>(progressState);

  useEffect(() => {
    const wasStarting = prevStartingRef.current;
    prevStartingRef.current = startingNow;

    if (startingNow && !wasStarting) {
      const next = createRtStartupProgressState('running', computeRealProgressPercent(statusRef.current));
      liveProgressRef.current = next;
      setProgressState(next);
      return;
    }

    if (!startingNow && wasStarting) {
      const succeeded = didRayTracingStartupSucceed({
        renderStatus: statusRef.current,
        activeRenderBackendId,
      });
      setProgressState((prev) => {
        const base = liveProgressRef.current.phase !== 'idle' ? liveProgressRef.current : prev;
        if (base.phase === 'idle' || base.phase === 'done') return base;
        const next = succeeded
          ? beginRtStartupCompletion(base)
          : createRtStartupProgressState('idle');
        liveProgressRef.current = next;
        return next;
      });
    }
  }, [startingNow, activeRenderBackendId]);

  const isAnimating =
    progressState.phase === 'running' ||
    progressState.phase === 'completing' ||
    progressState.phase === 'fading';

  useEffect(() => {
    if (!isAnimating || typeof requestAnimationFrame !== 'function') return;

    let cancelled = false;
    let rafId = 0;
    const readNow = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
    let lastTs = readNow();
    let lastCommitTs = lastTs;
    let lastCommitted = liveProgressRef.current;

    const tick = () => {
      if (cancelled) return;
      const currentTs = readNow();
      const dtMs = Math.min(250, Math.max(0, currentTs - lastTs));
      lastTs = currentTs;

      // Always advance live ref state on every rAF so elapsedMs never stalls,
      // while throttling React state commits to ~20 Hz (or immediate phase/percent transitions).
      const next = stepRtStartupProgress(liveProgressRef.current, dtMs, { status: statusRef.current });
      liveProgressRef.current = next;

      const phaseChanged = next.phase !== lastCommitted.phase;
      const integerPercentChanged =
        Math.floor(next.displayPercent) !== Math.floor(lastCommitted.displayPercent);
      const visibleChanged =
        integerPercentChanged ||
        Math.round(next.displayPercent * 10) !== Math.round(lastCommitted.displayPercent * 10) ||
        Math.round(next.opacity * 100) !== Math.round(lastCommitted.opacity * 100);
      if (phaseChanged || integerPercentChanged || (visibleChanged && currentTs - lastCommitTs >= 50)) {
        lastCommitTs = currentTs;
        lastCommitted = next;
        setProgressState(next);
      }
      if (next.phase !== 'idle' && next.phase !== 'done') {
        rafId = requestAnimationFrame(tick);
      }
    };

    rafId = requestAnimationFrame(tick);
    return () => {
      cancelled = true;
      if (rafId && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId);
      }
    };
  }, [isAnimating]);

  if (progressState.phase === 'idle' || progressState.phase === 'done') {
    return null;
  }

  const isComplete = progressState.phase === 'fading' || progressState.displayPercent >= 99.95;
  const roundedPercent = isComplete
    ? 100
    : Math.min(99, Math.max(0, Math.floor(progressState.displayPercent)));
  const stageText = resolveRtStartupStageText(renderStatus, t, isComplete);
  const gpuLabel = renderStatus.activeGpu?.trim() ?? '';

  return (
    <div
      role="status"
      aria-live="polite"
      data-rt-startup-overlay
      data-rt-startup-phase={progressState.phase}
      style={{ opacity: progressState.opacity }}
      className={`pointer-events-none fixed bottom-14 left-1/2 -translate-x-1/2 z-[65] w-[440px] max-w-[92vw] transition-opacity duration-150 ${className}`}
    >
      <div className="pointer-events-auto rounded-lg px-4 py-3.5 bg-[#0B121F]/95 backdrop-blur-md text-slate-100 shadow-[0_16px_44px_rgba(2,6,14,0.78)] border border-[#2C415C]">
        <div className="flex items-center justify-between gap-3 mb-2">
          <div className="min-w-0 flex items-center gap-2 text-[13px] font-semibold tracking-[0.01em] text-slate-50">
            {isComplete ? (
              <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" aria-hidden="true" />
            ) : (
              <Loader2 className="w-4 h-4 shrink-0 text-cyan-300 animate-spin" aria-hidden="true" />
            )}
            <span className="truncate">{t('web.render.rtStartup.title')}</span>
          </div>
          <span
            data-rt-startup-percent
            className={`shrink-0 text-[12.5px] font-mono font-semibold tabular-nums ${
              isComplete ? 'text-emerald-300' : 'text-cyan-300'
            }`}
          >
            {roundedPercent}%
          </span>
        </div>

        <div
          role="progressbar"
          aria-label={t('web.render.rtStartup.title')}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={roundedPercent}
          className="h-2 w-full rounded-full bg-slate-900/95 overflow-hidden border border-slate-800/80"
        >
          <div
            data-rt-startup-bar
            className={`h-full rounded-full transition-[background-color] duration-200 ${
              isComplete
                ? 'bg-gradient-to-r from-emerald-500 via-teal-300 to-emerald-400 shadow-[0_0_10px_rgba(52,211,153,0.55)]'
                : 'bg-gradient-to-r from-sky-500 via-cyan-300 to-sky-400 shadow-[0_0_10px_rgba(56,189,248,0.5)]'
            }`}
            style={{ width: `${Math.min(100, Math.max(0, progressState.displayPercent)).toFixed(2)}%` }}
          />
        </div>

        <div className="mt-2 flex items-center justify-between gap-2 text-[11.5px] text-slate-200">
          <span
            data-rt-startup-stage
            className="min-w-0 truncate inline-flex items-center gap-1.5 font-medium"
          >
            <Sparkles className="w-3.5 h-3.5 shrink-0 text-cyan-300/85" aria-hidden="true" />
            <span className="truncate">{stageText}</span>
          </span>
          {gpuLabel && (
            <span className="shrink-0 max-w-[165px] truncate text-[10.5px] font-mono text-slate-400">
              {gpuLabel}
            </span>
          )}
        </div>

        {renderStatus.startupColdCompile && renderStatus.startupStage === 'shaders' && !isComplete && (
          <p data-rt-startup-hint className="mt-1.5 text-[11px] leading-relaxed text-slate-400">
            {t('web.render.rtStartup.firstCompileHint')}
          </p>
        )}
      </div>
    </div>
  );
}

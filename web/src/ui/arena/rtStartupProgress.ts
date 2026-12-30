import type { RenderBackendId, RenderStatus } from '@/contracts';

export const RT_STARTUP_DURATION_MS = 30_000;
export const RT_STARTUP_MAX_PENDING_PERCENT = 99;
export const RT_STARTUP_FINISH_DURATION_MS = 300;
export const RT_STARTUP_COMPLETE_HOLD_MS = 120;
export const RT_STARTUP_FADE_OUT_MS = 220;

const TIME_CURVE_EXPONENT = 1.85;
const SMOOTHING_TAU_MS = 140;

export type RtStartupPhase = 'idle' | 'running' | 'completing' | 'fading' | 'done';

export interface RtStartupProgressState {
  phase: RtStartupPhase;
  /** Displayed progress percentage in [0, 100]. */
  displayPercent: number;
  /** Total elapsed milliseconds since startup began. */
  elapsedMs: number;
  /** Elapsed milliseconds since completion acceleration began. */
  finishElapsedMs: number;
  /** Snapshot of displayPercent at the moment completion triggered. */
  finishStartPercent: number;
  /** Elapsed milliseconds since reaching 100% (hold + fade-out). */
  fadeElapsedMs: number;
  /** Overlay opacity in [0, 1]. */
  opacity: number;
}

export type RtStartupStatusSlice = Pick<
  RenderStatus,
  | 'startupStage'
  | 'startupProgress'
  | 'startupCurrent'
  | 'startupTotal'
  | 'startupColdCompile'
  | 'startupMessage'
>;

export interface RtStartupStepOptions {
  status?: RtStartupStatusSlice | null;
  durationMs?: number;
  finishDurationMs?: number;
  holdMs?: number;
  fadeOutMs?: number;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/**
 * Smooth 30-second ease-out curve advancing from 0% toward 99%.
 * Holds strictly at 99% for any elapsed time >= durationMs.
 */
export function computeTimeCurvePercent(
  elapsedMs: number,
  durationMs = RT_STARTUP_DURATION_MS,
): number {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return 0;
  const safeDuration =
    Number.isFinite(durationMs) && durationMs > 0 ? durationMs : RT_STARTUP_DURATION_MS;
  if (elapsedMs >= safeDuration) return RT_STARTUP_MAX_PENDING_PERCENT;
  const u = elapsedMs / safeDuration;
  const eased = 1 - Math.pow(1 - u, TIME_CURVE_EXPONENT);
  return clamp(eased * RT_STARTUP_MAX_PENDING_PERCENT, 0, RT_STARTUP_MAX_PENDING_PERCENT);
}

/**
 * Converts real startup progress telemetry reported by native render into a pending percentage
 * strictly capped at 99% until final completion.
 */
export function computeRealProgressPercent(
  status?: RtStartupStatusSlice | null,
): number {
  if (!status) return 0;
  if (typeof status.startupProgress === 'number' && Number.isFinite(status.startupProgress)) {
    return clamp(status.startupProgress * 100, 0, RT_STARTUP_MAX_PENDING_PERCENT);
  }
  if (
    typeof status.startupCurrent === 'number' &&
    typeof status.startupTotal === 'number' &&
    Number.isFinite(status.startupCurrent) &&
    Number.isFinite(status.startupTotal) &&
    status.startupCurrent > 0 &&
    status.startupTotal > 0
  ) {
    const ratio = clamp(status.startupCurrent / status.startupTotal, 0, 1);
    return clamp(ratio * 90, 0, RT_STARTUP_MAX_PENDING_PERCENT);
  }
  return 0;
}

/**
 * Computes the monotonic pending target percentage:
 * `Math.min(99, Math.max(prevPercent, timeCurvePercent, realProgressPercent))`.
 */
export function computeTargetPendingPercent(
  elapsedMs: number,
  status?: RtStartupStatusSlice | null,
  prevPercent = 0,
  durationMs = RT_STARTUP_DURATION_MS,
): number {
  const safePrev = clamp(prevPercent, 0, RT_STARTUP_MAX_PENDING_PERCENT);
  const timePct = computeTimeCurvePercent(elapsedMs, durationMs);
  const realPct = computeRealProgressPercent(status);
  return clamp(Math.max(safePrev, timePct, realPct), 0, RT_STARTUP_MAX_PENDING_PERCENT);
}

export function createRtStartupProgressState(
  phase: RtStartupPhase = 'idle',
  initialPercent = 0,
): RtStartupProgressState {
  const pct =
    phase === 'running'
      ? clamp(initialPercent, 0, RT_STARTUP_MAX_PENDING_PERCENT)
      : phase === 'fading' || phase === 'done'
        ? 100
        : 0;
  return {
    phase,
    displayPercent: pct,
    elapsedMs: 0,
    finishElapsedMs: 0,
    finishStartPercent: pct,
    fadeElapsedMs: 0,
    opacity: phase === 'done' || phase === 'idle' ? 0 : 1,
  };
}

/**
 * Transitions an active startup state into the fast ease-out completion acceleration
 * from its current percentage to 100%.
 */
export function beginRtStartupCompletion(
  state: RtStartupProgressState,
): RtStartupProgressState {
  if (state.phase === 'completing' || state.phase === 'fading' || state.phase === 'done') {
    return state;
  }
  const startPct = clamp(state.displayPercent, 0, RT_STARTUP_MAX_PENDING_PERCENT);
  return {
    ...state,
    phase: 'completing',
    displayPercent: startPct,
    finishStartPercent: startPct,
    finishElapsedMs: 0,
    fadeElapsedMs: 0,
    opacity: 1,
  };
}

/**
 * Advances the ray tracing startup progress state machine by `dtMs` milliseconds.
 */
export function stepRtStartupProgress(
  state: RtStartupProgressState,
  dtMs: number,
  options: RtStartupStepOptions = {},
): RtStartupProgressState {
  const safeDt = Number.isFinite(dtMs) && dtMs > 0 ? dtMs : 0;
  if (state.phase === 'idle' || state.phase === 'done') {
    return state;
  }

  const durationMs = options.durationMs ?? RT_STARTUP_DURATION_MS;
  const finishDurationMs = options.finishDurationMs ?? RT_STARTUP_FINISH_DURATION_MS;
  const holdMs = options.holdMs ?? RT_STARTUP_COMPLETE_HOLD_MS;
  const fadeOutMs = options.fadeOutMs ?? RT_STARTUP_FADE_OUT_MS;

  if (state.phase === 'running') {
    const nextElapsed = state.elapsedMs + safeDt;
    const target = computeTargetPendingPercent(
      nextElapsed,
      options.status,
      state.displayPercent,
      durationMs,
    );
    let nextPercent = state.displayPercent;
    if (safeDt > 0 && target > nextPercent) {
      const alpha = 1 - Math.exp(-safeDt / SMOOTHING_TAU_MS);
      nextPercent = nextPercent + (target - nextPercent) * alpha;
      if (target - nextPercent < 0.05) {
        nextPercent = target;
      }
    }
    nextPercent = clamp(
      Math.max(state.displayPercent, nextPercent),
      0,
      RT_STARTUP_MAX_PENDING_PERCENT,
    );
    if (nextElapsed >= durationMs && RT_STARTUP_MAX_PENDING_PERCENT - nextPercent < 0.25) {
      nextPercent = RT_STARTUP_MAX_PENDING_PERCENT;
    }
    return {
      ...state,
      elapsedMs: nextElapsed,
      displayPercent: nextPercent,
      opacity: 1,
    };
  }

  if (state.phase === 'completing') {
    const nextFinishElapsed = state.finishElapsedMs + safeDt;
    const safeFinishDuration = Math.max(1, finishDurationMs);
    const u = clamp(nextFinishElapsed / safeFinishDuration, 0, 1);
    const eased = 1 - Math.pow(1 - u, 3);
    const nextPercent = clamp(
      state.finishStartPercent + (100 - state.finishStartPercent) * eased,
      state.displayPercent,
      100,
    );
    if (u >= 1) {
      return {
        ...state,
        phase: 'fading',
        displayPercent: 100,
        finishElapsedMs: safeFinishDuration,
        fadeElapsedMs: 0,
        opacity: 1,
      };
    }
    return {
      ...state,
      displayPercent: nextPercent,
      finishElapsedMs: nextFinishElapsed,
      opacity: 1,
    };
  }

  // phase === 'fading'
  const nextFadeElapsed = state.fadeElapsedMs + safeDt;
  const totalFadeWindow = Math.max(0, holdMs) + Math.max(1, fadeOutMs);
  if (nextFadeElapsed >= totalFadeWindow) {
    return {
      ...state,
      phase: 'done',
      displayPercent: 100,
      fadeElapsedMs: totalFadeWindow,
      opacity: 0,
    };
  }
  const opacity =
    nextFadeElapsed <= holdMs
      ? 1
      : clamp(1 - (nextFadeElapsed - holdMs) / Math.max(1, fadeOutMs), 0, 1);
  return {
    ...state,
    displayPercent: 100,
    fadeElapsedMs: nextFadeElapsed,
    opacity,
  };
}

export function isRayTracingStarting(input: {
  renderStarting: boolean;
  renderStatus?: Pick<RenderStatus, 'running' | 'startupStage'> | null;
  activeRenderBackendId: RenderBackendId;
}): boolean {
  if (input.renderStarting) return true;
  if (
    input.activeRenderBackendId === 'render-shm' &&
    input.renderStatus?.running &&
    Boolean(input.renderStatus.startupStage) &&
    input.renderStatus.startupStage !== 'ready'
  ) {
    return true;
  }
  return false;
}

export function didRayTracingStartupSucceed(input: {
  renderStatus?: Pick<RenderStatus, 'running' | 'startupStage'> | null;
  activeRenderBackendId: RenderBackendId;
}): boolean {
  return (
    input.activeRenderBackendId === 'render-shm' &&
    Boolean(input.renderStatus?.running && input.renderStatus.startupStage === 'ready')
  );
}

/**
 * Formats the localized live stage label from structured native render startup telemetry.
 */
export function resolveRtStartupStageText(
  status: RtStartupStatusSlice | null | undefined,
  t: (key: string, ...args: unknown[]) => string,
  isComplete = false,
): string {
  if (isComplete) {
    return t('web.render.rtStartup.stage.ready');
  }

  const stage = (status?.startupStage ?? '').trim().toLowerCase();
  const current =
    typeof status?.startupCurrent === 'number' &&
    Number.isFinite(status.startupCurrent) &&
    status.startupCurrent >= 0
      ? Math.trunc(status.startupCurrent)
      : null;
  const total =
    typeof status?.startupTotal === 'number' &&
    Number.isFinite(status.startupTotal) &&
    status.startupTotal > 0
      ? Math.trunc(status.startupTotal)
      : 0;
  const hasCount = current !== null && total > 0;

  if (stage === 'first_frame') {
    return t('web.render.rtStartup.stage.firstFrame');
  }
  if (stage === 'shaders' || stage === 'compile_shaders') {
    return hasCount
      ? t('web.render.rtStartup.stage.shadersCount', Math.min(current, total), total)
      : t('web.render.rtStartup.stage.shaders');
  }
  if (stage === 'accel' || stage === 'build_bvh') {
    return t('web.render.rtStartup.stage.accel');
  }
  if (
    stage === 'arenas' ||
    stage === 'load_field' ||
    stage === 'load_props' ||
    stage === 'load_venue' ||
    stage === 'load_vehicles' ||
    stage === 'upload_gpu' ||
    stage === 'preload_arenas'
  ) {
    return hasCount
      ? t('web.render.rtStartup.stage.arenasCount', Math.min(current, total), total)
      : t('web.render.rtStartup.stage.arenas');
  }
  if (stage === 'ready') {
    return t('web.render.rtStartup.stage.ready');
  }
  return t('web.render.rtStartup.stage.init');
}

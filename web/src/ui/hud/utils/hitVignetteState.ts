import type { MatchRobotDamageBreakdownSnapshot } from '@/contracts';

/** Official RoboMaster 1:1 `Mask-Bleeding` (Layer 1 — armor / collision hit flash) constants. */
export const MASK_BLEEDING_CENTER_X_RATIO = 960 / 1920; // 50.0% W
export const MASK_BLEEDING_CENTER_Y_RATIO = 500 / 1080; // 46.3% H
export const MASK_BLEEDING_INNER_RADIUS_H_RATIO = 589 / 1080;
export const MASK_BLEEDING_OUTER_RADIUS_H_RATIO = 1084 / 1080;
export const MASK_BLEEDING_PEAK_ALPHA = 52 / 255; // ~0.2039

/** Official RoboMaster 1:1 `Mask-Bleeding2` (Layer 2 — low-HP breathing & penalty pulse) constants. */
export const MASK_BLEEDING2_INNER_RX_W_RATIO = 611 / 1920;
export const MASK_BLEEDING2_INNER_RY_H_RATIO = 556 / 1080;
export const MASK_BLEEDING2_OUTER_RX_W_RATIO = 1099 / 1920;
export const MASK_BLEEDING2_OUTER_RY_H_RATIO = 999 / 1080;
export const MASK_BLEEDING2_PEAK_ALPHA = 142 / 255; // ~0.5569
export const MASK_BLEEDING2_INNER_ELLIPSE_RATIO =
  (611 / 1099 + 556 / 999) * 0.5; // ~0.5563 (rx_in/rx_out=0.5560, ry_in/ry_out=0.5566)

/** Official RoboMaster `AttackedMask` & `HittedTransAlpha` timing constants. */
export const HIT_FLASH_DURATION_SEC = 0.5;
export const LOW_HP_THRESHOLD_RATIO = 0.2;
export const LOW_HP_PULSE_REMAIN_SEC = 420;
export const PENALTY_PULSE_DURATION_SEC = 2.0;
export const TRIANGLE_WAVE_SPEED_PER_SEC = 1.0;

const STEP_EPS = 1e-6;

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

/**
 * Computes Layer 1 (`Mask-Bleeding`) pure-red circular radial vignette alpha at pixel `(x, y)`
 * for a viewport of `(width, height)`.
 *
 * Centered at `(50% W, 46.3% H)` (`(960, 500)` on 1920x1080):
 * - `alpha = 0` inside inner clear circle `r <= (589 / 1080) * H`
 * - Linearly ramps to `52/255` (~`0.204`) at `r >= (1084 / 1080) * H`
 */
export function computeMaskBleedingAlpha(
  x: number,
  y: number,
  width: number,
  height: number,
  intensity = 1,
): number {
  if (width <= 0 || height <= 0 || intensity <= 0) return 0;
  const cx = width * MASK_BLEEDING_CENTER_X_RATIO;
  const cy = height * MASK_BLEEDING_CENTER_Y_RATIO;
  const rIn = height * MASK_BLEEDING_INNER_RADIUS_H_RATIO;
  const rOut = height * MASK_BLEEDING_OUTER_RADIUS_H_RATIO;
  if (rOut <= rIn) return 0;
  const r = Math.hypot(x - cx, y - cy);
  if (r <= rIn) return 0;
  const t = r >= rOut ? 1 : (r - rIn) / (rOut - rIn);
  return MASK_BLEEDING_PEAK_ALPHA * t * clamp01(intensity);
}

/**
 * Computes Layer 2 (`Mask-Bleeding2`) pure-red elliptical radial vignette alpha at pixel `(x, y)`
 * for a viewport of `(width, height)` multiplied by `HittedTransAlpha` oscillator `phase` (`0..1`).
 *
 * Centered at `(50% W, 46.3% H)` (`(960, 500)` on 1920x1080):
 * - `alpha = 0` inside clear elliptical core `rx_in = (611 / 1920) * W`, `ry_in = (556 / 1080) * H`
 * - Linearly ramps to `142/255` (~`0.557`) at `rx_out = (1099 / 1920) * W`, `ry_out = (999 / 1080) * H`
 */
export function computeMaskBleeding2Alpha(
  x: number,
  y: number,
  width: number,
  height: number,
  phase = 1,
): number {
  if (width <= 0 || height <= 0 || phase <= 0) return 0;
  const cx = width * MASK_BLEEDING_CENTER_X_RATIO;
  const cy = height * MASK_BLEEDING_CENTER_Y_RATIO;
  const rxIn = width * MASK_BLEEDING2_INNER_RX_W_RATIO;
  const ryIn = height * MASK_BLEEDING2_INNER_RY_H_RATIO;
  const rxOut = width * MASK_BLEEDING2_OUTER_RX_W_RATIO;
  const ryOut = height * MASK_BLEEDING2_OUTER_RY_H_RATIO;
  if (rxIn <= 0 || ryIn <= 0 || rxOut <= rxIn || ryOut <= ryIn) return 0;

  const dx = x - cx;
  const dy = y - cy;
  const dIn = Math.hypot(dx / rxIn, dy / ryIn);
  if (dIn <= 1) return 0;
  const dOut = Math.hypot(dx / rxOut, dy / ryOut);
  if (dOut >= 1) return MASK_BLEEDING2_PEAK_ALPHA * clamp01(phase);

  const denom = dIn - dOut;
  const t = denom > 1e-9 ? clamp01((dOut * (dIn - 1)) / denom) : 1;
  return MASK_BLEEDING2_PEAK_ALPHA * t * clamp01(phase);
}

export interface HitVignetteState {
  /** Layer 1 (`AttackedMask`): remaining active duration in seconds (0..0.5). Single instance, no stacking. */
  layer1RemainSec: number;
  /** Layer 2 (`HittedTransAlpha` + `Mask-Bleeding2`): active flag. */
  layer2Active: boolean;
  /** Layer 2 remaining lifetime in seconds (`420` while low-HP, `2.0` on heal wind-down or penalty). */
  layer2RemainSec: number;
  /** Layer 2 linear triangle-wave phase (`0..1`), multiplying Layer 2 peak alpha. */
  layer2Phase: number;
  /** Layer 2 oscillation direction: `true` = rising (`0 -> 1`), `false` = falling (`1 -> 0`). */
  layer2Rising: boolean;
  /** Tracks previous low-HP state to detect heal transitions (`<= 20%` -> `> 20%`). */
  wasLowHp: boolean;
  /** True when winding down after healing above 20% so it finishes cleanly at `phase <= 0`. */
  layer2WindDownAtZero: boolean;
}

export interface DamageBreakdownBaseline {
  projectile17mm: number;
  projectile42mm: number;
  collision: number;
  overspeed: number;
  overheat: number;
  overpower: number;
  offline: number;
}

export interface DamageBreakdownDeltas {
  armorOrCollisionDelta: number;
  penaltyDelta: number;
  nextBaseline: DamageBreakdownBaseline;
}

function sanitizeCounter(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return value;
}

/** Normalizes partial robot damage breakdown counters for monotonic delta detection. */
export function normalizeDamageBreakdown(
  breakdown?: Partial<MatchRobotDamageBreakdownSnapshot> | null,
): DamageBreakdownBaseline {
  return {
    projectile17mm: sanitizeCounter(breakdown?.projectile17mm),
    projectile42mm: sanitizeCounter(breakdown?.projectile42mm),
    collision: sanitizeCounter(breakdown?.collision),
    overspeed: sanitizeCounter(breakdown?.overspeed),
    overheat: sanitizeCounter(breakdown?.overheat),
    overpower: sanitizeCounter(breakdown?.overpower),
    offline: sanitizeCounter(breakdown?.offline ?? breakdown?.moduleOffline),
  };
}

/**
 * Computes positive counter increments for Layer 1 (`17mm`, `42mm`, `collision`) and
 * Layer 2 (`overspeed`, `overheat`, `overpower`, `offline`) while safely absorbing resets/respawns.
 */
export function extractDamageBreakdownDeltas(
  prev: DamageBreakdownBaseline | null,
  current?: Partial<MatchRobotDamageBreakdownSnapshot> | null,
): DamageBreakdownDeltas {
  const next = normalizeDamageBreakdown(current);
  if (!prev) {
    return { armorOrCollisionDelta: 0, penaltyDelta: 0, nextBaseline: next };
  }
  const posDelta = (a: number, b: number) => (b > a ? b - a : 0);
  const armorOrCollisionDelta =
    posDelta(prev.projectile17mm, next.projectile17mm) +
    posDelta(prev.projectile42mm, next.projectile42mm) +
    posDelta(prev.collision, next.collision);
  const penaltyDelta =
    posDelta(prev.overspeed, next.overspeed) +
    posDelta(prev.overheat, next.overheat) +
    posDelta(prev.overpower, next.overpower) +
    posDelta(prev.offline, next.offline);
  return { armorOrCollisionDelta, penaltyDelta, nextBaseline: next };
}

export function createInitialHitVignetteState(): HitVignetteState {
  return {
    layer1RemainSec: 0,
    layer2Active: false,
    layer2RemainSec: 0,
    layer2Phase: 0,
    layer2Rising: true,
    wasLowHp: false,
    layer2WindDownAtZero: false,
  };
}

/** Official low-HP trigger predicate: `isAlive && hp > 0 && maxHp > 0 && hp <= maxHp * 0.2`. */
export function isLowHpCondition(
  hp: number | undefined,
  maxHp: number | undefined,
  isAlive: boolean,
): boolean {
  if (!isAlive) return false;
  if (typeof hp !== 'number' || typeof maxHp !== 'number') return false;
  if (!Number.isFinite(hp) || !Number.isFinite(maxHp)) return false;
  return hp > 0 && maxHp > 0 && hp <= maxHp * LOW_HP_THRESHOLD_RATIO;
}

export function isHitVignetteActive(state: Readonly<HitVignetteState>): boolean {
  return state.layer1RemainSec > STEP_EPS || state.layer2Active;
}

/** Triggers or refreshes Layer 1 (`AttackedMask`, 0.5s single instance, no alpha stacking). */
export function triggerArmorHitFlash(state: HitVignetteState): void {
  state.layer1RemainSec = HIT_FLASH_DURATION_SEC;
}

/**
 * Synchronizes low-HP continuous breathing (`remainSec = 420`) and graceful heal wind-down
 * (`remainSec = 2.0` so Layer 2 finishes its current fade cleanly back to `phase <= 0`).
 */
export function syncLowHpState(state: HitVignetteState, isLowHp: boolean): void {
  if (isLowHp) {
    if (!state.layer2Active) {
      state.layer2Active = true;
      state.layer2Phase = 0;
      state.layer2Rising = true;
    }
    state.layer2RemainSec = LOW_HP_PULSE_REMAIN_SEC;
    state.layer2WindDownAtZero = false;
    state.wasLowHp = true;
  } else if (state.wasLowHp) {
    state.wasLowHp = false;
    if (state.layer2Active) {
      state.layer2RemainSec = PENALTY_PULSE_DURATION_SEC;
      state.layer2WindDownAtZero = true;
    }
  }
}

/**
 * Triggers Layer 2 penalty HP-loss pulse (`overspeed`, `overheat`, `overpower`, `offline`):
 * - If inactive: starts from `phase = 0, rising = true, remainSec = 2.0`
 * - If active and NOT in low-HP: refreshes `remainSec = 2.0`
 * - If in low-HP: NEVER truncates the active `420s` low-HP pulse
 */
export function triggerPenaltyPulse(state: HitVignetteState, isLowHp: boolean): void {
  if (isLowHp) {
    syncLowHpState(state, true);
    return;
  }
  if (!state.layer2Active) {
    state.layer2Active = true;
    state.layer2Phase = 0;
    state.layer2Rising = true;
    state.layer2RemainSec = PENALTY_PULSE_DURATION_SEC;
    state.layer2WindDownAtZero = false;
  } else {
    state.layer2RemainSec = PENALTY_PULSE_DURATION_SEC;
    state.layer2WindDownAtZero = false;
  }
}

/** Immediate stop & clear for death, spectator, settlement, or yellow-card screen block (`DestroyAliveMask`). */
export function clearHitVignetteState(state: HitVignetteState): void {
  state.layer1RemainSec = 0;
  state.layer2Active = false;
  state.layer2RemainSec = 0;
  state.layer2Phase = 0;
  state.layer2Rising = true;
  state.wasLowHp = false;
  state.layer2WindDownAtZero = false;
}

/**
 * Advances Layer 1 countdown (`0.5s`) and Layer 2 `HittedTransAlpha` exact linear triangle wave
 * (`0 -> 1` in `1.0s`, `1 -> 0` in `1.0s`, speed = `1.0/sec`) across arbitrary `dtSec >= 0`.
 */
export function stepHitVignetteState(
  state: HitVignetteState,
  dtSec: number,
  isLowHp: boolean,
): void {
  if (!Number.isFinite(dtSec) || dtSec <= 0) return;

  // Layer 1: single 0.5s active timer
  if (state.layer1RemainSec > 0) {
    state.layer1RemainSec = Math.max(0, state.layer1RemainSec - dtSec);
    if (state.layer1RemainSec <= STEP_EPS) {
      state.layer1RemainSec = 0;
    }
  }

  // Layer 2: exact piecewise linear triangle wave (1.0/sec)
  if (!state.layer2Active) return;

  let remainingDt = dtSec;
  let guard = 0;
  while (remainingDt > STEP_EPS && state.layer2Active && guard < 1024) {
    guard += 1;
    if (state.layer2Rising) {
      const distToPeak = Math.max(0, 1 - state.layer2Phase);
      const timeToPeak = distToPeak / TRIANGLE_WAVE_SPEED_PER_SEC;
      const seg = Math.min(remainingDt, timeToPeak);
      state.layer2Phase = Math.min(1, state.layer2Phase + seg * TRIANGLE_WAVE_SPEED_PER_SEC);
      remainingDt -= seg;
      if (isLowHp) {
        state.layer2RemainSec = LOW_HP_PULSE_REMAIN_SEC;
      } else {
        state.layer2RemainSec = Math.max(0, state.layer2RemainSec - seg);
      }
      if (state.layer2Phase >= 1 - STEP_EPS) {
        state.layer2Phase = 1;
        state.layer2Rising = false;
      }
    } else {
      const distToZero = Math.max(0, state.layer2Phase);
      const timeToZero = distToZero / TRIANGLE_WAVE_SPEED_PER_SEC;
      const seg = Math.min(remainingDt, timeToZero);
      state.layer2Phase = Math.max(0, state.layer2Phase - seg * TRIANGLE_WAVE_SPEED_PER_SEC);
      remainingDt -= seg;
      if (isLowHp) {
        state.layer2RemainSec = LOW_HP_PULSE_REMAIN_SEC;
      } else {
        state.layer2RemainSec = Math.max(0, state.layer2RemainSec - seg);
      }
      if (state.layer2Phase <= STEP_EPS) {
        state.layer2Phase = 0;
        if (!isLowHp && (state.layer2WindDownAtZero || state.layer2RemainSec <= STEP_EPS)) {
          state.layer2Active = false;
          state.layer2RemainSec = 0;
          state.layer2Rising = true;
          state.layer2WindDownAtZero = false;
          break;
        }
        state.layer2Rising = true;
      }
    }
  }
}

/**
 * Renders Layer 1 (`Mask-Bleeding`) and independent sibling Layer 2 (`Mask-Bleeding2`)
 * as pure `#FF0000` radial vignettes scaled cleanly to the viewport with zero 1px gray border
 * and zero crosshair directional indicators.
 */
export function drawOfficialHitVignettes(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  layer1Active: boolean,
  layer2Phase: number,
): void {
  ctx.clearRect(0, 0, width, height);
  if (width < 1 || height < 1) return;

  const cx = width * MASK_BLEEDING_CENTER_X_RATIO;
  const cy = height * MASK_BLEEDING_CENTER_Y_RATIO;

  if (layer1Active) {
    const rIn = height * MASK_BLEEDING_INNER_RADIUS_H_RATIO;
    const rOut = height * MASK_BLEEDING_OUTER_RADIUS_H_RATIO;
    if (rOut > rIn) {
      const grad = ctx.createRadialGradient(cx, cy, rIn, cx, cy, rOut);
      grad.addColorStop(0, 'rgba(255, 0, 0, 0)');
      grad.addColorStop(1, `rgba(255, 0, 0, ${MASK_BLEEDING_PEAK_ALPHA.toFixed(6)})`);
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, width, height);
    }
  }

  const clampedPhase = clamp01(layer2Phase);
  if (clampedPhase > 1e-4) {
    const rxOut = width * MASK_BLEEDING2_OUTER_RX_W_RATIO;
    const ryOut = height * MASK_BLEEDING2_OUTER_RY_H_RATIO;
    const peak = MASK_BLEEDING2_PEAK_ALPHA * clampedPhase;
    if (rxOut > 0 && ryOut > 0) {
      ctx.save();
      ctx.translate(cx, cy);
      ctx.scale(rxOut, ryOut);
      const grad = ctx.createRadialGradient(0, 0, MASK_BLEEDING2_INNER_ELLIPSE_RATIO, 0, 0, 1);
      grad.addColorStop(0, 'rgba(255, 0, 0, 0)');
      grad.addColorStop(1, `rgba(255, 0, 0, ${peak.toFixed(6)})`);
      ctx.fillStyle = grad;
      ctx.fillRect(-cx / rxOut, -cy / ryOut, width / rxOut, height / ryOut);
      ctx.restore();
    }
  }
}

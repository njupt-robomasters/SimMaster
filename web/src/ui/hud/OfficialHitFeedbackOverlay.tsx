import React, { useEffect, useRef } from 'react';
import type { MatchRobotDamageBreakdownSnapshot } from '@/contracts';
import type { HitMarkerState } from './hudTypes';
import {
  clearHitVignetteState,
  createInitialHitVignetteState,
  drawOfficialHitVignettes,
  extractDamageBreakdownDeltas,
  isHitVignetteActive,
  isLowHpCondition,
  normalizeDamageBreakdown,
  stepHitVignetteState,
  syncLowHpState,
  triggerArmorHitFlash,
  triggerPenaltyPulse,
  type DamageBreakdownBaseline,
  type HitVignetteState,
} from './utils/hitVignetteState';

export {
  HIT_FLASH_DURATION_SEC,
  LOW_HP_PULSE_REMAIN_SEC,
  LOW_HP_THRESHOLD_RATIO,
  MASK_BLEEDING2_INNER_ELLIPSE_RATIO,
  MASK_BLEEDING2_INNER_RX_W_RATIO,
  MASK_BLEEDING2_INNER_RY_H_RATIO,
  MASK_BLEEDING2_OUTER_RX_W_RATIO,
  MASK_BLEEDING2_OUTER_RY_H_RATIO,
  MASK_BLEEDING2_PEAK_ALPHA,
  MASK_BLEEDING_CENTER_X_RATIO,
  MASK_BLEEDING_CENTER_Y_RATIO,
  MASK_BLEEDING_INNER_RADIUS_H_RATIO,
  MASK_BLEEDING_OUTER_RADIUS_H_RATIO,
  MASK_BLEEDING_PEAK_ALPHA,
  PENALTY_PULSE_DURATION_SEC,
  TRIANGLE_WAVE_SPEED_PER_SEC,
  clearHitVignetteState,
  computeMaskBleeding2Alpha,
  computeMaskBleedingAlpha,
  createInitialHitVignetteState,
  drawOfficialHitVignettes,
  extractDamageBreakdownDeltas,
  isHitVignetteActive,
  isLowHpCondition,
  stepHitVignetteState,
  syncLowHpState,
  triggerArmorHitFlash,
  triggerPenaltyPulse,
} from './utils/hitVignetteState';
export type {
  DamageBreakdownBaseline,
  DamageBreakdownDeltas,
  HitVignetteState,
} from './utils/hitVignetteState';

export interface OfficialHitFeedbackOverlayProps {
  /** Latest hit event; only incoming hits (`incoming !== false`) trigger Layer 1 (`Mask-Bleeding`). */
  hitMarker?: HitMarkerState | null;
  /** Possessed robot ID (resets damage-breakdown baseline when switching robots). */
  robotId?: number | null;
  /** Current HP of locally possessed robot. */
  hp?: number;
  /** Max HP of locally possessed robot. */
  maxHp?: number;
  /** Whether locally possessed robot is alive (defaults to true when omitted). */
  isAlive?: boolean;
  /** Cumulative per-source HP loss counters for collision/armor and penalty (`penalty`/`offline`/`moduleOffline`) triggers. */
  damageBreakdown?: Partial<MatchRobotDamageBreakdownSnapshot> | null;
  /** Suppresses both layers in Spectator mode. */
  isSpectator?: boolean;
  /** Suppresses both layers during match Settlement. */
  isSettlement?: boolean;
  /** Suppresses both layers when screen is blocked by yellow card. */
  blocked?: boolean;
}

/**
 * Official RoboMaster Hit Flash (`Mask-Bleeding`) & Low-HP / Penalty Vignette (`Mask-Bleeding2`):
 * - Layer 1 (`AttackedMask`): 0.5s single-instance pure-red radial vignette on incoming 17mm/42mm/collision hits.
 * - Layer 2 (`HittedTransAlpha` + `Mask-Bleeding2`): 2.0s linear triangle-wave elliptical vignette while `<= 20%` HP
 *   (graceful wind-down on heal `> 20%`) or on penalty HP loss (`penalty`, `offline`, `moduleOffline`).
 * - Immediately clears both layers on death, spectator, settlement, or yellow-card block.
 * - Schedules zero idle `requestAnimationFrame` callbacks and performs zero idle canvas clears when inactive.
 */
export const OfficialHitFeedbackOverlay = React.memo(function OfficialHitFeedbackOverlay({
  hitMarker = null,
  robotId = null,
  hp,
  maxHp,
  isAlive = true,
  damageBreakdown = null,
  isSpectator = false,
  isSettlement = false,
  blocked = false,
}: OfficialHitFeedbackOverlayProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stateRef = useRef<HitVignetteState>(createInitialHitVignetteState());
  const isLowHpRef = useRef<boolean>(false);
  // Start true so initial mount performs one clean clearRect; subsequent idle ticks perform 0 clears.
  const hasPaintedContentRef = useRef<boolean>(true);
  const lastSeenHitTsRef = useRef<number>(-1);
  const prevRobotIdRef = useRef<number | null>(robotId);
  const prevBreakdownRef = useRef<DamageBreakdownBaseline | null>(null);
  const rafRef = useRef<number | null>(null);
  const lastRafMsRef = useRef<number | null>(null);
  const damageBreakdownRef = useRef(damageBreakdown);
  damageBreakdownRef.current = damageBreakdown;
  const hitMarkerRef = useRef(hitMarker);
  hitMarkerRef.current = hitMarker;

  const effectiveAlive = Boolean(isAlive && (hp === undefined || hp > 0));
  const suppressed = Boolean(blocked || isSpectator || isSettlement || !effectiveAlive);

  const stopLoop = () => {
    if (rafRef.current !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(rafRef.current);
    }
    rafRef.current = null;
    lastRafMsRef.current = null;
  };

  const paintCurrentState = () => {
    const s = stateRef.current;
    const active = isHitVignetteActive(s);
    if (!active && !hasPaintedContentRef.current) return;

    const canvas = canvasRef.current;
    if (!canvas) {
      if (!active) hasPaintedContentRef.current = false;
      return;
    }
    const dpr = Math.min(
      typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1,
      2,
    );
    const cssW = canvas.clientWidth || (typeof window !== 'undefined' ? window.innerWidth : 0);
    const cssH = canvas.clientHeight || (typeof window !== 'undefined' ? window.innerHeight : 0);
    if (cssW < 1 || cssH < 1) return;

    const targetW = Math.max(1, Math.round(cssW * dpr));
    const targetH = Math.max(1, Math.round(cssH * dpr));
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    drawOfficialHitVignettes(
      ctx,
      cssW,
      cssH,
      s.layer1RemainSec > 0,
      s.layer2Active ? s.layer2Phase : 0,
    );
    hasPaintedContentRef.current = active;
  };

  const scheduleNextFrame = () => {
    if (typeof window === 'undefined' || rafRef.current !== null) return;
    lastRafMsRef.current = performance.now();
    const tick = (nowMs: number) => {
      rafRef.current = null;
      const prevMs = lastRafMsRef.current ?? nowMs;
      lastRafMsRef.current = nowMs;
      const dtSec = Math.min(0.1, Math.max(0, (nowMs - prevMs) / 1000));

      stepHitVignetteState(stateRef.current, dtSec, isLowHpRef.current);
      paintCurrentState();

      if (isHitVignetteActive(stateRef.current)) {
        rafRef.current = window.requestAnimationFrame(tick);
      } else {
        lastRafMsRef.current = null;
      }
    };
    rafRef.current = window.requestAnimationFrame(tick);
  };

  useEffect(() => () => stopLoop(), []);

  // Primitive keys only — 25 Hz new `damageBreakdown` object references with unchanged counts never re-run this effect.
  const hasDamageBreakdown = Boolean(damageBreakdown);
  const { projectile17mm, projectile42mm, collision, penalty, offline, moduleOffline } = damageBreakdown ?? {};
  const hitTimestampMs = hitMarker?.timestampMs ?? null;
  const hitIncoming = hitMarker?.incoming;

  useEffect(() => {
    const latestBreakdown = damageBreakdownRef.current;
    const latestHit = hitMarkerRef.current;
    const isLowHp = !suppressed && isLowHpCondition(hp, maxHp, effectiveAlive);
    isLowHpRef.current = isLowHp;

    if (suppressed) {
      if (latestHit && Number.isFinite(latestHit.timestampMs)) {
        lastSeenHitTsRef.current = latestHit.timestampMs;
      } else if (!latestHit) {
        lastSeenHitTsRef.current = -1;
      }
      prevRobotIdRef.current = robotId;
      prevBreakdownRef.current = latestBreakdown
        ? normalizeDamageBreakdown(latestBreakdown)
        : null;

      clearHitVignetteState(stateRef.current);
      stopLoop();
      paintCurrentState();
      return;
    }

    // 1. Synchronize Low-HP (<= 20%) continuous breathing / > 20% graceful wind-down
    syncLowHpState(stateRef.current, isLowHp);

    // 2. Detect damageBreakdown increments (reset baseline cleanly when switching robots)
    if (prevRobotIdRef.current !== robotId) {
      prevRobotIdRef.current = robotId;
      prevBreakdownRef.current = latestBreakdown
        ? normalizeDamageBreakdown(latestBreakdown)
        : null;
    } else if (latestBreakdown) {
      const { armorOrCollisionDelta, penaltyDelta, nextBaseline } =
        extractDamageBreakdownDeltas(prevBreakdownRef.current, latestBreakdown);
      prevBreakdownRef.current = nextBaseline;

      if (armorOrCollisionDelta > 0) {
        triggerArmorHitFlash(stateRef.current);
      }
      if (penaltyDelta > 0) {
        triggerPenaltyPulse(stateRef.current, isLowHp);
      }
    } else {
      prevBreakdownRef.current = null;
    }

    // 3. Detect incoming hitMarker (17mm / 42mm / collision) even without relativeAngleRad; ignore outgoing shooter hits
    if (!latestHit) {
      lastSeenHitTsRef.current = -1;
    } else if (
      Number.isFinite(latestHit.timestampMs) &&
      latestHit.timestampMs !== lastSeenHitTsRef.current
    ) {
      lastSeenHitTsRef.current = latestHit.timestampMs;
      if (latestHit.incoming !== false) {
        triggerArmorHitFlash(stateRef.current);
      }
    }

    // 4. Paint synchronously only when active or clearing previously painted content
    paintCurrentState();
    if (isHitVignetteActive(stateRef.current)) {
      scheduleNextFrame();
    } else {
      stopLoop();
    }
  }, [
    suppressed,
    robotId,
    hp,
    maxHp,
    effectiveAlive,
    hitTimestampMs,
    hitIncoming,
    hasDamageBreakdown,
    projectile17mm,
    projectile42mm,
    collision,
    penalty,
    offline,
    moduleOffline,
  ]);

  if (suppressed) return null;

  return (
    <canvas
      ref={canvasRef}
      className="pointer-events-none fixed inset-0 z-[15] h-full w-full"
      data-hit-feedback-overlay
      aria-hidden="true"
    />
  );
});

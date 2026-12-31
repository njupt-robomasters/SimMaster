import type { MatchRobotSnapshot } from '@/contracts';
import type { SupportedLanguage } from '@/i18n';
import { launcherSpeedLimitMps } from '@/sim/launcherSettings';

export interface HeatReticleCanvasProps {
  robot: MatchRobotSnapshot | undefined;
  muzzleSpeedMps: number;
  visible: boolean;
  showOuterArcs?: boolean;
  previewAimbotCamera?: boolean;
  aimbotExposureEv?: number;
  aimbotExposureMs?: number;
  isMatchFinished?: boolean;
  language?: SupportedLanguage;
  /** Optional explicit Auto-Aim FOV preview override in degrees (`10..120`); null/undefined defers to live slider/input interaction. */
  autoAimFovPreviewDeg?: number | null;
  /** Optional explicit camera vertical FOV override in degrees for Auto-Aim FOV frame projection. */
  cameraVerticalFovDeg?: number;
}

export interface ReticleTelemetryDisplay {
  speedLabel: '射击初速度';
  speedText: string;
  overspeed: boolean;
  ammoLabel: '允许发弹量';
  ammoValue: number;
  ammoText: string;
  ammoAlert: boolean;
  reserveText: string | null;
}

export const RETICLE_HEAT_NORMAL_COLOR = '#91F2D2';
export const RETICLE_HEAT_WARM_COLOR = '#F6D455';
export const RETICLE_HEAT_HOT_COLOR = '#F54248';

export type HeatRingColorTier = 'normal' | 'yellow' | 'red';

export interface HeatRingVisualState {
  /** Clamped heat progress arc sweep ratio (`Math.min(1, Math.max(0, currentHeat / heatLimit))`). */
  sweepRatio: number;
  /** Strictly follows `Q1 / Q0`: `> 0.75` red, `> 0.50` yellow, `<= 0.50` normal mint-white. */
  tier: HeatRingColorTier;
  color: string;
  /** True strictly while `Q1 > Q0` (drives centered `热量超限` banner and red glow pulse). */
  isHeatExceeded: boolean;
}

/**
 * Exact 1:1 `Crosshair.UpdateSingleShooter` heat arc & overheat banner state:
 * - Arc sweep length always follows `clamp(Q1 / Q0, 0, 1)` (never pinned to 1.0 once `Q1 <= Q0`).
 * - Arc color strictly follows `Q1 / Q0` (`> 0.75` red, `> 0.50` yellow, `<= 0.50` mint-white).
 * - Center `热量超限` banner is shown strictly while `Q1 > Q0` (FPV blackout & fire lock remain
 *   controlled independently by referee `isHeatLocked` until `Q1 <= 0`).
 */
export function computeHeatRingState(
  currentHeat: number,
  heatLimit: number,
  isMatchFinished = false,
): HeatRingVisualState {
  const safeHeat = Number.isFinite(currentHeat) ? Math.max(0, currentHeat) : 0;
  const safeLimit = Number.isFinite(heatLimit) && heatLimit > 0 ? heatLimit : 100;
  const sweepRatio = Math.min(1, Math.max(0, safeHeat / safeLimit));
  const isHeatExceeded = !isMatchFinished && safeHeat > safeLimit;
  const tier: HeatRingColorTier =
    sweepRatio > 0.75 ? 'red' : sweepRatio > 0.5 ? 'yellow' : 'normal';
  const color =
    tier === 'red'
      ? RETICLE_HEAT_HOT_COLOR
      : tier === 'yellow'
        ? RETICLE_HEAT_WARM_COLOR
        : RETICLE_HEAT_NORMAL_COLOR;
  return {
    sweepRatio,
    tier,
    color,
    isHeatExceeded,
  };
}

function speedDisplay(
  robot: Pick<MatchRobotSnapshot, 'robotId' | 'launcherCaliberMm'> | undefined,
  speed: number,
) {
  if (!Number.isFinite(speed) || speed <= 0) return { speedText: '-', overspeed: false };
  return { speedText: speed.toFixed(1), overspeed: speed > launcherSpeedLimitMps(robot) };
}

/** Formats official FPV right-flank muzzle velocity, allowed ammo & Fortress reserve ammo (+N). */
export function formatReticleTelemetry(
  robot: Pick<MatchRobotSnapshot, 'robotId' | 'launcherCaliberMm' | 'ammoRemaining' | 'ammoReserve'> | undefined,
  muzzleSpeedMps: number,
  isMatchFinished = false,
): ReticleTelemetryDisplay {
  const { speedText, overspeed } = speedDisplay(robot, muzzleSpeedMps);
  const ammoValue = isMatchFinished ? 0 : Math.trunc(robot?.ammoRemaining ?? 0);
  const reserveValue = isMatchFinished ? 0 : Math.max(0, Math.trunc(robot?.ammoReserve ?? 0));

  return {
    speedLabel: '射击初速度',
    speedText,
    overspeed,
    ammoLabel: '允许发弹量',
    ammoValue,
    ammoText: String(ammoValue),
    ammoAlert: ammoValue <= 0,
    reserveText: reserveValue > 0 ? `+${reserveValue}` : null,
  };
}

/**
 * Suppresses fire-lock outer ring & `已超限，锁定 Xs` readout whenever the match has ended,
 * the robot has been red-card ejected (showing the official `罚下` plaque), or the robot is dead.
 */
export function shouldShowReticleFireLock(
  robot:
    | Pick<MatchRobotSnapshot, 'fireLockRemainingSeconds' | 'isRedCardEjected' | 'isAlive'>
    | undefined,
  isMatchFinished = false,
): boolean {
  if (!robot || isMatchFinished) return false;
  if (robot.isRedCardEjected || !robot.isAlive) return false;
  return robot.fireLockRemainingSeconds > 0;
}

export function computeReticleFireLock(robot: MatchRobotSnapshot | undefined, isMatchFinished = false) {
  const locked = shouldShowReticleFireLock(robot, isMatchFinished);
  const remaining = locked ? Math.max(0, robot?.fireLockRemainingSeconds ?? 0) : 0;
  return { locked, tenths: locked ? Math.max(1, Math.round(remaining * 10)) : 0, seconds: Math.ceil(remaining) };
}

export type ReticleFireLock = ReturnType<typeof computeReticleFireLock>;

export function areHeatReticlePropsEqual(
  prev: HeatReticleCanvasProps,
  next: HeatReticleCanvasProps,
): boolean {
  if (
    prev.visible !== next.visible ||
    prev.showOuterArcs !== next.showOuterArcs ||
    prev.previewAimbotCamera !== next.previewAimbotCamera ||
    prev.isMatchFinished !== next.isMatchFinished ||
    prev.language !== next.language ||
    prev.autoAimFovPreviewDeg !== next.autoAimFovPreviewDeg ||
    prev.cameraVerticalFovDeg !== next.cameraVerticalFovDeg
  ) {
    return false;
  }
  if (
    next.previewAimbotCamera &&
    (prev.aimbotExposureEv !== next.aimbotExposureEv ||
      prev.aimbotExposureMs !== next.aimbotExposureMs)
  ) {
    return false;
  }
  if (prev.muzzleSpeedMps !== next.muzzleSpeedMps) {
    const before = speedDisplay(prev.robot, prev.muzzleSpeedMps);
    const after = speedDisplay(next.robot, next.muzzleSpeedMps);
    if (before.speedText !== after.speedText || before.overspeed !== after.overspeed) return false;
  }
  const pr = prev.robot;
  const nr = next.robot;
  if (pr === nr) return true;
  if (!pr || !nr) return false;
  if (pr.robotId !== nr.robotId || pr.launcherCaliberMm !== nr.launcherCaliberMm) return false;
  const prevHeatState = computeHeatRingState(pr.currentHeat, pr.heatLimit, Boolean(prev.isMatchFinished));
  const nextHeatState = computeHeatRingState(nr.currentHeat, nr.heatLimit, Boolean(next.isMatchFinished));
  const prevLock = computeReticleFireLock(pr, prev.isMatchFinished);
  const nextLock = computeReticleFireLock(nr, next.isMatchFinished);
  return (
    Math.round(prevHeatState.sweepRatio * 1000) === Math.round(nextHeatState.sweepRatio * 1000) &&
    prevHeatState.tier === nextHeatState.tier &&
    prevHeatState.isHeatExceeded === nextHeatState.isHeatExceeded &&
    Math.trunc(pr.ammoRemaining) === Math.trunc(nr.ammoRemaining) &&
    Math.max(0, Math.trunc(pr.ammoReserve)) === Math.max(0, Math.trunc(nr.ammoReserve)) &&
    pr.isHeatLocked === nr.isHeatLocked &&
    pr.isAlive === nr.isAlive &&
    pr.isRedCardEjected === nr.isRedCardEjected &&
    prevLock.locked === nextLock.locked &&
    prevLock.tenths === nextLock.tenths &&
    prevLock.seconds === nextLock.seconds
  );
}

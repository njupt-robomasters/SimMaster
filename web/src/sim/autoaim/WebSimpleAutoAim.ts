import { predictAimFrame } from '../combat/combatTargetBuilders';
import type { Vec3Tuple } from '@/contracts';
import { DEFAULT_42MM_MUZZLE_SPEED_MPS, type AutoAimMode } from '../types';
import {
  addVec3,
  clamp,
  crossVec3,
  DEG_TO_RAD,
  directionFromYawPitch,
  distanceVec3,
  dotVec3,
  lengthSqVec3,
  normalizeVec3,
  RAD_TO_DEG,
  scaleVec3,
  subVec3,
  vec3,
  wrapAngleRad,
} from '../math3d';
import {
  DEFAULT_BALLISTICS_SETTINGS,
  type AutoAimSolution,
  type BallisticsSettings,
  type CombatTarget,
  type ProjectileAmmoType,
} from '../combat/BallisticsEngine';
import { computeAutoAimCandidates } from '../combat/AutoAimSolver';
import {
  computeAutoAimProjection,
  DEFAULT_AUTO_AIM_FOV_DEG,
  normalizeAutoAimFovDeg,
} from './AutoAimProjection';
import { isTargetEligible, willBallisticShotHit, type ClearLineOfSightQuery } from './BallisticFireControl';

export {
  willBallisticShotHit,
  type BallisticShotHit,
  type ClearLineOfSightQuery,
  type WillBallisticShotHitParams,
} from './BallisticFireControl';

/** Official 4:3 Auto-Aim default horizontal FOV (`AppSettings.DefaultAutoAimFovDeg = 45°`). */
export const WEB_AUTO_AIM_DEFAULT_FOV_DEG = DEFAULT_AUTO_AIM_FOV_DEG;
export const WEB_AUTO_AIM_DEFAULT_MAX_RANGE_M = 32.0;
export const WEB_AUTO_AIM_17MM_SPEED_MPS = 25.0;
export const WEB_AUTO_AIM_42MM_SPEED_MPS = DEFAULT_42MM_MUZZLE_SPEED_MPS;
const BASE_REAIM_RAD = 0.5 * DEG_TO_RAD;

export interface WebAutoAimTelemetry {
  active: boolean;
  locked: boolean;
  lockedTargetId: number | null;
  lockedArmorId: number | null;
  targetKind: CombatTarget['kind'] | null;
  targetArmorWorldPos: Vec3Tuple | null;
  predictedHitWorldPos: Vec3Tuple | null;
  angularErrorDeg: number;
  distanceM: number;
  flightTimeSec: number;
  firePermitted: boolean;
  fovDeg: number;
  maxRangeM: number;
}

export interface GimbalAxisState {
  angleRad: number;
  velocityRadS: number;
}

export interface WebAutoAimUpdateParams {
  dtSec: number;
  active: boolean;
  shooterId: number;
  isHeavy42mm?: boolean;
  projectileSpeedMps?: number;
  currentYawRad: number;
  currentPitchRad: number;
  muzzlePosition: Vec3Tuple;
  cameraPosition: Vec3Tuple;
  cameraForward: Vec3Tuple;
  cameraUp?: Vec3Tuple;
  gimbalPivot: Vec3Tuple;
  barrelLengthM: number;
  minPitchRad: number;
  maxPitchRad: number;
  fovDeg?: number;
  cameraVerticalFovDeg?: number;
  viewportAspect?: number;
  maxRangeM?: number;
  mode?: AutoAimMode;
  targets: readonly CombatTarget[];
  maxGimbalSpeedRadS?: number;
  maxGimbalAccelRadS2?: number;
  fireAngleToleranceDeg?: number;
  /** A shot is already in flight for the current lit group. Continue tracking. */
  suppressRuneFire?: boolean;
  ballisticsSettings?: BallisticsSettings;
  hasClearLineOfSight?: ClearLineOfSightQuery;
}

export interface WebAutoAimUpdateResult {
  nextYawRad: number;
  nextPitchRad: number;
  solution: AutoAimSolution | null;
  telemetry: WebAutoAimTelemetry;
}

export function createIdleAutoAimTelemetry(
  fovDeg = WEB_AUTO_AIM_DEFAULT_FOV_DEG,
  maxRangeM = WEB_AUTO_AIM_DEFAULT_MAX_RANGE_M,
): WebAutoAimTelemetry {
  return {
    active: false,
    locked: false,
    lockedTargetId: null,
    lockedArmorId: null,
    targetKind: null,
    targetArmorWorldPos: null,
    predictedHitWorldPos: null,
    angularErrorDeg: 0,
    distanceM: 0,
    flightTimeSec: 0,
    firePermitted: false,
    fovDeg,
    maxRangeM,
  };
}

/**
 * Acceleration-limited smooth gimbal slew mirroring native `IdealAutoAimer.AdvanceAxis`.
 * Converges cleanly onto the predicted aim angle without overshoot or oscillation.
 */
export function advanceGimbalAxis(
  current: GimbalAxisState,
  targetRad: number,
  dtSec: number,
  maxSpeedRadS: number,
  maxAccelRadS2: number,
  wrap: boolean,
): GimbalAxisState {
  if (dtSec <= 1e-6 || maxSpeedRadS <= 0 || maxAccelRadS2 <= 0) {
    return current;
  }
  const error = wrap ? wrapAngleRad(targetRad - current.angleRad) : targetRad - current.angleRad;
  const brakingSpeed = Math.sqrt(2 * maxAccelRadS2 * Math.abs(error));
  const speedLimit = Math.min(brakingSpeed, maxSpeedRadS);
  const desiredVel = clamp(error / dtSec, -speedLimit, speedLimit);
  const maxVelDelta = maxAccelRadS2 * dtSec;
  const velocity =
    current.velocityRadS + clamp(desiredVel - current.velocityRadS, -maxVelDelta, maxVelDelta);

  if (Math.abs(error) <= Math.abs(velocity * dtSec) && error * velocity >= 0) {
    const trackingVel = clamp(error / dtSec, -maxSpeedRadS, maxSpeedRadS);
    return {
      angleRad: wrap ? wrapAngleRad(targetRad) : targetRad,
      velocityRadS: trackingVel,
    };
  }

  const nextAngle = current.angleRad + velocity * dtSec;
  return {
    angleRad: wrap ? wrapAngleRad(nextAngle) : nextAngle,
    velocityRadS: velocity,
  };
}

interface CandidateEntry {
  solution: AutoAimSolution;
  plates: readonly AutoAimSolution[];
  litMask?: number;
  currentPlatePos: Vec3Tuple;
  distanceM: number;
  score: number;
}

/**
 * Web Simple Auto-Aim for Web Direct Control mode (RMB hold or Auto-Aim toggle):
 * 1. Scans alive enemy robots, enemy outposts/bases, and active lit power rune blades inside the
 *    robot's industrial/FPV camera frustum (default `45°` FOV, `<= 32 m` range matching 28m RMUC + 4s flight).
 * 2. Preserves lock on the currently tracked target (including during Power Rune blanking windows)
 *    matching native `IdealAutoAimer.Acquire`.
 * 3. Solves gravity drop and moving-target lead using the configured muzzle speed and ammunition drag.
 * 4. Smoothly slews `gimbalWorldYawRad` & `gimbalPitchRad` via acceleration-limited tracking and
 *    gates `firePermitted` using exact 1 ms forward ballistic verification (`willBallisticShotHit`).
 */
export class WebSimpleAutoAim {
  private lock: CandidateEntry | null = null;
  private yawAxis: GimbalAxisState = { angleRad: 0, velocityRadS: 0 };
  private pitchAxis: GimbalAxisState = { angleRad: 0, velocityRadS: 0 };
  private lastTelemetry: WebAutoAimTelemetry = createIdleAutoAimTelemetry();

  get telemetry(): WebAutoAimTelemetry {
    return this.lastTelemetry;
  }

  get currentLockedTargetId(): number | null {
    return this.lock?.solution.targetId ?? null;
  }

  /** Keeps idle telemetry synchronized immediately when user tunes `autoAimFovDeg`. */
  setConfiguredFovDeg(fovDeg: number): void {
    const normalized = normalizeAutoAimFovDeg(fovDeg);
    if (this.lastTelemetry.fovDeg !== normalized) {
      this.lastTelemetry = { ...this.lastTelemetry, fovDeg: normalized };
    }
  }

  release(): void {
    this.lock = null;
    this.yawAxis = { angleRad: this.yawAxis.angleRad, velocityRadS: 0 };
    this.pitchAxis = { angleRad: this.pitchAxis.angleRad, velocityRadS: 0 };
    this.lastTelemetry = createIdleAutoAimTelemetry(
      this.lastTelemetry.fovDeg,
      this.lastTelemetry.maxRangeM,
    );
  }

  update(params: WebAutoAimUpdateParams): WebAutoAimUpdateResult {
    const fovDeg = normalizeAutoAimFovDeg(params.fovDeg ?? WEB_AUTO_AIM_DEFAULT_FOV_DEG);
    const maxRangeM = Math.max(1.0, params.maxRangeM ?? WEB_AUTO_AIM_DEFAULT_MAX_RANGE_M);
    const mode = params.mode ?? 'enemy';

    if (!params.active || mode === 'off') {
      this.release();
      this.lastTelemetry = createIdleAutoAimTelemetry(fovDeg, maxRangeM);
      return {
        nextYawRad: params.currentYawRad,
        nextPitchRad: params.currentPitchRad,
        solution: null,
        telemetry: this.lastTelemetry,
      };
    }

    const locked = this.lock
      ? params.targets.find(target => target.targetId === this.currentLockedTargetId)
      : undefined;
    // Preserve Power Rune lock across 150 ms blanking / second-arm dark windows (native IdealAutoAimer)
    if (locked?.kind === 'power-rune-blade' && locked.isAlive && (!locked.litMask || locked.runeBlanking)) {
      this.yawAxis = { angleRad: params.currentYawRad, velocityRadS: 0 };
      this.pitchAxis = { angleRad: params.currentPitchRad, velocityRadS: 0 };
      this.lastTelemetry = {
        ...createIdleAutoAimTelemetry(fovDeg, maxRangeM),
        active: true,
        lockedTargetId: this.currentLockedTargetId,
        targetKind: 'power-rune-blade',
      };
      return {
        nextYawRad: params.currentYawRad,
        nextPitchRad: params.currentPitchRad,
        solution: null,
        telemetry: this.lastTelemetry,
      };
    }

    // Only the deviation from the last command counts as manual steering.
    // Ballistic elevation alone can move the reticle past the next plate.
    const lockedArmor = locked?.kind === 'base-armor' && Math.hypot(
      wrapAngleRad(params.currentYawRad - this.yawAxis.angleRad), params.currentPitchRad - this.pitchAxis.angleRad,
    ) < BASE_REAIM_RAD ? this.lock?.solution : undefined;
    this.yawAxis.angleRad = params.currentYawRad;
    this.pitchAxis.angleRad = params.currentPitchRad;

    const muzzleSpeedMps =
      params.projectileSpeedMps !== undefined && params.projectileSpeedMps > 0
        ? params.projectileSpeedMps
        : params.isHeavy42mm
          ? WEB_AUTO_AIM_42MM_SPEED_MPS
          : WEB_AUTO_AIM_17MM_SPEED_MPS;

    const halfFovRad = fovDeg * DEG_TO_RAD * 0.5;
    const camFwd = normalizeVec3(params.cameraForward);
    let camRight = crossVec3(camFwd, params.cameraUp ?? vec3(0, 0, 1));
    if (lengthSqVec3(camRight) < 1e-8) {
      camRight = crossVec3(camFwd, Math.abs(camFwd.z) > 0.9 ? vec3(0, 1, 0) : vec3(0, 0, 1));
    }
    camRight = normalizeVec3(camRight);
    const camUp = crossVec3(camRight, camFwd);
    const hasViewportClip =
      params.cameraVerticalFovDeg !== undefined &&
      Number.isFinite(params.cameraVerticalFovDeg) &&
      params.cameraVerticalFovDeg > 0 &&
      params.viewportAspect !== undefined &&
      Number.isFinite(params.viewportAspect) &&
      params.viewportAspect > 0;
    const projection = hasViewportClip
      ? computeAutoAimProjection(fovDeg, params.cameraVerticalFovDeg!, params.viewportAspect!)
      : null;
    const halfHTan = projection ? projection.halfHorizontalTan : Math.tan(halfFovRad);
    const halfVTan = projection ? projection.halfVerticalTan : 0.75 * Math.tan(halfFovRad);

    const ammoType: ProjectileAmmoType = params.isHeavy42mm ? '42mm' : '17mm';
    const settings = params.ballisticsSettings ?? DEFAULT_BALLISTICS_SETTINGS;
    const solve = (target: CombatTarget): CandidateEntry | null => {
      if (!isTargetEligible(target, params.shooterId, mode)) return null;

      const coarseDist = distanceVec3(params.cameraPosition, target.position);
      if (coarseDist > maxRangeM + Math.max(1.2, target.hullRadiusM + 0.8, target.hullHeightM + 0.35)) {
        return null;
      }

      let anyPlateInFrustumAndRange = false;
      for (const plate of target.armorPlates) {
        if (
          target.kind === 'power-rune-blade' &&
          ((target.litMask ?? 0) & (1 << plate.armorId)) === 0
        ) {
          continue;
        }
        const frameNow = predictAimFrame(target, plate, 0);
        const dist = distanceVec3(params.cameraPosition, frameNow.center);
        if (dist > maxRangeM) continue;
        const rel = subVec3(frameNow.center, params.cameraPosition);
        const depth = dotVec3(camFwd, rel);
        if (
          depth > 0 &&
          Math.abs(dotVec3(camRight, rel)) <= depth * halfHTan &&
          Math.abs(dotVec3(camUp, rel)) <= depth * halfVTan
        ) {
          anyPlateInFrustumAndRange = true;
          break;
        }
      }
      if (!anyPlateInFrustumAndRange) return null;

      // The deadline for a new shot can be closer than the flight time while
      // the previous shot is still on course. Keep slewing with firing inhibited.
      const trackingOnly = params.suppressRuneFire && target === locked && target.kind === 'power-rune-blade' &&
        this.lastTelemetry.locked && target.litMask === this.lock?.litMask && (target.hitDeadlineSec ?? 0) > 0;
      const plates = computeAutoAimCandidates({
        shooterId: params.shooterId,
        muzzlePosition: params.muzzlePosition,
        cameraPosition: params.cameraPosition,
        cameraForward: camFwd,
        cameraUp: params.cameraUp ?? vec3(0, 0, 1),
        gimbalPivot: params.gimbalPivot,
        barrelLengthM: params.barrelLengthM,
        projectileSpeedMps: muzzleSpeedMps,
        ammoType,
        halfFovRad,
        cameraVerticalFovDeg: hasViewportClip ? params.cameraVerticalFovDeg : undefined,
        viewportAspect: hasViewportClip ? params.viewportAspect : undefined,
        minPitchRad: params.minPitchRad,
        maxPitchRad: params.maxPitchRad,
        targets: [trackingOnly ? { ...target, hitDeadlineSec: undefined } : target],
        previousSolutions: this.lock?.plates,
        lockedArmor,
        tracking: true,
        mode: target.kind === 'power-rune-blade' ? 'both' : mode,
        settings,
        hasClearLineOfSight: params.hasClearLineOfSight,
      });
      const sol = plates[0];
      if (!sol) return null;

      const matchedPlate = target.armorPlates.find((p) => p.armorId === sol.armorId);
      const currentPlatePos = matchedPlate
        ? predictAimFrame(target, matchedPlate, 0).center
        : sol.predictedHitPosition;
      const dist = distanceVec3(params.cameraPosition, currentPlatePos);
      if (dist > maxRangeM) return null;

      return {
        solution: sol, plates, litMask: target.litMask,
        currentPlatePos,
        distanceM: dist,
        score: sol.screenCenterAngleRad + dist * 0.015,
      };
    };

    // A valid lock wins unconditionally. Search all other targets only after losing it.
    let best = locked ? solve(locked) : null;
    if (!best) {
      for (const target of params.targets) {
        if (target === locked) continue;
        const candidate = solve(target);
        if (candidate && (!best || candidate.score < best.score)) best = candidate;
      }
    }
    if (!best) {
      this.lock = null;
      this.yawAxis = { angleRad: params.currentYawRad, velocityRadS: 0 };
      this.pitchAxis = { angleRad: params.currentPitchRad, velocityRadS: 0 };
      this.lastTelemetry = {
        ...createIdleAutoAimTelemetry(fovDeg, maxRangeM),
        active: true,
      };
      return {
        nextYawRad: params.currentYawRad,
        nextPitchRad: params.currentPitchRad,
        solution: null,
        telemetry: this.lastTelemetry,
      };
    }

    this.lock = best;

    const maxSpeed = params.maxGimbalSpeedRadS ?? 18.0;
    const maxAccel = params.maxGimbalAccelRadS2 ?? 120.0;
    const dt = clamp(params.dtSec, 0, 0.1);

    this.yawAxis = advanceGimbalAxis(
      this.yawAxis,
      best.solution.yawRad,
      dt,
      maxSpeed,
      maxAccel,
      true,
    );
    const clampedTargetPitch = clamp(best.solution.pitchRad, params.minPitchRad, params.maxPitchRad);
    this.pitchAxis = advanceGimbalAxis(
      this.pitchAxis,
      clampedTargetPitch,
      dt,
      maxSpeed,
      maxAccel,
      false,
    );
    const nextPitchRad = clamp(this.pitchAxis.angleRad, params.minPitchRad, params.maxPitchRad);
    this.pitchAxis = { angleRad: nextPitchRad, velocityRadS: this.pitchAxis.velocityRadS };

    const trackedAimDir = directionFromYawPitch(this.yawAxis.angleRad, nextPitchRad);
    const desiredAimDir = directionFromYawPitch(best.solution.yawRad, clampedTargetPitch);
    const angularErrorRad = Math.acos(clamp(dotVec3(trackedAimDir, desiredAimDir), -1, 1));
    const angularErrorDeg = angularErrorRad * RAD_TO_DEG;

    // Exact 1 ms forward ballistic fire-control gate from the actual tracked muzzle pose
    const trackedMuzzle =
      params.barrelLengthM > 0
        ? addVec3(params.gimbalPivot, scaleVec3(trackedAimDir, params.barrelLengthM))
        : params.muzzlePosition;
    const runeInFlight = params.suppressRuneFire && best.solution.kind === 'power-rune-blade';
    const ballisticHit = runeInFlight ? null : willBallisticShotHit({
      shooterId: params.shooterId,
      muzzlePosition: trackedMuzzle,
      muzzleForward: trackedAimDir,
      projectileSpeedMps: muzzleSpeedMps,
      ammoType,
      targets: params.targets,
      preferredTargetId: this.currentLockedTargetId,
      mode,
      settings,
      hasClearLineOfSight: params.hasClearLineOfSight,
    });

    const withinOptionalTolerance =
      params.fireAngleToleranceDeg === undefined || angularErrorDeg <= params.fireAngleToleranceDeg;
    const firePermitted =
      best.solution.firePermitted && ballisticHit !== null && withinOptionalTolerance;

    this.lastTelemetry = {
      active: true,
      locked: true,
      lockedTargetId: best.solution.targetId,
      lockedArmorId: best.solution.armorId,
      targetKind: best.solution.kind,
      targetArmorWorldPos: { ...best.currentPlatePos },
      predictedHitWorldPos: { ...best.solution.predictedHitPosition },
      angularErrorDeg,
      distanceM: best.distanceM,
      flightTimeSec: best.solution.flightTimeSeconds,
      firePermitted,
      fovDeg,
      maxRangeM,
    };

    return {
      nextYawRad: this.yawAxis.angleRad,
      nextPitchRad,
      solution: { ...best.solution, firePermitted },
      telemetry: this.lastTelemetry,
    };
  }
}

/** Helper to compute exact predicted intercept armor position for tests & diagnostics */
export function estimateSimpleBallisticLead(
  shooterPos: Vec3Tuple,
  targetPos: Vec3Tuple,
  targetVel: Vec3Tuple,
  muzzleSpeedMps: number,
  gravityMps2 = 9.7833,
): { aimPoint: Vec3Tuple; yawRad: number; pitchRad: number; flightTimeSec: number } {
  const dist0 = distanceVec3(shooterPos, targetPos);
  let t = dist0 / Math.max(1, muzzleSpeedMps);
  for (let i = 0; i < 4; i++) {
    const leadPos = addVec3(targetPos, scaleVec3(targetVel, t));
    t = distanceVec3(shooterPos, leadPos) / Math.max(1, muzzleSpeedMps);
  }
  const leadPos = addVec3(targetPos, scaleVec3(targetVel, t));
  const drop = 0.5 * gravityMps2 * t * t;
  const aimPoint = vec3(leadPos.x, leadPos.y, leadPos.z + drop);
  const rel = subVec3(aimPoint, shooterPos);
  const hDist = Math.hypot(rel.x, rel.y);
  return {
    aimPoint,
    yawRad: Math.atan2(rel.y, rel.x),
    pitchRad: Math.atan2(rel.z, Math.max(1e-5, hDist)),
    flightTimeSec: t,
  };
}

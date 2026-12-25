import type { Vec3Tuple } from '@/contracts';
import type { AutoAimMode } from '../types';
import {
  addVec3,
  clamp,
  crossVec3,
  DEG_TO_RAD,
  directionFromYawPitch,
  distanceSqVec3,
  distanceVec3,
  dotVec3,
  lengthSqVec3,
  lengthVec3,
  lerpVec3,
  normalizeVec3,
  RAD_TO_DEG,
  scaleVec3,
  subVec3,
  vec3,
  wrapAngleRad,
} from '../math3d';
import {
  computeAutoAimSolution,
  DEFAULT_BALLISTICS_SETTINGS,
  FIXED_BALLISTIC_STEP_SEC,
  predictArmorPlateFrame,
  stepBallisticKinematics,
  type AutoAimSolution,
  type BallisticsSettings,
  type CombatTarget,
} from '../combat/BallisticsEngine';

/** Official 4:3 Auto-Aim default horizontal FOV (`AppSettings.DefaultAutoAimFovDeg = 45°`). */
export const WEB_AUTO_AIM_DEFAULT_FOV_DEG = 45.0;
export const WEB_AUTO_AIM_DEFAULT_MAX_RANGE_M = 12.0;
export const WEB_AUTO_AIM_17MM_SPEED_MPS = 25.0;
export const WEB_AUTO_AIM_42MM_SPEED_MPS = 15.0;
const AUTO_AIM_MAX_FLIGHT_SEC = 4.0;
const RUNE_TEN_RING_RADIUS_M = 0.015;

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

export interface BallisticShotHit {
  targetId: number;
  armorId: number;
  kind: CombatTarget['kind'];
  worldPosition: Vec3Tuple;
  flightTimeSec: number;
  localXM: number;
  localYM: number;
}

export type ClearLineOfSightQuery = (
  from: Vec3Tuple,
  to: Vec3Tuple,
  targetId: number,
  armorId: number,
) => boolean;

export interface WillBallisticShotHitParams {
  shooterId: number;
  muzzlePosition: Vec3Tuple;
  muzzleForward: Vec3Tuple;
  projectileSpeedMps: number;
  targets: readonly CombatTarget[];
  preferredTargetId?: number | null;
  mode?: AutoAimMode;
  settings?: BallisticsSettings;
  maxFlightSec?: number;
  hasClearLineOfSight?: ClearLineOfSightQuery;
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
  maxRangeM?: number;
  mode?: AutoAimMode;
  targets: readonly CombatTarget[];
  maxGimbalSpeedRadS?: number;
  maxGimbalAccelRadS2?: number;
  fireAngleToleranceDeg?: number;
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

function isTargetEligible(target: CombatTarget, shooterId: number, mode: AutoAimMode): boolean {
  if (!target.isAlive || target.targetId === shooterId || target.armorPlates.length === 0) {
    return false;
  }
  const shooterIsRed = shooterId < 100;
  if (target.kind === 'power-rune-blade') {
    if (mode === 'off' || !target.litMask) return false;
    const expectedRuneId = shooterIsRed ? 12 : 112;
    return target.targetId === expectedRuneId;
  }
  if (mode === 'both') return true;
  if (mode === 'enemy') {
    return target.isEnemy ?? (target.team === 'red') !== shooterIsRed;
  }
  return false;
}

function intersectSegmentSphereFraction(
  start: Vec3Tuple,
  seg: Vec3Tuple,
  center: Vec3Tuple,
  radius: number,
): number | null {
  const a = dotVec3(seg, seg);
  if (a < 1e-12) return null;
  const oc = subVec3(start, center);
  const b = 2 * dotVec3(oc, seg);
  const c = dotVec3(oc, oc) - radius * radius;
  const disc = b * b - 4 * a * c;
  if (disc < 0) return null;
  const sqrtD = Math.sqrt(disc);
  const t1 = (-b - sqrtD) / (2 * a);
  if (t1 >= 0 && t1 <= 1) return t1;
  const t2 = (-b + sqrtD) / (2 * a);
  if (t2 >= 0 && t2 <= 1) return t2;
  return null;
}

function hasClearBallisticPath(
  muzzlePosition: Vec3Tuple,
  initialVelocity: Vec3Tuple,
  flightTimeSec: number,
  hitPosition: Vec3Tuple,
  targetId: number,
  armorId: number,
  settings: BallisticsSettings,
  query?: ClearLineOfSightQuery,
): boolean {
  if (!query) return true;
  if (flightTimeSec <= 0.05 || distanceSqVec3(muzzlePosition, hitPosition) < 1.0) {
    return query(muzzlePosition, hitPosition, targetId, armorId);
  }
  const segmentCount = flightTimeSec >= 0.2 ? 3 : 2;
  let pos = muzzlePosition;
  let vel = initialVelocity;
  let elapsed = 0;
  let segStart = muzzlePosition;

  for (let seg = 1; seg < segmentCount; seg++) {
    const sampleTime = (flightTimeSec * seg) / segmentCount;
    while (elapsed + FIXED_BALLISTIC_STEP_SEC <= sampleTime) {
      const next = stepBallisticKinematics(pos, vel, FIXED_BALLISTIC_STEP_SEC, settings);
      pos = next.position;
      vel = next.velocity;
      elapsed += FIXED_BALLISTIC_STEP_SEC;
    }
    const rem = sampleTime - elapsed;
    const waypoint =
      rem > 1e-5 ? stepBallisticKinematics(pos, vel, rem, settings).position : pos;
    if (!query(segStart, waypoint, 0, 0)) return false;
    segStart = waypoint;
  }

  return query(segStart, hitPosition, targetId, armorId);
}

/**
 * 1:1 TypeScript port of native `IdealAutoAimer.WillBallisticShotHit`:
 * Simulates the exact fixed-step (1 ms) gravity + quadratic drag trajectory from the actual
 * muzzle pose and approves firing only when the forward trajectory crosses inside an eligible
 * armor plate's finite (width x height) front rectangle with valid normal speed and clear path.
 * For Power Rune blades, strictly gates firing until impact lies inside the 10-ring (15 mm)
 * with normal speed > 12 m/s before `hitDeadlineSec`.
 */
export function willBallisticShotHit(
  params: WillBallisticShotHitParams,
): BallisticShotHit | null {
  const mode = params.mode ?? 'enemy';
  if (
    mode === 'off' ||
    params.projectileSpeedMps <= 0 ||
    !Number.isFinite(params.projectileSpeedMps) ||
    lengthSqVec3(params.muzzleForward) < 1e-8 ||
    params.targets.length === 0
  ) {
    return null;
  }

  const settings = params.settings ?? DEFAULT_BALLISTICS_SETTINGS;
  const maxFlightSec = params.maxFlightSec ?? AUTO_AIM_MAX_FLIGHT_SEC;

  const eligible: Array<{ target: CombatTarget; bound: number }> = [];
  const blockingHulls: CombatTarget[] = [];
  let maxRange = 0;

  for (const target of params.targets) {
    if (target.isAlive && target.targetId !== params.shooterId && target.hullRadiusM > 0) {
      blockingHulls.push(target);
    }
    if (!isTargetEligible(target, params.shooterId, mode)) continue;
    let maxPlateOffset = 0;
    for (const plate of target.armorPlates) {
      const r = lengthVec3(plate.localCenterM) + Math.max(plate.widthM, plate.heightM) * 0.75;
      if (r > maxPlateOffset) maxPlateOffset = r;
    }
    const bound = maxPlateOffset + 0.35;
    eligible.push({ target, bound });
    const dist =
      distanceVec3(params.muzzlePosition, target.position) +
      bound +
      lengthVec3(target.linearVelocity) * maxFlightSec;
    if (dist > maxRange) maxRange = dist;
  }

  if (eligible.length === 0) return null;

  if (params.preferredTargetId !== undefined && params.preferredTargetId !== null) {
    const pref = params.preferredTargetId;
    eligible.sort((a, b) => {
      const ap = a.target.targetId === pref ? 0 : 1;
      const bp = b.target.targetId === pref ? 0 : 1;
      return ap - bp;
    });
  }

  const maxRangeSq = maxRange * maxRange;
  const maxSteps = Math.floor(maxFlightSec / FIXED_BALLISTIC_STEP_SEC);
  let prevPos = params.muzzlePosition;
  const initialVelocity = scaleVec3(normalizeVec3(params.muzzleForward), params.projectileSpeedMps);
  let velocity = initialVelocity;
  let elapsed = 0;

  for (let step = 0; step < maxSteps; step++) {
    const stepped = stepBallisticKinematics(prevPos, velocity, FIXED_BALLISTIC_STEP_SEC, settings);
    const nextPos = stepped.position;
    const nextVel = stepped.velocity;
    const nextTime = elapsed + FIXED_BALLISTIC_STEP_SEC;
    const seg = subVec3(nextPos, prevPos);
    const stepLen = lengthVec3(seg);
    const midPos = scaleVec3(addVec3(prevPos, nextPos), 0.5);

    // Find earliest hull hit by any non-shooter obstacle for occlusion check
    let earliestHullFrac = Number.POSITIVE_INFINITY;
    let earliestHullTargetId = -1;
    for (const blocker of blockingHulls) {
      const bPos = addVec3(blocker.position, scaleVec3(blocker.linearVelocity, elapsed + FIXED_BALLISTIC_STEP_SEC * 0.5));
      const hullCenter = vec3(bPos.x, bPos.y, bPos.z + blocker.hullHeightM * 0.35);
      const cullR = blocker.hullRadiusM + stepLen + 0.05;
      if (distanceSqVec3(midPos, hullCenter) > cullR * cullR) continue;
      const frac = intersectSegmentSphereFraction(prevPos, seg, hullCenter, blocker.hullRadiusM);
      if (frac !== null && frac < earliestHullFrac) {
        earliestHullFrac = frac;
        earliestHullTargetId = blocker.targetId;
      }
    }

    for (let ti = 0; ti < eligible.length; ti++) {
      const { target, bound } = eligible[ti];
      const targetMid = addVec3(
        target.position,
        scaleVec3(target.linearVelocity, elapsed + FIXED_BALLISTIC_STEP_SEC * 0.5),
      );
      const cullR = bound + stepLen;
      if (distanceSqVec3(midPos, targetMid) > cullR * cullR) continue;

      for (const plate of target.armorPlates) {
        if (
          target.kind === 'power-rune-blade' &&
          ((target.litMask ?? 0) & (1 << plate.armorId)) === 0
        ) {
          continue;
        }
        const f0 = predictArmorPlateFrame(target, plate, elapsed);
        const f1 = predictArmorPlateFrame(target, plate, nextTime);
        const d0 = dotVec3(subVec3(prevPos, f0.center), f0.normal);
        const d1 = dotVec3(subVec3(nextPos, f1.center), f1.normal);
        const delta = d0 - d1;
        if (d0 < -1e-4 || d1 > 1e-4 || delta <= 1e-7) continue;

        const frac = clamp(d0 / delta, 0, 1);
        // Occluded by another robot's hull strictly before reaching this armor plate
        if (earliestHullTargetId !== -1 && earliestHullTargetId !== target.targetId && earliestHullFrac < frac) {
          continue;
        }

        const tHit = elapsed + frac * FIXED_BALLISTIC_STEP_SEC;
        const hitPos = lerpVec3(prevPos, nextPos, frac);
        const fHit = predictArmorPlateFrame(target, plate, tHit);

        if (dotVec3(nextVel, fHit.normal) >= -1e-3) continue;

        const rel = subVec3(hitPos, fHit.center);
        const localX = dotVec3(rel, fHit.right);
        const localY = dotVec3(rel, fHit.up);
        if (Math.abs(localX) > plate.widthM * 0.5 || Math.abs(localY) > plate.heightM * 0.5) {
          continue;
        }

        // Power Rune 10-ring & deadline fire-control gate matching native IdealAutoAimer
        if (target.kind === 'power-rune-blade') {
          const deadline = target.hitDeadlineSec ?? Number.POSITIVE_INFINITY;
          if (
            tHit >= deadline ||
            dotVec3(nextVel, fHit.normal) >= -12.0 ||
            localX * localX + localY * localY > RUNE_TEN_RING_RADIUS_M * RUNE_TEN_RING_RADIUS_M
          ) {
            continue;
          }
        }

        if (
          !hasClearBallisticPath(
            params.muzzlePosition,
            initialVelocity,
            tHit,
            hitPos,
            target.targetId,
            plate.armorId,
            settings,
            params.hasClearLineOfSight,
          )
        ) {
          continue;
        }

        return {
          targetId: target.targetId,
          armorId: plate.armorId,
          kind: target.kind,
          worldPosition: hitPos,
          flightTimeSec: tHit,
          localXM: localX,
          localYM: localY,
        };
      }
    }

    // If the projectile struck an intermediate non-target hull (or any other robot hull), stop trace
    if (earliestHullTargetId !== -1) {
      const hitTargetIsOnlyOther = !eligible.some((e) => e.target.targetId === earliestHullTargetId);
      if (hitTargetIsOnlyOther) return null;
    }

    if (
      nextPos.z < -10.0 ||
      lengthSqVec3(nextVel) < 1e-6 ||
      distanceSqVec3(params.muzzlePosition, nextPos) > maxRangeSq
    ) {
      break;
    }

    prevPos = nextPos;
    velocity = nextVel;
    elapsed = nextTime;
  }

  return null;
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
  currentPlatePos: Vec3Tuple;
  distanceM: number;
  score: number;
}

/**
 * Web Simple Auto-Aim for Web Direct Control mode (RMB hold or Auto-Aim toggle):
 * 1. Scans alive enemy robots, enemy outposts/bases, and active lit power rune blades inside the
 *    robot's industrial/FPV camera frustum (default `56°` FOV, `<= 12 m` range).
 * 2. Preserves lock on the currently tracked target (including during Power Rune blanking windows)
 *    matching native `IdealAutoAimer.Acquire`.
 * 3. Solves ballistic lead + gravity drop compensation (`25 m/s` 17mm or `15 m/s` 42mm, gravity +
 *    quadratic drag, target linear & angular velocity lead).
 * 4. Smoothly slews `gimbalWorldYawRad` & `gimbalPitchRad` via acceleration-limited tracking and
 *    gates `firePermitted` using exact 1 ms forward ballistic verification (`willBallisticShotHit`).
 */
export class WebSimpleAutoAim {
  private lockedTargetId: number | null = null;
  private yawAxis: GimbalAxisState = { angleRad: 0, velocityRadS: 0 };
  private pitchAxis: GimbalAxisState = { angleRad: 0, velocityRadS: 0 };
  private hasSyncedAxes = false;
  private lastTelemetry: WebAutoAimTelemetry = createIdleAutoAimTelemetry();

  get telemetry(): WebAutoAimTelemetry {
    return this.lastTelemetry;
  }

  get currentLockedTargetId(): number | null {
    return this.lockedTargetId;
  }

  release(): void {
    this.lockedTargetId = null;
    this.yawAxis = { angleRad: this.yawAxis.angleRad, velocityRadS: 0 };
    this.pitchAxis = { angleRad: this.pitchAxis.angleRad, velocityRadS: 0 };
    this.hasSyncedAxes = false;
    this.lastTelemetry = createIdleAutoAimTelemetry(
      this.lastTelemetry.fovDeg,
      this.lastTelemetry.maxRangeM,
    );
  }

  update(params: WebAutoAimUpdateParams): WebAutoAimUpdateResult {
    const fovDeg = clamp(params.fovDeg ?? WEB_AUTO_AIM_DEFAULT_FOV_DEG, 10.0, 120.0);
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

    // Preserve Power Rune lock across 150 ms blanking / second-arm dark windows (native IdealAutoAimer)
    if (
      (this.lockedTargetId === 12 || this.lockedTargetId === 112) &&
      params.targets.some(
        (t) =>
          t.targetId === this.lockedTargetId &&
          t.isAlive &&
          ((t.litMask ?? 0) === 0 || Boolean(t.runeBlanking)),
      )
    ) {
      this.yawAxis = { angleRad: params.currentYawRad, velocityRadS: 0 };
      this.pitchAxis = { angleRad: params.currentPitchRad, velocityRadS: 0 };
      this.lastTelemetry = {
        ...createIdleAutoAimTelemetry(fovDeg, maxRangeM),
        active: true,
        lockedTargetId: this.lockedTargetId,
        targetKind: 'power-rune-blade',
      };
      return {
        nextYawRad: params.currentYawRad,
        nextPitchRad: params.currentPitchRad,
        solution: null,
        telemetry: this.lastTelemetry,
      };
    }

    if (!this.hasSyncedAxes) {
      this.yawAxis = { angleRad: params.currentYawRad, velocityRadS: 0 };
      this.pitchAxis = { angleRad: params.currentPitchRad, velocityRadS: 0 };
      this.hasSyncedAxes = true;
    } else {
      // Keep angle anchored to actual current robot gimbal while retaining angular velocity
      this.yawAxis = { angleRad: params.currentYawRad, velocityRadS: this.yawAxis.velocityRadS };
      this.pitchAxis = { angleRad: params.currentPitchRad, velocityRadS: this.pitchAxis.velocityRadS };
    }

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
    const halfHTan = Math.tan(halfFovRad);
    const halfVTan = 0.75 * halfHTan;

    const settings = params.ballisticsSettings ?? DEFAULT_BALLISTICS_SETTINGS;
    const candidates: CandidateEntry[] = [];

    for (const target of params.targets) {
      if (!isTargetEligible(target, params.shooterId, mode)) continue;

      const coarseDist = distanceVec3(params.cameraPosition, target.position);
      if (coarseDist > maxRangeM + Math.max(1.2, target.hullRadiusM + 0.8)) {
        continue;
      }

      let anyPlateInFrustumAndRange = false;
      for (const plate of target.armorPlates) {
        if (
          target.kind === 'power-rune-blade' &&
          ((target.litMask ?? 0) & (1 << plate.armorId)) === 0
        ) {
          continue;
        }
        const frameNow = predictArmorPlateFrame(target, plate, 0);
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
      if (!anyPlateInFrustumAndRange) continue;

      const sol = computeAutoAimSolution({
        shooterId: params.shooterId,
        muzzlePosition: params.muzzlePosition,
        cameraPosition: params.cameraPosition,
        cameraForward: camFwd,
        cameraUp: params.cameraUp ?? vec3(0, 0, 1),
        gimbalPivot: params.gimbalPivot,
        barrelLengthM: params.barrelLengthM,
        projectileSpeedMps: muzzleSpeedMps,
        halfFovRad,
        minPitchRad: params.minPitchRad,
        maxPitchRad: params.maxPitchRad,
        targets: [target],
        mode: target.kind === 'power-rune-blade' ? 'both' : mode,
        settings,
        hasClearLineOfSight: params.hasClearLineOfSight,
      });

      if (!sol) continue;

      const matchedPlate = target.armorPlates.find((p) => p.armorId === sol.armorId);
      const currentPlatePos = matchedPlate
        ? predictArmorPlateFrame(target, matchedPlate, 0).center
        : sol.predictedHitPosition;
      const dist = distanceVec3(params.cameraPosition, currentPlatePos);
      if (dist > maxRangeM) continue;

      candidates.push({
        solution: sol,
        currentPlatePos,
        distanceM: dist,
        score: sol.screenCenterAngleRad + dist * 0.015,
      });
    }

    if (candidates.length === 0) {
      this.lockedTargetId = null;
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

    // Native IdealAutoAimer target lock hysteresis: keep locked target if still solvable
    const lockedCandidates =
      this.lockedTargetId !== null
        ? candidates.filter((c) => c.solution.targetId === this.lockedTargetId)
        : [];
    const pool = lockedCandidates.length > 0 ? lockedCandidates : candidates;
    pool.sort((a, b) => a.score - b.score);
    const best = pool[0];
    this.lockedTargetId = best.solution.targetId;

    const maxSpeed = params.maxGimbalSpeedRadS ?? 14.0;
    const maxAccel = params.maxGimbalAccelRadS2 ?? 95.0;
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
    const ballisticHit = willBallisticShotHit({
      shooterId: params.shooterId,
      muzzlePosition: trackedMuzzle,
      muzzleForward: trackedAimDir,
      projectileSpeedMps: muzzleSpeedMps,
      targets: params.targets,
      preferredTargetId: this.lockedTargetId,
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
      solution: {
        ...best.solution,
        firePermitted,
      },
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

import type { Vec3Tuple } from '@/contracts';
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
  lerpVec3,
  normalizeVec3,
  scaleVec3,
  subVec3,
  vec3,
  wrapAngleRad,
} from '../math3d';
import {
  DEFAULT_BALLISTICS_SETTINGS,
  FIXED_BALLISTIC_STEP_SEC,
  stepBallisticKinematics,
  type BallisticsSettings,
  type CombatTarget,
  type ProjectileAmmoType,
} from './ballisticKinematics';
import { predictArmorPlateFrame } from './combatTargetBuilders';

/** Official 4:3 Auto-Aim horizontal FOV default (45°, Hikrobot MV-CS016-10UC + 6 mm lens). */
export const DEFAULT_AUTO_AIM_FOV_DEG = 45.0;
export const DEFAULT_AUTO_AIM_HALF_FOV_RAD = (DEFAULT_AUTO_AIM_FOV_DEG * DEG_TO_RAD) / 2;

export type AutoAimLineOfSightQuery = (
  from: Vec3Tuple,
  to: Vec3Tuple,
  targetId: number,
  armorId: number,
) => boolean;

export interface AutoAimRequest {
  shooterId: number;
  muzzlePosition: Vec3Tuple;
  cameraForward: Vec3Tuple;
  cameraPosition?: Vec3Tuple;
  cameraUp?: Vec3Tuple;
  gimbalPivot?: Vec3Tuple;
  barrelLengthM?: number;
  projectileSpeedMps: number;
  ammoType?: ProjectileAmmoType;
  halfFovRad?: number;
  cameraVerticalFovDeg?: number;
  viewportAspect?: number;
  minPitchRad?: number;
  maxPitchRad?: number;
  targets: readonly CombatTarget[];
  preferredTargetId?: number | null;
  mode?: 'off' | 'enemy' | 'both';
  settings?: BallisticsSettings;
  hasClearLineOfSight?: AutoAimLineOfSightQuery;
}

export interface AutoAimSolution {
  targetId: number;
  armorId: number;
  kind: CombatTarget['kind'];
  yawRad: number;
  pitchRad: number;
  flightTimeSeconds: number;
  predictedHitPosition: Vec3Tuple;
  missDistanceMm: number;
  screenCenterAngleRad: number;
  firePermitted: boolean;
}

const AUTO_AIM_MAX_FLIGHT_SEC = 4.0;
const AUTO_AIM_INTERCEPT_ITERS = 8;
const AUTO_AIM_CONVERGENCE_M = 0.015;
const PITCH_SEARCH_MIN_RAD = -0.6;
const PITCH_SEARCH_MAX_RAD = 1.42;

/**
 * Computes shooter-side ballistic lead Auto-Aim solution compensating:
 * - Gravity (`9.7833 m/s²`) and aerodynamic drag
 * - Target linear velocity (`linearVelocity`)
 * - Target spinning armor plates (`angularVelocity` & `runeMotion`)
 * - Barrel pivot offset (`gimbalPivot` + `barrelLengthM`)
 * - 150 ms Power Rune blanking lock hold (never jumps onto Base/Outpost while rune group cycles)
 */
export function computeAutoAimSolution(request: AutoAimRequest): AutoAimSolution | null {
  const mode = request.mode ?? 'enemy';
  if (
    mode === 'off' ||
    request.projectileSpeedMps <= 0 ||
    !Number.isFinite(request.projectileSpeedMps) ||
    lengthSqVec3(request.cameraForward) < 1e-8
  ) {
    return null;
  }

  // Power Rune 150 ms blanking / second-arm dark window lock hold (matches IdealAutoAimer.cs:93-95):
  // never drop lock onto enemy Base/Outpost while the locked friendly rune is between lit groups.
  if (
    (request.preferredTargetId === 12 || request.preferredTargetId === 112) &&
    request.targets.some(
      (t) =>
        t.targetId === request.preferredTargetId &&
        t.kind === 'power-rune-blade' &&
        t.isAlive &&
        ((t.litMask ?? 0) === 0 || Boolean(t.runeBlanking)),
    )
  ) {
    return null;
  }

  const settings = request.settings ?? DEFAULT_BALLISTICS_SETTINGS;
  const camFwd = normalizeVec3(request.cameraForward);
  let camRight = crossVec3(camFwd, request.cameraUp ?? vec3(0, 0, 1));
  if (lengthSqVec3(camRight) < 1e-8) {
    camRight = crossVec3(camFwd, Math.abs(camFwd.z) > 0.9 ? vec3(0, 1, 0) : vec3(0, 0, 1));
  }
  camRight = normalizeVec3(camRight);
  const camUp = crossVec3(camRight, camFwd);
  const fovOrigin = request.cameraPosition ?? request.gimbalPivot ?? request.muzzlePosition;
  const clampedHalfFovRad = clamp(
    request.halfFovRad ?? DEFAULT_AUTO_AIM_HALF_FOV_RAD,
    5 * DEG_TO_RAD,
    60 * DEG_TO_RAD,
  );
  let halfHTan = Math.tan(clampedHalfFovRad);
  let halfVTan = 0.75 * halfHTan;
  if (
    request.cameraVerticalFovDeg !== undefined &&
    Number.isFinite(request.cameraVerticalFovDeg) &&
    request.cameraVerticalFovDeg > 0 &&
    request.viewportAspect !== undefined &&
    Number.isFinite(request.viewportAspect) &&
    request.viewportAspect > 0
  ) {
    const screenY = Math.tan((request.cameraVerticalFovDeg * DEG_TO_RAD) * 0.5);
    const screenX = screenY * request.viewportAspect;
    halfHTan = Math.min(halfHTan, screenX);
    halfVTan = Math.min(halfVTan, screenY);
  }

  const shooterTeamIsRed = request.shooterId < 100;
  const candidates: AutoAimSolution[] = [];

  for (const target of request.targets) {
    if (!target.isAlive || target.targetId === request.shooterId || target.armorPlates.length === 0) {
      continue;
    }
    if (target.kind === 'power-rune-blade') {
      const expectedRuneId = shooterTeamIsRed ? 12 : 112;
      if (!target.litMask || target.targetId !== expectedRuneId) continue;
    } else if (mode === 'enemy') {
      const isEnemy = target.isEnemy ?? (target.team === 'red') !== shooterTeamIsRed;
      if (!isEnemy) continue;
    }

    for (const plate of target.armorPlates) {
      if (
        target.kind === 'power-rune-blade' &&
        ((target.litMask ?? 0) & (1 << plate.armorId)) === 0
      ) {
        continue;
      }

      const frameNow = predictArmorPlateFrame(target, plate, 0);
      const sightLine = subVec3(frameNow.center, fovOrigin);
      const depth = dotVec3(camFwd, sightLine);
      if (
        depth <= 0 ||
        Math.abs(dotVec3(camRight, sightLine)) > depth * halfHTan ||
        Math.abs(dotVec3(camUp, sightLine)) > depth * halfVTan
      ) {
        continue;
      }

      const solved = solvePlateIntercept(request, target, plate, frameNow.center, settings);
      if (!solved) continue;

      const aimDir = normalizeVec3(subVec3(solved.predictedHitPosition, fovOrigin));
      const screenAngle = Math.acos(clamp(dotVec3(camFwd, aimDir), -1, 1));
      candidates.push({
        targetId: target.targetId,
        armorId: plate.armorId,
        kind: target.kind,
        yawRad: wrapAngleRad(solved.yawRad),
        pitchRad: solved.pitchRad,
        flightTimeSeconds: solved.flightTimeSeconds,
        predictedHitPosition: solved.predictedHitPosition,
        missDistanceMm: solved.missDistanceM * 1000,
        screenCenterAngleRad: screenAngle,
        firePermitted: true,
      });
    }
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    if (request.preferredTargetId !== undefined && request.preferredTargetId !== null) {
      const ap = a.targetId === request.preferredTargetId ? 0 : 1;
      const bp = b.targetId === request.preferredTargetId ? 0 : 1;
      if (ap !== bp) return ap - bp;
    }
    if (a.screenCenterAngleRad !== b.screenCenterAngleRad) {
      return a.screenCenterAngleRad - b.screenCenterAngleRad;
    }
    if (a.targetId !== b.targetId) {
      return a.targetId - b.targetId;
    }
    return a.armorId - b.armorId;
  });

  return candidates[0];
}

function solvePlateIntercept(
  request: AutoAimRequest,
  target: CombatTarget,
  plate: CombatTarget['armorPlates'][number],
  initialCenter: Vec3Tuple,
  settings: BallisticsSettings,
): {
  yawRad: number;
  pitchRad: number;
  flightTimeSeconds: number;
  predictedHitPosition: Vec3Tuple;
  missDistanceM: number;
} | null {
  const ammoType: ProjectileAmmoType = request.ammoType ?? '17mm';
  let muzzle = request.muzzlePosition;
  let flightTime = distanceVec3(muzzle, initialCenter) / request.projectileSpeedMps;
  let yaw = 0;
  let pitch = 0;
  let missDistanceM = Number.POSITIVE_INFINITY;
  let impactVel = vec3(0, 0, 0);
  let predictedPos = initialCenter;
  let converged = false;

  for (let iter = 0; iter < AUTO_AIM_INTERCEPT_ITERS; iter++) {
    converged = false;
    const frameAtT = predictArmorPlateFrame(target, plate, flightTime);
    predictedPos = frameAtT.center;
    const rel = subVec3(predictedPos, muzzle);
    const hDist = Math.hypot(rel.x, rel.y);
    if (hDist < 1e-4) break;

    const toShooter = normalizeVec3(subVec3(muzzle, predictedPos));
    const minFacing =
      target.kind === 'base-armor' ? -0.25 : target.kind === 'outpost-armor' ? 0.25 : 0.2;
    if (dotVec3(frameAtT.normal, toShooter) < minFacing) break;

    const nextYaw = Math.atan2(rel.y, rel.x);
    const pitchSolved = trySolveBallisticPitch(
      hDist,
      rel.z,
      request.projectileSpeedMps,
      nextYaw,
      settings,
      ammoType,
    );
    if (!pitchSolved) break;

    if (
      (request.minPitchRad !== undefined && pitchSolved.pitchRad < request.minPitchRad) ||
      (request.maxPitchRad !== undefined && pitchSolved.pitchRad > request.maxPitchRad)
    ) {
      break;
    }

    const nextMuzzle =
      request.gimbalPivot && request.barrelLengthM && request.barrelLengthM > 0
        ? addVec3(
            request.gimbalPivot,
            scaleVec3(directionFromYawPitch(nextYaw, pitchSolved.pitchRad), request.barrelLengthM),
          )
        : request.muzzlePosition;
    const muzzleShift = distanceVec3(nextMuzzle, muzzle);
    const frameNext = predictArmorPlateFrame(target, plate, pitchSolved.flightTimeSec);

    yaw = nextYaw;
    pitch = pitchSolved.pitchRad;
    impactVel = pitchSolved.impactVel;
    missDistanceM = distanceVec3(addVec3(pitchSolved.impactPos, muzzle), frameNext.center);
    converged = true;

    const dtDiff = Math.abs(pitchSolved.flightTimeSec - flightTime);
    flightTime = pitchSolved.flightTimeSec;
    muzzle = nextMuzzle;
    predictedPos = frameNext.center;
    if (dtDiff < 0.0005 && muzzleShift < 0.001) break;
  }

  const deadline = target.hitDeadlineSec ?? Number.POSITIVE_INFINITY;
  if (
    !converged ||
    flightTime >= deadline ||
    missDistanceM >= AUTO_AIM_CONVERGENCE_M ||
    !Number.isFinite(flightTime)
  ) {
    return null;
  }

  const finalFrame = predictArmorPlateFrame(target, plate, flightTime);
  const minNormalDot = target.kind === 'power-rune-blade' ? -12 : -1e-3;
  if (dotVec3(impactVel, finalFrame.normal) >= minNormalDot) return null;

  if (request.hasClearLineOfSight) {
    const launchVelocity = scaleVec3(directionFromYawPitch(yaw, pitch), request.projectileSpeedMps);
    if (
      !hasClearParabolicPath(
        muzzle,
        launchVelocity,
        flightTime,
        predictedPos,
        target.targetId,
        plate.armorId,
        settings,
        request.hasClearLineOfSight,
        ammoType,
      )
    ) {
      return null;
    }
  }

  return {
    yawRad: yaw,
    pitchRad: pitch,
    flightTimeSeconds: flightTime,
    predictedHitPosition: predictedPos,
    missDistanceM,
  };
}

export function hasClearParabolicPath(
  muzzlePosition: Vec3Tuple,
  initialVelocity: Vec3Tuple,
  flightTimeSec: number,
  hitPosition: Vec3Tuple,
  targetId: number,
  armorId: number,
  settings: BallisticsSettings,
  query: AutoAimLineOfSightQuery,
  ammoType: ProjectileAmmoType = '17mm',
): boolean {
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
      const next = stepBallisticKinematics(pos, vel, FIXED_BALLISTIC_STEP_SEC, settings, ammoType);
      pos = next.position;
      vel = next.velocity;
      elapsed += FIXED_BALLISTIC_STEP_SEC;
    }
    const rem = sampleTime - elapsed;
    const waypoint =
      rem > 1e-5 ? stepBallisticKinematics(pos, vel, rem, settings, ammoType).position : pos;
    if (!query(segStart, waypoint, 0, 0)) return false;
    segStart = waypoint;
  }

  return query(segStart, hitPosition, targetId, armorId);
}

function trySolveBallisticPitch(
  horizontalDist: number,
  verticalDist: number,
  launchSpeed: number,
  yawRad: number,
  settings: BallisticsSettings,
  ammoType: ProjectileAmmoType = '17mm',
): { pitchRad: number; flightTimeSec: number; impactPos: Vec3Tuple; impactVel: Vec3Tuple } | null {
  const samples = 32;
  let hasPrev = false;
  let prevPitch = PITCH_SEARCH_MIN_RAD;
  let prevErr = 0;

  for (let i = 0; i <= samples; i++) {
    const currentPitch =
      PITCH_SEARCH_MIN_RAD + ((PITCH_SEARCH_MAX_RAD - PITCH_SEARCH_MIN_RAD) * i) / samples;
    const res = tryHeightAtRange(currentPitch, horizontalDist, launchSpeed, yawRad, settings, ammoType);
    if (!res) continue;

    const err = res.height - verticalDist;
    if (!hasPrev) {
      hasPrev = true;
      prevPitch = currentPitch;
      prevErr = err;
      if (Math.abs(err) < 0.00025) {
        return {
          pitchRad: currentPitch,
          flightTimeSec: res.time,
          impactPos: res.position,
          impactVel: res.velocity,
        };
      }
      continue;
    }

    if (Math.sign(prevErr) === Math.sign(err)) {
      prevPitch = currentPitch;
      prevErr = err;
      continue;
    }

    let low = prevPitch;
    let high = currentPitch;
    let lowErr = prevErr;
    let best = res;

    for (let iter = 0; iter < 20; iter++) {
      const mid = (low + high) * 0.5;
      const midRes = tryHeightAtRange(mid, horizontalDist, launchSpeed, yawRad, settings, ammoType);
      if (!midRes) {
        high = mid;
        continue;
      }
      best = midRes;
      const midErr = midRes.height - verticalDist;
      if (Math.abs(midErr) < 0.00025) {
        low = high = mid;
        break;
      }
      if (Math.sign(lowErr) === Math.sign(midErr)) {
        low = mid;
        lowErr = midErr;
      } else {
        high = mid;
      }
    }

    return {
      pitchRad: (low + high) * 0.5,
      flightTimeSec: best.time,
      impactPos: best.position,
      impactVel: best.velocity,
    };
  }
  return null;
}

function tryHeightAtRange(
  pitchRad: number,
  horizontalDist: number,
  launchSpeed: number,
  yawRad: number,
  settings: BallisticsSettings,
  ammoType: ProjectileAmmoType = '17mm',
): { height: number; time: number; position: Vec3Tuple; velocity: Vec3Tuple } | null {
  const hSpeed = launchSpeed * Math.cos(pitchRad);
  let velocity = vec3(
    hSpeed * Math.cos(yawRad),
    hSpeed * Math.sin(yawRad),
    launchSpeed * Math.sin(pitchRad),
  );
  let prev = vec3(0, 0, 0);
  let elapsed = 0;
  const steps = Math.floor(AUTO_AIM_MAX_FLIGHT_SEC / FIXED_BALLISTIC_STEP_SEC);

  for (let i = 0; i < steps; i++) {
    const stepped = stepBallisticKinematics(prev, velocity, FIXED_BALLISTIC_STEP_SEC, settings, ammoType);
    elapsed += FIXED_BALLISTIC_STEP_SEC;
    const horiz = Math.hypot(stepped.position.x, stepped.position.y);
    if (horiz >= horizontalDist) {
      const prevHoriz = Math.hypot(prev.x, prev.y);
      const frac = clamp((horizontalDist - prevHoriz) / Math.max(1e-8, horiz - prevHoriz), 0, 1);
      return {
        height: lerpVec3(prev, stepped.position, frac).z,
        time: elapsed - FIXED_BALLISTIC_STEP_SEC + frac * FIXED_BALLISTIC_STEP_SEC,
        position: lerpVec3(prev, stepped.position, frac),
        velocity: lerpVec3(velocity, stepped.velocity, frac),
      };
    }
    if (stepped.position.z < -10 || lengthSqVec3(stepped.velocity) < 1e-6) return null;
    prev = stepped.position;
    velocity = stepped.velocity;
  }
  return null;
}

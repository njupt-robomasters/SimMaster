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
  normalizeVec3,
  scaleVec3,
  subVec3,
  vec3,
  wrapAngleRad,
} from '../math3d';
import {
  DEFAULT_BALLISTICS_SETTINGS,
  dragFactorForAmmo,
  FIXED_BALLISTIC_STEP_SEC,
  insideArmorArea,
  stepBallisticKinematics,
  type BallisticsSettings,
  type CombatTarget,
  type ProjectileAmmoType,
} from './ballisticKinematics';
import { predictAimFrame, RUNE_AXIS, type PlateWorldFrame } from './combatTargetBuilders';
import { trySolveBallisticPitch } from './AutoAimPitch';
import { detectsImpact } from './ArmorDetection';

/** Official 4:3 Auto-Aim horizontal FOV default (45°, Hikrobot MV-CS016-10UC + 6 mm lens). */
export const DEFAULT_AUTO_AIM_FOV_DEG = 45.0;
export const DEFAULT_AUTO_AIM_HALF_FOV_RAD = (DEFAULT_AUTO_AIM_FOV_DEG * DEG_TO_RAD) / 2;

export type AutoAimLineOfSightQuery = (
  from: Vec3Tuple,
  to: Vec3Tuple,
  targetId: number,
  armorId: number,
) => boolean;

type PlateSeed = Pick<AutoAimSolution, 'targetId' | 'armorId' | 'pitchRad' | 'flightTimeSeconds'>;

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
  /** Prefer this exact plate while tracking a stationary target, subject to all normal checks. */
  lockedArmor?: Pick<AutoAimSolution, 'targetId' | 'armorId'>;
  /** A previous seed is valid only for that exact plate. The full search remains the fallback. */
  previousSolutions?: readonly PlateSeed[];
  /** Track only the stationary winner and seed new rune blades from their own geometry. */
  tracking?: boolean;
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

const AUTO_AIM_INTERCEPT_ITERS = 8;
const AUTO_AIM_CONVERGENCE_M = 0.015;

/**
 * Computes shooter-side ballistic lead Auto-Aim solution compensating:
 * - Gravity (`9.7833 m/s²`) and aerodynamic drag
 * - Target linear velocity (`linearVelocity`)
 * - Target spinning armor plates (`angularVelocity` & `runeMotion`)
 * - Barrel pivot offset (`gimbalPivot` + `barrelLengthM`)
 * - 150 ms Power Rune blanking lock hold (never jumps onto Base/Outpost while rune group cycles)
 */
export function computeAutoAimSolution(request: AutoAimRequest): AutoAimSolution | null {
  return computeAutoAimCandidates(request)[0] ?? null;
}

export function hasStationaryArmor(target: CombatTarget): boolean {
  return !target.runeMotion && lengthSqVec3(target.angularVelocity) === 0 && lengthSqVec3(target.linearVelocity) === 0;
}

/** Every rotating rune point stays on its own plane perpendicular to the horizontal axis. */
function runeOutOfTime(
  request: AutoAimRequest, target: CombatTarget, center: Vec3Tuple, settings: BallisticsSettings,
): boolean {
  const deadline = target.hitDeadlineSec;
  if (!target.runeMotion || deadline === undefined || !Number.isFinite(deadline)) return false;
  if (deadline <= 0) return true;
  const speed = request.projectileSpeedMps;
  const drag = dragFactorForAmmo(request.ammoType ?? '17mm', settings);
  const maxSpeed = speed + Math.abs(settings.gravityMps2) * deadline;
  if (drag < 0 || drag * maxSpeed * FIXED_BALLISTIC_STEP_SEC >= 1) return false;
  const planeDistance = (from: Vec3Tuple) => Math.abs(dotVec3(subVec3(center, from), RUNE_AXIS));
  let distance = planeDistance(request.muzzlePosition);
  if (request.gimbalPivot && request.barrelLengthM && request.barrelLengthM > 0) {
    distance = Math.min(distance, planeDistance(request.gimbalPivot) - request.barrelLengthM);
  }
  // For axial speed u, the damped Euler step gives u' <= u / (1 + drag*u*dt).
  // Integrating that upper envelope also bounds the final fractional step.
  const travel = drag > 0 ? Math.log1p(speed * drag * deadline) / drag : speed * deadline;
  const closing = Math.abs(dotVec3(target.linearVelocity, RUNE_AXIS)) * deadline;
  return distance > travel + closing + AUTO_AIM_CONVERGENCE_M + 1e-6;
}

/** Keep all solvable moving plates as seeds, including both lit large-rune blades. */
export function computeAutoAimCandidates(request: AutoAimRequest): AutoAimSolution[] {
  const mode = request.mode ?? 'enemy';
  if (
    mode === 'off' ||
    request.projectileSpeedMps <= 0 ||
    !Number.isFinite(request.projectileSpeedMps) ||
    lengthSqVec3(request.cameraForward) < 1e-8
  ) {
    return [];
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
    return [];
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
  const screenAngle = (line: Vec3Tuple) => Math.acos(clamp(dotVec3(camFwd, normalizeVec3(line)), -1, 1));

  const consider = (target: CombatTarget): void => {
    if (!target.isAlive || target.targetId === request.shooterId || target.armorPlates.length === 0) {
      return;
    }
    if (target.kind === 'power-rune-blade') {
      const expectedRuneId = shooterTeamIsRed ? 12 : 112;
      if (!target.litMask || target.targetId !== expectedRuneId) return;
    } else if (mode === 'enemy') {
      const isEnemy = target.isEnemy ?? (target.team === 'red') !== shooterTeamIsRed;
      if (!isEnemy) return;
    }

    // A stationary plate's predicted center is its current center, so its final
    // sort key is known before solving. A rejected plate still yields to the next.
    const stationary = hasStationaryArmor(target);
    const ranked = request.tracking && stationary;
    const visible: Array<{
      plate: CombatTarget['armorPlates'][number]; frame: PlateWorldFrame; angle: number;
    }> = [];
    for (const plate of target.armorPlates) {
      if (
        target.kind === 'power-rune-blade' &&
        ((target.litMask ?? 0) & (1 << plate.armorId)) === 0
      ) {
        continue;
      }

      const frameNow = predictAimFrame(target, plate, 0);
      const sightLine = subVec3(frameNow.center, fovOrigin);
      const depth = dotVec3(camFwd, sightLine);
      if (
        depth <= 0 ||
        Math.abs(dotVec3(camRight, sightLine)) > depth * halfHTan ||
        Math.abs(dotVec3(camUp, sightLine)) > depth * halfVTan
      ) {
        continue;
      }

      const angle = ranked ? screenAngle(sightLine) : 0;
      visible.push({ plate, frame: frameNow, angle });
    }
    if (ranked) {
      const lockedId = request.lockedArmor?.targetId === target.targetId ? request.lockedArmor.armorId : undefined;
      visible.sort((a, b) =>
        Number(b.plate.armorId === lockedId) - Number(a.plate.armorId === lockedId) ||
        a.angle - b.angle || a.plate.armorId - b.plate.armorId,
      );
    }
    for (const { plate, frame, angle } of visible) {
      if (runeOutOfTime(request, target, frame.center, settings)) continue;
      const hint = request.previousSolutions?.find(
        (seed) => seed.targetId === target.targetId && seed.armorId === plate.armorId,
      );
      const local = hint
        ? solvePlateIntercept(request, target, plate, frame, settings, stationary, hint)
        : null;
      const estimated = request.tracking && !hint && target.runeMotion
        ? solvePlateIntercept(request, target, plate, frame, settings, stationary, 'estimate')
        : null;
      const solved = local ?? estimated ?? solvePlateIntercept(request, target, plate, frame, settings, stationary);
      if (!solved) continue;

      candidates.push({
        targetId: target.targetId,
        armorId: plate.armorId,
        kind: target.kind,
        yawRad: wrapAngleRad(solved.yawRad),
        pitchRad: solved.pitchRad,
        flightTimeSeconds: solved.flightTimeSeconds,
        predictedHitPosition: solved.predictedHitPosition,
        missDistanceMm: solved.missDistanceM * 1000,
        screenCenterAngleRad: ranked ? angle : screenAngle(subVec3(solved.predictedHitPosition, fovOrigin)),
        firePermitted: solved.firePermitted,
      });
      if (ranked) break;
    }
  };

  const preferred = request.preferredTargetId == null
    ? undefined
    : request.targets.find((target) => target.targetId === request.preferredTargetId);
  if (preferred) consider(preferred);
  if (candidates.length === 0) {
    for (const target of request.targets) if (target !== preferred) consider(target);
  }
  if (candidates.length === 0) return [];
  candidates.sort((a, b) => {
    if (a.screenCenterAngleRad !== b.screenCenterAngleRad) {
      return a.screenCenterAngleRad - b.screenCenterAngleRad;
    }
    if (a.targetId !== b.targetId) {
      return a.targetId - b.targetId;
    }
    return a.armorId - b.armorId;
  });

  return candidates;
}

/** The ball touches an inclined base before its centre crosses the detection
 * plane. Keep both the sphere contact and the fire gate's centre ray inside
 * the exposed face, progressively moving away from the chamfer at grazing angles. */
function baseContactFrame(
  frame: PlateWorldFrame, plate: CombatTarget['armorPlates'][number], velocity: Vec3Tuple, radius: number,
): PlateWorldFrame | null {
  const approach = -dotVec3(velocity, frame.normal);
  if (approach <= 1e-3) return null;
  const dx = dotVec3(velocity, frame.right) * radius / approach;
  const dy = dotVec3(velocity, frame.up) * radius / approach;
  const covered = plate.coveredHeightM ?? 0;
  // Split at most half the separation with the centre ray. Beyond that
  // midpoint improving one contact would move the other closer to the rim.
  const shift = (d: number, span: number) =>
    Math.sign(d) * clamp(Math.abs(d) - span / 2 + (plate.chamferM ?? 0), 0, Math.abs(d) / 2);
  const x = shift(dx, plate.widthM);
  const y = shift(dy, plate.heightM - covered);
  if (x === 0 && y === 0) return frame;
  if (!insideArmorArea(plate, x, covered / 2 + y) || !insideArmorArea(plate, x - dx, covered / 2 + y - dy)) return null;
  const offset = addVec3(scaleVec3(frame.right, x), scaleVec3(frame.up, y));
  return { ...frame, center: addVec3(frame.center, offset) };
}

function solvePlateIntercept(
  request: AutoAimRequest,
  target: CombatTarget,
  plate: CombatTarget['armorPlates'][number],
  initialFrame: PlateWorldFrame,
  settings: BallisticsSettings,
  stationary: boolean,
  hint?: PlateSeed | 'estimate',
): {
  yawRad: number;
  pitchRad: number;
  flightTimeSeconds: number;
  predictedHitPosition: Vec3Tuple;
  missDistanceM: number;
  firePermitted: boolean;
} | null {
  const ammoType: ProjectileAmmoType = request.ammoType ?? '17mm';
  let muzzle = request.muzzlePosition;
  const nominalTime = distanceVec3(muzzle, initialFrame.center) / request.projectileSpeedMps;
  const minFacing =
    target.kind === 'base-armor' ? -0.25 : target.kind === 'outpost-armor' ? 0.25 : 0.2;
  // Do not let a seed skip the original approaching/leaving plate test on spinning targets.
  const previous = hint === 'estimate' ? undefined : hint;
  if (previous && !stationary) {
    const initial = predictAimFrame(target, plate, nominalTime);
    if (dotVec3(initial.normal, normalizeVec3(subVec3(muzzle, initial.center))) < minFacing) return null;
  }
  let flightTime = previous?.flightTimeSeconds ?? nominalTime;
  let yaw = 0;
  let pitch = previous?.pitchRad ?? 0;
  let missDistanceM = Number.POSITIVE_INFINITY;
  let impactVel = vec3(0, 0, 0);
  let frame = stationary ? initialFrame : predictAimFrame(target, plate, flightTime);
  let converged = false;

  for (let iter = 0; iter < AUTO_AIM_INTERCEPT_ITERS; iter++) {
    converged = false;
    const rel = subVec3(frame.center, muzzle);
    const hDist = Math.hypot(rel.x, rel.y);
    if (hDist < 1e-4) break;

    const toShooter = normalizeVec3(subVec3(muzzle, frame.center));
    if (dotVec3(frame.normal, toShooter) < minFacing) break;

    const nextYaw = Math.atan2(rel.y, rel.x);
    // A newly lit blade has no usable history. Start at its own predicted
    // height plus gravity drop, then refine from this blade's last iteration.
    // Every iteration still uses the same 1 ms drag model and hit checks.
    if (hint === 'estimate' && iter === 0) {
      pitch = Math.atan2(rel.z + 0.5 * settings.gravityMps2 * flightTime * flightTime, hDist);
    }
    const pitchSolved = trySolveBallisticPitch(
      hDist,
      rel.z,
      request.projectileSpeedMps,
      nextYaw,
      settings,
      ammoType,
      hint ? pitch : undefined,
    );
    if (!pitchSolved) break;

    if (
      (request.minPitchRad !== undefined && pitchSolved.pitchRad < request.minPitchRad) ||
      (request.maxPitchRad !== undefined && pitchSolved.pitchRad > request.maxPitchRad)
    ) {
      break;
    }

    if (iter === 0 && stationary && target.kind === 'base-armor') {
      const radius = ammoType === '42mm' ? settings.collisionRadius42mmM : settings.collisionRadius17mmM;
      const corrected = baseContactFrame(frame, plate, pitchSolved.impactVel, radius);
      if (!corrected) break;
      if (corrected !== frame) {
        frame = corrected;
        continue;
      }
    }

    const nextMuzzle =
      request.gimbalPivot && request.barrelLengthM && request.barrelLengthM > 0
        ? addVec3(
            request.gimbalPivot,
            scaleVec3(directionFromYawPitch(nextYaw, pitchSolved.pitchRad), request.barrelLengthM),
          )
        : request.muzzlePosition;
    const muzzleShift = distanceVec3(nextMuzzle, muzzle);
    if (!stationary) frame = predictAimFrame(target, plate, pitchSolved.flightTimeSec);

    yaw = nextYaw;
    pitch = pitchSolved.pitchRad;
    impactVel = pitchSolved.impactVel;
    missDistanceM = distanceVec3(addVec3(pitchSolved.impactPos, muzzle), frame.center);
    converged = true;

    const dtDiff = Math.abs(pitchSolved.flightTimeSec - flightTime);
    flightTime = pitchSolved.flightTimeSec;
    muzzle = nextMuzzle;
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

  const normalSpeed = -dotVec3(impactVel, frame.normal);
  const firePermitted = target.kind === 'base-armor' || detectsImpact(target.kind, ammoType, normalSpeed, settings);
  if (normalSpeed <= 1e-3 || (target.kind === 'power-rune-blade' && !firePermitted)) return null;

  if (request.hasClearLineOfSight) {
    const launchVelocity = scaleVec3(directionFromYawPitch(yaw, pitch), request.projectileSpeedMps);
    if (
      !hasClearParabolicPath(
        muzzle,
        launchVelocity,
        flightTime,
        frame.center,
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
    predictedHitPosition: frame.center,
    missDistanceM,
    firePermitted,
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
  const odd = { position: vec3(), velocity: vec3() };
  const even = { position: vec3(), velocity: vec3() };

  for (let seg = 1; seg < segmentCount; seg++) {
    const sampleTime = (flightTimeSec * seg) / segmentCount;
    while (elapsed + FIXED_BALLISTIC_STEP_SEC <= sampleTime) {
      const next = stepBallisticKinematics(
        pos, vel, FIXED_BALLISTIC_STEP_SEC, settings, ammoType, pos === odd.position ? even : odd,
      );
      pos = next.position;
      vel = next.velocity;
      elapsed += FIXED_BALLISTIC_STEP_SEC;
    }
    const rem = sampleTime - elapsed;
    const waypoint =
      rem > 1e-5 ? stepBallisticKinematics(pos, vel, rem, settings, ammoType).position : { ...pos };
    if (!query(segStart, waypoint, 0, 0)) return false;
    segStart = waypoint;
  }

  return query(segStart, hitPosition, targetId, armorId);
}

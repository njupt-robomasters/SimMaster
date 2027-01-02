import { insideArmorArea } from '../combat/ballisticKinematics';
import { detectsImpact, normalSpeedAtContact, runeContactMm } from '../combat/ArmorDetection';
import { computeRuneRing } from '../referee/refereeRuneScoring';
import type { Vec3Tuple } from '@/contracts';
import { runeMotionSpeedBound, type AutoAimMode } from '../types';
import { hasStationaryArmor } from '../combat/AutoAimSolver';
import type { PlateWorldFrame } from '../combat/combatTargetBuilders';
import {
  clamp, distanceSqVec3, distanceVec3, dotVec3, lengthSqVec3, lengthVec3, lerpVec3,
  normalizeVec3, scaleVec3, subVec3, vec3,
} from '../math3d';
import {
  DEFAULT_BALLISTICS_SETTINGS,
  FIXED_BALLISTIC_STEP_SEC,
  hasClearParabolicPath,
  intersectRaySphere,
  predictArmorPlateFrame,
  stepBallisticKinematics,
  type BallisticsSettings,
  type CombatTarget,
  type ProjectileAmmoType,
} from '../combat/BallisticsEngine';

const AUTO_AIM_MAX_FLIGHT_SEC = 4.0;
const PLANE_EPSILON_M = 1e-4;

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
  ammoType?: ProjectileAmmoType;
  targets: readonly CombatTarget[];
  preferredTargetId?: number | null;
  mode?: AutoAimMode;
  settings?: BallisticsSettings;
  maxFlightSec?: number;
  hasClearLineOfSight?: ClearLineOfSightQuery;
}

export function isTargetEligible(target: CombatTarget, shooterId: number, mode: AutoAimMode): boolean {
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

function signedDistance(point: Vec3Tuple, { center, normal }: PlateWorldFrame): number {
  return (point.x - center.x) * normal.x + (point.y - center.y) * normal.y + (point.z - center.z) * normal.z;
}

/**
 * 1:1 TypeScript port of native `IdealAutoAimer.WillBallisticShotHit`:
 * Simulates the exact fixed-step (1 ms) gravity + quadratic drag trajectory from the actual
 * muzzle pose and approves firing only when the forward trajectory crosses inside an eligible
 * armor plate's exposed detection area from the front with a clear path.
 * For Power Rune blades, strictly gates firing until impact lies inside the 10-ring (15 mm)
 * before `hitDeadlineSec`.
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
  const ammoType: ProjectileAmmoType = params.ammoType ?? '17mm';
  const radius = ammoType === '42mm' ? settings.collisionRadius42mmM : settings.collisionRadius17mmM;
  const maxFlightSec = params.maxFlightSec ?? AUTO_AIM_MAX_FLIGHT_SEC;

  const eligible: Array<{
    target: CombatTarget; bound: number; stationary: boolean; speed: number; spin: number;
    frames: Array<{ frame: PlateWorldFrame; time: number }>;
  }> = [];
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
    const speed = lengthVec3(target.linearVelocity);
    eligible.push({
      target, bound, speed, stationary: hasStationaryArmor(target), frames: [],
      spin: target.runeMotion ? runeMotionSpeedBound(target.runeMotion) : lengthVec3(target.angularVelocity),
    });
    const dist =
      distanceVec3(params.muzzlePosition, target.position) +
      bound +
      speed * maxFlightSec;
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
  const odd = { position: vec3(0, 0, 0), velocity: vec3(0, 0, 0) };
  const even = { position: vec3(0, 0, 0), velocity: vec3(0, 0, 0) };
  const midPos = vec3(0, 0, 0);
  const seg = vec3(0, 0, 0);
  const center = vec3(0, 0, 0);

  for (let step = 0; step < maxSteps; step++) {
    const stepped = stepBallisticKinematics(
      prevPos, velocity, FIXED_BALLISTIC_STEP_SEC, settings, ammoType, step % 2 ? odd : even,
    );
    const nextPos = stepped.position;
    const nextVel = stepped.velocity;
    const nextTime = elapsed + FIXED_BALLISTIC_STEP_SEC;
    seg.x = nextPos.x - prevPos.x;
    seg.y = nextPos.y - prevPos.y;
    seg.z = nextPos.z - prevPos.z;
    const stepLen = lengthVec3(seg);
    midPos.x = (prevPos.x + nextPos.x) * 0.5;
    midPos.y = (prevPos.y + nextPos.y) * 0.5;
    midPos.z = (prevPos.z + nextPos.z) * 0.5;
    const midTime = elapsed + FIXED_BALLISTIC_STEP_SEC * 0.5;

    // Find earliest hull hit by any non-shooter obstacle for occlusion check
    let earliestHullFrac = Number.POSITIVE_INFINITY;
    let earliestHullTargetId = -1;
    for (const blocker of blockingHulls) {
      center.x = blocker.position.x + blocker.linearVelocity.x * midTime;
      center.y = blocker.position.y + blocker.linearVelocity.y * midTime;
      center.z = blocker.position.z + blocker.linearVelocity.z * midTime + blocker.hullHeightM * 0.35;
      const effectiveHullR = blocker.hullRadiusM + radius;
      const cullR = effectiveHullR + stepLen + 0.05;
      if (distanceSqVec3(midPos, center) > cullR * cullR) continue;
      const frac = intersectRaySphere(prevPos, seg, center, effectiveHullR);
      if (frac !== null && frac < earliestHullFrac) {
        earliestHullFrac = frac;
        earliestHullTargetId = blocker.targetId;
      }
    }

    for (let ti = 0; ti < eligible.length; ti++) {
      const { target, bound, stationary, frames, speed, spin } = eligible[ti];
      center.x = target.position.x + target.linearVelocity.x * midTime;
      center.y = target.position.y + target.linearVelocity.y * midTime;
      center.z = target.position.z + target.linearVelocity.z * midTime;
      const cullR = bound + stepLen;
      if (distanceSqVec3(midPos, center) > cullR * cullR) continue;

      // Rigid rotation preserves (plateCenter - pivot) · normal. The distance
      // to its plane thus changes by at most translation + angular travel
      // times distance to the pivot. Bound both endpoints from the midpoint.
      const planeSpeed = speed + spin * (cullR + stepLen + speed * FIXED_BALLISTIC_STEP_SEC);
      for (let pi = 0; pi < target.armorPlates.length; pi++) {
        const plate = target.armorPlates[pi];
        if (
          target.kind === 'power-rune-blade' &&
          ((target.litMask ?? 0) & (1 << plate.armorId)) === 0
        ) {
          continue;
        }
        const cached = frames[pi];
        if (cached && !stationary) {
          const travel = stepLen + planeSpeed * (nextTime - cached.time);
          if (Math.abs(signedDistance(midPos, cached.frame)) > travel + PLANE_EPSILON_M + 1e-6) continue;
        }
        const f0 = cached && (stationary || cached.time === elapsed)
          ? cached.frame : predictArmorPlateFrame(target, plate, elapsed);
        const f1 = stationary ? f0 : predictArmorPlateFrame(target, plate, nextTime);
        if (cached) {
          cached.frame = f1;
          cached.time = nextTime;
        } else {
          frames[pi] = { frame: f1, time: nextTime };
        }
        const d0 = signedDistance(prevPos, f0);
        const d1 = signedDistance(nextPos, f1);
        const delta = d0 - d1;
        if (d0 < -PLANE_EPSILON_M || d1 > PLANE_EPSILON_M || delta <= 1e-7) continue;

        const frac = clamp(d0 / delta, 0, 1);
        // Occluded by another robot's hull strictly before reaching this armor plate
        if (earliestHullTargetId !== -1 && earliestHullTargetId !== target.targetId && earliestHullFrac < frac) {
          continue;
        }

        const tHit = elapsed + frac * FIXED_BALLISTIC_STEP_SEC;
        const hitPos = lerpVec3(prevPos, nextPos, frac);
        const fHit = stationary || tHit === elapsed ? f0
          : tHit === nextTime ? f1 : predictArmorPlateFrame(target, plate, tHit);

        const normalSpeed = normalSpeedAtContact(velocity, nextVel, fHit.normal, frac);
        if (!detectsImpact(target.kind, ammoType, normalSpeed)) continue;

        const rel = subVec3(hitPos, fHit.center);
        const localX = dotVec3(rel, fHit.right);
        const localY = dotVec3(rel, fHit.up);
        // Use the same signed millimetre coordinates and ring boundaries as settlement,
        // and verify the sphere's first-contact offset (for non-perpendicular/inclined impacts).
        const hitVel = lerpVec3(velocity, nextVel, frac);
        const approach = -dotVec3(hitVel, fHit.normal);
        const sphereDx = approach > 1e-5 ? (dotVec3(hitVel, fHit.right) * radius) / approach : 0;
        const sphereDy = approach > 1e-5 ? (dotVec3(hitVel, fHit.up) * radius) / approach : 0;
        if (target.kind === 'power-rune-blade') {
          const deadline = target.hitDeadlineSec ?? Number.POSITIVE_INFINITY;
          const contact = runeContactMm(localX, localY);
          const sphereContact = runeContactMm(localX - sphereDx, localY - sphereDy);
          if (
            tHit >= deadline ||
            !contact ||
            computeRuneRing(...contact) !== 10 ||
            !sphereContact ||
            computeRuneRing(...sphereContact) !== 10
          ) {
            continue;
          }
        } else if (
          !insideArmorArea(plate, localX, localY) ||
          !insideArmorArea(plate, localX - sphereDx, localY - sphereDy)
        ) {
          continue;
        }

        if (
          params.hasClearLineOfSight &&
          !hasClearParabolicPath(
            params.muzzlePosition,
            initialVelocity,
            tHit,
            hitPos,
            target.targetId,
            plate.armorId,
            settings,
            params.hasClearLineOfSight,
            ammoType,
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

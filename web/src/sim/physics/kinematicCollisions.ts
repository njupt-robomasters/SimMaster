import type { ArenaId } from '@/contracts';
import { clamp, vec3 } from '../math3d';
import { getArenaPlayableBounds } from '../referee/RuleSet2027';
import { hasFiveBarLegs, type InternalRobotBody } from './kinematicRobot';
import type { WorkerObstaclePush, WorkerRobotObstacle } from './mujocoWorkerTypes';

export function robotObstacle(b: InternalRobotBody, pushable: boolean): WorkerRobotObstacle {
  const cyl = computeRobotCylinder(b);
  return {
    robotId: b.robotId,
    position: vec3(b.position.x, b.position.y, cyl.centerZ),
    orientation: { ...b.orientation },
    radiusM: cyl.radiusM,
    halfHeightM: cyl.halfHeightM,
    pushable,
  };
}

function computeRobotCylinder(b: InternalRobotBody): {
  centerZ: number;
  radiusM: number;
  halfHeightM: number;
  bottomZ: number;
  topZ: number;
} {
  const radiusM = clamp(b.manifest.standingPose.collisionRadiusM || 0.28, 0.12, 0.65);
  const fullHeightM =
    b.isFolded && b.manifest.kinematics.fold
      ? b.manifest.kinematics.fold.foldedHeightM
      : b.manifest.standingPose.collisionHeightM || 0.5;
  const halfHeightM = clamp(fullHeightM * 0.5, 0.08, 0.6);
  const hasLegs = hasFiveBarLegs(b.manifest);
  const restBaseH = hasLegs
    ? b.legHeightM + b.manifest.standingPose.wheelRadiusM
    : b.manifest.standingPose.baseHeightM;
  const bottomZ = b.position.z - restBaseH;
  const topZ = bottomZ + halfHeightM * 2;
  return {
    centerZ: bottomZ + halfHeightM,
    radiusM,
    halfHeightM,
    bottomZ,
    topZ,
  };
}

/**
 * Applies physical contact push impulses reported by MuJoCo WASM onto non-authoritative
 * standing robots so driving into an idle/forced robot pushes it smoothly across the floor.
 */
export function applyObstaclePushes(
  arenaId: ArenaId,
  bodies: ReadonlyMap<number, InternalRobotBody>,
  pushes: readonly WorkerObstaclePush[],
  dtSec: number,
  authoritativeRemoteIds?: ReadonlySet<number>,
): void {
  if (pushes.length === 0) return;
  const safeDt = Number.isFinite(dtSec) && dtSec > 0 ? clamp(dtSec, 0, 0.1) : 0.016;
  const authSet = authoritativeRemoteIds ?? new Set<number>();
  let pushedAny = false;
  for (const p of pushes) {
    const b = bodies.get(p.robotId);
    if (!b || !b.collidable || authSet.has(p.robotId)) continue;
    const nLen = Math.hypot(p.normalX, p.normalY);
    if (nLen < 1e-6 || !Number.isFinite(nLen)) continue;
    const nx = p.normalX / nLen;
    const ny = p.normalY / nLen;
    const targetSpeed = clamp(Number.isFinite(p.pushSpeedMps) ? p.pushSpeedMps : 0, 0, 3.5);
    const curAlong = b.linearVelocity.x * nx + b.linearVelocity.y * ny;
    if (targetSpeed > curAlong) {
      const dv = targetSpeed - curAlong;
      b.linearVelocity.x += nx * dv;
      b.linearVelocity.y += ny * dv;
    }
    const penNudge = clamp(Number.isFinite(p.penetrationM) ? p.penetrationM : 0, 0, 0.025);
    if (penNudge > 0.001) {
      b.position.x += nx * penNudge;
      b.position.y += ny * penNudge;
    }
    b.collisionPushDampingActive = true;
    clampToArenaBounds(arenaId, b);
    pushedAny = true;
  }
  if (pushedAny && safeDt > 0) {
    resolveRobotToRobotCollisions(arenaId, bodies, 0, authSet, false);
  }
}

/**
 * Solid 2D/3D chassis cylinder separation & damped bumper impulse exchange across all
 * alive/collidable robots, driven strictly by each robot's `RobotManifest` dimensions.
 */
export function resolveRobotToRobotCollisions(
  arenaId: ArenaId,
  bodies: ReadonlyMap<number, InternalRobotBody>,
  localRobotId: number,
  authoritativeRemoteIds: ReadonlySet<number>,
  nonLocalOnly: boolean,
): void {
  const list: InternalRobotBody[] = [];
  for (const b of bodies.values()) {
    if (!b.collidable) continue;
    if (nonLocalOnly && b.robotId === localRobotId) continue;
    list.push(b);
  }
  if (list.length < 2) return;

  const restitution = 0.05;
  for (let iter = 0; iter < 4; iter++) {
    let anyOverlap = false;
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      const cylA = computeRobotCylinder(a);
      const aFixed = a.robotId !== localRobotId && authoritativeRemoteIds.has(a.robotId);
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j];
        const bFixed = b.robotId !== localRobotId && authoritativeRemoteIds.has(b.robotId);
        if (aFixed && bFixed) continue;

        const cylB = computeRobotCylinder(b);
        if (cylA.topZ <= cylB.bottomZ || cylB.topZ <= cylA.bottomZ) continue;

        const dx = b.position.x - a.position.x;
        const dy = b.position.y - a.position.y;
        const dist = Math.hypot(dx, dy);
        const minSep = cylA.radiusM + cylB.radiusM;
        if (dist >= minSep - 1e-6) continue;

        anyOverlap = true;
        const nx = dist > 1e-6 ? dx / dist : 1;
        const ny = dist > 1e-6 ? dy / dist : 0;
        const pen = minSep - dist;
        const wA = aFixed ? 0 : 1;
        const wB = bFixed ? 0 : 1;
        const wSum = wA + wB;
        if (wSum <= 0) continue;

        if (!aFixed) {
          a.position.x -= nx * pen * (wA / wSum);
          a.position.y -= ny * pen * (wA / wSum);
          clampToArenaBounds(arenaId, a);
        }
        if (!bFixed) {
          b.position.x += nx * pen * (wB / wSum);
          b.position.y += ny * pen * (wB / wSum);
          clampToArenaBounds(arenaId, b);
        }

        if (iter === 0) {
          const rvx = b.linearVelocity.x - a.linearVelocity.x;
          const rvy = b.linearVelocity.y - a.linearVelocity.y;
          const vn = rvx * nx + rvy * ny;
          if (vn < 0) {
            const impulse = (-(1 + restitution) * vn) / wSum;
            if (!aFixed) {
              a.linearVelocity.x -= impulse * wA * nx;
              a.linearVelocity.y -= impulse * wA * ny;
              if (a.robotId !== localRobotId) a.collisionPushDampingActive = true;
            }
            if (!bFixed) {
              b.linearVelocity.x += impulse * wB * nx;
              b.linearVelocity.y += impulse * wB * ny;
              if (b.robotId !== localRobotId) b.collisionPushDampingActive = true;
            }
          }
        }
      }
    }
    if (!anyOverlap) break;
  }
}

export function clampToArenaBounds(arenaId: ArenaId, b: InternalRobotBody): void {
  const bounds = getArenaPlayableBounds(arenaId);
  // Infinite calibration plane on lab_flat — NEVER clamp to 32x32!
  if (bounds.isInfinite) return;

  const r = b.manifest.standingPose.collisionRadiusM * 0.5;
  const minX = bounds.minX + r;
  const maxX = bounds.maxX - r;
  const minY = bounds.minY + r;
  const maxY = bounds.maxY - r;
  if (b.position.x > maxX) {
    b.position.x = maxX;
    if (b.linearVelocity.x > 0) b.linearVelocity.x = 0;
  } else if (b.position.x < minX) {
    b.position.x = minX;
    if (b.linearVelocity.x < 0) b.linearVelocity.x = 0;
  }
  if (b.position.y > maxY) {
    b.position.y = maxY;
    if (b.linearVelocity.y > 0) b.linearVelocity.y = 0;
  } else if (b.position.y < minY) {
    b.position.y = minY;
    if (b.linearVelocity.y < 0) b.linearVelocity.y = 0;
  }
}

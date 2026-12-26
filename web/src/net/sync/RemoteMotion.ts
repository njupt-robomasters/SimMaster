import type { ArenaId, Vec3Tuple } from '@/contracts';
import { clamp, dotVec3, subVec3 } from '@/sim/math3d';
import type { IArenaBallisticsCollider } from '@/sim/physics/ArenaBallisticsCollider';
import { getArenaPlayableBounds } from '@/sim/referee/RuleSet2027';
import type { PackedRobotPose } from '../ProtoCodec';

export type RemoteMotionConstraint = (robotId: number, start: Vec3Tuple, predicted: Vec3Tuple) => Vec3Tuple;

/** Monotone cubic Hermite interpolation. Limit tangents on abrupt braking and reversals. */
export function interpolatePosition(a: PackedRobotPose, b: PackedRobotPose, t: number, dtSec: number): Vec3Tuple {
  const t2 = t * t;
  const blend = t2 * (3 - 2 * t);
  const fromTangent = t * (1 - t) * (1 - t);
  const toTangent = t2 * (t - 1);
  function axis(key: keyof Vec3Tuple): number {
    const delta = b.position[key] - a.position[key];
    if (Math.abs(delta) < 1e-8) return b.position[key];
    const from = clamp(a.linearVelocity[key] * dtSec / delta, 0, 3);
    const to = clamp(b.linearVelocity[key] * dtSec / delta, 0, 3);
    return a.position[key] + delta * (blend + fromTangent * from + toTangent * to);
  }
  return { x: axis('x'), y: axis('y'), z: axis('z') };
}

/** Constrain only speculative motion. Absolute peer coordinates are authoritative. */
export function slideRemotePrediction(
  arenaId: ArenaId,
  collider: IArenaBallisticsCollider | null,
  radius: number,
  start: Vec3Tuple,
  predicted: Vec3Tuple,
): Vec3Tuple {
  const bounds = getArenaPlayableBounds(arenaId);
  const next = { ...predicted };
  if (!bounds.isInfinite) {
    next.x = clamp(next.x, Math.min(start.x, bounds.minX + radius), Math.max(start.x, bounds.maxX - radius));
    next.y = clamp(next.y, Math.min(start.y, bounds.minY + radius), Math.max(start.y, bounds.maxY - radius));
  }
  if (!collider) return next;
  const hit = collider.sweepSegment(start, next, radius);
  if (!hit) return next;
  const inward = dotVec3(subVec3(next, hit.position), hit.normal);
  if (inward >= 0) return next;
  return {
    x: next.x - hit.normal.x * inward,
    y: next.y - hit.normal.y * inward,
    z: next.z - hit.normal.z * inward,
  };
}

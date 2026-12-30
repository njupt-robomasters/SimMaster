import type { Vec3Tuple } from '@/contracts';

/** Axis-aligned bounds for a single uninterrupted ballistic flight or a moving collision volume. */
export interface SweepBounds {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

export function overlaps(a: SweepBounds, b: SweepBounds): boolean {
  return a.minX <= b.maxX && b.minX <= a.maxX &&
    a.minY <= b.maxY && b.minY <= a.maxY &&
    a.minZ <= b.maxZ && b.minZ <= a.maxZ;
}

/** Include the ray's entire contact lookahead, even for shots grazing a surface. */
export function sweepRayMargin(radiusM: number): number {
  return 3 * Math.max(0, radiusM) + 0.002;
}

export function setSweepBounds(
  box: SweepBounds,
  origin: Vec3Tuple,
  velocity: Vec3Tuple,
  seconds: number,
  margin: number,
  verticalDrift = 0,
): void {
  const dx = velocity.x * seconds;
  const dy = velocity.y * seconds;
  const dz = velocity.z * seconds;
  box.minX = origin.x + Math.min(0, dx) - margin;
  box.minY = origin.y + Math.min(0, dy) - margin;
  box.minZ = origin.z + Math.min(0, dz) - margin - verticalDrift;
  box.maxX = origin.x + Math.max(0, dx) + margin;
  box.maxY = origin.y + Math.max(0, dy) + margin;
  box.maxZ = origin.z + Math.max(0, dz) + margin + verticalDrift;
}

import { clamp } from '../math3d';

export type RotMat9 = [number, number, number, number, number, number, number, number, number];

export function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function quatToRotMat(qw: number, qx: number, qy: number, qz: number): RotMat9 {
  const inv = 1 / Math.max(1e-9, Math.hypot(qw, qx, qy, qz));
  const w = qw * inv, x = qx * inv, y = qy * inv, z = qz * inv;
  const xx = x * x, yy = y * y, zz = z * z;
  const xy = x * y, xz = x * z, yz = y * z;
  const wx = w * x, wy = w * y, wz = w * z;
  return [
    1 - 2 * (yy + zz), 2 * (xy - wz), 2 * (xz + wy),
    2 * (xy + wz), 1 - 2 * (xx + zz), 2 * (yz - wx),
    2 * (xz - wy), 2 * (yz + wx), 1 - 2 * (xx + yy),
  ];
}

export function ieeeRemainder(x: number, y: number): number {
  return x - Math.round(x / y) * y;
}

export function moveToward(value: number, target: number, maxDelta: number): number {
  return value + clamp(target - value, -maxDelta, maxDelta);
}

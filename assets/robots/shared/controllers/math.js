export const TWO_PI = Math.PI * 2;
export const DEG_TO_RAD = Math.PI / 180;

export function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value;
}

export function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function ieeeRemainder(x, y) {
  return x - Math.round(x / y) * y;
}

export function moveToward(value, target, maxDelta) {
  return value + clamp(target - value, -maxDelta, maxDelta);
}

export function wrapAngleRad(rad) {
  if (!Number.isFinite(rad)) return 0;
  let a = rad % TWO_PI;
  if (a > Math.PI) a -= TWO_PI;
  if (a < -Math.PI) a += TWO_PI;
  return a;
}

export function quatToRotMat(qw, qx, qy, qz) {
  const inv = 1 / Math.max(1e-9, Math.hypot(qw, qx, qy, qz));
  const w = qw * inv;
  const x = qx * inv;
  const y = qy * inv;
  const z = qz * inv;
  const xx = x * x;
  const yy = y * y;
  const zz = z * z;
  const xy = x * y;
  const xz = x * z;
  const yz = y * z;
  const wx = w * x;
  const wy = w * y;
  const wz = w * z;
  return [
    1 - 2 * (yy + zz), 2 * (xy - wz), 2 * (xz + wy),
    2 * (xy + wz), 1 - 2 * (xx + zz), 2 * (yz - wx),
    2 * (xz - wy), 2 * (yz + wx), 1 - 2 * (xx + yy),
  ];
}

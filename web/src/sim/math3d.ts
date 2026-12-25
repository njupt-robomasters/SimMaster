import type { QuatTuple, Vec3Tuple } from '@/contracts';

export const DEG_TO_RAD = Math.PI / 180;
export const RAD_TO_DEG = 180 / Math.PI;
export const TWO_PI = Math.PI * 2;

export function vec3(x = 0, y = 0, z = 0): Vec3Tuple {
  return { x, y, z };
}

export function cloneVec3(v: Vec3Tuple): Vec3Tuple {
  return { x: v.x, y: v.y, z: v.z };
}

export function addVec3(a: Vec3Tuple, b: Vec3Tuple): Vec3Tuple {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

export function subVec3(a: Vec3Tuple, b: Vec3Tuple): Vec3Tuple {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

export function scaleVec3(v: Vec3Tuple, s: number): Vec3Tuple {
  return { x: v.x * s, y: v.y * s, z: v.z * s };
}

export function dotVec3(a: Vec3Tuple, b: Vec3Tuple): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

export function crossVec3(a: Vec3Tuple, b: Vec3Tuple): Vec3Tuple {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

export function lengthSqVec3(v: Vec3Tuple): number {
  return v.x * v.x + v.y * v.y + v.z * v.z;
}

export function lengthVec3(v: Vec3Tuple): number {
  return Math.sqrt(lengthSqVec3(v));
}

export function distanceSqVec3(a: Vec3Tuple, b: Vec3Tuple): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  const dz = a.z - b.z;
  return dx * dx + dy * dy + dz * dz;
}

export function distanceVec3(a: Vec3Tuple, b: Vec3Tuple): number {
  return Math.sqrt(distanceSqVec3(a, b));
}

export function normalizeVec3(v: Vec3Tuple, fallback: Vec3Tuple = { x: 1, y: 0, z: 0 }): Vec3Tuple {
  const len = lengthVec3(v);
  if (len <= 1e-9 || !Number.isFinite(len)) return cloneVec3(fallback);
  return { x: v.x / len, y: v.y / len, z: v.z / len };
}

export function lerpVec3(a: Vec3Tuple, b: Vec3Tuple, t: number): Vec3Tuple {
  return {
    x: a.x + (b.x - a.x) * t,
    y: a.y + (b.y - a.y) * t,
    z: a.z + (b.z - a.z) * t,
  };
}

export function clamp(val: number, min: number, max: number): number {
  return val < min ? min : val > max ? max : val;
}

export function wrapAngleRad(rad: number): number {
  let r = rad % TWO_PI;
  if (r > Math.PI) r -= TWO_PI;
  if (r < -Math.PI) r += TWO_PI;
  return r;
}

export function quatIdentity(): QuatTuple {
  return { x: 0, y: 0, z: 0, w: 1 };
}

export function cloneQuat(q: QuatTuple): QuatTuple {
  return { x: q.x, y: q.y, z: q.z, w: q.w };
}

export function normalizeQuat(q: QuatTuple): QuatTuple {
  const len = Math.sqrt(q.x * q.x + q.y * q.y + q.z * q.z + q.w * q.w);
  if (len <= 1e-9 || !Number.isFinite(len)) return quatIdentity();
  return { x: q.x / len, y: q.y / len, z: q.z / len, w: q.w / len };
}

export function quatFromAxisAngle(axis: Vec3Tuple, angleRad: number): QuatTuple {
  const n = normalizeVec3(axis, { x: 0, y: 0, z: 1 });
  const half = angleRad * 0.5;
  const s = Math.sin(half);
  return {
    x: n.x * s,
    y: n.y * s,
    z: n.z * s,
    w: Math.cos(half),
  };
}

/** Intrinsic ZYX (yaw-pitch-roll) in MuJoCo Z-up radians */
export function quatFromRpyRad(roll: number, pitch: number, yaw: number): QuatTuple {
  const cr = Math.cos(roll * 0.5);
  const sr = Math.sin(roll * 0.5);
  const cp = Math.cos(pitch * 0.5);
  const sp = Math.sin(pitch * 0.5);
  const cy = Math.cos(yaw * 0.5);
  const sy = Math.sin(yaw * 0.5);
  return {
    w: cr * cp * cy + sr * sp * sy,
    x: sr * cp * cy - cr * sp * sy,
    y: cr * sp * cy + sr * cp * sy,
    z: cr * cp * sy - sr * sp * cy,
  };
}

export function mulQuat(a: QuatTuple, b: QuatTuple): QuatTuple {
  return {
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
  };
}

export function conjugateQuat(q: QuatTuple): QuatTuple {
  return { x: -q.x, y: -q.y, z: -q.z, w: q.w };
}

export function rotateVec3ByQuat(v: Vec3Tuple, q: QuatTuple): Vec3Tuple {
  const tx = 2 * (q.y * v.z - q.z * v.y);
  const ty = 2 * (q.z * v.x - q.x * v.z);
  const tz = 2 * (q.x * v.y - q.y * v.x);
  return {
    x: v.x + q.w * tx + (q.y * tz - q.z * ty),
    y: v.y + q.w * ty + (q.z * tx - q.x * tz),
    z: v.z + q.w * tz + (q.x * ty - q.y * tx),
  };
}

/** Z-up unit direction from world yaw (CCW from +X) and pitch (+Z up) */
export function directionFromYawPitch(yawRad: number, pitchRad: number): Vec3Tuple {
  const cosPitch = Math.cos(pitchRad);
  return {
    x: cosPitch * Math.cos(yawRad),
    y: cosPitch * Math.sin(yawRad),
    z: Math.sin(pitchRad),
  };
}

/** Extract yaw around +Z from Z-up quaternion */
export function yawFromQuat(q: QuatTuple): number {
  const sinyCosp = 2 * (q.w * q.z + q.x * q.y);
  const cosyCosp = 1 - 2 * (q.y * q.y + q.z * q.z);
  return Math.atan2(sinyCosp, cosyCosp);
}

/** Convert MuJoCo [w, x, y, z] quaternion array to { x, y, z, w } */
export function mujocoQuatToTuple(arr: ArrayLike<number>, offset = 0): QuatTuple {
  return normalizeQuat({
    w: arr[offset] ?? 1,
    x: arr[offset + 1] ?? 0,
    y: arr[offset + 2] ?? 0,
    z: arr[offset + 3] ?? 0,
  });
}

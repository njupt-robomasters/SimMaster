import { MAX_PACKED_ROBOTS, ProtoCodecError } from './protocol';

/** Exact byte length of one packed robot pose in `ClientFrame.packedRobot` / `WorldFrame.packedRobots`. */
export const PACKED_ROBOT_POSE_BYTES = 22;

/**
 * Unsigned millimeter position bias matching `SimMaster.Net.CombatWire.Bias = (32, 32, 8)` meters.
 * Allows centered negative arena coordinates (e.g. X in [-14, 14], Y in [-7.5, 7.5], Z >= -8)
 * to encode cleanly into uint16 millimeters `[0..65.535 m]`.
 */
export const COMBAT_WIRE_BIAS = Object.freeze({ x: 32, y: 32, z: 8 });

const INV_SQRT2 = Math.SQRT1_2;

export interface PackedRobotPose {
  robotId: number;
  flags: number;
  /** World chassis position in MuJoCo right-handed Z-up meters */
  position: { x: number; y: number; z: number };
  /** Unit orientation quaternion `(x, y, z, w)` */
  orientation: { x: number; y: number; z: number; w: number };
  /** Linear velocity in Z-up meters/second */
  linearVelocity: { x: number; y: number; z: number };
  /** Yaw angular velocity around Z in rad/s */
  angularVelocityZ: number;
}

export interface PackedPoseCodecOptions {
  /**
   * When `true` (default), adds/subtracts `COMBAT_WIRE_BIAS` (`32, 32, 8` m)
   * matching `SimMaster.Shell.Simulation.ArenaNetwork` wire convention.
   * Pass `false` for raw unsigned-mm positions.
   */
  applyBias?: boolean;
  /** Maximum packed robot poses permitted by `decodePackedRobotPoseList` (default `MAX_PACKED_ROBOTS = 64`). */
  maxPoses?: number;
}

function clampInt(value: number, min: number, max: number, nanFallback = 0): number {
  if (Number.isNaN(value)) return nanFallback;
  if (value === Number.POSITIVE_INFINITY) return max;
  if (value === Number.NEGATIVE_INFINITY) return min;
  const rounded = Math.round(value);
  return rounded < min ? min : rounded > max ? max : rounded;
}

function normalizeQuat(q: { x: number; y: number; z: number; w: number } | undefined): [number, number, number, number] {
  if (!q) return [0, 0, 0, 1];
  const x = Number.isFinite(q.x) ? q.x : 0;
  const y = Number.isFinite(q.y) ? q.y : 0;
  const z = Number.isFinite(q.z) ? q.z : 0;
  const w = Number.isFinite(q.w) ? q.w : 1;
  const len = Math.hypot(x, y, z, w);
  if (!Number.isFinite(len) || len < 1e-9) return [0, 0, 0, 1];
  return [x / len, y / len, z / len, w / len];
}

/**
 * Encodes one robot pose into the exact 22-byte little-endian `PackedRobotPoseCodec` wire format.
 */
export function encodePackedRobotPose(
  pose: PackedRobotPose,
  options: PackedPoseCodecOptions = {}
): Uint8Array {
  const applyBias = options.applyBias ?? true;
  const out = new Uint8Array(PACKED_ROBOT_POSE_BYTES);
  const view = new DataView(out.buffer);

  const safeId = Number.isFinite(pose.robotId) ? pose.robotId : 0;
  out[0] = safeId & 0xff;

  const components = normalizeQuat(pose.orientation);
  let largestIndex = 0;
  for (let i = 1; i < 4; i++) {
    if (Math.abs(components[i]) > Math.abs(components[largestIndex])) {
      largestIndex = i;
    }
  }
  if (components[largestIndex] < 0) {
    for (let i = 0; i < 4; i++) components[i] = -components[i];
  }

  const flags = ((pose.flags ?? 0) & 0xcf) | ((largestIndex & 0x03) << 4);
  out[1] = flags;

  const bx = applyBias ? COMBAT_WIRE_BIAS.x : 0;
  const by = applyBias ? COMBAT_WIRE_BIAS.y : 0;
  const bz = applyBias ? COMBAT_WIRE_BIAS.z : 0;

  const px = pose.position?.x ?? 0;
  const py = pose.position?.y ?? 0;
  const pz = pose.position?.z ?? 0;
  view.setUint16(2, clampInt((px + bx) * 1000, 0, 65535, Math.round(bx * 1000)), true);
  view.setUint16(4, clampInt((py + by) * 1000, 0, 65535, Math.round(by * 1000)), true);
  view.setUint16(6, clampInt((pz + bz) * 1000, 0, 65535, Math.round(bz * 1000)), true);

  let dest = 0;
  for (let i = 0; i < 4; i++) {
    if (i === largestIndex) continue;
    const quantized = clampInt((components[i] / INV_SQRT2) * 32767, -32768, 32767, 0);
    view.setInt16(8 + dest * 2, quantized, true);
    dest++;
  }

  const vx = pose.linearVelocity?.x ?? 0;
  const vy = pose.linearVelocity?.y ?? 0;
  const vz = pose.linearVelocity?.z ?? 0;
  const wz = pose.angularVelocityZ ?? 0;
  view.setInt16(14, clampInt((vx / 32.767) * 32767, -32768, 32767, 0), true);
  view.setInt16(16, clampInt((vy / 32.767) * 32767, -32768, 32767, 0), true);
  view.setInt16(18, clampInt((vz / 32.767) * 32767, -32768, 32767, 0), true);
  view.setInt16(20, clampInt((wz / 32.767) * 32767, -32768, 32767, 0), true);

  return out;
}

/**
 * Decodes one 22-byte `PackedRobotPose` slice starting at `offset`.
 */
export function decodePackedRobotPose(
  data: Uint8Array,
  offset = 0,
  options: PackedPoseCodecOptions = {}
): PackedRobotPose {
  if (!Number.isSafeInteger(offset) || offset < 0 || data.byteLength - offset < PACKED_ROBOT_POSE_BYTES) {
    throw new ProtoCodecError(
      `Packed robot pose requires ${PACKED_ROBOT_POSE_BYTES} bytes (got ${
        Number.isFinite(offset) ? Math.max(0, data.byteLength - offset) : 0
      })`
    );
  }
  const applyBias = options.applyBias ?? true;
  const view = new DataView(data.buffer, data.byteOffset + offset, PACKED_ROBOT_POSE_BYTES);

  const robotId = view.getUint8(0);
  const flags = view.getUint8(1);
  const largestIndex = (flags >> 4) & 0x03;

  const components: [number, number, number, number] = [0, 0, 0, 0];
  let sumSq = 0;
  let src = 0;
  for (let i = 0; i < 4; i++) {
    if (i === largestIndex) continue;
    const v = (view.getInt16(8 + src * 2, true) / 32767) * INV_SQRT2;
    components[i] = v;
    sumSq += v * v;
    src++;
  }
  components[largestIndex] = Math.sqrt(Math.max(0, 1 - sumSq));
  const [qx, qy, qz, qw] = normalizeQuat({
    x: components[0],
    y: components[1],
    z: components[2],
    w: components[3],
  });

  const bx = applyBias ? COMBAT_WIRE_BIAS.x : 0;
  const by = applyBias ? COMBAT_WIRE_BIAS.y : 0;
  const bz = applyBias ? COMBAT_WIRE_BIAS.z : 0;

  return {
    robotId,
    flags,
    position: {
      x: view.getUint16(2, true) / 1000 - bx,
      y: view.getUint16(4, true) / 1000 - by,
      z: view.getUint16(6, true) / 1000 - bz,
    },
    orientation: { x: qx, y: qy, z: qz, w: qw },
    linearVelocity: {
      x: view.getInt16(14, true) / 1000,
      y: view.getInt16(16, true) / 1000,
      z: view.getInt16(18, true) / 1000,
    },
    angularVelocityZ: view.getInt16(20, true) / 1000,
  };
}

/**
 * Encodes a list of robot poses tightly concatenated (`22 * N` bytes) for `WorldFrame.packedRobots`.
 */
export function encodePackedRobotPoseList(
  poses: readonly PackedRobotPose[],
  options: PackedPoseCodecOptions = {}
): Uint8Array {
  const out = new Uint8Array(poses.length * PACKED_ROBOT_POSE_BYTES);
  for (let i = 0; i < poses.length; i++) {
    out.set(encodePackedRobotPose(poses[i], options), i * PACKED_ROBOT_POSE_BYTES);
  }
  return out;
}

/**
 * Decodes all tightly-packed 22-byte robot poses from `WorldFrame.packedRobots`.
 */
export function decodePackedRobotPoseList(
  packedRobots: Uint8Array | undefined,
  options: PackedPoseCodecOptions = {}
): PackedRobotPose[] {
  if (!packedRobots || packedRobots.byteLength < PACKED_ROBOT_POSE_BYTES) {
    return [];
  }
  const maxPoses = options.maxPoses ?? MAX_PACKED_ROBOTS;
  const count = Math.floor(packedRobots.byteLength / PACKED_ROBOT_POSE_BYTES);
  if (count > maxPoses) {
    throw new ProtoCodecError(
      `Packed robot pose list exceeds maximum allowed count (${count} > ${maxPoses})`
    );
  }
  const result: PackedRobotPose[] = [];
  for (let i = 0; i < count; i++) {
    result.push(decodePackedRobotPose(packedRobots, i * PACKED_ROBOT_POSE_BYTES, options));
  }
  return result;
}

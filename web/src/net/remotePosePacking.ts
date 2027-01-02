import type { QuatTuple, Vec3Tuple } from '@/contracts';
import { clamp, distanceSqVec3, mulQuat, normalizeQuat, quatFromAxisAngle, wrapAngleRad, yawFromQuat } from '@/sim/math3d';
import { MAX_LINEAR_SPEED_MPS } from '@/sim/physics/mujocoWorkerTypes';
import { HOST_LOST_MS } from './netConstants';
import { interpolatePosition, type RemoteMotionConstraint } from './sync/RemoteMotion';
import {
  applyFoldFollower, applyWorldYawJoints, clearTrackJointVelocities, isSlideJoint, isSlideJointName,
  jointsToWorldYaws, sampleTrackJoints, topoSortWorldStabilizedJoints, updateTrackJointState,
  MAX_ANGULAR_JOINT_VEL_RAD_S, MAX_GIMBAL_VEL_RAD_S, MAX_JOINT_VEL_GAP_MS, MAX_SLIDE_JOINT_VEL_MPS,
} from './sync/jointStabilization';
import {
  MAX_JOINT_ANGLES, MAX_ORES_PER_FRAME, MAX_PACKED_ROBOTS, PACKED_ROBOT_POSE_BYTES, ProtoCodecError,
  encodePackedRobotPose, encodePackedRobotPoseList,
  type ClientFrameMsg, type JointFrameMsg, type OrePoseStateProto, type PackedRobotPose, type WorldFrameMsg,
} from './ProtoCodec';
import type {
  BuildWorldFrameInput, DecodedJointPayload, LocalRobotPoseInput, NormalizedRemoteRobotPose,
  NormalizedRobotMotionTarget, RobotJointLayoutSpec, RobotTrackState, WorldFrameIngestResult,
  WorldFrameMetaState, WorldFrameRobotInput, WorldStabilizedJointSpec,
} from './remotePoseTypes';

export {
  applyFoldFollower, applyWorldYawJoints, clearTrackJointVelocities, isSlideJoint,
  jointsToWorldYaws, topoSortWorldStabilizedJoints, updateTrackJointState,
  MAX_ANGULAR_JOINT_VEL_RAD_S, MAX_GIMBAL_VEL_RAD_S, MAX_JOINT_VEL_GAP_MS, MAX_SLIDE_JOINT_VEL_MPS,
};
export type {
  BuildWorldFrameInput, DecodedJointPayload, LocalRobotPoseInput, NormalizedRemoteRobotPose,
  NormalizedRobotMotionTarget, RobotJointLayoutSpec, RobotTrackState, WorldFrameIngestResult,
  WorldFrameMetaState, WorldFrameRobotInput, WorldStabilizedJointSpec,
};

/** Maximum velocity/angular-velocity extrapolation window in milliseconds (strictly <= 150 ms). */
export const MAX_REMOTE_EXTRAPOLATION_MS = 150;
export const MAX_JOINT_ANGLES_PER_ROBOT = MAX_JOINT_ANGLES;
export const MAX_ROBOTS_PER_WORLD_FRAME = MAX_PACKED_ROBOTS;
export const MAX_ORES_PER_WORLD_FRAME = MAX_ORES_PER_FRAME;
export const PACKED_JOINT_BYTES = 2;

export const DEFAULT_POSE_INTERVAL_MS = 1000 / 30;
export const POSE_GAP_MS = 50;
export const DEFAULT_JOINT_INTERVAL_MS = DEFAULT_POSE_INTERVAL_MS;
export const MIN_POSE_INTERVAL_MS = 16;
export const MAX_POSE_INTERVAL_MS = 120;
export const MIN_JOINT_INTERVAL_MS = MIN_POSE_INTERVAL_MS;
export const MAX_JOINT_INTERVAL_MS = 180;
export const DEFAULT_STALE_THRESHOLD_MS = HOST_LOST_MS / 3;

const JOINT_ANGLE_SCALE = 32767 / Math.PI;
const JOINT_ANGLE_INV_SCALE = Math.PI / 32767;
const JOINT_SLIDE_SCALE = 10000;
const JOINT_SLIDE_INV_SCALE = 1 / 10000;
const Z_AXIS: Vec3Tuple = { x: 0, y: 0, z: 1 };
// Beyond a full interpolation and prediction window at the physics speed limit,
// blending would sweep a solid collision proxy through unrelated robots.
const MAX_BLEND_DISTANCE_SQ = (MAX_LINEAR_SPEED_MPS * (MAX_POSE_INTERVAL_MS + MAX_REMOTE_EXTRAPOLATION_MS) / 1000) ** 2;

export const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isOptFinite = (v: unknown): boolean => v === undefined || isFiniteNum(v);
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

export function slideFlagsForSpec(spec: RobotJointLayoutSpec | undefined, entryCount?: number): boolean[] | undefined {
  if (!spec) return undefined;
  const jointFlags = spec.syncJoints.map((name) => isSlideJoint(spec, name));
  if (!jointFlags.some(Boolean)) return undefined;
  if (entryCount !== undefined && entryCount === spec.syncJoints.length) return jointFlags;
  return [false, false, ...jointFlags];
}

/** Encodes joint values as little-endian int16 (angular wrapped to [-pi, pi] @ 32767/pi; slide @ 10000 ticks/m). */
export function encodePackedJointAngles(
  angles: readonly number[],
  slideFlags?: readonly boolean[],
): Uint8Array {
  const out = new Uint8Array(angles.length * PACKED_JOINT_BYTES);
  const view = new DataView(out.buffer);
  for (let i = 0; i < angles.length; i++) {
    const raw = angles[i];
    if (!isFiniteNum(raw)) {
      view.setInt16(i * 2, 0, true);
      continue;
    }
    const scaled = slideFlags?.[i] ? raw * JOINT_SLIDE_SCALE : wrapAngleRad(raw) * JOINT_ANGLE_SCALE;
    view.setInt16(i * 2, clamp(Math.round(scaled), -32767, 32767), true);
  }
  return out;
}

/** Decodes little-endian int16 packed joint values back to radians / metres. */
export function decodePackedJointAngles(
  bytes: Uint8Array | undefined,
  slideFlags?: readonly boolean[],
): number[] {
  if (!bytes || bytes.byteLength === 0) return [];
  if (bytes.byteLength % PACKED_JOINT_BYTES !== 0 || bytes.byteLength > MAX_JOINT_ANGLES_PER_ROBOT * PACKED_JOINT_BYTES) {
    throw new ProtoCodecError(
      `Malformed packed joint bytes (${bytes.byteLength} bytes; must be even and <= ${MAX_JOINT_ANGLES_PER_ROBOT * PACKED_JOINT_BYTES})`,
    );
  }
  const count = bytes.byteLength / PACKED_JOINT_BYTES;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Array<number>(count);
  for (let i = 0; i < count; i++) {
    const q = clamp(view.getInt16(i * 2, true), -32767, 32767);
    out[i] = slideFlags?.[i] ? q * JOINT_SLIDE_INV_SCALE : q * JOINT_ANGLE_INV_SCALE;
  }
  return out;
}

export function validatePackedJointBytes(bytes: Uint8Array | undefined): 'empty' | 'valid' | 'invalid' {
  if (bytes === undefined || bytes === null) return 'empty';
  if (!(bytes instanceof Uint8Array)) return 'invalid';
  if (bytes.byteLength === 0) return 'empty';
  if (bytes.byteLength % PACKED_JOINT_BYTES !== 0 || bytes.byteLength > MAX_JOINT_ANGLES_PER_ROBOT * PACKED_JOINT_BYTES) {
    return 'invalid';
  }
  return 'valid';
}

export function areOresValid(ores: readonly OrePoseStateProto[] | undefined): boolean {
  if (!ores) return true;
  if (ores.length > MAX_ORES_PER_WORLD_FRAME) return false;
  return ores.every(
    (o) =>
      o && typeof o === 'object' &&
      (!o.position || (isOptFinite(o.position.x) && isOptFinite(o.position.y) && isOptFinite(o.position.z))) &&
      (!o.orientation || (isOptFinite(o.orientation.x) && isOptFinite(o.orientation.y) && isOptFinite(o.orientation.z) && isOptFinite(o.orientation.w))),
  );
}

export function validateWorldFrameHeader(world: WorldFrameMsg, localReceiveMs: number): string | null {
  if (!world || typeof world !== 'object') return 'INVALID_WORLD_FRAME';
  if (!isFiniteNum(localReceiveMs)) return 'INVALID_RECEIVE_TIME';
  if (world.serverTimeUs !== undefined && (!isFiniteNum(world.serverTimeUs) || world.serverTimeUs < 0)) return 'INVALID_SERVER_TIME';
  if (world.packedRobots) {
    if (world.packedRobots.byteLength > MAX_ROBOTS_PER_WORLD_FRAME * PACKED_ROBOT_POSE_BYTES) return 'OVERSIZED_PACKED_ROBOTS';
    if (world.packedRobots.byteLength > 0 && world.packedRobots.byteLength % PACKED_ROBOT_POSE_BYTES !== 0) return 'MISALIGNED_PACKED_ROBOTS';
  }
  if (world.joints && world.joints.length > MAX_ROBOTS_PER_WORLD_FRAME) return 'OVERSIZED_JOINT_FRAMES';
  return areOresValid(world.ores) ? null : 'INVALID_ORES';
}

export function slerpQuat(aRaw: QuatTuple, bRaw: QuatTuple, t: number): QuatTuple {
  const a = normalizeQuat(aRaw);
  let b = normalizeQuat(bRaw);
  let dot = a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w;
  if (dot < 0) {
    dot = -dot;
    b = { x: -b.x, y: -b.y, z: -b.z, w: -b.w };
  }
  if (dot > 0.9995) {
    return normalizeQuat({ x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t), z: lerp(a.z, b.z, t), w: lerp(a.w, b.w, t) });
  }
  const theta0 = Math.acos(clamp(dot, -1, 1));
  const sinTheta0 = Math.sin(theta0);
  const s0 = Math.sin(theta0 * (1 - t)) / sinTheta0;
  const s1 = Math.sin(theta0 * t) / sinTheta0;
  return normalizeQuat({ x: s0 * a.x + s1 * b.x, y: s0 * a.y + s1 * b.y, z: s0 * a.z + s1 * b.z, w: s0 * a.w + s1 * b.w });
}

const toPackedPose = (r: WorldFrameRobotInput): PackedRobotPose => ({
  robotId: r.robotId,
  flags: r.flags ?? 0,
  position: r.position,
  orientation: r.orientation,
  linearVelocity: r.linearVelocity ?? { x: 0, y: 0, z: 0 },
  angularVelocityZ: r.angularVelocityZ ?? 0,
});

export function layoutFromManifest(manifest: {
  profileId: string;
  syncJoints: readonly string[];
  worldStabilizedJoints?: readonly { joint: string; parentJoint?: string; sign?: 1 | -1 }[];
  joints?: { gimbalYaw?: { joint?: string; axisMj?: readonly [number, number, number] } };
  kinematics?: { fold?: { pitchJoint: string; followerJoint: string } };
}): RobotJointLayoutSpec {
  const slideJoints = manifest.syncJoints.filter(isSlideJointName);
  const fold = manifest.kinematics?.fold;
  let worldStabilizedJoints: WorldStabilizedJointSpec[];
  if (manifest.worldStabilizedJoints !== undefined) {
    worldStabilizedJoints = topoSortWorldStabilizedJoints(
      manifest.worldStabilizedJoints.map((entry) => ({
        name: entry.joint,
        ...(entry.parentJoint ? { parentJoint: entry.parentJoint } : {}),
        sign: entry.sign ?? 1,
      })),
    );
  } else {
    const yaw = manifest.joints?.gimbalYaw;
    const axisZ = yaw?.axisMj?.[2] ?? 1;
    worldStabilizedJoints = yaw?.joint && Math.abs(axisZ) > 0.5
      ? [{ name: yaw.joint, sign: (axisZ < 0 ? -1 : 1) as 1 | -1 }]
      : [];
  }
  return {
    profileId: manifest.profileId,
    syncJoints: [...manifest.syncJoints],
    worldStabilizedJoints,
    ...(fold ? { foldFollower: { pitchJoint: fold.pitchJoint, followerJoint: fold.followerJoint, scale: -1 } } : {}),
    ...(slideJoints.length > 0 ? { slideJoints } : {}),
  };
}

export function decodeJointArrayWithSpec(
  profileId: string,
  spec: RobotJointLayoutSpec | undefined,
  angles: readonly number[] | undefined,
  fallbackYawRad = 0,
  fallbackPitchRad = 0,
): DecodedJointPayload {
  let gimbalWorldYawRad = isFiniteNum(fallbackYawRad) ? fallbackYawRad : 0;
  let gimbalPitchRad = isFiniteNum(fallbackPitchRad) ? fallbackPitchRad : 0;
  const joints: Record<string, number> = {};
  if (!angles || angles.length === 0 || angles.length > MAX_JOINT_ANGLES_PER_ROBOT) {
    return { profileId, gimbalWorldYawRad, gimbalPitchRad, joints };
  }
  if (spec) {
    const hasSightHeader = angles.length !== spec.syncJoints.length && angles.length >= 2;
    const offset = hasSightHeader ? 2 : 0;
    if (hasSightHeader) {
      if (Number.isFinite(angles[0])) gimbalWorldYawRad = angles[0];
      if (Number.isFinite(angles[1])) gimbalPitchRad = angles[1];
    }
    const count = Math.min(spec.syncJoints.length, Math.max(0, angles.length - offset));
    for (let i = 0; i < count; i++) {
      if (Number.isFinite(angles[i + offset])) joints[spec.syncJoints[i]] = angles[i + offset];
    }
    applyFoldFollower(spec, joints);
  } else if (angles.length >= 2) {
    if (Number.isFinite(angles[0])) gimbalWorldYawRad = angles[0];
    if (Number.isFinite(angles[1])) gimbalPitchRad = angles[1];
    for (let i = 2; i < angles.length; i++) if (Number.isFinite(angles[i])) joints[`joint_${i - 2}`] = angles[i];
  }
  return { profileId, gimbalWorldYawRad, gimbalPitchRad, joints };
}

export function encodeJointArrayWithSpec(
  spec: RobotJointLayoutSpec | undefined,
  gimbalWorldYawRad: number,
  gimbalPitchRad: number,
  joints: Readonly<Record<string, number>> = {},
): number[] {
  const yaw = Number.isFinite(gimbalWorldYawRad) ? gimbalWorldYawRad : 0;
  const pitch = Number.isFinite(gimbalPitchRad) ? gimbalPitchRad : 0;
  const keys = spec ? spec.syncJoints : Object.keys(joints).sort();
  return [yaw, pitch, ...keys.map((k) => (isFiniteNum(joints[k]) ? joints[k] : 0))];
}

export function encodePackedJointsWithSpec(
  spec: RobotJointLayoutSpec | undefined,
  gimbalWorldYawRad: number,
  gimbalPitchRad: number,
  joints: Readonly<Record<string, number>> = {},
): Uint8Array {
  const angles = encodeJointArrayWithSpec(spec, gimbalWorldYawRad, gimbalPitchRad, joints);
  return encodePackedJointAngles(angles, slideFlagsForSpec(spec, angles.length));
}

export function decodePackedJointsWithSpec(
  profileId: string,
  spec: RobotJointLayoutSpec | undefined,
  packedBytes: Uint8Array | undefined,
  fallbackYawRad = 0,
  fallbackPitchRad = 0,
): DecodedJointPayload {
  if (validatePackedJointBytes(packedBytes) !== 'valid') {
    return decodeJointArrayWithSpec(profileId, spec, undefined, fallbackYawRad, fallbackPitchRad);
  }
  const entryCount = packedBytes!.byteLength / PACKED_JOINT_BYTES;
  const angles = decodePackedJointAngles(packedBytes, slideFlagsForSpec(spec, entryCount));
  return decodeJointArrayWithSpec(profileId, spec, angles, fallbackYawRad, fallbackPitchRad);
}

type PackedJointEncoder = (
  profileId: string, yaw: number, pitch: number, joints?: Readonly<Record<string, number>>,
) => Uint8Array;

export function packLocalClientFrame(input: LocalRobotPoseInput, encodeJoints: PackedJointEncoder): ClientFrameMsg {
  const packedJoints = (input.includeJoints ?? true)
    ? encodeJoints(input.profileId, input.gimbalWorldYawRad ?? 0, input.gimbalPitchRad ?? 0, input.joints)
    : undefined;
  return {
    clientTick: input.clientTick >>> 0,
    packedRobot: encodePackedRobotPose(toPackedPose(input)),
    ...(packedJoints?.byteLength ? { packedJoints } : {}),
    ...(input.ores?.length ? { ores: input.ores } : {}),
  };
}

export function packWorldFrame(input: BuildWorldFrameInput, nowMs: number, encodeJoints: PackedJointEncoder): WorldFrameMsg {
  const joints: JointFrameMsg[] = (input.includeJoints ?? true)
    ? input.robots.map((r) => ({
        robotId: r.robotId,
        packedAngles: encodeJoints(r.profileId, r.gimbalWorldYawRad ?? 0, r.gimbalPitchRad ?? 0, r.joints),
      }))
    : [];
  return {
    serverTimeUs: input.serverTimeUs ?? Math.round(nowMs * 1000),
    packedRobots: encodePackedRobotPoseList(input.robots.map(toPackedPose)),
    ...(joints.length ? { joints } : {}),
    ...(input.mapId !== undefined ? { mapId: input.mapId } : {}),
    ...(input.manualOverrideMask !== undefined ? { manualOverrideMask: input.manualOverrideMask } : {}),
    ...(input.baseOpenMask !== undefined ? { baseOpenMask: input.baseOpenMask } : {}),
    ...(input.ores?.length ? { ores: input.ores } : {}),
  };
}

export function createTrackState(
  pose: PackedRobotPose,
  profileId: string,
  peerId: string | undefined,
  serverTimeUs: number,
  receivedMs: number,
  lastClientTick: number,
  gimbalYaw: number,
  gimbalPitch: number,
  joints: Record<string, number>,
  worldYaws: Record<string, number> = {},
): RobotTrackState {
  return {
    robotId: pose.robotId,
    profileId,
    peerId,
    prevPose: pose,
    currPose: pose,
    hasPrevPose: false,
    poseReceivedMs: receivedMs,
    poseIntervalMs: DEFAULT_POSE_INTERVAL_MS,
    serverTimeUs,
    lastClientTick,
    prevGimbalYawRad: gimbalYaw,
    currGimbalYawRad: gimbalYaw,
    gimbalYawVelRadS: 0,
    prevGimbalPitchRad: gimbalPitch,
    currGimbalPitchRad: gimbalPitch,
    gimbalPitchVelRadS: 0,
    prevJoints: { ...joints },
    currJoints: { ...joints },
    jointVelocities: {},
    prevWorldYaws: { ...worldYaws },
    currWorldYaws: { ...worldYaws },
    worldYawVels: {},
    hasPrevJoints: false,
    jointReceivedMs: receivedMs,
    jointIntervalMs: DEFAULT_JOINT_INTERVAL_MS,
  };
}

export function formatTrackPose(
  track: RobotTrackState,
  position: Vec3Tuple,
  orientation: QuatTuple,
  gimbalWorldYawRad: number,
  gimbalPitchRad: number,
  joints: Record<string, number>,
  ageMs: number,
  extrapolationMs: number,
  staleThresholdMs: number,
): NormalizedRemoteRobotPose {
  return {
    robotId: track.robotId,
    profileId: track.profileId,
    flags: track.currPose.flags,
    position,
    orientation,
    linearVelocity: { ...track.currPose.linearVelocity },
    angularVelocity: { x: 0, y: 0, z: track.currPose.angularVelocityZ },
    angularVelocityZ: track.currPose.angularVelocityZ,
    gimbalWorldYawRad,
    gimbalPitchRad,
    joints,
    receivedAtMs: track.poseReceivedMs,
    serverTimeUs: track.serverTimeUs,
    ageMs,
    extrapolationMs,
    isStale: ageMs > staleThresholdMs,
    peerId: track.peerId,
  };
}

export function advanceTrackPose(
  track: RobotTrackState, pose: PackedRobotPose, displayed: NormalizedRemoteRobotPose, receivedMs: number,
): void {
  const deltaMs = receivedMs - track.poseReceivedMs;
  track.hasPrevPose = distanceSqVec3(displayed.position, pose.position) <= MAX_BLEND_DISTANCE_SQ;
  track.prevPose = track.hasPrevPose
    ? { ...track.currPose, position: displayed.position, orientation: displayed.orientation }
    : pose;
  track.currPose = pose;
  track.poseReceivedMs = receivedMs;
  if (!track.hasPrevPose) {
    track.recoveryUntilMs = undefined;
    track.poseIntervalMs = DEFAULT_POSE_INTERVAL_MS;
  } else if (deltaMs > 1) {
    if (deltaMs > POSE_GAP_MS) track.recoveryUntilMs = receivedMs + clamp(deltaMs, 80, MAX_POSE_INTERVAL_MS);
    const remaining = (track.recoveryUntilMs ?? 0) - receivedMs;
    track.poseIntervalMs = clamp(Math.max(deltaMs, remaining), MIN_POSE_INTERVAL_MS, MAX_POSE_INTERVAL_MS);
  }
}

export function sampleTrackPose(
  track: RobotTrackState,
  spec: RobotJointLayoutSpec | undefined,
  nowMs: number,
  maxExtrapolationMs: number,
  staleThresholdMs: number,
  constrain?: RemoteMotionConstraint,
): NormalizedRemoteRobotPose {
  const safeNowMs = isFiniteNum(nowMs) ? nowMs : track.poseReceivedMs;
  const ageMs = Math.max(0, safeNowMs - track.poseReceivedMs);
  let basePos: Vec3Tuple = { ...track.currPose.position };
  let baseRot: QuatTuple = { ...track.currPose.orientation };
  // A lone packet has no measured cadence. Leave one receive window for its successor.
  let extrapolationMs = clamp(ageMs - POSE_GAP_MS, 0, maxExtrapolationMs);

  if (track.hasPrevPose) {
    const dtMs = clamp(track.poseIntervalMs, MIN_POSE_INTERVAL_MS, MAX_POSE_INTERVAL_MS);
    const t = clamp(ageMs / dtMs, 0, 1);
    basePos = interpolatePosition(track.prevPose, track.currPose, t, dtMs / 1000);
    baseRot = slerpQuat(track.prevPose.orientation, track.currPose.orientation, t);
    extrapolationMs = clamp(ageMs - dtMs, 0, maxExtrapolationMs);
  }

  const extraSec = extrapolationMs / 1000;
  let position: Vec3Tuple = {
    x: basePos.x + track.currPose.linearVelocity.x * extraSec,
    y: basePos.y + track.currPose.linearVelocity.y * extraSec,
    z: basePos.z + track.currPose.linearVelocity.z * extraSec,
  };
  if (extraSec > 0 && constrain) position = constrain(track.robotId, basePos, position);
  const spin = track.currPose.angularVelocityZ;
  const spinning = track.hasPrevPose && Math.abs(spin) >= 2.0 && track.prevPose.angularVelocityZ * spin > 0;
  let orientation: QuatTuple;
  if (spinning) {
    // Keep chassis spinning uniformly at angularVelocityZ across jitter instead of braking toward a static slerp target.
    const playoutSec = DEFAULT_POSE_INTERVAL_MS / 1000;
    const tSec = Math.min(ageMs / 1000, playoutSec + maxExtrapolationMs / 1000);
    const prevYaw = yawFromQuat(track.prevPose.orientation);
    const currYaw = yawFromQuat(track.currPose.orientation);
    const phaseErr = wrapAngleRad(prevYaw - (currYaw - spin * playoutSec));
    const convSec = Math.max(playoutSec, track.poseIntervalMs / 1000, Math.abs(phaseErr) / (Math.abs(spin) * 0.35));
    const smoothYaw = wrapAngleRad(
      currYaw + spin * (tSec - playoutSec) + phaseErr * (1 - clamp(tSec / convSec, 0, 1)),
    );
    const tilt = mulQuat(quatFromAxisAngle(Z_AXIS, -yawFromQuat(baseRot)), baseRot);
    orientation = normalizeQuat(mulQuat(quatFromAxisAngle(Z_AXIS, smoothYaw), tilt));
  } else {
    const deltaYaw = spin * extraSec;
    orientation =
      Math.abs(deltaYaw) > 1e-6 ? normalizeQuat(mulQuat(quatFromAxisAngle(Z_AXIS, deltaYaw), baseRot)) : baseRot;
  }

  const { gimbalYaw, gimbalPitch, joints } = sampleTrackJoints(
    track, spec, orientation, safeNowMs, maxExtrapolationMs,
    { minMs: MIN_JOINT_INTERVAL_MS, maxMs: MAX_JOINT_INTERVAL_MS },
  );
  return formatTrackPose(track, position, orientation, gimbalYaw, gimbalPitch, joints, ageMs, extrapolationMs, staleThresholdMs);
}

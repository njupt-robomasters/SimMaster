import type { QuatTuple, Vec3Tuple } from '@/contracts';
import { clamp, distanceSqVec3, mulQuat, normalizeQuat, quatFromAxisAngle, wrapAngleRad, yawFromQuat } from '@/sim/math3d';
import { MAX_LINEAR_SPEED_MPS } from '@/sim/physics/mujocoWorkerTypes';
import { HOST_LOST_MS } from './netConstants';
import { interpolatePosition, type RemoteMotionConstraint } from './sync/RemoteMotion';
import {
  MAX_JOINT_ANGLES, MAX_ORES_PER_FRAME, MAX_PACKED_ROBOTS, PACKED_ROBOT_POSE_BYTES,
  encodePackedRobotPose, encodePackedRobotPoseList,
  type ClientFrameMsg, type JointFrameMsg, type OrePoseStateProto, type PackedRobotPose, type WorldFrameMsg,
} from './ProtoCodec';

/** Maximum velocity/angular-velocity extrapolation window in milliseconds (strictly <= 150 ms). */
export const MAX_REMOTE_EXTRAPOLATION_MS = 150;
export const MAX_JOINT_ANGLES_PER_ROBOT = MAX_JOINT_ANGLES;
export const MAX_ROBOTS_PER_WORLD_FRAME = MAX_PACKED_ROBOTS;
export const MAX_ORES_PER_WORLD_FRAME = MAX_ORES_PER_FRAME;

export const DEFAULT_POSE_INTERVAL_MS = 1000 / 30;
export const POSE_GAP_MS = 50;
export const DEFAULT_JOINT_INTERVAL_MS = 100;
export const MIN_POSE_INTERVAL_MS = 16;
export const MAX_POSE_INTERVAL_MS = 120;
export const MIN_JOINT_INTERVAL_MS = 30;
export const MAX_JOINT_INTERVAL_MS = 180;
export const DEFAULT_STALE_THRESHOLD_MS = HOST_LOST_MS / 3;

const Z_AXIS: Vec3Tuple = { x: 0, y: 0, z: 1 };
// Beyond a full interpolation and prediction window at the physics speed limit,
// blending would sweep a solid collision proxy through unrelated robots.
const MAX_BLEND_DISTANCE_SQ = (MAX_LINEAR_SPEED_MPS * (MAX_POSE_INTERVAL_MS + MAX_REMOTE_EXTRAPOLATION_MS) / 1000) ** 2;

export interface RobotJointLayoutSpec {
  profileId: string;
  syncJoints: readonly string[];
  gimbalYawJoint?: { name: string; sign: 1 | -1 };
  foldFollower?: { pitchJoint: string; followerJoint: string; scale?: number };
  slideJoints?: readonly string[];
}

export interface DecodedJointPayload {
  profileId: string;
  gimbalWorldYawRad: number;
  gimbalPitchRad: number;
  joints: Record<string, number>;
}

export interface NormalizedRobotMotionTarget {
  robotId: number;
  profileId?: string;
  position: Vec3Tuple;
  orientation: QuatTuple;
  linearVelocity: Vec3Tuple;
  angularVelocity: Vec3Tuple;
  gimbalWorldYawRad: number;
  gimbalPitchRad: number;
  joints: Record<string, number>;
}

export interface NormalizedRemoteRobotPose extends NormalizedRobotMotionTarget {
  profileId: string;
  flags: number;
  angularVelocityZ: number;
  receivedAtMs: number;
  serverTimeUs: number;
  ageMs: number;
  extrapolationMs: number;
  isStale: boolean;
  peerId?: string;
}

export interface WorldFrameRobotInput {
  robotId: number;
  profileId: string;
  position: Vec3Tuple;
  orientation: QuatTuple;
  linearVelocity?: Vec3Tuple;
  angularVelocityZ?: number;
  gimbalWorldYawRad?: number;
  gimbalPitchRad?: number;
  joints?: Readonly<Record<string, number>>;
  flags?: number;
}

export interface LocalRobotPoseInput extends WorldFrameRobotInput {
  clientTick: number;
  includeJoints?: boolean;
  ores?: OrePoseStateProto[];
}

export interface BuildWorldFrameInput {
  serverTimeUs?: number;
  mapId?: number;
  manualOverrideMask?: number;
  baseOpenMask?: number;
  ores?: OrePoseStateProto[];
  robots: readonly WorldFrameRobotInput[];
  includeJoints?: boolean;
}

export interface WorldFrameMetaState {
  serverTimeUs: number;
  mapId: number;
  manualOverrideMask: number;
  baseOpenMask: number;
  ores: OrePoseStateProto[];
  receivedAtMs: number;
  peerId?: string;
}

export interface WorldFrameIngestResult {
  accepted: boolean;
  robots: NormalizedRemoteRobotPose[];
  reason?: string;
}

export interface RobotTrackState {
  robotId: number;
  profileId: string;
  peerId?: string;
  prevPose: PackedRobotPose;
  currPose: PackedRobotPose;
  hasPrevPose: boolean;
  poseReceivedMs: number;
  lastBroadcastMs?: number;
  poseIntervalMs: number;
  recoveryUntilMs?: number;
  serverTimeUs: number;
  lastClientTick: number;
  prevGimbalYawRad: number;
  currGimbalYawRad: number;
  prevGimbalPitchRad: number;
  currGimbalPitchRad: number;
  prevJoints: Record<string, number>;
  currJoints: Record<string, number>;
  prevYawJointWorldRad?: number;
  currYawJointWorldRad?: number;
  hasPrevJoints: boolean;
  jointReceivedMs: number;
  jointIntervalMs: number;
}

export const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isOptFinite = (v: unknown): boolean => v === undefined || isFiniteNum(v);
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const lerpAngle = (a: number, b: number, t: number): number => a + wrapAngleRad(b - a) * t;
const isSlideJointName = (name: string): boolean => name.startsWith('susp_') || name.includes('_slide');

export function validateJointAnglesArray(angles: readonly number[] | undefined): 'empty' | 'valid' | 'invalid' {
  if (!angles || angles.length === 0) return 'empty';
  if (angles.length > MAX_JOINT_ANGLES_PER_ROBOT) return 'invalid';
  for (let i = 0; i < angles.length; i++) if (!isFiniteNum(angles[i])) return 'invalid';
  return 'valid';
}

export function areOresValid(ores: readonly OrePoseStateProto[] | undefined): boolean {
  if (!ores) return true;
  if (ores.length > MAX_ORES_PER_WORLD_FRAME) return false;
  return ores.every(
    (o) =>
      o && typeof o === 'object' &&
      (!o.position || (isOptFinite(o.position.x) && isOptFinite(o.position.y) && isOptFinite(o.position.z))) &&
      (!o.orientation || (isOptFinite(o.orientation.x) && isOptFinite(o.orientation.y) && isOptFinite(o.orientation.z) && isOptFinite(o.orientation.w)))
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
  joints?: { gimbalYaw?: { joint?: string; axisMj?: readonly [number, number, number] } };
  kinematics?: { fold?: { pitchJoint: string; followerJoint: string } };
}): RobotJointLayoutSpec {
  const slideJoints = manifest.syncJoints.filter(isSlideJointName);
  const fold = manifest.kinematics?.fold;
  const yaw = manifest.joints?.gimbalYaw;
  const axisZ = yaw?.axisMj?.[2] ?? 1;
  const gimbalYawJoint = yaw?.joint && Math.abs(axisZ) > 0.5
    ? { name: yaw.joint, sign: (axisZ < 0 ? -1 : 1) as 1 | -1 }
    : undefined;
  return {
    profileId: manifest.profileId,
    syncJoints: [...manifest.syncJoints],
    ...(gimbalYawJoint ? { gimbalYawJoint } : {}),
    ...(fold ? { foldFollower: { pitchJoint: fold.pitchJoint, followerJoint: fold.followerJoint, scale: -1 } } : {}),
    ...(slideJoints.length > 0 ? { slideJoints } : {}),
  };
}

export function jointToWorldYaw(
  spec: RobotJointLayoutSpec | undefined,
  orientation: QuatTuple,
  joints: Readonly<Record<string, number>>,
): number | undefined {
  const g = spec?.gimbalYawJoint;
  if (!g) return undefined;
  const rel = joints[g.name];
  return isFiniteNum(rel) ? wrapAngleRad(yawFromQuat(orientation) + g.sign * rel) : undefined;
}

export function applyWorldYawJoint(
  spec: RobotJointLayoutSpec | undefined,
  orientation: QuatTuple,
  joints: Record<string, number>,
  worldYawRad: number | undefined,
): void {
  const g = spec?.gimbalYawJoint;
  if (!g || !isFiniteNum(worldYawRad)) return;
  joints[g.name] = wrapAngleRad(g.sign * (worldYawRad - yawFromQuat(orientation)));
}

export function applyFoldFollower(spec: RobotJointLayoutSpec | undefined, joints: Record<string, number>): void {
  if (!spec?.foldFollower) return;
  const pitchVal = joints[spec.foldFollower.pitchJoint];
  if (isFiniteNum(pitchVal)) joints[spec.foldFollower.followerJoint] = (spec.foldFollower.scale ?? -1) * pitchVal;
}

export function decodeJointArrayWithSpec(
  profileId: string,
  spec: RobotJointLayoutSpec | undefined,
  angles: readonly number[] | undefined,
  fallbackYawRad = 0,
  fallbackPitchRad = 0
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
  joints: Readonly<Record<string, number>> = {}
): number[] {
  const yaw = Number.isFinite(gimbalWorldYawRad) ? gimbalWorldYawRad : 0;
  const pitch = Number.isFinite(gimbalPitchRad) ? gimbalPitchRad : 0;
  const keys = spec ? spec.syncJoints : Object.keys(joints).sort();
  return [yaw, pitch, ...keys.map((k) => (isFiniteNum(joints[k]) ? joints[k] : 0))];
}

type JointEncoder = (profileId: string, yaw: number, pitch: number, joints?: Readonly<Record<string, number>>) => number[];

export function packLocalClientFrame(input: LocalRobotPoseInput, encodeJoints: JointEncoder): ClientFrameMsg {
  const joints = (input.includeJoints ?? true)
    ? encodeJoints(input.profileId, input.gimbalWorldYawRad ?? 0, input.gimbalPitchRad ?? 0, input.joints)
    : undefined;
  return {
    clientTick: input.clientTick >>> 0,
    packedRobot: encodePackedRobotPose(toPackedPose(input)),
    ...(joints ? { joints } : {}),
    ...(input.ores?.length ? { ores: input.ores } : {}),
  };
}

export function packWorldFrame(input: BuildWorldFrameInput, nowMs: number, encodeJoints: JointEncoder): WorldFrameMsg {
  const joints: JointFrameMsg[] = (input.includeJoints ?? true)
    ? input.robots.map((r) => ({
        robotId: r.robotId,
        angles: encodeJoints(r.profileId, r.gimbalWorldYawRad ?? 0, r.gimbalPitchRad ?? 0, r.joints),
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
  yawJointWorldRad?: number,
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
    prevGimbalPitchRad: gimbalPitch,
    currGimbalPitchRad: gimbalPitch,
    prevJoints: { ...joints },
    currJoints: { ...joints },
    ...(yawJointWorldRad !== undefined ? { prevYawJointWorldRad: yawJointWorldRad, currYawJointWorldRad: yawJointWorldRad } : {}),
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
  staleThresholdMs: number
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

  let gimbalYaw = track.currGimbalYawRad;
  let gimbalPitch = track.currGimbalPitchRad;
  const joints: Record<string, number> = {};

  if (track.hasPrevJoints) {
    const jDtMs = clamp(track.jointIntervalMs, MIN_JOINT_INTERVAL_MS, MAX_JOINT_INTERVAL_MS);
    const jt = clamp(Math.max(0, safeNowMs - track.jointReceivedMs) / jDtMs, 0, 1);
    gimbalYaw = lerpAngle(track.prevGimbalYawRad, track.currGimbalYawRad, jt);
    gimbalPitch = lerp(track.prevGimbalPitchRad, track.currGimbalPitchRad, jt);
    for (const [name, targetVal] of Object.entries(track.currJoints)) {
      const prevVal = track.prevJoints[name];
      const linear = spec?.slideJoints?.includes(name) || isSlideJointName(name);
      joints[name] = isFiniteNum(prevVal) ? (linear ? lerp(prevVal, targetVal, jt) : lerpAngle(prevVal, targetVal, jt)) : targetVal;
    }
    if (isFiniteNum(track.currYawJointWorldRad)) {
      const prevWorld = isFiniteNum(track.prevYawJointWorldRad) ? track.prevYawJointWorldRad : track.currYawJointWorldRad;
      applyWorldYawJoint(spec, orientation, joints, lerpAngle(prevWorld, track.currYawJointWorldRad, jt));
    }
    applyFoldFollower(spec, joints);
  } else {
    Object.assign(joints, track.currJoints);
    applyWorldYawJoint(spec, orientation, joints, track.currYawJointWorldRad);
  }

  return formatTrackPose(track, position, orientation, gimbalYaw, gimbalPitch, joints, ageMs, extrapolationMs, staleThresholdMs);
}

import type { QuatTuple, Vec3Tuple } from '@/contracts';
import { clamp, mulQuat, normalizeQuat, quatFromAxisAngle, wrapAngleRad } from '@/sim/math3d';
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
export const DEFAULT_STALE_THRESHOLD_MS = 1000;

const Z_AXIS: Vec3Tuple = { x: 0, y: 0, z: 1 };

export type RemoteSyncSource = 'webrtc';

export interface RobotJointLayoutSpec {
  profileId: string;
  syncJoints: readonly string[];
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
  source: RemoteSyncSource;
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
  source: RemoteSyncSource;
}

export interface RemoteRobotSyncSnapshotEntry extends Omit<NormalizedRobotMotionTarget, 'angularVelocity'> {
  profileId: string;
  angularVelocityZ: number;
  /** Relative times are portable between hosts whose wall clocks are not synchronized. */
  history?: {
    ageMs: number;
    intervalMs: number;
    previous?: PackedRobotPose;
    recoveryRemainingMs?: number;
    jointAgeMs: number;
    jointIntervalMs: number;
    previousJoints?: Record<string, number>;
    previousGimbalYawRad: number;
    previousGimbalPitchRad: number;
    lastClientTick: number;
  };
}

export interface WorldFrameIngestResult {
  accepted: boolean;
  robots: NormalizedRemoteRobotPose[];
  reason?: string;
}

export interface RobotTrackState {
  robotId: number;
  profileId: string;
  source: RemoteSyncSource;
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
  hasPrevJoints: boolean;
  jointReceivedMs: number;
  jointIntervalMs: number;
}

export const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isOptFinite = (v: unknown): boolean => v === undefined || isFiniteNum(v);
const isFiniteVec3 = (v: { x?: number; y?: number; z?: number } | undefined): boolean =>
  Boolean(v && isFiniteNum(v.x) && isFiniteNum(v.y) && isFiniteNum(v.z));
const isFiniteQuat = (q: { x?: number; y?: number; z?: number; w?: number } | undefined): boolean =>
  Boolean(q && isFiniteNum(q.x) && isFiniteNum(q.y) && isFiniteNum(q.z) && isFiniteNum(q.w));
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
  kinematics?: { fold?: { pitchJoint: string; followerJoint: string } };
}): RobotJointLayoutSpec {
  const slideJoints = manifest.syncJoints.filter(isSlideJointName);
  const fold = manifest.kinematics?.fold;
  return {
    profileId: manifest.profileId,
    syncJoints: [...manifest.syncJoints],
    ...(fold ? { foldFollower: { pitchJoint: fold.pitchJoint, followerJoint: fold.followerJoint, scale: -1 } } : {}),
    ...(slideJoints.length > 0 ? { slideJoints } : {}),
  };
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
    profileId: input.profileId,
    ...(joints ? { joints } : {}),
    ...(input.ores?.length ? { ores: input.ores } : {}),
  };
}

export function packWorldFrame(input: BuildWorldFrameInput, nowMs: number, encodeJoints: JointEncoder): WorldFrameMsg {
  const joints: JointFrameMsg[] = (input.includeJoints ?? true)
    ? input.robots.map((r) => ({
        robotId: r.robotId,
        profileId: r.profileId,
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

export function sanitizeSnapshotEntry(
  e: RemoteRobotSyncSnapshotEntry | undefined,
  defaultProfileId: string,
  getSpec: (profileId: string) => RobotJointLayoutSpec | undefined
): { profileId: string; pose: PackedRobotPose; joints: Record<string, number>; yaw: number; pitch: number } | null {
  if (
    !e || !Number.isInteger(e.robotId) || e.robotId < 1 || e.robotId > 255 ||
    !isFiniteVec3(e.position) || !isFiniteQuat(e.orientation) || !isFiniteVec3(e.linearVelocity) ||
    !isFiniteNum(e.angularVelocityZ) || !isFiniteNum(e.gimbalWorldYawRad) || !isFiniteNum(e.gimbalPitchRad)
  ) return null;

  const joints: Record<string, number> = {};
  if (e.joints && typeof e.joints === 'object') {
    let count = 0;
    for (const [k, v] of Object.entries(e.joints)) {
      if (count >= MAX_JOINT_ANGLES_PER_ROBOT) break;
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      if (isFiniteNum(v)) {
        joints[k] = v;
        count++;
      }
    }
  }
  const profileId = e.profileId || defaultProfileId;
  applyFoldFollower(getSpec(profileId), joints);
  return {
    profileId,
    pose: {
      robotId: e.robotId,
      flags: 0,
      position: { ...e.position },
      orientation: normalizeQuat(e.orientation),
      linearVelocity: { ...e.linearVelocity },
      angularVelocityZ: e.angularVelocityZ,
    },
    joints,
    yaw: e.gimbalWorldYawRad,
    pitch: e.gimbalPitchRad,
  };
}

export function createTrackState(
  pose: PackedRobotPose,
  profileId: string,
  source: RemoteSyncSource,
  peerId: string | undefined,
  serverTimeUs: number,
  receivedMs: number,
  lastClientTick: number,
  gimbalYaw: number,
  gimbalPitch: number,
  joints: Record<string, number>,
): RobotTrackState {
  return {
    robotId: pose.robotId,
    profileId,
    source,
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
    source: track.source,
    peerId: track.peerId,
  };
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
  const deltaYaw = track.currPose.angularVelocityZ * extraSec;
  const orientation =
    Math.abs(deltaYaw) > 1e-6 ? normalizeQuat(mulQuat(quatFromAxisAngle(Z_AXIS, deltaYaw), baseRot)) : baseRot;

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
    applyFoldFollower(spec, joints);
  } else {
    Object.assign(joints, track.currJoints);
  }

  return formatTrackPose(track, position, orientation, gimbalYaw, gimbalPitch, joints, ageMs, extrapolationMs, staleThresholdMs);
}

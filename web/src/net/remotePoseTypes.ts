import type { QuatTuple, Vec3Tuple } from '@/contracts';
import type { OrePoseStateProto, PackedRobotPose } from './ProtoCodec';

export interface WorldStabilizedJointSpec {
  name: string;
  parentJoint?: string;
  sign: 1 | -1;
}

export interface RobotJointLayoutSpec {
  profileId: string;
  syncJoints: readonly string[];
  /** Topologically ordered parent-to-child joints stabilized in world yaw space. */
  worldStabilizedJoints?: readonly WorldStabilizedJointSpec[];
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
  gimbalYawVelRadS: number;
  prevGimbalPitchRad: number;
  currGimbalPitchRad: number;
  gimbalPitchVelRadS: number;
  prevJoints: Record<string, number>;
  currJoints: Record<string, number>;
  jointVelocities: Record<string, number>;
  prevWorldYaws: Record<string, number>;
  currWorldYaws: Record<string, number>;
  worldYawVels: Record<string, number>;
  hasPrevJoints: boolean;
  jointReceivedMs: number;
  jointIntervalMs: number;
}

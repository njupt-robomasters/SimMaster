import {
  PACKED_ROBOT_POSE_BYTES, decodePackedRobotPose, decodePackedRobotPoseList,
  type ClientFrameMsg, type JointFrameMsg, type PackedRobotPose, type WorldFrameMsg,
} from '../ProtoCodec';
import {
  MAX_ROBOTS_PER_WORLD_FRAME, areOresValid, isFiniteNum, validatePackedJointBytes, validateWorldFrameHeader,
} from '../remotePosePacking';

interface WorldFrameData {
  serverTimeUs: number;
  jointByRobotId: Map<number, JointFrameMsg>;
  poisoned: Set<number>;
  decodedPoses: PackedRobotPose[];
}

/** Reject stale frames before unpacking poses. One malformed joint payload invalidates only its robot. */
export function decodeWorldFrame(
  world: WorldFrameMsg,
  localReceiveMs: number,
  prevServerTimeUs = 0,
): WorldFrameData | { reason: string } {
  const headerErr = validateWorldFrameHeader(world, localReceiveMs);
  if (headerErr) return { reason: headerErr };

  const serverTimeUs = typeof world.serverTimeUs === 'number' ? world.serverTimeUs : 0;
  if (serverTimeUs > 0 && prevServerTimeUs > 0 && serverTimeUs <= prevServerTimeUs) {
    return { reason: 'STALE_OR_DUPLICATE_WORLD_FRAME' };
  }

  const jointByRobotId = new Map<number, JointFrameMsg>();
  const poisoned = new Set<number>();
  for (const jf of world.joints ?? []) {
    const rid = jf?.robotId;
    if (typeof rid !== 'number' || !Number.isInteger(rid) || rid < 1 || rid > 255) continue;
    if (validatePackedJointBytes(jf.packedAngles) === 'invalid') {
      poisoned.add(rid);
      jointByRobotId.delete(rid);
    } else {
      jointByRobotId.set(rid, jf);
    }
  }

  let decodedPoses: PackedRobotPose[];
  try {
    decodedPoses = decodePackedRobotPoseList(world.packedRobots, { maxPoses: MAX_ROBOTS_PER_WORLD_FRAME });
  } catch {
    return { reason: 'MALFORMED_PACKED_ROBOTS' };
  }
  return { serverTimeUs, jointByRobotId, poisoned, decodedPoses };
}

export function decodeClientPose(client: ClientFrameMsg, localReceiveMs: number): PackedRobotPose | null {
  if (!client || typeof client !== 'object' || !isFiniteNum(localReceiveMs)) return null;
  if (!client.packedRobot || client.packedRobot.byteLength !== PACKED_ROBOT_POSE_BYTES) return null;
  if (client.clientTick !== undefined && (!Number.isSafeInteger(client.clientTick) || client.clientTick < 0)) return null;
  if (validatePackedJointBytes(client.packedJoints) === 'invalid' || !areOresValid(client.ores)) return null;

  let pose: PackedRobotPose;
  try {
    pose = decodePackedRobotPose(client.packedRobot, 0);
  } catch {
    return null;
  }
  if (pose.robotId < 1 || pose.robotId > 255) return null;
  return pose;
}

import { clamp } from '@/sim/math3d';
import {
  createTrackState, isFiniteNum, sanitizeSnapshotEntry,
  MIN_POSE_INTERVAL_MS, MAX_POSE_INTERVAL_MS, MIN_JOINT_INTERVAL_MS, MAX_JOINT_INTERVAL_MS,
  type RemoteRobotSyncSnapshotEntry, type RemoteSyncSource, type RobotJointLayoutSpec, type RobotTrackState,
} from '../remotePosePacking';

/** Keep the endpoints and elapsed time of in-flight curves when an authority changes. */
export function captureRemoteTrack(track: RobotTrackState, nowMs: number): RemoteRobotSyncSnapshotEntry {
  const previous = track.prevPose;
  return {
    robotId: track.robotId, profileId: track.profileId,
    position: { ...track.currPose.position }, orientation: { ...track.currPose.orientation },
    linearVelocity: { ...track.currPose.linearVelocity }, angularVelocityZ: track.currPose.angularVelocityZ,
    gimbalWorldYawRad: track.currGimbalYawRad, gimbalPitchRad: track.currGimbalPitchRad,
    joints: { ...track.currJoints },
    history: {
      ageMs: Math.max(0, nowMs - track.poseReceivedMs), intervalMs: track.poseIntervalMs,
      recoveryRemainingMs: track.recoveryUntilMs && track.recoveryUntilMs > nowMs
        ? track.recoveryUntilMs - nowMs : undefined,
      previous: track.hasPrevPose ? {
        ...previous, position: { ...previous.position }, orientation: { ...previous.orientation },
        linearVelocity: { ...previous.linearVelocity },
      } : undefined,
      jointAgeMs: Math.max(0, nowMs - track.jointReceivedMs), jointIntervalMs: track.jointIntervalMs,
      previousJoints: track.hasPrevJoints ? { ...track.prevJoints } : undefined,
      previousGimbalYawRad: track.prevGimbalYawRad, previousGimbalPitchRad: track.prevGimbalPitchRad,
      lastClientTick: track.lastClientTick,
    },
  };
}

export function restoreRemoteTrack(
  entry: RemoteRobotSyncSnapshotEntry, source: RemoteSyncSource, peerId: string | undefined,
  nowMs: number, defaultProfileId: string, getSpec: (id: string) => RobotJointLayoutSpec | undefined,
): RobotTrackState | null {
  const clean = sanitizeSnapshotEntry(entry, defaultProfileId, getSpec);
  if (!clean) return null;
  const track = createTrackState(clean.pose, clean.profileId, source, peerId, Math.round(nowMs * 1000),
    nowMs, 0, clean.yaw, clean.pitch, clean.joints);
  const history = entry.history;
  if (!history) return track;
  if (isFiniteNum(history.ageMs)) track.poseReceivedMs -= Math.max(0, history.ageMs);
  if (isFiniteNum(history.jointAgeMs)) track.jointReceivedMs -= Math.max(0, history.jointAgeMs);
  if (isFiniteNum(history.intervalMs)) track.poseIntervalMs = clamp(history.intervalMs, MIN_POSE_INTERVAL_MS, MAX_POSE_INTERVAL_MS);
  if (isFiniteNum(history.recoveryRemainingMs) && history.recoveryRemainingMs > 0) {
    track.recoveryUntilMs = nowMs + Math.min(history.recoveryRemainingMs, MAX_POSE_INTERVAL_MS);
  }
  if (isFiniteNum(history.jointIntervalMs)) track.jointIntervalMs = clamp(history.jointIntervalMs, MIN_JOINT_INTERVAL_MS, MAX_JOINT_INTERVAL_MS);
  if (Number.isSafeInteger(history.lastClientTick) && history.lastClientTick > 0) track.lastClientTick = history.lastClientTick;
  const prior = sanitizeSnapshotEntry({
    ...(history.previous ?? clean.pose), profileId: clean.profileId,
    gimbalWorldYawRad: history.previousGimbalYawRad, gimbalPitchRad: history.previousGimbalPitchRad,
    joints: history.previousJoints ?? {},
  }, defaultProfileId, getSpec);
  if (!prior || prior.pose.robotId !== track.robotId) return track;
  if (history.previous) {
    track.prevPose = prior.pose;
    track.hasPrevPose = true;
  }
  if (history.previousJoints) {
    track.prevJoints = prior.joints;
    track.prevGimbalYawRad = prior.yaw;
    track.prevGimbalPitchRad = prior.pitch;
    track.hasPrevJoints = true;
  }
  return track;
}

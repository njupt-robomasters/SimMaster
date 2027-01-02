import type { QuatTuple } from '@/contracts';
import { clamp, wrapAngleRad, yawFromQuat } from '@/sim/math3d';
import type {
  DecodedJointPayload,
  NormalizedRemoteRobotPose,
  RobotJointLayoutSpec,
  RobotTrackState,
  WorldStabilizedJointSpec,
} from '../remotePoseTypes';

export const MAX_ANGULAR_JOINT_VEL_RAD_S = 80;
export const MAX_GIMBAL_VEL_RAD_S = 25;
export const MAX_SLIDE_JOINT_VEL_MPS = 5;
export const MAX_JOINT_VEL_GAP_MS = 500;

const isFiniteNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const lerpAngle = (a: number, b: number, t: number): number => a + wrapAngleRad(b - a) * t;
export const isSlideJointName = (name: string): boolean => name.startsWith('susp_') || name.includes('_slide');

function smoothVelocity(prevVel: number | undefined, rawVel: number, hasPrev: boolean): number {
  if (!hasPrev || !isFiniteNum(prevVel) || prevVel === 0) return rawVel;
  if (Math.abs(rawVel) < 1e-4 || prevVel * rawVel <= 0) return rawVel;
  return prevVel * 0.65 + rawVel * 0.35;
}

export function isSlideJoint(spec: RobotJointLayoutSpec | undefined, name: string): boolean {
  return Boolean(spec?.slideJoints?.includes(name) || isSlideJointName(name));
}

/** Orders world-stabilized joint descriptors parent-before-child. */
export function topoSortWorldStabilizedJoints(
  entries: readonly WorldStabilizedJointSpec[] | undefined,
): WorldStabilizedJointSpec[] {
  if (!entries || entries.length === 0) return [];
  const byName = new Map<string, WorldStabilizedJointSpec>();
  for (const e of entries) {
    if (!byName.has(e.name)) {
      byName.set(e.name, { name: e.name, ...(e.parentJoint ? { parentJoint: e.parentJoint } : {}), sign: e.sign });
    }
  }
  const ordered: WorldStabilizedJointSpec[] = [];
  const state = new Map<string, 1 | 2>();
  const visit = (spec: WorldStabilizedJointSpec): void => {
    const s = state.get(spec.name);
    if (s === 1 || s === 2) return;
    state.set(spec.name, 1);
    if (spec.parentJoint) {
      const parentSpec = byName.get(spec.parentJoint);
      if (parentSpec) visit(parentSpec);
    }
    state.set(spec.name, 2);
    ordered.push(spec);
  };
  for (const spec of byName.values()) visit(spec);
  return ordered;
}

/** Computes cumulative world yaw per stabilized joint in parent-to-child order. */
export function jointsToWorldYaws(
  spec: RobotJointLayoutSpec | undefined,
  orientation: QuatTuple,
  joints: Readonly<Record<string, number>>,
): Record<string, number> {
  const list = spec?.worldStabilizedJoints;
  if (!list || list.length === 0) return {};
  const chassisYaw = yawFromQuat(orientation);
  const worldYaws: Record<string, number> = {};
  for (const entry of list) {
    const rel = joints[entry.name];
    if (!isFiniteNum(rel)) continue;
    const parentWorld = !entry.parentJoint
      ? chassisYaw
      : isFiniteNum(worldYaws[entry.parentJoint])
        ? worldYaws[entry.parentJoint]
        : wrapAngleRad(chassisYaw + (isFiniteNum(joints[entry.parentJoint]) ? joints[entry.parentJoint] : 0));
    worldYaws[entry.name] = wrapAngleRad(parentWorld + entry.sign * rel);
  }
  return worldYaws;
}

/** Solves relative joint angles for every stabilized joint against live chassis orientation and solved parents. */
export function applyWorldYawJoints(
  spec: RobotJointLayoutSpec | undefined,
  orientation: QuatTuple,
  joints: Record<string, number>,
  worldYaws: Readonly<Record<string, number>>,
): void {
  const list = spec?.worldStabilizedJoints;
  if (!list || list.length === 0) return;
  const chassisYaw = yawFromQuat(orientation);
  const solved: Record<string, number> = {};
  for (const entry of list) {
    const targetWorld = worldYaws[entry.name];
    if (!isFiniteNum(targetWorld)) continue;
    const parentWorld = !entry.parentJoint
      ? chassisYaw
      : isFiniteNum(solved[entry.parentJoint])
        ? solved[entry.parentJoint]
        : wrapAngleRad(chassisYaw + (isFiniteNum(joints[entry.parentJoint]) ? joints[entry.parentJoint] : 0));
    joints[entry.name] = wrapAngleRad(entry.sign * (targetWorld - parentWorld));
    solved[entry.name] = targetWorld;
  }
}

export function applyFoldFollower(spec: RobotJointLayoutSpec | undefined, joints: Record<string, number>): void {
  if (!spec?.foldFollower) return;
  const pitchVal = joints[spec.foldFollower.pitchJoint];
  if (isFiniteNum(pitchVal)) joints[spec.foldFollower.followerJoint] = (spec.foldFollower.scale ?? -1) * pitchVal;
}

export function clearTrackJointVelocities(track: RobotTrackState): void {
  track.gimbalYawVelRadS = 0;
  track.gimbalPitchVelRadS = 0;
  track.jointVelocities = {};
  track.worldYawVels = {};
}

export function updateTrackJointState(
  track: RobotTrackState,
  spec: RobotJointLayoutSpec | undefined,
  decoded: DecodedJointPayload,
  displayed: NormalizedRemoteRobotPose,
  localReceiveMs: number,
  teleported: boolean,
  intervals: { defaultMs: number; minMs: number; maxMs: number; maxExtrapMs: number },
): void {
  const hasExisting = Object.keys(track.currJoints).length > 0;
  const blend = hasExisting && !teleported;
  const hadPrevJoints = track.hasPrevJoints;
  const jDeltaMs = localReceiveMs - track.jointReceivedMs;

  const oldCurrYaw = track.currGimbalYawRad;
  const oldCurrPitch = track.currGimbalPitchRad;
  const oldCurrJoints = track.currJoints;
  const oldCurrWorldYaws = track.currWorldYaws;

  const displayedWorldYaws = blend ? jointsToWorldYaws(spec, displayed.orientation, displayed.joints) : {};
  const currWorldYaws = jointsToWorldYaws(spec, track.currPose.orientation, decoded.joints);

  if (!blend || jDeltaMs >= MAX_JOINT_VEL_GAP_MS) {
    clearTrackJointVelocities(track);
  } else if (jDeltaMs > 1) {
    const dtSec = Math.max(jDeltaMs, intervals.minMs) / 1000;
    const gapScale = jDeltaMs <= intervals.maxMs
      ? 1
      : clamp(1 - (jDeltaMs - intervals.maxMs) / (MAX_JOINT_VEL_GAP_MS - intervals.maxMs), 0, 1);
    const useSmooth = hadPrevJoints && gapScale === 1;
    const rawGimbalYawVel = clamp(
      (wrapAngleRad(decoded.gimbalWorldYawRad - oldCurrYaw) / dtSec) * gapScale,
      -MAX_GIMBAL_VEL_RAD_S,
      MAX_GIMBAL_VEL_RAD_S,
    );
    track.gimbalYawVelRadS = smoothVelocity(track.gimbalYawVelRadS, rawGimbalYawVel, useSmooth);
    const rawGimbalPitchVel = clamp(
      ((decoded.gimbalPitchRad - oldCurrPitch) / dtSec) * gapScale,
      -MAX_GIMBAL_VEL_RAD_S,
      MAX_GIMBAL_VEL_RAD_S,
    );
    track.gimbalPitchVelRadS = smoothVelocity(track.gimbalPitchVelRadS, rawGimbalPitchVel, useSmooth);

    const nextVels: Record<string, number> = {};
    for (const [name, currVal] of Object.entries(decoded.joints)) {
      const prevVal = oldCurrJoints[name];
      if (!isFiniteNum(prevVal)) {
        nextVels[name] = 0;
        continue;
      }
      const linear = isSlideJoint(spec, name);
      const delta = linear ? currVal - prevVal : wrapAngleRad(currVal - prevVal);
      const limit = linear ? MAX_SLIDE_JOINT_VEL_MPS : MAX_ANGULAR_JOINT_VEL_RAD_S;
      const rawVel = clamp((delta / dtSec) * gapScale, -limit, limit);
      nextVels[name] = smoothVelocity(track.jointVelocities[name], rawVel, useSmooth);
    }
    track.jointVelocities = nextVels;

    const nextWorldVels: Record<string, number> = {};
    for (const [name, currW] of Object.entries(currWorldYaws)) {
      const prevW = oldCurrWorldYaws[name];
      if (!isFiniteNum(prevW)) {
        nextWorldVels[name] = 0;
        continue;
      }
      const rawWorldVel = clamp((wrapAngleRad(currW - prevW) / dtSec) * gapScale, -MAX_GIMBAL_VEL_RAD_S, MAX_GIMBAL_VEL_RAD_S);
      nextWorldVels[name] = smoothVelocity(track.worldYawVels[name], rawWorldVel, useSmooth);
    }
    track.worldYawVels = nextWorldVels;
  }

  track.prevGimbalYawRad = blend ? displayed.gimbalWorldYawRad : decoded.gimbalWorldYawRad;
  track.currGimbalYawRad = decoded.gimbalWorldYawRad;
  track.prevGimbalPitchRad = blend ? displayed.gimbalPitchRad : decoded.gimbalPitchRad;
  track.currGimbalPitchRad = decoded.gimbalPitchRad;
  track.prevJoints = blend ? { ...displayed.joints } : { ...decoded.joints };
  track.currJoints = { ...decoded.joints };

  const prevWorldYaws: Record<string, number> = {};
  for (const [name, currW] of Object.entries(currWorldYaws)) {
    prevWorldYaws[name] = blend && isFiniteNum(displayedWorldYaws[name]) ? displayedWorldYaws[name] : currW;
  }
  track.prevWorldYaws = prevWorldYaws;
  track.currWorldYaws = currWorldYaws;
  track.hasPrevJoints = blend;
  if (blend && jDeltaMs > 1) {
    const prevDt = clamp(track.jointIntervalMs, intervals.minMs, intervals.maxMs);
    const prevExtraMs = hadPrevJoints ? clamp(jDeltaMs - prevDt, 0, intervals.maxExtrapMs) : 0;
    const uncoveredMs = clamp(jDeltaMs - prevExtraMs, intervals.minMs, intervals.maxMs);
    track.jointIntervalMs = !hadPrevJoints || uncoveredMs > prevDt
      ? uncoveredMs
      : clamp(prevDt * 0.75 + uncoveredMs * 0.25, intervals.minMs, intervals.maxMs);
  } else if (!blend) {
    track.jointIntervalMs = intervals.defaultMs;
  }
  track.jointReceivedMs = localReceiveMs;
}

export function sampleTrackJoints(
  track: RobotTrackState,
  spec: RobotJointLayoutSpec | undefined,
  orientation: QuatTuple,
  safeNowMs: number,
  maxExtrapolationMs: number,
  intervals: { minMs: number; maxMs: number },
): { gimbalYaw: number; gimbalPitch: number; joints: Record<string, number> } {
  let gimbalYaw = track.currGimbalYawRad;
  let gimbalPitch = track.currGimbalPitchRad;
  const joints: Record<string, number> = {};

  if (!track.hasPrevJoints) {
    Object.assign(joints, track.currJoints);
    applyWorldYawJoints(spec, orientation, joints, track.currWorldYaws);
    applyFoldFollower(spec, joints);
    return { gimbalYaw, gimbalPitch, joints };
  }

  const ageJointMs = Math.max(0, safeNowMs - track.jointReceivedMs);
  const jDtMs = clamp(track.jointIntervalMs, intervals.minMs, intervals.maxMs);
  const jt = clamp(ageJointMs / jDtMs, 0, 1);
  const jExtraSec = clamp(ageJointMs - jDtMs, 0, maxExtrapolationMs) / 1000;

  gimbalYaw = jExtraSec > 0
    ? wrapAngleRad(track.currGimbalYawRad + track.gimbalYawVelRadS * jExtraSec)
    : lerpAngle(track.prevGimbalYawRad, track.currGimbalYawRad, jt);
  gimbalPitch = jExtraSec > 0
    ? clamp(track.currGimbalPitchRad + track.gimbalPitchVelRadS * jExtraSec, -Math.PI / 2, Math.PI / 2)
    : lerp(track.prevGimbalPitchRad, track.currGimbalPitchRad, jt);

  for (const [name, targetVal] of Object.entries(track.currJoints)) {
    const linear = isSlideJoint(spec, name);
    if (jExtraSec > 0) {
      const vel = isFiniteNum(track.jointVelocities[name]) ? track.jointVelocities[name] : 0;
      joints[name] = linear ? targetVal + vel * jExtraSec : wrapAngleRad(targetVal + vel * jExtraSec);
    } else {
      const prevVal = track.prevJoints[name];
      joints[name] = isFiniteNum(prevVal)
        ? (linear ? lerp(prevVal, targetVal, jt) : lerpAngle(prevVal, targetVal, jt))
        : targetVal;
    }
  }

  const stabilized = spec?.worldStabilizedJoints;
  if (stabilized && stabilized.length > 0) {
    const predictedWorldYaws: Record<string, number> = {};
    for (const entry of stabilized) {
      const currW = track.currWorldYaws[entry.name];
      if (!isFiniteNum(currW)) continue;
      if (jExtraSec > 0) {
        const velW = isFiniteNum(track.worldYawVels[entry.name]) ? track.worldYawVels[entry.name] : 0;
        predictedWorldYaws[entry.name] = wrapAngleRad(currW + velW * jExtraSec);
      } else {
        const prevW = isFiniteNum(track.prevWorldYaws[entry.name]) ? track.prevWorldYaws[entry.name] : currW;
        predictedWorldYaws[entry.name] = lerpAngle(prevW, currW, jt);
      }
    }
    applyWorldYawJoints(spec, orientation, joints, predictedWorldYaws);
  }
  applyFoldFollower(spec, joints);
  return { gimbalYaw, gimbalPitch, joints };
}

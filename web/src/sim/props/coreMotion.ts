import { CORE_POSE_HOME, CORE_RADIANS, solveCoreIk, type CorePose6 } from '../coreIk';
import { clamp } from '../math3d';

export interface CoreSideState {
  team: 0 | 1;
  pose: CorePose6;
  goal: CorePose6;
  destination: CorePose6; // deg: [turn, shoulder, elbow, wrist, transfer(yaw), spin]
  turnDeg: number;
  shoulderDeg: number;
  elbowDeg: number;
  wristDeg: number;
  yawDeg: number; // transfer
  spinDeg: number;
  liftMm: number;
  pitchDeg: number;
  rollDeg: number;
  residualMm: number;
  manualTracksMask: number; // bit0=lift, bit1=pitch, bit2=roll
  manualPose: boolean;
  directJointsOverride: boolean;
  level: number; // 0 = idle, 1..4 = active demo difficulty
  stage: number;
  targetDeg: number;
  pauseAt: number;
  elapsed: number;
}

export function createCoreSide(team: 0 | 1): CoreSideState {
  return {
    team,
    pose: [...CORE_POSE_HOME],
    goal: [...CORE_POSE_HOME],
    destination: [0, 0, 0, 0, 0, 0],
    turnDeg: 0,
    shoulderDeg: 0,
    elbowDeg: 0,
    wristDeg: 0,
    yawDeg: 0,
    spinDeg: 0,
    liftMm: 0,
    pitchDeg: 0,
    rollDeg: 0,
    residualMm: 0,
    manualTracksMask: 0,
    manualPose: false,
    directJointsOverride: false,
    level: 0,
    stage: 0,
    targetDeg: 45,
    pauseAt: 0,
    elapsed: 0,
  };
}

function smoothCurve(t: number, begin: number, duration: number): number {
  const u = clamp((t - begin) / duration, 0, 1);
  return u * u * (3 - 2 * u);
}

export function confirmTime(level: number): number {
  return level === 1 ? 4.0 : level === 2 ? 5.2 : 8.4;
}

export function solveCoreSideIk(c: CoreSideState): void {
  const rad: CorePose6 = [0, 0, 0, 0, 0, 0];
  c.residualMm = solveCoreIk(c.pose, rad, c.team);
  c.turnDeg = rad[0] / CORE_RADIANS;
  c.shoulderDeg = rad[1] / CORE_RADIANS;
  c.elbowDeg = rad[2] / CORE_RADIANS;
  c.wristDeg = rad[3] / CORE_RADIANS;
  c.yawDeg = rad[4] / CORE_RADIANS;
  c.spinDeg = rad[5] / CORE_RADIANS;
}

export function advanceCoreSide(c: CoreSideState, dt: number): boolean {
  if (c.level === 0) return false;
  c.elapsed += dt;
  if (c.pauseAt > 0) c.elapsed = Math.min(c.elapsed, c.pauseAt);
  const t = c.elapsed + 1e-9;
  const confirm = confirmTime(c.level);
  const retract = smoothCurve(t, confirm + 1.4, 1.8);
  const reach = smoothCurve(t, 0, 1.8) * (1 - retract);

  if (!c.directJointsOverride) {
    if (!c.manualPose) {
      for (let i = 0; i < 6; ++i) {
        c.pose[i] = CORE_POSE_HOME[i] + (c.goal[i] - CORE_POSE_HOME[i]) * reach;
      }
      c.turnDeg = c.destination[0] * reach;
      c.shoulderDeg = c.destination[1] * reach;
      c.elbowDeg = c.destination[2] * reach;
      c.wristDeg = c.destination[3] * reach;
      c.yawDeg = c.destination[4] * reach;
      c.spinDeg = c.destination[5] * reach;
    } else {
      solveCoreSideIk(c);
    }

    if ((c.manualTracksMask & 1) === 0) {
      c.liftMm =
        c.level >= 2
          ? 100 * smoothCurve(t, 3.6, 1.0) * (1 - smoothCurve(t, confirm + 2.6, 0.6))
          : 0;
    }
    if ((c.manualTracksMask & 2) === 0) {
      c.pitchDeg =
        c.level >= 3
          ? 90 * smoothCurve(t, 4.8, 1.15) * (1 - smoothCurve(t, confirm + 2.0, 0.6))
          : 0;
    }
    if ((c.manualTracksMask & 4) === 0) {
      c.rollDeg =
        c.level >= 3
          ? c.targetDeg * smoothCurve(t, 6.2, 1.1) * (1 - smoothCurve(t, confirm + 1.4, 0.6))
          : 0;
    }
  }

  if (t >= confirm + 3.2) {
    Object.assign(c, createCoreSide(c.team));
    return true;
  }
  if (t >= confirm) c.stage = 8;
  else if (t < 1.8) c.stage = 1;
  else if (t < 3.4) c.stage = 2;
  else if (c.level === 1 || c.liftMm < 99.999) c.stage = 3;
  else if (c.level === 2 || c.pitchDeg < 89.999) c.stage = 4;
  else if (t < 6.2) c.stage = 5;
  else c.stage = Math.abs(c.rollDeg - c.targetDeg) <= 0.5 ? 7 : 6;
  return false;
}

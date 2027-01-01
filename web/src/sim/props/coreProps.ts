import { CORE_POSE_LOWER, CORE_POSE_UPPER } from '../coreIk';
import { clamp } from '../math3d';
import {
  advanceCoreSide,
  confirmTime,
  createCoreSide,
  solveCoreSideIk,
  type CoreSideState,
} from './coreMotion';
import { assembleCoreDemo } from './corePlanner';
import { TEAMS, teamIdx, type PropOverrides } from './propOverrides';
import type { ArenaPropTeamSide, CoreCommand, TeamPair } from './propTypes';

interface CoreProps {
  arms: TeamPair<CoreSideState>;
  difficulty: 0 | 1 | 2 | 3;
}

export function createCoreProps(): CoreProps {
  return { arms: [createCoreSide(0), createCoreSide(1)], difficulty: 0 };
}

export function resetCore(props: CoreProps, overrides: PropOverrides, team: ArenaPropTeamSide): void {
  const s = teamIdx(team);
  if (props.arms[s].level === 4) {
    const other = s === 0 ? 1 : 0;
    props.arms[other] = createCoreSide(other);
    overrides.clear(TEAMS[other], 'core');
  }
  props.arms[s] = createCoreSide(s);
}

function nextPause(arm: CoreSideState): void {
  if (arm.stage === 2) arm.pauseAt = 3.4;
  else if (arm.stage === 3 && arm.level >= 2) arm.pauseAt = 4.6;
  else if (arm.stage === 4 && arm.level >= 3) arm.pauseAt = 5.95;
  else if (arm.stage === 5) arm.pauseAt = 7.3;
  else {
    arm.pauseAt = 0;
    arm.elapsed = confirmTime(arm.level);
  }
}

function runDemo(
  props: CoreProps,
  overrides: PropOverrides,
  team: ArenaPropTeamSide,
  automatic: boolean,
  rng: () => number,
): void {
  const s = teamIdx(team);
  const current = props.arms[s];
  if (current.level !== 0) {
    if (current.pauseAt <= 0 || (!automatic && current.elapsed < current.pauseAt - 1e-6)) return;
    for (const arm of props.arms) {
      if (arm.team !== s && arm.level !== 4) continue;
      if (automatic) arm.pauseAt = 0;
      else nextPause(arm);
    }
    return;
  }

  const level = props.difficulty + 1;
  if (!assembleCoreDemo(props.arms, s, level, rng)) return;
  for (const arm of props.arms) {
    if (arm.team !== s && level !== 4) continue;
    if (!automatic) arm.pauseAt = 1.8;
    overrides.mark(TEAMS[arm.team], 'core');
  }
}

function overrideJoints(c: CoreSideState, cmd: Extract<CoreCommand, { type: 'setCoreJoints' }>): void {
  c.directJointsOverride = true;
  if (typeof cmd.turnDeg === 'number' && Number.isFinite(cmd.turnDeg)) {
    c.turnDeg = clamp(cmd.turnDeg, -180, 180);
  }
  if (cmd.joints) {
    if (typeof cmd.joints.shoulder === 'number') c.shoulderDeg = cmd.joints.shoulder;
    if (typeof cmd.joints.elbow === 'number') c.elbowDeg = cmd.joints.elbow;
    if (typeof cmd.joints.wrist === 'number') c.wristDeg = cmd.joints.wrist;
    if (typeof cmd.joints.yaw === 'number') c.yawDeg = cmd.joints.yaw;
    if (typeof cmd.joints.spin === 'number') c.spinDeg = cmd.joints.spin;
    if (typeof cmd.joints.roll === 'number') {
      c.rollDeg = cmd.joints.roll;
      c.manualTracksMask |= 4;
    }
    if (typeof cmd.joints.lift === 'number') {
      c.liftMm = cmd.joints.lift;
      c.manualTracksMask |= 1;
    }
    if (typeof cmd.joints.pitch === 'number') {
      c.pitchDeg = cmd.joints.pitch;
      c.manualTracksMask |= 2;
    }
  }
}

export function applyCoreCommand(
  props: CoreProps,
  overrides: PropOverrides,
  cmd: CoreCommand,
  rng: () => number,
): void {
  if ('difficulty' in cmd && cmd.difficulty !== undefined) {
    props.difficulty = clamp(Math.round(cmd.difficulty), 0, 3) as CoreProps['difficulty'];
  }
  if (cmd.type === 'setCoreDifficulty') return;
  if (cmd.type === 'coreStep' || cmd.type === 'coreAuto') {
    runDemo(props, overrides, cmd.team, cmd.type === 'coreAuto', rng);
    return;
  }

  const c = props.arms[teamIdx(cmd.team)];
  switch (cmd.type) {
    case 'setCoreTarget':
      c.targetDeg = Math.round(clamp(cmd.targetDeg, -90, 90) / 5) * 5;
      break;
    case 'setCorePose': {
      const idx = cmd.index;
      const clamped = clamp(cmd.value, CORE_POSE_LOWER[idx], CORE_POSE_UPPER[idx]);
      c.pose[idx] = clamped;
      c.goal[idx] = clamped;
      c.manualPose = true;
      c.directJointsOverride = false;
      solveCoreSideIk(c);
      break;
    }
    case 'setCoreJoints':
      overrideJoints(c, cmd);
      break;
  }
  if (c.level !== 0) advanceCoreSide(c, 0);
  overrides.mark(cmd.team, 'core');
}

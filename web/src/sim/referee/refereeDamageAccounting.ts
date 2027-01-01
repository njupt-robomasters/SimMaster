import type { MatchRobotDamageBreakdownSnapshot } from '@/contracts';
import {
  getTeamState,
  isInMatchStage,
  type RefereeRuntimeState,
  type RobotInternalState,
} from './refereeInternalTypes';
import { enterCombatState } from './refereeProgression';

export type RobotDamageBreakdownSnapshot = MatchRobotDamageBreakdownSnapshot;

/** Speed, heat and power violations lock equipment without deducting HP. */
export type RobotDamageSourceKind =
  | 'projectile17mm'
  | 'projectile42mm'
  | 'collision'
  | 'offline'
  | 'moduleOffline'
  | 'penalty';

const robotDamageCounters = new WeakMap<RobotInternalState, RobotDamageBreakdownSnapshot>();

function emptyCounters(): RobotDamageBreakdownSnapshot {
  return {
    projectile17mm: 0,
    projectile42mm: 0,
    collision: 0,
    moduleOffline: 0,
    penalty: 0,
    armorHit: 0,
    overspeed: 0,
    overheat: 0,
    overpower: 0,
    offline: 0,
  };
}

export function recordRobotDamageSource(
  state: RefereeRuntimeState,
  robot: RobotInternalState,
  source: RobotDamageSourceKind,
  amount: number,
): void {
  const delta = Math.round(amount);
  if (!Number.isFinite(delta) || delta <= 0) return;
  if (isInMatchStage(state)) {
    getTeamState(state, robot.team).firstDamageTime ??= state.matchElapsed;
  }
  enterCombatState(state, robot);
  let counters = robotDamageCounters.get(robot);
  if (!counters) {
    counters = emptyCounters();
    robotDamageCounters.set(robot, counters);
  }
  counters[source] += delta;
  if (source === 'projectile17mm' || source === 'projectile42mm') counters.armorHit += delta;
}

export function getRobotDamageBreakdown(robot: RobotInternalState): RobotDamageBreakdownSnapshot {
  const counters = robotDamageCounters.get(robot);
  return counters ? { ...counters } : emptyCounters();
}

export function resetRobotDamageBreakdown(robot: RobotInternalState): void {
  robotDamageCounters.delete(robot);
}

/** Restore the current life without replaying hits or moving either combat clock. */
export function restoreRobotDamageBreakdown(
  robot: RobotInternalState,
  snapshot: RobotDamageBreakdownSnapshot,
): void {
  robotDamageCounters.set(robot, { ...snapshot });
}

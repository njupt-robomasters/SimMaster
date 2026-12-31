import type { MatchRobotDamageBreakdownSnapshot } from '@/contracts';
import type { RobotInternalState } from './refereeInternalTypes';

export type RobotDamageBreakdownSnapshot = MatchRobotDamageBreakdownSnapshot;

export type RobotDamageSourceKind =
  | 'projectile17mm'
  | 'projectile42mm'
  | 'collision'
  | 'overspeed'
  | 'overheat'
  | 'overpower'
  | 'offline'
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
  robot: RobotInternalState,
  source: RobotDamageSourceKind,
  amount: number,
): void {
  if (!Number.isFinite(amount) || amount <= 0) return;
  const delta = Math.round(amount);
  if (delta <= 0) return;
  let counters = robotDamageCounters.get(robot);
  if (!counters) {
    counters = emptyCounters();
    robotDamageCounters.set(robot, counters);
  }
  counters[source] += delta;
  switch (source) {
    case 'projectile17mm':
    case 'projectile42mm':
      counters.armorHit += delta;
      break;
    case 'overspeed':
    case 'overheat':
    case 'overpower':
      counters.penalty += delta;
      break;
    case 'offline':
      counters.moduleOffline += delta;
      break;
  }
}

export function getRobotDamageBreakdown(robot: RobotInternalState): RobotDamageBreakdownSnapshot {
  const counters = robotDamageCounters.get(robot);
  return counters ? { ...counters } : emptyCounters();
}

export function resetRobotDamageBreakdown(robot: RobotInternalState): void {
  robotDamageCounters.delete(robot);
}

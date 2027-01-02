import { clamp } from '../math3d';
import { RefereeBuffKind, type InfantryAttributes } from './RuleSet2027';
import type { RobotInternalState } from './refereeInternalTypes';

const MAX_CHASSIS_POWER_LIMIT_W = 65535;

export function effectiveChassisPowerLimit(robot: RobotInternalState): number {
  const base = Math.min(MAX_CHASSIS_POWER_LIMIT_W, robot.powerLimitOverride ?? robot.chassisPowerWatts);
  const boosted =
    robot.respawnPowerBoostRemaining > 0
      ? Math.min(MAX_CHASSIS_POWER_LIMIT_W, Math.max(base, Math.min(200, base * 2)))
      : base;
  const sentry = robot.sentry;
  if (!sentry) return boosted;
  if (sentry.posture !== 3) {
    return robot.powerLimitOverride !== null
      ? boosted
      : Math.min(MAX_CHASSIS_POWER_LIMIT_W, Math.round(boosted * 0.5));
  }
  const movement = sentry.enhanced
    ? Math.max(base, 200)
    : base * (sentry.used[2] > 180 + 1e-8 ? 1.2 : 1.5);
  return Math.min(MAX_CHASSIS_POWER_LIMIT_W, Math.max(boosted, Math.round(movement)));
}

export function sentryEffects(robot: RobotInternalState) {
  let defense = 0;
  let coolingMultiplier = 1;
  let vulnerability = 0;
  const sentry = robot.sentry;
  if (sentry) {
    if (sentry.posture === 2) {
      defense = sentry.enhanced ? 1 : sentry.used[1] > 180 + 1e-8 ? 0.25 : 0.5;
    } else {
      vulnerability = 0.25;
      if (sentry.posture === 1) coolingMultiplier = sentry.used[0] > 180 + 1e-8 ? 2 : 3;
    }
  }
  return { defense, vulnerability, coolingMultiplier };
}

export function getEffectiveBuffs(robot: RobotInternalState) {
  let { defense, vulnerability, coolingMultiplier } = sentryEffects(robot);
  let coolingBonus = 0;
  for (const b of robot.buffs) {
    if (b.kind === RefereeBuffKind.Defense && b.value > defense) defense = b.value;
    if (b.kind === RefereeBuffKind.CoolingMultiplier && b.value > coolingMultiplier) {
      coolingMultiplier = b.value;
    }
    if (b.kind === RefereeBuffKind.CoolingBonus && b.value > coolingBonus) {
      coolingBonus = b.value;
    }
    if (b.kind === RefereeBuffKind.Vulnerability && b.value > vulnerability) {
      vulnerability = b.value;
    }
  }
  return { defense, coolingMultiplier, coolingBonus, vulnerability };
}

export function effectiveCoolingRate(robot: RobotInternalState): number {
  const base = robot.coolingRateOverride ?? robot.coolingPerSecond;
  const buffs = getEffectiveBuffs(robot);
  const rate = Math.max(
    base * buffs.coolingMultiplier,
    base + buffs.coolingBonus,
  );
  return robot.sentry && robot.sentry.posture !== 1 ? Math.round(rate / 3) : rate;
}

export function getAttackMultiplier(robot: RobotInternalState): number {
  let mult = 1.0;
  for (const b of robot.buffs) {
    if (b.kind === RefereeBuffKind.Attack && b.value > mult) mult = b.value;
  }
  return mult;
}

export function applyRobotAttributes(
  robot: RobotInternalState,
  attrs: InfantryAttributes,
  preserveHpRatio: boolean,
): void {
  const ratio = robot.maxHp <= 0 ? 1 : robot.hp / robot.maxHp;
  robot.maxHp = robot.maxHpOverride ?? attrs.maxHp;
  robot.heatLimit = robot.heatLimitOverride ?? attrs.heatLimit;
  robot.coolingPerSecond = robot.coolingRateOverride ?? attrs.coolingPerSecond;
  robot.chassisPowerWatts = Math.min(
    MAX_CHASSIS_POWER_LIMIT_W,
    robot.powerLimitOverride ?? attrs.chassisPowerWatts,
  );
  robot.hp = preserveHpRatio
    ? clamp(Math.round(robot.maxHp * ratio), 0, robot.maxHp)
    : Math.min(robot.hp, robot.maxHp);
}

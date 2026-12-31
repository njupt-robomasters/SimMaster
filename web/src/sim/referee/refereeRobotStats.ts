import { clamp } from '../math3d';
import { RefereeBuffKind, type InfantryAttributes } from './RuleSet2027';
import type { RobotInternalState } from './refereeInternalTypes';

export function effectiveChassisPowerLimit(robot: RobotInternalState): number {
  if (robot.customPerformanceOverride) {
    return robot.chassisPowerWatts;
  }
  return robot.respawnPowerBoostRemaining > 0
    ? Math.min(200, robot.chassisPowerWatts * 2)
    : robot.chassisPowerWatts;
}

export function getEffectiveBuffs(robot: RobotInternalState): {
  defense: number;
  coolingMultiplier: number;
  coolingBonus: number;
  vulnerability: number;
} {
  let defense = 0;
  let coolingMultiplier = 1;
  let coolingBonus = 0;
  let vulnerability = 0;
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
  if (robot.customPerformanceOverride) {
    return robot.coolingPerSecond;
  }
  const buffs = getEffectiveBuffs(robot);
  return Math.max(
    robot.coolingPerSecond * buffs.coolingMultiplier,
    robot.coolingPerSecond + buffs.coolingBonus,
  );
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
  if (robot.customPerformanceOverride) {
    return;
  }
  const ratio = robot.maxHp <= 0 ? 1 : robot.hp / robot.maxHp;
  robot.maxHp = robot.maxHpOverride ?? attrs.maxHp;
  robot.heatLimit = robot.heatLimitOverride ?? attrs.heatLimit;
  robot.coolingPerSecond = robot.coolingRateOverride ?? attrs.coolingPerSecond;
  robot.chassisPowerWatts = robot.powerLimitOverride ?? attrs.chassisPowerWatts;
  robot.hp = preserveHpRatio
    ? clamp(Math.round(robot.maxHp * ratio), 0, robot.maxHp)
    : Math.min(robot.hp, robot.maxHp);
}

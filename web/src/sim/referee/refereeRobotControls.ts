import { clamp } from '../math3d';
import type { ChassisPriority, WeaponPriority } from '../types';
import {
  getExperienceThreshold2027,
  getInfantryAttributes2027,
  getRobotBaseAttributes2027,
  isReservedAerialSeat,
  isSentryId,
  SENTRY_CARD_CUT_SECONDS,
} from './RuleSet2027';
import {
  applyRobotAttributes,
  emitRefereeEvent,
  isHeavyId,
  isInfantryId,
  isInMatchStage,
  isPracticeStage,
  isRobotAlive,
  MATCH_STAGE,
  type RefereeRuntimeState,
  type RobotInternalState,
} from './refereeInternalTypes';
import { currentHeavyAttributes, refreshHeavyAttributes } from './refereeHeavyLauncher';
import { currentSentryAttributes, initializeSentry } from './refereeSentry';
import { resetRobotDamageBreakdown } from './refereeDamageAccounting';
import { refreshFieldRewards } from './refereeProgression';
import { clearRespawnProtection, onRobotDeathState } from './refereeRespawn';
import { createRobotInternal, resolveInitialAmmoForRobot } from './refereeStateFactory';
import { clearPendingSupplies } from './refereeSupply';
import { clearRobotActivations } from './refereeZonesAndRfid';

export const CUSTOM_MAX_HP_MIN = 1;
export const CUSTOM_MAX_HP_MAX = 5000;
export const CUSTOM_POWER_LIMIT_MIN_W = 10;
export const CUSTOM_POWER_LIMIT_MAX_W = 65535;
export const CUSTOM_HEAT_LIMIT_MIN = 10;
export const CUSTOM_HEAT_LIMIT_MAX = 5000;
export const CUSTOM_COOLING_RATE_MIN = 0;
export const CUSTOM_COOLING_RATE_MAX = 2000;

function clearRefereePenalties(robot: RobotInternalState): void {
  robot.ejected = false;
  robot.pendingRedCard = false;
  robot.yellowCards = 0;
  robot.yellowWindowSeconds = 0;
  robot.respawnRemaining = 0;
  robot.respawnTotal = 0;
  robot.screenBlockSeconds = 0;
  robot.penaltyPercent = 0;
  robot.penaltyOffenderId = 0;
  robot.chassisCutSeconds = 0;
  robot.overpowerRemainingSeconds = 0;
  robot.weaknessRemaining = 0;
  robot.weaknessTotal = 0;
  robot.invulnerableRemaining = 0;
  robot.invulnerableTotal = 0;
  robot.invulnerableElapsed = 0;
  robot.invulnerableFromReadBarRespawn = false;
  robot.offlineDamageAccumulator = 0;
  robot.heat = 0;
  robot.heatAtLock = 0;
  robot.heatLockActive = false;
  robot.matchLockActive = false;
  robot.fireLockRemaining = 0;
  robot.fireLockTotal = 0;
}

export function setRobotHpState(
  state: RefereeRuntimeState,
  robotId: number,
  targetHp: number,
): boolean {
  if (!Number.isFinite(targetHp)) return false;
  const robot = state.robots.get(robotId);
  if (!robot || robot.ejected) return false;

  const wasAlive = isRobotAlive(robot);
  const clamped = Math.round(clamp(targetHp, 0, robot.maxHp));
  robot.customPerformanceOverride = true;
  if (clamped === 0) {
    if (wasAlive) {
      onRobotDeathState(state, robot, null);
    } else {
      robot.hp = 0;
    }
  } else {
    robot.hp = clamped;
    if (!wasAlive) {
      resetRobotDamageBreakdown(robot);
      robot.respawnRemaining = 0;
      robot.respawnTotal = 0;
      robot.heat = 0;
      robot.heatAtLock = 0;
      robot.heatLockActive = false;
      robot.weaknessRemaining = 0;
      robot.weaknessTotal = 0;
      robot.invulnerableFromReadBarRespawn = false;
      robot.offlineDamageAccumulator = 0;
    }
  }
  state.sequence++;
  return true;
}

export function setRobotMaxHpState(
  state: RefereeRuntimeState,
  robotId: number,
  targetMaxHp: number,
): boolean {
  if (!Number.isFinite(targetMaxHp)) return false;
  const robot = state.robots.get(robotId);
  if (!robot) return false;

  const clampedMax = Math.round(clamp(targetMaxHp, CUSTOM_MAX_HP_MIN, CUSTOM_MAX_HP_MAX));
  robot.maxHpOverride = clampedMax;
  robot.maxHp = clampedMax;
  robot.customPerformanceOverride = true;
  if (robot.hp > clampedMax) {
    robot.hp = clampedMax;
  }
  state.sequence++;
  return true;
}

export function setRobotPowerLimitState(
  state: RefereeRuntimeState,
  robotId: number,
  targetWatts: number,
): boolean {
  if (!Number.isFinite(targetWatts)) return false;
  const robot = state.robots.get(robotId);
  if (!robot) return false;

  const clampedWatts = Math.round(
    clamp(targetWatts, CUSTOM_POWER_LIMIT_MIN_W, CUSTOM_POWER_LIMIT_MAX_W),
  );
  if (clampedWatts === CUSTOM_POWER_LIMIT_MAX_W && robot.overpowerRemainingSeconds > 0) {
    // A sentry yellow card may overlap a power trip. Retain its own cut.
    robot.chassisCutSeconds = isSentryId(robotId)
      ? Math.max(0, robot.yellowWindowSeconds - (30 - SENTRY_CARD_CUT_SECONDS))
      : 0;
    robot.overpowerRemainingSeconds = 0;
  }
  robot.powerLimitOverride = clampedWatts;
  robot.chassisPowerWatts = clampedWatts;
  robot.customPerformanceOverride = true;
  state.sequence++;
  return true;
}

export function setRobotHeatLimitState(
  state: RefereeRuntimeState,
  robotId: number,
  targetHeatLimit: number,
): boolean {
  if (!Number.isFinite(targetHeatLimit)) return false;
  const robot = state.robots.get(robotId);
  if (!robot) return false;

  const clampedHeat = Math.round(
    clamp(targetHeatLimit, CUSTOM_HEAT_LIMIT_MIN, CUSTOM_HEAT_LIMIT_MAX),
  );
  robot.heatLimitOverride = clampedHeat;
  robot.heatLimit = clampedHeat;
  robot.customPerformanceOverride = true;
  if (robot.heat > clampedHeat) {
    robot.heat = clampedHeat;
  }
  if (robot.heatLockActive && robot.heat <= robot.heatLimit) {
    robot.heatLockActive = false;
    robot.heatAtLock = 0;
  }
  state.sequence++;
  return true;
}

export function setRobotCoolingRateState(
  state: RefereeRuntimeState,
  robotId: number,
  targetCoolingRate: number,
): boolean {
  if (!Number.isFinite(targetCoolingRate)) return false;
  const robot = state.robots.get(robotId);
  if (!robot) return false;

  const clampedCooling = Math.round(
    clamp(targetCoolingRate, CUSTOM_COOLING_RATE_MIN, CUSTOM_COOLING_RATE_MAX),
  );
  robot.coolingRateOverride = clampedCooling;
  robot.coolingPerSecond = clampedCooling;
  robot.customPerformanceOverride = true;
  state.sequence++;
  return true;
}

export function setRobotLevelState(
  state: RefereeRuntimeState,
  robotId: number,
  targetLevel: number,
): boolean {
  if (!Number.isFinite(targetLevel)) return false;
  const robot = state.robots.get(robotId);
  if (!robot) return false;
  robot.customPerformanceOverride = false;
  robot.maxHpOverride = null;
  robot.heatLimitOverride = null;
  robot.coolingRateOverride = null;
  robot.powerLimitOverride = null;

  const nextLevel = Math.round(clamp(targetLevel, 1, 10));
  robot.level = nextLevel;
  robot.experience = getExperienceThreshold2027(state.rules.arenaId, nextLevel);
  const attrs = isHeavyId(robot.id) ? currentHeavyAttributes(state, robot)
    : isSentryId(robot.id) ? currentSentryAttributes(state, robot)
    : getRobotBaseAttributes2027(state.rules.arenaId, robotId, nextLevel, robot.chassisPriority, robot.weaponPriority);
  applyRobotAttributes(robot, attrs, false);
  // Referee set-level revives dead/ejected robots and refills HP to 100% of the new level's maxHp.
  if (!isRobotAlive(robot)) clearRefereePenalties(robot);
  robot.hp = robot.maxHp;
  state.sequence++;
  return true;
}

export function resetRobotToRuleDefaultsState(
  state: RefereeRuntimeState,
  robotId: number,
  options?: { isPilotedPlayer?: boolean },
): boolean {
  const existing = state.robots.get(robotId);
  if (!existing) return false;

  const returnToOffline = existing.forcedLogin && options?.isPilotedPlayer !== true;
  const nextOnline = returnToOffline ? false : existing.isOnline;

  const attrs = getRobotBaseAttributes2027(state.rules.arenaId, robotId, 1, 'health', 'cooling');
  const ammo = resolveInitialAmmoForRobot(state.rules, robotId);
  const fresh = createRobotInternal(robotId, existing.team, attrs, ammo, nextOnline);
  fresh.profileId = existing.profileId;
  fresh.isOnline = nextOnline;
  fresh.participated = nextOnline;
  fresh.forcedLogin = false;
  // An administrative performance reset cannot replay a paid order, restore
  // a spent posture allowance, or undo an already completed installation.
  if (existing.sentry) {
    initializeSentry(state, fresh, existing.sentry.semiAutomatic);
    fresh.sentry = existing.sentry;
  }
  if (isHeavyId(robotId)) {
    fresh.heavyInstalled = existing.heavyInstalled;
    refreshHeavyAttributes(state, fresh);
  }
  state.robots.set(robotId, fresh);

  if (state.lastShooterRobotId === robotId) {
    state.lastMuzzleSpeedMps = 0;
    state.lastShooterRobotId = null;
  }

  state.crossings.delete(robotId);
  state.lastCard.delete(robotId);
  state.roadCooldown.delete(robotId);
  for (let i = state.fortressQueue.length - 1; i >= 0; i--) {
    if (state.fortressQueue[i].id === robotId) state.fortressQueue.splice(i, 1);
  }
  if (state.fortressOwner[0] === robotId) state.fortressOwner[0] = null;
  if (state.fortressOwner[1] === robotId) state.fortressOwner[1] = null;
  refreshFieldRewards(state);
  emitRefereeEvent(
    state,
    'reset_robot',
    returnToOffline
      ? `Robot ${robotId} reset back to offline standby.`
      : `Robot ${robotId} reset to 2027 rule defaults.`,
    'info',
  );
  state.sequence++;
  return true;
}

export function forceLoginRobotState(
  state: RefereeRuntimeState,
  robotId: number,
): RobotInternalState | null {
  if (!Number.isInteger(robotId) || robotId <= 0 || isReservedAerialSeat(robotId)) return null;
  let robot = state.robots.get(robotId);
  if (!robot) {
    const team: 'red' | 'blue' = robotId < 100 ? 'red' : 'blue';
    const attrs = getRobotBaseAttributes2027(state.rules.arenaId, robotId, 1);
    const ammo = resolveInitialAmmoForRobot(state.rules, robotId);
    robot = createRobotInternal(robotId, team, attrs, ammo);
    state.robots.set(robotId, robot);
  }

  robot.isOnline = true;
  robot.participated = true;
  robot.forcedLogin = true;
  clearRefereePenalties(robot);
  clearPendingSupplies(robot);
  robot.hp = robot.maxHp;
  robot.measuredPowerWatts = Math.max(robot.measuredPowerWatts, 5.0);
  resetRobotDamageBreakdown(robot);

  emitRefereeEvent(state, 'force_login_robot', `Robot ${robotId} force-logged in at spawn.`, 'success');
  state.sequence++;
  return robot;
}

export function reviveSingleRobot(state: RefereeRuntimeState, robotId: number): void {
  const robot = state.robots.get(robotId);
  if (!robot) return;
  clearRefereePenalties(robot);
  resetRobotDamageBreakdown(robot);
  robot.hp = robot.maxHp;
  state.sequence++;
}

function clearFieldContact(state: RefereeRuntimeState, robot: RobotInternalState, preserveCapture = false): void {
  robot.rfidMask = 0n;
  clearRobotActivations(robot);
  if (!preserveCapture) {
    robot.captureSeconds = 0;
    robot.captureHoldSeconds = 0;
  }
  state.lastCard.delete(robot.id);
  state.crossings.delete(robot.id);
}

export function setRobotProfileState(state: RefereeRuntimeState, id: number, profileId: string): void {
  const robot = state.robots.get(id);
  if (!robot || robot.profileId === profileId) return;
  robot.profileId = profileId;
  clearFieldContact(state, robot);
  refreshFieldRewards(state);
  state.sequence++;
}

export function setRobotOnlineState(
  state: RefereeRuntimeState,
  robotId: number,
  online: boolean,
  options?: { forceUnjoined?: boolean },
): void {
  const robot = state.robots.get(robotId);
  if (!robot) return;
  robot.isOnline = online;
  if (online) {
    robot.participated = true;
    robot.forcedLogin = false;
    state.sequence++;
    return;
  }
  robot.forcedLogin = false;
  // RMUC §5.6.4.9 retains capture progress for three seconds after losing activation.
  clearFieldContact(state, robot, isInMatchStage(state) && robot.participated && !options?.forceUnjoined);

  const isNonMatchStage = !isInMatchStage(state) && state.stage !== MATCH_STAGE.Settlement;

  if (options?.forceUnjoined || isNonMatchStage) {
    // Non-match stages (NotStarted / Preparation / SelfCheck / Countdown5s) OR explicit orphan/ghost cleanup:
    // going offline reverts the seat cleanly to 未参战 (unjoined), clearing lingering death/respawn/heat/buffs.
    robot.participated = false;
    if (options?.forceUnjoined) {
      robot.ejected = false;
      robot.pendingRedCard = false;
      robot.yellowCards = 0;
      robot.yellowWindowSeconds = 0;
      robot.matchLockActive = false;
    }
    robot.respawnRemaining = 0;
    robot.respawnTotal = 0;
    clearRespawnProtection(robot);
    robot.heat = 0;
    robot.heatAtLock = 0;
    robot.heatLockActive = false;
    robot.fireLockRemaining = 0;
    robot.fireLockTotal = 0;
    clearPendingSupplies(robot);
    robot.offlineDamageAccumulator = 0;
    robot.healingAccumulator = 0;
    robot.chassisCutSeconds = 0;
    robot.overpowerRemainingSeconds = 0;
    robot.screenBlockSeconds = 0;
    robot.penaltyPercent = 0;
    robot.penaltyOffenderId = 0;
    robot.measuredPowerWatts = 0;
    robot.damageDealt = 0;
    robot.kills = 0;
    robot.experience = 0;
    robot.respawnCount = 0;
    robot.buffs = [];
    if (!robot.ejected) {
      robot.hp = robot.maxHp;
    }
  } else {
    robot.buffs = robot.buffs.filter((b) => !b.isSustainedActive);
  }

  refreshFieldRewards(state);
  state.sequence++;
}

export function setRobotChassisTelemetryState(
  state: RefereeRuntimeState,
  robotId: number,
  measuredPowerWatts: number,
  superCapEnergyRatio: number,
): void {
  const robot = state.robots.get(robotId);
  if (!robot) return;
  if (Number.isFinite(measuredPowerWatts)) {
    robot.measuredPowerWatts = Math.max(robot.forcedLogin ? 5.0 : 0, Math.max(0, measuredPowerWatts));
  }
  if (Number.isFinite(superCapEnergyRatio)) {
    robot.superCapEnergyRatio = clamp(superCapEnergyRatio, 0, 1);
  }
}

export function setPerformanceState(
  state: RefereeRuntimeState,
  robotId: number,
  chassisPriority: ChassisPriority,
  weaponPriority: WeaponPriority,
): boolean {
  const robot = state.robots.get(robotId);
  if (!robot || !isInfantryId(robotId) || !isPracticeStage(state) || robot.customPerformanceOverride ||
      state.rules.arenaId === 'rmul2027_1v1' ||
      state.stage === MATCH_STAGE.Countdown5s || state.stage === MATCH_STAGE.Paused) {
    return false;
  }
  const changed = robot.chassisPriority !== chassisPriority;
  robot.chassisPriority = chassisPriority;
  robot.weaponPriority = weaponPriority;
  applyRobotAttributes(
    robot,
    getInfantryAttributes2027(state.rules.arenaId, robot.level, chassisPriority, weaponPriority),
    false,
  );
  robot.heat = Math.min(robot.heat, robot.heatLimit);
  if (changed && !robot.ejected) robot.hp = robot.maxHp;
  state.sequence++;
  return true;
}

export function clearRecordedShotSpeedsState(state: RefereeRuntimeState, robotId?: number): void {
  if (typeof robotId === 'number') {
    const robot = state.robots.get(robotId);
    if (robot) robot.lastShotSpeedMps = 0;
    if (state.lastShooterRobotId === robotId) {
      state.lastMuzzleSpeedMps = 0;
      state.lastShooterRobotId = null;
    }
    return;
  }
  state.lastMuzzleSpeedMps = 0;
  state.lastShooterRobotId = null;
  for (const robot of state.robots.values()) {
    robot.lastShotSpeedMps = 0;
  }
}

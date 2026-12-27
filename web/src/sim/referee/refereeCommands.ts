import type { MatchStage } from '@/contracts';
import { clamp } from '../math3d';
import {
  getExperienceThreshold2027,
  getRobotBaseAttributes2027,
  INFANTRY_17MM_RAW_DAMAGE,
  isReservedAerialSeat,
  RuneStage,
} from './RuleSet2027';
import {
  applyRobotAttributes,
  emitRefereeEvent,
  isRobotAlive,
  MATCH_STAGE,
  stopOutpostRotationState,
  type RefereeRuntimeState,
  type RobotInternalState,
} from './refereeInternalTypes';
import { createRobotInternal, resolveInitialAmmoForRobot } from './refereeStateFactory';
import {
  applyChassisOverpowerState,
  applyRobotDamageState,
  createCombatCallbacks,
  issueDualYellowCardState,
  issueRedCardState,
  issueYellowCardState,
  onRobotDeathState,
  resetRobotDamageBreakdown,
} from './refereeCombatAndEconomy';
import { triggerPowerRuneState, updateRuneOpportunitiesState } from './refereePowerRune';
import { checkImmediateWinnerState } from './refereeSnapshots';
import {
  recordOutpostDestroyedState,
  repairOutpostState,
  updateFortressesState,
  updateHealingRate,
  updateHighGroundState,
} from './refereeTerritoriesAndFortress';

export const CUSTOM_MAX_HP_MIN = 1;
export const CUSTOM_MAX_HP_MAX = 5000;
export const CUSTOM_POWER_LIMIT_MIN_W = 10;
export const CUSTOM_POWER_LIMIT_MAX_W = 500;
export const CUSTOM_HEAT_LIMIT_MIN = 10;
export const CUSTOM_HEAT_LIMIT_MAX = 5000;
export const CUSTOM_COOLING_RATE_MIN = 0;
export const CUSTOM_COOLING_RATE_MAX = 2000;

export interface RefereeCommandHost {
  startMatch(): boolean;
  skipToStage(target: MatchStage): void;
  pause(): void;
  resume(): void;
  resetMatch(): void;
  resetRobot?(robotId: number): boolean;
  abortMatch(manualWinner?: 'red' | 'blue'): void;
  setBaseShield(team: 'red' | 'blue', enabled: boolean): void;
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
  if (clamped === 0) {
    if (wasAlive) {
      onRobotDeathState(state, robot, null);
    } else {
      robot.hp = 0;
    }
  } else {
    robot.hp = clamped;
    if (!wasAlive) {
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
  if (!robot || robot.customPerformanceOverride) return false;

  const nextLevel = Math.round(clamp(targetLevel, 1, 10));
  robot.level = nextLevel;
  robot.experience = getExperienceThreshold2027(state.rules.arenaId, nextLevel);
  const attrs = getRobotBaseAttributes2027(
    state.rules.arenaId,
    robot.id,
    nextLevel,
    robot.chassisPriority,
    robot.weaponPriority,
  );
  applyRobotAttributes(robot, attrs, false);
  // Referee set-level revives dead/ejected robots and refills HP to 100% of the new level's maxHp.
  if (robot.ejected || !isRobotAlive(robot)) {
    robot.ejected = false;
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
  if (state.rules.arenaId === 'rmuc2027_7v7') {
    const callbacks = createCombatCallbacks(state);
    updateHighGroundState(state, callbacks);
    updateFortressesState(state, callbacks);
  }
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
  robot.ejected = false;
  robot.yellowCards = 0;
  robot.yellowWindowSeconds = 0;
  robot.matchLockActive = false;
  robot.heatLockActive = false;
  robot.fireLockRemaining = 0;
  robot.fireLockTotal = 0;
  robot.heat = 0;
  robot.heatAtLock = 0;
  robot.respawnRemaining = 0;
  robot.respawnTotal = 0;
  robot.invulnerableRemaining = 0;
  robot.invulnerableTotal = 0;
  robot.invulnerableElapsed = 0;
  robot.invulnerableFromReadBarRespawn = false;
  robot.weaknessRemaining = 0;
  robot.weaknessTotal = 0;
  robot.screenBlockSeconds = 0;
  robot.penaltyPercent = 0;
  robot.penaltyOffenderId = 0;
  robot.chassisCutSeconds = 0;
  robot.overpowerRemainingSeconds = 0;
  robot.pendingAmmo = 0;
  robot.pendingAmmoDelay = 0;
  robot.pendingHealAmount = 0;
  robot.pendingHealCost = 0;
  robot.pendingHealDelay = 0;
  robot.offlineDamageAccumulator = 0;
  robot.hp = robot.maxHp;
  robot.measuredPowerWatts = Math.max(robot.measuredPowerWatts, 5.0);
  resetRobotDamageBreakdown(robot);

  emitRefereeEvent(state, 'force_login_robot', `Robot ${robotId} force-logged in at spawn.`, 'success');
  state.sequence++;
  return robot;
}

function reviveSingleRobot(state: RefereeRuntimeState, robotId: number): void {
  const robot = state.robots.get(robotId);
  if (!robot) return;
  // Official MatchStateMachine.Revive parity: referee single-robot revive & revive-all
  // MUST revive red-card ejected robots and clear yellow cards, locks, screen block, and power cuts.
  robot.yellowCards = 0;
  robot.yellowWindowSeconds = 0;
  robot.ejected = false;
  robot.hp = robot.maxHp;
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
  state.sequence++;
}

export function executeRefereeCommandState(
  state: RefereeRuntimeState,
  host: RefereeCommandHost,
  action: string,
  targetId?: number,
  value?: number,
): void {
  switch (action) {
    case 'start':
      host.startMatch();
      break;
    case 'self-check':
      host.skipToStage(MATCH_STAGE.SelfCheck);
      break;
    case 'countdown-5s':
      host.skipToStage(MATCH_STAGE.Countdown5s);
      break;
    case 'start-running':
    case 'skip-to-match':
      host.skipToStage(MATCH_STAGE.InProgress);
      break;
    case 'pause':
      host.pause();
      break;
    case 'resume':
      host.resume();
      break;
    case 'reset':
    case 'reset_match':
    case 'reset-match':
      host.resetMatch();
      break;
    case 'abort':
      host.abortMatch(value === 1 ? 'red' : value === 2 ? 'blue' : undefined);
      break;
    case 'yellow-card':
      if (targetId !== undefined) issueYellowCardState(state, targetId);
      break;
    case 'red-card':
      if (targetId !== undefined) issueRedCardState(state, targetId);
      break;
    case 'yellow-both':
      issueDualYellowCardState(state);
      break;
    case 'eject-all':
      for (const id of state.robots.keys()) issueRedCardState(state, id);
      break;
    case 'revive-all':
      for (const id of state.robots.keys()) reviveSingleRobot(state, id);
      break;
    case 'overpower':
      if (targetId !== undefined) applyChassisOverpowerState(state, targetId);
      break;
    case 'damage':
      if (targetId !== undefined) {
        const dmg = value ?? INFANTRY_17MM_RAW_DAMAGE;
        const attacker = targetId < 100 ? 103 : 3;
        applyRobotDamageState(state, attacker, targetId, dmg);
      }
      break;
    case 'full-hp':
    case 'full_hp':
      if (targetId !== undefined) {
        const robot = state.robots.get(targetId);
        if (robot) setRobotHpState(state, targetId, robot.maxHp);
      }
      break;
    case 'set_hp':
    case 'set-hp':
    case 'set_robot_hp':
    case 'set-robot-hp':
      if (targetId !== undefined && value !== undefined) setRobotHpState(state, targetId, value);
      break;
    case 'adjust_hp':
    case 'adjust-hp':
      if (targetId !== undefined && value !== undefined) {
        const robot = state.robots.get(targetId);
        if (robot) setRobotHpState(state, targetId, robot.hp + value);
      }
      break;
    case 'set_max_hp':
    case 'set-max-hp':
    case 'set_robot_max_hp':
    case 'set-robot-max-hp':
      if (targetId !== undefined && value !== undefined) setRobotMaxHpState(state, targetId, value);
      break;
    case 'adjust_max_hp':
    case 'adjust-max-hp':
      if (targetId !== undefined && value !== undefined) {
        const robot = state.robots.get(targetId);
        if (robot) setRobotMaxHpState(state, targetId, robot.maxHp + value);
      }
      break;
    case 'set_power_limit':
    case 'set-power-limit':
    case 'set_robot_power':
    case 'set-robot-power':
      if (targetId !== undefined && value !== undefined) {
        setRobotPowerLimitState(state, targetId, value);
      }
      break;
    case 'adjust_power_limit':
    case 'adjust-power-limit':
      if (targetId !== undefined && value !== undefined) {
        const robot = state.robots.get(targetId);
        if (robot) setRobotPowerLimitState(state, targetId, robot.chassisPowerWatts + value);
      }
      break;
    case 'set_heat_limit':
    case 'set-heat-limit':
    case 'set_robot_heat_limit':
    case 'set-robot-heat-limit':
      if (targetId !== undefined && value !== undefined) {
        setRobotHeatLimitState(state, targetId, value);
      }
      break;
    case 'set_cooling_rate':
    case 'set-cooling-rate':
    case 'set_cooling':
    case 'set-cooling':
    case 'set_robot_cooling':
    case 'set-robot-cooling':
      if (targetId !== undefined && value !== undefined) {
        setRobotCoolingRateState(state, targetId, value);
      }
      break;
    case 'set-level':
    case 'set_level':
    case 'set-robot-level':
    case 'set_robot_level':
      if (targetId !== undefined && value !== undefined) setRobotLevelState(state, targetId, value);
      break;
    case 'reset_robot':
    case 'reset-robot':
      if (targetId !== undefined) {
        if (host.resetRobot) host.resetRobot(targetId);
        else resetRobotToRuleDefaultsState(state, targetId);
      }
      break;
    case 'teleport_spawn':
    case 'teleport-spawn':
      if (targetId !== undefined) {
        emitRefereeEvent(state, 'teleport_spawn', `Robot ${targetId} returned to spawn.`, 'info');
        state.sequence++;
      }
      break;
    case 'force_login_robot':
    case 'force-login-robot':
      if (targetId !== undefined) forceLoginRobotState(state, targetId);
      break;
    case 'add-gold': {
      const isBlue = targetId === 2 || (targetId !== undefined && targetId >= 100);
      const team = isBlue ? state.blue : state.red;
      team.gold = Math.max(0, team.gold + (value ?? 200));
      state.sequence++;
      break;
    }
    case 'set-red-score':
    case 'set-blue-score':
      if (value !== undefined && Number.isFinite(value)) {
        const clamped = Math.round(clamp(value, 0, 99));
        if (action === 'set-red-score') state.redScore = clamped;
        else state.blueScore = clamped;
        state.sequence++;
      }
      break;
    case 'set-rounds': {
      const nextTotal =
        value !== undefined && Number.isFinite(value)
          ? Math.round(clamp(value, 1, 99))
          : state.totalRounds;
      const nextCurrent =
        targetId !== undefined && Number.isFinite(targetId)
          ? Math.round(clamp(targetId, 1, nextTotal))
          : Math.min(state.currentRound, nextTotal);
      state.totalRounds = nextTotal;
      state.currentRound = nextCurrent;
      state.sequence++;
      break;
    }
    case 'set-match-time':
    case 'set_match_time': {
      const raw = Number(value ?? 0);
      if (!Number.isFinite(raw)) break;
      const effectiveStage =
        state.stage === MATCH_STAGE.Paused ? state.pausedFrom : state.stage;
      if (effectiveStage === MATCH_STAGE.InProgress) {
        const nextSec = clamp(raw, 0, state.rules.matchSeconds);
        state.matchRemaining = nextSec;
        state.phaseRemaining = nextSec;
        state.matchElapsed = Math.max(0, state.rules.matchSeconds - nextSec);
        state.milestone3MinNotified = state.matchElapsed >= 180 - 1e-8;
        state.milestone4MinNotified = state.matchElapsed >= 240 - 1e-8;
        if (state.rules.arenaId === 'rmuc2027_7v7') {
          const t = state.matchElapsed + 1e-8;
          const due = t >= 330 ? 5 : t >= 255 ? 4 : t >= 180 ? 3 : t >= 90 ? 2 : 1;
          if (due < state.runeGranted) {
            const prevGranted = state.runeGranted;
            state.runeGranted = due;
            const maxOps = due >= 3 ? due - 2 : due;
            for (let i = 0; i < 2; i++) {
              const side = state.runes[i];
              side.opportunities =
                prevGranted >= 3 && due < 3 ? due : Math.min(side.opportunities, maxOps);
              if (side.stage === RuneStage.Idle) {
                side.large = due >= 3;
              }
            }
          } else if (state.matchElapsed < 180 - 1e-8) {
            for (let i = 0; i < 2; i++) {
              if (state.runes[i].stage === RuneStage.Idle) {
                state.runes[i].large = false;
              }
            }
          }
        }
        updateRuneOpportunitiesState(state);
        const elapsedMinutes = Math.floor((state.matchElapsed + 1e-8) / 60);
        for (const r of state.robots.values()) {
          r.sentryMinutesCollected = Math.min(r.sentryMinutesCollected, elapsedMinutes);
        }
        if (state.rules.arenaId === 'rmuc2027_7v7') {
          if (state.matchElapsed >= 180 - 1e-8) {
            stopOutpostRotationState(state, 'red', 'blue');
          } else {
            if (
              state.red.outpostHp > 0 &&
              state.rebuildCounts[0] === 0 &&
              (state.openBaseMask & 2) === 0
            ) {
              state.outpostSpinStoppedMask &= ~1;
            }
            if (
              state.blue.outpostHp > 0 &&
              state.rebuildCounts[1] === 0 &&
              (state.openBaseMask & 1) === 0
            ) {
              state.outpostSpinStoppedMask &= ~2;
            }
          }
          updateFortressesState(state, createCombatCallbacks(state));
          for (const r of state.robots.values()) {
            updateHealingRate(state, r);
          }
        }
      } else if (
        effectiveStage === MATCH_STAGE.Preparation ||
        effectiveStage === MATCH_STAGE.SelfCheck ||
        effectiveStage === MATCH_STAGE.Countdown5s ||
        effectiveStage === MATCH_STAGE.NotStarted
      ) {
        const nextSec = Math.max(0, raw);
        state.phaseRemaining = nextSec;
      }
      state.sequence++;
      break;
    }
    case 'set-red-base-hp':
    case 'set-blue-base-hp':
      if (value !== undefined && Number.isFinite(value) && state.rules.baseHp > 0) {
        const side = action === 'set-red-base-hp' ? 'red' : 'blue';
        const team = side === 'red' ? state.red : state.blue;
        team.baseHp = Math.round(clamp(value, 0, state.rules.baseHp));
        team.minimumBaseHp = Math.min(team.minimumBaseHp, team.baseHp);
        for (const r of state.robots.values()) {
          if (r.team === side) updateHealingRate(state, r);
        }
        updateFortressesState(state, createCombatCallbacks(state));
        checkImmediateWinnerState(state);
        state.sequence++;
      }
      break;
    case 'set-red-outpost-hp':
    case 'set-blue-outpost-hp':
      if (value !== undefined && Number.isFinite(value) && state.rules.outpostHp > 0) {
        const side = action === 'set-red-outpost-hp' ? 'red' : 'blue';
        const team = side === 'red' ? state.red : state.blue;
        const clamped = Math.round(clamp(value, 0, state.rules.outpostHp));
        team.outpostHp = clamped;
        const callbacks = createCombatCallbacks(state);
        if (clamped === 0) {
          recordOutpostDestroyedState(state, side, callbacks, false);
        } else {
          repairOutpostState(state, side, callbacks);
        }
        state.sequence++;
      }
      break;
    case 'set-red-control':
    case 'set-blue-control':
      if (value !== undefined && Number.isFinite(value)) {
        const maxControl = state.rules.arenaId === 'rmul2027_3v3' ? 600 : 9999;
        const team = action === 'set-red-control' ? state.red : state.blue;
        team.control = Math.round(clamp(value, 0, maxControl));
        checkImmediateWinnerState(state);
        state.sequence++;
      }
      break;
    case 'trigger-rune':
      if (targetId !== undefined) triggerPowerRuneState(state, targetId);
      break;
    case 'set-base-shield': {
      const isBlue = targetId === 2 || (targetId !== undefined && targetId >= 100);
      host.setBaseShield(isBlue ? 'blue' : 'red', (value ?? 1) > 0);
      state.sequence++;
      break;
    }
    case 'destroy-outpost': {
      const isBlue = targetId === 2 || (targetId !== undefined && targetId >= 100);
      recordOutpostDestroyedState(state, isBlue ? 'blue' : 'red', createCombatCallbacks(state));
      state.sequence++;
      break;
    }
    case 'revive':
      if (targetId !== undefined) reviveSingleRobot(state, targetId);
      break;
    default:
      break;
  }
}

import type { MatchStage } from '@/contracts';
import { clamp } from '../math3d';
import { INFANTRY_17MM_RAW_DAMAGE } from './RuleSet2027';
import {
  emitRefereeEvent,
  MATCH_STAGE,
  stopOutpostRotationState,
  teamIndex,
  type RefereeRuntimeState,
} from './refereeInternalTypes';
import { applyRobotDamageState } from './refereeCombatAndEconomy';
import {
  applyChassisOverpowerState,
  issueAllRedCardsState,
  issueDualYellowCardState,
  issueRedCardState,
  issueYellowCardState,
} from './refereePenalties';
import { syncRuneOpportunitiesAfterSeek, triggerPowerRuneState } from './refereePowerRune';
import { createCombatCallbacks } from './refereeProgression';
import {
  forceLoginRobotState,
  resetRobotToRuleDefaultsState,
  reviveSingleRobot,
  setRobotCoolingRateState,
  setRobotHeatLimitState,
  setRobotHpState,
  setRobotLevelState,
  setRobotMaxHpState,
  setRobotPowerLimitState,
} from './refereeRobotControls';
import { checkImmediateWinnerState, issueForfeitState } from './refereeSettlement';
import { startAssembly, readyAssembly, cancelAssembly } from './refereeAssembly';
import { completeAssemblyState } from './refereeTeamEconomy';
import { setShooterTelemetryState, updateHeavyUnlocks } from './refereeHeavyLauncher';
import { configureSentryState, executeSentryCommandState } from './refereeSentry';
import { updateHealingRate } from './refereeSupply';
import {
  recordOutpostDestroyedState,
  repairOutpostState,
  resetOutpostState,
  updateFortressesState,
} from './refereeTerritoriesAndFortress';

export {
  CUSTOM_COOLING_RATE_MAX,
  CUSTOM_COOLING_RATE_MIN,
  CUSTOM_HEAT_LIMIT_MAX,
  CUSTOM_HEAT_LIMIT_MIN,
  CUSTOM_MAX_HP_MAX,
  CUSTOM_MAX_HP_MIN,
  CUSTOM_POWER_LIMIT_MAX_W,
  CUSTOM_POWER_LIMIT_MIN_W,
} from './refereeRobotControls';
export {
  forceLoginRobotState,
  resetRobotToRuleDefaultsState,
  setRobotCoolingRateState,
  setRobotHeatLimitState,
  setRobotHpState,
  setRobotLevelState,
  setRobotMaxHpState,
  setRobotPowerLimitState,
};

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

export function setBaseShieldState(
  state: RefereeRuntimeState,
  team: 'red' | 'blue',
  enabled: boolean,
): void {
  const idx = teamIndex(team);
  if (state.baseShields[idx] === enabled) return;
  state.baseShields[idx] = enabled;
  const teamZh = team === 'red' ? '红方' : '蓝方';
  emitRefereeEvent(
    state,
    'base_shield_changed',
    `${teamZh}基地无敌护盾已${enabled ? '开启' : '关闭'}`,
    enabled ? 'info' : 'warn',
    0,
  );
}

/** An open gate starts exactly one 30-second window. Closing it clears the timer. */
export function setDartGateState(
  state: RefereeRuntimeState,
  team: 'red' | 'blue',
  fullyOpen: boolean,
): void {
  const side = team === 'red' ? state.red : state.blue;
  if (fullyOpen) {
    if (side.dartWindowSeconds === null) {
      side.dartWindowSeconds = 30;
      const teamZh = team === 'red' ? '红方' : '蓝方';
      emitRefereeEvent(
        state,
        'dart_gate_opened',
        `${teamZh}飞镖发射站闸门已开启`,
        'warn',
        0,
      );
      state.sequence++;
    }
  } else if (side.dartWindowSeconds !== null) {
    side.dartWindowSeconds = null;
    state.sequence++;
  }
}

function setMatchTime(state: RefereeRuntimeState, value?: number): void {
  const raw = Number(value ?? 0);
  if (!Number.isFinite(raw)) return;
  const effectiveStage =
    state.stage === MATCH_STAGE.Paused ? state.pausedFrom : state.stage;
  if (effectiveStage === MATCH_STAGE.InProgress) {
    const nextSec = clamp(raw, 0, state.rules.matchSeconds);
    state.matchRemaining = nextSec;
    state.phaseRemaining = nextSec;
    state.matchElapsed = Math.max(0, state.rules.matchSeconds - nextSec);
    state.milestone3MinNotified = state.matchElapsed >= 180 - 1e-8;
    state.milestone4MinNotified = state.matchElapsed >= 240 - 1e-8;
    syncRuneOpportunitiesAfterSeek(state);
    updateHeavyUnlocks(state);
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
          state.red.outpostStoppedAt = null;
        }
        if (
          state.blue.outpostHp > 0 &&
          state.rebuildCounts[1] === 0 &&
          (state.openBaseMask & 1) === 0
        ) {
          state.outpostSpinStoppedMask &= ~2;
          state.blue.outpostStoppedAt = null;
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
      issueAllRedCardsState(state);
      break;
    case 'forfeit':
      if (targetId === 1 || targetId === 2) issueForfeitState(state, targetId === 1 ? 'red' : 'blue');
      break;
    case 'assembly-start':
      if (targetId !== undefined && value !== undefined) startAssembly(state, targetId, value);
      break;
    case 'assembly-ready':
      if (targetId !== undefined) readyAssembly(state, targetId);
      break;
    case 'assembly-cancel':
      if (targetId !== undefined) cancelAssembly(state, targetId);
      break;
    case 'assembly-complete':
      if (targetId !== undefined && value !== undefined) completeAssemblyState(state, targetId, value);
      break;
    case 'sentry-intervention':
      if (targetId !== undefined && value !== undefined) executeSentryCommandState(state, targetId, value, true);
      break;
    case 'sentry-mode':
      if (targetId !== undefined && (value === 0 || value === 1)) configureSentryState(state, targetId, value === 1);
      break;
    case 'shooter-online':
      if (targetId !== undefined && (value === 0 || value === 1)) {
        setShooterTelemetryState(state, targetId, value === 1, 0);
      }
      break;
    case 'offline-modules': {
      const robot = state.robots.get(targetId ?? 0);
      if (robot && value !== undefined && Number.isSafeInteger(value) && value >= 0) {
        robot.offlineModules = value;
        if (!value) robot.moduleTimer = 0;
        state.sequence++;
      }
      break;
    }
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
    case 'set_match_time':
      setMatchTime(state, value);
      break;
    case 'set-red-base-hp':
    case 'set-blue-base-hp':
      if (value !== undefined && Number.isFinite(value) && state.rules.baseHp > 0) {
        const side = action === 'set-red-base-hp' ? 'red' : 'blue';
        const team = side === 'red' ? state.red : state.blue;
        team.baseHp = Math.round(clamp(value, 0, state.rules.baseHp));
        team.minimumBaseHp = Math.min(team.minimumBaseHp, team.baseHp);
        if (state.stage === MATCH_STAGE.InProgress) updateHeavyUnlocks(state);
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
    case 'reset-red-outpost':
    case 'reset-blue-outpost':
      if (state.rules.outpostHp > 0) {
        const side = action === 'reset-red-outpost' ? 'red' : 'blue';
        resetOutpostState(state, side, createCombatCallbacks(state));
        state.sequence++;
      }
      break;
    case 'set-red-control':
    case 'set-blue-control':
      if (value !== undefined && Number.isFinite(value)) {
        const maxControl = state.rules.arenaId === 'rmul2027_3v3' ? 600 : Infinity;
        const team = action === 'set-red-control' ? state.red : state.blue;
        team.control = Math.round(clamp(value, 0, maxControl));
        if (state.stage === MATCH_STAGE.InProgress) updateHeavyUnlocks(state);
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

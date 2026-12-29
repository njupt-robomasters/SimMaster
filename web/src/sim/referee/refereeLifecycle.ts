import { getInfantryAttributes2027 } from './RuleSet2027';
import {
  applyRobotAttributes,
  emitRefereeEvent,
  isInfantryId,
  isPracticeStage,
  MATCH_STAGE,
  stopOutpostRotationState,
  type RefereeRuntimeState,
} from './refereeInternalTypes';
import { resetRoundRuntimeState } from './refereeStateFactory';
import { createCombatCallbacks, sentryCardCutSeconds } from './refereeCombatAndEconomy';
import {
  advanceHeatState,
  advancePeriodicGoldState,
  advanceRobotTimersState,
  awardDisadvantageCompensationState,
} from './refereeTimersAndHeat';
import { advanceRuneState, updateRuneOpportunitiesState } from './refereePowerRune';
import { checkImmediateWinnerState, determineTimedWinnerState, emitMatchEndEvent } from './refereeSnapshots';
import { advanceTerritoriesState, splitAtFieldBoundary } from './refereeTerritoriesAndFortress';
import { advanceFieldState, collectSentryAmmo } from './refereeZonesAndRfid';

export function clearWarmupFieldState(state: RefereeRuntimeState): void {
  const prev = Array.from(state.robots.values()).map((r) => ({
    id: r.id,
    profileId: r.profileId,
    isOnline: r.isOnline,
    participated: r.participated,
    forcedLogin: r.forcedLogin,
    ejected: r.ejected,
    yellowCards: r.yellowCards,
    yellowWindowSeconds: r.yellowWindowSeconds,
    screenBlockSeconds: r.screenBlockSeconds,
    penaltyOffenderId: r.penaltyOffenderId,
    penaltyPercent: r.penaltyPercent,
    // Keep only the card penalty when warmup power limits reset.
    penaltyCutSeconds: sentryCardCutSeconds(r),
    chassisPriority: r.chassisPriority,
    weaponPriority: r.weaponPriority,
    customPerformanceOverride: r.customPerformanceOverride,
    maxHp: r.maxHp,
    maxHpOverride: r.maxHpOverride,
    chassisPowerWatts: r.chassisPowerWatts,
    powerLimitOverride: r.powerLimitOverride,
    heatLimit: r.heatLimit,
    heatLimitOverride: r.heatLimitOverride,
    coolingPerSecond: r.coolingPerSecond,
    coolingRateOverride: r.coolingRateOverride,
  }));
  resetRoundRuntimeState(state);
  for (const old of prev) {
    const r = state.robots.get(old.id);
    if (!r) continue;
    r.profileId = old.profileId;
    r.isOnline = old.isOnline;
    r.participated = old.participated;
    r.forcedLogin = old.forcedLogin;
    if (old.forcedLogin) r.measuredPowerWatts = Math.max(r.measuredPowerWatts, 5.0);
    r.ejected = old.ejected;
    r.yellowCards = old.yellowCards;
    r.yellowWindowSeconds = old.yellowWindowSeconds;
    if (!old.ejected) {
      r.screenBlockSeconds = old.screenBlockSeconds;
      r.penaltyOffenderId = old.penaltyOffenderId;
      r.penaltyPercent = old.penaltyPercent;
      r.chassisCutSeconds = old.penaltyCutSeconds;
    }
    r.matchLockActive = old.ejected;
    r.chassisPriority = old.chassisPriority;
    r.weaponPriority = old.weaponPriority;
    if (old.customPerformanceOverride) {
      r.customPerformanceOverride = true;
      r.maxHpOverride = old.maxHpOverride;
      r.maxHp = old.maxHp;
      r.powerLimitOverride = old.powerLimitOverride;
      r.chassisPowerWatts = old.chassisPowerWatts;
      r.heatLimitOverride = old.heatLimitOverride;
      r.heatLimit = old.heatLimit;
      r.coolingRateOverride = old.coolingRateOverride;
      r.coolingPerSecond = old.coolingPerSecond;
    } else if (isInfantryId(r.id)) {
      applyRobotAttributes(
        r,
        getInfantryAttributes2027(state.rules.arenaId, r.level, old.chassisPriority, old.weaponPriority),
        false,
      );
    }
    r.hp = r.ejected ? 0 : r.maxHp;
  }
}

function advanceRunningState(state: RefereeRuntimeState, step: number): void {
  const prevRemaining = state.matchRemaining;
  state.matchElapsed += step;
  state.matchRemaining = Math.max(0, state.matchRemaining - step);

  advancePeriodicGoldState(state, prevRemaining, state.matchRemaining);
  advanceFieldState(state, step);

  if (state.rules.arenaId === 'rmuc2027_7v7') {
    const r7 = state.robots.get(7);
    const b7 = state.robots.get(107);
    if (r7) collectSentryAmmo(state, r7);
    if (b7) collectSentryAmmo(state, b7);
  }

  advanceRobotTimersState(state, step);
  advanceTerritoriesState(state, step, createCombatCallbacks(state));
  advanceHeatState(state, step);
  awardDisadvantageCompensationState(state);

  if (state.rules.arenaId === 'rmuc2027_7v7' && state.matchElapsed >= 180 - 1e-8) {
    stopOutpostRotationState(state, 'red', 'blue');
    if (!state.milestone3MinNotified) {
      state.milestone3MinNotified = true;
      emitRefereeEvent(
        state,
        'match_milestone_3min',
        '比赛满 3 分钟，前哨站停止旋转，大能量机关与敌方堡垒已开放',
        'info',
        0,
      );
    }
  }
  if (
    state.rules.arenaId === 'rmuc2027_7v7' &&
    state.matchElapsed >= 240 - 1e-8 &&
    !state.milestone4MinNotified
  ) {
    state.milestone4MinNotified = true;
    emitRefereeEvent(
      state,
      'match_milestone_4min',
      '比赛满 4 分钟，补给区脱战回血速率提升至 25%/s',
      'info',
      0,
    );
  }

  if (checkImmediateWinnerState(state)) return;

  if (state.matchRemaining <= 1e-9) {
    state.stage = MATCH_STAGE.Settlement;
    state.phaseRemaining = 0;
    state.winner = determineTimedWinnerState(state);
    if (state.winner === 'red') state.redScore++;
    else if (state.winner === 'blue') state.blueScore++;
    emitMatchEndEvent(state);
    state.sequence++;
  }
}

function advancePhaseState(state: RefereeRuntimeState): void {
  switch (state.stage) {
    case MATCH_STAGE.Preparation:
      state.stage = MATCH_STAGE.SelfCheck;
      state.phaseRemaining = state.rules.selfCheckSeconds;
      for (const r of state.robots.values()) {
        if (!r.ejected) {
          r.hp = r.maxHp;
          r.respawnRemaining = 0;
          r.respawnTotal = 0;
        }
      }
      emitRefereeEvent(state, 'match_self_check', '进入 15 秒裁判系统自检阶段', 'info', 0);
      break;
    case MATCH_STAGE.SelfCheck:
      state.stage = MATCH_STAGE.Countdown5s;
      state.phaseRemaining = state.rules.countdownSeconds;
      emitRefereeEvent(state, 'match_countdown', '比赛即将开始，进入 5 秒倒计时', 'info', 0);
      break;
    case MATCH_STAGE.Countdown5s:
      clearWarmupFieldState(state);
      state.stage = MATCH_STAGE.InProgress;
      updateRuneOpportunitiesState(state);
      state.phaseRemaining = state.rules.matchSeconds;
      state.matchRemaining = state.rules.matchSeconds;
      emitRefereeEvent(state, 'match_start', '比赛开始！', 'success', 0);
      break;
    case MATCH_STAGE.InProgress:
      state.stage = MATCH_STAGE.Settlement;
      state.phaseRemaining = 0;
      if (!state.winner) {
        state.winner = determineTimedWinnerState(state);
        if (state.winner === 'red') state.redScore++;
        else if (state.winner === 'blue') state.blueScore++;
      }
      emitMatchEndEvent(state);
      break;
    default:
      state.phaseRemaining = 0;
      break;
  }
  state.sequence++;
}

export function advanceRefereeState(state: RefereeRuntimeState, elapsedSeconds: number): void {
  if (
    elapsedSeconds <= 0 ||
    !Number.isFinite(elapsedSeconds) ||
    state.stage === MATCH_STAGE.Paused ||
    state.stage === MATCH_STAGE.Settlement
  ) {
    return;
  }

  const callbacks = createCombatCallbacks(state);
  let remaining = elapsedSeconds;
  while (remaining > 1e-9 && state.stage !== MATCH_STAGE.Settlement) {
    const timed =
      !state.rules.isFreeRoam &&
      state.stage !== MATCH_STAGE.NotStarted;
    let step = Math.min(remaining, 0.05);
    if (state.rules.arenaId === 'rmuc2027_7v7') {
      step = splitAtFieldBoundary(state, step);
    }
    if (timed) {
      step = Math.min(step, Math.max(0, state.phaseRemaining));
    }

    state.fieldClockSeconds += step;
    if (state.stage === MATCH_STAGE.InProgress && !state.rules.isFreeRoam) {
      advanceRunningState(state, step);
    } else {
      const practice = isPracticeStage(state);
      if (practice) advanceFieldState(state, step);
      advanceRobotTimersState(state, step);
      if (practice) advanceTerritoriesState(state, step, callbacks);
      advanceHeatState(state, step);
    }
    advanceRuneState(state, step, callbacks);
    updateRuneOpportunitiesState(state);

    remaining -= step;
    if (!timed || state.stage === MATCH_STAGE.Settlement) continue;
    state.phaseRemaining = Math.max(0, state.phaseRemaining - step);
    if (state.phaseRemaining <= 1e-9) {
      advancePhaseState(state);
    }
  }
}

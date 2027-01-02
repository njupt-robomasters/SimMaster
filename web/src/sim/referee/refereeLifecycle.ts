import type { MatchStage } from '@/contracts';
import { getInfantryAttributes2027, MatchWinReasonCode } from './RuleSet2027';
import {
  applyRobotAttributes,
  emitRefereeEvent,
  getCustomOverrideMask,
  isInfantryId,
  isPracticeStage,
  isHeavyId,
  MATCH_STAGE,
  stopOutpostRotationState,
  type RefereeRuntimeState,
} from './refereeInternalTypes';
import { advanceAssembly } from './refereeAssembly';
import { refreshHeavyAttributes, updateHeavyUnlocks } from './refereeHeavyLauncher';
import { advancePeriodicGoldState, awardDisadvantageCompensationState } from './refereeTeamEconomy';
import { advanceSentryState, initializeSentry } from './refereeSentry';
import { resetRoundRuntimeState } from './refereeStateFactory';
import { applyPendingRedCardsState, sentryCardCutSeconds } from './refereePenalties';
import { createCombatCallbacks } from './refereeProgression';
import {
  advanceHeatState,
  advanceRobotTimersState,
} from './refereeTimersAndHeat';
import { advanceRuneState, resetPracticeRuneState, updateRuneOpportunitiesState } from './refereePowerRune';
import { checkImmediateWinnerState, determineTimedWinnerState, settleMatchState } from './refereeSettlement';
import { advanceTerritoriesState, splitAtFieldBoundary } from './refereeTerritoriesAndFortress';
import { advanceFieldState, collectSentryAmmo, expireFieldActivations } from './refereeZonesAndRfid';

export function clearWarmupFieldState(state: RefereeRuntimeState): void {
  const prev = Array.from(state.robots.values()).map((r) => ({
    id: r.id,
    profileId: r.profileId,
    isOnline: r.isOnline,
    participated: r.participated,
    forcedLogin: r.forcedLogin,
    ejected: r.ejected,
    pendingRedCard: r.pendingRedCard,
    semiAutomatic: r.sentry?.semiAutomatic ?? false,
    shooterOffline: r.shooterOffline,
    shooterLossRatio: r.shooterLossRatio,
    offlineModules: r.offlineModules,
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
  const { red, blue } = state;
  resetRoundRuntimeState(state);
  for (const previous of [red, blue]) {
    const next = state[previous.team];
    next.warning = previous.warning;
    next.dualYellowCards = previous.dualYellowCards;
  }
  for (const old of prev) {
    const r = state.robots.get(old.id);
    if (!r) continue;
    r.profileId = old.profileId;
    r.isOnline = old.isOnline;
    r.participated = old.participated;
    r.forcedLogin = old.forcedLogin;
    if (old.forcedLogin) r.measuredPowerWatts = Math.max(r.measuredPowerWatts, 5.0);
    r.ejected = old.ejected;
    r.pendingRedCard = old.pendingRedCard;
    r.shooterOffline = old.shooterOffline;
    r.shooterLossRatio = old.shooterLossRatio;
    r.offlineModules = old.offlineModules;
    initializeSentry(state, r, old.semiAutomatic);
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
    r.maxHpOverride = old.maxHpOverride;
    r.powerLimitOverride = old.powerLimitOverride;
    r.heatLimitOverride = old.heatLimitOverride;
    r.coolingRateOverride = old.coolingRateOverride;
    r.customPerformanceOverride = getCustomOverrideMask(r) !== 0;
    if (isInfantryId(r.id)) {
      applyRobotAttributes(
        r,
        getInfantryAttributes2027(state.rules.arenaId, r.level, old.chassisPriority, old.weaponPriority),
        false,
      );
    } else {
      if (r.maxHpOverride !== null) r.maxHp = r.maxHpOverride;
      if (r.powerLimitOverride !== null) r.chassisPowerWatts = r.powerLimitOverride;
      if (r.heatLimitOverride !== null) r.heatLimit = r.heatLimitOverride;
      if (r.coolingRateOverride !== null) r.coolingPerSecond = r.coolingRateOverride;
    }
    r.hp = r.ejected ? 0 : r.maxHp;
  }
}

function advanceRunningState(state: RefereeRuntimeState, step: number): void {
  state.matchElapsed += step;
  state.matchRemaining = Math.max(0, state.matchRemaining - step);

  advancePeriodicGoldState(state, step);
  advanceFieldState(state, step);

  if (state.rules.arenaId === 'rmuc2027_7v7') {
    const r7 = state.robots.get(7);
    const b7 = state.robots.get(107);
    if (r7) collectSentryAmmo(state, r7);
    if (b7) collectSentryAmmo(state, b7);
  }

  advanceRobotTimersState(state, step);
  if (state.stage === MATCH_STAGE.Settlement) return;
  advanceTerritoriesState(state, step, createCombatCallbacks(state));
  advanceHeatState(state, step);
  updateHeavyUnlocks(state);
  advanceSentryState(state, step);
  advanceAssembly(state, step);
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

  if (state.matchRemaining <= 1e-9) settleTimedMatch(state);
}

function settleTimedMatch(state: RefereeRuntimeState): void {
  const winner = determineTimedWinnerState(state);
  settleMatchState(state, winner, state.winReason);
}

function enterSelfCheck(state: RefereeRuntimeState): void {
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
}

function enterCountdown(state: RefereeRuntimeState): void {
  state.stage = MATCH_STAGE.Countdown5s;
  state.phaseRemaining = state.rules.countdownSeconds;
  emitRefereeEvent(state, 'match_countdown', '比赛即将开始，进入 5 秒倒计时', 'info', 0);
}

function enterRunning(state: RefereeRuntimeState): void {
  clearWarmupFieldState(state);
  state.stage = MATCH_STAGE.InProgress;
  updateRuneOpportunitiesState(state);
  state.phaseRemaining = state.rules.matchSeconds;
  state.matchRemaining = state.rules.matchSeconds;
  for (const robot of state.robots.values()) {
    if (isHeavyId(robot.id)) refreshHeavyAttributes(state, robot);
  }
  emitRefereeEvent(state, 'match_start', '比赛开始！', 'success', 0);
  applyPendingRedCardsState(state);
  checkImmediateWinnerState(state);
}

function advancePhaseState(state: RefereeRuntimeState): void {
  switch (state.stage) {
    case MATCH_STAGE.Preparation:
      enterSelfCheck(state);
      break;
    case MATCH_STAGE.SelfCheck:
      enterCountdown(state);
      break;
    case MATCH_STAGE.Countdown5s:
      enterRunning(state);
      break;
    case MATCH_STAGE.InProgress:
      settleTimedMatch(state);
      return;
    default:
      state.phaseRemaining = 0;
      break;
  }
  state.sequence++;
}

function enterPreparation(state: RefereeRuntimeState): void {
  state.stage = MATCH_STAGE.Preparation;
  resetPracticeRuneState(state);
  state.phaseRemaining = state.rules.preparationSeconds;
  emitRefereeEvent(state, 'match_prep', '进入准备阶段', 'info', 0);
}

export function startMatchState(state: RefereeRuntimeState): boolean {
  if (state.rules.isFreeRoam || state.stage !== MATCH_STAGE.NotStarted) return false;
  enterPreparation(state);
  state.sequence++;
  return true;
}

function clearStaleFireLocks(state: RefereeRuntimeState): void {
  for (const robot of state.robots.values()) {
    if (robot.ejected) continue;
    robot.heatLockActive = false;
    robot.heatAtLock = 0;
    robot.fireLockRemaining = 0;
    robot.fireLockTotal = 0;
    robot.matchLockActive = false;
  }
}

/** Manual jumps into warmup clear stale launcher locks. Normal phase transitions keep them. */
export function skipToStageState(state: RefereeRuntimeState, target: MatchStage): void {
  switch (target) {
    case MATCH_STAGE.InProgress:
      enterRunning(state);
      break;
    case MATCH_STAGE.Preparation:
      clearStaleFireLocks(state);
      enterPreparation(state);
      break;
    case MATCH_STAGE.SelfCheck:
    case MATCH_STAGE.Countdown5s:
      state.stage = target;
      clearStaleFireLocks(state);
      resetPracticeRuneState(state);
      if (target === MATCH_STAGE.SelfCheck) enterSelfCheck(state);
      else enterCountdown(state);
      break;
  }
  state.sequence++;
}

export function pauseMatchState(state: RefereeRuntimeState): void {
  if (state.stage !== MATCH_STAGE.Paused && state.stage !== MATCH_STAGE.Settlement) {
    state.pausedFrom = state.stage;
    state.stage = MATCH_STAGE.Paused;
    emitRefereeEvent(state, 'match_paused', '官方暂停，比赛计时已冻结', 'info', 0);
    state.sequence++;
  }
}

export function resumeMatchState(state: RefereeRuntimeState): void {
  if (state.stage === MATCH_STAGE.Paused) {
    state.stage = state.pausedFrom;
    emitRefereeEvent(state, 'match_resumed', '比赛已恢复', 'success', 0);
    state.sequence++;
  }
}

export function resetMatchState(
  state: RefereeRuntimeState,
  defaultRobotsOffline: boolean,
  preservedOnlineRobotIds?: Iterable<number>,
): void {
  state.stage = MATCH_STAGE.NotStarted;
  state.pausedFrom = MATCH_STAGE.InProgress;
  state.phaseRemaining = 0;
  resetRoundRuntimeState(state, defaultRobotsOffline || preservedOnlineRobotIds !== undefined);
  if (preservedOnlineRobotIds) {
    for (const id of preservedOnlineRobotIds) {
      const robot = state.robots.get(id);
      if (!robot) continue;
      robot.isOnline = true;
      robot.participated = true;
      robot.forcedLogin = false;
    }
  }
  state.resetSequence++;
  state.sequence++;
}

export function abortMatchState(state: RefereeRuntimeState, manualWinner?: 'red' | 'blue'): void {
  settleMatchState(
    state, manualWinner ?? null,
    manualWinner ? MatchWinReasonCode.ManualDecision : MatchWinReasonCode.Aborted,
  );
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
    step = splitAtFieldBoundary(state, step);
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
    if (state.stage === MATCH_STAGE.Settlement) break;
    expireFieldActivations(state, callbacks);
    advanceRuneState(state, step, callbacks);
    updateRuneOpportunitiesState(state);

    remaining -= step;
    if (!timed) continue;
    state.phaseRemaining = Math.max(0, state.phaseRemaining - step);
    if (state.phaseRemaining <= 1e-9) {
      advancePhaseState(state);
    }
  }
}

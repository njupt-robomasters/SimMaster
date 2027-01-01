import {
  isReservedAerialSeat,
  SENTRY_CARD_CUT_SECONDS,
  YELLOW_CARD_SCREEN_SECONDS,
} from './RuleSet2027';
import {
  emitRefereeEvent,
  getTeamState,
  isInMatchStage,
  isSentryId,
  MATCH_STAGE,
  type RefereeRuntimeState,
  type RobotInternalState,
} from './refereeInternalTypes';
import { recordRobotDamageSource } from './refereeDamageAccounting';
import { creditDamageState, isLivingCompetitor, refreshFieldRewards } from './refereeProgression';
import { clearDeathState, onRobotDeathState } from './refereeRespawn';
import { checkImmediateWinnerState } from './refereeSettlement';
import { awardDisadvantageCompensationState } from './refereeTeamEconomy';

const POWER_CUT_SECONDS = 5;
const YELLOW_WINDOW_SECONDS = 30;
const YELLOW_LIMIT = 3;

/** RMUC §5.1.4 / RMUL §3.3.1.4. A power trip affects only the chassis rail. */
export function applyChassisOverpowerState(state: RefereeRuntimeState, robotId: number): boolean {
  if (state.stage !== MATCH_STAGE.Preparation && state.stage !== MATCH_STAGE.InProgress) return false;
  const robot = state.robots.get(robotId);
  if (!robot || !isLivingCompetitor(robot) || robot.overpowerRemainingSeconds > 0) return false;
  if (robot.chassisPowerWatts >= 65535) return false;
  robot.chassisCutSeconds = Math.max(robot.chassisCutSeconds, POWER_CUT_SECONDS);
  robot.overpowerRemainingSeconds = POWER_CUT_SECONDS;
  emitRefereeEvent(
    state,
    'chassis_overpower',
    `[#${robotId}] 当前机器人功率已超限`,
    'error',
    robot.team === 'red' ? 1 : 2,
  );
  state.sequence++;
  return true;
}

/** Reconstruct just the sentry card cut when clearing a warmup power trip. */
export function sentryCardCutSeconds(robot: RobotInternalState): number {
  if (!isSentryId(robot.id)) return 0;
  const elapsed = YELLOW_WINDOW_SECONDS - robot.yellowWindowSeconds;
  const remaining = SENTRY_CARD_CUT_SECONDS - elapsed;
  return remaining > 1e-8 ? remaining : 0;
}

function canReceiveCard(robot: RobotInternalState): boolean {
  return !robot.ejected && !robot.pendingRedCard && !isReservedAerialSeat(robot.id);
}

function inSelfCheck(state: RefereeRuntimeState): boolean {
  return (state.stage === MATCH_STAGE.Paused ? state.pausedFrom : state.stage) === MATCH_STAGE.SelfCheck;
}

function deductYellowHp(state: RefereeRuntimeState, robot: RobotInternalState, percent: number): number {
  if (!robot.participated || robot.hp <= 1) return 0;
  const damage = Math.min(robot.hp - 1, Math.round((robot.maxHp * percent) / 100));
  robot.hp -= damage;
  recordRobotDamageSource(state, robot, 'penalty', damage);
  return damage;
}

function penalizeTeammate(
  state: RefereeRuntimeState,
  robot: RobotInternalState,
  offenderId: number,
): number {
  robot.screenBlockSeconds += 2;
  robot.penaltyPercent = 5;
  robot.penaltyOffenderId = offenderId;
  return deductYellowHp(state, robot, robot.penaltyPercent);
}

type CardLosses = { red: number; blue: number };

/** Resolve both teams' deductions before XP can raise either side's HP ceiling. */
function creditCardLosses(state: RefereeRuntimeState, losses: CardLosses): void {
  if (!isInMatchStage(state)) return;
  for (const team of ['red', 'blue'] as const) {
    const loss = losses[team];
    if (loss > 0) creditDamageState(state, null, team, loss, loss * 4);
  }
}

export function issueYellowCardState(state: RefereeRuntimeState, robotId: number): boolean {
  const robot = state.robots.get(robotId);
  if (state.stage === MATCH_STAGE.Settlement || !robot || !canReceiveCard(robot)) return false;
  robot.yellowCards++;
  const losses = { red: 0, blue: 0 };
  for (const teammate of state.robots.values()) {
    if (teammate === robot || teammate.team !== robot.team || !isLivingCompetitor(teammate)) continue;
    losses[robot.team] += penalizeTeammate(state, teammate, robotId);
  }

  // The third yellow also affects teammates. An immediate ejection consumes all
  // remaining HP in one deduction and the red card becomes the latest warning.
  if (robot.yellowCards >= YELLOW_LIMIT && !inSelfCheck(state)) {
    ejectRobots(state, [robot], losses);
    return true;
  }

  const percent = robot.yellowWindowSeconds > 0 ? 30 : 15;
  robot.yellowWindowSeconds = YELLOW_WINDOW_SECONDS;
  if (isSentryId(robotId)) {
    robot.chassisCutSeconds = Math.max(robot.chassisCutSeconds, SENTRY_CARD_CUT_SECONDS);
  } else {
    robot.screenBlockSeconds += YELLOW_CARD_SCREEN_SECONDS;
    robot.penaltyPercent = percent;
    robot.penaltyOffenderId = robotId;
  }
  losses[robot.team] += deductYellowHp(state, robot, percent);
  creditCardLosses(state, losses);
  getTeamState(state, robot.team).warning = {
    level: 2, offendingRobotId: robotId, count: robot.yellowCards,
  };
  if (robot.yellowCards >= YELLOW_LIMIT) robot.pendingRedCard = true;
  const message = robot.pendingRedCard
    ? `[#${robotId}] 黄牌已累计${YELLOW_LIMIT}张，开赛后罚下`
    : robot.yellowCards === YELLOW_LIMIT - 1
      ? `[#${robotId}] 黄牌已累计${robot.yellowCards}张，再次收到将罚下机器人`
      : `[#${robotId}] 黄牌已累计${robot.yellowCards}张，累计达${YELLOW_LIMIT}张将罚下机器人`;
  emitRefereeEvent(state, 'yellow_card', message, 'error', robot.team === 'red' ? 1 : 2);
  state.sequence++;
  return true;
}

export function issueDualYellowCardState(state: RefereeRuntimeState): boolean {
  if (state.stage === MATCH_STAGE.Settlement) return false;
  const losses = { red: 0, blue: 0 };
  let affected = false;
  for (const robot of state.robots.values()) {
    if (!isLivingCompetitor(robot)) continue;
    affected = true;
    losses[robot.team] += penalizeTeammate(state, robot, 0);
  }
  if (!affected) return false;
  creditCardLosses(state, losses);
  for (const team of [state.red, state.blue]) {
    team.dualYellowCards++;
    team.warning = { level: 1, offendingRobotId: 0, count: team.dualYellowCards };
  }
  emitRefereeEvent(state, 'yellow_both', '双方黄牌警告', 'error', 0);
  state.sequence++;
  return true;
}

function lockEjectedRobot(robot: RobotInternalState): void {
  robot.pendingRedCard = false;
  robot.ejected = true;
  robot.yellowWindowSeconds = 0;
  robot.screenBlockSeconds = 0;
  robot.penaltyPercent = 0;
  robot.penaltyOffenderId = 0;
  robot.respawnRemaining = 0;
  robot.respawnTotal = 0;
  robot.matchLockActive = true;
  robot.chassisCutSeconds = 0;
  robot.overpowerRemainingSeconds = 0;
  robot.canBuyHere = false;
  robot.captureSeconds = 0;
  robot.captureHoldSeconds = 0;
  robot.buffs = [];
}

/** Ejections at one instant must resolve together before checking control or 1v1 HP. */
function ejectRobots(
  state: RefereeRuntimeState,
  robots: RobotInternalState[],
  losses: CardLosses = { red: 0, blue: 0 },
): void {
  const deaths: RobotInternalState[] = [];
  for (const robot of robots) {
    lockEjectedRobot(robot);
    if (isInMatchStage(state) && robot.participated && robot.hp > 0) {
      losses[robot.team] += robot.hp;
      recordRobotDamageSource(state, robot, 'penalty', robot.hp);
      deaths.push(robot);
    } else {
      clearDeathState(state, robot);
    }
    getTeamState(state, robot.team).warning = { level: 3, offendingRobotId: robot.id, count: 1 };
    const teamZh = robot.team === 'red' ? '红方' : '蓝方';
    emitRefereeEvent(state, 'red_card', `${teamZh}${robot.id % 100}号机器人违规罚下`, 'error', 0);
  }
  creditCardLosses(state, losses);
  for (const robot of deaths) onRobotDeathState(state, robot, null);
  if (deaths.length === 0) refreshFieldRewards(state);
  else awardDisadvantageCompensationState(state);
  checkImmediateWinnerState(state);
  state.sequence++;
}

function issueRedCards(state: RefereeRuntimeState, robots: RobotInternalState[]): boolean {
  if (state.stage === MATCH_STAGE.Settlement || robots.length === 0) return false;
  if (inSelfCheck(state)) {
    for (const robot of robots) robot.pendingRedCard = true;
    state.sequence++;
  } else {
    ejectRobots(state, robots);
  }
  return true;
}

export function issueRedCardState(state: RefereeRuntimeState, robotId: number): boolean {
  const robot = state.robots.get(robotId);
  return !!robot && canReceiveCard(robot) && issueRedCards(state, [robot]);
}

export function issueAllRedCardsState(state: RefereeRuntimeState): boolean {
  return issueRedCards(state, Array.from(state.robots.values()).filter(canReceiveCard));
}

export function applyPendingRedCardsState(state: RefereeRuntimeState): void {
  if (state.stage !== MATCH_STAGE.InProgress) return;
  const pending = Array.from(state.robots.values()).filter((robot) => robot.pendingRedCard);
  if (pending.length > 0) ejectRobots(state, pending);
}

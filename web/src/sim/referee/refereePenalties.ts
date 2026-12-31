import {
  emitRefereeEvent,
  isRobotAlive,
  isSentryId,
  MATCH_STAGE,
  type RefereeRuntimeState,
  type RobotInternalState,
} from './refereeInternalTypes';
import { recordRobotDamageSource } from './refereeDamageAccounting';
import { enterCombatState, refreshFieldRewards } from './refereeProgression';
import { clearRespawnProtection } from './refereeRespawn';
import { checkImmediateWinnerState } from './refereeSettlement';
import { cancelPendingSupplies } from './refereeSupply';

/**
 * 2027 UC §5.1.4 / UL §3.3.1.4:
 * 5-second chassis power cut in BOTH Preparation and InProgress.
 * Non-lethal 1 HP penalty applied ONLY in InProgress.
 */
export function applyChassisOverpowerState(state: RefereeRuntimeState, robotId: number): boolean {
  if (state.stage !== MATCH_STAGE.Preparation && state.stage !== MATCH_STAGE.InProgress) {
    return false;
  }
  const robot = state.robots.get(robotId);
  if (!robot || !isRobotAlive(robot) || !robot.isOnline || robot.chassisCutSeconds > 0) {
    return false;
  }
  if (state.stage === MATCH_STAGE.InProgress && robot.hp > 1) {
    robot.hp--;
    recordRobotDamageSource(robot, 'overpower', 1);
    enterCombatState(state, robot);
  }
  robot.chassisCutSeconds = 5.0;
  robot.overpowerRemainingSeconds = 5.0;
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

const YELLOW_WINDOW_SECONDS = 30;
const SENTRY_CARD_CUT_SECONDS = 2;

/** The synced card window keeps this timer independent of an overlapping power trip. */
export function sentryCardCutSeconds(robot: RobotInternalState): number {
  if (!isSentryId(robot.id)) return 0;
  const elapsed = YELLOW_WINDOW_SECONDS - robot.yellowWindowSeconds;
  const remaining = SENTRY_CARD_CUT_SECONDS - elapsed;
  return remaining > 1e-8 ? remaining : 0;
}

function deductCardHp(robot: RobotInternalState, percent: number): void {
  const deduct = Math.round((robot.maxHp * percent) / 100);
  const previous = robot.hp;
  robot.hp = Math.max(1, previous - deduct);
  recordRobotDamageSource(robot, 'penalty', previous - robot.hp);
}

function penalizeTeammate(robot: RobotInternalState, offenderId: number): void {
  const percent = 5;
  deductCardHp(robot, percent);
  robot.screenBlockSeconds += 2;
  robot.penaltyPercent = percent;
  robot.penaltyOffenderId = offenderId;
}

export function issueYellowCardState(state: RefereeRuntimeState, robotId: number): boolean {
  const robot = state.robots.get(robotId);
  if (!robot || robot.ejected) return false;
  robot.yellowCards++;
  enterCombatState(state, robot);
  // 2027 CardPenalty.cs parity: 3 yellow cards auto-escalate to permanent red-card ejection.
  const limit = 3;
  if (robot.yellowCards >= limit) {
    return issueRedCardState(state, robotId);
  }
  const percent = robot.yellowWindowSeconds > 0 ? 30 : 15;
  robot.yellowWindowSeconds = YELLOW_WINDOW_SECONDS;
  if (isSentryId(robotId)) {
    robot.chassisCutSeconds = Math.max(robot.chassisCutSeconds, SENTRY_CARD_CUT_SECONDS);
  } else {
    robot.screenBlockSeconds += 5.0;
    robot.penaltyPercent = percent;
    robot.penaltyOffenderId = robotId;
  }
  if (robot.hp > 0) deductCardHp(robot, percent);

  // Teammates take a smaller non-lethal penalty, including a sentry teammate.
  for (const teammate of state.robots.values()) {
    if (teammate.id === robotId || teammate.team !== robot.team || !isRobotAlive(teammate)) {
      continue;
    }
    penalizeTeammate(teammate, robotId);
  }

  const cardMsg =
    robot.yellowCards >= limit - 1
      ? `[#${robotId}] 黄牌已累计${robot.yellowCards}张，再次收到将罚下机器人`
      : `[#${robotId}] 黄牌已累计${robot.yellowCards}张，累计达${limit}张将罚下机器人`;
  emitRefereeEvent(
    state,
    'yellow_card',
    cardMsg,
    'error',
    robot.team === 'red' ? 1 : 2,
  );
  state.sequence++;
  return true;
}

/**
 * Legacy CardPenalty.cs (`target == null`) & Rulebook Table 7-2 dual yellow card (`双方黄牌`):
 * Applies -5% max HP (min 1 HP floor for alive robots) + 2s screen block across both teams with `penaltyOffenderId = 0`.
 */
export function issueDualYellowCardState(state: RefereeRuntimeState): boolean {
  let affected = false;
  for (const robot of state.robots.values()) {
    if (!isRobotAlive(robot) || !robot.isOnline) continue;
    affected = true;
    enterCombatState(state, robot);
    penalizeTeammate(robot, 0);
  }
  if (!affected) return false;
  emitRefereeEvent(state, 'yellow_both', '双方黄牌警告', 'error', 0);
  state.sequence++;
  return true;
}

export function issueRedCardState(state: RefereeRuntimeState, robotId: number): boolean {
  const robot = state.robots.get(robotId);
  if (!robot || robot.ejected) return false;
  robot.ejected = true;
  robot.yellowWindowSeconds = 0;
  robot.screenBlockSeconds = 0;
  robot.penaltyPercent = 0;
  robot.penaltyOffenderId = 0;
  const prevHp = robot.hp;
  robot.hp = 0;
  if (prevHp > 0) recordRobotDamageSource(robot, 'penalty', prevHp);
  robot.respawnRemaining = 0;
  robot.respawnTotal = 0;
  robot.heat = 0;
  robot.heatAtLock = 0;
  robot.heatLockActive = false;
  robot.matchLockActive = true;
  cancelPendingSupplies(state, robot);
  clearRespawnProtection(robot);
  robot.chassisCutSeconds = 0;
  robot.overpowerRemainingSeconds = 0;
  robot.canBuyHere = false;
  robot.captureSeconds = 0;
  robot.captureHoldSeconds = 0;
  robot.healingAccumulator = 0;
  robot.buffs = [];
  state.crossings.delete(robotId);
  state.lastCard.delete(robotId);
  const teamZh = robot.team === 'red' ? '红方' : '蓝方';
  emitRefereeEvent(
    state,
    'red_card',
    `${teamZh}${robotId % 100}号机器人违规罚下`,
    'error',
    0,
  );
  refreshFieldRewards(state);
  checkImmediateWinnerState(state);
  state.sequence++;
  return true;
}

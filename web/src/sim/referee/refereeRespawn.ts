import { getImmediateRespawnCost2027, RefereeBuffSource } from './RuleSet2027';
import {
  emitRefereeEvent,
  getLogisticsLambdaForTeam,
  getTeamState,
  isPracticeStage,
  isRobotAlive,
  MATCH_STAGE,
  oppositeTeam,
  type RefereeActionResult,
  type RefereeRuntimeState,
  type RobotInternalState,
} from './refereeInternalTypes';
import { creditKillExperience, refreshFieldRewards } from './refereeProgression';
import { checkImmediateWinnerState } from './refereeSettlement';
import { cancelPendingSupplies } from './refereeSupply';

export function clearRespawnProtection(robot: RobotInternalState): void {
  robot.weaknessRemaining = 0;
  robot.weaknessTotal = 0;
  robot.invulnerableRemaining = 0;
  robot.invulnerableTotal = 0;
  robot.invulnerableElapsed = 0;
  robot.invulnerableFromReadBarRespawn = false;
  robot.respawnPowerBoostRemaining = 0;
}

function setRespawnProtection(robot: RobotInternalState, readBar: boolean): void {
  const seconds = readBar ? 30 : 3;
  robot.respawnRemaining = 0;
  robot.respawnTotal = 0;
  robot.invulnerableRemaining = seconds;
  robot.invulnerableTotal = seconds;
  robot.invulnerableElapsed = 0;
  robot.invulnerableFromReadBarRespawn = readBar;
  robot.weaknessRemaining = seconds;
  robot.weaknessTotal = seconds;
  robot.respawnPowerBoostRemaining = readBar ? 0 : 4;
}

function calculateRespawnSeconds(state: RefereeRuntimeState, robot: RobotInternalState): number {
  if (state.rules.arenaId === 'rmul2027_3v3') {
    const diff =
      getTeamState(state, oppositeTeam(robot.team)).control - getTeamState(state, robot.team).control;
    const factor = diff >= 400 ? 0.5 : diff >= 200 ? 0.67 : 1.0;
    return (5.0 + robot.respawnCount * 5.0) * factor;
  }
  const baseSeconds = 10.0 + Math.round(state.matchElapsed / 10.0) + robot.respawnCount * 20.0;
  const lambda = getLogisticsLambdaForTeam(state, robot.team);
  return baseSeconds / Math.max(0.5, lambda);
}

export function onRobotDeathState(
  state: RefereeRuntimeState,
  victim: RobotInternalState,
  attacker: RobotInternalState | null,
): void {
  victim.hp = 0;
  victim.heat = 0;
  victim.heatAtLock = 0;
  victim.heatLockActive = false;
  cancelPendingSupplies(state, victim);
  clearRespawnProtection(victim);
  victim.canBuyHere = false;
  // RMUC 2027 §5.6.4.9 & Native OnRobotDeath: enemy fortress captureSeconds is retained
  // (paused) for 3s after death via advanceFieldState, never cleared immediately on death.
  victim.healingAccumulator = 0;
  victim.buffs = victim.buffs.filter((b) => b.sourceCode === RefereeBuffSource.PowerRune);

  refreshFieldRewards(state);
  if (attacker && attacker.team !== victim.team) {
    attacker.kills++;
    const isFirstBlood =
      state.stage === MATCH_STAGE.InProgress && !state.firstBloodClaimed;
    if (isFirstBlood) state.firstBloodClaimed = true;
    emitRefereeEvent(
      state,
      'robot_destroyed',
      isFirstBlood
        ? `[#${attacker.id}] 击毁 [#${victim.id}]（第一滴血）`
        : `[#${attacker.id}] 击毁 [#${victim.id}]`,
      'warn',
      0,
    );
  } else {
    emitRefereeEvent(state, 'robot_destroyed', `[#${victim.id}] 战亡`, 'warn', 0);
  }
  state.crossings.delete(victim.id);
  state.lastCard.delete(victim.id);

  if (state.rules.arenaId === 'rmul2027_3v3') {
    const team = getTeamState(state, victim.team);
    team.control = Math.max(0, team.control - 10);
  }

  creditKillExperience(state, attacker, victim);
  victim.respawnRemaining = state.rules.allowsRespawn
    ? calculateRespawnSeconds(state, victim)
    : 0;
  victim.respawnTotal = victim.respawnRemaining;
  checkImmediateWinnerState(state);
}

export function beginRespawnState(state: RefereeRuntimeState, robotId: number): boolean {
  const robot = state.robots.get(robotId);
  if (
    !robot ||
    isRobotAlive(robot) ||
    robot.ejected ||
    !robot.isOnline ||
    !state.rules.allowsRespawn ||
    state.rules.isFreeRoam ||
    state.stage === MATCH_STAGE.Paused ||
    state.stage === MATCH_STAGE.Settlement ||
    robot.respawnRemaining > 0.05
  ) {
    return false;
  }
  const revivedFraction = state.rules.arenaId === 'rmul2027_3v3' ? 0.2 : 0.1;
  robot.hp = Math.max(1, Math.round(robot.maxHp * revivedFraction));
  setRespawnProtection(robot, true);
  if (state.rules.arenaId === 'rmul2027_3v3') robot.respawnCount++;
  const teamZh = robot.team === 'red' ? '红方' : '蓝方';
  emitRefereeEvent(state, 'respawned', `${teamZh}${robotId % 100}号机器人已复活`, 'success', 0);
  state.sequence++;
  return true;
}

export function buyRespawnState(state: RefereeRuntimeState, robotId: number): RefereeActionResult {
  const robot = state.robots.get(robotId);
  if (
    state.stage === MATCH_STAGE.Settlement ||
    state.stage === MATCH_STAGE.Paused ||
    state.rules.arenaId !== 'rmuc2027_7v7' ||
    !robot ||
    isRobotAlive(robot) ||
    robot.ejected ||
    !robot.isOnline
  ) {
    return { accepted: false, reason: 'Immediate respawn is unavailable.', amount: 0, delaySeconds: 0 };
  }
  const practice = isPracticeStage(state);
  const cost = getImmediateRespawnCost2027(state.matchElapsed, robot.level);
  const team = getTeamState(state, robot.team);
  if (!practice && team.gold < cost) {
    return { accepted: false, reason: 'Insufficient gold.', amount: 0, delaySeconds: 0 };
  }
  if (!practice) team.gold -= cost;
  robot.hp = robot.maxHp;
  setRespawnProtection(robot, false);
  robot.respawnCount++;
  const actualCost = practice ? 0 : cost;
  emitRefereeEvent(
    state,
    'buy_respawn',
    `${robotId % 100}号机器人兑换立即复活，消耗${actualCost}金币`,
    'info',
    robot.team === 'red' ? 1 : 2,
  );
  state.sequence++;
  return { accepted: true, reason: '', amount: cost, delaySeconds: 0 };
}

export function respawnOutsideMatchState(state: RefereeRuntimeState, robotId: number): boolean {
  const robot = state.robots.get(robotId);
  if (!isPracticeStage(state) || !robot || isRobotAlive(robot) || !robot.isOnline || robot.ejected) {
    return false;
  }
  robot.hp = robot.maxHp;
  robot.respawnRemaining = 0;
  robot.respawnTotal = 0;
  clearRespawnProtection(robot);
  const teamZh = robot.team === 'red' ? '红方' : '蓝方';
  emitRefereeEvent(state, 'respawned', `${teamZh}${robotId % 100}号机器人已复活`, 'success', 0);
  state.sequence++;
  return true;
}

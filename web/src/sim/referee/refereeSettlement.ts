import { ENTITY_IDS_2027, MatchWinReasonCode } from './RuleSet2027';
import { resetRobotDamageBreakdown } from './refereeDamageAccounting';
import {
  emitRefereeEvent,
  isInMatchStage,
  isPracticeStage,
  isRobotAlive,
  MATCH_STAGE,
  oppositeTeam,
  type RefereeRuntimeState,
} from './refereeInternalTypes';
import { isLivingCompetitor } from './refereeProgression';

type Team = 'red' | 'blue';

export function displayedControl(state: RefereeRuntimeState, value: number): number {
  return state.rules.arenaId === 'rmul2027_3v3'
    ? Math.max(0, Math.ceil(value - 1e-8)) || 0
    : Math.max(0, Math.floor(value + 1e-8)) || 0;
}

function sumLivingHp(state: RefereeRuntimeState, team: Team): number {
  let sum = 0;
  for (const r of state.robots.values()) {
    if (r.team === team && isLivingCompetitor(r)) sum += r.hp;
  }
  return sum;
}

function laterTimeWinner(red: number | null, blue: number | null): Team | null {
  if (red === null) return blue === null ? null : 'red';
  if (blue === null) return 'blue';
  return red === blue ? null : red > blue ? 'red' : 'blue';
}

function earlierTimeWinner(red: number | null, blue: number | null): Team | null {
  if (red === null) return blue === null ? null : 'blue';
  if (blue === null) return 'red';
  return red === blue ? null : red < blue ? 'red' : 'blue';
}

const MATCH_END_REASON_ZH: Readonly<Record<number, string>> = {
  [MatchWinReasonCode.BaseDestroyed]: '敌方基地被摧毁',
  [MatchWinReasonCode.AllAnnihilated]: '对方战车全部战亡',
  [MatchWinReasonCode.VpZero]: '对方控制度归零',
  [MatchWinReasonCode.HigherVp]: '按控制度判定',
  [MatchWinReasonCode.HigherBaseHp]: '按基地剩余血量判定',
  [MatchWinReasonCode.HigherOutpostHp]: '按前哨站剩余血量判定',
  [MatchWinReasonCode.HigherDamage]: '按总攻击伤害判定',
  [MatchWinReasonCode.HigherLivingHp]: '按存活总血量判定',
  [MatchWinReasonCode.EarlierFirstDamage]: '按首次扣血时间判定',
  [MatchWinReasonCode.HigherAmmoFired]: '按总发弹量判定',
  [MatchWinReasonCode.EarlierFirstShot]: '按首次发弹时间判定',
  [MatchWinReasonCode.HigherControl]: '按累计控制度判定',
};

export function emitMatchEndEvent(state: RefereeRuntimeState): void {
  if (state.winReason === MatchWinReasonCode.Aborted || state.aborted) {
    emitRefereeEvent(state, 'match_end', '比赛已中止', 'warn', 0);
    return;
  }
  if (!state.winner) {
    emitRefereeEvent(state, 'match_end', '比赛结束，双方平局', 'info', 0);
    return;
  }
  const teamZh = state.winner === 'red' ? '红方' : '蓝方';
  if (state.winReason === MatchWinReasonCode.ManualDecision) {
    const loser = oppositeTeam(state.winner);
    const forfeit = state[loser].warning?.level === 4;
    const verdict = forfeit
      ? `${loser === 'red' ? '红方' : '蓝方'}判负，${teamZh}获胜`
      : `主裁判判定${teamZh}获胜`;
    emitRefereeEvent(state, forfeit ? `match_forfeit_${loser}` : 'match_end', `比赛结束，${verdict}`, 'info', 0);
    return;
  }
  const reasonZh = MATCH_END_REASON_ZH[state.winReason];
  emitRefereeEvent(
    state,
    'match_end',
    reasonZh ? `比赛结束，${teamZh}获胜（${reasonZh}）` : `比赛结束，${teamZh}获胜`,
    'info',
    0,
  );
}

/** Replacing a verdict transfers at most the single point awarded for this round. */
export function settleMatchState(
  state: RefereeRuntimeState,
  winner: Team | null,
  reason: MatchWinReasonCode,
  forfeit = false,
): void {
  const previous = state.stage === MATCH_STAGE.Settlement ? state.winner : null;
  if (previous !== winner) {
    if (previous === 'red') state.redScore = Math.max(0, state.redScore - 1);
    if (previous === 'blue') state.blueScore = Math.max(0, state.blueScore - 1);
    if (winner === 'red') state.redScore++;
    if (winner === 'blue') state.blueScore++;
  }
  for (const team of [state.red, state.blue]) {
    if (team.warning?.level === 4) team.warning = null;
  }
  if (forfeit && winner) {
    state[oppositeTeam(winner)].warning = { level: 4, offendingRobotId: 0, count: 1 };
  }
  state.winner = winner;
  state.winReason = reason;
  state.aborted = reason === MatchWinReasonCode.Aborted;
  state.stage = MATCH_STAGE.Settlement;
  state.phaseRemaining = 0;
  emitMatchEndEvent(state);
  state.sequence++;
}

/** RMUC and RMUL penalties tables prescribe full-duration results before play begins. */
function applyPreMatchForfeit(state: RefereeRuntimeState, loser: Team): void {
  const { arenaId, baseHp, outpostHp, initialControl, matchSeconds } = state.rules;
  const winnerControl = arenaId === 'rmuc2027_7v7' ? 1680 : initialControl;
  state.matchElapsed = matchSeconds;
  state.matchRemaining = 0;
  state.firstBloodClaimed = false;
  for (const team of [state.red, state.blue]) {
    team.baseHp = baseHp;
    team.minimumBaseHp = baseHp;
    team.outpostHp = outpostHp;
    team.control = team.team === loser ? 0 : winnerControl;
    team.damageDealt = 0;
    team.ammoFired = 0;
    team.firstDamageTime = null;
    team.firstShotTime = null;
  }
  for (const robot of state.robots.values()) {
    const lostDuel = arenaId === 'rmul2027_1v1' && robot.team === loser;
    robot.hp = robot.ejected || lostDuel ? 0 : robot.maxHp;
    robot.pendingRedCard = false;
    robot.respawnRemaining = 0;
    robot.respawnTotal = 0;
    robot.lastCombatActionTime = null;
    robot.damageDealt = 0;
    robot.kills = 0;
    resetRobotDamageBreakdown(robot);
  }
}

export function issueForfeitState(state: RefereeRuntimeState, loser: Team): boolean {
  if (state.rules.isFreeRoam) return false;
  if (state.stage === MATCH_STAGE.Settlement && state[loser].warning?.level === 4) return false;
  if (isPracticeStage(state)) {
    applyPreMatchForfeit(state, loser);
  } else if (state.rules.arenaId === 'rmul2027_3v3') {
    state[loser].control = 0;
  }
  settleMatchState(state, oppositeTeam(loser), MatchWinReasonCode.ManualDecision, true);
  return true;
}

export function checkImmediateWinnerState(state: RefereeRuntimeState): boolean {
  if (!isInMatchStage(state)) return false;
  let redLost: boolean;
  let blueLost: boolean;
  let reason: MatchWinReasonCode;
  switch (state.rules.arenaId) {
    case 'rmul2027_1v1':
      redLost = !isRobotAlive(state.robots.get(ENTITY_IDS_2027.RED_INFANTRY_3)!);
      blueLost = !isRobotAlive(state.robots.get(ENTITY_IDS_2027.BLUE_INFANTRY_3)!);
      reason = MatchWinReasonCode.AllAnnihilated;
      break;
    case 'rmul2027_3v3':
      redLost = state.red.control <= 0;
      blueLost = state.blue.control <= 0;
      reason = MatchWinReasonCode.VpZero;
      break;
    case 'rmuc2027_7v7':
      redLost = state.red.baseHp <= 0;
      blueLost = state.blue.baseHp <= 0;
      reason = MatchWinReasonCode.BaseDestroyed;
      break;
    default:
      return false;
  }
  if (!redLost && !blueLost) return false;
  const winner = redLost && blueLost ? null : redLost ? 'blue' : 'red';
  settleMatchState(state, winner, winner ? reason : MatchWinReasonCode.Draw);
  return true;
}

/**
 * 2027 timed tie-breakers:
 * - 1V1: HigherLivingHp -> EarlierFirstDamage -> HigherAmmoFired -> EarlierFirstShot -> Draw
 * - 3V3: HigherVp -> HigherDamage -> HigherLivingHp -> Draw
 * - 7V7: HigherControl -> HigherDamage -> HigherLivingHp -> Draw
 */
export function determineTimedWinnerState(state: RefereeRuntimeState): Team | null {
  const decide = (redVal: number, blueVal: number, reason: MatchWinReasonCode) => {
    state.winReason = reason;
    return redVal === blueVal ? null : redVal > blueVal ? 'red' : 'blue';
  };

  if (state.rules.arenaId === 'rmul2027_1v1') {
    const red = state.robots.get(ENTITY_IDS_2027.RED_INFANTRY_3)!;
    const blue = state.robots.get(ENTITY_IDS_2027.BLUE_INFANTRY_3)!;
    if (red.hp !== blue.hp) return decide(red.hp, blue.hp, MatchWinReasonCode.HigherLivingHp);
    if (state.red.firstDamageTime !== state.blue.firstDamageTime) {
      state.winReason = MatchWinReasonCode.EarlierFirstDamage;
      return laterTimeWinner(state.red.firstDamageTime, state.blue.firstDamageTime);
    }
    if (red.hp === red.maxHp && blue.hp === blue.maxHp) {
      if (state.red.ammoFired !== state.blue.ammoFired) {
        return decide(state.red.ammoFired, state.blue.ammoFired, MatchWinReasonCode.HigherAmmoFired);
      }
      if (state.red.firstShotTime !== state.blue.firstShotTime) {
        state.winReason = MatchWinReasonCode.EarlierFirstShot;
        return earlierTimeWinner(state.red.firstShotTime, state.blue.firstShotTime);
      }
    }
    state.winReason = MatchWinReasonCode.Draw;
    return null;
  }

  const redControl = displayedControl(state, state.red.control);
  const blueControl = displayedControl(state, state.blue.control);

  if (redControl !== blueControl) {
    return decide(
      redControl,
      blueControl,
      state.rules.arenaId === 'rmul2027_3v3'
        ? MatchWinReasonCode.HigherVp
        : MatchWinReasonCode.HigherControl,
    );
  }

  if (state.red.damageDealt !== state.blue.damageDealt) {
    return decide(state.red.damageDealt, state.blue.damageDealt, MatchWinReasonCode.HigherDamage);
  }

  const redLivingHp = sumLivingHp(state, 'red');
  const blueLivingHp = sumLivingHp(state, 'blue');
  if (redLivingHp !== blueLivingHp) {
    return decide(redLivingHp, blueLivingHp, MatchWinReasonCode.HigherLivingHp);
  }

  state.winReason = MatchWinReasonCode.Draw;
  return null;
}

import { MatchWinReasonCode } from './RuleSet2027';
import { emitRefereeEvent, isRobotAlive, MATCH_STAGE, type RefereeRuntimeState } from './refereeInternalTypes';

export function displayedControl(state: RefereeRuntimeState, value: number): number {
  return state.rules.arenaId === 'rmul2027_3v3'
    ? Math.max(0, Math.ceil(value - 1e-8)) || 0
    : Math.max(0, Math.floor(value + 1e-8)) || 0;
}

function sumLivingHp(state: RefereeRuntimeState, team: 'red' | 'blue'): number {
  let sum = 0;
  for (const r of state.robots.values()) {
    if (r.team === team && isRobotAlive(r)) sum += r.hp;
  }
  return sum;
}

function laterTimeWinner(red: number | null, blue: number | null): 'red' | 'blue' | null {
  if (red === null) return blue === null ? null : 'red';
  if (blue === null) return 'blue';
  return red === blue ? null : red > blue ? 'red' : 'blue';
}

function earlierTimeWinner(red: number | null, blue: number | null): 'red' | 'blue' | null {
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
    emitRefereeEvent(state, 'match_end', `比赛结束，主裁判判定${teamZh}获胜`, 'info', 0);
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

/**
 * Evaluates immediate win conditions during a running match:
 * - 1V1: AllAnnihilated
 * - 3V3: VpZero (control <= 0)
 * - 7V7: BaseDestroyed (baseHp <= 0)
 */
export function checkImmediateWinnerState(state: RefereeRuntimeState): boolean {
  if (state.stage !== MATCH_STAGE.InProgress || state.rules.isFreeRoam) return false;
  let w: 'red' | 'blue' | null = null;
  let reason = MatchWinReasonCode.None;

  if (state.rules.arenaId === 'rmul2027_1v1') {
    const red = state.robots.get(3);
    const blue = state.robots.get(103);
    if (red && blue && isRobotAlive(red) !== isRobotAlive(blue)) {
      w = isRobotAlive(red) ? 'red' : 'blue';
      reason = MatchWinReasonCode.AllAnnihilated;
    }
  } else if (state.rules.arenaId === 'rmul2027_3v3') {
    if ((state.red.control <= 0) !== (state.blue.control <= 0)) {
      w = state.red.control > 0 ? 'red' : 'blue';
      reason = MatchWinReasonCode.VpZero;
    }
  } else if (state.rules.arenaId === 'rmuc2027_7v7') {
    if ((state.red.baseHp <= 0) !== (state.blue.baseHp <= 0)) {
      w = state.red.baseHp > 0 ? 'red' : 'blue';
      reason = MatchWinReasonCode.BaseDestroyed;
    }
  }

  if (w !== null) {
    state.winner = w;
    state.winReason = reason;
    state.stage = MATCH_STAGE.Settlement;
    state.phaseRemaining = 0;
    if (w === 'red') state.redScore++;
    else state.blueScore++;
    emitMatchEndEvent(state);
    state.sequence++;
    return true;
  }
  return false;
}

/**
 * Evaluates 2027 timed tie-breaker rules matching native `RefereeEngine.Scoring.cs`:
 * - 1V1: HigherLivingHp -> EarlierFirstDamage -> HigherAmmoFired -> EarlierFirstShot -> Draw
 * - 3V3: HigherVp -> HigherDamage -> HigherLivingHp -> Draw
 * - 7V7: HigherControl -> HigherDamage -> HigherLivingHp -> Draw
 */
export function determineTimedWinnerState(state: RefereeRuntimeState): 'red' | 'blue' | null {
  const decide = (redVal: number, blueVal: number, reason: MatchWinReasonCode) => {
    state.winReason = reason;
    return redVal === blueVal ? null : redVal > blueVal ? 'red' : 'blue';
  };

  if (state.rules.arenaId === 'rmul2027_1v1') {
    const red = state.robots.get(3)!;
    const blue = state.robots.get(103)!;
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

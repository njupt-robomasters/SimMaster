import { describe, expect, it } from 'vitest';
import { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
import { MatchWinReasonCode } from '@/sim/referee/RuleSet2027';
import { formatOfficialRefereeEvent } from '../../utils/officialBattleMessageFormatter';
import { settlementReason, settlementStats } from '../settlementStats';

describe('settlement comparison rows', () => {
  it('orders the arena-specific metrics around the shared combat totals', () => {
    const common = ['damage', 'kills', 'robotHp'];
    const cases = [
      ['rmuc2027_7v7', ['baseHp', 'outpostHp', ...common, 'controlPoints', 'economy']],
      ['rmul2027_3v3', ['victoryPoints', ...common]],
      ['rmul2027_1v1', ['shotsFired', ...common]],
      ['lab_flat', common],
    ] as const;
    for (const [arenaId, expected] of cases) {
      const snapshot = new RefereeEngine2027(arenaId).getSnapshot();
      const stats = settlementStats(snapshot);
      expect(stats.rows.map((row) => row.metric)).toEqual(expected);
    }
  });

  it('counts unattributed team damage without changing MVP on the winning side', () => {
    const snapshot = new RefereeEngine2027('rmul2027_3v3').getSnapshot();
    const [red, blue] = ['red', 'blue'].map((team) => snapshot.robots.filter((r) => r.team === team));
    Object.assign(red[0], { damageDealt: 135, kills: 1, hp: 42, isAlive: true, isOnline: true, hasParticipated: true });
    Object.assign(red[1], { damageDealt: 210, kills: 0, hp: 12, isAlive: false });
    Object.assign(red[2], { hp: -10, isAlive: true });
    Object.assign(blue[0], { damageDealt: 600, kills: 2 });
    const stats = settlementStats({ ...snapshot, winnerTeam: 1, redDamageDealt: 381, blueDamageDealt: 600 });
    expect(stats.mvpRobotId).toBe(red[0].robotId);
    expect(stats.maxDamage).toBe(600);
    expect(stats.rows).toContainEqual({ metric: 'damage', red: 381, blue: 600 });
    expect(stats.rows).toContainEqual({ metric: 'kills', red: 1, blue: 2 });
    expect(stats.rows.find((row) => row.metric === 'robotHp')?.red).toBe(42);
  });

  it('excludes aerial, offline, ejected and unused seats from living team HP', () => {
    const snapshot = new RefereeEngine2027('rmuc2027_7v7').getSnapshot();
    for (const robot of snapshot.robots) {
      const slot = robot.robotId % 100;
      Object.assign(robot, {
        isAlive: true, hp: 50, isOnline: slot !== 1, isRedCardEjected: slot === 3, hasParticipated: slot !== 4,
      });
    }
    expect(settlementStats(snapshot).rows).toContainEqual({ metric: 'robotHp', red: 50, blue: 50 });
  });

  it('never infers shots from magazine changes or damage', () => {
    const snapshot = new RefereeEngine2027('rmul2027_1v1').getSnapshot();
    Object.assign(snapshot.robots[0], { ammoRemaining: 137, damageDealt: 60 });
    expect(settlementStats({ ...snapshot, redAmmoFired: 0, blueAmmoFired: 7 }).rows[0]).toEqual({
      metric: 'shotsFired', red: 0, blue: 7,
    });
    expect(settlementStats({ ...snapshot, redAmmoFired: undefined }).rows[0].red).toBeUndefined();
  });

  it.each([
    ['red', 2, '红方判负', '蓝方获胜', 'Red forfeits, Blue wins'],
    ['blue', 1, '蓝方判负', '红方获胜', 'Blue forfeits, Red wins'],
  ] as const)('distinguishes a %s forfeit from a manual decision and identifies the actual winner', (
    loser, winnerTeam, verdict, outcome, english,
  ) => {
    const snapshot = new RefereeEngine2027('rmuc2027_7v7').getSnapshot();
    const manual = { ...snapshot, winnerTeam, winReasonCode: MatchWinReasonCode.ManualDecision };
    expect(settlementReason(manual).labelZh).toBe('主裁判手动判定胜负');
    const penalty = { level: 4, offendingRobotId: 0, count: 1 };
    expect(settlementReason({ ...manual, [`${loser}Warning`]: penalty }).labelZh).toBe(verdict);
    const event = { seq: 1, code: `match_forfeit_${loser}`, message: '', timestampSec: 0 };
    const context = { stage: snapshot.stage, viewerTeam: loser, localRobotId: null };
    expect(formatOfficialRefereeEvent(event, context)[0]).toMatchObject({
      message: `比赛结束，${verdict}，${outcome}`, tone: 'error',
    });
    expect(formatOfficialRefereeEvent(event, {
      ...context, language: 'en-US', viewerTeam: loser === 'red' ? 'blue' : 'red',
    })[0]).toMatchObject({
      message: `Match over: ${english}`, tone: 'success',
    });
  });
});

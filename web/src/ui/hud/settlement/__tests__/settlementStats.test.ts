import { describe, expect, it } from 'vitest';
import { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
import { settlementStats } from '../settlementStats';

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
      const stats = settlementStats(snapshot, new Map());
      expect(stats.rows.map((row) => row.metric)).toEqual(expected);
    }
  });

  it('scores all damage, counts only surviving HP and keeps MVP on the winning side', () => {
    const snapshot = new RefereeEngine2027('rmul2027_3v3').getSnapshot();
    const [red, blue] = ['red', 'blue'].map((team) => snapshot.robots.filter((r) => r.team === team));
    Object.assign(red[0], { damageDealt: 135, kills: 1, hp: 42, isAlive: true });
    Object.assign(red[1], { damageDealt: 210, kills: 0, hp: 12, isAlive: false });
    Object.assign(red[2], { hp: -10, isAlive: true });
    Object.assign(blue[0], { damageDealt: 600, kills: 2 });
    const stats = settlementStats({ ...snapshot, winnerTeam: 1 }, new Map());
    expect(stats.mvpRobotId).toBe(red[0].robotId);
    expect(stats.maxDamage).toBe(600);
    expect(stats.rows).toContainEqual({ metric: 'damage', red: 345, blue: 600 });
    expect(stats.rows).toContainEqual({ metric: 'kills', red: 1, blue: 2 });
    expect(stats.rows.find((row) => row.metric === 'robotHp')?.red).toBe(42);
  });

  it('gives explicit team and robot shot counters priority over magazine estimates', () => {
    const snapshot = new RefereeEngine2027('rmul2027_1v1').getSnapshot();
    const [red, blue] = snapshot.robots;
    const lastLive = new Map([[red.robotId, 137], [blue.robotId, 0]]);
    expect(settlementStats(snapshot, lastLive).rows[0]).toEqual({
      metric: 'shotsFired', red: 63, blue: 200,
    });
    Object.assign(red, { shotsFired: 0, ammoFired: 50 });
    Object.assign(blue, { ammoFired: 21.6 });
    expect(settlementStats(snapshot, lastLive).rows[0]).toEqual({
      metric: 'shotsFired', red: 0, blue: 22,
    });
    const totals = { ...snapshot, redAmmoFired: 53, blueShotsFired: -2 };
    expect(settlementStats(totals, lastLive).rows[0]).toEqual({
      metric: 'shotsFired', red: 53, blue: 0,
    });
  });
});

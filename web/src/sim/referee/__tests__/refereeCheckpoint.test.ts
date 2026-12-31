import { describe, expect, it, vi } from 'vitest';
import { MATCH_STAGE, RefereeBuffKind, RefereeBuffSource, RefereeEngine2027 } from '..';

const arena = 'rmuc2027_7v7';

describe('referee checkpoint boundaries', () => {
  it('keeps the local pilot online while accepting another seat’s logout', () => {
    const referee = new RefereeEngine2027(arena, () => 0, { defaultRobotsOffline: true });
    const loggedOut = { online: false, isLoggedOut: true, hasEverJoined: false };
    referee.hydrateFromMatchTick({
      robots: [{ robotId: 3, ...loggedOut }, { robotId: 103, ...loggedOut }],
    }, { preserveOnlineRobotId: 3 });
    expect(referee.getRobotInternal(3)).toMatchObject({ isOnline: true, participated: true });
    expect(referee.getRobotInternal(103)).toMatchObject({ isOnline: false, participated: false });
    expect([...referee.getCollidableRobotIds()]).toEqual([3]);
  });

  it('distinguishes an absent buff list from an empty list for the updated seats', () => {
    const referee = new RefereeEngine2027(arena);
    const buff = {
      buffKind: RefereeBuffKind.CoolingMultiplier, value: 1.5, remainingSeconds: 10,
      sourceCode: RefereeBuffSource.TerrainLeap, customSource: 'terrain.TunnelPassage',
    };
    referee.hydrateFromMatchTick({
      robots: [{ robotId: 3 }, { robotId: 103 }],
      robotBuffs: [{ robotId: 3, ...buff }, { robotId: 103, ...buff }],
    });
    const robots = [{ robotId: 3, cooling: 10 }];
    referee.hydrateFromMatchTick({ robots });
    expect(referee.getRobotSnapshot(3)?.coolingRate).toBe(15);
    referee.hydrateFromMatchTick({ robots, robotBuffs: [] });
    expect(referee.getRobotSnapshot(3)?.coolingRate).toBe(10);
    expect(referee.getRobotInternal(103)?.buffs).toHaveLength(1);
  });

  it('delivers inherited ammunition once, net of the previous debt and excluding paused time', () => {
    const referee = new RefereeEngine2027(arena);
    const delivered = vi.fn();
    referee.onSupplyDelivered = delivered;
    referee.skipToStage(MATCH_STAGE.InProgress);
    referee.hydrateFromMatchTick({
      robots: [{ robotId: 3, ammoRemaining: -7, pendingAmmo: 40, pendingAmmoDelay: 0.1 }],
    });
    referee.advance(0.05);
    referee.pause();
    referee.advance(1);
    expect(referee.getRobotInternal(3)?.ammoRemaining).toBe(-7);
    expect(delivered).not.toHaveBeenCalled();
    referee.resume();
    referee.advance(0.06);
    referee.advance(1);
    expect(referee.getRobotInternal(3)).toMatchObject({ ammoRemaining: 33, pendingAmmo: 0, pendingAmmoDelay: 0 });
    expect(delivered.mock.calls).toEqual([[3, 40, 0]]);
  });

  it('cancels both pending deliveries on ejection and reports failed healing once', () => {
    const referee = new RefereeEngine2027(arena);
    const delivered = vi.fn();
    referee.onSupplyDelivered = delivered;
    referee.skipToStage(MATCH_STAGE.InProgress);
    referee.hydrateFromMatchTick({
      robots: [{ robotId: 3, pendingAmmo: 40, pendingAmmoDelay: 1, pendingHealAmount: 80, pendingHealDelay: 2 }],
    });
    referee.issueRedCard(3);
    referee.advance(3);
    expect(referee.getRobotInternal(3)).toMatchObject({
      pendingAmmo: 0, pendingAmmoDelay: 0, pendingHealAmount: 0, pendingHealDelay: 0,
    });
    expect(referee.drainEvents().filter(event => event.code === 'remote_heal_invalid')).toHaveLength(1);
    expect(delivered).not.toHaveBeenCalled();
  });

  it.each([
    ['rmul2027_3v3', 102, -0.75],
    ['rmuc2027_7v7', 101, 0.25],
  ] as const)('round-trips the signed control remainder in %s', (id, control, controlRemainder) => {
    const referee = new RefereeEngine2027(id);
    const deputy = new RefereeEngine2027(id);
    referee.hydrateFromMatchTick({ blue: { control: 101.25, dartWindowSeconds: 0, firstShot: 0 } });
    const stats = referee.getTeamInternalStats('blue');
    expect(stats).toMatchObject({ control, controlRemainder, dartWindowSeconds: 0, firstShotTime: 0 });
    expect(referee.getSnapshot().blueControl).toBe(control);
    deputy.hydrateFromMatchTick({ blue: { control: stats.control, controlRemainder: stats.controlRemainder } });
    expect(deputy.getTeamInternalStats('blue')).toMatchObject({ control, controlRemainder });
    referee.hydrateFromMatchTick({ blue: {} });
    expect(referee.getTeamInternalStats('blue')).toMatchObject({ dartWindowSeconds: null, firstShotTime: null });
  });

  it('accounts for offline damage across substeps and clears it when the round resets', () => {
    const referee = new RefereeEngine2027(arena);
    referee.skipToStage(MATCH_STAGE.InProgress);
    referee.setRobotOnline(3, false);
    const before = referee.getRobotSnapshot(3)!.hp;
    referee.advance(1.25);
    const after = referee.getRobotSnapshot(3)!;
    const lost = before - after.hp;
    expect(lost).toBeGreaterThan(0);
    expect(after.damageBreakdown).toMatchObject({ offline: lost, moduleOffline: lost });
    referee.resetMatch([3]);
    expect(referee.getRobotSnapshot(3)?.damageBreakdown).toMatchObject({ offline: 0, moduleOffline: 0 });
  });
});

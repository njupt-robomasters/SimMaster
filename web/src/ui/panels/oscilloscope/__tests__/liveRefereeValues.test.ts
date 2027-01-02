import { describe, expect, it, vi } from 'vitest';
import { MatchStage, type MatchSnapshot, type SimPerformanceStats } from '@/contracts';
import { applyRefereeFrames } from '@/app/runtime/ScopeRefereeFrames';
import { serialFrames } from '@/app/runtime/__tests__/scopeFrameFixtures';
import { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
import { deriveLiveRefereeValues } from '@/sim/diagnostics/liveRefereeValues';
import { getSignalsForPacket, quantizeRefereeValues, SCOPE_PACKETS } from '@/sim/diagnostics/refereeSignalCatalog';

const perfStats: SimPerformanceStats = {
  worldTimeScale: 1, localRobotTimeScale: 1, physicsStepMs: 1, physicsHz: 120,
  isLocalSlowdownActive: false, engineBackend: 'fallback-kinematic',
};

function read(matchSnapshot: MatchSnapshot, selectedRobotId: number) {
  return deriveLiveRefereeValues({
    matchSnapshot, selectedRobotId, timeSec: 123, perfStats, mcuBoards: [], controlSource: 'direct',
  });
}

function match(arenaId: MatchSnapshot['arenaId'] = 'rmuc2027_7v7') {
  const referee = new RefereeEngine2027(arenaId);
  referee.skipToStage(MatchStage.InProgress);
  return referee.getSnapshot();
}

describe('2027 direct scope projection', () => {
  it('covers each field defined in the referee browser with an actual wire value', () => {
    const decoded = applyRefereeFrames({}, serialFrames);
    const names = SCOPE_PACKETS.filter(p => p.categoryId === 'referee')
      .flatMap(p => getSignalsForPacket(p.id).map(signal => signal.fieldName));
    expect(names.sort()).toEqual(Object.keys(decoded).sort());
    expect(quantizeRefereeValues(decoded)).toEqual(decoded);
  });

  it('mirrors the native opening masks for each side and distinguishes neutral RMUL control zones', () => {
    const snap = match();
    expect(read(snap, 3)).toMatchObject({ event_data: 0x88310400, event_data_2: 8 });
    expect(read(snap, 103)).toMatchObject({ event_data: 0x210c2080, event_data_2: 2 });
    const league = match('rmul2027_3v3');
    expect(read(league, 3)).toMatchObject({ event_data: 0, event_data_2: 0 });
    Object.assign(league.controlZones![0], { owner: 'blue', redActive: true, blueActive: false });
    Object.assign(league.controlZones![1], { owner: 'red', redActive: true, blueActive: true });
    Object.assign(league.controlZones![2], { owner: 'none', redActive: false, blueActive: true });
    expect(read(league, 3).event_data_2).toBe(0x02790000);
    expect(read(league, 103).event_data_2).toBe(0x01b60000);
  });

  it('holds effective activations independently of RFID and respects visibility, team rune size and dual activation', () => {
    const snap = match();
    const red = snap.robots.find(r => r.robotId === 3)!;
    const blue = snap.robots.find(r => r.robotId === 103)!;
    Object.assign(red, { activeZoneMask: 1 | (1 << 6) | (1 << 10), rfidMask1: 0, isOnline: true });
    Object.assign(blue, { activeZoneMask: 1 << 6, isOnline: true });
    Object.assign(snap.rune, { redStage: 2, redLarge: false, isLarge: true, blueStage: 1, blueLarge: true });
    expect(read(snap, 3)).toMatchObject({ event_data: (0x88310400 | 3 | 1 << 17 | 1 << 18) >>> 0, rfid_status: 0 });
    expect(read(snap, 103).event_data).toBe(0x210c2080 | 2 << 3);
    const redBase = snap.territories.find(t => t.team === 'red' && t.kind === 1)!;
    redBase.temporaryOwner = 'blue';
    red.activeZoneMask = (red.activeZoneMask ?? 0) | (1 << 4);
    blue.activeZoneMask = (blue.activeZoneMask ?? 0) | (1 << 4);
    const blueFields = read(snap, 103);
    expect((blueFields.event_data >>> 5) & 7).toBe(3);
    expect(blueFields.event_data_2 & 3).toBe(1);
    expect((read(snap, 3).event_data >>> 5) & 7).toBe(4);
  });

  it('uses authoritative damage, warning and fortress balances even when the selected robot cannot spend reserve', () => {
    const snap = match();
    const red = snap.robots.find(r => r.robotId === 3)!;
    Object.assign(red, {
      damageDealt: 700, hp: 124, yellowCards: 3, ammoRemaining: -2, ammoReserve: 0,
      coolingRate: 20, baseCoolingRate: 20, buffs: [{ kind: 2, value: 3 }],
    });
    Object.assign(snap, {
      redDamageDealt: 55, blueDamageDealt: 123,
      redWarning: { level: 1, offendingRobotId: 7, count: 2 }, redFortressAmmo: 103,
      blueWarning: { level: 4, offendingRobotId: 103, count: 1 }, blueFortressAmmo: 202,
    });
    expect(read(snap, 3)).toMatchObject({
      damage_difference: -68, level: 1, offending_robot_id: 0, count: 2,
      projectile_allowance_fortress: 103, projectile_allowance_17mm: 0, cooling_buff: 0,
    });
    expect(read(snap, 103)).toMatchObject({
      damage_difference: 68, level: 4, offending_robot_id: 0, count: 1, projectile_allowance_fortress: 202,
    });
    snap.redWarning = { level: 2, offendingRobotId: 4, count: 1 };
    red.isRedCardEjected = true;
    expect(read(snap, 3)).toMatchObject({ level: 2, offending_robot_id: 4, count: 1, ally_3_robot_HP: 0 });
    expect(read(snap, 3)).not.toHaveProperty('team_ammo_quota_left');
  });

  it.each([[0.2, 1], [0.5, 1], [1.01, 2], [2.000000001, 2], [31, 30]])(
    'rounds a %s second dart window up, removes reserved bits, and closes it on settlement', (seconds, expected) => {
      const snap = match();
      snap.redDartWindowSeconds = seconds;
      snap.redDartInfo = 0xff26;
      snap.stage = MatchStage.Paused;
      snap.pausedFromStage = MatchStage.InProgress;
      expect(read(snap, 3)).toMatchObject({
        game_progress: 4, dart_remaining_time: expected, dart_info: 0x126, last_target: 6, target_hits: 4, selected_target: 4,
      });
      snap.stage = MatchStage.Settlement;
      expect(read(snap, 3).dart_remaining_time).toBe(0);
    },
  );

  it('projects the exact 0x020D fields without counting 42 mm purchases or inventing a respawn permission', () => {
    const snap = match();
    snap.redAmmoPurchased = 150;
    snap.redAmmo42Purchased = 99;
    const robot = snap.robots.find(r => r.robotId === 7)!;
    Object.assign(robot, {
      hp: 0, isAlive: false, respawnRemainingSeconds: 0,
      canConfirmRespawn: false, canBuyRespawn: true, buyRespawnCost: 485,
      sentry: {
        posture: 2, enhanced: true, runeAvailable: true, remaining: [1.05, 90, 0], enhancedRemaining: [12, 0.01, 15],
        ammoPurchased: 107, remoteAmmoOrders: 3, remoteHealOrders: 8,
      },
    });
    const observed = applyRefereeFrames({}, serialFrames);
    const subject = read(snap, 7);
    for (const { fieldName } of getSignalsForPacket('0x020D')) {
      expect(subject[fieldName], fieldName).toBe(observed[fieldName]);
    }
    const league = { ...snap, arenaId: 'rmul2027_3v3' as const };
    expect(read(league, 7).team_ammo_quota_left).toBe(0);
    Object.assign(robot, { isRedCardEjected: true, canConfirmRespawn: false, canBuyRespawn: false });
    expect(read(snap, 7)).toMatchObject({ free_respawn_ready: 0, buy_respawn_ready: 0 });
  });

  it('uses wall time for UNIX microseconds and cannot turn a capacitor percentage into buffer joules', () => {
    const snap = match();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_800_123_456_789);
    const values = read(snap, 3);
    clock.mockRestore();
    expect(values.SyncTimeStamp).toBe(1_800_123_456_789_000);
    expect(values).not.toHaveProperty('buffer_energy');
    expect(values).not.toHaveProperty('data_cmd_id');
  });

  it('derives 0x0203 heading angle from ArenaCoordinateFrame (North +Y = 0 deg, East +X = 90 deg)', () => {
    const snap = match();
    const sample = (rawSample: Record<string, number>) =>
      deriveLiveRefereeValues({
        matchSnapshot: snap, selectedRobotId: 3, timeSec: 10, perfStats, mcuBoards: [], controlSource: 'direct', rawSample,
      });
    expect(sample({ gimbal_yaw_rad: 0 }).angle).toBeCloseTo(90, 6);
    expect(sample({ gimbal_yaw_rad: Math.PI / 2 }).angle).toBeCloseTo(0, 6);
    expect(sample({ gimbal_yaw_rad: Math.PI }).angle).toBeCloseTo(270, 6);
    expect(sample({ gimbal_yaw_rad: -Math.PI / 2 }).angle).toBeCloseTo(180, 6);
    expect(sample({ gimbal_yaw_rad: 0, angle: 42.5 }).angle).toBeCloseTo(42.5, 6);
  });
});

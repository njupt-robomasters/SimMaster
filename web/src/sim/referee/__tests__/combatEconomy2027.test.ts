import { describe, expect, it } from 'vitest';
import {
  ChassisEnergy2027, HERO_42MM_RAW_DAMAGE, MATCH_STAGE, RefereeEngine2027,
  getInfantryLevelCap2027, getRobotBaseAttributes2027,
} from '..';

const uc = 'rmuc2027_7v7';
const ul = 'rmul2027_3v3';
const supply = { x: 12, y: 5.5, z: 0 };
const leagueSupply = { x: 4.75, y: -2.5, z: 0 };
const outside = { x: 0, y: 5, z: 0 };

function running(arena: typeof uc | typeof ul = uc) {
  const ref = new RefereeEngine2027(arena);
  ref.skipToStage(MATCH_STAGE.InProgress);
  return ref;
}

describe('RoboMaster 2027 V1.1.0 match economy', () => {
  it.each([true, false])('keeps local and remote quotas independent (heavy first = %s)', heavyFirst => {
    const ref = running();
    ref.applyCommand('add-gold', 1, 3000);
    ref.updateField(new Map([[3, supply], [1, supply]]));
    for (const id of heavyFirst ? [1, 3] : [3, 1]) {
      const amount = id === 1 ? 90 : 900;
      expect(ref.buyAmmo(id, { amount })).toBe(true);
      expect(ref.buyAmmo(id, { remote: true })).toBe(true);
      expect(ref.buyAmmo(id)).toBe(false);
      expect(ref.buyAmmo(id, { remote: true })).toBe(false);
    }
    expect(ref.getSnapshot()).toMatchObject({
      redAmmoPurchased: 1000, redAmmo42Purchased: 100, redGold: 1700,
      blueAmmoPurchased: 0, blueAmmo42Purchased: 0, blueGold: 800,
    });
    expect(ref.getRobotSnapshot(1)?.ammoRemaining).toBe(90);
    ref.advance(6);
    expect(ref.getRobotSnapshot(1)?.ammoRemaining).toBe(100);
    expect(ref.getRobotSnapshot(3)?.ammoRemaining).toBe(1000);
    ref.resetMatch();
    expect(ref.getSnapshot()).toMatchObject({ redAmmoPurchased: 0, redAmmo42Purchased: 0 });
  });

  it.each([
    [uc, 800, [100, 100, 100, 100, 100, 300]],
    [ul, 200, [200, 200, 300, 300]],
  ] as const)('credits each side on the minute in %s and stops at zero', (arena, initial, grants) => {
    const ref = running(arena);
    let gold: number = initial;
    for (const bonus of grants) {
      ref.advance(59.99);
      expect(ref.getSnapshot().blueGold).toBe(gold);
      ref.advance(0.01);
      gold += bonus;
      expect(ref.getSnapshot()).toMatchObject({ redGold: gold, blueGold: gold });
    }
    ref.advance(60);
    expect(ref.getSnapshot()).toMatchObject({ redGold: gold, blueGold: gold, stage: MATCH_STAGE.Settlement });
  });

  it('times combat from launch and HP loss, independently of projectile flight', () => {
    const ref = running();
    ref.updateField(new Map([[3, supply]]));
    ref.buyAmmo(3, { amount: 10 });
    expect(ref.tryFire(3, 24).allowed).toBe(true);
    ref.advance(1);
    ref.applyRobotDamage(3, 103);
    ref.advance(5);
    expect(ref.buyRemoteHealth(3).accepted).toBe(true);
    expect(ref.buyRemoteHealth(103).accepted).toBe(false);
    ref.advance(1);
    expect(ref.buyRemoteHealth(103).accepted).toBe(true);
  });

  it('credits UL comeback money at the lethal hit, before a subsequent frame', () => {
    const ref = running(ul);
    ref.applyCommand('set-red-control', undefined, 410);
    ref.applyRobotDamage(103, 3, 500);
    expect(ref.getSnapshot()).toMatchObject({ redControl: 400, redGold: 400 });
    ref.advance(1);
    expect(ref.getSnapshot().redGold).toBe(400);
  });

  it('accumulates fractional 3V3 healing across frames and rounds cumulative HP', () => {
    const ref = running(ul);
    ref.applyCommand('set-hp', 3, 100);
    ref.updateField(new Map([[3, leagueSupply]]));
    ref.advance(1);
    expect(ref.getRobotSnapshot(3)?.hp).toBe(188);
    ref.advance(1);
    expect(ref.getRobotSnapshot(3)?.hp).toBe(275);
  });
});

describe('authoritative restrictions and respawn', () => {
  it('freezes player actions during the five-second countdown and restores them in play', () => {
    const ref = new RefereeEngine2027(uc);
    ref.startMatch();
    expect(ref.setPerformance(3, 'power', 'burst')).toBe(true);
    ref.advance(195);
    expect(ref.currentStage).toBe(MATCH_STAGE.Countdown5s);
    expect(ref.tryFire(3, 24).allowed).toBe(false);
    expect(ref.buyAmmo(3, { amount: 10 })).toBe(false);
    expect(ref.buyRemoteHealth(3).accepted).toBe(false);
    expect(ref.setPerformance(3, 'health', 'cooling')).toBe(false);
    ref.advance(5);
    expect(ref.getRobotSnapshot(3)).toMatchObject({ hp: 150, heatLimit: 170 });
    ref.updateField(new Map([[3, supply]]));
    expect(ref.buyAmmo(3)).toBe(true);
    expect(ref.tryFire(3, 24).allowed).toBe(true);
  });

  it('changes from UC paid to free respawn only at zero, without a 50 ms overlap', () => {
    const ref = running();
    ref.applyRobotDamage(103, 3, 200);
    ref.advance(9.951);
    expect(ref.getRobotSnapshot(3)).toMatchObject({ canConfirmRespawn: false, canBuyRespawn: true });
    expect(ref.beginRespawn(3)).toBe(false);
    ref.advance(0.049);
    expect(ref.getRobotSnapshot(3)).toMatchObject({ canConfirmRespawn: true, canBuyRespawn: false });
    expect(ref.buyRespawn(3).accepted).toBe(false);
    expect(ref.beginRespawn(3)).toBe(true);
    expect(ref.getRobotSnapshot(3)).toMatchObject({
      hp: 20, invulnerableSeconds: 30, damageBreakdown: { projectile17mm: 0 },
    });
  });

  it('revives 3V3 automatically after online seconds, never reviving ejected seats', () => {
    const ref = running(ul);
    ref.applyRobotDamage(103, 3, 350);
    ref.advance(2);
    ref.setRobotOnline(3, false);
    ref.advance(5);
    expect(ref.getRobotSnapshot(3)?.respawnRemainingSeconds).toBeCloseTo(3);
    ref.setRobotOnline(3, true);
    ref.advance(2.99);
    expect(ref.getRobotSnapshot(3)?.isAlive).toBe(false);
    ref.advance(0.01);
    expect(ref.getRobotSnapshot(3)).toMatchObject({
      hp: 70, invulnerableSeconds: 30, readBarRespawn: true, canConfirmRespawn: false,
    });
    ref.updateField(new Map([[3, leagueSupply]]));
    expect(ref.getRobotSnapshot(3)).toMatchObject({ invulnerableSeconds: 0, weaknessRemainingSeconds: 0 });
    ref.applyRobotDamage(103, 3, 350);
    expect(ref.getRobotSnapshot(3)?.respawnTotalSeconds).toBe(10);
    ref.issueRedCard(3);
    ref.advance(30);
    expect(ref.getRobotSnapshot(3)?.hp).toBe(0);
  });

  it('starts the full read bar when an offline module kills at the end of a timer step', () => {
    const ref = running(ul);
    ref.applyCommand('set-hp', 3, 4);
    ref.applyCommand('offline-modules', 3, 1);
    ref.advance(0.5);
    expect(ref.getRobotSnapshot(3)).toMatchObject({
      hp: 0, respawnRemainingSeconds: 5, damageBreakdown: { moduleOffline: 4 },
    });
    ref.advance(4.99);
    expect(ref.getRobotSnapshot(3)?.isAlive).toBe(false);
    ref.advance(0.01);
    expect(ref.getRobotSnapshot(3)?.hp).toBe(70);
  });

  it('forgets effective and physical cards immediately on a vehicle change', () => {
    const ref = running();
    ref.updateField(new Map([[3, supply]]));
    expect(ref.buyAmmo(3, { amount: 10 })).toBe(true);
    ref.setRobotProfile(3, 'replacement');
    expect(ref.getRobotSnapshot(3)).toMatchObject({ inSupplyZone: false, activeZoneMask: 0, rfidMask1: 0 });
    expect(ref.buyAmmo(3, { amount: 10 })).toBe(false);
  });

  it('separates offline losses and ignores delayed shots while the main controller is disconnected', () => {
    const ref = running();
    ref.applyCommand('offline-modules', 3, 2);
    ref.advance(0.499);
    expect(ref.getRobotSnapshot(3)?.hp).toBe(200);
    ref.advance(0.001);
    expect(ref.getRobotSnapshot(3)?.hp).toBe(192);
    ref.setRobotOnline(3, false);
    expect(ref.applyRobotDamage(103, 3, 20)).toBe(0);
    ref.advance(1);
    expect(ref.getRobotSnapshot(3)).toMatchObject({
      hp: 182, damageBreakdown: { offline: 10, moduleOffline: 8, armorHit: 0 },
    });
    expect(ref.getTeamInternalStats('blue').damageDealt).toBe(0);
    ref.setRobotOnline(3, true);
    expect(ref.applyRobotDamage(103, 3, 20)).toBe(20);
  });
});

describe('power and launcher thresholds', () => {
  it.each([
    [659.99, false], [660, true], [660.01, true],
  ] as const)('evaluates %s W over a single 100 ms period', (watts, trips) => {
    const policy = { enabled: true, drivePowered: true, superCapEnabled: false, tripEnabled: true, maxPowerW: 60 };
    const energy = new ChassisEnergy2027();
    const step = (dt: number) => energy.settle(watts, policy, 0, 2000, 1, dt);
    expect(step(0.099).trippedNow).toBe(false);
    expect(step(0.001).trippedNow).toBe(trips);
    expect(energy.snapshot.cutSeconds).toBe(trips ? 5 : 0);
  });

  it('discards a partial 100 ms integral exactly once per death, even while escape power remains', () => {
    const policy = { enabled: true, drivePowered: true, superCapEnabled: false, tripEnabled: true, maxPowerW: 60 };
    const energy = new ChassisEnergy2027();
    const consume = (dt: number) => energy.settle(260, policy, 1300, 2000, 1, dt);
    expect(consume(0.15).bufferJ).toBeCloseTo(40);
    energy.setRobotDead(true);
    expect(energy.snapshot).toMatchObject({ bufferJ: 60, capacitorJ: 1300 });
    expect(consume(0.05).bufferJ).toBe(60);
    energy.setRobotDead(true);
    expect(consume(0.05).bufferJ).toBeCloseTo(40);
    energy.setRobotDead(false);
    expect(energy.snapshot.bufferJ).toBeCloseTo(40);
    energy.setRobotDead(true);
    expect(energy.snapshot.bufferJ).toBe(60);
  });

  it('guards a sub-period energy recovery and uses the net integral even if the last sample is low', () => {
    const policy = { enabled: true, drivePowered: true, superCapEnabled: false, tripEnabled: true, maxPowerW: 60 };
    const energy = new ChassisEnergy2027();
    energy.settle(1320, policy, 0, 2000, 1, 0.05);
    expect(energy.settle(0, policy, 0, 2000, 1, 0.05).trippedNow).toBe(true);
  });

  it.each([0, 0.001])('only applies a permanent 17 mm lock above Q2 (excess %s)', excess => {
    const ref = running();
    ref.hydrateFromMatchTick({ robots: [{ robotId: 3, ammoRemaining: 10, currentHeat: 130 + excess }] });
    expect(ref.tryFire(3, 24, { measuredDischarge: true }).allowed).toBe(true);
    expect(ref.getRobotSnapshot(3)).toMatchObject({ isHeatLocked: true, isMatchFireLocked: excess > 0 });
    ref.advance(12);
    expect(ref.getRobotSnapshot(3)?.shooterPowerOn).toBe(excess === 0);
  });

  it.each([0, 0.001])('distinguishes Q2 from Q2 + excess %s on an installed 42 mm launcher', excess => {
    const ref = running();
    ref.applyCommand('set-match-time', undefined, 120);
    ref.updateField(new Map([[1, supply]]));
    ref.hydrateFromMatchTick({ robots: [{ robotId: 1, ammoRemaining: 10, currentHeat: 400 + excess }] });
    expect(ref.tryFire(1, 16, { measuredDischarge: true }).allowed).toBe(true);
    expect(ref.getRobotSnapshot(1)).toMatchObject({
      isHeatLocked: true, isMatchFireLocked: excess > 0, heavyInstalled: true,
    });
    ref.advance(5.1);
    expect(ref.getRobotSnapshot(1)?.shooterPowerOn).toBe(excess === 0);
  });

  it('keeps a speed-sensor fault independent of overspeed', () => {
    const ref = running();
    ref.updateField(new Map([[3, supply]]));
    ref.buyAmmo(3);
    ref.setShooterTelemetry(3, false);
    expect(ref.getRobotSnapshot(3)?.shooterPowerOn).toBe(false);
    expect(ref.tryFire(3, 24).allowed).toBe(false);
    ref.setShooterTelemetry(3, true);
    expect(ref.tryFire(3, 36).allowed).toBe(true);
    ref.setShooterTelemetry(3, false);
    ref.setShooterTelemetry(3, true);
    expect(ref.getRobotSnapshot(3)).toMatchObject({ shooterPowerOn: false, isMatchFireLocked: true });
  });
});

describe('heavy launchers', () => {
  it('tracks independent historical high-water deficits before installation', () => {
    const ref = running();
    expect(getRobotBaseAttributes2027(uc, 1)).toMatchObject({ maxHp: 400, chassisPowerWatts: 50, heatLimit: 0 });
    expect(getInfantryLevelCap2027(uc, 0)).toBe(5);
    expect(ref.getRobotSnapshot(1)).toMatchObject({ maxHp: 400, heavyInstalled: false, heavyUnlocked: false });
    ref.applyCommand('set-red-base-hp', undefined, 7500);
    ref.applyCommand('set-red-base-hp', undefined, 10000);
    ref.applyCommand('set-blue-control', undefined, 75);
    ref.applyCommand('set-blue-control', undefined, 0);
    ref.applyCommand('set-match-time', undefined, 220.01);
    expect(ref.getRobotSnapshot(1)?.heavyUnlocked).toBe(false);
    ref.advance(0.01);
    expect(ref.getRobotSnapshot(1)).toMatchObject({ heavyUnlocked: true, heavyInstalled: false });
    expect(ref.buyAmmo(1, { remote: true })).toBe(true);
    ref.advance(6);
    expect(ref.tryFire(1, 16).allowed).toBe(false);
    ref.updateField(new Map([[1, supply]]));
    expect(ref.getRobotSnapshot(1)).toMatchObject({
      maxHp: 600, hp: 600, heatLimit: 300, coolingRate: 100, shooterPowerOn: true,
    });
    expect(ref.applyRobotDamage(103, 1)).toBe(0);
    expect(ref.tryFire(1, 16).allowed).toBe(true);
  });

  it('drops pre-install defense exactly at the 180-second mark', () => {
    const ref = running();
    ref.advance(179.99);
    expect(ref.applyRobotDamage(103, 1, 20)).toBe(10);
    ref.advance(0.01);
    expect(ref.applyRobotDamage(103, 1, 20)).toBe(20);
  });

  it('uses 3V3 opening attributes and distinguishes the protected workbench state', () => {
    const ref = running(ul);
    expect(ref.getRobotSnapshot(1)).toMatchObject({ hp: 100, chassisPowerLimitWatts: 50, heatLimit: 0 });
    ref.setShooterTelemetry(1, false);
    ref.updateField(new Map([[1, leagueSupply]]));
    expect(ref.applyRobotDamage(103, 1)).toBe(0);
    ref.setShooterTelemetry(1, true);
    expect(ref.getRobotSnapshot(1)).toMatchObject({ maxHp: 450, heatLimit: 250, coolingRate: 66 });
    expect(ref.applyRobotDamage(103, 1)).toBe(20);
    ref.updateField(new Map([[1, outside]]));
    expect(ref.buyAmmo(1, { remote: true })).toBe(false);
  });

  it('rejects a mismatched caliber as a way around the installation requirement in an official match', () => {
    const ref = running();
    ref.updateField(new Map([[1, supply], [3, supply]]));
    ref.buyAmmo(1, { amount: 2 });
    ref.buyAmmo(3, { amount: 10 });
    expect(ref.tryFire(1, 16, { heavy: false }).allowed).toBe(false);
    expect(ref.tryFire(3, 16, { heavy: true }).allowed).toBe(false);
    expect(ref.getSnapshot().redAmmoFired).toBe(0);
  });

  it.each(['offline', 'post-mortem'] as const)('shields 42 mm hits after %s events and clears on reactivation', cause => {
    const ref = running(ul);
    ref.updateField(new Map([[1, leagueSupply]]));
    ref.buyAmmo(1, { amount: 10 });
    expect(ref.tryFire(1, 16).allowed).toBe(true);
    const hit = () => ref.applyRobotDamage(1, 103, 20);
    if (cause === 'offline') {
      ref.setRobotOnline(1, false);
      ref.advance(2.99);
      expect(hit()).toBe(20);
      ref.advance(0.01);
      expect(hit()).toBe(0);
      ref.setRobotOnline(1, true);
    } else {
      ref.applyCommand('set-hp', 1, 0);
      for (let shot = 1; shot <= 3; shot++) {
        expect(ref.tryFire(1, 16, { measuredDischarge: true }).allowed).toBe(false);
        expect(hit()).toBe(shot < 3 ? 20 : 0);
      }
      ref.applyCommand('set-hp', 1, 400);
    }
    expect(hit()).toBe(20);
  });

  it('selects the official raw damage by caliber for referee hits with no explicit amount', () => {
    const ref = running(ul);
    ref.updateField(new Map([[1, leagueSupply]]));
    ref.buyAmmo(1, { amount: 2 });
    expect(ref.tryFire(1, 16).allowed).toBe(true);
    expect(ref.applyRobotDamage(1, 103)).toBe(200);
    expect(ref.applyRobotDamage(3, 103)).toBe(20);
    expect(ref.getRobotSnapshot(103)?.damageBreakdown).toMatchObject({ projectile42mm: 200, projectile17mm: 20 });
  });

  it('evaluates 42 mm shields at impact and releases them after rearming', () => {
    const ref = running();
    ref.applyCommand('set-match-time', undefined, 120);
    ref.updateField(new Map([[1, supply]]));
    ref.buyAmmo(1, { amount: 1 });
    expect(ref.tryFire(1, 16).allowed).toBe(true);
    expect(HERO_42MM_RAW_DAMAGE).toBe(200);
    expect(ref.applyOutpostDamage('blue', HERO_42MM_RAW_DAMAGE, 1)).toBe(200);
    ref.setShooterTelemetry(1, true, 0.05);
    expect(ref.applyOutpostDamage('blue', HERO_42MM_RAW_DAMAGE, 1)).toBe(0);
    ref.setShooterTelemetry(1, true, 0.049);
    expect(ref.applyOutpostDamage('blue', HERO_42MM_RAW_DAMAGE, 1)).toBe(200);
    expect(ref.tryFire(1, 16, { measuredDischarge: true }).allowed).toBe(true);
    expect(ref.applyRobotDamage(1, 103, HERO_42MM_RAW_DAMAGE)).toBe(0);
    ref.buyAmmo(1, { amount: 3 });
    expect(ref.applyOutpostDamage('blue', HERO_42MM_RAW_DAMAGE, 1)).toBe(200);
    ref.advance(4);
    expect(ref.applyRobotDamage(1, 103, HERO_42MM_RAW_DAMAGE)).toBe(0);
    expect(ref.tryFire(1, 16).allowed).toBe(true);
    ref.applyCommand('set-hp', 1, 0);
    ref.advance(2.99);
    expect(ref.applyOutpostDamage('blue', HERO_42MM_RAW_DAMAGE, 1)).toBe(200);
    ref.advance(0.01);
    expect(ref.applyOutpostDamage('blue', HERO_42MM_RAW_DAMAGE, 1)).toBe(0);
    expect(ref.applyOutpostDamage('blue', 20, 3)).toBe(20);
  });
});

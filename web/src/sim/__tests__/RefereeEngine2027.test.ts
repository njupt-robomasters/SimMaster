import { describe, expect, it } from 'vitest';
import {
  ChassisEnergy2027,
  ENTITY_IDS_2027,
  getArenaPlayableBounds,
  getImmediateRespawnCost2027,
  getInfantryAttributes2027,
  getLevelForExperience2027,
  getLogisticsLambda2027,
  getSpeedPenalty2027,
  MATCH_STAGE,
  MatchWinReasonCode,
  readRfidCards2027,
  RefereeBuffKind,
  RefereeBuffSource,
  RefereeEngine2027,
  RMUC_AMMO_QUOTA,
  RuneStage,
  splitRfidMask,
} from '../index';

function startRunningMatch(arenaId: 'rmul2027_1v1' | 'rmul2027_3v3' | 'rmuc2027_7v7', rng?: () => number) {
  const ref = new RefereeEngine2027(arenaId, rng);
  ref.skipToStage(MATCH_STAGE.InProgress);
  return ref;
}

describe('RefereeEngine2027 — Official 2027 Rules', () => {
  it('transitions through Preparation -> SelfCheck -> Countdown5s -> InProgress -> Settlement across formats', () => {
    const ref1v1 = new RefereeEngine2027('rmul2027_1v1');
    expect(ref1v1.currentStage).toBe(MATCH_STAGE.NotStarted);
    expect(ref1v1.startMatch()).toBe(true);
    expect(ref1v1.currentStage).toBe(MATCH_STAGE.Preparation);
    expect(ref1v1.getSnapshot().phaseRemainingSeconds).toBeCloseTo(120, 6);

    ref1v1.advance(120);
    expect(ref1v1.currentStage).toBe(MATCH_STAGE.SelfCheck);
    expect(ref1v1.getSnapshot().phaseRemainingSeconds).toBeCloseTo(15, 6);

    ref1v1.advance(15);
    expect(ref1v1.currentStage).toBe(MATCH_STAGE.Countdown5s);
    expect(ref1v1.getSnapshot().phaseRemainingSeconds).toBeCloseTo(5, 6);

    ref1v1.advance(5);
    expect(ref1v1.currentStage).toBe(MATCH_STAGE.InProgress);
    expect(ref1v1.getSnapshot().phaseRemainingSeconds).toBeCloseTo(120, 6);

    ref1v1.pause();
    expect(ref1v1.currentStage).toBe(MATCH_STAGE.Paused);
    ref1v1.advance(30);
    expect(ref1v1.getSnapshot().elapsedSeconds).toBeCloseTo(0, 6);
    ref1v1.resume();
    expect(ref1v1.currentStage).toBe(MATCH_STAGE.InProgress);

    ref1v1.advance(120);
    expect(ref1v1.currentStage).toBe(MATCH_STAGE.Settlement);
    expect(ref1v1.getSnapshot().winReasonCode).toBe(MatchWinReasonCode.Draw);

    // Verify lab_flat stays unlimited free practice
    const lab = new RefereeEngine2027('lab_flat');
    expect(lab.startMatch()).toBe(false);
    lab.advance(600);
    expect(lab.currentStage).toBe(MATCH_STAGE.NotStarted);
  });

  it('uses official 2027 entity IDs, attribute tables, and XP level curves', () => {
    expect(ENTITY_IDS_2027.RED_BASE).toBe(10);
    expect(ENTITY_IDS_2027.RED_OUTPOST).toBe(11);
    expect(ENTITY_IDS_2027.BLUE_BASE).toBe(110);
    expect(ENTITY_IDS_2027.BLUE_OUTPOST).toBe(111);

    expect(getInfantryAttributes2027('rmul2027_3v3', 1, 'power', 'burst')).toEqual({
      maxHp: 300,
      chassisPowerWatts: 90,
      heatLimit: 230,
      coolingPerSecond: 14,
    });
    expect(getInfantryAttributes2027('rmul2027_3v3', 1, 'health', 'cooling')).toEqual({
      maxHp: 350,
      chassisPowerWatts: 75,
      heatLimit: 88,
      coolingPerSecond: 24,
    });
    expect(getInfantryAttributes2027('rmuc2027_7v7', 10, 'health', 'cooling')).toEqual({
      maxHp: 400,
      chassisPowerWatts: 100,
      heatLimit: 120,
      coolingPerSecond: 30,
    });
    expect(getLevelForExperience2027('rmuc2027_7v7', 5000)).toBe(10);
    expect(getLogisticsLambda2027(5000)).toBeCloseTo(0.75, 6);
  });

  it('tracks signed ammoRemaining debt and deducts debt on next supply', () => {
    const ref = startRunningMatch('rmuc2027_7v7');
    // Measured discharge when ammo is 0 creates negative debt
    expect(ref.tryFire(3, 24, { measuredDischarge: true }).allowed).toBe(true);
    expect(ref.tryFire(3, 24, { measuredDischarge: true }).allowed).toBe(true);
    expect(ref.tryFire(3, 24, { measuredDischarge: true }).allowed).toBe(true);

    let r3 = ref.getSnapshot().robots.find((r) => r.robotId === 3)!;
    expect(r3.ammoRemaining).toBe(-3);

    // Move to Red Supply Zone and buy 10 rounds -> debt (-3) deducted => +7 net
    ref.updateField(new Map([[3, { x: 2, y: 2.0, z: 0 }]]));
    expect(ref.buyAmmo(3, { amount: 10 })).toBe(true);
    r3 = ref.getSnapshot().robots.find((r) => r.robotId === 3)!;
    expect(r3.ammoRemaining).toBe(7);
  });

  it('enforces 17mm/42mm heat, 10 Hz cooling boundaries, heat lock, and overspeed penalties', () => {
    const ref = startRunningMatch('rmul2027_1v1');
    const getR3 = () => ref.getSnapshot().robots.find((r) => r.robotId === 3)!;

    // 1V1 infantry heatLimit = 80, cooling = 12/s. 8 shots = 80 (not locked)
    for (let i = 0; i < 8; i++) {
      expect(ref.tryFire(3, 25).allowed).toBe(true);
    }
    expect(getR3().isHeatLocked).toBe(false);
    expect(getR3().currentHeat).toBe(80);

    // Heat cools only on 100 ms boundaries
    ref.advance(0.099);
    expect(getR3().currentHeat).toBe(80);
    ref.advance(0.001);
    expect(getR3().currentHeat).toBeCloseTo(80 - 1.2, 6);

    // Fire 2 more to exceed 80 -> heat lock triggers (98.8 > 80)
    expect(ref.tryFire(3, 24).allowed).toBe(true);
    expect(getR3().isHeatLocked).toBe(true);
    // Blocked while heat-locked
    expect(ref.tryFire(3, 24).allowed).toBe(false);

    // Wait until fully cooled to 0 -> heat lock clears
    ref.advance(8.5);
    expect(getR3().currentHeat).toBe(0);
    expect(getR3().isHeatLocked).toBe(false);

    // Heavy 42mm speed cutoffs
    expect(getSpeedPenalty2027('rmuc2027_7v7', 16.5, true)).toEqual({ seconds: 0, permanent: false });
    expect(getSpeedPenalty2027('rmuc2027_7v7', 18.0, true)).toEqual({ seconds: 15, permanent: false });
    expect(getSpeedPenalty2027('rmuc2027_7v7', 18.5, true).permanent).toBe(true);
  });

  it('applies 5-second chassis power cut in both Preparation and InProgress, without HP loss', () => {
    const ref = new RefereeEngine2027('rmuc2027_7v7');
    ref.startMatch(); // Preparation stage
    expect(ref.currentStage).toBe(MATCH_STAGE.Preparation);

    const beforePrepHp = ref.getSnapshot().robots.find((r) => r.robotId === 3)!.hp;
    expect(ref.applyChassisOverpower(3)).toBe(true);
    const afterPrep = ref.getSnapshot().robots.find((r) => r.robotId === 3)!;
    expect(afterPrep.chassisCutSeconds).toBeCloseTo(5.0, 6);
    expect(afterPrep.hp).toBe(beforePrepHp); // No HP penalty in Preparation!

    // Switch to InProgress -> 5s power cut with no HP penalty
    ref.skipToStage(MATCH_STAGE.InProgress);
    const beforeMatchHp = ref.getSnapshot().robots.find((r) => r.robotId === 3)!.hp;
    expect(ref.applyChassisOverpower(3)).toBe(true);
    const afterMatch = ref.getSnapshot().robots.find((r) => r.robotId === 3)!;
    expect(afterMatch.chassisCutSeconds).toBeCloseTo(5.0, 6);
    expect(afterMatch.hp).toBe(beforeMatchHp);

    // Verify ChassisEnergy2027 10Hz buffer overrun trips 5s power cut
    const energy = new ChassisEnergy2027();
    let tripped = false;
    for (let i = 0; i < 40; i++) {
      const snap = energy.settle(
        300,
        { enabled: true, drivePowered: true, superCapEnabled: false, tripEnabled: true, maxPowerW: 60 },
        0,
        2000,
        1,
        0.01,
      );
      if (snap.trippedNow) {
        tripped = true;
        expect(snap.cutSeconds).toBeCloseTo(5.0, 6);
        break;
      }
    }
    expect(tripped).toBe(true);
  });

  it('enforces RMUC 1000-round ammo quota, 6s remote delivery, and immediate respawn cost formula', () => {
    const ref = startRunningMatch('rmuc2027_7v7');
    // Immediate respawn cost formula: ceil(elapsed/60)*80 + level*20
    expect(getImmediateRespawnCost2027(0, 1)).toBe(20);
    expect(getImmediateRespawnCost2027(1, 1)).toBe(100); // ceil(1/60)=1 -> 80 + 20 = 100
    expect(getImmediateRespawnCost2027(125, 4)).toBe(320); // ceil(125/60)=3 -> 240 + 80 = 320

    // Remote ammo (100 rounds, 150 gold, 6s delayed delivery, requires out-of-combat)
    const initialGold = ref.getSnapshot().redGold;
    expect(ref.buyAmmo(3, { remote: true })).toBe(true);
    expect(ref.getSnapshot().redGold).toBe(initialGold - 150);
    expect(ref.getSnapshot().robots.find((r) => r.robotId === 3)!.ammoRemaining).toBe(0);

    ref.advance(5.9);
    expect(ref.getSnapshot().robots.find((r) => r.robotId === 3)!.ammoRemaining).toBe(0);
    ref.advance(0.15);
    expect(ref.getSnapshot().robots.find((r) => r.robotId === 3)!.ammoRemaining).toBe(100);

    // Verify 1000-round RMUC team quota
    ref.executeRefereeCommand('add-gold', 1, 5000);
    ref.updateField(new Map([[3, { x: 2, y: 2.0, z: 0 }]]));
    expect(ref.buyAmmo(3, { amount: RMUC_AMMO_QUOTA - 100 })).toBe(true);
    // Any additional purchase exceeds 1000 quota
    expect(ref.buyAmmo(3, { amount: 10 })).toBe(false);

    // Immediate respawn deduction & invulnerability + weakness
    ref.advance(65); // elapsed ~ 71s => ceil(71/60)=2 => 160 + 20 = 180
    ref.applyRobotDamage(103, 3, 500);
    expect(ref.getSnapshot().robots.find((r) => r.robotId === 3)!.isAlive).toBe(false);
    const goldBefore = ref.getSnapshot().redGold;
    const buyRes = ref.buyRespawn(3);
    expect(buyRes.accepted).toBe(true);
    expect(buyRes.amount).toBe(180);
    expect(ref.getSnapshot().redGold).toBe(goldBefore - 180);
    const revived = ref.getSnapshot().robots.find((r) => r.robotId === 3)!;
    expect(revived.isAlive).toBe(true);
    expect(revived.invulnerableSeconds).toBeCloseTo(3.0, 5);
    expect(revived.weaknessRemainingSeconds).toBeCloseTo(3.0, 5);
  });

  it('handles 7V7 outpost/base territories, fortress reserve ammo, and power rune F-key 1s hold & activation', () => {
    let seed = 0.1;
    const deterministicRng = () => {
      seed = (seed + 0.21) % 0.99;
      return seed;
    };
    const ref = startRunningMatch('rmuc2027_7v7', deterministicRng);

    // Red base starts invulnerable while red outpost is intact
    expect(ref.isBaseInvulnerable('red')).toBe(true);
    expect(ref.applyBaseDamage('red', 500, 103)).toBe(0);

    // Destruction drops the shield. Blue must hold the post for 5s to rebuild.
    ref.applyOutpostDamage('red', 1000, 103);
    expect(ref.isBaseInvulnerable('red')).toBe(false);
    expect(ref.getSnapshot().redOutpostHp).toBe(0);
    ref.updateField(new Map([[103, { x: 10.9, y: 3.64, z: 0.35 }], [3, { x: 6.55, y: 7.5, z: 0.16 }]]));
    ref.advance(5.0);
    expect(ref.getSnapshot().redOutpostHp).toBe(500);
    expect(ref.getOutpostOwner('red')).toBe('blue');
    expect(ref.getRobotSnapshot(3)!.ammoReserve).toBe(100);

    // Power Rune: F-key 1.0s continuous hold triggers Red small rune
    expect(ref.updatePowerRuneHold(3, true, 0.6)).toBe(false);
    expect(ref.getSnapshot().rune.redStage).toBe(RuneStage.Idle);
    expect(ref.updatePowerRuneHold(3, true, 0.45)).toBe(true);
    expect(ref.getSnapshot().rune.redStage).toBe(RuneStage.Activating);
    expect(ref.getSnapshot().rune.redLitMask).not.toBe(0);

    // Hit all 5 groups cleanly in the 10-ring bullseye (0mm, 0mm)
    for (let g = 0; g < 5; g++) {
      const litMask = ref.getSnapshot().rune.redLitMask;
      const blade = Math.round(Math.log2(litMask & -litMask));
      expect(ref.hitPowerRune(3, 12, blade, 0, 0, 22, true)).toBe(true);
      if (g < 4) ref.advance(0.2); // clear 150ms blanking
    }
    expect(ref.getSnapshot().rune.redStage).toBe(RuneStage.Active);
    expect(ref.getSnapshot().rune.redRemainingSec).toBeCloseTo(45, 2);
    const r3Buffs = ref.getSnapshot().robots.find((r) => r.robotId === 3)!.buffs;
    expect(r3Buffs.some((b) => b.kind === RefereeBuffKind.Defense && b.value === 0.25)).toBe(true);
  });

  it.each(['rmuc2027_7v7', 'rmul2027_3v3'] as const)(
    'keeps the offender and teammate penalty distinct as the countdown ends in %s',
    (arena) => {
      const ref = new RefereeEngine2027(arena);
      ref.skipToStage(MATCH_STAGE.Countdown5s);
      ref.advance(4);
      expect(ref.issueYellowCard(103)).toBe(true);
      expect(ref.issueYellowCard(7)).toBe(true);
      ref.advance(1);
      expect(ref.currentStage).toBe(MATCH_STAGE.InProgress);
      expect(ref.getRobotSnapshot(7)).toMatchObject({ chassisPowerOn: false, screenBlockSeconds: 0 });
      expect(ref.getRobotSnapshot(7)?.chassisCutSeconds).toBeCloseTo(1);
      expect(ref.getRobotSnapshot(103)).toMatchObject({ penaltyOffenderId: 103, penaltyPercent: 15 });
      expect(ref.getRobotSnapshot(101)).toMatchObject({ penaltyOffenderId: 103, penaltyPercent: 5 });
      expect(ref.getRobotSnapshot(103)?.screenBlockSeconds).toBeCloseTo(4);
      expect(ref.getRobotSnapshot(101)?.screenBlockSeconds).toBeCloseTo(1);
      ref.advance(1);
      expect(ref.getRobotSnapshot(7)?.chassisPowerOn).toBe(true);
      expect(ref.getRobotSnapshot(101)?.screenBlockSeconds).toBe(0);
      expect(ref.getRobotSnapshot(103)?.penaltyOffenderId).toBe(103);
      ref.advance(3);
      expect(ref.getRobotSnapshot(103)?.penaltyOffenderId).toBeUndefined();
    },
  );

  it.each(['rmuc2027_7v7', 'rmul2027_3v3'] as const)(
    'counts sentry cards independently from overpower cuts and dual warnings in %s',
    (arena) => {
      const ref = new RefereeEngine2027(arena);
      ref.startMatch();
      expect(ref.applyChassisOverpower(7)).toBe(true);
      ref.advance(1);
      expect(ref.issueYellowCard(7)).toBe(true);
      expect(ref.getRobotSnapshot(7)?.chassisCutSeconds).toBeCloseTo(4);
      ref.advance(0.5);
      ref.skipToStage(MATCH_STAGE.InProgress);
      expect(ref.getRobotSnapshot(7)?.overpowerRemainingSeconds).toBe(0);
      expect(ref.getRobotSnapshot(7)?.chassisCutSeconds).toBeCloseTo(1.5);
      ref.advance(1.5);
      expect(ref.getRobotSnapshot(7)?.chassisPowerOn).toBe(true);
      expect(ref.applyChassisOverpower(107)).toBe(true);
      expect(ref.issueYellowCard(107)).toBe(true);
      ref.advance(5);
      expect(ref.getRobotSnapshot(107)?.chassisPowerOn).toBe(true);
      ref.applyCommand('yellow-both');
      for (const id of [7, 107]) {
        expect(ref.getRobotSnapshot(id)).toMatchObject({
          chassisPowerOn: true, screenBlockSeconds: 2, yellowCards: 1, penaltyPercent: 5, penaltyOffenderId: 0,
        });
      }
    },
  );

  it('enforces yellow/red cards (3 yellow -> red card) and official 2027 tie-breaker win reasons', () => {
    // Three yellow cards -> Red Card ejection (CardPenalty.cs parity)
    const ref = startRunningMatch('rmuc2027_7v7');
    expect(ref.issueYellowCard(3)).toBe(true);
    expect(ref.getSnapshot().robots.find((r) => r.robotId === 3)!.yellowCards).toBe(1);
    expect(ref.getSnapshot().robots.find((r) => r.robotId === 3)!.isRedCardEjected).toBe(false);
    expect(ref.issueYellowCard(3)).toBe(true);
    expect(ref.getSnapshot().robots.find((r) => r.robotId === 3)!.yellowCards).toBe(2);
    expect(ref.getSnapshot().robots.find((r) => r.robotId === 3)!.isRedCardEjected).toBe(false);
    expect(ref.issueYellowCard(3)).toBe(true);
    const r3 = ref.getSnapshot().robots.find((r) => r.robotId === 3)!;
    expect(r3.yellowCards).toBe(3);
    expect(r3.isRedCardEjected).toBe(true);
    expect(r3.isAlive).toBe(false);
    expect(ref.buyRespawn(3).accepted).toBe(false);

    // 1V1 tie-breaker: HigherLivingHp (8)
    const ref1v1 = startRunningMatch('rmul2027_1v1');
    ref1v1.applyRobotDamage(3, 103, 40);
    ref1v1.advance(120);
    expect(ref1v1.getSnapshot().winnerTeam).toBe(1);
    expect(ref1v1.getSnapshot().winReasonCode).toBe(MatchWinReasonCode.HigherLivingHp);

    // 3V3 immediate win: VpZero (3)
    const ref3v3 = startRunningMatch('rmul2027_3v3');
    ref3v3.setControlZoneOccupancy(0, true, false);
    ref3v3.setControlZoneOccupancy(1, true, false);
    ref3v3.setControlZoneOccupancy(2, true, false);
    ref3v3.advance(210); // 5s capture + 200s * 3 zones = 600 VP drained
    expect(ref3v3.getSnapshot().winnerTeam).toBe(1);
    expect(ref3v3.getSnapshot().winReasonCode).toBe(MatchWinReasonCode.VpZero);

    // 7V7 immediate win: BaseDestroyed (1)
    const ref7v7 = startRunningMatch('rmuc2027_7v7');
    ref7v7.recordOutpostDestroyed('blue');
    ref7v7.applyBaseDamage('blue', 10000, 3);
    expect(ref7v7.getSnapshot().winnerTeam).toBe(1);
    expect(ref7v7.getSnapshot().winReasonCode).toBe(MatchWinReasonCode.BaseDestroyed);
  });

  it('matches all official 2027 RFID buff zone polygons, bitmasks, and arena playable bounds 1:1 with native SimMaster', () => {
    // 1. Playable bounds: lab_flat is infinite; bounded arenas use Red-bottom-left [0, W] x [0, D]
    expect(getArenaPlayableBounds('lab_flat').isInfinite).toBe(true);
    const b7 = getArenaPlayableBounds('rmuc2027_7v7');
    expect(b7.isInfinite).toBe(false);
    expect(b7.minX).toBeCloseTo(0.06, 4);
    expect(b7.maxX).toBeCloseTo(27.94, 4);
    expect(b7.minY).toBeCloseTo(0.06, 4);
    expect(b7.maxY).toBeCloseTo(14.94, 4);
    expect(getArenaPlayableBounds('rmul2027_3v3').maxX).toBeCloseTo(11.96, 4);
    expect(getArenaPlayableBounds('rmul2027_1v1').maxX).toBeCloseTo(4.96, 4);

    // 2. 7V7 Red RFID zones (World Z-up Red-bottom-left [0, 28] x [0, 15])
    const hasBit = (mask: bigint, bit: number) => (mask & (1n << BigInt(bit))) !== 0n;
    expect(hasBit(readRfidCards2027('rmuc2027_7v7', 4.92, 7.5, true, 0), 47)).toBe(true); // Own Start
    expect(hasBit(readRfidCards2027('rmuc2027_7v7', 2.0, 2.0, true, 0), 0)).toBe(true); // Own Supply
    expect(hasBit(readRfidCards2027('rmuc2027_7v7', 2.4, 7.5, true, 0), 2)).toBe(true); // Red Base (bit 2)
    expect(hasBit(readRfidCards2027('rmuc2027_7v7', 6.7, 7.5, true, 0), 4)).toBe(true); // Red Fortress (bit 4)
    expect(hasBit(readRfidCards2027('rmuc2027_7v7', 1.45, 12.12, true, 0), 10)).toBe(true); // Own Peak / Sniper
    expect(hasBit(readRfidCards2027('rmuc2027_7v7', 11.2, 3.7, true, 0), 8)).toBe(true); // Red Outpost (bit 8)
    const hgMask = readRfidCards2027('rmuc2027_7v7', 10.8, 7.5, true, 0.4);
    expect(hasBit(hgMask, 6) && hasBit(hgMask, 15)).toBe(true); // Central HighGround (bit 6 + terrain bit 15)
    expect(hasBit(readRfidCards2027('rmuc2027_7v7', 8.77, 7.5, true, 0), 14)).toBe(true); // Own HighlandLow
    expect(hasBit(readRfidCards2027('rmuc2027_7v7', 8.22, 2.46, true, 0), 18)).toBe(true); // Own RoadLow
    expect(hasBit(readRfidCards2027('rmuc2027_7v7', 8.22, 1.6, true, 0), 19)).toBe(true); // Own RoadHigh
    // Tunnels route 3 (9.31355, 2.25822), route 4 (13.97625, 0.56412), route 10 (14.92625, 1.53902)
    expect(hasBit(readRfidCards2027('rmuc2027_7v7', 9.31355, 2.25822, true, 0), 23)).toBe(true); // Route 3 middle
    expect(hasBit(readRfidCards2027('rmuc2027_7v7', 13.97625, 0.56412, true, 0), 26)).toBe(true); // Route 4 middle
    expect(hasBit(readRfidCards2027('rmuc2027_7v7', 14.92625, 1.53902, true, 0), 29)).toBe(true); // Route 10 middle

    // 3. 7V7 Blue symmetric RFID zones (World Z-up coords directly, team bit = 1)
    expect(hasBit(readRfidCards2027('rmuc2027_7v7', 26.0, 13.0, false, 0), 0)).toBe(true); // Blue Own Supply
    expect(hasBit(readRfidCards2027('rmuc2027_7v7', 25.6, 7.5, false, 0), 3)).toBe(true); // Blue Base (bit 3)
    expect(hasBit(readRfidCards2027('rmuc2027_7v7', 21.3, 7.5, false, 0), 5)).toBe(true); // Blue Fortress (bit 5)
    expect(hasBit(readRfidCards2027('rmuc2027_7v7', 16.8, 11.3, false, 0), 9)).toBe(true); // Blue Outpost (bit 9)
    const split = splitRfidMask((1n << 47n) | 1n);
    expect(split.rfidMask1).toBe(1);
    expect(split.rfidMask2).toBe(1 << (47 - 32));

    // 4. 3V3 Center 3x3m (bit 13), Control (bit 11/12), Supply (bit 0) & 1V1 Start (bit 47)
    expect(hasBit(readRfidCards2027('rmul2027_3v3', 6.0, 4.0, true, 0), 13)).toBe(true);
    expect(hasBit(readRfidCards2027('rmul2027_3v3', 3.5, 4.8, true, 0), 11)).toBe(true);
    expect(hasBit(readRfidCards2027('rmul2027_3v3', 1.25, 6.5, true, 0), 0)).toBe(true);
    expect(hasBit(readRfidCards2027('rmul2027_1v1', 0.95, 4.05, true, 0), 47)).toBe(true);
  });

  it.each([true, false])('uses the STEP keyhole bounds for both own and opposing base cards (red=%s)', isRed => {
    const baseMask = (legacyX: number, legacyY: number) =>
      readRfidCards2027('rmuc2027_7v7', 14 - legacyX, 7.5 - legacyY, isRed, 0.16) & 0xcn;
    // Red and blue have different front lengths and bevel slopes in the V1.1 drawing.
    expect(baseMask(8.606, 0)).toBe(0n);
    expect(baseMask(8.608, 0)).toBe(4n);
    expect(baseMask(-8.579, 0)).toBe(0n);
    expect(baseMask(-8.581, 0)).toBe(8n);
    expect(baseMask(8.66, 1.10)).toBe(0n);
    expect(baseMask(8.66, 1.00)).toBe(4n);
    expect(baseMask(-8.66, 1.00)).toBe(0n);
    expect(baseMask(-8.66, 0.90)).toBe(8n);
    expect(baseMask(9.65, 1.24)).toBe(4n);
    expect(baseMask(9.65, 1.26)).toBe(0n);
    expect(baseMask(-9.65, -1.20)).toBe(8n);
    expect(baseMask(-9.65, -1.22)).toBe(0n);
    expect(baseMask(8.55, 0)).toBe(0n);
    expect(baseMask(-8.55, 0)).toBe(0n);

    const referee = startRunningMatch('rmuc2027_7v7');
    const id = isRed ? 3 : 103;
    const x = isRed ? 4.90 : 23.10;
    referee.updateField(new Map([[id, { x, y: 7.5, z: 0.16 }]]));
    const robot = referee.getRobotInternal(id)!;
    expect(robot.canBuyHere).toBe(true);
    expect(robot.buffs).toContainEqual(expect.objectContaining({
      sourceCode: RefereeBuffSource.BaseTerritory, value: 0.5, isSustainedActive: true,
    }));
    referee.updateField(new Map([[id, { x: 28 - x, y: 7.5, z: 0.16 }]]));
    // The reader switches sides immediately, while the old point releases after 2s.
    expect(robot.rfidMask & 0xcn).toBe(isRed ? 8n : 4n);
    referee.advance(1.99);
    expect(robot.canBuyHere).toBe(true);
    referee.advance(0.01);
    expect(robot.canBuyHere).toBe(false);
    expect(robot.buffs.some(b => b.sourceCode === RefereeBuffSource.BaseTerritory && b.isSustainedActive)).toBe(false);
  });

  it('defaults muzzleSpeedMps to 0 before firing and supports Heavy (#1) 42mm local/remote supply, remote HP, and live telemetry fields', () => {
    const ref = new RefereeEngine2027('rmuc2027_7v7');
    expect(ref.getSnapshot().muzzleSpeedMps).toBe(0);

    ref.skipToStage(MATCH_STAGE.InProgress);
    expect(ref.getSnapshot().muzzleSpeedMps).toBe(0);

    // Move Heavy (#1) into Red Supply Zone and buy 3 rounds of 42mm (step=1, 10 gold/rd, independent 42 mm quota)
    const startGold = ref.getSnapshot().redGold;
    ref.updateField(new Map([[1, { x: 2, y: 2.0, z: 0 }]]));
    expect(ref.buyAmmo(1, { amount: 3 })).toBe(true);
    expect(ref.getSnapshot().redGold).toBe(startGold - 30);
    expect(ref.getSnapshot().robots.find((r) => r.robotId === 1)!.ammoRemaining).toBe(3);

    // Reject Infantry-sized remote 100-round request on Heavy; accept Heavy CTRL+3 10-round 42mm remote order (150 gold, 6s delivery)
    expect(ref.buyAmmo(1, { remote: true, amount: 100 })).toBe(false);
    expect(ref.buyAmmo(1, { remote: true, amount: 10 })).toBe(true);
    expect(ref.getSnapshot().redGold).toBe(startGold - 30 - 150);
    const pendingHeavy = ref.getSnapshot().robots.find((r) => r.robotId === 1)!;
    expect(pendingHeavy.pendingAmmoDelaySeconds).toBeCloseTo(6.0, 4);
    expect(pendingHeavy.pendingAmmoAmount).toBe(10);
    expect(pendingHeavy.deliverySeconds).toBeCloseTo(6.0, 4);

    // Advance 6s -> +10 rounds delivered
    ref.advance(6.05);
    const deliveredHeavy = ref.getSnapshot().robots.find((r) => r.robotId === 1)!;
    expect(deliveredHeavy.ammoRemaining).toBe(13);
    expect(deliveredHeavy.pendingAmmoDelaySeconds).toBe(0);

    // Heavy CTRL+1 remote health purchase (6s delivery)
    const hpRes = ref.buyRemoteHealth(1);
    expect(hpRes.accepted).toBe(true);
    expect(ref.getSnapshot().robots.find((r) => r.robotId === 1)!.pendingHealDelaySeconds).toBeCloseTo(6.0, 4);

    // Firing updates muzzleSpeedMps & sets outOfCombatSeconds > 0, and resetMatch resets muzzleSpeedMps back to 0
    expect(ref.tryFire(1, 15.8, { heavy: true }).allowed).toBe(false);
    ref.executeRefereeCommand('set-match-time', undefined, 120);
    expect(ref.tryFire(1, 15.8, { heavy: true }).allowed).toBe(true);
    const afterShot = ref.getSnapshot();
    expect(afterShot.muzzleSpeedMps).toBeCloseTo(15.8, 4);
    expect(afterShot.robots.find((r) => r.robotId === 1)!.outOfCombatSeconds).toBeGreaterThan(5.5);

    // Outpost rebuild count projection after the attacker actually occupies it.
    ref.applyOutpostDamage('red', 1000, 103);
    ref.updateField(new Map([[103, { x: 10.9, y: 3.64, z: 0.35 }]]));
    ref.advance(5.0);
    expect(ref.getSnapshot().redOutpostRebuilds).toBe(1);

    ref.resetMatch();
    expect(ref.getSnapshot().muzzleSpeedMps).toBe(0);
    expect(ref.getSnapshot().redOutpostRebuilds).toBe(0);
  });

  it('obeys RMUL 2027 3V3 §3.3.5.2 (2-card tunnel 1.5x cooling 60s, no 7V7 leap defense/XP) vs RMUC 2027 7V7 §5.6.4.5 (3-card tunnel leap vs crawl)', () => {
    // 1. RMUL 2027 3V3 §3.3.5.2 & Fig. 3-9:
    //    Only 2 own-side tunnel RFID cards exist (TunnelA in Supply Zone, TunnelB outside tunnel exit; NO middle card).
    //    Traversing or leaping over the 270mm lintel (z=0.40) from TunnelA -> TunnelB within 3s yields ONLY
    //    1.5x CoolingMultiplier for 60s, and NEVER 7V7's 25% Defense, 120s duration, 50% DoubleCrossing, or +300 XP.
    const ref3 = startRunningMatch('rmul2027_3v3');
    const step3 = (robotId: number, x: number, y: number, z: number, dt = 0.5) => {
      ref3.updateField(new Map([[robotId, { x, y, z }]]));
      if (dt > 0) ref3.advance(dt);
    };

    // Red 3 leaps over own tunnel lintel (z=0.40 at x=3.5) from TunnelA (2.0, 7.48) -> TunnelB (4.09, 7.48) in 1s
    step3(3, 2.0, 7.48, 0.0, 0.5);
    step3(3, 3.5, 7.48, 0.4, 0.5);
    step3(3, 4.09, 7.48, 0.0, 0);

    const r3 = ref3.getSnapshot().robots.find((r) => r.robotId === 3)!;
    const coolingBuffs3 = r3.buffs.filter(
      (b) => b.sourceCode === RefereeBuffSource.TerrainLeap && b.kind === RefereeBuffKind.CoolingMultiplier,
    );
    const defenseLeapBuffs3 = r3.buffs.filter(
      (b) => b.sourceCode === RefereeBuffSource.TerrainLeap && b.kind === RefereeBuffKind.Defense,
    );
    expect(coolingBuffs3).toHaveLength(1);
    expect(coolingBuffs3[0].value).toBeCloseTo(1.5, 4);
    expect(coolingBuffs3[0].remainingSeconds).toBeCloseTo(60, 1);
    expect(defenseLeapBuffs3).toHaveLength(0);
    expect(r3.experience).toBe(0);

    // 3V3 opponent tunnel (Blue TunnelA -> Blue TunnelB) MUST NOT trigger any buff
    step3(1, 10.0, 0.52, 0.0, 0.5);
    step3(1, 7.91, 0.52, 0.0, 0);
    const r1Opp = ref3.getSnapshot().robots.find((r) => r.robotId === 1)!;
    expect(r1Opp.buffs.filter((b) => b.sourceCode === RefereeBuffSource.TerrainLeap)).toHaveLength(0);

    // 3V3 > 3s elapsed MUST NOT trigger
    step3(7, 2.0, 7.48, 0.0, 3.5);
    step3(7, 4.09, 7.48, 0.0, 0);
    const r7Slow = ref3.getSnapshot().robots.find((r) => r.robotId === 7)!;
    expect(r7Slow.buffs.filter((b) => b.sourceCode === RefereeBuffSource.TerrainLeap)).toHaveLength(0);

    // 3V3 touching another RFID card (Central Control Zone at 6,4) in between MUST cancel crossing
    step3(107, 10.0, 0.52, 0.0, 0.4);
    step3(107, 6.0, 4.0, 0.0, 0.4);
    step3(107, 7.91, 0.52, 0.0, 0);
    const r107Interrupted = ref3.getSnapshot().robots.find((r) => r.robotId === 107)!;
    expect(r107Interrupted.buffs.filter((b) => b.sourceCode === RefereeBuffSource.TerrainLeap)).toHaveLength(0);

    // 2. RMUC 2027 7V7 §5.6.4.5 Table 5-27:
    //    Route 3 tunnel center=(9.31355, 2.25822), axis=(0, -1): TunnelA y=2.85, TunnelMiddle y=2.25822, TunnelB y=1.67.
    //    Leaping OVER (z=0.50 skips TunnelMiddle) -> 25% Defense (30s) + 300 XP;
    //    Crawling UNDER (z=0.0 hits TunnelMiddle) -> 1.5x CoolingMultiplier (120s) + 300 XP.
    const ref7 = startRunningMatch('rmuc2027_7v7');
    const step7 = (robotId: number, x: number, y: number, z: number, dt = 0.5) => {
      ref7.updateField(new Map([[robotId, { x, y, z }]]));
      if (dt > 0) ref7.advance(dt);
    };

    // Red 3 leaps OVER route 3 tunnel (z=0.50 > ceiling -> skips TunnelMiddle)
    step7(3, 9.31355, 2.85, 0.0, 0.5);
    step7(3, 9.31355, 2.25822, 0.5, 0.5);
    step7(3, 9.31355, 1.67, 0.0, 0);
    const r3Leap7 = ref7.getSnapshot().robots.find((r) => r.robotId === 3)!;
    expect(
      r3Leap7.buffs.some(
        (b) =>
          b.sourceCode === RefereeBuffSource.TerrainLeap &&
          b.kind === RefereeBuffKind.Defense &&
          Math.abs(b.value - 0.25) < 1e-4 &&
          b.remainingSeconds > 29,
      ),
    ).toBe(true);
    expect(r3Leap7.experience).toBe(300);

    // Red 4 crawls UNDER route 3 tunnel (z=0.0 hits TunnelMiddle)
    step7(4, 9.31355, 2.85, 0.0, 0.5);
    step7(4, 9.31355, 2.25822, 0.0, 0.5);
    step7(4, 9.31355, 1.67, 0.0, 0);
    const r4Crawl7 = ref7.getSnapshot().robots.find((r) => r.robotId === 4)!;
    expect(
      r4Crawl7.buffs.some(
        (b) =>
          b.sourceCode === RefereeBuffSource.TerrainLeap &&
          b.kind === RefereeBuffKind.CoolingMultiplier &&
          Math.abs(b.value - 1.5) < 1e-4 &&
          b.remainingSeconds > 119,
      ),
    ).toBe(true);
    expect(r4Crawl7.experience).toBe(300);
  });
});

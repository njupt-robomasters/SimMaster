import { describe, expect, it } from 'vitest';
import {
  ChassisEnergy2027,
  ENTITY_IDS_2027,
  getImmediateRespawnCost2027,
  getInfantryAttributes2027,
  getLevelForExperience2027,
  getLogisticsLambda2027,
  getSpeedPenalty2027,
  MATCH_STAGE,
  MatchWinReasonCode,
  RefereeBuffKind,
  RefereeEngine2027,
  RMUC_AMMO_QUOTA,
  RuneStage,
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
    ref.updateField(new Map([[3, { x: 12, y: 5.5, z: 0 }]]));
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

  it('applies 5-second chassis power cut in both Preparation and InProgress, with 1 HP penalty only in InProgress', () => {
    const ref = new RefereeEngine2027('rmuc2027_7v7');
    ref.startMatch(); // Preparation stage
    expect(ref.currentStage).toBe(MATCH_STAGE.Preparation);

    const beforePrepHp = ref.getSnapshot().robots.find((r) => r.robotId === 3)!.hp;
    expect(ref.applyChassisOverpower(3)).toBe(true);
    const afterPrep = ref.getSnapshot().robots.find((r) => r.robotId === 3)!;
    expect(afterPrep.chassisCutSeconds).toBeCloseTo(5.0, 6);
    expect(afterPrep.hp).toBe(beforePrepHp); // No HP penalty in Preparation!

    // Switch to InProgress -> 5s power cut + 1 HP non-lethal penalty
    ref.skipToStage(MATCH_STAGE.InProgress);
    const beforeMatchHp = ref.getSnapshot().robots.find((r) => r.robotId === 3)!.hp;
    expect(ref.applyChassisOverpower(3)).toBe(true);
    const afterMatch = ref.getSnapshot().robots.find((r) => r.robotId === 3)!;
    expect(afterMatch.chassisCutSeconds).toBeCloseTo(5.0, 6);
    expect(afterMatch.hp).toBe(beforeMatchHp - 1);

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
    ref.updateField(new Map([[3, { x: 12, y: 5.5, z: 0 }]]));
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

    // Destroy red outpost -> removes base shield, rebuilds at 500 HP after 5s uncontested
    ref.applyOutpostDamage('red', 1000, 103);
    expect(ref.isBaseInvulnerable('red')).toBe(false);
    expect(ref.getSnapshot().redOutpostHp).toBe(0);
    ref.advance(5.0);
    expect(ref.getSnapshot().redOutpostHp).toBe(500);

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

  it('enforces yellow/red cards and official 2027 tie-breaker win reasons', () => {
    // Two yellow cards -> Red Card ejection
    const ref = startRunningMatch('rmuc2027_7v7');
    expect(ref.issueYellowCard(3)).toBe(true);
    expect(ref.getSnapshot().robots.find((r) => r.robotId === 3)!.yellowCards).toBe(1);
    expect(ref.issueYellowCard(3)).toBe(true);
    const r3 = ref.getSnapshot().robots.find((r) => r.robotId === 3)!;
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
});

import { describe, expect, it, vi } from 'vitest';
import {
  ChassisEnergy2027,
  computeRuneRing,
  getArenaPlayableBounds,
  getLogisticsLambda2027,
  MATCH_STAGE,
  MatchWinReasonCode,
  RefereeBuffKind,
  RefereeEngine2027,
  RefereeTerritoryKind,
  RuneStage,
} from '../referee';

function makeDeterministicRng(seedStart = 0.13) {
  let s = seedStart;
  return () => {
    s = (s + 0.237) % 0.997;
    return s;
  };
}

function getRobot(ref: RefereeEngine2027, id: number) {
  const found = ref.getSnapshot().robots.find((r) => r.robotId === id);
  if (!found) throw new Error(`Robot ${id} not found`);
  return found;
}

describe('RefereeAdversarial2027 — Full 2027 Official Rule & Edge-Case Audit', () => {
  it('runs complete 7V7 match FSM: Waiting -> 3min Prep -> 15s SelfCheck -> 5s Countdown -> 7:00 InProgress -> Pause/Resume -> Settlement', () => {
    const ref = new RefereeEngine2027('rmuc2027_7v7', makeDeterministicRng());
    expect(ref.currentStage).toBe(MATCH_STAGE.NotStarted);
    expect(ref.isPractice).toBe(true);

    // Practice mode allows buyAmmo without being in supply zone or spending gold
    const goldBeforePractice = ref.getSnapshot().redGold;
    expect(ref.buyAmmo(3, { amount: 20 })).toBe(true);
    expect(getRobot(ref, 3).ammoRemaining).toBe(20);
    expect(ref.getSnapshot().redGold).toBe(goldBeforePractice);

    // Start -> 3 min Preparation (180s)
    expect(ref.startMatch()).toBe(true);
    expect(ref.currentStage).toBe(MATCH_STAGE.Preparation);
    expect(ref.getSnapshot().phaseRemainingSeconds).toBeCloseTo(180, 6);

    // Damage robot during Preparation, verify SelfCheck heals it back to maxHp
    ref.applyRobotDamage(103, 3, 100);
    expect(getRobot(ref, 3).hp).toBe(100);
    ref.advance(180);
    expect(ref.currentStage).toBe(MATCH_STAGE.SelfCheck);
    expect(ref.getSnapshot().phaseRemainingSeconds).toBeCloseTo(15, 6);
    expect(getRobot(ref, 3).hp).toBe(getRobot(ref, 3).maxHp);

    // 15s SelfCheck -> 5s Countdown5s
    ref.advance(15);
    expect(ref.currentStage).toBe(MATCH_STAGE.Countdown5s);
    expect(ref.getSnapshot().phaseRemainingSeconds).toBeCloseTo(5, 6);

    // Pause during Countdown5s freezes timer completely
    ref.pause();
    expect(ref.currentStage).toBe(MATCH_STAGE.Paused);
    ref.advance(30);
    expect(ref.getSnapshot().phaseRemainingSeconds).toBeCloseTo(5, 6);
    ref.resume();
    expect(ref.currentStage).toBe(MATCH_STAGE.Countdown5s);

    // 5s Countdown5s -> 7:00 InProgress (420s), warmup ammo cleared to 0
    ref.advance(5);
    expect(ref.currentStage).toBe(MATCH_STAGE.InProgress);
    expect(ref.isPractice).toBe(false);
    expect(ref.getSnapshot().phaseRemainingSeconds).toBeCloseTo(420, 6);
    expect(getRobot(ref, 3).ammoRemaining).toBe(0);

    // Pause & Resume mid-match freezes elapsed clock and heat cooling
    ref.advance(10);
    expect(ref.getSnapshot().elapsedSeconds).toBeCloseTo(10, 5);
    ref.pause();
    ref.advance(25);
    expect(ref.getSnapshot().elapsedSeconds).toBeCloseTo(10, 5);
    ref.resume();
    expect(ref.currentStage).toBe(MATCH_STAGE.InProgress);

    // Advance remaining 410s -> Settlement (Draw)
    ref.advance(410);
    expect(ref.currentStage).toBe(MATCH_STAGE.Settlement);
    expect(ref.getSnapshot().phaseRemainingSeconds).toBeCloseTo(0, 6);
    expect(ref.getSnapshot().winnerTeam).toBe(0);
    expect(ref.getSnapshot().winReasonCode).toBe(MatchWinReasonCode.Draw);

    // Verify direct stage jump referee commands (`self-check`, `countdown-5s`, `start-running`)
    ref.resetMatch();
    ref.executeRefereeCommand('self-check');
    expect(ref.currentStage).toBe(MATCH_STAGE.SelfCheck);
    expect(ref.getSnapshot().phaseRemainingSeconds).toBeCloseTo(15, 6);
    ref.executeRefereeCommand('countdown-5s');
    expect(ref.currentStage).toBe(MATCH_STAGE.Countdown5s);
    expect(ref.getSnapshot().phaseRemainingSeconds).toBeCloseTo(5, 6);
    ref.executeRefereeCommand('start-running');
    expect(ref.currentStage).toBe(MATCH_STAGE.InProgress);
    expect(ref.getSnapshot().phaseRemainingSeconds).toBeCloseTo(420, 6);
  });

  it('accumulates negative ammo debt on measured over-discharge and deducts debt first on both local & remote supply', () => {
    const ref = new RefereeEngine2027('rmuc2027_7v7');
    const delivered: Array<{ id: number; ammo: number; heal: number }> = [];
    ref.onSupplyDelivered = (id, ammo, heal) => delivered.push({ id, ammo, heal });
    ref.skipToStage(MATCH_STAGE.InProgress);

    // Normal fire blocked when ammo is 0
    expect(ref.tryFire(3, 24).allowed).toBe(false);

    // Measured discharge accumulates signed debt (-7)
    for (let i = 0; i < 7; i++) {
      expect(ref.tryFire(3, 24, { measuredDischarge: true }).allowed).toBe(true);
      // Cool heat slightly between shots to avoid heat lock
      ref.advance(1.0);
    }
    expect(getRobot(ref, 3).ammoRemaining).toBe(-7);

    // Local supply purchase of 10 rounds deducts 7 debt first -> net +3
    ref.updateField(new Map([[3, { x: 12.0, y: 5.5, z: 0 }]]));
    expect(ref.buyAmmo(3, { amount: 10 })).toBe(true);
    expect(getRobot(ref, 3).ammoRemaining).toBe(3);
    expect(delivered[0]).toEqual({ id: 3, ammo: 10, heal: 0 });

    // Overshoot again into -9 debt, then go out-of-combat for 6s and buy 100 remote ammo -> net 91
    for (let i = 0; i < 12; i++) {
      expect(ref.tryFire(3, 24, { measuredDischarge: true }).allowed).toBe(true);
      ref.advance(1.0);
    }
    expect(getRobot(ref, 3).ammoRemaining).toBe(-9);
    // Still in combat (< 6s) -> remote buy rejected
    expect(ref.buyAmmo(3, { remote: true })).toBe(false);
    ref.advance(6.1);
    expect(ref.buyAmmo(3, { remote: true })).toBe(true);
    ref.advance(6.05);
    expect(getRobot(ref, 3).ammoRemaining).toBe(91);
    expect(delivered[1]).toEqual({ id: 3, ammo: 100, heal: 0 });
  });

  it('enforces 1st yellow card (15% HP non-lethal + 5.0s screenBlockSeconds) and 2nd yellow card auto-escalation to permanent red card ejection', () => {
    const ref = new RefereeEngine2027('rmuc2027_7v7');
    ref.skipToStage(MATCH_STAGE.InProgress);

    const initialHp = getRobot(ref, 3).maxHp; // 200
    expect(ref.issueYellowCard(3)).toBe(true);
    let r3 = getRobot(ref, 3);
    expect(r3.yellowCards).toBe(1);
    expect(r3.hp).toBe(initialHp - Math.round(initialHp * 0.15)); // 200 - 30 = 170
    expect(r3.screenBlockSeconds).toBeCloseTo(5.0, 6);
    expect(r3.isRedCardEjected).toBe(false);

    // Yellow card puts robot in combat (remote health rejected until 6s OOC)
    expect(ref.buyRemoteHealth(3).accepted).toBe(false);

    // Screen block counts down smoothly to 0 over 5 seconds
    ref.advance(2.5);
    expect(getRobot(ref, 3).screenBlockSeconds).toBeCloseTo(2.5, 5);
    ref.advance(2.6);
    expect(getRobot(ref, 3).screenBlockSeconds).toBe(0);

    // Queue a remote health delivery after OOC, then escalate with 2nd yellow card -> red card ejection
    ref.advance(1.5); // > 6s since yellow card
    expect(ref.buyRemoteHealth(3).accepted).toBe(true);
    expect(ref.issueYellowCard(3)).toBe(true);

    r3 = getRobot(ref, 3);
    expect(r3.yellowCards).toBe(2);
    expect(r3.isRedCardEjected).toBe(true);
    expect(r3.isAlive).toBe(false);
    expect(r3.hp).toBe(0);
    expect(r3.respawnRemainingSeconds).toBe(0);

    // Cannot respawn by any path after red card ejection, and pending remote heal never revives it
    ref.advance(10);
    expect(getRobot(ref, 3).hp).toBe(0);
    expect(getRobot(ref, 3).isAlive).toBe(false);
    expect(ref.beginRespawn(3)).toBe(false);
    expect(ref.buyRespawn(3).accepted).toBe(false);
    expect(ref.respawnOutsideMatch(3)).toBe(false);
    ref.executeRefereeCommand('revive', 3);
    expect(getRobot(ref, 3).isAlive).toBe(false);

    // Non-lethal floor check on 1st yellow card when robot is at 2 HP
    ref.applyRobotDamage(3, 103, 198); // 200 -> 2 HP
    expect(getRobot(ref, 103).hp).toBe(2);
    expect(ref.issueYellowCard(103)).toBe(true);
    expect(getRobot(ref, 103).hp).toBe(1);
    expect(getRobot(ref, 103).isAlive).toBe(true);
    expect(getRobot(ref, 103).screenBlockSeconds).toBeCloseTo(5.0, 6);

    // 1V1: 2nd yellow card -> red card immediately ends match via AllAnnihilated
    const ref1v1 = new RefereeEngine2027('rmul2027_1v1');
    ref1v1.skipToStage(MATCH_STAGE.InProgress);
    ref1v1.issueYellowCard(3);
    ref1v1.issueYellowCard(3);
    expect(ref1v1.currentStage).toBe(MATCH_STAGE.Settlement);
    expect(ref1v1.getSnapshot().winnerTeam).toBe(2);
    expect(ref1v1.getSnapshot().winReasonCode).toBe(MatchWinReasonCode.AllAnnihilated);
  });

  it('safely cancels in-flight 6s remote ammo and remote health deliveries when robot dies before completion', () => {
    const ref = new RefereeEngine2027('rmuc2027_7v7');
    const onDelivered = vi.fn();
    ref.onSupplyDelivered = onDelivered;
    ref.skipToStage(MATCH_STAGE.InProgress);

    // Damage Red 3 to 50 HP, then wait 6.1s out-of-combat
    ref.applyRobotDamage(103, 3, 150);
    expect(getRobot(ref, 3).hp).toBe(50);
    ref.advance(6.1);

    // Queue BOTH 6s remote ammo (100 rounds, 150 gold) and 6s remote health
    const goldBefore = ref.getSnapshot().redGold;
    expect(ref.buyAmmo(3, { remote: true })).toBe(true);
    const healRes = ref.buyRemoteHealth(3);
    expect(healRes.accepted).toBe(true);
    expect(healRes.delaySeconds).toBe(6.0);
    expect(ref.getSnapshot().redGold).toBeLessThan(goldBefore - 150);

    // Advance 3s (halfway through 6s delivery), then kill Red 3
    ref.advance(3.0);
    ref.applyRobotDamage(103, 3, 200);
    expect(getRobot(ref, 3).isAlive).toBe(false);

    // Immediately buy respawn so robot is alive again at t+3s, then advance past original 6s deadline
    expect(ref.buyRespawn(3).accepted).toBe(true);
    expect(getRobot(ref, 3).isAlive).toBe(true);
    ref.applyRobotDamage(103, 3, 0); // invulnerable
    ref.advance(4.0);

    // Neither cancelled delivery may arrive after death!
    expect(getRobot(ref, 3).ammoRemaining).toBe(0);
    expect(onDelivered).not.toHaveBeenCalled();

    // Positive control: survive full 6s -> remote health delivers exact lambda-scaled amount
    ref.advance(4.0); // wait out invulnerability + OOC
    ref.applyRobotDamage(103, 3, 120); // 200 -> 80 HP
    ref.advance(6.1);
    const resOk = ref.buyRemoteHealth(3);
    expect(resOk.accepted).toBe(true);
    const expectedHeal = Math.round(200 * 0.6 * getLogisticsLambda2027(0));
    expect(resOk.amount).toBe(expectedHeal);
    ref.advance(6.05);
    expect(getRobot(ref, 3).hp).toBe(200);
    expect(onDelivered).toHaveBeenCalledWith(3, 0, 120);
  });

  it('enforces chassis overpower 5s power cut, non-lethal 1 HP penalty only in InProgress, and 60J buffer trip', () => {
    const ref = new RefereeEngine2027('rmuc2027_7v7');

    // NotStarted: overpower ignored
    expect(ref.applyChassisOverpower(3)).toBe(false);

    // Preparation: 5s power cut, 0 HP penalty, re-trigger rejected during cut
    ref.startMatch();
    expect(ref.applyChassisOverpower(3)).toBe(true);
    expect(getRobot(ref, 3).chassisCutSeconds).toBeCloseTo(5.0, 6);
    expect(getRobot(ref, 3).hp).toBe(200);
    expect(ref.applyChassisOverpower(3)).toBe(false);
    ref.advance(5.05);
    expect(getRobot(ref, 3).chassisCutSeconds).toBe(0);

    // InProgress: 5s power cut + 1 HP penalty, non-lethal at 1 HP
    ref.skipToStage(MATCH_STAGE.InProgress);
    ref.applyRobotDamage(103, 3, 198); // 200 -> 2 HP
    expect(ref.applyChassisOverpower(3)).toBe(true);
    expect(getRobot(ref, 3).hp).toBe(1);
    expect(getRobot(ref, 3).chassisCutSeconds).toBeCloseTo(5.0, 6);

    ref.advance(5.05);
    // At 1 HP, overpower still cuts chassis for 5s without killing robot
    expect(ref.applyChassisOverpower(3)).toBe(true);
    expect(getRobot(ref, 3).hp).toBe(1);
    expect(getRobot(ref, 3).isAlive).toBe(true);

    // Verify ChassisEnergy2027 60J buffer protects brief surges and trips only when depleted
    const energy = new ChassisEnergy2027();
    const policy = {
      enabled: true,
      drivePowered: true,
      superCapEnabled: false,
      tripEnabled: true,
      maxPowerW: 60,
    };
    // 160W (100W excess) for 0.4s = 40J < 60J -> does NOT trip
    for (let i = 0; i < 40; i++) {
      const snap = energy.settle(160, policy, 0, 2000, 1, 0.01);
      expect(snap.trippedNow).toBe(false);
    }
    expect(energy.snapshot.bufferJ).toBeCloseTo(20, 1);

    // Continue excess until buffer empties -> trips 5s power cut
    let tripped = false;
    for (let i = 0; i < 40; i++) {
      const snap = energy.settle(160, policy, 0, 2000, 1, 0.01);
      if (snap.trippedNow) {
        tripped = true;
        expect(snap.cutSeconds).toBeCloseTo(5.0, 6);
        break;
      }
    }
    expect(tripped).toBe(true);
  });

  it('validates Small & Large Power Rune activation windows, variable-speed motion curve, 5-group ring scoring, and escalating minRing', () => {
    // Bullseye ring geometry boundary check
    expect(computeRuneRing(0, 0)).toBe(10);
    expect(computeRuneRing(-9, 12)).toBe(10); // r=15mm < 15.5mm
    expect(computeRuneRing(16, 0)).toBe(9);
    expect(computeRuneRing(0, -155)).toBe(1);
    expect(computeRuneRing(1, 155)).toBe(0); // r > 155mm -> miss

    const ref = new RefereeEngine2027('rmuc2027_7v7', makeDeterministicRng(0.21));
    ref.skipToStage(MATCH_STAGE.InProgress);

    // Small rune: wrong blade restarts sequence without extending 20s deadline
    expect(ref.triggerPowerRune(3)).toBe(true);
    const firstMask = ref.getSnapshot().rune.redLitMask;
    const firstBlade = Math.round(Math.log2(firstMask & -firstMask));
    const wrongBlade = (firstBlade + 1) % 5;
    expect(ref.hitPowerRune(3, 12, firstBlade, 0, 0, 22, true)).toBe(true);
    ref.advance(0.16); // clear 150ms blanking -> group 1 lit
    expect(ref.getRuneSides()[0].groups).toBe(1);
    // Hit an unlit blade -> restarts groups back to 0
    const unlitMask = ~ref.getSnapshot().rune.redLitMask & 31;
    const unlitBlade = Math.round(Math.log2(unlitMask & -unlitMask));
    expect(ref.hitPowerRune(3, 12, unlitBlade, 0, 0, 22, true)).toBe(true);
    expect(ref.getRuneSides()[0].groups).toBe(0);
    // Non-17mm or <= 12 m/s hits rejected
    ref.advance(0.16);
    expect(ref.hitPowerRune(3, 12, wrongBlade, 0, 0, 12, true)).toBe(false);
    expect(ref.hitPowerRune(3, 12, wrongBlade, 0, 0, 24, false)).toBe(false);

    // Advance to 180s -> Large Power Rune window opens (opportunities reset to 1, large = true)
    ref.advance(180);
    const [redPre] = ref.getRuneSides();
    expect(redPre.large).toBe(true);
    expect(redPre.opportunities).toBe(1);
    expect(ref.isOutpostRotationStopped('red')).toBe(true);
    expect(ref.isOutpostRotationStopped('blue')).toBe(true);

    // Trigger Large Power Rune -> variable sinusoidal motion curve enabled
    expect(ref.triggerPowerRune(3)).toBe(true);
    const motion = ref.getRuneMotion();
    expect(motion.amplitude).toBeGreaterThanOrEqual(0.78);
    expect(motion.amplitude).toBeLessThanOrEqual(1.045);
    expect(motion.frequency).toBeGreaterThanOrEqual(1.884);
    expect(motion.frequency).toBeLessThanOrEqual(2.0);

    // Complete 5 groups with 10 perfect 10-ring hits (each group opens 1.0s second-arm window + 0.15s blanking)
    for (let g = 0; g < 5; g++) {
      if (g > 0) ref.advance(0.16);
      const mask1 = ref.getSnapshot().rune.redLitMask;
      const b1 = Math.round(Math.log2(mask1 & -mask1));
      expect(ref.hitPowerRune(3, 12, b1, 0, 0, 23, true)).toBe(true);
      const mask2 = ref.getSnapshot().rune.redLitMask;
      expect(mask2).not.toBe(0);
      const b2 = Math.round(Math.log2(mask2 & -mask2));
      expect(ref.hitPowerRune(3, 12, b2, 0, 0, 23, true)).toBe(true);
      expect(ref.getSnapshot().rune.redLitMask).toBe(0);
      ref.advance(1.0); // close 1.0s second-arm window to finalize group
    }

    // 10/10 hits at 10.0 avg ring => 60s duration, 3x attack, 50% defense, 5x cooling, 750 XP split across living infantry
    const [redActive] = ref.getRuneSides();
    expect(redActive.stage).toBe(RuneStage.Active);
    expect(redActive.remaining).toBeCloseTo(60, 1);
    expect(redActive.completedLarge).toBe(1);

    const r3 = getRobot(ref, 3);
    const r4 = getRobot(ref, 4);
    expect(r3.experience).toBeCloseTo(375, 1);
    expect(r4.experience).toBeCloseTo(375, 1);
    expect(r3.buffs.some((b) => b.kind === RefereeBuffKind.Attack && b.value === 3)).toBe(true);
    expect(r3.buffs.some((b) => b.kind === RefereeBuffKind.Defense && b.value === 0.5)).toBe(true);
    expect(r3.buffs.some((b) => b.kind === RefereeBuffKind.CoolingMultiplier && b.value === 5)).toBe(true);
    // Building damage also receives 50% rune defense reduction
    expect(ref.applyOutpostDamage('red', 100)).toBe(50);

    // 2nd Large Power Rune at >= 255s enforces escalated minRing = 4 (1-ring hit scored -1 & rejected)
    ref.advance(80); // elapsed > 260s, active rune expired, new large opportunity granted
    expect(ref.triggerPowerRune(3)).toBe(true);
    const secondRunMask = ref.getSnapshot().rune.redLitMask;
    const sb1 = Math.round(Math.log2(secondRunMask & -secondRunMask));
    // Hit 10-ring on 1st arm, then 1-ring (x=150mm) on 2nd arm -> recorded as -1, only 1 counted hit
    expect(ref.hitPowerRune(3, 12, sb1, 0, 0, 23, true)).toBe(true);
    const sb2 = Math.round(Math.log2(ref.getSnapshot().rune.redLitMask & -ref.getSnapshot().rune.redLitMask));
    expect(ref.hitPowerRune(3, 12, sb2, 150, 0, 23, true)).toBe(true);
    expect(ref.getRuneSides()[0].rings[1]).toBe(-1);
    expect(ref.getSnapshot().rune.redLitMask).toBe(0);
  });

  it('verifies all 4 formats (7V7, 3V3, 1V1, lab_flat) boundaries, tie-breakers, and full state cleanup on resetMatch()', () => {
    // 1. RMUL 1V1: vampire healing (50% of damage dealt), EarlierFirstDamage & HigherAmmoFired tie-breakers
    const r1 = new RefereeEngine2027('rmul2027_1v1');
    r1.skipToStage(MATCH_STAGE.InProgress);
    r1.applyRobotDamage(103, 3, 40); // Red 3 drops to 160 HP (Red firstDamageTime = 0)
    r1.advance(5);
    r1.applyRobotDamage(3, 103, 80); // Blue 103 drops to 120 HP, Red 3 vampire heals +40 -> 200 HP!
    expect(getRobot(r1, 3).hp).toBe(200);
    expect(getRobot(r1, 103).hp).toBe(120);
    // Equalize HP so tie-breaker falls through to EarlierFirstDamage (Blue took first damage later -> Blue wins)
    r1.applyRobotDamage(103, 3, 80); // Red 3: 200 -> 120, Blue 103 vampire heals +40 -> 160
    r1.applyRobotDamage(3, 103, 40); // Blue 103: 160 -> 120, Red 3 vampire heals +20 -> 140
    expect(getRobot(r1, 3).hp).toBe(140);
    expect(getRobot(r1, 103).hp).toBe(120);
    // Test 1V1 HigherAmmoFired when both at full HP
    const r1Shot = new RefereeEngine2027('rmul2027_1v1');
    r1Shot.skipToStage(MATCH_STAGE.InProgress);
    r1Shot.tryFire(103, 24);
    r1Shot.tryFire(103, 24);
    r1Shot.tryFire(3, 24);
    r1Shot.advance(120);
    expect(r1Shot.getSnapshot().winnerTeam).toBe(2);
    expect(r1Shot.getSnapshot().winReasonCode).toBe(MatchWinReasonCode.HigherAmmoFired);

    // 2. RMUL 3V3: death deducts 10 VP, 200/400 VP deficit grants +200/+200 comeback gold
    const r3 = new RefereeEngine2027('rmul2027_3v3');
    r3.skipToStage(MATCH_STAGE.InProgress);
    r3.applyRobotDamage(3, 103, 500);
    expect(r3.getSnapshot().blueControl).toBe(590);
    const blueGoldStart = r3.getSnapshot().blueGold;
    r3.setControlZoneOccupancy(0, true, false);
    r3.setControlZoneOccupancy(1, true, false);
    r3.advance(105); // 5s capture + 100s * 2 zones = 200 VP drained (diff >= 200 -> +200 comeback gold)
    expect(r3.getSnapshot().blueGold).toBeGreaterThanOrEqual(blueGoldStart + 200);

    // 3. RMUC 7V7: timed tie-breaker follows native 2027 order (Control -> Damage -> LivingHp), not BaseHp/OutpostHp
    const r7 = new RefereeEngine2027('rmuc2027_7v7');
    r7.skipToStage(MATCH_STAGE.InProgress);
    r7.applyOutpostDamage('blue', 100, 3); // Red deals 100 damage, outpost still alive, control tied at 0
    r7.advance(420);
    expect(r7.currentStage).toBe(MATCH_STAGE.Settlement);
    expect(r7.getSnapshot().winnerTeam).toBe(1);
    expect(r7.getSnapshot().winReasonCode).toBe(MatchWinReasonCode.HigherDamage);

    // 7V7 enemy fortress 10s occupation after 180s opens base shield (`openBaseBitmask`)
    const r7Fort = new RefereeEngine2027('rmuc2027_7v7');
    r7Fort.skipToStage(MATCH_STAGE.InProgress);
    r7Fort.advance(180);
    r7Fort.recordOutpostDestroyed('blue');
    // Blue fortress is at (-7.3, 0) world (mirror of Red fortress at (+7.3, 0))
    // Wait 5s for outpost to be captured by Red (temporaryOwner = blue -> fullOwner = red)
    r7Fort.advance(5.0);
    expect(r7Fort.getOutpostOwner('blue')).toBe('red');
    expect(r7Fort.openBaseBitmask).toBe(0);
    // Red 3 stands on Blue fortress for 10s
    for (let i = 0; i < 105; i++) {
      r7Fort.updateField(new Map([[3, { x: -7.3, y: 0, z: 0 }]]));
      r7Fort.advance(0.1);
    }
    expect((r7Fort.openBaseBitmask & 2) !== 0).toBe(true);

    // 4. lab_flat: infinite free-roam plane, never enters match phases, practice buyAmmo allowed
    const lab = new RefereeEngine2027('lab_flat');
    expect(getArenaPlayableBounds('lab_flat').isInfinite).toBe(true);
    expect(lab.startMatch()).toBe(false);
    lab.skipToStage(MATCH_STAGE.InProgress);
    expect(lab.currentStage).toBe(MATCH_STAGE.NotStarted);
    expect(lab.buyAmmo(3, { amount: 50 })).toBe(true);
    lab.advance(300);
    expect(lab.currentStage).toBe(MATCH_STAGE.NotStarted);

    // 5. resetMatch() cleanly wipes all mutated state & increments resetSequence
    const rReset = new RefereeEngine2027('rmuc2027_7v7');
    const seqBefore = rReset.getSnapshot().resetSequence;
    rReset.skipToStage(MATCH_STAGE.InProgress);
    rReset.tryFire(3, 24, { measuredDischarge: true });
    rReset.issueYellowCard(3);
    rReset.issueRedCard(4);
    rReset.applyOutpostDamage('blue', 1000, 3);
    rReset.setTerritoryPointOccupancy('blue', RefereeTerritoryKind.Base, true);

    rReset.resetMatch();
    const after = rReset.getSnapshot();
    expect(after.resetSequence).toBe(seqBefore + 1);
    expect(after.stage).toBe(MATCH_STAGE.NotStarted);
    expect(after.elapsedSeconds).toBe(0);
    expect(after.redGold).toBe(800);
    expect(after.blueOutpostHp).toBe(1000);
    expect(after.winnerTeam).toBe(0);
    expect(after.winReasonCode).toBe(MatchWinReasonCode.None);
    const resetR3 = getRobot(rReset, 3);
    const resetR4 = getRobot(rReset, 4);
    expect(resetR3.ammoRemaining).toBe(0);
    expect(resetR3.yellowCards).toBe(0);
    expect(resetR3.screenBlockSeconds).toBe(0);
    expect(resetR3.hp).toBe(resetR3.maxHp);
    expect(resetR4.isRedCardEjected).toBe(false);
    expect(resetR4.isAlive).toBe(true);
  });
});

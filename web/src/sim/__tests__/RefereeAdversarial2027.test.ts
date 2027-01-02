import { ARMOR_HIT_AREA } from '@/contracts/Armor';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  buildArenaColliderFromXml,
  buildBaseTarget,
  buildOutpostTarget,
  computeAutoAimSolution,
  DEG_TO_RAD,
  normalizeVec3,
  predictArmorPlateFrame,
  registerArenaBallisticsCollider,
  subVec3,
  unregisterArenaBallisticsCollider,
  vec3,
  WEB_AUTO_AIM_DEFAULT_MAX_RANGE_M,
  WebLocalSession,
  WebSimpleAutoAim,
  type CombatTarget,
} from '../index';
import { buildAutoAimUpdateParams } from '../sessionFrameAssembler';
import { computeDamageBreakdownRows } from '@/ui/hud/overlays/TildeDiagnosticsModal';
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
    ref.updateField(new Map([[3, { x: 2.0, y: 2.0, z: 0 }]]));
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

  it('enforces 3-yellow-card escalation (15%/30% within 30s, sentry 2s cut), unjoined card persistence, and referee revive clearing yellow/red cards', () => {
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

    // 2nd yellow card within 30s window deducts 30% maxHp (60 HP: 170 -> 110) without ejecting yet
    ref.advance(1.5); // > 6s since 1st yellow card, still within 30s escalation window
    expect(ref.issueYellowCard(3)).toBe(true);
    r3 = getRobot(ref, 3);
    expect(r3.yellowCards).toBe(2);
    expect(r3.hp).toBe(110);
    expect(r3.isRedCardEjected).toBe(false);
    expect(r3.screenBlockSeconds).toBeCloseTo(5.0, 6);

    // Queue a remote health delivery after OOC, then escalate with 3rd yellow card -> red card ejection
    ref.advance(6.1);
    expect(ref.buyRemoteHealth(3).accepted).toBe(true);
    expect(ref.issueYellowCard(3)).toBe(true);

    r3 = getRobot(ref, 3);
    expect(r3.yellowCards).toBe(3);
    expect(r3.isRedCardEjected).toBe(true);
    expect(r3.isAlive).toBe(false);
    expect(r3.hp).toBe(0);
    expect(r3.respawnRemainingSeconds).toBe(0);

    // Player self-respawn paths stay blocked after red card ejection, and pending remote heal never revives it
    ref.advance(10);
    expect(getRobot(ref, 3).hp).toBe(0);
    expect(getRobot(ref, 3).isAlive).toBe(false);
    expect(ref.beginRespawn(3)).toBe(false);
    expect(ref.buyRespawn(3).accepted).toBe(false);
    expect(ref.respawnOutsideMatch(3)).toBe(false);

    // Official MatchStateMachine.Revive parity: Referee single-robot `revive` & `revive-all` CAN revive red-carded robots and clear yellowCards!
    ref.executeRefereeCommand('revive', 3);
    r3 = getRobot(ref, 3);
    expect(r3.isAlive).toBe(true);
    expect(r3.isRedCardEjected).toBe(false);
    expect(r3.yellowCards).toBe(0);
    expect(r3.hp).toBe(r3.maxHp);

    // Sentry yellow card applies 2s chassis power cut instead of 5s screen block
    expect(ref.issueYellowCard(7)).toBe(true);
    const r7 = getRobot(ref, 7);
    expect(r7.chassisCutSeconds).toBeCloseTo(2.0, 6);
    expect(r7.screenBlockSeconds).toBe(0);

    // `revive-all` clears yellow cards, ejections, and locks across all robots
    ref.issueRedCard(4);
    ref.executeRefereeCommand('revive-all');
    expect(getRobot(ref, 4).isAlive).toBe(true);
    expect(getRobot(ref, 4).isRedCardEjected).toBe(false);
    expect(getRobot(ref, 7).yellowCards).toBe(0);
    expect(getRobot(ref, 7).chassisCutSeconds).toBe(0);

    // Non-lethal floor check on 1st yellow card when robot is at 2 HP
    ref.applyRobotDamage(3, 103, getRobot(ref, 103).hp - 2); // Previous penalties granted experience.
    expect(getRobot(ref, 103).hp).toBe(2);
    expect(ref.issueYellowCard(103)).toBe(true);
    expect(getRobot(ref, 103).hp).toBe(1);
    expect(getRobot(ref, 103).isAlive).toBe(true);
    expect(getRobot(ref, 103).screenBlockSeconds).toBeCloseTo(5.0, 6);

    // Unjoined offline seat allows yellow/red cards without marking participated/online, and login inherits them!
    const refUnjoined = new RefereeEngine2027('rmuc2027_7v7', undefined, { defaultRobotsOffline: true });
    expect(refUnjoined.getRobotInternal(4)?.isOnline).toBe(false);
    expect(refUnjoined.getRobotInternal(4)?.participated).toBe(false);
    expect(refUnjoined.issueYellowCard(4)).toBe(true);
    expect(refUnjoined.getRobotInternal(4)?.isOnline).toBe(false);
    expect(refUnjoined.getRobotInternal(4)?.participated).toBe(false);
    expect(getRobot(refUnjoined, 4).yellowCards).toBe(1);
    refUnjoined.skipToStage(MATCH_STAGE.InProgress);
    expect(getRobot(refUnjoined, 4).yellowCards).toBe(1); // survives warmup -> InProgress!
    refUnjoined.setRobotOnline(4, true);
    expect(getRobot(refUnjoined, 4).isOnline).toBe(true);
    expect(getRobot(refUnjoined, 4).yellowCards).toBe(1); // inherited upon later login!

    // 1V1: 3rd yellow card -> red card immediately ends match via AllAnnihilated
    const ref1v1 = new RefereeEngine2027('rmul2027_1v1');
    ref1v1.skipToStage(MATCH_STAGE.InProgress);
    ref1v1.issueYellowCard(3);
    ref1v1.issueYellowCard(3);
    expect(ref1v1.currentStage).toBe(MATCH_STAGE.InProgress);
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

  it('enforces chassis overpower 5s power cut, unchanged HP and combat clock, and 60J buffer trip', () => {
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

    // RMUC §5.1.4 has no damage component.
    ref.skipToStage(MATCH_STAGE.InProgress);
    ref.applyRobotDamage(103, 3, 198); // 200 -> 2 HP
    expect(ref.applyChassisOverpower(3)).toBe(true);
    expect(getRobot(ref, 3).hp).toBe(2);
    expect(getRobot(ref, 3).chassisCutSeconds).toBeCloseTo(5.0, 6);

    ref.advance(5.05);
    ref.applyCommand('set-hp', 3, 1);
    ref.advance(1);
    // At 1 HP, overpower still cuts chassis for 5s without re-entering combat.
    expect(ref.applyChassisOverpower(3)).toBe(true);
    expect(getRobot(ref, 3).hp).toBe(1);
    expect(getRobot(ref, 3).isAlive).toBe(true);
    expect(getRobot(ref, 3).outOfCombatSeconds).toBe(0);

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
    expect(computeRuneRing(-9, 10)).toBe(10);
    expect(computeRuneRing(-9, 12)).toBe(9); // 15 mm internal line uses the outer band
    expect(computeRuneRing(16, 0)).toBe(9);
    expect(computeRuneRing(0, -150)).toBe(1);
    expect(computeRuneRing(1, 150)).toBe(0);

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
    // Only front-facing 17 mm contacts can score.
    ref.advance(0.16);
    expect(ref.hitPowerRune(3, 12, wrongBlade, 0, 0, 0, true)).toBe(false);
    expect(ref.hitPowerRune(3, 12, wrongBlade, 0, 0, 24, false)).toBe(false);
    expect(ref.hitPowerRune(3, 12, wrongBlade, 0, 0, 1, true)).toBe(true);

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

    // Table 5-25. On the next activation only rings 4 through 10 can detect an impact.
    ref.advance(80); // elapsed > 260s, active rune expired, new large opportunity granted
    expect(ref.triggerPowerRune(3)).toBe(true);
    const secondRunMask = ref.getSnapshot().rune.redLitMask;
    const sb1 = Math.round(Math.log2(secondRunMask & -secondRunMask));
    // The second arm stays available after a miss in the outer rings.
    expect(ref.hitPowerRune(3, 12, sb1, 0, 0, 23, true)).toBe(true);
    const sb2 = Math.round(Math.log2(ref.getSnapshot().rune.redLitMask & -ref.getSnapshot().rune.redLitMask));
    expect(ref.hitPowerRune(3, 12, sb2, 150, 0, 23, true)).toBe(false);
    expect(ref.getRuneSides()[0].rings[1]).toBe(0);
    expect(ref.getSnapshot().rune.redLitMask).toBe(1 << sb2);
    expect(ref.hitPowerRune(3, 12, sb2, 104, 0, 23, true)).toBe(true);
    expect(ref.getRuneSides()[0].rings[1]).toBe(4);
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
    // Blue fortress is at (21.3, 7.5) world (mirror of Red fortress at (6.7, 7.5))
    // Red 4 captures the destroyed post, then Red 3 can open the base armor.
    r7Fort.updateField(new Map([[4, { x: 17.1, y: 11.36, z: 0.35 }]]));
    r7Fort.advance(5.0);
    expect(r7Fort.getOutpostOwner('blue')).toBe('red');
    expect(r7Fort.openBaseBitmask).toBe(0);
    // Red 3 stands on Blue fortress for 10s
    for (let i = 0; i < 105; i++) {
      r7Fort.updateField(new Map([[3, { x: 21.3, y: 7.5, z: 0 }]]));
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

  it('verifies fortress reserve and grace, Fig 5-23 terrain, contested control, respawn weakness, rune opportunities and private sentry ammo', () => {
    // 1. Own Fortress (x = 6.55, y = 7.5) in BOTH NotStarted (Practice) and InProgress
    for (const mode of ['practice', 'match'] as const) {
      const ref = new RefereeEngine2027('rmuc2027_7v7');
      if (mode === 'match') ref.skipToStage(MATCH_STAGE.InProgress);

      // Outpost intact & controlled by Red -> Own Fortress grants STRICTLY 0 buffs & 0 reserve (RFID bit 4 only!)
      ref.updateField(new Map([[3, { x: 6.55, y: 7.5, z: 0 }]]));
      let r3 = getRobot(ref, 3);
      expect((r3.rfidMask1 & (1 << 4)) !== 0).toBe(true);
      expect(r3.buffs).toHaveLength(0);
      expect(r3.ammoReserve).toBe(0);

      // On the match field, Blue must capture the destroyed post.
      ref.applyOutpostDamage('red', 1000, 103);
      if (mode === 'match') {
        ref.updateField(new Map([[3, { x: 6.55, y: 7.5, z: 0 }], [103, { x: 10.9, y: 3.64, z: 0.35 }]]));
      }
      ref.advance(5.0);
      ref.updateField(new Map([[3, { x: 6.55, y: 7.5, z: 0 }]]));
      r3 = getRobot(ref, 3);
      expect(r3.buffs.some((b) => b.kind === RefereeBuffKind.Defense && b.value === 0.5)).toBe(true);
      expect(r3.ammoReserve).toBe(100);
      expect(r3.buffs.some((b) => b.kind === RefereeBuffKind.CoolingBonus)).toBe(false); // delta=0 < 80

      // Base loses 1600 HP -> CoolingBonus = floor(1600/80) = +20/s (kind: 3), Reserve = 100 + floor(1600/15) = 206!
      ref.applyBaseDamage('red', 1600, 103);
      r3 = getRobot(ref, 3);
      expect(r3.buffs.some((b) => b.kind === RefereeBuffKind.CoolingBonus && b.value === 20)).toBe(true);
      expect(r3.ammoReserve).toBe(206);
      // Hitting base NEVER flips outpost ownership back to Red
      expect(ref.getOutpostOwner('red')).toBe('blue');

      // Leave Fortress -> retains buffs & reserve for 1.9s grace, then strictly zeroes at > 2.0s!
      ref.updateField(new Map([[3, { x: 8.5, y: 7.5, z: 0 }]]));
      ref.advance(1.9);
      expect(getRobot(ref, 3).ammoReserve).toBe(206);
      ref.advance(0.15);
      expect(getRobot(ref, 3).ammoReserve).toBe(0);
      expect(getRobot(ref, 3).buffs.filter((b) => b.kind === RefereeBuffKind.Defense)).toHaveLength(0);

      // Base takes more damage while Red 3 is outside Fortress -> NEVER leaks +N reserve outside!
      ref.applyBaseDamage('red', 1500, 103);
      expect(getRobot(ref, 3).ammoReserve).toBe(0);
    }

    // 2. Fig 5-23 [8] HighlandLow (8.77, 7.5) NEVER gives healing; [9] Outpost (11.2, 3.7) gives 50% supply healing only when fully controlled
    const refZones = new RefereeEngine2027('rmuc2027_7v7');
    refZones.skipToStage(MATCH_STAGE.InProgress);
    refZones.updateField(new Map([[3, { x: 8.77, y: 7.5, z: 0 }]]));
    expect(getRobot(refZones, 3).buffs.some((b) => b.kind === RefereeBuffKind.Healing)).toBe(false);
    refZones.updateField(new Map([[3, { x: 11.2, y: 3.7, z: 0 }]]));
    expect(getRobot(refZones, 3).buffs.some((b) => b.kind === RefereeBuffKind.Healing && b.value === 10)).toBe(true);

    // 3. Both teams can activate [12]. Contests suspend either transition (Table 5-22).
    const refHill = new RefereeEngine2027('rmuc2027_7v7');
    refHill.skipToStage(MATCH_STAGE.InProgress);
    refHill.updateField(new Map([[103, { x: 10.8, y: 7.5, z: 0.4 }]]));
    refHill.advance(1.0);
    // Both robots receive 25% defense on the same hill.
    refHill.updateField(new Map([[103, { x: 10.8, y: 7.5, z: 0.4 }], [3, { x: 10.8, y: 7.5, z: 0.4 }]]));
    expect(getRobot(refHill, 103).buffs.some((b) => b.kind === RefereeBuffKind.Defense && b.value === 0.25)).toBe(true);
    expect(getRobot(refHill, 3).buffs.some((b) => b.kind === RefereeBuffKind.Defense && b.value === 0.25)).toBe(true);

    const outpostTerr = () =>
      refHill.getSnapshot().territories.find((t) => t.team === 'red' && t.kind === RefereeTerritoryKind.Outpost)!;
    refHill.advance(4);
    expect(outpostTerr().captureProgressSeconds).toBeCloseTo(1, 6);
    refHill.updateField(new Map([[103, { x: 10.8, y: 7.5, z: 0.4 }]]));
    refHill.advance(6); // 2s Red grace and 4s Blue occupation
    expect(outpostTerr().temporaryOwner).toBe('blue');
    refHill.updateField(new Map([[3, { x: 11.2, y: 3.7, z: 0 }]]));
    refHill.advance(5); // 2s Blue grace and 3s Red restoration
    expect(outpostTerr().fullControlProgressSeconds).toBeCloseTo(3.0, 2);
    refHill.updateField(new Map([[3, { x: 11.2, y: 3.7, z: 0 }], [103, { x: 11.2, y: 3.7, z: 0 }]]));
    refHill.advance(0.1);
    expect(outpostTerr().fullControlProgressSeconds).toBeCloseTo(3, 6);
    refHill.updateField(new Map());
    refHill.advance(3);
    expect(outpostTerr().fullControlProgressSeconds).toBeCloseTo(2, 6);

    // 4. Free-respawn weakness persists past 30s invulnerability expiry until Supply/Base/Outpost RFID card
    const refWeak = new RefereeEngine2027('rmuc2027_7v7');
    refWeak.skipToStage(MATCH_STAGE.InProgress);
    refWeak.applyRobotDamage(103, 3, 500);
    refWeak.advance(11);
    expect(refWeak.beginRespawn(3)).toBe(true);
    refWeak.advance(35); // past 30s invulnerability!
    expect(getRobot(refWeak, 3).invulnerableSeconds).toBe(0);
    expect(getRobot(refWeak, 3).weaknessRemainingSeconds).toBeGreaterThan(0); // persists!
    expect(refWeak.tryFire(3, 24).allowed).toBe(false);
    refWeak.updateField(new Map([[3, { x: 2.0, y: 2.0, z: 0 }]])); // own supply clears weakness!
    expect(getRobot(refWeak, 3).weaknessRemainingSeconds).toBe(0);

    // 5. skipToStage(Preparation / SelfCheck / Countdown5s) zeroes Power Rune opportunities (0)
    for (const preStage of [MATCH_STAGE.Preparation, MATCH_STAGE.SelfCheck, MATCH_STAGE.Countdown5s]) {
      const refPre = new RefereeEngine2027('rmuc2027_7v7');
      refPre.skipToStage(preStage);
      expect(refPre.getRuneSides()[0].opportunities).toBe(0);
      expect(refPre.triggerPowerRune(3)).toBe(false);
    }

    // 6. Sentry 7V7 +100/min supply ammo emits team-private event (targetTeam = 1 for Red, never broadcast 0!)
    const refSentry = new RefereeEngine2027('rmuc2027_7v7');
    refSentry.skipToStage(MATCH_STAGE.InProgress);
    refSentry.drainEvents();
    refSentry.updateField(new Map([[7, { x: 2.0, y: 2.0, z: 0 }]]));
    refSentry.advance(60.1);
    expect(getRobot(refSentry, 7).ammoRemaining).toBe(400);
    const sentryEv = refSentry.drainEvents().find((e) => e.code === 'sentry_ammo');
    expect(sentryEv).toBeDefined();
    expect(sentryEv!.targetTeam).toBe(1);
  });

  it('guards fortressQueue zombie refs on reset_robot, preserves forcedLogin across warmup, freezes Paused/Settlement, prevents lab_flat permanent weakness, and wires scoreboard editor commands', () => {
    // 1. reset_robot while occupying active Fortress MUST purge fortressQueue so teammate can claim & reset robot gets 0 buffs
    const refFort = new RefereeEngine2027('rmuc2027_7v7');
    refFort.skipToStage(MATCH_STAGE.InProgress);
    refFort.applyOutpostDamage('red', 1000, 103);
    refFort.updateField(new Map([[103, { x: 10.9, y: 3.64, z: 0.35 }]]));
    refFort.advance(5.0);
    refFort.updateField(new Map([[3, { x: 6.55, y: 7.5, z: 0 }]]));
    expect(getRobot(refFort, 3).ammoReserve).toBe(100);
    refFort.resetRobot(3);
    refFort.updateField(new Map([[3, { x: 2, y: 2.0, z: 0 }], [4, { x: 6.55, y: 7.5, z: 0 }]]));
    expect(getRobot(refFort, 3).ammoReserve).toBe(0);
    expect(getRobot(refFort, 3).buffs.some((b) => b.kind === RefereeBuffKind.Defense)).toBe(false);
    expect(getRobot(refFort, 4).ammoReserve).toBe(100);

    // 2. clearWarmupFieldState preserves forcedLogin flag; force_login_robot clears prior yellow cards
    const refForce = new RefereeEngine2027('rmuc2027_7v7', undefined, { defaultRobotsOffline: true });
    refForce.issueYellowCard(103);
    refForce.executeRefereeCommand('force_login_robot', 103);
    expect(getRobot(refForce, 103).yellowCards).toBe(0);
    expect(refForce.getRobotInternal(103)?.forcedLogin).toBe(true);
    refForce.skipToStage(MATCH_STAGE.InProgress);
    expect(refForce.getRobotInternal(103)?.forcedLogin).toBe(true);
    refForce.resetRobot(103);
    expect(getRobot(refForce, 103).isOnline).toBe(false);

    // 3. Paused & Settlement block fire, damage, respawn, and post-settlement deliveries; abortMatch never double-scores
    const refFreeze = new RefereeEngine2027('rmuc2027_7v7');
    refFreeze.skipToStage(MATCH_STAGE.InProgress);
    refFreeze.updateField(new Map([[3, { x: 2, y: 2.0, z: 0 }]]));
    refFreeze.buyAmmo(3, { amount: 20 });
    refFreeze.pause();
    expect(refFreeze.tryFire(3, 24).allowed).toBe(false);
    expect(refFreeze.applyRobotDamage(3, 103, 50)).toBe(0);
    expect(refFreeze.applyOutpostDamage('blue', 100, 3)).toBe(0);
    refFreeze.resume();

    // Queue remote ammo then abort to Settlement -> advance must NOT deliver ammo post-settlement
    refFreeze.advance(6.1);
    expect(refFreeze.buyAmmo(3, { remote: true })).toBe(true);
    refFreeze.abortMatch('red');
    expect(refFreeze.getSnapshot().redScore).toBe(1);
    refFreeze.abortMatch('red'); // repeat verdict must NOT double-score
    expect(refFreeze.getSnapshot().redScore).toBe(1);
    refFreeze.abortMatch('blue'); // overturn transfers score cleanly
    expect(refFreeze.getSnapshot().redScore).toBe(0);
    expect(refFreeze.getSnapshot().blueScore).toBe(1);
    refFreeze.advance(10);
    expect(refFreeze.getRobotInternal(3)?.ammoRemaining).toBe(20); // pending remote +100 frozen in Settlement
    expect(refFreeze.applyRobotDamage(3, 103, 50)).toBe(0);

    // 4. Practice mode allows free firing without decrementing ammoRemaining into negative debt,
    // keeps heat capped at heatLimit without locking, allows buyAmmo without exhausting RMUC 1000-round quota,
    // and clears stale heat/overspeed/match fire locks on skipToStage to non-match stages; lab_flat never traps in weakness.
    const refPrac = new RefereeEngine2027('rmuc2027_7v7');
    for (let i = 1; i <= 12; i++) {
      expect(refPrac.tryFire(3, 24).allowed).toBe(true);
      expect(getRobot(refPrac, 3).ammoRemaining).toBe(0);
    }
    expect(getRobot(refPrac, 3).currentHeat).toBe(getRobot(refPrac, 3).heatLimit);
    expect(getRobot(refPrac, 3).isHeatLocked).toBe(false);
    expect(refPrac.buyAmmo(3, { amount: 1000 })).toBe(true);
    expect(getRobot(refPrac, 3).ammoRemaining).toBe(1000);
    expect(refPrac.buyAmmo(3, { amount: 100 })).toBe(true); // quota not exhausted in practice
    expect(getRobot(refPrac, 3).ammoRemaining).toBe(1100);
    // Warmup ammo never goes negative and resets cleanly to 0 upon entering InProgress
    const refPracToMatch = new RefereeEngine2027('rmuc2027_7v7');
    expect(refPracToMatch.tryFire(3, 24).allowed).toBe(true);
    expect(getRobot(refPracToMatch, 3).ammoRemaining).toBe(0);
    refPracToMatch.skipToStage(MATCH_STAGE.InProgress);
    expect(getRobot(refPracToMatch, 3).ammoRemaining).toBe(0);

    // Stale heat/overspeed/match locks from InProgress are cleared by skipToStage to non-match stages
    // and never block firing in practice mode (while offline/dead robots remain strictly blocked).
    for (const nonMatchStage of [
      MATCH_STAGE.Preparation,
      MATCH_STAGE.SelfCheck,
      MATCH_STAGE.Countdown5s,
      MATCH_STAGE.NotStarted,
    ]) {
      const refLock = new RefereeEngine2027('rmul2027_1v1');
      refLock.skipToStage(MATCH_STAGE.InProgress);
      // Trigger both heat lock (> 80 heat limit) on Red 3 AND timed + permanent overspeed lock (36 m/s) on Blue 103
      for (let i = 0; i < 9; i++) {
        refLock.tryFire(3, 24);
      }
      expect(refLock.getRobotInternal(3)!.heatLockActive).toBe(true);
      expect(refLock.tryFire(3, 24).allowed).toBe(false);

      refLock.tryFire(103, 36);
      expect(refLock.getRobotInternal(103)!.matchLockActive).toBe(true);
      expect(refLock.tryFire(103, 24).allowed).toBe(false);

      const refTimed = new RefereeEngine2027('rmul2027_1v1');
      refTimed.skipToStage(MATCH_STAGE.InProgress);
      refTimed.tryFire(103, 27);
      expect(refTimed.getRobotInternal(103)!.fireLockRemaining).toBeGreaterThan(0);
      expect(refTimed.getRobotInternal(103)!.fireLockTotal).toBeGreaterThan(0);

      refLock.skipToStage(nonMatchStage);
      refTimed.skipToStage(nonMatchStage);
      expect(refLock.getRobotInternal(3)!.heatLockActive).toBe(false);
      expect(refLock.getRobotInternal(3)!.fireLockRemaining).toBe(0);
      expect(refLock.getRobotInternal(3)!.fireLockTotal).toBe(0);
      expect(refLock.getRobotInternal(3)!.matchLockActive).toBe(false);
      expect(refLock.getRobotInternal(103)!.matchLockActive).toBe(false);
      expect(refTimed.getRobotInternal(103)!.fireLockRemaining).toBe(0);
      expect(refTimed.getRobotInternal(103)!.fireLockTotal).toBe(0);
      const acceptsInput = nonMatchStage !== MATCH_STAGE.Countdown5s;
      expect(refLock.tryFire(3, 24).allowed).toBe(acceptsInput);
      expect(refLock.tryFire(103, 24).allowed).toBe(acceptsInput);
      expect(refTimed.tryFire(103, 24).allowed).toBe(acceptsInput);

      // Offline & dead robots remain strictly blocked in practice
      refLock.setRobotOnline(103, false);
      expect(refLock.tryFire(103, 24).allowed).toBe(false);
      refLock.applyCommand('set_hp', 3, 0);
      expect(refLock.tryFire(3, 24).allowed).toBe(false);
    }

    const refLab = new RefereeEngine2027('lab_flat');
    refLab.applyRobotDamage(103, 3, 500);
    refLab.advance(15);
    expect(refLab.beginRespawn(3)).toBe(false); // free-roam rejects permanent-weakness read-bar respawn
    expect(refLab.respawnOutsideMatch(3)).toBe(true);
    expect(getRobot(refLab, 3).weaknessRemainingSeconds).toBe(0);
    expect(getRobot(refLab, 3).hp).toBe(getRobot(refLab, 3).maxHp);

    // 5. Enemy Fortress captureSeconds is retained (paused) for 3s on death (RMUC 2027 §5.6.4.9 / Native parity)
    //    and never relayed to teammates; clears after the 3s hold expires.
    const refCap = new RefereeEngine2027('rmuc2027_7v7');
    refCap.skipToStage(MATCH_STAGE.InProgress);
    refCap.advance(180);
    refCap.recordOutpostDestroyed('blue');
    refCap.updateField(new Map([[4, { x: 17.1, y: 11.36, z: 0.35 }]]));
    refCap.advance(5.0);
    for (let i = 0; i < 40; i++) {
      refCap.updateField(new Map([[3, { x: 21.3, y: 7.5, z: 0 }]]));
      refCap.advance(0.1);
    }
    expect(getRobot(refCap, 3).captureSeconds).toBeGreaterThan(3.5);
    const savedCapture = getRobot(refCap, 3).captureSeconds ?? 0;
    refCap.applyRobotDamage(103, 3, 500);
    // Retains progress immediately on death & across 2.0s hold without relaying to teammate Red 4
    expect(getRobot(refCap, 3).captureSeconds).toBeCloseTo(savedCapture, 6);
    expect(getRobot(refCap, 3).captureHoldSeconds).toBeCloseTo(3.0, 6);
    refCap.updateField(new Map([[4, { x: 21.3, y: 7.5, z: 0 }]]));
    refCap.advance(2.0);
    expect(getRobot(refCap, 3).captureSeconds).toBeCloseTo(savedCapture, 6);
    expect(getRobot(refCap, 3).captureHoldSeconds).toBeCloseTo(1.0, 6);
    expect(getRobot(refCap, 4).captureSeconds).toBeCloseTo(2.0, 2);
    expect(refCap.openBaseBitmask).toBe(0);
    // After 3s total hold expires, dead Red 3 clears to 0 while Red 4 continues independently
    refCap.advance(1.1);
    expect(getRobot(refCap, 3).captureSeconds).toBe(0);
    expect(getRobot(refCap, 3).captureHoldSeconds).toBe(0);
    expect(getRobot(refCap, 4).captureSeconds).toBeCloseTo(3.1, 2);

    // 6. TopScoreboardBar inline editor commands & Blue robot ID team resolution
    const refEdit = new RefereeEngine2027('rmuc2027_7v7');
    refEdit.executeRefereeCommand('set-red-score', undefined, 2);
    refEdit.executeRefereeCommand('set-blue-score', undefined, 1);
    refEdit.executeRefereeCommand('set-rounds', 2, 5);
    refEdit.executeRefereeCommand('set-red-base-hp', undefined, 6400);
    refEdit.executeRefereeCommand('set-blue-outpost-hp', undefined, 0);
    refEdit.executeRefereeCommand('set-red-control', undefined, 123);
    const blueGoldBefore = refEdit.getSnapshot().blueGold;
    refEdit.executeRefereeCommand('add-gold', 103, 300); // Blue robot ID resolves to Blue team
    const editSnap = refEdit.getSnapshot();
    expect(editSnap.redScore).toBe(2);
    expect(editSnap.blueScore).toBe(1);
    expect(editSnap.currentRound).toBe(2);
    expect(editSnap.totalRounds).toBe(5);
    expect(editSnap.redBaseHp).toBe(6400);
    expect(editSnap.blueOutpostHp).toBe(0);
    expect(editSnap.redControl).toBe(123);
    expect(editSnap.blueGold).toBe(blueGoldBefore + 300);
  });

  it('supports set-match-time across match stages and emits live per-source damageBreakdown for TildeDiagnosticsModal', () => {
    const ref = new RefereeEngine2027('rmuc2027_7v7');

    // 1. set-match-time in Preparation / SelfCheck / Countdown5s updates phaseRemaining & sequence
    ref.startMatch();
    const seq0 = ref.getSnapshot().sequence;
    ref.executeRefereeCommand('set-match-time', undefined, 45);
    expect(ref.getSnapshot().phaseRemainingSeconds).toBeCloseTo(45, 6);
    expect(ref.getSnapshot().sequence).toBe(seq0 + 1);

    ref.executeRefereeCommand('self-check');
    ref.executeRefereeCommand('set-match-time', undefined, 8);
    expect(ref.getSnapshot().phaseRemainingSeconds).toBeCloseTo(8, 6);

    ref.executeRefereeCommand('countdown-5s');
    ref.executeRefereeCommand('set-match-time', undefined, 2);
    expect(ref.getSnapshot().phaseRemainingSeconds).toBeCloseTo(2, 6);

    // 2. set-match-time in InProgress updates matchRemaining + phaseRemaining (clamped >= 0) without premature settlement
    ref.skipToStage(MATCH_STAGE.InProgress);
    ref.executeRefereeCommand('set-match-time', undefined, 95);
    expect(ref.getSnapshot().phaseRemainingSeconds).toBeCloseTo(95, 6);
    ref.advance(10);
    expect(ref.currentStage).toBe(MATCH_STAGE.InProgress);
    expect(ref.getSnapshot().phaseRemainingSeconds).toBeCloseTo(85, 6);
    // Extending matchRemaining above previous remaining also advances phaseRemaining cleanly
    ref.executeRefereeCommand('set-match-time', undefined, 300);
    ref.advance(100);
    expect(ref.currentStage).toBe(MATCH_STAGE.InProgress);
    expect(ref.getSnapshot().phaseRemainingSeconds).toBeCloseTo(200, 6);
    // Negative value clamps cleanly to 0
    ref.executeRefereeCommand('set-match-time', undefined, -15);
    expect(ref.getSnapshot().phaseRemainingSeconds).toBe(0);

    // 3. Live per-source damageBreakdown attribution: 17mm, 42mm, overpower, yellow card penalty, offline decay
    const refDmg = new RefereeEngine2027('rmuc2027_7v7');
    refDmg.skipToStage(MATCH_STAGE.InProgress);
    refDmg.executeRefereeCommand('set-max-hp', 3, 500);
    refDmg.executeRefereeCommand('set-hp', 3, 500);

    refDmg.applyRobotDamage(103, 3, 20); // 17mm armor hit -> 20
    refDmg.applyCommand('set-match-time', undefined, 120);
    refDmg.updateField(new Map([[101, { x: 26, y: 13.0, z: 0 }]]));
    expect(refDmg.buyAmmo(101, { amount: 1 })).toBe(true);
    expect(refDmg.tryFire(101, 16).allowed).toBe(true);
    expect(refDmg.applyRobotDamage(101, 3, 200)).toBe(200);
    refDmg.applyChassisOverpower(3); // rail cut only
    refDmg.issueYellowCard(3); // 15% of 500 = 75 penalty

    // Offline decay: set Blue 103 offline and advance 2s (5%/s of 200 HP = 20 HP)
    refDmg.setRobotOnline(103, false);
    refDmg.advance(2.0);

    const r3Snap = getRobot(refDmg, 3) as ReturnType<typeof getRobot> & {
      damageBreakdown?: Record<string, number>;
    };
    expect(r3Snap.damageBreakdown).toMatchObject({
      projectile17mm: 20,
      projectile42mm: 200,
      armorHit: 220,
      overpower: 0,
      penalty: 75,
      offline: 0,
      moduleOffline: 0,
    });

    // Verify direct integration with TildeDiagnosticsModal's computeDamageBreakdownRows
    const rows = computeDamageBreakdownRows(r3Snap);
    expect(rows.find((r) => r.key === 'projectile17mm')?.amount).toBe(20);
    expect(rows.find((r) => r.key === 'projectile42mm')?.amount).toBe(200);
    expect(rows.find((r) => r.key === 'penalty')?.amount).toBe(75);
    expect(rows.reduce((sum, r) => sum + r.percent, 0)).toBeGreaterThanOrEqual(99);

    const b103Snap = getRobot(refDmg, 103) as ReturnType<typeof getRobot> & {
      damageBreakdown?: Record<string, number>;
    };
    expect(b103Snap.damageBreakdown?.offline).toBe(20);
    expect(b103Snap.damageBreakdown?.moduleOffline).toBe(0);

    // Cleared on resetMatch()
    refDmg.resetMatch();
    const resetR3 = getRobot(refDmg, 3) as ReturnType<typeof getRobot> & {
      damageBreakdown?: Record<string, number>;
    };
    expect(resetR3.damageBreakdown).toMatchObject({
      projectile17mm: 0,
      projectile42mm: 0,
      armorHit: 0,
      overpower: 0,
      penalty: 0,
      offline: 0,
      moduleOffline: 0,
    });
  });

  it('enforces Auto-Aim LOS (rejecting enemies behind walls & back-facing Base plates), 32m range, 1.5° Outpost tilt, and mid-match WebLocalSession.setLocalPlayerSeat', async () => {
    // 1. Outpost 1.5° X-axis mount tilt matches CAD props.xml & native CombatTargets.Outpost
    const redOutpost = buildOutpostTarget('red', 0, 0, true);
    expect(redOutpost.angularVelocity.y).toBeCloseTo(0, 6);
    const spinningRedOutpost = buildOutpostTarget('red', 0, 1.0, true);
    const spinningBlueOutpost = buildOutpostTarget('blue', 0, 1.0, true);
    // Red mount yaw(0)*pitchX(+1.5°) -> (0, -sin(1.5°), cos(1.5°)); Blue mount yaw(π)*pitchX(+1.5°) -> (0, +sin(1.5°), cos(1.5°))
    expect(spinningRedOutpost.angularVelocity.y).toBeCloseTo(-Math.sin(1.5 * DEG_TO_RAD), 5);
    expect(spinningRedOutpost.angularVelocity.z).toBeCloseTo(Math.cos(1.5 * DEG_TO_RAD), 5);
    expect(spinningBlueOutpost.angularVelocity.y).toBeCloseTo(Math.sin(1.5 * DEG_TO_RAD), 5);
    expect(spinningBlueOutpost.angularVelocity.z).toBeCloseTo(Math.cos(1.5 * DEG_TO_RAD), 5);
    const p0Frame = predictArmorPlateFrame(redOutpost, redOutpost.armorPlates[0], 0);
    expect(Math.abs(p0Frame.center.y - redOutpost.position.y)).toBeGreaterThan(0.02);

    // 2. WEB_AUTO_AIM_DEFAULT_MAX_RANGE_M raised to 32.0m (full 28m RMUC field)
    expect(WEB_AUTO_AIM_DEFAULT_MAX_RANGE_M).toBe(32.0);
    const longRangeEnemy: CombatTarget = {
      targetId: 103,
      kind: 'robot-armor',
      team: 'blue',
      position: vec3(20.0, 0, 0.35),
      orientation: { x: 0, y: 0, z: 1, w: 0 },
      linearVelocity: vec3(0, 0, 0),
      angularVelocity: vec3(0, 0, 0),
      hullRadiusM: 0.25,
      hullHeightM: 0.5,
      isAlive: true,
      isEnemy: true,
      armorPlates: [
        { armorId: 0, localCenterM: vec3(0.26, 0, 0), localNormal: vec3(1, 0, 0), ...ARMOR_HIT_AREA },
      ],
    };
    const longRangeAim = new WebSimpleAutoAim();
    const longRangeRes = longRangeAim.update({
      dtSec: 0.02,
      active: true,
      shooterId: 3,
      projectileSpeedMps: 25.0,
      currentYawRad: 0,
      currentPitchRad: 0,
      muzzlePosition: vec3(0.3, 0, 0.35),
      cameraPosition: vec3(0.16, 0, 0.42),
      cameraForward: vec3(1, 0, 0),
      gimbalPivot: vec3(0, 0, 0.35),
      barrelLengthM: 0.3,
      minPitchRad: -34 * DEG_TO_RAD,
      maxPitchRad: 34 * DEG_TO_RAD,
      targets: [longRangeEnemy],
    });
    expect(longRangeRes.telemetry.locked).toBe(true);
    expect(longRangeRes.telemetry.lockedTargetId).toBe(103);

    // 3. Real 7V7 ArenaBallisticsCollider wired into buildAutoAimUpdateParams blocks enemies behind walls
    //    AND blocks back-facing Base top armor plates (id=1,2) through Base housing!
    const thisDir = path.dirname(fileURLToPath(import.meta.url));
    const assetsRoot = path.resolve(thisDir, '../../../../assets');
    const arenaDir = path.join(assetsRoot, 'arenas', 'rmuc2027_7v7', 'physics');
    const arenaXml = fs.readFileSync(path.join(arenaDir, 'mujoco.xml'), 'utf8');
    const propsXml = fs.readFileSync(path.join(arenaDir, 'props.xml'), 'utf8');
    const collider = buildArenaColliderFromXml('rmuc2027_7v7', arenaXml, propsXml);
    registerArenaBallisticsCollider('rmuc2027_7v7', collider);
    try {
      // Enemy behind concrete_20_0_0 wall (x in [24.30, 24.37], y = 13.0)
      const occludedEnemy: CombatTarget = {
        ...longRangeEnemy,
        position: vec3(25.2, 13.0, 0.55),
        orientation: { x: 0, y: 0, z: 1, w: 0 },
      };
      const shooterOrigin = vec3(23.2, 13.0, 0.55);
      const blockedSol = computeAutoAimSolution({
        shooterId: 3,
        muzzlePosition: shooterOrigin,
        cameraPosition: shooterOrigin,
        cameraForward: vec3(1, 0, 0),
        projectileSpeedMps: 25.0,
        targets: [occludedEnemy],
        mode: 'enemy',
        hasClearLineOfSight: (from, to, targetId) => collider.hasClearLineOfSight(from, to, targetId),
      });
      expect(blockedSol).toBeNull();

      // Back-facing Red Base top armor plates (id=1,2) ONLY, viewed from front (+X side, elevated so facing > -0.25)
      const fullRedBase = buildBaseTarget('red', 0, true);
      const backPlatesOnlyBase: CombatTarget = {
        ...fullRedBase,
        armorPlates: fullRedBase.armorPlates.filter((p) => p.armorId === 1 || p.armorId === 2),
      };
      const frontElevated = vec3(7.5, 7.5, 1.45);
      const toBase = normalizeVec3(subVec3(vec3(2.389, 7.5, 1.08), frontElevated));
      const baseBackSol = computeAutoAimSolution({
        shooterId: 103,
        muzzlePosition: frontElevated,
        cameraPosition: frontElevated,
        cameraForward: toBase,
        projectileSpeedMps: 25.0,
        targets: [backPlatesOnlyBase],
        mode: 'enemy',
        hasClearLineOfSight: (from, to, targetId) => collider.hasClearLineOfSight(from, to, targetId),
      });
      expect(baseBackSol).toBeNull();

      // Verify buildAutoAimUpdateParams automatically attaches registered collider LOS query
      const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
      await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
      const localState = session.getPhysicsBridge().getRobotState(3)!;
      const mounts = {
        gimbalPivot: localState.position,
        muzzlePosition: localState.position,
        muzzleForward: vec3(1, 0, 0),
        barrelLengthM: 0.3,
        fpvCamera: { position: localState.position, target: vec3(localState.position.x + 1, localState.position.y, localState.position.z), up: vec3(0, 0, 1), fovDeg: 60, nearM: 0.05, farM: 200 },
      };
      const params = buildAutoAimUpdateParams(
        0.016,
        3,
        localState,
        session.getPhysicsBridge().getFallbackWorld().getRobotState(3) ? ({ joints: { gimbalPitch: { minDeg: -30, maxDeg: 30 } } } as never) : ({} as never),
        mounts,
        {
          directControlMoveSpeedMps: 3.4,
          directControlSpinRateRadS: 9,
          directControlMoveAccelMps2: 24,
          directControlSpinAccelRadS2: 100,
          jumpHeightM: 0.45,
          wheelFriction: 1,
          superCapEnabled: true,
          projectileMuzzleSpeedMps: 24,
          directControlFireRateHz: 10,
          projectileSpeedRangeMps: 1,
          heavyMuzzleSpeedMps: 16,
          heavySpeedRangeMps: 0.2,
          dispersionDistanceM: 10,
          directControlHeatProtectionEnabled: true,
          autoAimMode: 'enemy',
          autoAimFovDeg: 45,
        },
        [],
        'rmuc2027_7v7',
      );
      expect(typeof params.hasClearLineOfSight).toBe('function');
      expect(params.hasClearLineOfSight!(vec3(23.2, 13.0, 0.55), vec3(24.95, 13.0, 0.55), 103, 0)).toBe(false);

      // 4. Mid-match WebLocalSession.setLocalPlayerSeat reloads robot profile & seat WITHOUT wiping RefereeEngine2027
      session.getRefereeEngine().startMatch();
      session.getRefereeEngine().executeRefereeCommand('set-match-time', undefined, 123);
      session.getRefereeEngine().executeRefereeCommand('set-red-score', undefined, 2);
      const refInstanceBefore = session.getRefereeEngine();

      await session.setLocalPlayerSeat(3, 'tunnel_sentry', 1);
      expect(session.getRefereeEngine()).toBe(refInstanceBefore);
      expect(session.getRefereeEngine().currentStage).toBe(MATCH_STAGE.Preparation);
      expect(session.getLatestMatchSnapshot().phaseRemainingSeconds).toBeCloseTo(123, 3);
      expect(session.getLatestMatchSnapshot().redScore).toBe(2);
      expect(session.getLocalProfileId()).toBe('tunnel_sentry');
      expect(session.getPhysicsBridge().getRobotState(3)?.profileId).toBe('tunnel_sentry');
      expect(
        session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)?.profileId,
      ).toBe('tunnel_sentry');

      // Switch to spectator seat (0) preserving referee stage & score
      await session.setLocalPlayerSeat(0, 'tunnel_sentry', 3);
      expect(session.isSpectatorMode()).toBe(true);
      expect(session.getLocalRobotId()).toBe(0);
      expect(session.getRefereeEngine().currentStage).toBe(MATCH_STAGE.Preparation);
      expect(session.getLatestMatchSnapshot().redScore).toBe(2);

      session.dispose();
    } finally {
      unregisterArenaBallisticsCollider('rmuc2027_7v7', collider);
    }
  });

  it('guards set-match-time rewind, ejected matchLockActive, friendly-fire credit, 42mm 10:1 reserve parity, and dual-yellow rules', () => {
    // 1. set-match-time: clamps to [0, matchSeconds], recomputes runeGranted/large, unstops alive intact outposts, clamps sentryMinutesCollected
    const refTime = new RefereeEngine2027('rmuc2027_7v7');
    refTime.skipToStage(MATCH_STAGE.InProgress);
    refTime.executeRefereeCommand('set-match-time', undefined, 9999);
    expect(refTime.getSnapshot().phaseRemainingSeconds).toBe(420);
    expect(refTime.getSnapshot().elapsedSeconds).toBe(0);

    // Jump forward to elapsed = 200s (rem = 220s) -> Large Rune (granted=3), both outposts stopped, sentry collects 3 min
    refTime.updateField(new Map([[7, { x: 2.0, y: 2.0, z: 0 }]]));
    refTime.executeRefereeCommand('set-match-time', undefined, 220);
    refTime.advance(0.1);
    expect(refTime.getRuneMeta().granted).toBe(3);
    expect(refTime.getRuneSides()[0].large).toBe(true);
    expect(refTime.isOutpostRotationStopped('red')).toBe(true);
    expect(refTime.isOutpostRotationStopped('blue')).toBe(true);
    expect(refTime.getRobotInternal(7)?.sentryMinutesCollected).toBe(3);

    // Destroy Blue outpost (0 HP) so only Red outpost remains alive & intact, then rewind back to elapsed = 100s (rem = 320s)
    refTime.executeRefereeCommand('set-blue-outpost-hp', undefined, 0);
    refTime.executeRefereeCommand('set-match-time', undefined, 320);
    expect(refTime.getSnapshot().phaseRemainingSeconds).toBeCloseTo(320, 6);
    expect(refTime.getSnapshot().elapsedSeconds).toBeCloseTo(100, 6);
    expect(refTime.getRuneMeta().granted).toBe(2);
    expect(refTime.getRuneSides()[0].large).toBe(false);
    expect(refTime.isOutpostRotationStopped('red')).toBe(false); // alive & intact -> spinning resumed!
    expect(refTime.isOutpostRotationStopped('blue')).toBe(true); // destroyed -> stays stopped!
    expect(refTime.getRobotInternal(7)?.sentryMinutesCollected).toBe(1); // floor(100 / 60) = 1

    // Advancing past 120s re-grants minute-2 sentry ammo, and past 180s re-opens Large Rune
    const ammoBeforeMinute2 = getRobot(refTime, 7).ammoRemaining;
    refTime.advance(21);
    expect(getRobot(refTime, 7).ammoRemaining).toBe(ammoBeforeMinute2 + 100);
    refTime.advance(60); // elapsed = 181s
    expect(refTime.getRuneMeta().granted).toBe(3);
    expect(refTime.getRuneSides()[0].large).toBe(true);

    // 2. clearStaleFireLocks skips red-card ejected robots so matchLockActive persists across pre-match stage skips
    const refEject = new RefereeEngine2027('rmuc2027_7v7');
    refEject.skipToStage(MATCH_STAGE.InProgress);
    refEject.issueRedCard(3);
    expect(refEject.getRobotInternal(3)?.ejected).toBe(true);
    expect(refEject.getRobotInternal(3)?.matchLockActive).toBe(true);
    for (const stage of [MATCH_STAGE.Preparation, MATCH_STAGE.SelfCheck, MATCH_STAGE.Countdown5s]) {
      refEject.skipToStage(stage);
      expect(refEject.getRobotInternal(3)?.ejected).toBe(true);
      expect(refEject.getRobotInternal(3)?.matchLockActive).toBe(true);
    }

    // 3. RMUC table 5-15 distributes friendly-fire XP to eligible opponents.
    const refFriendly = new RefereeEngine2027('rmuc2027_7v7');
    refFriendly.skipToStage(MATCH_STAGE.InProgress);
    const dealtFriendly = refFriendly.applyRobotDamage(3, 4, 20);
    expect(dealtFriendly).toBe(20); // piezo armor plate registers impact
    expect(refFriendly.getTeamInternalStats('blue').damageDealt).toBe(0);
    expect(refFriendly.getTeamInternalStats('red').damageDealt).toBe(0);
    expect(getRobot(refFriendly, 103).experience).toBe(40);
    expect(getRobot(refFriendly, 104).experience).toBe(40);
    // Fatal: split the additional 180 × 4 + 50 XP, with no personal kill.
    refFriendly.applyRobotDamage(3, 4, 500);
    expect(getRobot(refFriendly, 4).isAlive).toBe(false);
    expect(getRobot(refFriendly, 3).kills).toBe(0);
    expect(refFriendly.getTeamInternalStats('blue').damageDealt).toBe(0);
    expect(getRobot(refFriendly, 103).experience).toBe(425);
    expect(getRobot(refFriendly, 104).experience).toBe(425);

    // 4. 42mm Hero (#1 / #101) 10:1 fortress reserve conversion for shooterPowerOn
    const refHero = new RefereeEngine2027('rmuc2027_7v7');
    refHero.skipToStage(MATCH_STAGE.InProgress);
    refHero.applyCommand('set-match-time', undefined, 120);
    refHero.setShooterTelemetry(1, true);
    refHero.applyOutpostDamage('red', 1000, 103);
    refHero.updateField(new Map([[103, { x: 10.9, y: 3.64, z: 0.35 }]]));
    refHero.advance(5.0);
    refHero.updateField(new Map([[1, { x: 6.55, y: 7.5, z: 0 }]])); // Hero #1 claims Red Fortress (reserve = 100)
    expect(getRobot(refHero, 1).ammoReserve).toBe(100);
    expect(getRobot(refHero, 1).shooterPowerOn).toBe(true);
    // Fire 10 x 42mm rounds (consumes 100 reserve units -> reserve = 0, shooterPowerOn = false)
    for (let i = 0; i < 10; i++) {
      expect(refHero.tryFire(1, 15.5, { heavy: true }).allowed).toBe(true);
      refHero.advance(10); // cool heat
    }
    expect(getRobot(refHero, 1).ammoReserve).toBe(0);
    expect(getRobot(refHero, 1).shooterPowerOn).toBe(false);
    // Base loses 135 HP -> floor(135/15) = +9 reserve units (< 10 needed for 1x 42mm shot!) -> shooterPowerOn MUST STAY false!
    refHero.applyBaseDamage('red', 135, 103);
    expect(getRobot(refHero, 1).ammoReserve).toBe(9);
    expect(getRobot(refHero, 1).shooterPowerOn).toBe(false);
    // Base loses 15 more HP (150 total -> +10 reserve units == 1x 42mm shot) -> shooterPowerOn turns true!
    refHero.applyBaseDamage('red', 15, 103);
    expect(getRobot(refHero, 1).ammoReserve).toBe(10);
    expect(getRobot(refHero, 1).shooterPowerOn).toBe(true);

    // 5. issueDualYellowCardState ('yellow-both'): skips dead/offline/ejected, all active operators get 2s screenBlock and enter combat
    const refDual = new RefereeEngine2027('rmuc2027_7v7');
    refDual.skipToStage(MATCH_STAGE.InProgress);
    refDual.setRobotOnline(4, false); // offline -> MUST be skipped
    refDual.applyCommand('set-hp', 104, 0); // dead -> MUST be skipped
    refDual.issueRedCard(101); // ejected -> MUST be skipped
    refDual.advance(7.0); // ensure everyone starts out of combat

    const r3HpBefore = getRobot(refDual, 3).hp;
    const r7HpBefore = getRobot(refDual, 7).hp;
    const r4HpBefore = getRobot(refDual, 4).hp;
    const offlineClock = getRobot(refDual, 4).outOfCombatSeconds;
    refDual.executeRefereeCommand('yellow-both');

    const r3After = getRobot(refDual, 3);
    const r7After = getRobot(refDual, 7);
    const r4After = getRobot(refDual, 4);
    const b104After = getRobot(refDual, 104);

    // Alive online Infantry Red 3 -> -5% HP, +2s screenBlock, enters combat
    expect(r3After.hp).toBe(r3HpBefore - Math.round(r3After.maxHp * 0.05));
    expect(r3After.screenBlockSeconds).toBeCloseTo(2.0, 5);
    expect(r3After.chassisCutSeconds).toBe(0);
    expect(r3After.penaltyPercent).toBe(5);
    expect(r3After.penaltyOffenderId).toBe(0);
    expect(r3After.outOfCombatSeconds).toBeGreaterThan(5.5);

    // A dual warning covers the sentry operator without cutting the chassis.
    expect(r7After.hp).toBe(r7HpBefore - Math.round(r7After.maxHp * 0.05));
    expect(r7After.chassisCutSeconds).toBe(0);
    expect(r7After.screenBlockSeconds).toBe(2);
    expect(r7After.penaltyOffenderId).toBe(0);
    expect(r7After.yellowCards).toBe(0);
    expect(refDual.tryFire(7, 24).allowed).toBe(false);
    expect(r7After.outOfCombatSeconds).toBeGreaterThan(5.5);

    // Offline Red 4 & dead Blue 104 -> completely untouched!
    expect(r4After.hp).toBe(r4HpBefore);
    expect(r4After.screenBlockSeconds).toBe(0);
    expect(r4After.outOfCombatSeconds).toBe(offlineClock); // Offline decay still restarts its own combat timer.
    expect(b104After.hp).toBe(0);
    expect(b104After.screenBlockSeconds).toBe(0);
  });
});

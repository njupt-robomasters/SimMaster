import { describe, expect, it } from 'vitest';
import { MatchStage } from '@/contracts';
import {
  buildMatchTickFromSnapshot,
  decodeEnvelope,
  encodeEnvelope,
} from '@/net';
import {
  ENTITY_IDS_2027,
  readRfidCards2027,
  RefereeBuffKind,
  RefereeBuffSource,
  RefereeTerritoryKind,
} from '../referee/RuleSet2027';
import { MATCH_STAGE, RefereeEngine2027 } from '../referee/RefereeEngine2027';
import { buildBaseTarget } from '../combat/combatTargetBuilders';
import { WebLocalSession } from '../WebLocalSession';
import { RMUC_7V7_STRUCTURES } from '@/ui/hud/utils/minimapMath';
import { evaluateFortressBanner } from '@/ui/hud/overlays/UnderGoldCaptureBanners';

const RED_FORTRESS_3D = { x: RMUC_7V7_STRUCTURES.redFortress.x, y: RMUC_7V7_STRUCTURES.redFortress.y, z: 0.149 };
const BLUE_FORTRESS_3D = { x: RMUC_7V7_STRUCTURES.blueFortress.x, y: RMUC_7V7_STRUCTURES.blueFortress.y, z: 0.149 };
const NEUTRAL_FIELD_3D = { x: 0, y: 0, z: 0 };
const BLUE_OUTPOST_3D = { x: -3.1, y: -3.86, z: 0.35 };

function getRobot(ref: RefereeEngine2027, id: number) {
  const r = ref.getSnapshot().robots.find((u) => u.robotId === id);
  if (!r) throw new Error(`Missing robot ${id}`);
  return r;
}

describe('RMUC 2027 7V7 Enemy Fortress Capture After Outpost Destroyed (Rulebook §5.6.4.9 + Native Parity)', () => {
  it('maps exact 3D arena Fortress plateau coordinates to RFID bit 4 (Red) and bit 5 (Blue) for both teams', () => {
    // Red robot on Blue Fortress (-7.45, 0) -> bit 5 (Blue Fortress), NOT bit 4
    const redOnBlue = readRfidCards2027('rmuc2027_7v7', BLUE_FORTRESS_3D.x, BLUE_FORTRESS_3D.y, true, BLUE_FORTRESS_3D.z);
    expect((redOnBlue & (1n << 5n)) !== 0n).toBe(true);
    expect((redOnBlue & (1n << 4n)) !== 0n).toBe(false);

    // Blue robot on Red Fortress (+7.45, 0) -> local = (-7.45, 0) -> bit 4 (Red Fortress), NOT bit 5
    const blueOnRed = readRfidCards2027('rmuc2027_7v7', -RED_FORTRESS_3D.x, -RED_FORTRESS_3D.y, false, RED_FORTRESS_3D.z);
    expect((blueOnRed & (1n << 4n)) !== 0n).toBe(true);
    expect((blueOnRed & (1n << 5n)) !== 0n).toBe(false);

    // Own fortress detection: Red on Red -> bit 4, Blue on Blue -> bit 5
    const redOnRed = readRfidCards2027('rmuc2027_7v7', RED_FORTRESS_3D.x, RED_FORTRESS_3D.y, true, RED_FORTRESS_3D.z);
    expect((redOnRed & (1n << 4n)) !== 0n).toBe(true);
    const blueOnBlue = readRfidCards2027('rmuc2027_7v7', -BLUE_FORTRESS_3D.x, -BLUE_FORTRESS_3D.y, false, BLUE_FORTRESS_3D.z);
    expect((blueOnBlue & (1n << 5n)) !== 0n).toBe(true);

    // Outside fortress ramp boundary -> neither bit 4 nor bit 5
    const outside = readRfidCards2027('rmuc2027_7v7', -5.5, 0, true, 0);
    expect((outside & ((1n << 4n) | (1n << 5n))) === 0n).toBe(true);
  });

  it('enforces exact §5.6.4.9 preconditions in 7V7 InProgress: locked before outpost loss AND locked before 180s (3:00), unlocking at exact 180.00s boundary', () => {
    const ref = new RefereeEngine2027('rmuc2027_7v7');
    ref.skipToStage(MATCH_STAGE.InProgress);

    // 1. Outpost intact & matchElapsed < 180s -> standing on Blue Fortress sets RFID bit 5 only (0 capture, 0 buff, no banner)
    ref.updateField(new Map([[3, BLUE_FORTRESS_3D]]));
    ref.advance(10.0);
    let r3 = getRobot(ref, 3);
    expect((r3.rfidMask1 & (1 << 5)) !== 0).toBe(true);
    expect(r3.captureSeconds).toBe(0);
    expect(r3.buffs).toHaveLength(0);
    expect(evaluateFortressBanner(ref.getSnapshot(), 3)).toBeNull();

    // 2. Destroy Blue Outpost at t=10s and have Red 4 capture it for 5s.
    //    Blue Base loses invulnerability immediately, Blue Outpost rebuilds at 500 HP owned by Red,
    //    BUT Enemy Fortress stays locked until 3:00 elapsed (clock 4:00) per RMUC 2027 §5.6.4.9!
    ref.applyOutpostDamage('blue', 1000, 3);
    expect(ref.getSnapshot().blueOutpostHp).toBe(0);
    expect(ref.isBaseInvulnerable('blue')).toBe(false);
    ref.updateField(new Map([[3, BLUE_FORTRESS_3D], [4, BLUE_OUTPOST_3D]]));
    ref.advance(5.0);
    expect(ref.getOutpostOwner('blue')).toBe('red');
    expect(ref.getSnapshot().blueOutpostHp).toBe(500);

    // Advance up to 179.99s while Red 3 stands on Blue Fortress -> strictly locked until 180.00s
    ref.updateField(new Map([[3, BLUE_FORTRESS_3D]]));
    ref.advance(164.99);
    expect(ref.getSnapshot().elapsedSeconds).toBeCloseTo(179.99, 4);
    r3 = getRobot(ref, 3);
    expect(r3.captureSeconds).toBe(0);
    expect(r3.buffs.some((b) => b.kind === RefereeBuffKind.Vulnerability)).toBe(false);
    expect(evaluateFortressBanner(ref.getSnapshot(), 3)).toBeNull();
    const blueBaseSectorBefore = ref.getSnapshot().territories.find(
      (t) => t.team === 'blue' && t.kind === RefereeTerritoryKind.Base,
    )!;
    expect(blueBaseSectorBefore.redActive).toBe(false);

    // 3. Cross exact 180.00s boundary (+0.01s) -> Enemy Fortress immediately unlocks!
    ref.advance(0.01);
    expect(ref.getSnapshot().elapsedSeconds).toBeCloseTo(180.0, 4);
    r3 = getRobot(ref, 3);
    expect(
      r3.buffs.some(
        (b) =>
          b.kind === RefereeBuffKind.Vulnerability &&
          b.value === 1.0 &&
          b.sourceCode === RefereeBuffSource.Fortress &&
          b.isSustainedActive === true,
      ),
    ).toBe(true);
    const blueBaseSectorAfter = ref.getSnapshot().territories.find(
      (t) => t.team === 'blue' && t.kind === RefereeTerritoryKind.Base,
    )!;
    expect(blueBaseSectorAfter.redActive).toBe(false);
    expect(blueBaseSectorAfter.captureProgressSeconds).toBe(0);
  });

  it('runs the full live Match flow after 180s: destroy Outpost -> 5s flip -> 10s Fortress capture -> 3s leave/death hold -> Base Armor opens + banner + battle log', () => {
    const ref = new RefereeEngine2027('rmuc2027_7v7');
    ref.skipToStage(MATCH_STAGE.InProgress);
    ref.advance(185.0); // >= 180s (match clock 3:55)

    // Before destroying Blue Outpost -> standing on Blue Fortress does nothing
    ref.updateField(new Map([[3, BLUE_FORTRESS_3D]]));
    ref.advance(2.0);
    expect(getRobot(ref, 3).captureSeconds).toBe(0);
    expect(evaluateFortressBanner(ref.getSnapshot(), 3)).toBeNull();

    // The original owner has temporary control until Red 4 occupies the post for 5s.
    ref.applyOutpostDamage('blue', 1000, 3);
    ref.updateField(new Map([[3, BLUE_FORTRESS_3D], [4, BLUE_OUTPOST_3D]]));
    ref.advance(2.0);
    expect(getRobot(ref, 3).captureSeconds).toBe(0); // still Blue temporary control until 5s

    // Wait remaining 3.0s -> Blue Outpost rebuilds as Red (fullOwner = 'red', 500 HP) & unlocks Blue Fortress
    ref.advance(3.0);
    expect(ref.getOutpostOwner('blue')).toBe('red');

    // Red 3 stands on Blue Fortress for 4.0s -> captureSeconds = 4.0, live blue banner active
    for (let i = 0; i < 40; i++) {
      ref.updateField(new Map([[3, BLUE_FORTRESS_3D]]));
      ref.advance(0.1);
    }
    let snap = ref.getSnapshot();
    let r3 = getRobot(ref, 3);
    expect(r3.captureSeconds).toBeCloseTo(4.0, 2);
    expect(r3.captureHoldSeconds).toBeCloseTo(3.0, 2);
    const activeBanner = evaluateFortressBanner(snap, 3, 0);
    expect(activeBanner?.mode).toBe('capture');
    expect(activeBanner?.value).toBeCloseTo(4.0, 1);
    expect(activeBanner?.text).toBe('堡垒占领中 4.0s / 10s');

    // The 2s activation grace keeps accumulating progress before the 3s hold starts.
    ref.updateField(new Map([[3, NEUTRAL_FIELD_3D]]));
    ref.advance(1.99);
    expect(getRobot(ref, 3).rfidMask1).toBe(0);
    expect(getRobot(ref, 3).captureSeconds).toBeCloseTo(5.99, 5);
    expect(getRobot(ref, 3).captureHoldSeconds).toBe(3);
    expect(evaluateFortressBanner(ref.getSnapshot(), 3, 0)?.mode).toBe('capture');
    ref.advance(0.01);
    expect(getRobot(ref, 3).captureSeconds).toBeCloseTo(6, 5);
    expect(getRobot(ref, 3).buffs.some(b => b.kind === RefereeBuffKind.Vulnerability)).toBe(false);
    ref.advance(1.5);
    snap = ref.getSnapshot();
    r3 = getRobot(ref, 3);
    expect(r3.captureSeconds).toBeCloseTo(6.0, 2);
    expect(r3.captureHoldSeconds).toBeCloseTo(1.5, 2);
    const holdBanner = evaluateFortressBanner(snap, 3, 0);
    expect(holdBanner?.mode).toBe('hold');
    expect(holdBanner?.value).toBeCloseTo(1.5, 1);
    expect(holdBanner?.text).toContain('堡垒进度保留 6.0s / 10s');

    // Red 3 re-enters before 3s hold expires and resumes from 6.0s.
    for (let i = 0; i < 10; i++) {
      ref.updateField(new Map([[3, BLUE_FORTRESS_3D]]));
      ref.advance(0.1);
    }
    expect(getRobot(ref, 3).captureSeconds).toBeCloseTo(7.0, 2);

    // Red 3 is killed mid-capture -> §5.6.4.9 retains 7.0s for 3s (paused, shows hold banner) without relaying to Red 4
    ref.applyRobotDamage(103, 3, 500);
    expect(getRobot(ref, 3).isAlive).toBe(false);
    expect(getRobot(ref, 3).captureSeconds).toBeCloseTo(7.0, 2);
    expect(getRobot(ref, 3).captureHoldSeconds).toBeCloseTo(3.0, 2);
    const deadHoldBanner = evaluateFortressBanner(ref.getSnapshot(), 3, 0);
    expect(deadHoldBanner?.mode).toBe('hold');
    expect(deadHoldBanner?.captureSeconds).toBeCloseTo(7.0, 1);

    // Red 4 steps on Blue Fortress while dead Red 3 holds 7.0s -> Red 4 starts from 0, NOT 7.0
    ref.updateField(new Map([[4, BLUE_FORTRESS_3D]]));
    ref.advance(2.0);
    expect(getRobot(ref, 3).captureSeconds).toBeCloseTo(7.0, 2);
    expect(getRobot(ref, 3).captureHoldSeconds).toBeCloseTo(1.0, 2);
    expect(getRobot(ref, 4).captureSeconds).toBeCloseTo(2.0, 2);
    expect(ref.openBaseBitmask).toBe(0);

    // Remaining 1.1s clears dead Red 3; Red 4 continues to 10.0s -> Blue Base armor opens!
    ref.drainEvents();
    for (let i = 0; i < 80; i++) {
      ref.updateField(new Map([[4, BLUE_FORTRESS_3D]]));
      ref.advance(0.1);
    }
    expect(getRobot(ref, 3).captureSeconds).toBe(0);
    expect((ref.openBaseBitmask & 2) !== 0).toBe(true);
    const blueBase = ref.getSnapshot().territories.find(t => t.team === 'blue' && t.kind === RefereeTerritoryKind.Base);
    expect(blueBase).toMatchObject({ redActive: false, captureProgressSeconds: 0 });
    expect(ref.isOutpostRotationStopped('red')).toBe(true);
    // After Base Armor opens, Vulnerability buff and captureSeconds are cleared
    const r4 = getRobot(ref, 4);
    expect(r4.captureSeconds).toBe(0);
    expect(r4.buffs.some((b) => b.kind === RefereeBuffKind.Vulnerability)).toBe(false);
    expect(evaluateFortressBanner(ref.getSnapshot(), 4)).toBeNull();
    const events = ref.drainEvents();
    expect(events.some((e) => e.code === 'fortress_captured')).toBe(true);
  });

  it('drives WebLocalSession 3D Base petals open, exposes lower 3 Base armor plates, and syncs Fortress/Base hits cleanly in Multiplayer', async () => {
    const host = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      autoRunLoop: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 3,
    });
    const guest = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      autoRunLoop: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 103,
    });

    try {
      await host.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
      await guest.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 103);

      // Enter Match stage & fast-forward past 3:00 (remaining = 240s => elapsed = 180s)
      host.applyRefereeCommand('start-running');
      host.applyRefereeCommand('set-match-time', undefined, 240);
      host.applyRefereeCommand('set-blue-outpost-hp', undefined, 0);

      // One remote teammate takes the outpost while Red 3 waits on the fortress.
      host.setRemotePlayerOnline(4, true, 'wheel_leg');
      host.getPhysicsBridge().placeRobotAtSpawn(4, { position: BLUE_OUTPOST_3D, yawRad: Math.PI });
      host.getPhysicsBridge().placeRobotAtSpawn(3, {
        position: BLUE_FORTRESS_3D,
        yawRad: Math.PI,
      });

      // Step 5.2s for Blue Outpost rebuild (Red full control), then 5.0s into Fortress capture
      for (let i = 0; i < 102; i++) {
        host.stepFrame(0.1);
      }

      const midHostSnap = host.getLatestMatchSnapshot();
      expect(midHostSnap.stage).toBe(MatchStage.InProgress);
      const midR3 = midHostSnap.robots.find((r) => r.robotId === 3)!;
      expect(midR3.captureSeconds).toBeGreaterThan(4.5);
      expect(midR3.captureSeconds).toBeLessThan(6.0);
      expect(
        midR3.buffs.some(
          (b) => b.kind === RefereeBuffKind.Vulnerability && b.isSustainedActive === true,
        ),
      ).toBe(true);
      expect(evaluateFortressBanner(midHostSnap, 3)?.mode).toBe('capture');
      expect(host.getLatestRenderFrame().props.blueBaseOpening).toBeCloseTo(0, 3);
      expect(buildBaseTarget('blue', 0, true).armorPlates).toHaveLength(3); // closed: upper 3 plates only

      // Sync mid-capture MatchTick over Proto3 wire to Guest -> Guest sees exact captureSeconds + Vulnerability
      const midTick = buildMatchTickFromSnapshot(midHostSnap, 1, Date.now(), {
        referee: host.getRefereeEngine(),
      });
      const decodedMidTick = decodeEnvelope(encodeEnvelope({ matchTick: midTick })).matchTick!;
      guest.applyAuthoritativeMatchTick(decodedMidTick);
      const midGuestSnap = guest.getLatestMatchSnapshot();
      const guestR3Mid = midGuestSnap.robots.find((r) => r.robotId === 3)!;
      expect(guestR3Mid.captureSeconds).toBeCloseTo(midR3.captureSeconds ?? 0, 2);
      expect(evaluateFortressBanner(midGuestSnap, null)?.mode).toBe('capture');

      // Step remaining 5.5s on Host -> reaches 10.0s, opens Blue Base Armor petals over 2.0s!
      for (let i = 0; i < 75; i++) {
        host.stepFrame(0.1);
      }
      expect((host.getRefereeEngine().openBaseBitmask & 2) !== 0).toBe(true);
      expect(host.getLatestRenderFrame().props.blueBaseOpening).toBeCloseTo(1.0, 2);
      expect(buildBaseTarget('blue', host.getLatestRenderFrame().props.blueBaseOpening, true).armorPlates).toHaveLength(6);

      // Sync post-capture MatchTick (with empty robotBuffs) to Guest -> Guest clears stale Vulnerability & opens Blue Base petals!
      const doneHostSnap = host.getLatestMatchSnapshot();
      const doneTick = buildMatchTickFromSnapshot(doneHostSnap, 2, Date.now(), {
        referee: host.getRefereeEngine(),
      });
      const decodedDoneTick = decodeEnvelope(encodeEnvelope({ matchTick: doneTick })).matchTick!;
      guest.applyAuthoritativeMatchTick(decodedDoneTick);
      const guestR3Done = guest.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!;
      expect(guestR3Done.captureSeconds).toBe(0);
      expect(guestR3Done.buffs.some((b) => b.kind === RefereeBuffKind.Vulnerability)).toBe(false);
      for (let i = 0; i < 25; i++) {
        guest.stepFrame(0.1);
      }
      expect(guest.getLatestRenderFrame().props.blueBaseOpening).toBeCloseTo(1.0, 2);

      // Network HitReport against Blue Base (ENTITY_IDS_2027.BLUE_BASE = 110, slot 10) deals real Base damage!
      const baseHpBefore = host.getLatestMatchSnapshot().blueBaseHp;
      host.applyRemoteArmorHit({
        attackerId: 3,
        victimId: ENTITY_IDS_2027.BLUE_BASE,
        armorId: 3,
        targetType: 0,
        impactSpeedMps: 24,
        hitPosXMm: 55,
        hitPosYMm: 48,
        ammoType: '17mm',
      });
      expect(host.getLatestMatchSnapshot().blueBaseHp).toBe(baseHpBefore - 20);
    } finally {
      host.dispose();
      guest.dispose();
    }
  });
});

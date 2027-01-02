import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { computeRuneRing } from '../referee/refereeRuneScoring';
import type { ExtendedDirectControlInput, RenderPropState } from '@/contracts';
import {
  createEnergyRunePatterns,
  prepareInteractivePropLightTarget,
  updateArenaPropEmissiveMaterials,
  type ArenaPropLightTarget,
} from '@/render/ArenaPropMaterials';
import {
  MATCH_STAGE,
  quatFromAxisAngle,
  RefereeBuffKind,
  RefereeEngine2027,
  RuneStage,
  vec3,
  WebLocalSession,
} from '../index';

function makeDeterministicRng(seedStart = 0.19) {
  let s = seedStart;
  return () => {
    s = (s + 0.271) % 0.997;
    return s;
  };
}

function popcount5(mask: number): number {
  let c = 0;
  for (let i = 0; i < 5; i++) if ((mask & (1 << i)) !== 0) c++;
  return c;
}

function listSetBits(mask: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < 5; i++) if ((mask & (1 << i)) !== 0) out.push(i);
  return out;
}

function findUnlitBit(mask: number): number {
  for (let i = 0; i < 5; i++) if ((mask & (1 << i)) === 0) return i;
  throw new Error('No unlit blade available');
}

function directInput(patch: Partial<ExtendedDirectControlInput> = {}): ExtendedDirectControlInput {
  return {
    moveForward: 0,
    moveRight: 0,
    gimbalYawDeltaRad: 0,
    gimbalPitchDeltaRad: 0,
    firePrimary: false,
    fireSecondary: false,
    spinTop: false,
    spinDirection: 0,
    jump: false,
    jumpJustPressed: false,
    crouchOrFold: false,
    wantFold: false,
    legStance: 'low',
    cameraMode: 1,
    freeFlyUp: 0,
    freeFlyFast: false,
    wheelDelta: 0,
    ...patch,
  };
}

describe('PowerRuneRulebookParity — RMUC 2027 §5.6.3 Large & Small Power Rune 1:1 Parity', () => {
  it('uses the 300 mm detection disk and 15 mm bands on all radii, including diagonal shots', () => {
    for (let ring = 10; ring >= 1; ring--) {
      const edgeMm = (11 - ring) * 15;
      expect(computeRuneRing(edgeMm - 1, 0)).toBe(ring);
      expect(computeRuneRing(0, 1 - edgeMm)).toBe(ring);
      expect(computeRuneRing((edgeMm + 1) * 0.6, (edgeMm + 1) * 0.8)).toBe(ring - 1);
    }
    expect(computeRuneRing(9, 12)).toBe(9);
    expect(computeRuneRing(90, 120)).toBe(1);
    expect(computeRuneRing(150.001, 0)).toBe(0);
    expect(computeRuneRing(Number.NaN, 0)).toBe(0);
  });

  it('ignores misses and invalid blade indices without restarting a running sequence', () => {
    const ref = new RefereeEngine2027('rmuc2027_7v7', makeDeterministicRng());
    ref.skipToStage(MATCH_STAGE.InProgress);
    expect(ref.triggerPowerRune(3)).toBe(true);
    const [blade] = listSetBits(ref.getRuneSides()[0].lit);
    ref.hitPowerRune(3, 12, blade, 0, 0, 22, true);
    ref.advance(0.15);
    const before = ref.getRuneSides()[0];
    expect(before.groups).toBe(1);
    const wrong = findUnlitBit(before.lit);
    expect(ref.hitPowerRune(3, 12, wrong, 151, 0, 22, true)).toBe(false);
    expect(ref.hitPowerRune(3, 12, wrong + 0.5, 0, 0, 22, true)).toBe(false);
    expect(ref.getRuneSides()[0]).toEqual(before);
  });

  it('Large Power Rune: hitting 1st lit blade locks it while keeping 2nd lit blade alive, ignores follow-up bursts on locked blades, and resets only on unlit wrong blades or 2.5s timeout', () => {
    const ref = new RefereeEngine2027('rmuc2027_7v7', makeDeterministicRng(0.23));
    expect(ref.selectPracticeRune(3, true)).toBe(true);
    expect(ref.updatePowerRuneHold(3, true, 1.0)).toBe(true);

    const startSide = ref.getRuneSides()[0];
    expect(startSide.stage).toBe(RuneStage.Activating);
    expect(startSide.large).toBe(true);
    expect(popcount5(startSide.lit)).toBe(2);
    expect(startSide.locked).toBe(0);
    expect(startSide.armTime).toBeCloseTo(2.5, 4);

    const [b1, b2] = listSetBits(startSide.lit);
    const wrongBlade = findUnlitBit(startSide.lit);

    // 1. Hit 1st lit blade (ring 10): b1 becomes locked, b2 REMAINS lit, 1.0s second window opens!
    expect(ref.hitPowerRune(3, 12, b1, 0, 0, 22, true)).toBe(true);
    const afterFirst = ref.getRuneSides()[0];
    expect(afterFirst.stage).toBe(RuneStage.Activating);
    expect(afterFirst.lit).toBe(1 << b2);
    expect(afterFirst.locked).toBe(1 << b1);
    expect(afterFirst.blanking).toBe(0);
    expect(afterFirst.armTime).toBeCloseTo(1.0, 4);
    expect(afterFirst.rings[0]).toBe(10);

    // 2. Follow-up burst bullet hits the ALREADY-LOCKED 1st blade `b1` 100ms later:
    //    MUST be ignored — MUST NOT wipe `b2`, MUST NOT clear `rings[0]`, MUST NOT reset sequence!
    ref.advance(0.1);
    expect(ref.hitPowerRune(3, 12, b1, 80, 0, 22, true)).toBe(false);
    const afterBurstOnFirst = ref.getRuneSides()[0];
    expect(afterBurstOnFirst.groups).toBe(0);
    expect(afterBurstOnFirst.lit).toBe(1 << b2);
    expect(afterBurstOnFirst.locked).toBe(1 << b1);
    expect(afterBurstOnFirst.blanking).toBe(0);
    expect(afterBurstOnFirst.rings[0]).toBe(10);

    // 3. Hit 2nd lit blade `b2` (ring 9): BOTH b1 & b2 are now locked, lit = 0, ring[1] = 9!
    expect(ref.hitPowerRune(3, 12, b2, 20, 0, 22, true)).toBe(true);
    const afterSecond = ref.getRuneSides()[0];
    expect(afterSecond.lit).toBe(0);
    expect(afterSecond.locked).toBe((1 << b1) | (1 << b2));
    expect(afterSecond.rings[0]).toBe(10);
    expect(afterSecond.rings[1]).toBe(9);

    // 4. Follow-up burst bullets on already-locked `b1` or `b2` during remainder of 1.0s window are ALSO ignored!
    ref.advance(0.1);
    expect(ref.hitPowerRune(3, 12, b2, 0, 0, 22, true)).toBe(false);
    expect(ref.hitPowerRune(3, 12, b1, 0, 0, 22, true)).toBe(false);
    expect(ref.getRuneSides()[0].locked).toBe((1 << b1) | (1 << b2));
    expect(ref.getRuneSides()[0].rings[1]).toBe(9);

    // 5. After 1.0s window expires -> Group 0 finishes -> 150ms blanking -> Group 1 lights 2 fresh blades with locked=0!
    ref.advance(0.85);
    const blankingSide = ref.getRuneSides()[0];
    expect(blankingSide.groups).toBe(1);
    expect(blankingSide.blanking).toBeGreaterThan(0);

    ref.advance(0.16);
    const group1 = ref.getRuneSides()[0];
    expect(group1.groups).toBe(1);
    expect(group1.blanking).toBe(0);
    expect(group1.locked).toBe(0);
    expect(popcount5(group1.lit)).toBe(2);

    // 6. Hitting a genuinely UNLIT wrong blade resets the entire activation (groups -> 0, blanking = 0.15s)
    const unlitInGroup1 = findUnlitBit(group1.lit);
    expect(ref.hitPowerRune(3, 12, unlitInGroup1, 0, 0, 22, true)).toBe(true);
    const afterWrong = ref.getRuneSides()[0];
    expect(afterWrong.groups).toBe(0);
    expect(afterWrong.locked).toBe(0);
    expect(afterWrong.lit).toBe(0);
    expect(afterWrong.blanking).toBeCloseTo(0.15, 4);
    expect(afterWrong.rings.every((v) => v === 0)).toBe(true);
    expect(wrongBlade).toBeGreaterThanOrEqual(0);

    // 7. Failing to hit within 2.5s resets sequence without dropping out of Activating (within 20s overall)
    ref.advance(0.16);
    expect(popcount5(ref.getRuneSides()[0].lit)).toBe(2);
    ref.advance(2.55);
    expect(ref.getRuneSides()[0].blanking).toBeGreaterThan(0);
    expect(ref.getRuneSides()[0].groups).toBe(0);
  });

  it('Large Power Rune full 5-group activation in Match mode (both Red & Blue): RMUC Tables 5-23 through 5-25 buffs, durations, XP split and valid ring thresholds', () => {
    const ref = new RefereeEngine2027('rmuc2027_7v7', makeDeterministicRng(0.37));
    ref.skipToStage(MATCH_STAGE.InProgress);
    // Advance to 3:00 (180s) -> Large Power Rune phase with 1 opportunity each; advance to 5:30 (330s) -> 3 opportunities each
    ref.advance(330);
    expect(ref.getRuneSides()[0].large).toBe(true);
    expect(ref.getRuneSides()[0].opportunities).toBe(3);
    expect(ref.getRuneSides()[1].large).toBe(true);
    expect(ref.getRuneSides()[1].opportunities).toBe(3);

    // Activate BOTH Red (10/10 hits @ 10-ring -> 60s, 300% ATK, 50% DEF, 5x Cooling)
    // and Blue (5/10 hits @ 8-ring, single hit per group -> 30s, 200% ATK, 25% DEF, 2x Cooling) simultaneously!
    expect(ref.triggerPowerRune(3)).toBe(true);
    expect(ref.triggerPowerRune(103)).toBe(true);

    const xRing8 = 38;
    for (let g = 0; g < 5; g++) {
      if (g > 0) ref.advance(0.15);
      const [r1, r2] = listSetBits(ref.getRuneSides()[0].lit);
      const [b1] = listSetBits(ref.getRuneSides()[1].lit);

      // Red hits BOTH lit blades in center 10-ring
      expect(ref.hitPowerRune(3, 12, r1, 0, 0, 22, true)).toBe(true);
      expect(ref.hitPowerRune(3, 12, r2, 0, 0, 22, true)).toBe(true);

      // Blue hits ONLY 1st lit blade in 8-ring and lets 1.0s second-arm window expire
      expect(ref.hitPowerRune(103, 112, b1, xRing8, 0, 22, true)).toBe(true);

      // Blue 4 disconnects with nonzero HP just before the final group closes.
      if (g === 4) ref.setRobotOnline(104, false);
      ref.advance(1.0);
    }

    const [redActive, blueActive] = ref.getRuneSides();
    expect(redActive.stage).toBe(RuneStage.Active);
    expect(redActive.locked).toBe(0x1f);
    expect(redActive.remaining).toBeCloseTo(60, 4);
    expect(redActive.completedLarge).toBe(1);

    expect(blueActive.stage).toBe(RuneStage.Active);
    expect(blueActive.locked).toBe(0x1f);
    expect(blueActive.remaining).toBeCloseTo(30, 4);
    expect(blueActive.completedLarge).toBe(1);

    const snap = ref.getSnapshot();
    const red3 = snap.robots.find((r) => r.robotId === 3)!;
    const red4 = snap.robots.find((r) => r.robotId === 4)!;
    const blue3 = snap.robots.find((r) => r.robotId === 103)!;

    // 750 XP split across living participated Infantry (2 per team -> 375 each)
    expect(red3.experience).toBeCloseTo(375, 4);
    expect(red4.experience).toBeCloseTo(375, 4);
    expect(blue3.experience).toBe(750);
    expect(ref.getRobotSnapshot(104)).toMatchObject({ experience: 0, isOnline: false });

    // Table 5-23 exact buffs
    expect(red3.buffs.some((b) => b.kind === RefereeBuffKind.Attack && b.value === 3)).toBe(true);
    expect(red3.buffs.some((b) => b.kind === RefereeBuffKind.Defense && b.value === 0.5)).toBe(true);
    expect(red3.buffs.some((b) => b.kind === RefereeBuffKind.CoolingMultiplier && b.value === 5)).toBe(true);

    expect(blue3.buffs.some((b) => b.kind === RefereeBuffKind.Attack && b.value === 2)).toBe(true);
    expect(blue3.buffs.some((b) => b.kind === RefereeBuffKind.Defense && b.value === 0.25)).toBe(true);
    expect(blue3.buffs.some((b) => b.kind === RefereeBuffKind.CoolingMultiplier && b.value === 2)).toBe(true);

    // Table 5-25: after 1st completion, minimum valid ring rises to 4.
    ref.advance(60.1);
    expect(ref.getRuneSides()[0].stage).toBe(RuneStage.Idle);
    expect(ref.triggerPowerRune(3)).toBe(true);
    const [nextBlade] = listSetBits(ref.getRuneSides()[0].lit);
    expect(ref.hitPowerRune(3, 12, findUnlitBit(ref.getRuneSides()[0].lit), 106, 0, 22, true)).toBe(false);
    expect(ref.hitPowerRune(3, 12, nextBlade, 150, 0, 22, true)).toBe(false);
    expect(ref.getRuneSides()[0].rings[0]).toBe(0);
    expect(popcount5(ref.getRuneSides()[0].lit)).toBe(2);
    expect(ref.getRuneSides()[0].locked).toBe(0);
    expect(ref.hitPowerRune(3, 12, nextBlade, 0, 0, 22, true)).toBe(true);
    expect(ref.getRuneSides()[0].rings[0]).toBe(10);
    expect(ref.getRuneSides()[0].locked).toBe(1 << nextBlade);
  });

  it('End-to-end 3D WebLocalSession + BallisticsEngine + Auto-Aim activates BOTH Red & Blue Large Power Rune cleanly without burst-reset or stale prop-console lock', async () => {
    for (const side of ['red', 'blue'] as const) {
      const shooterId = side === 'red' ? 3 : 103;
      const teamIdx = side === 'red' ? 0 : 1;
      const session = new WebLocalSession({
        enableWasmWorker: false,
        allowKinematicFallback: true,
        autoRunLoop: false,
        initialArenaId: 'rmuc2027_7v7',
        initialRobotId: shooterId,
        robotParameters: {
          projectileMuzzleSpeedMps: 24.0,
          projectileSpeedRangeMps: 0,
          dispersionDistanceM: 0,
          directControlFireRateHz: 15.0, // high rapid-fire rate to stress burst protection!
          autoAimMode: 'enemy',
          autoAimFovDeg: 70.0,
        },
        rng: makeDeterministicRng(side === 'red' ? 0.13 : 0.61),
      });
      await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', shooterId, 1);

      // Simulate user previously clicking Energy controls in Props Console -> live Practice selection + F hold MUST clear stale override!
      session.applyPropCommand({ type: 'setEnergySpec', team: side, isLarge: true });
      expect(session.getArenaPropController().hasManualOverride(side, 'energy')).toBe(true);

      // Position Infantry 6.5m directly facing its own Power Rune face (Red normal (-0.707, +0.707, 0) from hub (14, 7.5))
      // so all 5 rotating blades (z = 1.90..3.30m) stay cleanly within wheel_leg's +-34 deg pitch range.
      const sign = side === 'red' ? 1 : -1;
      const dist = 6.5 * Math.SQRT1_2;
      const pos = vec3(14 - sign * dist, 7.5 + sign * dist, 0.28);
      const aimYaw = Math.atan2(7.5 - pos.y, 14 - pos.x);
      const fb = session.getPhysicsBridge().getFallbackWorld();
      fb.setRobotPoseDirect(shooterId, pos, quatFromAxisAngle(vec3(0, 0, 1), aimYaw));
      fb.setGimbalAngles(shooterId, aimYaw, 0.34);

      // Select Large Rune in Practice and hold F for 1.05s
      session.selectPracticeRune(true);
      expect(session.getArenaPropController().hasManualOverride(side, 'energy')).toBe(false);
      session.setPowerRuneKeyHeld(true);
      for (let i = 0; i < 22; i++) {
        session.stepFrame(0.05);
      }
      session.setPowerRuneKeyHeld(false);

      const ref = session.getRefereeEngine();
      expect(ref.getRuneSides()[teamIdx].stage).toBe(RuneStage.Activating);
      expect(ref.getRuneSides()[teamIdx].large).toBe(true);
      expect(popcount5(ref.getRuneSides()[teamIdx].lit)).toBe(2);

      // RenderPropState MUST expose the live 2 lit blades on the active team face
      const initProps = session.getLatestRenderFrame().props;
      expect(initProps.powerRuneTeam).toBe(side);
      expect(initProps.powerRuneLargeMode).toBe(true);
      expect(popcount5(initProps.powerRuneLitMask)).toBe(2);

      // Hold BOTH Auto-Aim (RMB) AND continuous Fire (LMB) through all 5 groups (~12s max)!
      let activated = false;
      for (let step = 0; step < 500; step++) {
        session.pushInput(directInput({ firePrimary: true, fireSecondary: true, cameraMode: 1 }));
        session.stepFrame(0.025);
        if (ref.getRuneSides()[teamIdx].stage === RuneStage.Active) {
          activated = true;
          break;
        }
      }

      expect(activated).toBe(true);
      const activeSide = ref.getRuneSides()[teamIdx];
      expect(activeSide.stage).toBe(RuneStage.Active);
      expect(activeSide.locked).toBe(0x1f);
      expect(activeSide.groups).toBe(5);
      // Every hit landed cleanly inside the bullseye with zero accidental burst resets -> >= 5 valid hits!
      const validHits = activeSide.rings.filter((r) => r > 0).length;
      expect(validHits).toBeGreaterThanOrEqual(5);
      expect(activeSide.completedLarge).toBe(1);

      const shooterSnap = session
        .getLatestMatchSnapshot()
        .robots.find((r) => r.robotId === shooterId)!;
      expect(shooterSnap.buffs.some((b) => b.kind === RefereeBuffKind.Attack)).toBe(true);
      expect(shooterSnap.buffs.some((b) => b.kind === RefereeBuffKind.Defense)).toBe(true);

      session.dispose();
    }
  }, 20000);

  it('Small Power Rune regression: 1 blade per group, 150ms blanking, post-blanking hit on locked blade resets, 5 hits grant 45s 25% Defense & 1200 XP cap', () => {
    const ref = new RefereeEngine2027('rmuc2027_7v7', makeDeterministicRng(0.41));
    ref.skipToStage(MATCH_STAGE.InProgress);
    expect(ref.triggerPowerRune(3)).toBe(true);

    const firstMask = ref.getRuneSides()[0].lit;
    expect(popcount5(firstMask)).toBe(1);
    const firstBlade = listSetBits(firstMask)[0];

    // Hit 1st blade -> locks it and enters 150ms blanking
    expect(ref.hitPowerRune(3, 12, firstBlade, 0, 0, 22, true)).toBe(true);
    expect(ref.getRuneSides()[0].locked).toBe(firstMask);
    expect(ref.getRuneSides()[0].blanking).toBeCloseTo(0.15, 4);

    // Hit during blanking is ignored
    expect(ref.hitPowerRune(3, 12, firstBlade, 0, 0, 22, true)).toBe(false);

    // After blanking ends, hitting the previously locked blade resets Small Power Rune (PowerRuneTests parity)
    ref.advance(0.15);
    expect(ref.hitPowerRune(3, 12, firstBlade, 0, 0, 22, true)).toBe(true);
    expect(ref.getRuneSides()[0].locked).toBe(0);
    expect(ref.getRuneSides()[0].groups).toBe(0);

    // Complete all 5 hits cleanly
    ref.advance(0.15);
    for (let g = 0; g < 5; g++) {
      if (g > 0) ref.advance(0.15);
      const [blade] = listSetBits(ref.getRuneSides()[0].lit);
      expect(ref.hitPowerRune(3, 12, blade, 0, 0, 22, true)).toBe(true);
    }
    const active = ref.getRuneSides()[0];
    expect(active.stage).toBe(RuneStage.Active);
    expect(active.locked).toBe(0x1f);
    expect(active.remaining).toBeCloseTo(45, 4);

    // 25% defense applies to Red Outpost and Red robots
    expect(ref.applyOutpostDamage('red', 100, 103)).toBe(75);
  });

  it('keeps separate Red and Blue rune progress and updates locked blades without rebuilding materials', () => {
    const disposables: Array<{ dispose(): void }> = [];
    const patterns = createEnergyRunePatterns();
    const makeBladeTargets = (team: 0 | 1): ArenaPropLightTarget[] => {
      const list: ArenaPropLightTarget[] = [];
      for (let slot = 0; slot < 5; slot++) {
        for (const role of [1, 14] as const) {
          const geo = new THREE.BoxGeometry(0.1, 0.2, 0.05);
          const mesh = new THREE.Mesh(geo);
          const mat = new THREE.MeshStandardMaterial({ name: `rune_${team}_${slot}_${role}` });
          const target = prepareInteractivePropLightTarget(mesh, mat, role, team, slot, 1, disposables);
          disposables.push(geo, mat);
          list.push(target);
        }
      }
      return list;
    };

    const redTargets = makeBladeTargets(0);
    const blueTargets = makeBladeTargets(1);
    const allTargets = [...redTargets, ...blueTargets];
    const tracker = { baseMaxHp: 10000, outpostMaxHp: 1000 };

    const baseProps: RenderPropState = {
      redBaseOpening: 0,
      blueBaseOpening: 0,
      redBaseHp: 10000,
      blueBaseHp: 10000,
      redOutpostAngleRad: 0,
      blueOutpostAngleRad: 0,
      redOutpostHp: 1000,
      blueOutpostHp: 1000,
      redOutpostOwner: 'red',
      blueOutpostOwner: 'blue',
      powerRuneAngleRad: 0,
      powerRuneLitMask: 0b00101,
      powerRuneLockedMask: 0,
      powerRuneTeam: 'red',
      powerRuneLargeMode: true,
      powerRuneProgress: 2,
      redPowerRuneStage: 1,
      redPowerRuneLitMask: 0b00101, // blades 0 & 2 lit
      redPowerRuneLockedMask: 0,
      redPowerRuneLargeMode: true,
      redPowerRuneProgress: 2,
      bluePowerRuneStage: 1,
      bluePowerRuneLitMask: 0b01010, // blades 1 & 3 lit simultaneously on Blue!
      bluePowerRuneLockedMask: 0,
      bluePowerRuneLargeMode: true,
      bluePowerRuneProgress: 2,
      stationDoorOpenRed: 0,
      stationDoorOpenBlue: 0,
    };

    const getMat = (list: ArenaPropLightTarget[], slot: number, role: 1 | 14) =>
      list.find((t) => t.slot === slot && t.lightRole === role)!.material;
    const pixels = (mat: THREE.MeshStandardMaterial) => (mat.emissiveMap as THREE.DataTexture).image.data as Uint8Array;
    const bindings = allTargets.map(({ material }) => ({
      texture: material.emissiveMap, version: material.version, key: material.customProgramCacheKey(),
    }));
    const update = (props: Partial<RenderPropState>, time = 0.25) => {
      updateArenaPropEmissiveMaterials(allTargets, { ...baseProps, ...props }, time, tracker, patterns);
      allTargets.forEach(({ material }, i) => {
        expect(material.emissiveMap).toBe(bindings[i].texture);
        expect(material.version).toBe(bindings[i].version);
        expect(material.customProgramCacheKey()).toBe(bindings[i].key);
      });
    };
    const redBullseye = getMat(redTargets, 0, 14);
    const redArm = getMat(redTargets, 0, 1);
    const blueArm = getMat(blueTargets, 1, 1);
    update({});
    expect(pixels(redBullseye)).toEqual(patterns.largeBullseye);
    expect(pixels(getMat(redTargets, 2, 14))).toEqual(patterns.largeBullseye);
    expect(pixels(getMat(blueTargets, 1, 14))).toEqual(patterns.largeBullseye);
    expect(pixels(getMat(blueTargets, 3, 14))).toEqual(patterns.largeBullseye);
    expect(pixels(getMat(redTargets, 1, 1))).toEqual(patterns.progressArms[2]);
    expect(getMat(redTargets, 1, 1).emissiveIntensity).toBeGreaterThan(0);
    expect(getMat(redTargets, 1, 14).emissiveIntensity).toBe(0);

    const blueBefore = blueArm.emissiveMap!.version;
    const redBefore = redBullseye.emissiveMap!.version;
    const redPixels = pixels(redBullseye);
    const firstHit = { redPowerRuneLitMask: 4, redPowerRuneLockedMask: 1 };
    update(firstHit);
    expect(redBullseye.emissiveMap!.version).toBe(redBefore + 1);
    expect(pixels(redBullseye)).not.toBe(redPixels);
    expect(pixels(redBullseye)).toEqual(patterns.lockedBullseye);
    expect(pixels(redArm)).toEqual(patterns.lockedLargeArms[2]);
    expect(blueArm.emissiveMap!.version).toBe(blueBefore);
    expect(pixels(getMat(redTargets, 2, 14))).toEqual(patterns.largeBullseye);
    update(firstHit); // A repeated hit on a locked blade has no new pattern to upload.
    expect(redBullseye.emissiveMap!.version).toBe(redBefore + 1);

    update({ ...firstHit, bluePowerRuneProgress: 4 }, 0.35);
    const redFlow = pixels(getMat(redTargets, 2, 1));
    const blueFlow = pixels(blueArm);
    const diff = patterns.spineOffsets.find(i => redFlow[i] !== blueFlow[i])!;
    expect(redFlow[diff]).toBe(Math.round(255 * 0.04));
    expect(blueFlow[diff]).toBe(255);
    expect(pixels(getMat(blueTargets, 0, 1))).toEqual(patterns.progressArms[4]);

    update({ redPowerRuneStage: 0, redPowerRuneLitMask: 0 }); // Blanking and reset
    expect(redTargets.every(t => t.material.emissiveIntensity === 0)).toBe(true);
    update({ redPowerRuneStage: 2, redPowerRuneLockedMask: 31, redPowerRuneLitMask: 0 });
    expect(pixels(redBullseye)).toEqual(patterns.completedBullseye);
    expect(pixels(redArm)).toEqual(patterns.completedArm);
    update({ redPowerRuneLargeMode: false, redPowerRuneLitMask: 1, redPowerRuneProgress: 0 });
    expect(pixels(redBullseye)).toEqual(patterns.smallBullseye);

    for (const d of disposables) d.dispose();
  });
});

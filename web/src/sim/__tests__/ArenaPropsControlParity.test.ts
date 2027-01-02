import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { DEFAULT_RENDER_QUALITY, MatchStage, type ExtendedDirectControlInput } from '@/contracts';
import { AssetManager } from '@/assets';
import { buildMenuOrbitFrame } from '@/app/ArenaViewportController';
import { registerRuntimeCommands } from '@/app/runtime/RuntimeCommandRegistrar';
import {
  PROP_GROUP_CROWN_RED,
  PropAssembly,
} from '@/render/PropAssembly';
import {
  buildPropStatePatch,
  createInitialPropsConsoleState,
  syncPropsConsoleFromSnapshot,
} from '@/ui/arena/console/propsConsoleState';
import { useAppStore } from '@/store';
import {
  computePropLocateCameraPose,
  distanceVec3,
  dotVec3,
  normalizeVec3,
  subVec3,
  vec3,
  WebLocalSession,
  type ArenaPropLocateTarget,
} from '../index';

function idleInput(
  cameraMode: 1 | 2 | 3 | 4 | 5 = 3,
  patch: Partial<ExtendedDirectControlInput> = {},
): ExtendedDirectControlInput {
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
    legStance: 'middle',
    cameraMode,
    freeFlyUp: 0,
    freeFlyFast: false,
    wheelDelta: 0,
    ...patch,
  };
}

function loadRealPropsAssembly(): PropAssembly {
  const xmlPath = path.resolve(
    __dirname,
    '../../../../assets/arenas/rmuc2027_7v7/physics/props.xml',
  );
  return PropAssembly.parseMjcf(fs.readFileSync(xmlPath, 'utf8'));
}

function createMulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('Arena Props 1:1 Native Parity — Locate Camera & All 5 Interactive Props', () => {
  it('moves FreeFly camera (Mode 5) directly to all 5 red/blue prop presets in Z-up space without snapping back on stale polled input', async () => {
    const session = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      autoRunLoop: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 0,
      initialCameraMode: 3,
    });
    await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 0, 3);

    // Expected prop world focus points in MuJoCo Z-up meters (Red-bottom-left [0, 28] x [0, 15])
    const expectedTargetsZUp: Record<ArenaPropLocateTarget, { red: ReturnType<typeof vec3>; blue: ReturnType<typeof vec3> }> = {
      base: { red: vec3(2.45, 7.5, 0.57), blue: vec3(25.55, 7.5, 0.57) },
      station: { red: vec3(1.4, 14.2, 1.1), blue: vec3(26.6, 0.8, 1.1) },
      energy: { red: vec3(13.95, 7.5, 2.18), blue: vec3(14.05, 7.5, 2.18) },
      outpost: { red: vec3(10.92, 3.64, 1.02), blue: vec3(17.08, 11.36, 1.02) },
      core: { red: vec3(13.65, 7.6, 0.7), blue: vec3(14.35, 7.4, 0.7) },
    };

    const props: ArenaPropLocateTarget[] = ['outpost', 'base', 'energy', 'core', 'station'];
    for (const prop of props) {
      for (const team of ['red', 'blue'] as const) {
        // Start each locate from Broadcast Mode 3 (simulating normal spectator / operator workflow)
        session.pushInput(idleInput(3));
        session.stepFrame(0.016);
        expect(session.getLatestRenderFrame().cameraMode).toBe(3);

        const expected = expectedTargetsZUp[prop][team];
        const pose = session.locatePropCamera(prop, team);
        const frameBeforeStep = session.getLatestRenderFrame();

        expect(frameBeforeStep.cameraMode).toBe(5);
        expect(session.getCameraStateMachine().currentMode).toBe(5);

        // Camera forward direction must aim directly at the prop target (> 0.999 cosine alignment!)
        const camFwd = normalizeVec3(subVec3(pose.target, pose.position));
        const toProp = normalizeVec3(subVec3(expected, pose.position));
        expect(dotVec3(camFwd, toProp)).toBeGreaterThan(0.999);
        // Eye is positioned at reasonable close-up inspection distance (0.8m..6.5m) above ground
        const dist = distanceVec3(pose.position, expected);
        expect(dist).toBeGreaterThan(0.8);
        expect(dist).toBeLessThan(6.5);
        expect(pose.position.z).toBeGreaterThanOrEqual(0.45);

        // Stale pre-React-effect Mode 3 input on the next tick MUST NOT snap camera back to Broadcast!
        session.pushInput(idleInput(3));
        session.stepFrame(0.016);
        const frameAfterStale = session.getLatestRenderFrame();
        expect(frameAfterStale.cameraMode).toBe(5);
        expect(distanceVec3(frameAfterStale.mainCamera.position, pose.position)).toBeLessThan(1e-4);

        // Confirm synced Mode 5 input keeps camera locked in place AND releases the stale-mode guard
        session.pushInput(idleInput(5));
        session.stepFrame(0.016);
        const frameAfterSync = session.getLatestRenderFrame();
        expect(frameAfterSync.cameraMode).toBe(5);
        expect(distanceVec3(frameAfterSync.mainCamera.position, pose.position)).toBeLessThan(1e-4);
      }
    }

    // Verify Red vs Blue presets are exact 180-degree Z-axis mirror pairs around arena center (14, 7.5)
    for (const prop of props) {
      const redP = computePropLocateCameraPose('rmuc2027_7v7', prop, 'red');
      const blueP = computePropLocateCameraPose('rmuc2027_7v7', prop, 'blue');
      expect(blueP.eye.x).toBeCloseTo(28 - redP.eye.x, 4);
      expect(blueP.eye.y).toBeCloseTo(15 - redP.eye.y, 4);
      expect(blueP.eye.z).toBeCloseTo(redP.eye.z, 4);
    }

    // Non-7V7 arena locate falls back cleanly to arena center overview
    await session.startArena('rmul2027_3v3', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 0, 3);
    const pose3v3 = session.locatePropCamera('outpost', 'red');
    expect(session.getLatestRenderFrame().cameraMode).toBe(5);
    const fwd3v3 = normalizeVec3(subVec3(pose3v3.target, pose3v3.position));
    const toCenter3v3 = normalizeVec3(subVec3(vec3(6, 4, 0.35), pose3v3.position));
    expect(dotVec3(fwd3v3, toCenter3v3)).toBeGreaterThan(0.999);

    session.dispose();
  });

  it('wires RuntimeCommandRegistrar.locatePropCamera with localized Chinese prop labels and real camera movement', async () => {
    useAppStore.getState().resetStore();
    const session = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      autoRunLoop: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 0,
      initialCameraMode: 3,
    });
    await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 0, 3);

    const assets = new AssetManager({ forceMemory: true });

    registerRuntimeCommands({
      session,
      assets,
      multiplayer: {} as never,
      engineBridge: {
        wakeupLocalEngine: () => {},
        openDesktopDownload: () => {},
        requestControlTakeover: () => {},
        switchRenderBackend: () => {},
        toggleMcuGdb: () => {},
        restartMcuBoard: () => {},
        updateSensorsConfig: () => {},
        sendVt13Input: () => {},
        refreshLogStats: async () => {},
        exportDiagnosticLogs: async () => {},
      } as never,
      registerCustomPackage: () => {},
      switchArenaPreview: async () => {},
      startSoloSession: async () => {},
      joinRoomByCode: async () => {},
    });

    const beforePos = { ...session.getLatestRenderFrame().mainCamera.position };
    useAppStore.getState().commands.locatePropCamera?.('outpost', 'blue');

    const afterPos = session.getLatestRenderFrame().mainCamera.position;
    expect(useAppStore.getState().cameraMode).toBe(5);
    expect(distanceVec3(beforePos, afterPos)).toBeGreaterThan(5.0);
    const toasts = useAppStore.getState().toastNotifications;
    const latestToast = toasts[toasts.length - 1]?.message ?? '';
    expect(latestToast).toContain('蓝方前哨站');
    expect(latestToast).not.toContain('outpost');

    assets.dispose();
    session.dispose();
  });

  it('Outpost: manual stop/angle brakes immediately, programmatic 0 HP decelerates smoothly over ~1.5s, speed/direction/owner/HP persist across stepFrame', async () => {
    const session = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      autoRunLoop: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 0,
    });
    await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 0, 3);

    // 1. Manual stop brakes IMMEDIATELY (zero drift on next stepFrame)
    session.stepFrame(0.2);
    session.applyPropCommand({ type: 'setOutpostSpin', team: 'red', spinDir: 'stop' });
    const stoppedAngle = session.getLatestRenderFrame().props.redOutpostAngleRad;
    expect(session.getLatestRenderFrame().props.redOutpostSpinning).toBe(false);
    expect(session.getLatestRenderFrame().props.redOutpostAngularSpeedRadS).toBe(0);
    expect(session.getArenaPropUiSnapshot().outpost[0].angularSpeedRadS).toBe(0);
    session.stepFrame(0.5);
    expect(session.getLatestRenderFrame().props.redOutpostAngleRad).toBeCloseTo(stoppedAngle, 6);

    // 2. Manual CCW vs CW + custom speed persist across stepFrame
    session.applyPropCommand({ type: 'setOutpostSpeed', team: 'red', speedRadS: 4.0 });
    session.applyPropCommand({ type: 'setOutpostSpin', team: 'red', spinDir: 'ccw' });
    const beforeCcw = session.getLatestRenderFrame().props.redOutpostAngleRad;
    session.stepFrame(0.25);
    const afterCcw = session.getLatestRenderFrame().props.redOutpostAngleRad;
    expect(session.getLatestRenderFrame().props.redOutpostSpinning).toBe(true);
    expect(session.getLatestRenderFrame().props.redOutpostAngularSpeedRadS).toBe(-4);
    expect(afterCcw - beforeCcw).toBeCloseTo(-1.0, 2); // -4.0 rad/s * 0.25s

    // 3. Manual angle drag brakes immediately and stays exact
    session.applyPropCommand({ type: 'setOutpostAngle', team: 'red', angleRad: 1.25 });
    session.stepFrame(0.3);
    expect(session.getLatestRenderFrame().props.redOutpostAngleRad).toBeCloseTo(1.25, 6);

    // 4. Owner LED toggle & HP survive stepFrame without clobbering
    session.applyPropCommand({ type: 'setOutpostOwner', team: 'red', owner: 'blue' });
    session.applyPropCommand({ type: 'setOutpostHp', team: 'red', hp: 640, commit: true });
    session.stepFrame(0.1);
    expect(session.getLatestRenderFrame().props.redOutpostOwner).toBe('blue');
    expect(session.getLatestRenderFrame().props.redOutpostHp).toBe(640);
    expect(session.getLatestMatchSnapshot().redOutpostHp).toBe(640);

    // 5. Programmatic stop (Blue Outpost HP -> 0) decelerates smoothly over ~1.5s (NOT instant zero!)
    session.applyPropCommand({ type: 'setOutpostSpin', team: 'blue', spinDir: 'cw' });
    session.stepFrame(0.1);
    const speedBeforeDestroy = session.getArenaPropUiSnapshot().outpost[1].angularSpeedRadS;
    expect(speedBeforeDestroy).toBeGreaterThan(2.4);

    session.applyPropCommand({ type: 'setOutpostHp', team: 'blue', hp: 0, commit: true });
    session.stepFrame(0.5);
    const speedAtHalfSec = session.getArenaPropUiSnapshot().outpost[1].angularSpeedRadS;
    expect(session.getLatestRenderFrame().props.blueOutpostSpinning).toBe(false);
    expect(session.getLatestRenderFrame().props.blueOutpostAngularSpeedRadS).toBe(speedAtHalfSec);
    expect(speedAtHalfSec).toBeGreaterThan(1.0);
    expect(speedAtHalfSec).toBeLessThan(speedBeforeDestroy);

    session.stepFrame(0.5);
    const speedAtOneSec = session.getArenaPropUiSnapshot().outpost[1].angularSpeedRadS;
    expect(speedAtOneSec).toBeGreaterThan(0.2);
    expect(speedAtOneSec).toBeLessThan(speedAtHalfSec);

    session.stepFrame(0.6); // total 1.6s > 1.5s brake window
    expect(session.getArenaPropUiSnapshot().outpost[1].angularSpeedRadS).toBeCloseTo(0, 5);
    const restAngle = session.getLatestRenderFrame().props.blueOutpostAngleRad;
    session.stepFrame(0.3);
    expect(session.getLatestRenderFrame().props.blueOutpostAngleRad).toBeCloseTo(restAngle, 6);

    // 6. Resetting Red Outpost restores HP=1000, owner='red', spinning=true without resetting Blue!
    session.applyPropCommand({ type: 'resetDevice', device: 'outpost', team: 'red' });
    session.stepFrame(0.1);
    expect(session.getLatestRenderFrame().props.redOutpostHp).toBe(1000);
    expect(session.getLatestRenderFrame().props.redOutpostOwner).toBe('red');
    expect(session.getLatestRenderFrame().props.blueOutpostHp).toBe(0);

    // 7. Referee capture/rebuild of a manually destroyed Outpost syncs BOTH flipped owner AND rebuilt 500 HP!
    session.applyRefereeCommand('skip-to-match');
    session.applyPropCommand({ type: 'setOutpostHp', team: 'red', hp: 0, commit: true });
    expect(session.getLatestRenderFrame().props.redOutpostHp).toBe(0);
    // V1.1.0 Table 5-22 requires a challenger. An empty post stays destroyed.
    for (let i = 0; i < 60; i++) {
      session.stepFrame(0.1);
    }
    expect(session.getLatestRenderFrame().props.redOutpostHp).toBe(0);
    expect(session.getLatestRenderFrame().props.redOutpostOwner).toBe('red');
    session.setRemotePlayerOnline(103, true, 'wheel_leg');
    session.getPhysicsBridge().placeRobotAtSpawn(103, { position: { x: 10.9, y: 3.64, z: 0.35 }, yawRad: 0 });
    for (let i = 0; i < 52; i++) session.stepFrame(0.1);
    expect(session.getLatestRenderFrame().props.redOutpostOwner).toBe('blue');
    expect(session.getLatestRenderFrame().props.redOutpostHp).toBe(500);

    session.dispose();
  });

  it('Base: immediate opening slider, ~2.0s smooth open/close toggle, crown offset -> PropAssembly, HP commit & reset', async () => {
    const assembly = loadRealPropsAssembly();
    const session = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      autoRunLoop: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 0,
    });
    await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 0, 3);

    // 1. Manual opening slider updates immediately and survives stepFrame (never reset to 0 by referee!)
    session.applyPropCommand({ type: 'setBaseOpening', team: 'red', opening: 0.65 });
    session.applyPropCommand({ type: 'setBaseCrownOffsetMm', team: 'red', offsetMm: 160 });
    session.applyPropCommand({ type: 'setBaseHp', team: 'red', hp: 4200, commit: true });
    session.stepFrame(0.2);
    const propsRed = session.getLatestRenderFrame().props;
    expect(propsRed.redBaseOpening).toBeCloseTo(0.65, 4);
    expect(propsRed.redBaseCrownOffsetMm).toBe(160);
    expect(propsRed.redBaseHp).toBe(4200);
    expect(session.getLatestMatchSnapshot().redBaseHp).toBe(4200);

    // Verify PropAssembly physically slides Red crown (group_22) -0.16m in Z_three (+Y_mj)
    const mats = assembly.evaluateTransforms(propsRed);
    const crownPos = new THREE.Vector3().setFromMatrixPosition(mats[PROP_GROUP_CROWN_RED]);
    expect(crownPos.z).toBeCloseTo(-0.16, 4);

    // 2. Smooth open/close animation (~2.0s full travel at 0.5/s)
    session.applyPropCommand({ type: 'setBaseOpenSmooth', team: 'blue', open: true });
    expect(session.getLatestRenderFrame().props.blueBaseOpening).toBeCloseTo(0, 4);
    for (let i = 0; i < 10; i++) session.stepFrame(0.1); // 1.0s
    expect(session.getLatestRenderFrame().props.blueBaseOpening).toBeCloseTo(0.5, 2);
    for (let i = 0; i < 11; i++) session.stepFrame(0.1); // 2.1s
    expect(session.getLatestRenderFrame().props.blueBaseOpening).toBeCloseTo(1.0, 4);

    session.applyPropCommand({ type: 'setBaseOpenSmooth', team: 'blue', open: false });
    for (let i = 0; i < 22; i++) session.stepFrame(0.1);
    expect(session.getLatestRenderFrame().props.blueBaseOpening).toBeCloseTo(0.0, 4);

    // 3. Reset Red Base restores 10000 HP, 0% open, 0mm offset
    session.applyPropCommand({ type: 'resetDevice', device: 'base', team: 'red' });
    session.stepFrame(0.05);
    expect(session.getLatestRenderFrame().props.redBaseHp).toBe(10000);
    expect(session.getLatestRenderFrame().props.redBaseOpening).toBe(0);
    expect(session.getLatestRenderFrame().props.redBaseCrownOffsetMm).toBe(0);

    session.dispose();
  });

  it('Energy Rune: standby dark when idle, constant vs sinusoidal rotation, Step 1/5..5/5 -> reset, and mid-way Auto Finish', async () => {
    const session = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      autoRunLoop: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 0,
      rng: createMulberry32(42),
    });
    await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 0, 3);

    // 1. Standby dark on boot
    const initProps = session.getLatestRenderFrame().props;
    expect(initProps.powerRuneTeam).toBe('none');
    expect(initProps.powerRuneLitMask).toBe(0);
    expect(initProps.powerRuneLockedMask).toBe(0);

    // 2. Small constant speed (pi/3 rad/s) vs Stop vs Large sinusoidal speed
    session.applyPropCommand({ type: 'setEnergySpec', team: 'red', isLarge: false });
    session.applyPropCommand({ type: 'setEnergyMotion', team: 'red', spinDir: 'cw' });
    const a0 = session.getLatestRenderFrame().props.powerRuneAngleRad;
    session.stepFrame(0.3);
    const a1 = session.getLatestRenderFrame().props.powerRuneAngleRad;
    session.stepFrame(0.3);
    const a2 = session.getLatestRenderFrame().props.powerRuneAngleRad;
    const dSmall1 = a1 - a0;
    const dSmall2 = a2 - a1;
    expect(Math.abs(dSmall1)).toBeCloseTo((Math.PI / 3) * 0.3, 3);
    expect(dSmall2).toBeCloseTo(dSmall1, 4); // Strictly constant angular velocity

    // Stop freezes rotation completely
    session.applyPropCommand({ type: 'setEnergyMotion', team: 'red', spinDir: 'stop' });
    session.stepFrame(0.3);
    expect(session.getLatestRenderFrame().props.powerRuneAngleRad).toBeCloseTo(a2, 6);

    // Large sinusoidal speed varies across time intervals
    session.applyPropCommand({ type: 'setEnergySpec', team: 'red', isLarge: true });
    session.applyPropCommand({ type: 'setEnergyMotion', team: 'red', spinDir: 'cw' });
    const b0 = session.getLatestRenderFrame().props.powerRuneAngleRad;
    session.stepFrame(0.4);
    const b1 = session.getLatestRenderFrame().props.powerRuneAngleRad;
    session.stepFrame(0.4);
    const b2 = session.getLatestRenderFrame().props.powerRuneAngleRad;
    expect(Math.abs((b2 - b1) - (b1 - b0))).toBeGreaterThan(0.05);

    // 3. Manual Step mode: 1/5 -> 2/5 -> 3/5 -> 4/5 -> 5/5 (all locked) -> click 6th time resets dark!
    session.applyPropCommand({ type: 'energyStep', team: 'red', isLarge: false });
    expect(session.getLatestRenderFrame().props.powerRuneTeam).toBe('red');
    expect(session.getLatestRenderFrame().props.powerRuneLockedMask).toBe(0);
    expect(session.getLatestRenderFrame().props.powerRuneLitMask).toBeGreaterThan(0);
    expect(session.getArenaPropUiSnapshot().energy[0].stepCurrent).toBe(1);

    for (let step = 1; step <= 4; step++) {
      session.applyPropCommand({ type: 'energyStep', team: 'red', isLarge: false });
      const snap = session.getArenaPropUiSnapshot().energy[0];
      expect(snap.progress).toBe(step);
      expect(snap.stepCurrent).toBe(step + 1);
    }
    // 5th hit completes all 5 blades (`0x1f`) and awaits Reset click
    session.applyPropCommand({ type: 'energyStep', team: 'red', isLarge: false });
    expect(session.getLatestRenderFrame().props.powerRuneLockedMask).toBe(0x1f);
    expect(session.getArenaPropUiSnapshot().energy[0].awaitingResetStep).toBe(true);

    // Reset click returns Energy Rune to standby dark!
    session.applyPropCommand({ type: 'energyStep', team: 'red', isLarge: false });
    expect(session.getLatestRenderFrame().props.powerRuneTeam).toBe('none');
    expect(session.getLatestRenderFrame().props.powerRuneLitMask).toBe(0);
    expect(session.getLatestRenderFrame().props.powerRuneLockedMask).toBe(0);

    // 4. Auto-finish mid-way from step 2/5 on Blue side
    session.applyPropCommand({ type: 'energyStep', team: 'blue', isLarge: true });
    session.applyPropCommand({ type: 'energyStep', team: 'blue', isLarge: true });
    expect(session.getLatestRenderFrame().props.powerRuneTeam).toBe('blue');
    expect(session.getLatestRenderFrame().props.powerRuneLargeMode).toBe(true);
    session.applyPropCommand({ type: 'energyAuto', team: 'blue', isLarge: true });
    for (let i = 0; i < 45; i++) session.stepFrame(0.1);
    expect(session.getLatestRenderFrame().props.powerRuneLockedMask).toBe(0x1f);

    session.dispose();
  });

  it('Tech Core: true random legal poses across runs (Lv.1..Lv.4), Step/Auto demo, live 6-DOF IK & 9-joint overrides, and reset', async () => {
    const assembly = loadRealPropsAssembly();
    const session = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      autoRunLoop: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 0,
      rng: createMulberry32(2027),
    });
    await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 0, 3);

    // 1. Rest state has zero joints (outer 36-slot ring dark)
    expect(session.getLatestRenderFrame().props.redCoreTurnDeg).toBe(0);
    expect(session.getLatestRenderFrame().props.redCoreJoints?.lift).toBe(0);

    // 2. True random legal demo pose sampling: two consecutive Lv.3 demos produce distinct legal poses!
    session.applyPropCommand({ type: 'coreStep', team: 'red', difficulty: 2 }); // Lv.3
    for (let i = 0; i < 20; i++) session.stepFrame(0.1); // reach step 1 pause (t=1.8s)
    const run1Snap = session.getArenaPropUiSnapshot().core[0];
    expect(session.getLatestRenderFrame().props.redCorePose).toEqual(run1Snap.pose);
    expect(session.getLatestRenderFrame().props.redCoreColor).toEqual([4, 1, 1]);
    expect(session.getLatestRenderFrame().props.blueCoreColor).toEqual([0, 1, 1]);
    expect(run1Snap.inStepMode).toBe(true);
    expect(run1Snap.canStep).toBe(true);
    expect(run1Snap.residualMm).toBeLessThan(0.1);
    expect(Math.abs(run1Snap.turnDeg) + Math.abs(run1Snap.shoulderDeg) + Math.abs(run1Snap.elbowDeg)).toBeGreaterThan(5);
    const run1Pose = [...run1Snap.pose];

    // Resume Auto mid-way finishes demo cleanly back to rest
    session.applyPropCommand({ type: 'coreAuto', team: 'red' });
    for (let i = 0; i < 120; i++) session.stepFrame(0.1);
    expect(session.getArenaPropUiSnapshot().core[0].level).toBe(0);
    expect(session.getLatestRenderFrame().props.redCoreTurnDeg).toBeCloseTo(0, 4);

    // Second Lv.3 demo samples a FRESH random pose!
    session.applyPropCommand({ type: 'coreStep', team: 'red', difficulty: 2 });
    for (let i = 0; i < 20; i++) session.stepFrame(0.1);
    const run2Pose = [...session.getArenaPropUiSnapshot().core[0].pose];
    const poseDiff = run1Pose.reduce((acc, v, idx) => acc + Math.abs(v - run2Pose[idx]), 0);
    expect(poseDiff).toBeGreaterThan(10);

    // Reset Red Core -> back to zero rest
    session.applyPropCommand({ type: 'resetDevice', device: 'core', team: 'red' });
    expect(session.getLatestRenderFrame().props.redCoreTurnDeg).toBe(0);

    // 3. Lv.4 cooperative demo activates BOTH Red and Blue arms with legal collision-free poses
    session.applyPropCommand({ type: 'coreStep', team: 'red', difficulty: 3 });
    for (let i = 0; i < 20; i++) session.stepFrame(0.1);
    const lv4Snap = session.getArenaPropUiSnapshot();
    expect(lv4Snap.core[0].level).toBe(4);
    expect(lv4Snap.core[1].level).toBe(4);
    expect(lv4Snap.core[0].residualMm).toBeLessThan(0.1);
    expect(lv4Snap.core[1].residualMm).toBeLessThan(0.1);
    session.applyPropCommand({ type: 'resetDevice', device: 'core', team: 'red' });
    expect(session.getArenaPropUiSnapshot().core[1].level).toBe(0);

    // 4. Live 6-DOF Cartesian IK slider & direct 9-joint override survive stepFrame & animate PropAssembly
    const restMats = assembly.evaluateTransforms(session.getLatestRenderFrame().props);
    session.applyPropCommand({ type: 'setCorePose', team: 'red', index: 0, value: -80 });
    session.stepFrame(0.05);
    const ikProps = session.getLatestRenderFrame().props;
    expect(Math.abs(ikProps.redCoreTurnDeg ?? 0) + Math.abs(ikProps.redCoreJoints?.shoulder ?? 0)).toBeGreaterThan(2);
    const ikMats = assembly.evaluateTransforms(ikProps);
    expect(ikMats[10].equals(restMats[10])).toBe(false);

    session.applyPropCommand({
      type: 'setCoreJoints',
      team: 'blue',
      turnDeg: 28,
      joints: { shoulder: -15, elbow: 30, wrist: 12, yaw: -18, spin: 40, roll: 25, lift: 80, pitch: 55 },
    });
    session.stepFrame(0.1);
    const directProps = session.getLatestRenderFrame().props;
    expect(directProps.blueCoreTurnDeg).toBe(28);
    expect(directProps.blueCoreJoints).toEqual({
      shoulder: -15,
      elbow: 30,
      wrist: 12,
      yaw: -18,
      spin: 40,
      roll: 25,
      lift: 80,
      pitch: 55,
    });

    session.dispose();
  });

  it('Tech Core RenderPropState exports stage/level/targetDeg across Lv.1–Lv.4 and updates stage 6 <-> 7 immediately on setCoreJoints({ roll })', async () => {
    const session = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      autoRunLoop: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 0,
      rng: createMulberry32(3),
    });
    await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 0, 3);

    // Rest state exports stage 0, level 0, default targetDeg 45
    const restProps = session.getLatestRenderFrame().props;
    expect(restProps.redCoreStage).toBe(0);
    expect(restProps.blueCoreStage).toBe(0);
    expect(restProps.redCoreLevel).toBe(0);
    expect(restProps.blueCoreLevel).toBe(0);
    expect(restProps.redCoreTargetDeg).toBe(45);
    expect(restProps.blueCoreTargetDeg).toBe(45);

    const advanceSec = (sec: number) => {
      const steps = Math.round(sec * 20);
      for (let i = 0; i < steps; i++) session.stepFrame(0.05);
    };

    // Lv.1 (difficulty 0): stages 1 -> 2 -> 3 -> 8 -> 0 (confirm = 4.0s, done = 7.2s)
    session.applyPropCommand({ type: 'coreAuto', team: 'red', difficulty: 0 });
    expect(session.getLatestRenderFrame().props.redCoreLevel).toBe(1);
    expect(session.getLatestRenderFrame().props.redCoreStage).toBe(1);
    expect(session.getLatestRenderFrame().props.blueCoreLevel).toBe(0);
    expect(session.getLatestRenderFrame().props.blueCoreStage).toBe(0);

    advanceSec(2.2); // t = 2.2s
    expect(session.getLatestRenderFrame().props.redCoreStage).toBe(2);
    advanceSec(1.4); // t = 3.6s
    expect(session.getLatestRenderFrame().props.redCoreStage).toBe(3);
    advanceSec(0.6); // t = 4.2s
    expect(session.getLatestRenderFrame().props.redCoreStage).toBe(8);
    advanceSec(3.5); // t = 7.7s -> reset
    expect(session.getLatestRenderFrame().props.redCoreLevel).toBe(0);
    expect(session.getLatestRenderFrame().props.redCoreStage).toBe(0);

    // Lv.2 (difficulty 1): stages 1 -> 2 -> 3 -> 4 -> 8 -> 0 (confirm = 5.2s, done = 8.4s)
    session.applyPropCommand({ type: 'coreAuto', team: 'red', difficulty: 1 });
    expect(session.getLatestRenderFrame().props.redCoreLevel).toBe(2);
    expect(session.getLatestRenderFrame().props.redCoreStage).toBe(1);
    advanceSec(2.2); // t = 2.2s
    expect(session.getLatestRenderFrame().props.redCoreStage).toBe(2);
    advanceSec(1.8); // t = 4.0s (lifting)
    expect(session.getLatestRenderFrame().props.redCoreStage).toBe(3);
    advanceSec(0.9); // t = 4.9s (lifted, Lv.2 confirm wait)
    expect(session.getLatestRenderFrame().props.redCoreStage).toBe(4);
    advanceSec(0.6); // t = 5.5s
    expect(session.getLatestRenderFrame().props.redCoreStage).toBe(8);
    advanceSec(3.5); // t = 9.0s -> reset
    expect(session.getLatestRenderFrame().props.redCoreLevel).toBe(0);
    expect(session.getLatestRenderFrame().props.redCoreStage).toBe(0);

    // Lv.3 (difficulty 2): full 5-step walkthrough + instant stage 6 <-> 7 on setCoreJoints({ roll })
    session.applyPropCommand({ type: 'coreStep', team: 'red', difficulty: 2 });
    const lv3Init = session.getLatestRenderFrame().props;
    expect(lv3Init.redCoreLevel).toBe(3);
    expect(lv3Init.redCoreStage).toBe(1);
    expect(lv3Init.redCoreTargetDeg).toBe(session.getArenaPropUiSnapshot().core[0].targetDeg);

    advanceSec(2.0); // paused at t = 1.8s -> stage 2
    expect(session.getLatestRenderFrame().props.redCoreStage).toBe(2);

    session.applyPropCommand({ type: 'coreStep', team: 'red' }); // pauseAt = 3.4s
    advanceSec(2.0);
    expect(session.getLatestRenderFrame().props.redCoreStage).toBe(3);

    session.applyPropCommand({ type: 'coreStep', team: 'red' }); // pauseAt = 4.6s
    advanceSec(1.5);
    expect(session.getLatestRenderFrame().props.redCoreStage).toBe(4);

    session.applyPropCommand({ type: 'coreStep', team: 'red' }); // pauseAt = 5.95s
    advanceSec(1.5);
    expect(session.getLatestRenderFrame().props.redCoreStage).toBe(5);

    // Set deterministic target 45° and step into Step 5 (pauseAt = 7.3s)
    session.applyPropCommand({ type: 'setCoreTarget', team: 'red', targetDeg: 45 });
    expect(session.getLatestRenderFrame().props.redCoreTargetDeg).toBe(45);
    session.applyPropCommand({ type: 'coreStep', team: 'red' });
    advanceSec(0.6); // t = 6.55s: mid-roll aligning -> stage 6
    expect(session.getLatestRenderFrame().props.redCoreStage).toBe(6);
    advanceSec(1.0); // t = 7.3s: aligned -> stage 7
    expect(session.getLatestRenderFrame().props.redCoreStage).toBe(7);

    // Instant stage 7 -> 6 -> 7 via setCoreJoints({ roll }) WITHOUT calling stepFrame!
    session.applyPropCommand({ type: 'setCoreJoints', team: 'red', joints: { roll: 20 } });
    expect(session.getLatestRenderFrame().props.redCoreStage).toBe(6);
    session.applyPropCommand({ type: 'setCoreJoints', team: 'red', joints: { roll: 45 } });
    expect(session.getLatestRenderFrame().props.redCoreStage).toBe(7);

    // Patch redCoreTargetDeg via applyPropOverride -> dispatches setCoreTarget & updates stage immediately
    session.applyPropOverride({ redCoreTargetDeg: -25 });
    expect(session.getLatestRenderFrame().props.redCoreTargetDeg).toBe(-25);
    expect(session.getLatestRenderFrame().props.redCoreStage).toBe(6);
    session.applyPropCommand({ type: 'setCoreJoints', team: 'red', joints: { roll: -25 } });
    expect(session.getLatestRenderFrame().props.redCoreStage).toBe(7);

    // Sync propsConsoleState -> buildPropStatePatch preserves Tech Core stage/level/targetDeg
    const syncedConsole = syncPropsConsoleFromSnapshot(
      createInitialPropsConsoleState(),
      session.getArenaPropUiSnapshot(),
    );
    const consolePatch = buildPropStatePatch(syncedConsole);
    expect(consolePatch.redCoreStage).toBe(7);
    expect(consolePatch.redCoreLevel).toBe(3);
    expect(consolePatch.redCoreTargetDeg).toBe(-25);

    // Final step -> stage 8 -> resets back to idle
    session.applyPropCommand({ type: 'coreStep', team: 'red' });
    advanceSec(0.2);
    expect(session.getLatestRenderFrame().props.redCoreStage).toBe(8);
    advanceSec(3.5);
    expect(session.getLatestRenderFrame().props.redCoreLevel).toBe(0);
    expect(session.getLatestRenderFrame().props.redCoreStage).toBe(0);

    // Lv.4 (difficulty 3): cooperative Red & Blue export independent targets and stages
    session.applyPropCommand({ type: 'coreAuto', team: 'red', difficulty: 3 });
    const lv4Start = session.getLatestRenderFrame().props;
    const lv4Snap = session.getArenaPropUiSnapshot();
    expect(lv4Start.redCoreLevel).toBe(4);
    expect(lv4Start.blueCoreLevel).toBe(4);
    expect(lv4Start.redCoreStage).toBe(1);
    expect(lv4Start.blueCoreStage).toBe(1);
    expect(lv4Start.redCoreTargetDeg).toBe(lv4Snap.core[0].targetDeg);
    expect(lv4Start.blueCoreTargetDeg).toBe(lv4Snap.core[1].targetDeg);

    advanceSec(7.4); // both aligned at stage 7
    expect(session.getLatestRenderFrame().props.redCoreStage).toBe(7);
    expect(session.getLatestRenderFrame().props.blueCoreStage).toBe(7);

    // Perturb ONLY Red roll -> Red flips to stage 6 while Blue remains stage 7!
    const redTgt = session.getLatestRenderFrame().props.redCoreTargetDeg ?? 45;
    session.applyPropCommand({
      type: 'setCoreJoints',
      team: 'red',
      joints: { roll: redTgt === 0 ? 30 : 0 },
    });
    expect(session.getLatestRenderFrame().props.redCoreStage).toBe(6);
    expect(session.getLatestRenderFrame().props.blueCoreStage).toBe(7);

    session.dispose();
  });

  it.each(['red', 'blue'] as const)('always plans both level 4 arms for %s even after a stalled sampler', async (team) => {
    const session = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      autoRunLoop: false,
      rng: () => 0.5,
    });
    try {
      await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 0, 3);
      session.applyPropCommand({ type: 'coreAuto', team, difficulty: 3 });
      for (const arm of session.getArenaPropUiSnapshot().core) {
        expect(arm.level).toBe(4);
        expect(arm.stage).toBe(1);
        expect(arm.residualMm).toBeLessThan(0.1);
      }
    } finally {
      session.dispose();
    }
  });

  it('Dart Station: defaults 0% closed on boot/reset/match start, manual & smooth ~2.0s door, test dart launch without clobbering unrelated props', async () => {
    const assembly = loadRealPropsAssembly();
    const session = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      autoRunLoop: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 0,
    });
    await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 0, 3);

    // 1. Default 0% closed on boot
    expect(session.getLatestRenderFrame().props.stationDoorOpenRed).toBe(0);
    expect(session.getLatestRenderFrame().props.stationDoorOpenBlue).toBe(0);

    // 2. Manual slider persists across stepFrame & slides PropAssembly group_20 cleanly,
    //    WITHOUT touching Power Rune (must stay dark!) or Base/Outpost!
    session.applyPropCommand({ type: 'setStationDoor', team: 'red', door: 0.75 });
    session.stepFrame(0.1);
    const propsManual = session.getLatestRenderFrame().props;
    expect(propsManual.stationDoorOpenRed).toBeCloseTo(0.75, 4);
    expect(propsManual.powerRuneTeam).toBe('none');
    expect(propsManual.powerRuneLitMask).toBe(0);

    const doorPos = new THREE.Vector3().setFromMatrixPosition(
      assembly.evaluateTransforms(propsManual)[20],
    );
    expect(doorPos.y).toBeCloseTo(-1.08 * (1 - 0.75), 2);

    // 3. Smooth toggle animates Blue door over ~2.0s
    session.applyPropCommand({ type: 'setStationDoorSmooth', team: 'blue', open: true });
    for (let i = 0; i < 10; i++) session.stepFrame(0.1);
    expect(session.getLatestRenderFrame().props.stationDoorOpenBlue).toBeCloseTo(0.5, 2);
    for (let i = 0; i < 11; i++) session.stepFrame(0.1);
    expect(session.getLatestRenderFrame().props.stationDoorOpenBlue).toBeCloseTo(1.0, 4);

    // 4. Match start (`skip-to-match`) & `reset_match` strictly close dart doors to 0%!
    session.applyRefereeCommand('skip-to-match');
    expect(session.getLatestRenderFrame().props.stationDoorOpenRed).toBe(0);
    expect(session.getLatestRenderFrame().props.stationDoorOpenBlue).toBe(0);

    // 5. Test dart launch opens Red door smoothly AND deducts 250 HP from Blue Outpost on BOTH MatchSnapshot & RenderPropState!
    session.applyRefereeCommand('reset_match');
    session.launchDartTest('red', 'outpost');
    expect(session.getLatestMatchSnapshot().blueOutpostHp).toBe(750);
    expect(session.getLatestRenderFrame().props.blueOutpostHp).toBe(750);
    for (let i = 0; i < 10; i++) session.stepFrame(0.1);
    expect(session.getLatestRenderFrame().props.stationDoorOpenRed).toBeCloseTo(0.5, 2);
    expect(session.getLatestRenderFrame().props.blueOutpostHp).toBe(750);

    // 6. Reset Red Station closes Red door to 0%
    session.applyPropCommand({ type: 'resetDevice', device: 'station', team: 'red' });
    expect(session.getLatestRenderFrame().props.stationDoorOpenRed).toBe(0);

    session.dispose();
  });

  it('keeps the complete rendered prop snapshot stable when the three rotors have stopped', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false, allowKinematicFallback: true, autoRunLoop: false });
    try {
      await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 0, 3);
      session.stepFrame(0.1);
      session.applyPropCommand({ type: 'setOutpostSpin', team: 'red', spinDir: 'stop' });
      session.applyPropCommand({ type: 'setOutpostSpin', team: 'blue', spinDir: 'stop' });
      session.applyPropCommand({ type: 'setEnergyMotion', team: 'red', spinDir: 'stop' });
      session.applyPropCommand({ type: 'setStationDoor', team: 'red', door: 0.7 });
      session.applyPropCommand({ type: 'setBaseOpening', team: 'blue', opening: 1 });
      session.applyPropCommand({ type: 'setCoreJoints', team: 'blue', turnDeg: 25, joints: { lift: 64 } });
      const stopped = session.getLatestRenderFrame().props;
      expect(stopped.powerRuneDirection).toBe(0);
      for (let i = 0; i < 30; i++) session.stepFrame(0.1);
      expect(session.getLatestRenderFrame().props).toEqual(stopped);
      session.applyPropCommand({ type: 'setOutpostSpin', team: 'blue', spinDir: 'cw' });
      expect(session.getLatestRenderFrame().props.blueOutpostSpinning).toBe(true);
      expect(session.getLatestRenderFrame().props.blueOutpostAngularSpeedRadS).toBeCloseTo(0.8 * Math.PI);
    } finally {
      session.dispose();
    }
  });

  it('Power Rune spins continuously at pi/3 rad/s on 7V7 menu orbit and in-arena standby/match without activation snap, and freezes during Paused/Settlement', async () => {
    const TWO_PI = Math.PI * 2;
    const shortestAngularDelta = (next: number, prev: number) => {
      let diff = ((next - prev) % TWO_PI + TWO_PI) % TWO_PI;
      if (diff > Math.PI) diff -= TWO_PI;
      return diff;
    };

    // 1. Homepage 7V7 orbit frame rotates Power Rune at pi/3 rad/s (10 RPM) & Outpost at 0.8*pi rad/s
    const orbit0 = buildMenuOrbitFrame('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 0, 1000, DEFAULT_RENDER_QUALITY);
    const orbit1 = buildMenuOrbitFrame('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 1.5, 2500, DEFAULT_RENDER_QUALITY);
    const orbit2 = buildMenuOrbitFrame('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 3.0, 4000, DEFAULT_RENDER_QUALITY);

    expect(orbit0.props.powerRuneTeam).toBe('none');
    expect(orbit0.props.powerRuneLitMask).toBe(0);
    expect(orbit1.props.powerRuneTeam).toBe('none');
    expect(orbit1.props.powerRuneLitMask).toBe(0);
    expect(orbit1.props.powerRuneAngleRad - orbit0.props.powerRuneAngleRad).toBeCloseTo(
      (Math.PI / 3) * 1.5,
      5,
    );
    expect(orbit2.props.powerRuneAngleRad - orbit1.props.powerRuneAngleRad).toBeCloseTo(
      (Math.PI / 3) * 1.5,
      5,
    );
    expect(orbit1.props.redOutpostAngleRad - orbit0.props.redOutpostAngleRad).toBeCloseTo(
      0.8 * Math.PI * 1.5,
      5,
    );
    expect(orbit1.props.blueOutpostAngleRad - orbit0.props.blueOutpostAngleRad).toBeCloseTo(
      0.8 * Math.PI * 1.5,
      5,
    );

    // 2. In-arena WebLocalSession spins continuously at pi/3 rad/s during standby & match without snapping on activation
    const session = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      autoRunLoop: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 3,
      rng: createMulberry32(42),
    });
    await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3, 1);

    // Standby (NotStarted): spins at pi/3 rad/s
    expect(session.getLatestMatchSnapshot().stage).toBe(MatchStage.NotStarted);
    const s0 = session.getLatestRenderFrame().props.powerRuneAngleRad;
    session.stepFrame(0.3);
    const s1 = session.getLatestRenderFrame().props.powerRuneAngleRad;
    const standbyDelta = shortestAngularDelta(s1, s0);
    expect(Math.abs(standbyDelta)).toBeCloseTo((Math.PI / 3) * 0.3, 3);
    const spinSign = Math.sign(standbyDelta);
    expect(spinSign).not.toBe(0);

    // Match start (InProgress): continues spinning at pi/3 rad/s
    session.applyRefereeCommand('skip-to-match');
    expect(session.getLatestMatchSnapshot().stage).toBe(MatchStage.InProgress);
    const m0 = session.getLatestRenderFrame().props.powerRuneAngleRad;
    session.stepFrame(0.3);
    const m1 = session.getLatestRenderFrame().props.powerRuneAngleRad;
    expect(Math.abs(shortestAngularDelta(m1, m0))).toBeCloseTo((Math.PI / 3) * 0.3, 3);

    // Trigger small Power Rune activation -> NO angle snap, keeps same direction & speed
    const preTriggerAngle = session.getLatestRenderFrame().props.powerRuneAngleRad;
    const preTriggerSign = Math.sign(shortestAngularDelta(m1, m0));
    session.applyRefereeCommand('trigger-rune', 3);
    const postTriggerAngle = session.getLatestRenderFrame().props.powerRuneAngleRad;
    expect(Math.abs(shortestAngularDelta(postTriggerAngle, preTriggerAngle))).toBeLessThan(1e-4);
    expect(session.getLatestRenderFrame().props.powerRuneTeam).toBe('red');
    expect(session.getLatestRenderFrame().props.powerRuneLitMask).toBeGreaterThan(0);
    session.stepFrame(0.3);
    const postStepAngle = session.getLatestRenderFrame().props.powerRuneAngleRad;
    const postActDelta = shortestAngularDelta(postStepAngle, postTriggerAngle);
    expect(Math.abs(postActDelta)).toBeCloseTo((Math.PI / 3) * 0.3, 3);
    expect(Math.sign(postActDelta)).toBe(preTriggerSign);

    // Paused: freezes Power Rune rotation completely
    session.applyRefereeCommand('pause');
    expect(session.getLatestMatchSnapshot().stage).toBe(MatchStage.Paused);
    const pausedAngle = session.getLatestRenderFrame().props.powerRuneAngleRad;
    session.stepFrame(0.5);
    expect(session.getLatestRenderFrame().props.powerRuneAngleRad).toBeCloseTo(pausedAngle, 6);

    // Resume then Settlement: freezes Power Rune rotation completely in Settlement
    session.applyRefereeCommand('resume');
    session.applyRefereeCommand('abort', undefined, 1);
    expect(session.getLatestMatchSnapshot().stage).toBe(MatchStage.Settlement);
    const settledAngle = session.getLatestRenderFrame().props.powerRuneAngleRad;
    session.stepFrame(0.5);
    expect(session.getLatestRenderFrame().props.powerRuneAngleRad).toBeCloseTo(settledAngle, 6);

    session.dispose();
  });
});

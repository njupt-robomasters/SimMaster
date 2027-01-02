/** @vitest-environment jsdom */
import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { zipSync } from 'fflate';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExtendedDirectControlInput } from '@/contracts';
import { ARMOR_HIT_AREA } from '@/contracts/Armor';
import {
  decodeEnvelope,
  encodeEnvelope,
  FieldDevice,
  FieldOperation,
} from '@/net/ProtoCodec';
import { buildMatchTickFromSnapshot } from '@/net/sync/buildMatchTick';
import { MonotonicFrameClock } from '@/render/RenderFrameEncoder';
import { PropRangeNumberRow } from '@/ui/arena/console/PropControlRows';
import { WebSimpleAutoAim, willBallisticShotHit } from '../autoaim/WebSimpleAutoAim';
import { computeRobotMountPosesWorld } from '../camera/robotMounts';
import { McuHilControlProvider } from '../control/McuHilControlProvider';
import { DEG_TO_RAD, quatFromAxisAngle, subVec3, vec3 } from '../math3d';
import { KinematicFallbackWorld } from '../physics/KinematicFallbackWorld';
import { composeCombinedSceneXml } from '../physics/mujocoSceneComposer';
import { bindRobotModelMetadata } from '../physics/mujocoModelBindings';
import { DEFAULT_WHEEL_FRICTION, type WorkerLoadSceneRequest } from '../physics/mujocoWorkerTypes';
import { PhysicsBridge } from '../physics/PhysicsBridge';
import { ChassisEnergy2027 } from '../referee/ChassisEnergy2027';
import {
  CUSTOM_OVERRIDE_POWER_LIMIT,
  MATCH_STAGE,
  RefereeEngine2027,
} from '../referee/RefereeEngine2027';
import { RefereeBuffKind, RefereeBuffSource, REMOTE_42MM_AMMO_AMOUNT, REMOTE_AMMO_AMOUNT } from '../referee/RuleSet2027';
import { RobotManifestRegistry } from '../RobotManifestRegistry';
import { loadRobotZipPackageSync } from '../RobotZipLoader';
import { buildBodyFiles, buildMinimalValidGlb, utf8 } from '../robotZip/__tests__/fixtures';
import { ArenaPropController, arenaPropCommandToProto } from '../ArenaPropController';
import { DEFAULT_ROBOT_PARAMETERS, type CombatTarget, type PhysicsRobotState } from '../index';
import { EMPTY_DIRECT_INPUT } from '../sessionFrameAssembler';
import { WebLocalSession } from '../WebLocalSession';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('Issue #104 Regressions', () => {
  let root: Root | null = null;
  let host: HTMLDivElement | null = null;

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    if (host) {
      host.remove();
      host = null;
    }
  });

  it('keeps RenderFrameState.timestampMs strictly on monotonic worldMs (zero 57-year Date.now() jumps) and guards render clocks', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    try {
      await session.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 3);
      expect(session.getLatestRenderFrame().timestampMs).toBe(0);
      session.stepFrame(0.05);
      const tAfterStep = session.getLatestRenderFrame().timestampMs;
      expect(tAfterStep).toBe(50);

      // Operations that trigger refreshRender() / publish() without explicit timeMs must stay on worldMs
      session.applyRefereeCommand('add-gold', 1, 50);
      expect(session.getLatestRenderFrame().timestampMs).toBe(tAfterStep);
      session.applyPropCommand({ type: 'setBaseOpening', team: 'red', opening: 0.4 });
      expect(session.getLatestRenderFrame().timestampMs).toBe(tAfterStep);
      session.locatePropCamera('outpost', 'red');
      expect(session.getLatestRenderFrame().timestampMs).toBe(tAfterStep);
      expect(session.getLatestRenderFrame().timestampMs).toBeLessThan(10_000);
    } finally {
      session.dispose();
    }

    const clock = new MonotonicFrameClock();
    expect(clock.normalize(0)).toBe(0);
    expect(clock.normalize(16)).toBe(16);
    // Rejects backward jump and 57-year Unix epoch spike
    expect(clock.normalize(4)).toBe(16);
    expect(clock.normalize(Date.now())).toBe(16);
    expect(clock.normalize(32)).toBe(32);
    clock.reset();
    expect(clock.normalize(0)).toBe(0);
  });

  it('splits custom overrides per field and settles 65535 W as a real numeric ceiling (not unlimited)', () => {
    const ref = new RefereeEngine2027('rmuc2027_7v7');
    ref.setRobotOnline(3, true);
    ref.setRobotOnline(103, true);
    ref.skipToStage(MATCH_STAGE.InProgress);

    // Override ONLY power limit to 65535 W
    ref.applyCommand('set_power_limit', 3, 65535);
    const r3 = ref.getRobotSnapshot(3)!;
    expect(r3.customOverrideMask).toBe(CUSTOM_OVERRIDE_POWER_LIMIT);
    expect(r3.chassisPowerLimitWatts).toBe(65535);

    // Cooling buffs (e.g. tunnel 1.5x / supply 5x) MUST NOT be short-circuited
    const baseCool = r3.coolingRate;
    ref.addBuff(3, {
      kind: RefereeBuffKind.CoolingMultiplier,
      value: 2,
      remainingSeconds: 10,
      source: 'supply',
      sourceCode: RefereeBuffSource.Supply,
      isSustainedActive: false,
    });
    expect(ref.getRobotSnapshot(3)!.coolingRate).toBeCloseTo(baseCool * 2, 4);

    // XP growth & level-up MUST NOT be short-circuited; non-overridden maxHp grows while powerLimit stays 65535
    const initialMaxHp = ref.getRobotSnapshot(3)!.maxHp;
    ref.applyCommand('set_max_hp', 103, 5000);
    ref.applyCommand('set_hp', 103, 5000);
    ref.applyRobotDamage(3, 103, 2000);
    const grown = ref.getRobotSnapshot(3)!;
    expect(grown.experience).toBeGreaterThan(0);
    expect(grown.level).toBeGreaterThan(1);
    expect(grown.maxHp).toBeGreaterThan(initialMaxHp);
    expect(grown.chassisPowerLimitWatts).toBe(65535);

    // Overpower penalty MUST still execute at 65535 W
    expect(ref.applyChassisOverpower(3)).toBe(true);
    expect(ref.getRobotSnapshot(3)!.chassisCutSeconds).toBeGreaterThan(0);

    // ChassisEnergy2027 settles real 65535 W limit and trips if load exceeds 65535 W
    const energy = new ChassisEnergy2027();
    const settled = energy.settle(
      70_000,
      { enabled: true, drivePowered: true, superCapEnabled: false, tripEnabled: true, maxPowerW: 99_999 },
      0,
      2000,
      1,
      0.1,
    );
    expect(settled.limitW).toBe(65535);
    expect(settled.trippedNow).toBe(true);
    expect(settled.cutSeconds).toBe(5);

    // Host -> MatchTick -> Guest hydration preserves single-field mask & does NOT double-buff cooling
    const tick = buildMatchTickFromSnapshot(ref.getSnapshot(), 20, Date.now(), { referee: ref });
    const decoded = decodeEnvelope(encodeEnvelope({ matchTick: tick })).matchTick!;
    const guest = new RefereeEngine2027('rmuc2027_7v7');
    guest.hydrateFromMatchTick(decoded);
    const g3 = guest.getRobotSnapshot(3)!;
    expect(g3.customOverrideMask).toBe(CUSTOM_OVERRIDE_POWER_LIMIT);
    expect(g3.chassisPowerLimitWatts).toBe(65535);
    expect(g3.coolingRate).toBeCloseTo(ref.getRobotSnapshot(3)!.coolingRate, 4);
  });

  it('resets referee base/outpost HP, outpost ownership/spin, and runes on resetAll & resetDevice(outpost) locally and over wire', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    try {
      await session.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 0, 3);
      session.applyRefereeCommand('skip-to-match');

      // Destroy red outpost & let Blue 103 capture/rebuild it so owner flips to 'blue' and spin stops
      session.applyPropCommand({ type: 'setOutpostHp', team: 'red', hp: 0, commit: true });
      session.setRemotePlayerOnline(103, true, 'wheel_leg');
      session.getPhysicsBridge().placeRobotAtSpawn(103, { position: vec3(3.1, 3.86, 0.35), yawRad: 0 });
      for (let i = 0; i < 55; i++) session.stepFrame(0.1);
      expect(session.getRefereeEngine().getOutpostOwner('red')).toBe('blue');
      expect(session.getRefereeEngine().isOutpostRotationStopped('red')).toBe(true);

      // Single-device outpost reset clears referee owner, rebuild count, and spin-stopped flag
      session.applyPropCommand({ type: 'resetDevice', device: 'outpost', team: 'red' });
      session.stepFrame(0.1);
      expect(session.getLatestMatchSnapshot().redOutpostHp).toBe(1000);
      expect(session.getLatestMatchSnapshot().redOutpostRebuilds).toBe(0);
      expect(session.getRefereeEngine().getOutpostOwner('red')).toBe('red');
      expect(session.getRefereeEngine().isOutpostRotationStopped('red')).toBe(false);
      expect(session.getLatestRenderFrame().props.redOutpostOwner).toBe('red');

      // Damage bases & outposts, trigger rune, then test wire FieldOperation.RESET_ALL
      session.applyPropCommand({ type: 'setBaseHp', team: 'red', hp: 2500, commit: true });
      session.applyPropCommand({ type: 'setBaseHp', team: 'blue', hp: 4000, commit: true });
      session.applyPropCommand({ type: 'setOutpostHp', team: 'blue', hp: 200, commit: true });
      session.applyPropCommand({ type: 'setEnergySpec', team: 'red', isLarge: true });

      session.applyPropPoseState({ team: 0, device: FieldDevice.BASE, operation: FieldOperation.RESET_ALL, revision: 5 });
      session.stepFrame(0.1);
      const snapAfter = session.getLatestMatchSnapshot();
      expect(snapAfter.redBaseHp).toBe(10000);
      expect(snapAfter.blueBaseHp).toBe(10000);
      expect(snapAfter.redOutpostHp).toBe(1000);
      expect(snapAfter.blueOutpostHp).toBe(1000);
      expect(session.getLatestRenderFrame().props.redBaseHp).toBe(10000);
      expect(session.getLatestRenderFrame().props.blueOutpostHp).toBe(1000);
      expect(snapAfter.rune.redStage).toBe(0);
      expect(snapAfter.rune.blueStage).toBe(0);
    } finally {
      session.dispose();
    }
  });

  it('round-trips extended PropPoseState fields (custom blades, outpost speed/angle, 9-axis core joints) over Proto3', () => {
    const src = new ArenaPropController();
    const cmds = [
      { type: 'setEnergyBlades', team: 'blue', litMask: 0b10101, lockedMask: 0b00101 } as const,
      { type: 'setOutpostSpeed', team: 'red', speedRadS: 3.75 } as const,
      { type: 'setOutpostAngle', team: 'red', angleRad: 1.42 } as const,
      {
        type: 'setCoreJoints',
        team: 'red',
        turnDeg: 35,
        joints: { shoulder: -12, elbow: 24, wrist: 18, yaw: -22, spin: 40, roll: 15, lift: 75, pitch: 50 },
      } as const,
    ];
    for (const c of cmds) {
      const msg = arenaPropCommandToProto(c, 3);
      expect(msg).not.toBeNull();
      const wire = decodeEnvelope(encodeEnvelope({ propOverride: { state: msg!, arenaEpoch: 1 } })).propOverride!.state!;
      src.applyPropPoseState(wire);
    }

    const exported = src.exportPropStates();
    const dst = new ArenaPropController();
    const wireExported = exported.map(
      (s) => decodeEnvelope(encodeEnvelope({ propOverride: { state: s, arenaEpoch: 1 } })).propOverride!.state!,
    );
    dst.hydrateFromPropStates(wireExported);

    const ref = new RefereeEngine2027('rmuc2027_7v7');
    const dstUi = dst.getUiSnapshot(ref.getSnapshot(), ref);
    expect(dstUi.energy[1].litMask).toBe(0b10101);
    expect(dstUi.energy[1].lockedMask).toBe(0b00101);
    expect(dstUi.outpost[0].speedRadS).toBeCloseTo(3.75, 4);
    expect(dstUi.outpost[0].angleRad).toBeCloseTo(1.42, 4);
    expect(dstUi.core[0]).toMatchObject({
      turnDeg: 35,
      shoulderDeg: -12,
      elbowDeg: 24,
      wristDeg: 18,
      yawDeg: -22,
      spinDeg: 40,
      rollDeg: 15,
      liftMm: 75,
      pitchDeg: 50,
    });
  });

  it('keeps PropRangeNumberRow number input in draft mode on empty backspace and prevents duplicate range/Enter commits', () => {
    const onChange = vi.fn();
    const onCommit = vi.fn();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    function StatefulRow() {
      const [val, setVal] = React.useState(5000);
      return React.createElement(PropRangeNumberRow, {
        label: '基地血量',
        min: 0,
        max: 10000,
        step: 100,
        value: val,
        onChange: (next) => {
          onChange(next);
          setVal(next);
        },
        onCommit,
      });
    }

    act(() => {
      root!.render(React.createElement(StatefulRow));
    });

    const range = host.querySelector('input[type="range"]') as HTMLInputElement;
    const num = host.querySelector('input[type="number"]') as HTMLInputElement;
    expect(range.getAttribute('aria-label')).toBe('基地血量');
    expect(num.getAttribute('aria-label')).toBe('基地血量数值');

    // Backspacing to empty string MUST NOT zero-out HP
    const setNativeVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      num.focus();
      setNativeVal.call(num, '');
      num.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(onCommit).not.toHaveBeenCalled();

    // Typing "4200" + Enter + subsequent blur commits ONCE (not twice)
    act(() => {
      setNativeVal.call(num, '4200');
      num.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      num.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      num.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
    });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith(4200);

    // Range pointerUp + blur fires onCommit ONCE
    onCommit.mockClear();
    act(() => {
      setNativeVal.call(range, '6000');
      range.dispatchEvent(new Event('input', { bubbles: true }));
      range.dispatchEvent(new Event('pointerup', { bubbles: true }));
      range.dispatchEvent(new FocusEvent('blur', { bubbles: true }));
    });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith(6000);
  });

  it('hydrates 42mm remote supply as 10 rounds (not 100) and preserves adaptive armor samples across MatchTick sync', () => {
    const guest = new RefereeEngine2027('rmuc2027_7v7');
    guest.hydrateFromMatchTick({
      sequence: 5,
      stage: MATCH_STAGE.InProgress,
      robots: [
        { robotId: 1, online: true, hasEverJoined: true, hp: 200, maxHp: 200, pendingAmmoDelay: 3, pendingAmmo: 0 },
        { robotId: 3, online: true, hasEverJoined: true, hp: 200, maxHp: 200, pendingAmmoDelay: 3, pendingAmmo: 0 },
      ],
    });
    expect(guest.getRobotInternal(1)?.pendingAmmo).toBe(REMOTE_42MM_AMMO_AMOUNT);
    expect(guest.getRobotInternal(3)?.pendingAmmo).toBe(REMOTE_AMMO_AMOUNT);

    // Adaptive armor samples survive full Proto3 MatchTick round-trip
    const hostRef = new RefereeEngine2027('rmuc2027_7v7');
    hostRef.setRobotOnline(3, true);
    hostRef.setRobotOnline(103, true);
    hostRef.skipToStage(MATCH_STAGE.InProgress);
    hostRef.tryFire(3, 24, { measuredDischarge: true });
    hostRef.tryFire(3, 24, { measuredDischarge: true });
    hostRef.applyRobotDamage(3, 103, 10, '17mm', 50, 50);
    hostRef.applyRobotDamage(3, 103, 10, '17mm', 55, 52);
    // Friendly damage must NOT pollute enemy armor samples
    hostRef.applyRobotDamage(103, 104, 10, '17mm', 50, 50);

    const beforeStats = hostRef.getTeamInternalStats('red').armor!;
    expect(beforeStats.shots).toBe(2);
    expect(beforeStats.hits.length).toBe(2);
    expect(hostRef.getTeamInternalStats('blue').armor).toBeUndefined();

    const tick = buildMatchTickFromSnapshot(hostRef.getSnapshot(), 12, Date.now(), { referee: hostRef });
    const wire = decodeEnvelope(encodeEnvelope({ matchTick: tick })).matchTick!;
    const guestArmor = new RefereeEngine2027('rmuc2027_7v7');
    guestArmor.hydrateFromMatchTick(wire);
    const afterStats = guestArmor.getTeamInternalStats('red').armor!;
    expect(afterStats.shots).toBe(2);
    expect(afterStats.hits).toEqual(beforeStats.hits);
  });

  it('enforces physics defaults (0.4m / 0.9), ignores tendon actuators, isolates spectator power, and removes tunnel auto-crouch/fold & boostCap', () => {
    expect(DEFAULT_ROBOT_PARAMETERS.jumpHeightM).toBe(0.4);
    expect(DEFAULT_ROBOT_PARAMETERS.wheelFriction).toBe(0.9);
    expect(DEFAULT_WHEEL_FRICTION).toBe(0.9);

    // bindRobotModelMetadata skips non-joint actuators (actuator_trntype !== 0)
    const mockMj = {
      mj_name2id: (_m: unknown, _t: number, name: string) => (name === 'base_link' ? 1 : name === 'root_free' ? 0 : -1),
      mj_isPyramidal: () => 1,
    } as unknown as Parameters<typeof bindRobotModelMetadata>[0];
    const mockModel = {
      nbody: 2,
      ngeom: 0,
      njnt: 1,
      nq: 7,
      nv: 6,
      nu: 2,
      body_rootid: new Int32Array([0, 1]),
      body_mass: new Float64Array([0, 18]),
      body_parentid: new Int32Array([0, 0]),
      body_pos: new Float64Array(6),
      jnt_type: new Int32Array([0]),
      jnt_bodyid: new Int32Array([1]),
      jnt_qposadr: new Int32Array([0]),
      jnt_dofadr: new Int32Array([0]),
      jnt_axis: new Float64Array([0, 0, 1]),
      actuator_trntype: new Int32Array([3, 0]), // 3 = mjTRN_TENDON, 0 = mjTRN_JOINT
      actuator_trnid: new Int32Array([0, -1, 0, -1]),
      name_jntadr: new Int32Array([0]),
      names: new Uint8Array([114, 111, 111, 116, 0]),
    } as unknown as Parameters<typeof bindRobotModelMetadata>[1];
    const registry = new RobotManifestRegistry();
    const bindings = bindRobotModelMetadata(mockMj, mockModel, registry.getSync('wheel_leg'));
    expect(bindings.allRobotActIds).toEqual([1]);

    // Spectator (localRobotId=0) setChassisPowerLimit must NOT bleed into bridge.drive
    const bridge = new PhysicsBridge({ enableWasmWorker: false });
    bridge.setChassisPowerLimit(103, 45);
    const driveState = (bridge as unknown as { drive: { limitW: number } }).drive;
    expect(driveState.limitW).toBe(80);

    // KinematicFallbackWorld: no auto-crouch in tunnel, no auto-fold in tunnel, no boostCap speed boost
    const world = new KinematicFallbackWorld();
    world.setArena('rmuc2027_7v7');
    world.spawnRobot(3, registry.getSync('wheel_leg'), { position: vec3(4.5, 5.2, 0.35), yawRad: 0 });
    for (let i = 0; i < 40; i++) {
      const highInput: ExtendedDirectControlInput = {
        ...EMPTY_DIRECT_INPUT,
        cameraMode: 1,
        legStance: 'high',
      };
      world.step(3, 0.02, 0.02, highInput, false, false);
    }
    expect(world.getRobotState(3)!.legHeightM).toBeGreaterThan(0.3);

    world.spawnRobot(7, registry.getSync('tunnel_sentry'), { position: vec3(4.5, 5.2, 0.1), yawRad: 0 });
    for (let i = 0; i < 30; i++) {
      const standingInput: ExtendedDirectControlInput = {
        ...EMPTY_DIRECT_INPUT,
        cameraMode: 1,
        wantFold: false,
      };
      world.step(7, 0.02, 0.02, standingInput, false, false);
    }
    expect(world.getRobotState(7)!.isFolded).toBe(false);

    // boostCap has zero speed boost
    const baseWorld = new KinematicFallbackWorld();
    const boostWorld = new KinematicFallbackWorld();
    baseWorld.setArena('lab_flat');
    boostWorld.setArena('lab_flat');
    baseWorld.spawnRobot(3, registry.getSync('wheel_leg'), { position: vec3(0, 0, 0.2), yawRad: 0 });
    boostWorld.spawnRobot(3, registry.getSync('wheel_leg'), { position: vec3(0, 0, 0.2), yawRad: 0 });
    for (let i = 0; i < 50; i++) {
      const common = {
        ...EMPTY_DIRECT_INPUT,
        moveForward: 1,
        cameraMode: 1 as const,
      };
      baseWorld.step(3, 0.02, 0.02, { ...common, boostCap: false }, false, false);
      boostWorld.step(3, 0.02, 0.02, { ...common, boostCap: true }, false, false);
    }
    expect(boostWorld.getRobotState(3)!.position.x).toBeCloseTo(baseWorld.getRobotState(3)!.position.x, 5);
  });

  it('locks auto-aim fire verification to targetId, applies projectile radius to hull occlusion, and keeps HIL SHM alive across 1.2s WS jitter', () => {
    const makeEnemy = (id: number, x: number, y: number): CombatTarget => ({
      targetId: id,
      kind: 'robot-armor',
      team: 'blue',
      position: vec3(x, y, 0.35),
      orientation: quatFromAxisAngle(vec3(0, 0, 1), Math.PI),
      linearVelocity: vec3(0, 0, 0),
      angularVelocity: vec3(0, 0, 0),
      hullRadiusM: 0.28,
      hullHeightM: 0.56,
      isAlive: true,
      isEnemy: true,
      armorPlates: [
        { armorId: 0, localCenterM: vec3(0.26, 0, 0), localNormal: vec3(1, 0, 0), ...ARMOR_HIT_AREA },
      ],
    });

    // Aim locks onto target 103 (at y=0.6), but muzzle currently points straight at target 104 (at y=0) -> firePermitted MUST be false!
    const aim = new WebSimpleAutoAim();
    const lockedTarget = makeEnemy(103, 5.0, 0.6);
    const otherTarget = makeEnemy(104, 5.0, 0.0);
    // Lock onto 103 first
    aim.update({
      dtSec: 0.016,
      active: true,
      shooterId: 3,
      currentYawRad: Math.atan2(0.6, 5.0),
      currentPitchRad: 0.01,
      muzzlePosition: vec3(0, 0, 0.35),
      cameraPosition: vec3(0, 0, 0.35),
      cameraForward: vec3(1, 0.12, 0),
      gimbalPivot: vec3(0, 0, 0.35),
      barrelLengthM: 0,
      minPitchRad: -0.5,
      maxPitchRad: 0.5,
      targets: [lockedTarget],
    });
    expect(aim.currentLockedTargetId).toBe(103);
    // Now muzzle points at 104 (yaw=0) while locked on 103 -> must NOT fire at 104!
    const slewRes = aim.update({
      dtSec: 0.001,
      active: true,
      shooterId: 3,
      currentYawRad: 0,
      currentPitchRad: 0.01,
      muzzlePosition: vec3(0, 0, 0.35),
      cameraPosition: vec3(0, 0, 0.35),
      cameraForward: vec3(1, 0.12, 0),
      gimbalPivot: vec3(0, 0, 0.35),
      barrelLengthM: 0,
      minPitchRad: -0.5,
      maxPitchRad: 0.5,
      maxGimbalSpeedRadS: 0.001,
      targets: [lockedTarget, otherTarget],
    });
    expect(slewRes.telemetry.lockedTargetId).toBe(103);
    expect(slewRes.telemetry.firePermitted).toBe(false);

    // 42mm collision radius (0.02125m) blocks shot grazing 0.01m outside blocker hullRadiusM
    const target = makeEnemy(103, 5.0, 0);
    const blocker: CombatTarget = { ...makeEnemy(4, 2.5, 0.29), team: 'red', isEnemy: false };
    const hit42 = willBallisticShotHit({
      shooterId: 3,
      muzzlePosition: vec3(0, 0, 0.35),
      muzzleForward: vec3(1, 0, 0.045),
      projectileSpeedMps: 16,
      ammoType: '42mm',
      targets: [target, blocker],
    });
    expect(hit42).toBeNull();

    // HIL SHM survives 1.2s WS silence while SHM ticks, and keeps SHM open even after total stall
    const hil = new McuHilControlProvider();
    let shmUs = 1000;
    const closeSpy = vi.fn();
    const shmBridge = {
      openMcuPoseShm: vi.fn(() => true),
      closeMcuPoseShm: closeSpy,
      pollMcuPoseShm: vi.fn<() => Float64Array | null>(() => {
        shmUs += 16_000;
        return new Float64Array([
          shmUs / 1e6, shmUs, 3, 1,
          1, 2, 0.2, 0, 0, 0, 1,
          0, 0, 0, 0, 0, 0, 0, 0,
        ]);
      }),
    };
    hil.setPoseSource(shmBridge, { name: 'simmaster_pose_test', version: 1, joints: [] });
    hil.ingest(
      {
        robotId: 3, profileId: 'wheel_leg', arenaId: 'lab_flat', running: true,
        simTimeSec: 0.001, mcuTimeUs: 1000, localRobotTimeScale: 1,
        position: vec3(1, 2, 0.2), orientation: { x: 0, y: 0, z: 0, w: 1 },
        linearVelocity: vec3(), angularVelocity: vec3(), gimbalYawRad: 0, gimbalPitchRad: 0,
        joints: {}, isGrounded: true,
        physicsStepMs: 0.2, cpuLoadPct: 10, memoryMb: 64, circuitBreakerTrips: 0,
        boards: [],
      },
      { setMcuTelemetry: vi.fn(), applyMcuDischargedShot: vi.fn(), applyLocalChassisOverpower: vi.fn() },
    );

    const bridge = new PhysicsBridge({ enableWasmWorker: false });
    bridge.loadArena('lab_flat', 3, new RobotManifestRegistry().getSync('wheel_leg'));
    // 1.2s of WS silence with active SHM -> NEVER expires and NEVER closes SHM!
    for (let i = 0; i < 12; i++) {
      const snap = hil.step({
        robotId: 3, physics: bridge, localDtSec: 0, worldDtSec: 0.1,
        input: {} as never, canDrive: false,
        power: { resolvedPowerLimitW: 80, cutSeconds: 0, drivePowered: true, gimbalPowered: true, shooterPowered: true, powerLimitEnabled: true, powerTripEnabled: false },
      });
      expect(snap.telemetryExpired).toBe(false);
    }
    expect(closeSpy).not.toHaveBeenCalled();

    // Now stall SHM too for 1.2s -> telemetry expires cleanly WITHOUT closing SHM handle!
    shmBridge.pollMcuPoseShm.mockReturnValue(null);
    let expired = false;
    for (let i = 0; i < 12; i++) {
      const snap = hil.step({
        robotId: 3, physics: bridge, localDtSec: 0, worldDtSec: 0.1,
        input: {} as never, canDrive: false,
        power: { resolvedPowerLimitW: 80, cutSeconds: 0, drivePowered: true, gimbalPowered: true, shooterPowered: true, powerLimitEnabled: true, powerTripEnabled: false },
      });
      if (snap.telemetryExpired) expired = true;
    }
    expect(expired).toBe(true);
    expect(closeSpy).not.toHaveBeenCalled();
    hil.reset();
    expect(closeSpy).toHaveBeenCalledOnce();
  });

  it('throws on unknown robot profiles, applies 3D rpyDeg roll/yaw on industrial cameras, and hardens ZIP validation & MJCF composition', async () => {
    const registry = new RobotManifestRegistry();
    expect(() => registry.getSync('does_not_exist')).toThrow(/Unknown robot manifest profile/);
    await expect(registry.resolve('does_not_exist')).rejects.toThrow(/could not be resolved/);

    // robotMounts preserves full 3D roll + yaw on industrial camera
    const manifest = structuredClone(registry.getSync('wheel_leg'));
    manifest.mounts.industrialCameras = [
      { id: 'rolled', mountLink: 'gimbal_pitch_link', localPose: { xyz: [0.16, 0, 0.08], rpyDeg: [90, 0, 30] } },
    ];
    const dummy: PhysicsRobotState = {
      robotId: 3, team: 'red', profileId: 'wheel_leg',
      position: vec3(0, 0, 0.2), orientation: { x: 0, y: 0, z: 0, w: 1 },
      linearVelocity: vec3(), angularVelocity: vec3(), gimbalWorldYawRad: 0, gimbalPitchRad: 0,
      joints: {}, isGrounded: true, isFolded: false, legHeightM: 0.14,
      chassisPowerWatts: 0, superCapEnergyRatio: 1, bufferEnergyJ: 60, chassisCutSeconds: 0,
    };
    const mounts = computeRobotMountPosesWorld(dummy, manifest);
    const cam = mounts.industrialCamera!;
    const dir = subVec3(cam.target, cam.position);
    expect(Math.atan2(dir.y, dir.x)).toBeCloseTo(30 * DEG_TO_RAD, 4);
    // 90° roll around rotated optical axis tilts camera up horizontally (z ≈ 0)
    expect(Math.abs(cam.up.z)).toBeLessThan(1e-4);

    // ZIP visual prototype pollution guard: GLB material named "toString" MUST fail validation
    const protoFiles = buildBodyFiles();
    protoFiles['model/robot.glb'] = buildMinimalValidGlb(
      ['base_link', 'wheel_l_link', 'wheel_r_link', 'yaw_link', 'pitch_link'],
      ['base_link.cnc', 'toString'],
    );
    const protoRes = loadRobotZipPackageSync(zipSync(protoFiles));
    expect(protoRes.valid).toBe(false);
    expect(protoRes.errors.some((e) => e.message.includes("toString"))).toBe(true);

    // ZIP mesh dedup: two <mesh> entries referencing same file yield 1 collisionMeshes entry
    const dedupFiles = buildBodyFiles();
    dedupFiles['physics/robot.xml'] = utf8(
      new TextDecoder().decode(dedupFiles['physics/robot.xml']).replace(
        '<mesh name="base_col" file="collision/base.stl" />',
        '<mesh name="base_col" file="collision/base.stl" /><mesh name="base_col_2" file=\'collision/base.stl\' />',
      ),
    );
    const dedupRes = loadRobotZipPackageSync(zipSync(dedupFiles));
    expect(dedupRes.valid).toBe(true);
    expect(dedupRes.package!.collisionMeshes).toHaveLength(1);

    // MJCF scene composer handles arbitrary attribute order and single quotes
    const composed = composeCombinedSceneXml(
      {
        type: 'load-scene',
        requestId: 1,
        arenaId: 'lab_flat',
        arenaXml: '<mujoco><asset/><worldbody/></mujoco>',
        robotXml: `<mujoco><asset><mesh name='m' file='collision/a.stl'/></asset><worldbody><body pos='0 0 0.2' name='base_link' quat='1 0 0 0'><geom type='box' size='0.1 0.1 0.1'/></body></worldbody></mujoco>`,
        robotManifest: registry.getSync('wheel_leg'),
        spawnPosition: vec3(3.5, -1.2, 0.25),
        spawnYawRad: Math.PI / 2,
        collisionMeshes: [],
      } satisfies WorkerLoadSceneRequest,
      '/scene',
    );
    expect(composed).toContain('file="/scene/robot/collision/a.stl"');
    expect(composed).toContain('pos="3.50000 -1.20000 0.25000"');
    expect(composed).toContain('quat="0.707107 0 0 0.707107"');
  });
});

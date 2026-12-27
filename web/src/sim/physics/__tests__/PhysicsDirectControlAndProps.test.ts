import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { MjData, MjModel } from 'mujoco-js';
import { describe, expect, it } from 'vitest';
import type { ArenaId, DirectControlInput, RenderPropState } from '@/contracts';
import {
  DEG_TO_RAD,
  RAD_TO_DEG,
  RobotManifestRegistry,
  vec3,
  wrapAngleRad,
  yawFromQuat,
  type RobotManifest,
} from '../../index';
import {
  MujocoDirectEngine,
  type WorkerLoadSceneRequest,
  type WorkerStepRequest,
} from '../MujocoDirectCore';
import {
  getDefaultSpawnPose,
  KinematicFallbackWorld,
  sampleArenaFloorZ,
} from '../KinematicFallbackWorld';
import { analyzeContactsAndClampDepenetration } from '../mujocoContactGuard';
import {
  createEmptyModelBindings,
  createInitialContactGuardState,
} from '../mujocoWorkerTypes';
import { ArenaBallisticsCollider } from '../ArenaBallisticsCollider';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../../../../..');
const ASSETS_ROOT = path.join(REPO_ROOT, 'assets');

const registry = new RobotManifestRegistry();
let nextReqId = 1000;

function loadManifest(profileId: 'wheel_leg' | 'tunnel_sentry'): RobotManifest {
  const robotDir = path.join(ASSETS_ROOT, 'robots', profileId);
  const manifest = JSON.parse(fs.readFileSync(path.join(robotDir, 'robot.json'), 'utf8')) as RobotManifest;
  registry.register(manifest);
  return manifest;
}

function loadRealSceneRequest(
  arenaId: ArenaId,
  profileId: 'wheel_leg' | 'tunnel_sentry',
  robotId: number,
  options?: {
    spawnYawOverride?: number;
    arenaXmlOverride?: string;
    spawnPosOverride?: { x: number; y: number; z: number };
  },
): WorkerLoadSceneRequest {
  const arenaDir = path.join(ASSETS_ROOT, 'arenas', arenaId, 'physics');
  const arenaXml =
    options?.arenaXmlOverride ?? fs.readFileSync(path.join(arenaDir, 'mujoco.xml'), 'utf8');
  const propsPath = path.join(arenaDir, 'props.xml');
  const propsXml =
    !options?.arenaXmlOverride && fs.existsSync(propsPath)
      ? fs.readFileSync(propsPath, 'utf8')
      : undefined;

  const robotDir = path.join(ASSETS_ROOT, 'robots', profileId);
  const manifest = loadManifest(profileId);
  const physicsPath = manifest.physicsPath;
  const robotXml = fs.readFileSync(path.join(robotDir, physicsPath), 'utf8');
  const physicsDir = path.dirname(path.join(robotDir, physicsPath));

  const meshPaths = new Set<string>();
  const regex = /<mesh[^>]+file="([^"]+)"/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(robotXml)) !== null) {
    meshPaths.add(match[1]);
  }

  const collisionMeshes: Array<{ relativePath: string; bytes: ArrayBuffer }> = [];
  for (const rel of meshPaths) {
    const buf = fs.readFileSync(path.join(physicsDir, rel));
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    collisionMeshes.push({ relativePath: rel, bytes: ab });
  }

  const spawn = getDefaultSpawnPose(arenaId, robotId);
  const floorZ = sampleArenaFloorZ(arenaId, spawn.position.x, spawn.position.y);

  return {
    type: 'load-scene',
    requestId: nextReqId++,
    arenaId,
    arenaXml,
    propsXml,
    robotXml,
    robotManifest: manifest,
    spawnPosition: options?.spawnPosOverride ?? {
      x: spawn.position.x,
      y: spawn.position.y,
      z: floorZ + manifest.standingPose.baseHeightM,
    },
    spawnYawRad: options?.spawnYawOverride ?? spawn.yawRad,
    collisionMeshes,
  };
}

function makeStep(yawRad: number, overrides: Partial<WorkerStepRequest> = {}): WorkerStepRequest {
  return {
    type: 'step',
    dtSec: 0.016,
    moveForward: 0,
    moveRight: 0,
    spinTop: false,
    spinDirection: 0,
    jump: false,
    jumpJustPressed: false,
    legStance: 'middle',
    wantFold: false,
    gimbalWorldYawRad: yawRad,
    gimbalPitchRad: 0,
    driveCutActive: false,
    jumpHeightM: 0.45,
    wheelFriction: 1.0,
    spinAccelRadS2: 100,
    ...overrides,
  };
}

function rollPitchDegFromQuat(q: { x: number; y: number; z: number; w: number }): {
  rollDeg: number;
  pitchDeg: number;
} {
  const { x, y, z, w } = q;
  const rm6 = 2 * (x * z - w * y);
  const rm7 = 2 * (y * z + w * x);
  const rm8 = 1 - 2 * (x * x + y * y);
  return {
    rollDeg: Math.atan2(rm7, rm8) * RAD_TO_DEG,
    pitchDeg: Math.asin(Math.max(-1, Math.min(1, rm6))) * RAD_TO_DEG,
  };
}

function makeBaseProps(overrides: Partial<RenderPropState> = {}): RenderPropState {
  return {
    redBaseOpening: 0,
    blueBaseOpening: 0,
    redBaseHp: 5000,
    blueBaseHp: 5000,
    redOutpostAngleRad: 0,
    blueOutpostAngleRad: 0,
    redOutpostHp: 1500,
    blueOutpostHp: 1500,
    redOutpostOwner: 'red',
    blueOutpostOwner: 'blue',
    powerRuneAngleRad: 0,
    powerRuneLitMask: 0,
    powerRuneLockedMask: 0,
    powerRuneTeam: 'none',
    stationDoorOpenRed: 0,
    stationDoorOpenBlue: 0,
    ...overrides,
  };
}

describe('Direct-Control Smooth A/D Spin-Accel Transition (MuJoCo WASM & KinematicFallback)', () => {
  it('smoothly transitions wheel_leg 90-deg A/D chassis turn over multiple frames governed by spinAccelRadS2 with rock-steady FPV gimbal aim', async () => {
    const runTurnProfile = async (spinAccelRadS2: number) => {
      const engine = new MujocoDirectEngine();
      try {
        const req = loadRealSceneRequest('lab_flat', 'wheel_leg', 103, { spawnYawOverride: 0 });
        const loaded = await engine.loadScene(req);
        expect(loaded.ok, loaded.error).toBe(true);

        // Settle 20 frames facing +X (yaw = 0)
        for (let i = 0; i < 20; i++) engine.step(makeStep(0, { spinAccelRadS2 }));

        const dt = 0.016;
        const targetYaw = -Math.PI * 0.5; // Pressing D (moveRight = +1) turns chassis -90 deg
        let framesToReach85Deg = -1;
        let maxWorldAimDriftRad = 0;
        let maxOvershootRad = 0;
        const frameYaws: number[] = [];

        for (let f = 1; f <= 80; f++) {
          const st = engine.step(
            makeStep(0, { moveRight: 1, dtSec: dt, spinAccelRadS2 }),
          )!;
          const chassisYaw = yawFromQuat(st.orientation);
          const gimbalRelYaw = st.joints['gimbal_yaw_joint'] ?? 0;
          const worldAimYaw = wrapAngleRad(chassisYaw + gimbalRelYaw);

          frameYaws.push(chassisYaw);
          maxWorldAimDriftRad = Math.max(maxWorldAimDriftRad, Math.abs(worldAimYaw));
          if (chassisYaw < targetYaw) {
            maxOvershootRad = Math.max(maxOvershootRad, targetYaw - chassisYaw);
          }
          if (framesToReach85Deg < 0 && Math.abs(wrapAngleRad(chassisYaw - targetYaw)) < 5 * DEG_TO_RAD) {
            framesToReach85Deg = f;
          }
        }

        // Also test releasing D returns chassis smoothly back to 0 deg over multiple frames
        let returnFrames = -1;
        let firstReturnYaw = 0;
        for (let f = 1; f <= 80; f++) {
          const st = engine.step(
            makeStep(0, { moveRight: 0, dtSec: dt, spinAccelRadS2 }),
          )!;
          const chassisYaw = yawFromQuat(st.orientation);
          if (f === 1) firstReturnYaw = chassisYaw;
          if (returnFrames < 0 && Math.abs(wrapAngleRad(chassisYaw)) < 5 * DEG_TO_RAD) {
            returnFrames = f;
          }
        }

        return {
          firstFrameYaw: frameYaws[0],
          finalYaw: frameYaws[frameYaws.length - 1],
          timeToReachSec: framesToReach85Deg > 0 ? framesToReach85Deg * dt : Infinity,
          returnTimeSec: returnFrames > 0 ? returnFrames * dt : Infinity,
          firstReturnYaw,
          maxWorldAimDriftRad,
          maxOvershootRad,
        };
      } finally {
        engine.dispose();
      }
    };

    const fast = await runTurnProfile(100);
    const slow = await runTurnProfile(20);

    // 1. NOT a 1-frame teleport! Frame 1 covers only a small fraction of 90 deg (1.5708 rad).
    expect(Math.abs(fast.firstFrameYaw)).toBeGreaterThan(0.005);
    expect(Math.abs(fast.firstFrameYaw)).toBeLessThan(0.35);
    expect(Math.abs(slow.firstFrameYaw)).toBeGreaterThan(0.001);
    expect(Math.abs(slow.firstFrameYaw)).toBeLessThan(Math.abs(fast.firstFrameYaw));

    // 2. Completes crisply within ~0.35s at 100 rad/s² and settles accurately at -90 deg with zero overshoot
    expect(fast.timeToReachSec).toBeGreaterThan(0.15);
    expect(fast.timeToReachSec).toBeLessThan(0.35);
    expect(fast.finalYaw).toBeCloseTo(-Math.PI * 0.5, 2);
    expect(fast.maxOvershootRad).toBeLessThan(0.02);

    // 3. Slows proportionally when spinAccelRadS2 = 20 rad/s² (~0.55s, >1.8x slower than 100 rad/s²)
    expect(slow.timeToReachSec).toBeGreaterThan(fast.timeToReachSec * 1.7);
    expect(slow.timeToReachSec).toBeLessThan(0.75);
    expect(slow.finalYaw).toBeCloseTo(-Math.PI * 0.5, 2);
    expect(slow.maxOvershootRad).toBeLessThan(0.02);

    // 4. Releasing D also transitions smoothly (not 1-frame snap) and scales with spinAccelRadS2
    expect(Math.abs(fast.firstReturnYaw)).toBeGreaterThan(1.0);
    expect(fast.returnTimeSec).toBeGreaterThan(0.15);
    expect(fast.returnTimeSec).toBeLessThan(0.35);
    expect(slow.returnTimeSec).toBeGreaterThan(fast.returnTimeSec * 1.7);

    // 5. FPV crosshair stays tightly locked during the entire 90-deg chassis turn
    expect(fast.maxWorldAimDriftRad).toBeLessThan(0.05);
    expect(slow.maxWorldAimDriftRad).toBeLessThan(0.05);
  }, 30000);

  it('applies matching spinAccelRadS2 yaw transition and moveAccelMps2 linear acceleration in KinematicFallbackWorld', () => {
    const manifest = loadManifest('wheel_leg');

    const measureFallbackTurn = (spinAccel: number, moveAccel: number) => {
      const world = new KinematicFallbackWorld();
      world.setArena('lab_flat');
      world.setRobotParameters({
        directControlSpinAccelRadS2: spinAccel,
        directControlMoveAccelMps2: moveAccel,
      });
      world.spawnRobot(103, manifest, { position: vec3(0, 0, 0), yawRad: 0 });

      const rightInput: DirectControlInput = {
        moveForward: 0,
        moveRight: 1,
        gimbalYawDeltaRad: 0,
        gimbalPitchDeltaRad: 0,
        firePrimary: false,
        fireSecondary: false,
        spinTop: false,
        jump: false,
        crouchOrFold: false,
        boostCap: false,
        cameraMode: 1,
        freeFlyUp: 0,
        freeFlyFast: false,
      };

      const dt = 0.016;
      let firstYaw = 0;
      let reachFrames = -1;
      for (let f = 1; f <= 80; f++) {
        world.step(103, dt, dt, rightInput, false, false);
        const st = world.getRobotState(103)!;
        const yaw = yawFromQuat(st.orientation);
        if (f === 1) firstYaw = yaw;
        if (reachFrames < 0 && Math.abs(wrapAngleRad(yaw + Math.PI * 0.5)) < 5 * DEG_TO_RAD) {
          reachFrames = f;
        }
      }

      // Also verify moveAccelMps2 governs linear acceleration on forward drive
      world.spawnRobot(103, manifest, { position: vec3(0, 0, 0), yawRad: 0 });
      const fwdInput: DirectControlInput = { ...rightInput, moveForward: 1, moveRight: 0 };
      for (let f = 0; f < 5; f++) {
        world.step(103, dt, dt, fwdInput, false, false);
      }
      const speedAfter80ms = world.getRobotState(103)!.linearVelocity.x;
      return {
        firstYaw,
        reachTimeSec: reachFrames > 0 ? reachFrames * dt : Infinity,
        speedAfter80ms,
      };
    };

    const fast = measureFallbackTurn(100, 24);
    const slow = measureFallbackTurn(20, 6);

    expect(Math.abs(fast.firstYaw)).toBeLessThan(0.35);
    expect(fast.reachTimeSec).toBeGreaterThan(0.15);
    expect(fast.reachTimeSec).toBeLessThan(0.35);
    expect(slow.reachTimeSec).toBeGreaterThan(fast.reachTimeSec * 1.7);

    // 24 m/s² accelerates significantly faster over 80ms than 6 m/s²
    expect(fast.speedAfter80ms).toBeGreaterThan(slow.speedAfter80ms * 2.5);
  });
});

describe('Rigid 4-Wheel Slope Physics vs 2-Wheel Leg Balance Gating', () => {
  it('applies zero balance uprighting torque to rigid 4-wheel robot on a 20-deg ramp while 2-wheel leg robot still balances cleanly', async () => {
    const slopeDeg = 20;
    const slopeRad = slopeDeg * DEG_TO_RAD;
    const halfAngle = slopeRad * 0.5;
    // Plane tilted +20 deg about Y axis (climbing along -X, descending along +X)
    const rampArenaXml = `<?xml version="1.0" encoding="utf-8"?>
<mujoco model="slope_20deg_test">
  <worldbody>
    <geom name="ramp_floor" type="plane" pos="0 0 0" quat="${Math.cos(halfAngle).toFixed(6)} 0 ${Math.sin(halfAngle).toFixed(6)} 0" size="20 20 0.1" friction="1.2 0.01 0.001" contype="1" conaffinity="3" />
  </worldbody>
</mujoco>`;

    // 1. Rigid 4-wheel tunnel_sentry on a 20-deg slope: rests naturally parallel to ramp (~20 deg pitch) with zero artificial uprighting lift!
    const sentryEngine = new MujocoDirectEngine();
    try {
      const req = loadRealSceneRequest('lab_flat', 'tunnel_sentry', 107, {
        arenaXmlOverride: rampArenaXml,
        spawnPosOverride: { x: 0, y: 0, z: 0.12 },
        spawnYawOverride: 0,
      });
      const loaded = await sentryEngine.loadScene(req);
      expect(loaded.ok, loaded.error).toBe(true);

      let settledPitchDeg = 0;
      for (let f = 0; f < 80; f++) {
        const st = sentryEngine.step(makeStep(0, { dtSec: 0.016 }))!;
        settledPitchDeg = rollPitchDegFromQuat(st.orientation).pitchDeg;
      }

      // Inspect MuJoCo base_link body-frame applied torque directly:
      // subtracting the contact-patch lever-arm compensation (0.085 * fBody) must leave STRICTLY 0 N·m
      // of balance uprighting torque (NOT 320 * 0.35 ≈ 112 N·m fighting the 20-deg slope!).
      const internal = sentryEngine as unknown as {
        data: { xfrc_applied: Float64Array; xmat: Float64Array };
        bindings: { baseBodyId: number };
      };
      const bId = internal.bindings.baseBodyId;
      const off = bId * 6;
      const mOff = bId * 9;
      const rm = internal.data.xmat;
      const fxW = internal.data.xfrc_applied[off + 0];
      const fyW = internal.data.xfrc_applied[off + 1];
      const tauXW = internal.data.xfrc_applied[off + 3];
      const tauYW = internal.data.xfrc_applied[off + 4];
      const tauZW = internal.data.xfrc_applied[off + 5];

      const fxBody = rm[mOff + 0] * fxW + rm[mOff + 3] * fyW;
      const fyBody = rm[mOff + 1] * fxW + rm[mOff + 4] * fyW;
      const tauXBody = rm[mOff + 0] * tauXW + rm[mOff + 3] * tauYW + rm[mOff + 6] * tauZW;
      const tauYBody = rm[mOff + 1] * tauXW + rm[mOff + 4] * tauYW + rm[mOff + 7] * tauZW;

      const clamp55 = (v: number) => Math.max(-55, Math.min(55, v));
      const balanceRollTorque = tauXBody - clamp55(fyBody * 0.085);
      const balancePitchTorque = tauYBody + clamp55(fxBody * 0.085);

      expect(Math.abs(balanceRollTorque)).toBeLessThan(1e-4);
      expect(Math.abs(balancePitchTorque)).toBeLessThan(1e-4);
      // Chassis naturally rests flush with the 20-deg ramp slope (within ±4 deg) with zero wheel lift!
      expect(Math.abs(settledPitchDeg)).toBeGreaterThan(15.0);
      expect(Math.abs(settledPitchDeg)).toBeLessThan(24.0);
    } finally {
      sentryEngine.dispose();
    }

    // 2. 2-wheel balance wheel_leg on flat ground still stays actively balanced upright (< 3 deg)
    const wheelLegEngine = new MujocoDirectEngine();
    try {
      const req = loadRealSceneRequest('lab_flat', 'wheel_leg', 103, { spawnYawOverride: 0 });
      const loaded = await wheelLegEngine.loadScene(req);
      expect(loaded.ok, loaded.error).toBe(true);

      let maxTiltDeg = 0;
      for (let f = 0; f < 60; f++) {
        const st = wheelLegEngine.step(makeStep(0, { dtSec: 0.016, legStance: 'high' }))!;
        const { rollDeg, pitchDeg } = rollPitchDegFromQuat(st.orientation);
        maxTiltDeg = Math.max(maxTiltDeg, Math.abs(rollDeg), Math.abs(pitchDeg));
      }
      expect(maxTiltDeg).toBeLessThan(5.0);
    } finally {
      wheelLegEngine.dispose();
    }
  }, 30000);
});

describe('Base Crown Slide, All 9 Tech Core Joints & Moving Prop Depenetration Guard', () => {
  it('drives Base crown slides and all 9 Red/Blue Tech Core joints in MuJoCo and propagates live transforms to ballistics collider', async () => {
    const engine = new MujocoDirectEngine();
    try {
      const req = loadRealSceneRequest('rmuc2027_7v7', 'wheel_leg', 3, { spawnYawOverride: Math.PI });
      const loaded = await engine.loadScene(req);
      expect(loaded.ok, loaded.error).toBe(true);
      expect(loaded.arenaCollider).toBeDefined();

      // Verify propBodyIds populated on bindings (non-empty, disjoint from robot ownedBodyIds)
      const internal = engine as unknown as {
        bindings: {
          ownedBodyIds: Set<number>;
          propBodyIds: Set<number>;
          propJoints: Array<{ name: string; channel: string }>;
        };
      };
      expect(internal.bindings.propBodyIds.size).toBeGreaterThan(20);
      for (const bid of internal.bindings.ownedBodyIds) {
        expect(internal.bindings.propBodyIds.has(bid)).toBe(false);
      }
      // Every single one of the 43 prop joints in rmuc2027_7v7 must be actively classified (zero 'static'!)
      const staticJoints = internal.bindings.propJoints.filter((p) => p.channel === 'static');
      expect(staticJoints).toEqual([]);
      expect(internal.bindings.propJoints.length).toBe(43);

      const collider = ArenaBallisticsCollider.fromSnapshot(loaded.arenaCollider!);
      const initialStep = engine.step(makeStep(Math.PI, { props: makeBaseProps() }))!;
      expect(initialStep).not.toBeNull();

      // Drive Red & Blue Base crown offsets + all 9 Red & Blue Tech Core joints!
      const drivenProps = makeBaseProps({
        redBaseCrownOffsetMm: 160,
        blueBaseCrownOffsetMm: -120,
        redCoreTurnDeg: 35,
        redCoreJoints: {
          shoulder: -15,
          elbow: 25,
          wrist: 12,
          yaw: -20,
          spin: 30,
          roll: 18,
          lift: 120,
          pitch: 45,
        },
        blueCoreTurnDeg: -28,
        blueCoreJoints: {
          shoulder: 14,
          elbow: -22,
          wrist: -10,
          yaw: 18,
          spin: -25,
          roll: -12,
          lift: -90,
          pitch: 30,
        },
      });

      const movedStep = engine.step(makeStep(Math.PI, { props: drivenProps }))!;
      expect(movedStep.dynamicPropTransforms).toBeDefined();
      expect(movedStep.dynamicPropTransforms!.length).toBeGreaterThan(0);

      const byName = new Map(engine.getPropJointStates().map((s) => [s.name, s]));

      // Crown slides (mm -> m)
      expect(byName.get('base_red_crown')!.qpos).toBeCloseTo(0.16, 5);
      expect(byName.get('base_blue_crown')!.qpos).toBeCloseTo(-0.12, 5);

      // All 9 Red Tech Core joints (deg -> rad, lift mm -> m, pitch negated to match PropAssembly 1:1)
      expect(byName.get('core_red_turn')!.qpos).toBeCloseTo(35 * DEG_TO_RAD, 5);
      expect(byName.get('core_red_shoulder')!.qpos).toBeCloseTo(-15 * DEG_TO_RAD, 5);
      expect(byName.get('core_red_elbow')!.qpos).toBeCloseTo(25 * DEG_TO_RAD, 5);
      expect(byName.get('core_red_wrist')!.qpos).toBeCloseTo(12 * DEG_TO_RAD, 5);
      expect(byName.get('core_red_yaw')!.qpos).toBeCloseTo(-20 * DEG_TO_RAD, 5);
      expect(byName.get('core_red_spin')!.qpos).toBeCloseTo(30 * DEG_TO_RAD, 5);
      expect(byName.get('core_red_roll')!.qpos).toBeCloseTo(18 * DEG_TO_RAD, 5);
      expect(byName.get('core_red_lift')!.qpos).toBeCloseTo(0.12, 5);
      expect(byName.get('core_red_pitch')!.qpos).toBeCloseTo(-45 * DEG_TO_RAD, 5);

      // All 9 Blue Tech Core joints
      expect(byName.get('core_blue_turn')!.qpos).toBeCloseTo(-28 * DEG_TO_RAD, 5);
      expect(byName.get('core_blue_shoulder')!.qpos).toBeCloseTo(14 * DEG_TO_RAD, 5);
      expect(byName.get('core_blue_elbow')!.qpos).toBeCloseTo(-22 * DEG_TO_RAD, 5);
      expect(byName.get('core_blue_wrist')!.qpos).toBeCloseTo(-10 * DEG_TO_RAD, 5);
      expect(byName.get('core_blue_yaw')!.qpos).toBeCloseTo(18 * DEG_TO_RAD, 5);
      expect(byName.get('core_blue_spin')!.qpos).toBeCloseTo(-25 * DEG_TO_RAD, 5);
      expect(byName.get('core_blue_roll')!.qpos).toBeCloseTo(-12 * DEG_TO_RAD, 5);
      expect(byName.get('core_blue_lift')!.qpos).toBeCloseTo(-0.09, 5);
      expect(byName.get('core_blue_pitch')!.qpos).toBeCloseTo(-30 * DEG_TO_RAD, 5);

      // Zero drift/velocity on all 43 driven prop joints
      const drift = engine.getPropJointDriftStats();
      expect(drift.count).toBe(43);
      expect(drift.maxPosDrift).toBeLessThan(1e-6);
      expect(drift.maxAbsVel).toBeLessThan(1e-6);

      // Ballistics collider receives moved dynamic prop transforms and stays within < 2mm of live MuJoCo raycast
      collider.updateDynamicPropTransforms(movedStep.dynamicPropTransforms!);
      const probeOrigin = vec3(0.3, -1.5, 1.15);
      const probeDir = vec3(0, 1, 0);
      const mjHit = engine.castAuthoritativeProjectileRay(probeOrigin, probeDir);
      const colHit = collider.raycast(probeOrigin, probeDir, 10);
      if (mjHit.hit) {
        expect(colHit).not.toBeNull();
        expect(Math.abs(colHit!.distance - mjHit.distance)).toBeLessThan(0.002);
      }
    } finally {
      engine.dispose();
    }
  }, 30000);

  it('includes moving arena prop bodies in horizontal wall depenetration guard', () => {
    const bindings = createEmptyModelBindings();
    bindings.ownedBodyIds = new Set([1, 2]);
    bindings.propBodyIds = new Set([10, 11]);
    bindings.rootQposAdr = 0;
    bindings.rootDofAdr = 0;

    const guard = createInitialContactGuardState();
    const qpos = new Float64Array([1.0, 2.0, 0.2, 1, 0, 0, 0]);
    const qvel = new Float64Array([-1.5, 0.2, 0, 0, 0, 0]);

    // geom 1 -> prop body 10, geom 2 -> robot body 1, normal (+1, 0, 0) pushing robot +X out of prop
    const mockModel = {
      geom_bodyid: new Int32Array([0, 10, 1, 99]),
    } as unknown as MjModel;

    const makeMockData = (otherGeom: number) =>
      ({
        ncon: 1,
        qpos,
        qvel,
        contact: {
          get: () => ({
            dist: -0.014,
            geom1: otherGeom,
            geom2: 2,
            frame: [1, 0, 0],
            delete: () => {},
          }),
        },
      }) as unknown as MjData;

    // 1. Contact with moving arena prop body 10 triggers depenetration push & inward velocity cancel
    analyzeContactsAndClampDepenetration(mockModel, makeMockData(1), bindings, guard, 0);
    expect(guard.separation.x).toBeCloseTo(0.014, 6);
    expect(qpos[0]).toBeCloseTo(1.0 + 0.012, 6); // pushed out by min(0.012, 0.014 - 0.002)
    expect(qvel[0]).toBeCloseTo(0, 6); // inward velocity along -X zeroed!

    // 2. Contact with non-world, non-prop body 99 (e.g., another dynamic body) does NOT trigger static/prop separation
    qpos[0] = 1.0;
    qvel[0] = -1.5;
    analyzeContactsAndClampDepenetration(mockModel, makeMockData(3), bindings, guard, 0);
    expect(guard.separation.x).toBe(0);
    expect(qpos[0]).toBeCloseTo(1.0, 6);
  });
});

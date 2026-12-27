import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { ArenaId, RenderPropState } from '@/contracts';
import { RAD_TO_DEG, RobotManifestRegistry, yawFromQuat } from '../../index';
import {
  MujocoDirectEngine,
  type WorkerLoadSceneRequest,
  type WorkerStepRequest,
} from '../MujocoDirectCore';
import { getDefaultSpawnPose, sampleArenaFloorZ } from '../KinematicFallbackWorld';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
// web/src/sim/physics/__tests__ -> repository root
const REPO_ROOT = path.resolve(THIS_DIR, '../../../../..');
const ASSETS_ROOT = path.join(REPO_ROOT, 'assets');

const registry = new RobotManifestRegistry();

let nextReqId = 1;

function loadRealSceneRequest(
  arenaId: ArenaId,
  profileId: 'wheel_leg' | 'tunnel_sentry',
  robotId: number,
  spawnYawOverride?: number,
): WorkerLoadSceneRequest {
  const arenaDir = path.join(ASSETS_ROOT, 'arenas', arenaId, 'physics');
  const arenaXml = fs.readFileSync(path.join(arenaDir, 'mujoco.xml'), 'utf8');
  const propsPath = path.join(arenaDir, 'props.xml');
  const propsXml = fs.existsSync(propsPath) ? fs.readFileSync(propsPath, 'utf8') : undefined;

  const robotDir = path.join(ASSETS_ROOT, 'robots', profileId);
  const manifest = JSON.parse(fs.readFileSync(path.join(robotDir, 'robot.json'), 'utf8'));
  registry.register(manifest);

  const physicsPath = manifest.physicsPath as string;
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
    spawnPosition: {
      x: spawn.position.x,
      y: spawn.position.y,
      z: floorZ + manifest.standingPose.baseHeightM,
    },
    spawnYawRad: spawnYawOverride ?? spawn.yawRad,
    collisionMeshes,
  };
}

function rollPitchDegFromQuat(q: { x: number; y: number; z: number; w: number }): {
  rollDeg: number;
  pitchDeg: number;
} {
  // Body-to-world 3x3 matrix entries needed for MuJoCo Z-up pitchUp & rollRight
  const { x, y, z, w } = q;
  const rm6 = 2 * (x * z - w * y);
  const rm7 = 2 * (y * z + w * x);
  const rm8 = 1 - 2 * (x * x + y * y);
  const pitchRad = Math.asin(Math.max(-1, Math.min(1, rm6)));
  const rollRad = Math.atan2(rm7, rm8);
  return {
    rollDeg: rollRad * RAD_TO_DEG,
    pitchDeg: pitchRad * RAD_TO_DEG,
  };
}

function makeIdleStep(yawRad: number, overrides: Partial<WorkerStepRequest> = {}): WorkerStepRequest {
  return {
    type: 'step',
    dtSec: 0.016, // 6.4 substeps at 0.0025s -> 100 frames = 640 substeps (1.6s)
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
    ...overrides,
  };
}

function makeTestProps(tSec: number): RenderPropState {
  return {
    redBaseOpening: 0.25,
    blueBaseOpening: 0.5,
    redBaseHp: 5000,
    blueBaseHp: 5000,
    redOutpostAngleRad: tSec * 2.5,
    blueOutpostAngleRad: tSec * 2.5,
    redOutpostHp: 1500,
    blueOutpostHp: 1500,
    redOutpostOwner: 'red',
    blueOutpostOwner: 'blue',
    powerRuneAngleRad: tSec * 1.2,
    powerRuneLitMask: 0x01,
    powerRuneLockedMask: 0,
    powerRuneTeam: 'red',
    stationDoorOpenRed: 0,
    stationDoorOpenBlue: 0,
  };
}

describe('Real Headless mujoco-js WASM Stability Soak Suite (Zero Explosions)', () => {
  const matrix: Array<{
    arenaId: ArenaId;
    profileId: 'wheel_leg' | 'tunnel_sentry';
    team: 'red' | 'blue';
    robotId: number;
    yawRad: number;
  }> = [
    { arenaId: 'lab_flat', profileId: 'wheel_leg', team: 'red', robotId: 3, yawRad: Math.PI },
    { arenaId: 'lab_flat', profileId: 'wheel_leg', team: 'blue', robotId: 103, yawRad: 0 },
    { arenaId: 'lab_flat', profileId: 'tunnel_sentry', team: 'red', robotId: 7, yawRad: Math.PI },
    { arenaId: 'lab_flat', profileId: 'tunnel_sentry', team: 'blue', robotId: 107, yawRad: 0 },
    { arenaId: 'rmuc2027_7v7', profileId: 'wheel_leg', team: 'red', robotId: 3, yawRad: Math.PI },
    { arenaId: 'rmuc2027_7v7', profileId: 'wheel_leg', team: 'blue', robotId: 103, yawRad: 0 },
    { arenaId: 'rmuc2027_7v7', profileId: 'tunnel_sentry', team: 'red', robotId: 7, yawRad: Math.PI },
    { arenaId: 'rmuc2027_7v7', profileId: 'tunnel_sentry', team: 'blue', robotId: 107, yawRad: 0 },
  ];

  for (const c of matrix) {
    it(
      `stays upright & grounded for 640 substeps (1.6s): ${c.profileId} ${c.team} (yaw=${c.yawRad === 0 ? '0' : 'pi'}) on ${c.arenaId}`,
      async () => {
        const engine = new MujocoDirectEngine();
        try {
          const req = loadRealSceneRequest(c.arenaId, c.profileId, c.robotId, c.yawRad);
          const loaded = await engine.loadScene(req);
          expect(loaded.ok, loaded.error).toBe(true);

          let maxAbsRollDeg = 0;
          let maxAbsPitchDeg = 0;
          let minZ = Number.POSITIVE_INFINITY;
          let maxZ = Number.NEGATIVE_INFINITY;
          let maxSpeed = 0;
          let lastState = null;

          // 100 frames * 0.016s = 1.6s = 640 MuJoCo substeps at dt=0.0025s
          for (let f = 0; f < 100; f++) {
            const props = c.arenaId === 'rmuc2027_7v7' ? makeTestProps(f * 0.016) : undefined;
            const st = engine.step(makeIdleStep(c.yawRad, { props }));
            expect(st).not.toBeNull();
            lastState = st!;

            expect(Number.isFinite(st!.position.x)).toBe(true);
            expect(Number.isFinite(st!.position.y)).toBe(true);
            expect(Number.isFinite(st!.position.z)).toBe(true);
            expect(Number.isFinite(st!.linearVelocity.x)).toBe(true);
            expect(Number.isFinite(st!.angularVelocity.z)).toBe(true);

            const { rollDeg, pitchDeg } = rollPitchDegFromQuat(st!.orientation);
            maxAbsRollDeg = Math.max(maxAbsRollDeg, Math.abs(rollDeg));
            maxAbsPitchDeg = Math.max(maxAbsPitchDeg, Math.abs(pitchDeg));
            minZ = Math.min(minZ, st!.position.z);
            maxZ = Math.max(maxZ, st!.position.z);
            maxSpeed = Math.max(
              maxSpeed,
              Math.hypot(st!.linearVelocity.x, st!.linearVelocity.y, st!.linearVelocity.z),
            );
          }

          expect(lastState!.circuitBreakerTrips).toBe(0);
          expect(maxAbsRollDeg).toBeLessThan(15.0);
          expect(maxAbsPitchDeg).toBeLessThan(15.0);
          // Grounded Z sanity (never flies into sky and never falls through floor!)
          expect(minZ).toBeGreaterThan(-0.02);
          expect(maxZ).toBeLessThan(0.65);
          expect(maxSpeed).toBeLessThan(4.0);

          if (c.arenaId === 'rmuc2027_7v7') {
            // All 43+ dynamic prop DOFs must remain strictly pinned with zero droop/drift!
            const propCheck = engine.getPropJointDriftStats();
            expect(propCheck.count).toBeGreaterThan(20);
            expect(propCheck.maxPosDrift).toBeLessThan(1e-6);
            expect(propCheck.maxAbsVel).toBeLessThan(1e-6);
            console.info(
              `[SOAK] ${c.arenaId}/${c.profileId}/${c.team}: maxRoll=${maxAbsRollDeg.toFixed(2)}deg maxPitch=${maxAbsPitchDeg.toFixed(2)}deg z=[${minZ.toFixed(3)},${maxZ.toFixed(3)}]m props=${propCheck.count} drift=${propCheck.maxPosDrift.toExponential(1)}`,
            );
          } else {
            console.info(
              `[SOAK] ${c.arenaId}/${c.profileId}/${c.team}: maxRoll=${maxAbsRollDeg.toFixed(2)}deg maxPitch=${maxAbsPitchDeg.toFixed(2)}deg z=[${minZ.toFixed(3)},${maxZ.toFixed(3)}]m maxSpeed=${maxSpeed.toFixed(2)}m/s`,
            );
          }
        } finally {
          engine.dispose();
        }
      },
      30000,
    );
  }

  it('drives forward cleanly (Red -X, Blue +X) and spins CCW (+) / CW (-) on real MuJoCo WASM', async () => {
    const engine = new MujocoDirectEngine();
    try {
      // 1. Red wheel_leg (yaw = pi): forward drive moves along -X, upright < 15 deg
      const redReq = loadRealSceneRequest('lab_flat', 'wheel_leg', 3, Math.PI);
      const redLoaded = await engine.loadScene(redReq);
      expect(redLoaded.ok, redLoaded.error).toBe(true);

      // Settle 20 frames
      for (let i = 0; i < 20; i++) engine.step(makeIdleStep(Math.PI));
      const startX = engine.step(makeIdleStep(Math.PI))!.position.x;

      // Drive forward 60 frames (~0.96s)
      let maxTiltDeg = 0;
      let endX = startX;
      for (let i = 0; i < 60; i++) {
        const st = engine.step(makeIdleStep(Math.PI, { moveForward: 1 }));
        const { rollDeg, pitchDeg } = rollPitchDegFromQuat(st!.orientation);
        maxTiltDeg = Math.max(maxTiltDeg, Math.abs(rollDeg), Math.abs(pitchDeg));
        endX = st!.position.x;
      }
      expect(endX - startX).toBeLessThan(-1.0); // Moved along -X!
      expect(maxTiltDeg).toBeLessThan(15.0);

      // Signed spin-top CCW (+1) -> positive wz
      let maxCcwWz = 0;
      for (let i = 0; i < 35; i++) {
        const st = engine.step(makeIdleStep(Math.PI, { spinTop: true, spinDirection: 1 }));
        maxCcwWz = Math.max(maxCcwWz, st!.angularVelocity.z);
      }
      expect(maxCcwWz).toBeGreaterThan(2.5);

      // Signed spin-top CW (-1) -> negative wz
      let minCwWz = 0;
      for (let i = 0; i < 45; i++) {
        const st = engine.step(makeIdleStep(Math.PI, { spinTop: true, spinDirection: -1 }));
        minCwWz = Math.min(minCwWz, st!.angularVelocity.z);
      }
      expect(minCwWz).toBeLessThan(-2.5);

      // 2. Blue tunnel_sentry (yaw = 0): forward drive moves along +X
      const blueReq = loadRealSceneRequest('lab_flat', 'tunnel_sentry', 107, 0);
      const blueLoaded = await engine.loadScene(blueReq);
      expect(blueLoaded.ok, blueLoaded.error).toBe(true);

      for (let i = 0; i < 15; i++) engine.step(makeIdleStep(0));
      const blueStartX = engine.step(makeIdleStep(0))!.position.x;
      let blueEndX = blueStartX;
      for (let i = 0; i < 60; i++) {
        const st = engine.step(makeIdleStep(0, { moveForward: 1 }));
        blueEndX = st!.position.x;
      }
      expect(blueEndX - blueStartX).toBeGreaterThan(1.2); // Moved along +X!
    } finally {
      engine.dispose();
    }
  }, 30000);

  it('executes wheel_leg Z/X/C leg height stances and jump impulse + upright landing', async () => {
    const engine = new MujocoDirectEngine();
    try {
      const req = loadRealSceneRequest('lab_flat', 'wheel_leg', 3, Math.PI);
      const loaded = await engine.loadScene(req);
      expect(loaded.ok, loaded.error).toBe(true);

      // Low stance (Z)
      let lowZ = 0;
      for (let i = 0; i < 45; i++) {
        const st = engine.step(makeIdleStep(Math.PI, { legStance: 'low' }));
        lowZ = st!.position.z;
      }

      // High stance (C)
      let highZ = 0;
      for (let i = 0; i < 55; i++) {
        const st = engine.step(makeIdleStep(Math.PI, { legStance: 'high' }));
        highZ = st!.position.z;
      }
      expect(highZ).toBeGreaterThan(lowZ + 0.08);

      // Settle at middle stance, then Jump!
      let midZ = 0;
      for (let i = 0; i < 45; i++) {
        const st = engine.step(makeIdleStep(Math.PI, { legStance: 'middle' }));
        midZ = st!.position.z;
      }

      let peakZ = midZ;
      let maxLandingTiltDeg = 0;
      for (let i = 0; i < 70; i++) {
        const st = engine.step(
          makeIdleStep(Math.PI, {
            legStance: 'middle',
            jump: i === 0,
            jumpJustPressed: i === 0,
            jumpHeightM: 0.45,
          }),
        );
        peakZ = Math.max(peakZ, st!.position.z);
        const { rollDeg, pitchDeg } = rollPitchDegFromQuat(st!.orientation);
        maxLandingTiltDeg = Math.max(maxLandingTiltDeg, Math.abs(rollDeg), Math.abs(pitchDeg));
      }

      expect(peakZ).toBeGreaterThan(midZ + 0.18);
      expect(maxLandingTiltDeg).toBeLessThan(15.0);
    } finally {
      engine.dispose();
    }
  }, 30000);

  it('drives tunnel_sentry DualYawFoldDriver (fold/unfold) and switches robot models with zero MEMFS cache poisoning', async () => {
    const engine = new MujocoDirectEngine();
    try {
      // Load wheel_leg first, then switch to tunnel_sentry, then back to wheel_leg
      const wl1 = await engine.loadScene(loadRealSceneRequest('lab_flat', 'wheel_leg', 3, Math.PI));
      expect(wl1.ok, wl1.error).toBe(true);
      for (let i = 0; i < 15; i++) engine.step(makeIdleStep(Math.PI));

      const ts = await engine.loadScene(loadRealSceneRequest('lab_flat', 'tunnel_sentry', 7, Math.PI));
      expect(ts.ok, ts.error).toBe(true);

      // Standing pose seeded cleanly
      let st = engine.step(makeIdleStep(Math.PI, { wantFold: false }))!;
      expect(st.joints['pitch1_joint']).toBeCloseTo(1.145, 2);
      expect(st.joints['yaw2_joint']).toBeCloseTo(Math.PI * 0.5, 2);
      expect(st.joints['uwb_joint']).toBeCloseTo(-1.145, 2);
      expect(st.joints['pitch2_joint']).toBeCloseTo(-1.145, 1);

      // Fold turret (E)
      for (let i = 0; i < 80; i++) {
        st = engine.step(makeIdleStep(Math.PI, { wantFold: true }))!;
      }
      expect(st.isFolded).toBe(true);
      expect(st.joints['yaw2_joint']).toBeCloseTo(0, 2);
      expect(st.joints['pitch1_joint']).toBeCloseTo(0.1, 2);
      expect(st.joints['uwb_joint']).toBeCloseTo(-0.1, 2);
      // Turret stays level (pitch2 ≈ -pitch1 when gimbalPitchRad = 0)
      expect(st.joints['pitch2_joint']).toBeCloseTo(-0.1, 1);

      // Unfold turret (Q)
      for (let i = 0; i < 80; i++) {
        st = engine.step(makeIdleStep(Math.PI, { wantFold: false }))!;
      }
      expect(st.isFolded).toBe(false);
      expect(st.joints['pitch1_joint']).toBeCloseTo(1.145, 2);
      expect(st.joints['yaw2_joint']).toBeCloseTo(Math.PI * 0.5, 2);

      // Switch BACK to wheel_leg (same base_link_col.stl filename, different mesh!) — must stay clean!
      const wl2 = await engine.loadScene(loadRealSceneRequest('lab_flat', 'wheel_leg', 3, Math.PI));
      expect(wl2.ok, wl2.error).toBe(true);
      let maxTiltDeg = 0;
      for (let i = 0; i < 60; i++) {
        const s = engine.step(makeIdleStep(Math.PI))!;
        const { rollDeg, pitchDeg } = rollPitchDegFromQuat(s.orientation);
        maxTiltDeg = Math.max(maxTiltDeg, Math.abs(rollDeg), Math.abs(pitchDeg));
      }
      expect(maxTiltDeg).toBeLessThan(15.0);
      expect(Math.abs(yawFromQuat(engine.step(makeIdleStep(Math.PI))!.orientation))).toBeGreaterThan(2.5);
    } finally {
      engine.dispose();
    }
  }, 30000);

  it('spawns upright with zero wall/plinth/highland clipping across ALL 3V3 (left/center/right facing +Y/-Y) and 7V7 rear formation slots + setPose reset', async () => {
    const cases: Array<{
      arenaId: ArenaId;
      profileId: 'wheel_leg' | 'tunnel_sentry';
      robotId: number;
      expectedYaw: number;
    }> = [
      { arenaId: 'rmul2027_3v3', profileId: 'tunnel_sentry', robotId: 7, expectedYaw: Math.PI / 2 },
      { arenaId: 'rmul2027_3v3', profileId: 'wheel_leg', robotId: 3, expectedYaw: Math.PI / 2 },
      { arenaId: 'rmul2027_3v3', profileId: 'wheel_leg', robotId: 1, expectedYaw: Math.PI / 2 },
      { arenaId: 'rmul2027_3v3', profileId: 'tunnel_sentry', robotId: 107, expectedYaw: -Math.PI / 2 },
      { arenaId: 'rmul2027_3v3', profileId: 'wheel_leg', robotId: 101, expectedYaw: -Math.PI / 2 },
      { arenaId: 'rmuc2027_7v7', profileId: 'wheel_leg', robotId: 4, expectedYaw: Math.PI },
      { arenaId: 'rmuc2027_7v7', profileId: 'wheel_leg', robotId: 1, expectedYaw: Math.PI },
    ];

    const engine = new MujocoDirectEngine();
    try {
      for (const c of cases) {
        const req = loadRealSceneRequest(c.arenaId, c.profileId, c.robotId);
        const loaded = await engine.loadScene(req);
        expect(loaded.ok, `${c.arenaId} #${c.robotId}: ${loaded.error}`).toBe(true);
        expect(req.spawnYawRad).toBeCloseTo(c.expectedYaw, 5);

        let maxTiltDeg = 0;
        let last = null;
        for (let f = 0; f < 45; f++) {
          const st = engine.step(makeIdleStep(req.spawnYawRad))!;
          last = st;
          const { rollDeg, pitchDeg } = rollPitchDegFromQuat(st.orientation);
          maxTiltDeg = Math.max(maxTiltDeg, Math.abs(rollDeg), Math.abs(pitchDeg));
        }
        expect(last!.circuitBreakerTrips, `${c.arenaId} #${c.robotId}`).toBe(0);
        expect(maxTiltDeg, `${c.arenaId} #${c.robotId} tilt`).toBeLessThan(15.0);
        expect(Math.hypot(last!.position.x - req.spawnPosition.x, last!.position.y - req.spawnPosition.y)).toBeLessThan(0.25);

        // Verify setPose reset snaps back cleanly from an offset location with zero drift/explosion
        engine.setPose({
          type: 'set-pose',
          position: req.spawnPosition,
          yawRad: req.spawnYawRad,
          gimbalWorldYawRad: req.spawnYawRad,
          gimbalPitchRad: 0,
        });
        const afterReset = engine.step(makeIdleStep(req.spawnYawRad))!;
        expect(afterReset.circuitBreakerTrips).toBe(0);
        expect(afterReset.position.x).toBeCloseTo(req.spawnPosition.x, 1);
        expect(afterReset.position.y).toBeCloseTo(req.spawnPosition.y, 1);
      }
    } finally {
      engine.dispose();
    }
  }, 60000);
});

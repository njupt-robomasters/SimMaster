import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { ArenaId, DirectControlInput } from '@/contracts';
import {
  quatFromAxisAngle,
  RAD_TO_DEG,
  RobotManifestRegistry,
  vec3,
  WebLocalSession,
} from '../../index';
import {
  composeCombinedSceneXml,
  MujocoDirectEngine,
  type MujocoWorkerInbound,
  type WorkerLoadSceneRequest,
  type WorkerRobotObstacle,
  type WorkerStepRequest,
} from '../MujocoDirectCore';
import {
  getDefaultSpawnPose,
  KinematicFallbackWorld,
  sampleArenaFloorZ,
} from '../KinematicFallbackWorld';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../../../../..');
const ASSETS_ROOT = path.join(REPO_ROOT, 'assets');

const registry = new RobotManifestRegistry();
let nextReqId = 100;

function loadRealSceneRequest(
  arenaId: ArenaId,
  profileId: 'wheel_leg' | 'tunnel_sentry',
  robotId: number,
  spawnOverride?: { x: number; y: number; yawRad: number },
  remoteObstacles?: readonly WorkerRobotObstacle[],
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

  const defaultSpawn = getDefaultSpawnPose(arenaId, robotId);
  const x = spawnOverride?.x ?? defaultSpawn.position.x;
  const y = spawnOverride?.y ?? defaultSpawn.position.y;
  const yawRad = spawnOverride?.yawRad ?? defaultSpawn.yawRad;
  const floorZ = sampleArenaFloorZ(arenaId, x, y);

  return {
    type: 'load-scene',
    requestId: nextReqId++,
    arenaId,
    arenaXml,
    propsXml,
    robotXml,
    robotManifest: manifest,
    spawnPosition: {
      x,
      y,
      z: floorZ + manifest.standingPose.baseHeightM,
    },
    spawnYawRad: yawRad,
    collisionMeshes,
    remoteObstacles,
  };
}

function makeDriveStep(
  yawRad: number,
  overrides: Partial<WorkerStepRequest> = {},
): WorkerStepRequest {
  return {
    type: 'step',
    dtSec: 0.016,
    moveForward: 0,
    moveRight: 0,
    spinTop: false,
    spinDirection: 0,
    jump: false,
    jumpJustPressed: false,
    legStance: 'low',
    wantFold: false,
    gimbalWorldYawRad: yawRad,
    gimbalPitchRad: 0,
    driveCutActive: false,
    jumpHeightM: 0.45,
    wheelFriction: 1.0,
    maxSpeedMps: 3.5,
    ...overrides,
  };
}

function makeControlInput(overrides: Partial<DirectControlInput> = {}): DirectControlInput {
  return {
    moveForward: 0,
    moveRight: 0,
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

function makeRealAssetsFetch(): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const raw = typeof input === 'string' ? input : input.toString();
    const cleaned = raw.replace(/^\.?\/*assets\//i, '').replace(/^\/+/, '');
    const fullPath = path.join(ASSETS_ROOT, ...cleaned.split('/'));
    if (!fs.existsSync(fullPath)) {
      return new Response('Not found', { status: 404 });
    }
    const bytes = fs.readFileSync(fullPath);
    return new Response(bytes, { status: 200 });
  }) as unknown as typeof fetch;
}

/**
 * In-process synchronous-step bridge wrapping the REAL `MujocoDirectEngine` WASM instance
 * as a Web Worker so `WebLocalSession` + `PhysicsBridge` can be tested end-to-end in Vitest.
 */
class InProcessRealMujocoWorker {
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: ((ev: ErrorEvent) => void) | null = null;
  onmessageerror: ((ev: MessageEvent) => void) | null = null;
  readonly engine = new MujocoDirectEngine();
  readonly postedStepObstacles: Array<readonly WorkerRobotObstacle[] | undefined> = [];
  private loadPromise: Promise<void> = Promise.resolve();

  postMessage(msg: MujocoWorkerInbound): void {
    switch (msg.type) {
      case 'load-scene':
        this.loadPromise = this.engine.loadScene(msg).then((resp) => {
          this.onmessage?.({ data: resp } as MessageEvent);
        });
        break;
      case 'step': {
        this.postedStepObstacles.push(msg.remoteObstacles);
        const resp = this.engine.step(msg);
        if (resp) {
          this.onmessage?.({ data: resp } as MessageEvent);
        }
        break;
      }
      case 'set-pose':
        this.engine.setPose(msg);
        break;
      case 'dispose':
        this.engine.dispose();
        break;
    }
  }

  async waitForSceneLoaded(): Promise<void> {
    await this.loadPromise;
  }

  terminate(): void {
    this.engine.dispose();
  }
}

describe('Robot-to-Robot Collision Parity (Legacy .NET SimMaster 1:1)', () => {
  it('keeps MuJoCo prop transforms live while the local robot is driven exclusively by HIL', async () => {
    const worker = new InProcessRealMujocoWorker();
    const session = new WebLocalSession({
      enableWasmWorker: true, workerFactory: () => worker as unknown as Worker,
      fetchImpl: makeRealAssetsFetch(), reportPhysicsErrorsToStore: false,
    });
    try {
      await session.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 3);
      const physics = session.getPhysicsBridge();
      await physics.waitForPendingLoad();
      await worker.waitForSceneLoaded();
      expect(physics.isWasmReady()).toBe(true);
      const collider = physics.getArenaCollider()!;
      const updated = vi.spyOn(collider, 'updateDynamicPropTransforms');
      session.stepFrame(1 / 60);
      const lastDirectTime = worker.engine.getCurrentState()!.simTimeSec;
      session.setExternalLocalPose({
        robotId: 3, arenaId: 'rmuc2027_7v7', profileId: 'wheel_leg',
        position: vec3(3.2, 0, 0.65), orientation: quatFromAxisAngle(vec3(0, 0, 1), 0),
        linearVelocity: vec3(0, 0, 0), angularVelocity: vec3(0, 0, 0),
        isGrounded: true, gimbalYawRad: 0, gimbalPitchRad: 0, joints: { gimbal_yaw_joint: 0 },
      });
      updated.mockClear();
      const sent = vi.spyOn(worker, 'postMessage');
      for (let i = 0; i < 45; i++) session.stepFrame(0.05);
      expect(sent).not.toHaveBeenCalled();
      expect(updated).not.toHaveBeenCalled();
      collider.raycast(vec3(0, 0, 2), vec3(0, 0, -1));
      collider.raycast(vec3(0, 0, 2), vec3(0, 0, -1));
      expect(updated).toHaveBeenCalledTimes(1);
      expect(worker.engine.getCurrentState()!.simTimeSec).toBe(lastDirectTime);
      expect(physics.getRobotState(3)?.position).toEqual(vec3(3.2, 0, 0.65));
      const self = session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!;
      expect(self.buffs.filter((b) => b.kind === 0)).toMatchObject([{ value: 0.25, isSustainedActive: true }]);
      session.setControlSource('direct');
      session.stepFrame(1 / 60);
      expect(updated).toHaveBeenCalledTimes(2);
      expect(worker.engine.getCurrentState()!.simTimeSec).toBeGreaterThan(lastDirectTime);
      expect(worker.engine.getCurrentState()!.position.x).toBeCloseTo(3.2, 1);

      // Compare every dynamic geom center and orientation against the actual MuJoCo model.
      // Include offsets, clamping, mirrored chains, nested hinges and prismatic joints.
      const initial = session.getLatestRenderFrame().props;
      for (const f of [0.15, 0.5, 1, -0.8, 0]) {
        const props = {
          ...initial, redBaseOpening: f, blueBaseOpening: 1 - f, stationDoorOpenRed: f, stationDoorOpenBlue: 1 - f,
          redBaseCrownOffsetMm: f * 300, blueBaseCrownOffsetMm: -f * 240,
          redOutpostAngleRad: f * 6, blueOutpostAngleRad: -f * 5, powerRuneAngleRad: f * 7,
          redCoreTurnDeg: f * 85, blueCoreTurnDeg: -f * 35,
          redCoreJoints: { shoulder: f * 30, elbow: f * 36, wrist: f * 25, yaw: -f * 23, spin: f * 54, roll: f * 90 },
          blueCoreJoints: { lift: f * 210, pitch: f * 56, elbow: -f * 25, wrist: f * 10, roll: f * 10 },
        };
        collider.setExternalProps(props);
        updated.mockClear();
        collider.raycast(vec3(0, 0, 2), vec3(0, 0, -1));
        collider.setExternalProps({ ...props, redBaseHp: 1 });
        collider.raycast(vec3(0, 0, 2), vec3(0, 0, -1));
        expect(updated).toHaveBeenCalledTimes(1);
        const actual = updated.mock.calls[0][0];
        const reference = worker.engine.step(makeDriveStep(0, { props, dtSec: 0.002 }))!.dynamicPropTransforms!;
        expect(reference.length).toBeGreaterThan(13);
        expect(actual.length).toBe(reference.length);
        for (let i = 0; i < actual.length; i++) {
          expect(actual[i], `geom ${reference[i - i % 13]} channel ${i % 13} at ${f}`).toBeCloseTo(reference[i], 5);
        }
      }
    } finally {
      session.dispose();
    }
  }, 30000);

  it('generates MuJoCo composite XML with robot conaffinity bit 2 (5) and 13 zero-DOF mocap obstacle proxies', () => {
    const wlReq = loadRealSceneRequest('lab_flat', 'wheel_leg', 3);
    const wlXml = composeCombinedSceneXml(wlReq, '/working/test_wl');

    // Robot geoms carry contype="2" and conaffinity="5" (arena bit 0 | remote obstacle bit 2)
    expect(wlXml).toContain('name="chassis_guard"');
    expect(wlXml).toMatch(/name="chassis_guard"[^>]*contype="2"[^>]*conaffinity="5"/);
    expect(wlXml).toMatch(/name="base_link_col_geom"[^>]*contype="2"[^>]*conaffinity="5"/);
    expect(wlXml).toMatch(/name="left_wheel_link_col_cyl"[^>]*contype="2"[^>]*conaffinity="5"/);

    // 13 parked mocap obstacle proxies compiled with non-zero broadphase mask (4/2) matching native SimMaster.Physics
    for (let i = 0; i < 13; i++) {
      expect(wlXml).toContain(`<body name="remote_${i}" mocap="true"`);
      expect(wlXml).toContain(
        `<geom name="remote_${i}_geom" type="cylinder" size="0.28 0.25" contype="4" conaffinity="2" group="2" friction="0.15 0.005 0.001" solref="0.006 1" solimp="0.95 0.99 0.001" />`,
      );
    }

    // Also verifies tunnel_sentry and preserves explicit contype="0" conaffinity="0" visual/ray geoms
    const tsReq = loadRealSceneRequest('lab_flat', 'tunnel_sentry', 7);
    const tsXml = composeCombinedSceneXml(tsReq, '/working/test_ts');
    expect(tsXml).toMatch(/name="base_link_col_geom"[^>]*contype="2"[^>]*conaffinity="5"/);

    const customXml = composeCombinedSceneXml(
      {
        ...wlReq,
        robotXml: `<mujoco><worldbody><body name="base_link"><freejoint name="root_free"/><geom name="ray_only" type="box" size="0.1 0.1 0.1" contype="0" conaffinity="0"/><geom name="self_col" type="box" size="0.1 0.1 0.1" contype="2" conaffinity="3"/></body></worldbody></mujoco>`,
      },
      '/working/test_custom',
    );
    expect(customXml).toMatch(/name="ray_only"[^>]*contype="0"[^>]*conaffinity="0"/);
    expect(customXml).toMatch(/name="self_col"[^>]*contype="2"[^>]*conaffinity="7"/);
  });

  it('REAL MuJoCo WASM: driving wheel_leg & tunnel_sentry at 3.5 m/s straight into another robot blocks cleanly with zero NaN, zero circuit-breaker trips, and clears cleanly when obstacle is removed', async () => {
    const engine = new MujocoDirectEngine();
    try {
      // --- Case 1: wheel_leg (Blue 103 at x=-2.0 facing +X) driving at 3.5 m/s into standing obstacle at x=-0.4 ---
      const obstacleX = -0.4;
      const standingObstacle: WorkerRobotObstacle = {
        robotId: 3,
        position: { x: obstacleX, y: 0, z: 0.28 },
        orientation: { x: 0, y: 0, z: 0, w: 1 },
        radiusM: 0.28,
        halfHeightM: 0.28,
        pushable: true,
      };

      const wlReq = loadRealSceneRequest(
        'lab_flat',
        'wheel_leg',
        103,
        { x: -2.0, y: 0, yawRad: 0 },
        [standingObstacle],
      );
      const loaded = await engine.loadScene(wlReq);
      expect(loaded.ok, loaded.error).toBe(true);
      expect(engine.getActiveRemoteObstacleCount()).toBe(1);

      // Verify remote mocap proxies NEVER leak into extracted ArenaBallisticsCollider!
      const colliderGeoms = loaded.arenaCollider?.geoms ?? [];
      expect(colliderGeoms.some((g) => g.name.startsWith('remote_'))).toBe(false);

      const sync = vi.spyOn(engine, 'syncRemoteObstacles');
      // Drive straight forward (+X) at 3.5 m/s for 90 frames (~1.44s) — without collision robot would reach x ≈ +2.5m!
      let minCenterDist = Number.POSITIVE_INFINITY;
      let maxAbsTiltDeg = 0;
      let maxPushSpeed = 0;
      let lastState = null;

      for (let f = 0; f < 90; f++) {
        const st = engine.step(
          makeDriveStep(0, {
            moveForward: 1,
            maxSpeedMps: 3.5,
            legStance: f >= 50 && f < 70 ? 'high' : 'low', // Also stress wheel-leg stance change during contact!
            remoteObstacles: [standingObstacle],
          }),
        )!;
        lastState = st;

        // Zero NaN across pose, velocity, joints, and energy telemetry
        expect(Number.isFinite(st.position.x)).toBe(true);
        expect(Number.isFinite(st.position.y)).toBe(true);
        expect(Number.isFinite(st.position.z)).toBe(true);
        expect(Number.isFinite(st.linearVelocity.x)).toBe(true);
        expect(Number.isFinite(st.linearVelocity.y)).toBe(true);
        expect(Number.isFinite(st.linearVelocity.z)).toBe(true);
        expect(Number.isFinite(st.chassisPowerWatts)).toBe(true);
        expect(Number.isFinite(st.bufferEnergyJ)).toBe(true);
        expect(Number.isFinite(st.superCapEnergyJ)).toBe(true);

        const dist = Math.hypot(st.position.x - obstacleX, st.position.y);
        minCenterDist = Math.min(minCenterDist, dist);

        const { rollDeg, pitchDeg } = rollPitchDegFromQuat(st.orientation);
        maxAbsTiltDeg = Math.max(maxAbsTiltDeg, Math.abs(rollDeg), Math.abs(pitchDeg));

        if (st.pushedObstacles) {
          for (const push of st.pushedObstacles) {
            if (push.robotId === 3) {
              expect(push.normalX).toBeGreaterThan(0.5);
              maxPushSpeed = Math.max(maxPushSpeed, push.pushSpeedMps);
            }
          }
        }
      }

      expect(sync).toHaveBeenCalledTimes(1);
      // Solid blocking: robot reached the obstacle (x > -1.3) and NEVER passed through (dist >= 0.54m, x < obstacleX - 0.52)
      expect(lastState!.position.x).toBeGreaterThan(-1.3);
      expect(lastState!.position.x).toBeLessThan(obstacleX - 0.52);
      expect(minCenterDist).toBeGreaterThanOrEqual(0.54);
      expect(maxPushSpeed).toBeGreaterThan(0.5);
      expect(lastState!.circuitBreakerTrips).toBe(0);
      expect(maxAbsTiltDeg).toBeLessThan(20.0);

      // --- Case 2: Remove obstacle (dead/offline robot) -> ZERO invisible wall, robot drives straight past x = -0.4 ---
      for (let f = 0; f < 65; f++) {
        lastState = engine.step(
          makeDriveStep(0, {
            moveForward: 1,
            maxSpeedMps: 3.5,
            remoteObstacles: [],
          }),
        )!;
      }
      expect(engine.getActiveRemoteObstacleCount()).toBe(0);
      expect(lastState!.position.x).toBeGreaterThan(obstacleX + 0.8);
      expect(lastState!.circuitBreakerTrips).toBe(0);

      // --- Case 3: setPose right on top of an obstacle cleanly separates without explosion ---
      engine.setPose({
        type: 'set-pose',
        position: { x: obstacleX, y: 0, z: 0.2 },
        yawRad: 0,
        remoteObstacles: [standingObstacle],
      });
      const afterOverlapSet = engine.step(
        makeDriveStep(0, { moveForward: 0, remoteObstacles: [standingObstacle] }),
      )!;
      expect(Math.hypot(afterOverlapSet.position.x - obstacleX, afterOverlapSet.position.y)).toBeGreaterThanOrEqual(0.52);
      expect(afterOverlapSet.circuitBreakerTrips).toBe(0);

      // --- Case 4: tunnel_sentry (omni mecanum) also collides solidly at 3.5 m/s ---
      const tsReq = loadRealSceneRequest(
        'lab_flat',
        'tunnel_sentry',
        107,
        { x: -2.0, y: 0, yawRad: 0 },
        [standingObstacle],
      );
      const tsLoaded = await engine.loadScene(tsReq);
      expect(tsLoaded.ok, tsLoaded.error).toBe(true);

      let tsMinDist = Number.POSITIVE_INFINITY;
      let tsLast = null;
      for (let f = 0; f < 80; f++) {
        tsLast = engine.step(
          makeDriveStep(0, {
            moveForward: 1,
            maxSpeedMps: 3.5,
            remoteObstacles: [standingObstacle],
          }),
        )!;
        tsMinDist = Math.min(tsMinDist, Math.hypot(tsLast.position.x - obstacleX, tsLast.position.y));
      }
      expect(tsLast!.position.x).toBeGreaterThan(-1.35);
      expect(tsLast!.position.x).toBeLessThan(obstacleX - 0.52);
      expect(tsMinDist).toBeGreaterThanOrEqual(0.54);
      expect(tsLast!.circuitBreakerTrips).toBe(0);
    } finally {
      engine.dispose();
    }
  }, 45000);

  it('End-to-End WebLocalSession + Real MuJoCo WASM Worker: pushes standing solo robot, blocks on multiplayer remote robot, and ignores dead/reset robots', async () => {
    const worker = new InProcessRealMujocoWorker();
    const session = new WebLocalSession({
      enableWasmWorker: true,
      autoRunLoop: false,
      reportPhysicsErrorsToStore: false,
      workerFactory: () => worker as unknown as Worker,
      fetchImpl: makeRealAssetsFetch(),
    });

    try {
      await session.startArena('lab_flat', 'default_studio', 'wheel_leg', 103);
      await session.getPhysicsBridge().waitForPendingLoad();
      await worker.waitForSceneLoaded();
      expect(session.getPhysicsBridge().isWasmReady()).toBe(true);

      // Place local Blue 103 at (-2.0, 0) facing +X (yaw=0) and force-spawn standing Red 3 at (-0.6, 0)
      session.applyRefereeCommand('force_login_robot', 3);
      const fb = session.getPhysicsBridge().getFallbackWorld();
      fb.setRobotPoseDirect(
        3,
        vec3(-0.6, 0, 0.2),
        quatFromAxisAngle(vec3(0, 0, 1), Math.PI),
      );
      session.getPhysicsBridge().placeRobotAtSpawn(103, {
        position: vec3(-2.0, 0, 0.2),
        yawRad: 0,
      });

      // 1. Solo mode: drive Blue 103 straight into standing Red 3 at 3.5 m/s -> collides & pushes Red 3 forward!
      let minSoloDist = Number.POSITIVE_INFINITY;
      for (let i = 0; i < 85; i++) {
        session.pushInput(makeControlInput({ moveForward: 1 }));
        session.stepFrame(0.016);
        const s103 = session.getPhysicsBridge().getRobotState(103)!;
        const s3 = session.getPhysicsBridge().getRobotState(3)!;
        expect(Number.isFinite(s103.position.x)).toBe(true);
        expect(Number.isFinite(s3.position.x)).toBe(true);
        minSoloDist = Math.min(
          minSoloDist,
          Math.hypot(s103.position.x - s3.position.x, s103.position.y - s3.position.y),
        );
      }

      const afterSolo103 = session.getPhysicsBridge().getRobotState(103)!;
      const afterSolo3 = session.getPhysicsBridge().getRobotState(3)!;
      expect(minSoloDist).toBeGreaterThanOrEqual(0.52);
      // Standing Red 3 was physically pushed forward along +X (started at -0.6)
      expect(afterSolo3.position.x).toBeGreaterThan(-0.35);
      expect(afterSolo103.position.x).toBeLessThan(afterSolo3.position.x - 0.5);
      expect(worker.engine.getCircuitBreakerTrips()).toBe(0);

      // 2. Multiplayer remote robot: Red 3 driven authoritatively by `remoteMotion` at x = 2.0 -> blocks Blue 103 cleanly
      const remoteAnchorX = 2.0;
      session.getPhysicsBridge().placeRobotAtSpawn(103, {
        position: vec3(0.6, 0, 0.2),
        yawRad: 0,
      });
      const remoteMotion = [
        {
          robotId: 3,
          position: vec3(remoteAnchorX, 0, 0.2),
          orientation: quatFromAxisAngle(vec3(0, 0, 1), Math.PI),
          linearVelocity: vec3(0, 0, 0),
          angularVelocity: vec3(0, 0, 0),
        },
      ];
      let minMpDist = Number.POSITIVE_INFINITY;
      for (let i = 0; i < 75; i++) {
        session.pushInput(makeControlInput({ moveForward: 1 }));
        session.stepFrame(0.016, { remoteMotion });
        const s103 = session.getPhysicsBridge().getRobotState(103)!;
        const s3 = session.getPhysicsBridge().getRobotState(3)!;
        expect(s3.position.x).toBeCloseTo(remoteAnchorX, 4);
        minMpDist = Math.min(
          minMpDist,
          Math.hypot(s103.position.x - s3.position.x, s103.position.y - s3.position.y),
        );
      }
      expect(minMpDist).toBeGreaterThanOrEqual(0.54);
      expect(session.getPhysicsBridge().getRobotState(103)!.position.x).toBeLessThan(
        remoteAnchorX - 0.52,
      );

      // 3. Kill Red 3 (`set_hp 3 0`) -> dead robot MUST NOT block as an invisible wall!
      session.applyRefereeCommand('set_hp', 3, 0);
      expect(
        session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)?.isAlive,
      ).toBe(false);

      for (let i = 0; i < 65; i++) {
        session.pushInput(makeControlInput({ moveForward: 1 }));
        session.stepFrame(0.016, { remoteMotion });
      }
      expect(worker.engine.getActiveRemoteObstacleCount()).toBe(0);
      expect(session.getPhysicsBridge().getRobotState(103)!.position.x).toBeGreaterThan(
        remoteAnchorX + 0.7,
      );

      // 4. `reset_match` removes forced robot & clears all stale proxy obstacles
      session.applyRefereeCommand('reset_match');
      session.stepFrame(0.016);
      expect(session.getPhysicsBridge().getRobotState(3)).toBeNull();
      expect(worker.engine.getActiveRemoteObstacleCount()).toBe(0);
      expect(worker.engine.getCircuitBreakerTrips()).toBe(0);
    } finally {
      session.dispose();
    }
  }, 45000);

  it('KinematicFallbackWorld & headless WebLocalSession: solid separation, pushing with friction stop, teammate collision, dead/offline exclusion, and reset cleanup', async () => {
    // 1. Standalone KinematicFallbackWorld direct test (wheel_leg vs tunnel_sentry teammate & enemy)
    const world = new KinematicFallbackWorld();
    world.setArena('lab_flat');
    const wl = registry.getSync('wheel_leg');
    const ts = registry.getSync('tunnel_sentry');

    world.spawnRobot(103, wl, { position: vec3(-1.5, 0, 0), yawRad: 0 });
    world.spawnRobot(107, ts, { position: vec3(0.0, 0, 0), yawRad: 0 });

    const expectedMinSep = wl.standingPose.collisionRadiusM + ts.standingPose.collisionRadiusM; // 0.28 + 0.323 = 0.603m
    let minFallbackDist = Number.POSITIVE_INFINITY;

    for (let i = 0; i < 80; i++) {
      world.step(103, 0.016, 0.016, makeControlInput({ moveForward: 1 }), false, false);
      const a = world.getRobotState(103)!;
      const b = world.getRobotState(107)!;
      expect(Number.isFinite(a.position.x)).toBe(true);
      expect(Number.isFinite(b.position.x)).toBe(true);
      minFallbackDist = Math.min(
        minFallbackDist,
        Math.hypot(a.position.x - b.position.x, a.position.y - b.position.y),
      );
    }

    const pushedTeammate = world.getRobotState(107)!;
    const localAfterPush = world.getRobotState(103)!;
    expect(minFallbackDist).toBeGreaterThanOrEqual(expectedMinSep - 1e-4);
    expect(pushedTeammate.position.x).toBeGreaterThan(0.5);
    expect(localAfterPush.position.x).toBeLessThanOrEqual(pushedTeammate.position.x - expectedMinSep + 1e-4);

    // Stop driving -> pushed standing robot smoothly decelerates to rest via ground friction
    for (let i = 0; i < 40; i++) {
      world.step(103, 0.016, 0.016, makeControlInput({ moveForward: 0 }), false, false);
    }
    const settledTeammate = world.getRobotState(107)!;
    expect(Math.hypot(settledTeammate.linearVelocity.x, settledTeammate.linearVelocity.y)).toBeLessThan(0.05);

    // 2. Headless WebLocalSession: offline unspawned robots & dead robots NEVER act as invisible walls
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    try {
      await session.startArena('lab_flat', 'default_studio', 'wheel_leg', 103);
      const fb = session.getPhysicsBridge().getFallbackWorld();

      // Offline Red 3 exists in fallback additionalRobots at (2.0, -0.9), NOT online -> Blue 103 passes freely
      fb.setRobotPoseDirect(103, vec3(0.8, -0.9, 0.2), quatFromAxisAngle(vec3(0, 0, 1), 0));
      fb.setGimbalAngles(103, 0, 0);
      for (let i = 0; i < 70; i++) {
        session.pushInput(makeControlInput({ moveForward: 1 }));
        session.stepFrame(0.016);
      }
      expect(session.getPhysicsBridge().getRobotState(103)!.position.x).toBeGreaterThan(2.6);

      // Force-login Red 3 right ahead of Blue 103's current position with remoteMotion -> blocks cleanly!
      session.applyRefereeCommand('force_login_robot', 3);
      fb.setRobotPoseDirect(103, vec3(2.6, -0.9, 0.2), quatFromAxisAngle(vec3(0, 0, 1), 0), undefined, vec3(0, 0, 0));
      fb.setGimbalAngles(103, 0, 0);
      const remoteWall = [
        {
          robotId: 3,
          position: vec3(4.0, -0.9, 0.2),
          orientation: quatFromAxisAngle(vec3(0, 0, 1), Math.PI),
          linearVelocity: vec3(0, 0, 0),
          angularVelocity: vec3(0, 0, 0),
        },
      ];
      let minSessionDist = Number.POSITIVE_INFINITY;
      for (let i = 0; i < 80; i++) {
        session.pushInput(makeControlInput({ moveForward: 1 }));
        session.stepFrame(0.016, { remoteMotion: remoteWall });
        const s103 = session.getPhysicsBridge().getRobotState(103)!;
        const s3 = session.getPhysicsBridge().getRobotState(3)!;
        minSessionDist = Math.min(
          minSessionDist,
          Math.hypot(s103.position.x - s3.position.x, s103.position.y - s3.position.y),
        );
      }
      expect(minSessionDist).toBeGreaterThanOrEqual(wl.standingPose.collisionRadiusM * 2 - 1e-4);
      expect(session.getPhysicsBridge().getRobotState(103)!.position.x).toBeLessThanOrEqual(
        4.0 - wl.standingPose.collisionRadiusM * 2 + 0.01,
      );

      // Kill Red 3 (`set_hp 3 0`) -> dead robot no longer blocks!
      session.applyRefereeCommand('set_hp', 3, 0);
      for (let i = 0; i < 65; i++) {
        session.pushInput(makeControlInput({ moveForward: 1 }));
        session.stepFrame(0.016, { remoteMotion: remoteWall });
      }
      expect(session.getPhysicsBridge().getRobotState(103)!.position.x).toBeGreaterThan(4.8);

      // Reset match clears forced robot & restores clean spawn
      session.applyRefereeCommand('reset_match');
      expect(session.getPhysicsBridge().getRobotState(3)).toBeNull();
    } finally {
      session.dispose();
    }
  });
});

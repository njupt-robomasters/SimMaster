import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DirectControlInput } from '@/contracts';
import { offlineLogger } from '@/logging';
import { reportPhysicsErrorToStore } from '@/app/SimMasterRuntime';
import { useAppStore } from '@/store';
import { WebLocalSession } from '../WebLocalSession';
import { MujocoDirectEngine } from '../physics/MujocoDirectCore';
import { PhysicsBridge } from '../physics/PhysicsBridge';
import { RefereeBuffSource } from '../referee/RuleSet2027';
import { formatOfficialBuffItems } from '@/ui/hud/utils/matchEconomyAndBuffs';
import { RobotManifestRegistry } from '../RobotManifestRegistry';
import type { MujocoWorkerOutbound, WorkerLoadSceneRequest, WorkerResetPoseRequest } from '../physics/mujoco.worker';

const FORWARD_INPUT: DirectControlInput = {
  moveForward: 1,
  moveRight: 0,
  gimbalYawDeltaRad: 0,
  gimbalPitchDeltaRad: 0,
  firePrimary: false,
  fireSecondary: false,
  spinTop: false,
  jump: false,
  crouchOrFold: false,
  cameraMode: 1,
  freeFlyUp: 0,
  freeFlyFast: false,
};

class MockWorker {
  onmessage: ((ev: MessageEvent<MujocoWorkerOutbound>) => void) | null = null;
  onerror: ((ev: ErrorEvent) => void) | null = null;
  onmessageerror: ((ev: MessageEvent) => void) | null = null;
  readonly posted: unknown[] = [];
  terminated = false;

  postMessage(msg: unknown): void {
    this.posted.push(msg);
  }

  terminate(): void {
    this.terminated = true;
  }

  emitMessage(data: MujocoWorkerOutbound): void {
    this.onmessage?.({ data } as MessageEvent<MujocoWorkerOutbound>);
  }

  emitError(message: string): void {
    this.onerror?.({ message } as ErrorEvent);
  }
}

function makeSuccessFetch(): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('.xml')) {
      return new Response('<mujoco><worldbody></worldbody></mujoco>', { status: 200 });
    }
    return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
  }) as unknown as typeof fetch;
}

describe('PhysicsBridge & WebLocalSession — Strict MuJoCo WASM Failure Reporting (Zero Silent Fallback Masking)', () => {
  beforeEach(() => {
    useAppStore.getState().resetStore();
  });

  it('surfaces explicit physicsError + Toast + ERROR log when Worker is unavailable in production mode, and NEVER silently drives via KinematicFallbackWorld', async () => {
    const logSpy = vi.spyOn(offlineLogger, 'error');
    const errors: string[] = [];

    const session = new WebLocalSession({
      enableWasmWorker: true,
      autoRunLoop: false,
      onPhysicsErrorChange: reportPhysicsErrorToStore,
      onPhysicsError: (err) => errors.push(err.userMessage),
    });

    await session.startArena('lab_flat', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);

    const startPos = { ...session.getPhysicsBridge().getRobotState(3)!.position };

    // Apply strong forward drive input for 20 frames -> MUST NOT silently move via KinematicFallbackWorld!
    session.pushInput(FORWARD_INPUT);
    for (let i = 0; i < 20; i += 1) {
      session.stepFrame(0.02);
    }
    const endPos = session.getPhysicsBridge().getRobotState(3)!.position;
    expect(Math.hypot(endPos.x - startPos.x, endPos.y - startPos.y)).toBeLessThan(1e-6);

    // Explicit diagnostics surfaced to store, toast & offlineLogger
    const err = session.getPhysicsError();
    expect(err).not.toBeNull();
    expect(err!.code).toBe('WORKER_UNAVAILABLE');
    expect(err!.userMessage).toMatch(/^物理引擎 \(MuJoCo WASM\) 加载失败：.*，请刷新或清空缓存后重试$/);
    expect(errors).toEqual([err!.userMessage]);

    const store = useAppStore.getState();
    expect(store.physicsError).toBe(err!.userMessage);
    expect(
      store.toastNotifications.some((t) => t.kind === 'error' && t.message === err!.userMessage)
    ).toBe(true);
    expect(logSpy).toHaveBeenCalledWith(
      'PHYSICS',
      err!.userMessage,
      expect.objectContaining({ code: 'WORKER_UNAVAILABLE' })
    );

    session.dispose();
    logSpy.mockRestore();
  });

  it('surfaces explicit error when Worker constructor throws, XML asset fetch returns 404, scene-loaded fails, or Worker crashes at runtime', async () => {
    // Case 1: Worker constructor throws
    const sessionInitThrow = new WebLocalSession({
      enableWasmWorker: true,
      autoRunLoop: false,
      onPhysicsErrorChange: reportPhysicsErrorToStore,
      workerFactory: () => {
        throw new Error('CSP blocked module worker');
      },
      fetchImpl: makeSuccessFetch(),
    });
    await sessionInitThrow.startArena('lab_flat', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
    await sessionInitThrow.getPhysicsBridge().waitForPendingLoad();

    expect(sessionInitThrow.getPhysicsError()?.code).toBe('WORKER_INIT_FAILED');
    expect(useAppStore.getState().physicsError).toContain('CSP blocked module worker');
    sessionInitThrow.dispose();

    // Case 2: XML asset fetch returns 404
    useAppStore.getState().resetStore();
    const mockWorker404 = new MockWorker();
    const session404 = new WebLocalSession({
      enableWasmWorker: true,
      autoRunLoop: false,
      onPhysicsErrorChange: reportPhysicsErrorToStore,
      workerFactory: () => mockWorker404 as unknown as Worker,
      fetchImpl: (async () => new Response('Not Found', { status: 404 })) as unknown as typeof fetch,
    });
    await session404.startArena('lab_flat', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
    await session404.getPhysicsBridge().waitForPendingLoad();

    expect(session404.getPhysicsError()?.code).toBe('ASSET_FETCH_FAILED');
    expect(useAppStore.getState().physicsError).toContain('404');
    session404.dispose();

    // Case 3: Worker returns { type: 'scene-loaded', ok: false, error: '...' }
    useAppStore.getState().resetStore();
    const mockWorkerLoadFail = new MockWorker();
    const sessionSceneFail = new WebLocalSession({
      enableWasmWorker: true,
      autoRunLoop: false,
      onPhysicsErrorChange: reportPhysicsErrorToStore,
      workerFactory: () => mockWorkerLoadFail as unknown as Worker,
      fetchImpl: makeSuccessFetch(),
    });
    await sessionSceneFail.startArena('lab_flat', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
    await sessionSceneFail.getPhysicsBridge().waitForPendingLoad();
    expect(mockWorkerLoadFail.posted.length).toBeGreaterThanOrEqual(1);
    const loadMsg = mockWorkerLoadFail.posted[0] as { requestId: number };
    mockWorkerLoadFail.emitMessage({
      type: 'scene-loaded',
      requestId: loadMsg.requestId,
      ok: false,
      error: 'WASM instantiation failed: out of memory',
    });

    expect(sessionSceneFail.getPhysicsError()?.code).toBe('WASM_SCENE_LOAD_FAILED');
    expect(useAppStore.getState().physicsError).toContain('WASM instantiation failed: out of memory');

    // Confirm local robot stays halted rather than silently running fake kinematics
    const beforePos = { ...sessionSceneFail.getPhysicsBridge().getRobotState(3)!.position };
    sessionSceneFail.pushInput(FORWARD_INPUT);
    for (let i = 0; i < 15; i += 1) sessionSceneFail.stepFrame(0.02);
    const afterPos = sessionSceneFail.getPhysicsBridge().getRobotState(3)!.position;
    expect(Math.hypot(afterPos.x - beforePos.x, afterPos.y - beforePos.y)).toBeLessThan(1e-6);
    sessionSceneFail.dispose();

    // Case 4: Worker crashes mid-session via onerror
    useAppStore.getState().resetStore();
    const mockWorkerCrash = new MockWorker();
    const sessionCrash = new WebLocalSession({
      enableWasmWorker: true,
      autoRunLoop: false,
      onPhysicsErrorChange: reportPhysicsErrorToStore,
      workerFactory: () => mockWorkerCrash as unknown as Worker,
      fetchImpl: makeSuccessFetch(),
    });
    await sessionCrash.startArena('lab_flat', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
    await sessionCrash.getPhysicsBridge().waitForPendingLoad();
    const crashLoadMsg = mockWorkerCrash.posted[0] as { requestId: number };
    mockWorkerCrash.emitMessage({
      type: 'scene-loaded',
      requestId: crashLoadMsg.requestId,
      ok: true,
    });
    expect(sessionCrash.getPhysicsBridge().isWasmReady()).toBe(true);
    expect(useAppStore.getState().physicsError).toBeNull();

    mockWorkerCrash.emitError('RuntimeError: memory access out of bounds');
    expect(sessionCrash.getPhysicsBridge().isWasmReady()).toBe(false);
    expect(sessionCrash.getPhysicsError()?.code).toBe('WORKER_RUNTIME_ERROR');
    expect(useAppStore.getState().physicsError).toContain('memory access out of bounds');
    sessionCrash.dispose();
  });

  it('continues to allow headless KinematicFallbackWorld cleanly ONLY when unit tests explicitly pass enableWasmWorker: false or allowKinematicFallback: true', async () => {
    const session = new WebLocalSession({
      enableWasmWorker: false,
      autoRunLoop: false,
    });
    await session.startArena('lab_flat', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);

    const startPos = { ...session.getPhysicsBridge().getRobotState(3)!.position };
    session.pushInput(FORWARD_INPUT);
    for (let i = 0; i < 20; i += 1) {
      session.stepFrame(0.02);
    }
    const endPos = session.getPhysicsBridge().getRobotState(3)!.position;

    expect(Math.hypot(endPos.x - startPos.x, endPos.y - startPos.y)).toBeGreaterThan(0.2);
    expect(session.getPhysicsError()).toBeNull();
    expect(useAppStore.getState().physicsError).toBeNull();
    expect(useAppStore.getState().toastNotifications).toHaveLength(0);

    session.dispose();
  });

  it('preserves custom StartingFormations / placeRobotAtSpawn pose across async WASM worker upgrade', async () => {
    const manifest = new RobotManifestRegistry().getSync('wheel_leg');
    const mockWorker = new MockWorker();

    // Simulate slow fetch so load-scene posts before scene-loaded arrives
    const bridge = new PhysicsBridge({
      enableWasmWorker: true,
      workerFactory: () => mockWorker as unknown as Worker,
      fetchImpl: makeSuccessFetch(),
    });

    await bridge.loadArena('rmuc2027_7v7', 3, manifest);
    await bridge.waitForPendingLoad();

    // load-scene has already been sent with default spawn; now apply custom StartingFormations pose BEFORE scene-loaded!
    expect(mockWorker.posted.length).toBe(1);
    const loadMsg = mockWorker.posted[0] as WorkerLoadSceneRequest;
    expect(loadMsg.type).toBe('load-scene');

    const customPose = { position: { x: 11.92, y: -1.31, z: 0 }, yawRad: Math.PI };
    bridge.placeRobotAtSpawn(3, customPose);

    // Fallback immediately reflects custom pose
    expect(bridge.getRobotState(3)!.position.x).toBeCloseTo(11.92, 4);
    expect(bridge.getRobotState(3)!.position.y).toBeCloseTo(-1.31, 4);
    // Worker has NOT received set-pose yet while still loading
    expect(mockWorker.posted.length).toBe(1);

    // Now worker finishes compiling WASM scene -> PhysicsBridge MUST immediately replay custom set-pose!
    mockWorker.emitMessage({
      type: 'scene-loaded',
      requestId: loadMsg.requestId,
      ok: true,
    });

    expect(bridge.isWasmReady()).toBe(true);
    expect(mockWorker.posted.length).toBe(2);
    const replayMsg = mockWorker.posted[1] as WorkerResetPoseRequest;
    expect(replayMsg.type).toBe('set-pose');
    expect(replayMsg.position.x).toBeCloseTo(11.92, 4);
    expect(replayMsg.position.y).toBeCloseTo(-1.31, 4);
    expect(replayMsg.yawRad).toBeCloseTo(Math.PI, 6);

    // Also verify WebLocalSession custom formation spawn before scene-loaded replays exact slot pose
    const sessionWorker = new MockWorker();
    const session = new WebLocalSession({
      enableWasmWorker: true,
      autoRunLoop: false,
      workerFactory: () => sessionWorker as unknown as Worker,
      fetchImpl: makeSuccessFetch(),
    });
    // Swap Red 3 into frontLeft slot (different from default frontRight)
    session.setFormationSlot('red', 'frontLeft', 3);
    await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
    await session.getPhysicsBridge().waitForPendingLoad();

    const sessLoad = sessionWorker.posted[0] as WorkerLoadSceneRequest;
    const expectedFrontLeftX = session.getPhysicsBridge().getRobotState(3)!.position.x;
    const expectedFrontLeftY = session.getPhysicsBridge().getRobotState(3)!.position.y;
    sessionWorker.emitMessage({
      type: 'scene-loaded',
      requestId: sessLoad.requestId,
      ok: true,
    });

    const replayed = sessionWorker.posted.find(
      (m): m is WorkerResetPoseRequest => (m as { type?: string }).type === 'set-pose',
    );
    expect(replayed).toBeDefined();
    expect(replayed!.position.x).toBeCloseTo(expectedFrontLeftX, 4);
    expect(replayed!.position.y).toBeCloseTo(expectedFrontLeftY, 4);

    bridge.dispose();
    session.dispose();
  });

  it('uses one HIL field sample per world step and never refreshes base defense from a late WASM reply', async () => {
    const worker = new MockWorker();
    const session = new WebLocalSession({
      enableWasmWorker: true, workerFactory: () => worker as unknown as Worker, fetchImpl: makeSuccessFetch(),
    });
    try {
      await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
      const bridge = session.getPhysicsBridge();
      await bridge.waitForPendingLoad();
      const load = worker.posted[0] as WorkerLoadSceneRequest;
      worker.emitMessage({ type: 'scene-loaded', requestId: load.requestId, ok: true });
      const sample = (x: number, y: number, z = 0.24) => ({
        robotId: 3, profileId: 'wheel_leg', arenaId: 'rmuc2027_7v7', position: { x, y, z },
        orientation: { x: 0, y: 0, z: 0, w: 1 }, linearVelocity: { x: 0, y: 0, z: 0 },
        angularVelocity: { x: 0, y: 0, z: 0 }, joints: { yaw_joint: 0.55 },
        gimbalYawRad: 0.45, gimbalPitchRad: 0.1, isGrounded: true,
      });
      const workerBase = {
        ...sample(11, 0), type: 'state' as const, isFolded: false, legHeightM: 0.14,
        pitchPivotWorld: { x: 11, y: 0, z: 0.5 }, chassisPowerWatts: 50, bufferEnergyJ: 60,
        superCapEnergyJ: 2000, superCapCapacityJ: 2000, superCapEnergyRatio: 1,
        chassisCutSeconds: 0, superCapEnabled: true, powerLimitEnabled: true, powerLimitW: 60,
        overpowerTripped: false, stepDurationMs: 0.5, simTimeSec: 1, circuitBreakerTrips: 0,
      };
      const robot = () => session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!;
      const defense = () => formatOfficialBuffItems(robot()).find((item) => item.icon === 'defense');
      const field = vi.spyOn(session.getRefereeEngine(), 'updateField');
      worker.emitMessage(workerBase);
      session.stepFrame(0.05);
      expect(defense()).toMatchObject({ valueText: '50%', sustained: true, remainingSeconds: 2 });
      expect(bridge.getLatestPitchPivotWorld()?.x).toBe(11);
      const postedBeforeHil = worker.posted.length;
      session.setExternalLocalPose(sample(5.23, 0));
      worker.emitMessage({ ...workerBase, overpowerTripped: true });
      session.stepFrame(0.05, { measuredStepMs: 250 });
      expect(field).toHaveBeenCalledTimes(2);
      expect(bridge.getLatestPitchPivotWorld()).toBeUndefined();
      expect(robot().chassisCutSeconds).toBe(0);
      expect(robot().rfidMask1 & (1 << 14)).toBeTruthy();
      expect(defense()?.remainingSeconds).toBeCloseTo(1.95);
      session.setExternalLocalPose(sample(3.2, 0, 0.65));
      for (let i = 0; i < 40; i++) session.stepFrame(0.05, { measuredStepMs: 250 });
      expect(robot().buffs.some((b) => b.sourceCode === RefereeBuffSource.BaseTerritory)).toBe(false);
      expect(defense()).toMatchObject({ valueText: '25%', sustained: true });
      expect(session.getLatestRenderFrame().robots[0].joints.yaw_joint).toBe(0.55);
      session.setExternalLocalPose(sample(5.78, 5.04));
      session.stepFrame(0.05);
      session.setExternalLocalPose(sample(5.78, 5.9));
      session.stepFrame(0.05);
      expect(defense()).toMatchObject({ valueText: '50%', sustained: false });
      const crossingTime = defense()!.remainingSeconds;
      session.setExternalLocalPose(sample(12.55, -4.62));
      session.stepFrame(0.05);
      expect(defense()).toMatchObject({ valueText: '50%', sustained: true, durationSeconds: 2 });
      session.setExternalLocalPose(sample(0, 0));
      session.stepFrame(0.05);
      expect(defense()?.remainingSeconds).toBeCloseTo(crossingTime - 0.1);
      expect(defense()?.sustained).toBe(false);
      expect(worker.posted).toHaveLength(postedBeforeHil);
      session.setExternalLocalPose(null);
      expect(worker.posted.at(-1)).toMatchObject({ type: 'set-pose', position: { x: 0, y: 0 } });
      session.stepFrame(0.05);
      expect(worker.posted.at(-1)).toMatchObject({ type: 'step' });
      worker.emitMessage(workerBase);
      session.stepFrame(0.05);
      expect(bridge.getRobotState(3)?.position.x).toBe(11);
      session.setExternalLocalPose(sample(3.2, 0));
      await session.setLocalPlayerSeat(0);
      await session.setLocalPlayerSeat(4, 'wheel_leg');
      session.setExternalLocalPose(sample(5.23, 0));
      session.stepFrame(0.05);
      expect(bridge.engineBackend).toBe('mujoco-wasm');
      expect(bridge.getRobotState(4)?.position.x).not.toBe(5.23);
      session.stopArena();
      expect(worker.terminated).toBe(true);
    } finally {
      session.dispose();
    }
  });

  it('routes arena and robot MJCF, props.xml, and .stl collision mesh fetches through injected assetUrlResolver (with graceful fetchImpl fallback)', async () => {
    const manifest = new RobotManifestRegistry().getSync('wheel_leg');
    const mockWorker = new MockWorker();
    const resolvedPaths: string[] = [];
    const fetchedUrls: string[] = [];

    const blobRobotXml = `<mujoco><asset><mesh name="base_col" file="collision/base_link_col.stl"/><mesh name="wheel_col" file="collision/wheel_col.stl"/></asset><worldbody><body name="base_link"></body></worldbody></mujoco>`;

    const bridge = new PhysicsBridge({
      enableWasmWorker: true,
      workerFactory: () => mockWorker as unknown as Worker,
      assetUrlResolver: async (relPath) => {
        resolvedPaths.push(relPath);
        if (relPath.endsWith('wheel_col.stl')) {
          // Simulate resolver miss / failure to verify graceful fallback to fetchImpl
          throw new Error('not in IndexedDB');
        }
        return `blob:indexeddb/${relPath}`;
      },
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = String(input);
        fetchedUrls.push(url);
        if (url === 'blob:indexeddb/robots/wheel_leg/physics/mujoco.xml') {
          return new Response(blobRobotXml, { status: 200 });
        }
        if (url.endsWith('.xml')) {
          return new Response('<mujoco><worldbody></worldbody></mujoco>', { status: 200 });
        }
        if (url.endsWith('.stl')) {
          return new Response(new Uint8Array([9, 8, 7, 6]), { status: 200 });
        }
        if (url.endsWith('.js')) {
          return new Response('export const actions = []; export function create() { return { step() {} }; }', { status: 200 });
        }
        return new Response('Not Found', { status: 404 });
      }) as unknown as typeof fetch,
    });

    await bridge.loadArena('rmuc2027_7v7', 3, manifest);
    await bridge.waitForPendingLoad();

    expect(bridge.getPhysicsError()).toBeNull();
    expect(resolvedPaths).toEqual([
      'arenas/rmuc2027_7v7/physics/mujoco.xml',
      'arenas/rmuc2027_7v7/physics/props.xml',
      'robots/wheel_leg/physics/mujoco.xml',
      'robots/wheel_leg/physics/collision/base_link_col.stl',
      'robots/wheel_leg/physics/collision/wheel_col.stl',
      'robots/wheel_leg/local/controller.js',
    ]);
    expect(fetchedUrls).toEqual([
      'blob:indexeddb/arenas/rmuc2027_7v7/physics/mujoco.xml',
      'blob:indexeddb/arenas/rmuc2027_7v7/physics/props.xml',
      'blob:indexeddb/robots/wheel_leg/physics/mujoco.xml',
      'blob:indexeddb/robots/wheel_leg/physics/collision/base_link_col.stl',
      './assets/robots/wheel_leg/physics/collision/wheel_col.stl',
      'blob:indexeddb/robots/wheel_leg/local/controller.js',
    ]);

    expect(mockWorker.posted.length).toBe(1);
    const loadReq = mockWorker.posted[0] as WorkerLoadSceneRequest;
    expect(loadReq.controllerSource).toContain('export function create()');
    expect(loadReq.collisionMeshes.map((m) => m.relativePath)).toEqual([
      'collision/base_link_col.stl',
      'collision/wheel_col.stl',
    ]);

    bridge.dispose();
  });

  it('fetches arena and robot MJCF, props.xml in parallel and fetches all collision .stl meshes concurrently', async () => {
    const manifest = new RobotManifestRegistry().getSync('wheel_leg');
    const mockWorker = new MockWorker();
    const blobRobotXml =
      '<mujoco><asset><mesh name="m1" file="collision/a.stl"/><mesh name="m2" file="collision/b.stl"/><mesh name="m3" file="collision/c.stl"/></asset><worldbody/></mujoco>';

    let inFlight = 0;
    let maxXmlConcurrency = 0;
    let maxStlConcurrency = 0;

    const bridge = new PhysicsBridge({
      enableWasmWorker: true,
      workerFactory: () => mockWorker as unknown as Worker,
      fetchImpl: (async (input: RequestInfo | URL) => {
        const url = String(input);
        inFlight += 1;
        if (url.endsWith('.xml')) maxXmlConcurrency = Math.max(maxXmlConcurrency, inFlight);
        if (url.endsWith('.stl')) maxStlConcurrency = Math.max(maxStlConcurrency, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        inFlight -= 1;
        if (url.endsWith('robots/wheel_leg/physics/mujoco.xml')) return new Response(blobRobotXml, { status: 200 });
        if (url.endsWith('.xml')) return new Response('<mujoco><worldbody/></mujoco>', { status: 200 });
        return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 });
      }) as unknown as typeof fetch,
    });

    await bridge.loadArena('rmuc2027_7v7', 3, manifest);
    await bridge.waitForPendingLoad();

    expect(bridge.getPhysicsError()).toBeNull();
    expect(maxXmlConcurrency).toBe(3);
    expect(maxStlConcurrency).toBe(3);

    bridge.dispose();
  });

  it('deletes loaded MjModel in dispose() if MjData construction throws during MujocoDirectEngine.loadScene', async () => {
    const manifest = new RobotManifestRegistry().getSync('wheel_leg');
    let modelDeleteCalls = 0;

    const engine = new MujocoDirectEngine();
    const fakeModule = {
      FS: {
        analyzePath: () => ({ exists: false }),
        mkdir: () => {},
        mount: () => {},
        writeFile: () => {},
        readdir: () => [],
        rmdir: () => {},
        stat: () => ({ mode: 0 }),
        isDir: () => false,
        unlink: () => {},
      },
      MEMFS: {},
      MjModel: {
        loadFromXML: () => ({
          delete: () => {
            modelDeleteCalls += 1;
          },
        }),
      },
      MjData: class {
        constructor() {
          throw new Error('simulated MjData OOM');
        }
      },
    };
    (engine as unknown as { mujoco: unknown; fsMounted: boolean }).mujoco = fakeModule;
    (engine as unknown as { mujoco: unknown; fsMounted: boolean }).fsMounted = true;

    const resp = await engine.loadScene({
      type: 'load-scene',
      requestId: 79,
      arenaId: 'lab_flat',
      arenaXml: '<mujoco><worldbody/></mujoco>',
      robotXml: '<mujoco><worldbody><body name="base_link"/></worldbody></mujoco>',
      robotManifest: manifest,
      spawnPosition: { x: 0, y: 0, z: 0.2 },
      spawnYawRad: 0,
      collisionMeshes: [],
    });

    expect(resp.ok).toBe(false);
    expect(resp.error).toContain('simulated MjData OOM');
    expect(modelDeleteCalls).toBe(1);
  });
});

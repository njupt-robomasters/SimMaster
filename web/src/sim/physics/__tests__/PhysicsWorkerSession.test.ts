import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ExtendedDirectControlInput } from '@/contracts';
import type { MujocoWorkerInbound, WorkerStateResponse } from '../mujocoWorkerTypes';
import { PhysicsBridge } from '../PhysicsBridge';
import { loadManifest, loadRealSceneRequest, makeControlInput } from './physicsFixture';
import { PhysicsTestWorker } from './PhysicsTestWorker';
import { MujocoDirectEngine } from '../MujocoDirectCore';

class ManualWorker extends PhysicsTestWorker {
  readonly posted: MujocoWorkerInbound[] = [];

  postMessage(message: MujocoWorkerInbound): void {
    this.posted.push(message);
  }

  get loads() {
    return this.posted.filter((message) => message.type === 'load-scene');
  }

  get steps() {
    return this.posted.filter((message) => message.type === 'step');
  }

  terminate(): void {
    this.onmessage = null;
  }
}

function state(overrides: Partial<WorkerStateResponse> = {}): WorkerStateResponse {
  return {
    type: 'state',
    position: { x: 1, y: 2, z: 0.25 },
    orientation: { x: 0, y: 0, z: 0, w: 1 },
    linearVelocity: { x: 0, y: 0, z: 0 },
    angularVelocity: { x: 0, y: 0, z: 0 },
    joints: {},
    isGrounded: true,
    isFolded: false,
    legHeightM: 0.18,
    chassisPowerWatts: 30,
    bufferEnergyJ: 60,
    superCapEnergyJ: 100,
    superCapCapacityJ: 200,
    superCapEnergyRatio: 0.5,
    chassisCutSeconds: 0,
    superCapEnabled: true,
    powerLimitEnabled: true,
    powerLimitW: 45,
    overpowerTripped: false,
    stepDurationMs: 4,
    simTimeSec: 0.016,
    circuitBreakerTrips: 0,
    ...overrides,
  };
}

const xml = () => new Response('<mujoco><worldbody/></mujoco>');

function makeSession(fetchImpl: typeof fetch = async () => xml()) {
  const worker = new ManualWorker();
  const onUnfoldBlocked = vi.fn();
  const bridge = new PhysicsBridge({ workerFactory: () => worker, fetchImpl, onUnfoldBlocked });
  onTestFinished(() => bridge.dispose());
  const manifest = loadManifest('wheel_leg');
  function step(dt: number, overrides: Partial<ExtendedDirectControlInput> = {}) {
    const input: ExtendedDirectControlInput = { ...makeControlInput(), ...overrides };
    return bridge.step(3, dt, 0.016, input, true, true);
  }
  return { worker, bridge, manifest, step, onUnfoldBlocked };
}

async function readySession() {
  const session = makeSession();
  const { bridge, manifest, worker } = session;
  await bridge.loadArena('lab_flat', 3, manifest, [{ robotId: 7, manifest }]);
  await bridge.waitForPendingLoad();
  worker.reply({ type: 'scene-loaded', requestId: worker.loads[0].requestId, ok: true });
  return session;
}

describe('PhysicsBridge Worker message sequencing', () => {
  it('projects the compiled hulls and articulated ray bodies without moving the running model', async () => {
    const engine = new MujocoDirectEngine();
    onTestFinished(() => engine.dispose());
    const loaded = await engine.loadScene(loadRealSceneRequest('rmuc2027_7v7', 'tunnel_sentry', 7));
    expect(loaded.ok, loaded.error).toBe(true);
    const before = engine.getCurrentState()!;
    const request = { type: 'collision-debug', requestId: 1, sceneId: loaded.requestId, includeGeometry: true } as const;
    const sample = engine.collisionDebug(request)!;
    const shapes = sample.shapes!;
    expect(shapes.length * 13).toBe(sample.transforms.length);
    expect(shapes.filter(s => s.layer === 'ballistic').length).toBeGreaterThanOrEqual(24);
    expect(shapes.filter(s => s.layer === 'robot').length).toBeGreaterThan(64);
    let meshes = 0;
    for (const shape of shapes) {
      if (!shape.mesh) continue;
      const { vertices, faces } = shape.mesh;
      if (!faces.length || faces.length % 3 || faces.some(i => i < 0 || 3 * i >= vertices.length)) {
        throw Error('Invalid collision hull index');
      }
      meshes++;
    }
    expect(meshes).toBeGreaterThan(0);
    const pose = { ...before, position: { ...before.position, z: before.position.z + 1 } };
    const moved = engine.collisionDebug({ ...request, pose, includeGeometry: false })!;
    expect(moved.shapes).toBeUndefined();
    const z = shapes.findIndex(s => s.layer === 'robot') * 13 + 3;
    expect(moved.transforms[z]).toBeCloseTo(sample.transforms[z] + 1, 5);
    expect(engine.getCurrentState()!.position).toEqual(before.position);
  });

  it('samples debug geometry on demand and discards an in-flight probe when switched off', async () => {
    const { bridge, worker, step } = await readySession();
    const receive = vi.fn();
    step(.016);
    expect(worker.posted.some(m => m.type === 'collision-debug')).toBe(false);
    bridge.requestCollisionDebug(undefined, receive);
    bridge.requestCollisionDebug(undefined, receive);
    const probes = worker.posted.filter(m => m.type === 'collision-debug');
    expect(probes).toHaveLength(1);
    expect(probes[0].includeGeometry).toBe(true);
    bridge.stopCollisionDebug();
    worker.reply({ ...probes[0], transforms: new Float32Array() });
    expect(receive).not.toHaveBeenCalled();
    bridge.requestCollisionDebug(probes[0].sceneId, receive);
    const next = worker.posted.at(-1);
    if (next?.type !== 'collision-debug') throw Error('Expected transform probe');
    expect(next.includeGeometry).toBe(false);
    worker.reply({ ...next, transforms: new Float32Array() });
    expect(receive).toHaveBeenCalledOnce();
  });

  it('coalesces elapsed time and a jump edge while applying each trip, push and unfold warning once', async () => {
    const { worker, bridge, step, onUnfoldBlocked } = await readySession();
    const pushes = vi.spyOn(bridge.getFallbackWorld(), 'applyObstaclePushes');
    step(0.016);
    step(0.04, { jumpJustPressed: true, jump: true });
    step(0.025);
    expect(worker.steps).toHaveLength(1);
    worker.reply(state({
      overpowerTripped: true,
      unfoldBlocked: true,
      pushedObstacles: [{ robotId: 7, normalX: 1, normalY: 0, pushSpeedMps: 0.5, penetrationM: 0.01 }],
    }));
    expect(step(0).localOverpowerTripped).toBe(true);
    expect(worker.steps[1]).toMatchObject({ dtSec: 0.05, jumpJustPressed: true, jump: false });
    expect(step(0).localOverpowerTripped).toBe(false);
    worker.reply(state({ unfoldBlocked: true }));
    step(0.01);
    expect(worker.steps[2]).toMatchObject({ dtSec: 0.01, jumpJustPressed: false });
    expect(pushes).toHaveBeenCalledTimes(1);
    expect(onUnfoldBlocked).toHaveBeenCalledTimes(1);
    worker.reply(state({ unfoldBlocked: false }));
    step(0.01);
    worker.reply(state({ unfoldBlocked: true }));
    expect(onUnfoldBlocked).toHaveBeenCalledTimes(2);
  });

  it.each(['upright', 'spawn'] as const)('discards the old reply after %s and preserves only eligible inputs', async (kind) => {
    const { worker, bridge, step, onUnfoldBlocked } = await readySession();
    step(0.01);
    step(0.025, { jumpJustPressed: true });
    if (kind === 'upright') bridge.uprightRobot(3);
    else bridge.placeRobotAtSpawn(3, { position: { x: 3, y: 0, z: 0.25 }, yawRad: 0 });
    const resetPosition = bridge.getRobotState(3)!.position;
    worker.reply(state({ overpowerTripped: true, unfoldBlocked: true }));
    expect(step(0.01).localOverpowerTripped).toBe(false);
    expect(onUnfoldBlocked).not.toHaveBeenCalled();
    expect(bridge.getRobotState(3)!.position).toEqual(resetPosition);
    expect(worker.steps[1].dtSec).toBeCloseTo(kind === 'upright' ? 0.035 : 0.01);
    expect(worker.steps[1].jumpJustPressed).toBe(kind === 'upright');
    worker.reply(state());
    step(0);
    expect(bridge.getRobotState(3)!.position).toEqual(state().position);
  });

  it.each(['lab_flat', 'rmuc2027_7v7'] as const)('drops the previous step while loading %s', async (next) => {
    const { bridge, manifest, worker, step, onUnfoldBlocked } = await readySession();
    step(0.016);
    expect(worker.steps).toHaveLength(1);
    await bridge.loadArena(next, 3, manifest);
    await bridge.waitForPendingLoad();
    const spawn = bridge.getRobotState(3)!.position;
    const pushes = vi.spyOn(bridge.getFallbackWorld(), 'applyObstaclePushes');
    // The old step was posted before the new load, but its reply was still queued.
    worker.reply(state({
      pitchPivotWorld: { x: 2, y: 0.9, z: 0.5 }, overpowerTripped: true, unfoldBlocked: true,
      pushedObstacles: [{ robotId: 7, normalX: 1, normalY: 0, pushSpeedMps: 0.5, penetrationM: 0.01 }],
    }));
    expect(bridge.getLatestPitchPivotWorld()).toBeUndefined();
    expect(onUnfoldBlocked).not.toHaveBeenCalled();
    worker.reply({ type: 'scene-loaded', requestId: worker.loads[1].requestId, ok: true });
    expect(step(0.016).localOverpowerTripped).toBe(false);
    expect(bridge.getRobotState(3)!.position).toEqual(spawn);
    expect(pushes).not.toHaveBeenCalled();
    const pivot = { x: spawn.x, y: spawn.y, z: 0.55 };
    worker.reply(state({ position: spawn, pitchPivotWorld: pivot }));
    expect(bridge.getLatestPitchPivotWorld()).toEqual(pivot);
  });

  it('ignores both a superseded asset failure and a late compile error after switching scenes', async () => {
    let finishFirst!: (response: Response) => void;
    const delayed = new Promise<Response>((resolve) => { finishFirst = resolve; });
    const { bridge, manifest, worker } = makeSession(async (input) =>
      String(input).includes('arenas/lab_flat/') ? delayed : xml(),
    );
    await bridge.loadArena('lab_flat', 3, manifest);
    const oldAssets = bridge.waitForPendingLoad();
    await bridge.loadArena('rmuc2027_7v7', 3, manifest);
    await bridge.waitForPendingLoad();
    finishFirst(new Response(null, { status: 404 }));
    await oldAssets;
    expect(worker.loads).toHaveLength(1);
    expect(worker.loads[0].arenaId).toBe('rmuc2027_7v7');
    expect(bridge.getPhysicsError()).toBeNull();

    const replacement = loadManifest('tunnel_sentry');
    await bridge.loadArena('rmuc2027_7v7', 7, replacement);
    await bridge.waitForPendingLoad();
    expect(worker.loads).toHaveLength(2);
    worker.reply({ type: 'scene-loaded', requestId: worker.loads[0].requestId, ok: false });
    expect(bridge.isWasmLoading()).toBe(true);
    expect(bridge.getPhysicsError()).toBeNull();
    worker.reply({ type: 'scene-loaded', requestId: worker.loads[1].requestId, ok: true });
    expect(bridge.isWasmReady()).toBe(true);
    expect(bridge.matchesLoadedScene('rmuc2027_7v7', replacement)).toBe(true);
    expect(bridge.matchesLoadedScene('rmuc2027_7v7', manifest)).toBe(false);
  });
});

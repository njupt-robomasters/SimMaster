import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DirectControlInput } from '@/contracts';
import { offlineLogger } from '@/logging';
import { useAppStore } from '@/store';
import { WebLocalSession } from '../WebLocalSession';
import type { MujocoWorkerOutbound } from '../physics/mujoco.worker';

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
  boostCap: false,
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
      onPhysicsError: (err) => errors.push(err.userMessage),
    });

    await session.startArena('lab_flat', 'default_studio', 'wheel_leg', 3);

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
      workerFactory: () => {
        throw new Error('CSP blocked module worker');
      },
      fetchImpl: makeSuccessFetch(),
    });
    await sessionInitThrow.startArena('lab_flat', 'default_studio', 'wheel_leg', 3);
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
      workerFactory: () => mockWorker404 as unknown as Worker,
      fetchImpl: (async () => new Response('Not Found', { status: 404 })) as unknown as typeof fetch,
    });
    await session404.startArena('lab_flat', 'default_studio', 'wheel_leg', 3);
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
      workerFactory: () => mockWorkerLoadFail as unknown as Worker,
      fetchImpl: makeSuccessFetch(),
    });
    await sessionSceneFail.startArena('lab_flat', 'default_studio', 'wheel_leg', 3);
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
      workerFactory: () => mockWorkerCrash as unknown as Worker,
      fetchImpl: makeSuccessFetch(),
    });
    await sessionCrash.startArena('lab_flat', 'default_studio', 'wheel_leg', 3);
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
    await session.startArena('lab_flat', 'default_studio', 'wheel_leg', 3);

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
});

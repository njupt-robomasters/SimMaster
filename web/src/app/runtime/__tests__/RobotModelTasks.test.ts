// @vitest-environment jsdom
import { RobotLedState } from '@/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Scene } from 'three';
import type { AssetFileEntry, IRenderBackend, RenderRobotState, RobotModelProgress } from '@/contracts';
import type { SimMasterRuntime } from '../../SimMasterRuntime';
import { RobotModelTasks } from '../RobotModelTasks';
import { RobotVisualRigManager } from '@/render/RobotVisualRig';
import type { AssetModelLoader } from '@/render/AssetModelLoader';
import { AssetTransfers } from '@/assets/assetTransfers';
import { useAppStore } from '@/store';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('robot model loading', () => {
  it('reports real bytes, decoding and completion only for slow switches', async () => {
    vi.useFakeTimers();
    const transfers = new AssetTransfers();
    const runtime = {
      assets: { watchFile: transfers.watch.bind(transfers) },
      beginTransientTaskProgress: vi.fn(() => 12),
      updateTransientTaskProgress: vi.fn(),
      endTransientTaskProgress: vi.fn(),
    };
    const tasks = new RobotModelTasks(runtime as unknown as SimMasterRuntime);
    const entry = { path: 'robots/a/model/robot.glb', sizeBytes: 100 } as AssetFileEntry;
    const backend = {
      ensureRobotModel: async (_id: string, progress: RobotModelProgress) => {
        await transfers.get(entry, new AbortController().signal, async (_, onChunk) => {
          onChunk(50);
          await new Promise((done) => setTimeout(done, 120));
          onChunk(50);
          return new Blob();
        });
        progress('decoding');
        progress('ready');
      },
    } as unknown as IRenderBackend;
    const done = tasks.load(backend, 'a');
    await vi.advanceTimersByTimeAsync(79);
    expect(runtime.beginTransientTaskProgress).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(runtime.beginTransientTaskProgress).toHaveBeenCalledWith(expect.any(String), entry.path, 40);
    await vi.advanceTimersByTimeAsync(40);
    await done;
    expect(runtime.updateTransientTaskProgress.mock.calls.map(([percent]) => percent)).toEqual([80, 85, 95, 100]);
    expect(runtime.endTransientTaskProgress).toHaveBeenCalledWith(12);
  });

  it('dismisses B on return to A and ignores a late failure for B', async () => {
    vi.useFakeTimers();
    const runtime = {
      beginTransientTaskProgress: vi.fn(() => 12),
      endTransientTaskProgress: vi.fn(),
    };
    const tasks = new RobotModelTasks(runtime as unknown as SimMasterRuntime);
    const failure = vi.spyOn(tasks, 'reportFailure');
    let rejectB!: (reason: Error) => void;
    const backend = {
      ensureRobotModel: (id: string) => id === 'b'
        ? new Promise<void>((_, reject) => { rejectB = reject; })
        : Promise.resolve(),
    } as unknown as IRenderBackend;
    await tasks.load(backend, 'a');
    const pending = tasks.load(backend, 'b');
    await vi.advanceTimersByTimeAsync(80);
    expect(runtime.beginTransientTaskProgress).toHaveBeenCalledWith(expect.any(String), 'robots/b/model/robot.glb', 0);
    await tasks.load(backend, 'a');
    expect(runtime.endTransientTaskProgress).toHaveBeenCalledWith(12);
    rejectB(new Error('missing'));
    await pending;
    expect(failure).not.toHaveBeenCalled();
    expect(runtime.endTransientTaskProgress).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds retries on a missing model, suppresses per-frame fetches and permits explicit retry', async () => {
    vi.useFakeTimers();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const loadJson = vi.fn().mockRejectedValue(new Error('missing'));
    const rig = new RobotVisualRigManager({ loadJson } as unknown as AssetModelLoader, new Scene());
    const progress = vi.fn();
    const failed = expect(rig.ensureRobotModel('missing', progress)).rejects.toThrow('Missing robot model');
    await vi.advanceTimersByTimeAsync(300);
    await failed;
    expect(progress).toHaveBeenLastCalledWith('failed');
    for (let i = 0; i < 5; ++i) {
      rig.syncRobots([{
        profileId: 'missing', robotId: 1, position: { x: 0, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 },
        gimbalYawRad: 0, gimbalPitchRad: 0, team: 'red', armorNumber: 1, joints: {},
        hp: 100, maxHp: 100, hpRatio: 1, heatRatio: 0, isHeatLocked: false, respawnProgress: 0, ledState: RobotLedState.Off,
        isLocalPlayer: false, isAlive: true,
      }], i, false, 1, false);
    }
    expect(loadJson).toHaveBeenCalledTimes(2);
    const again = expect(rig.ensureRobotModel('missing')).rejects.toThrow('Missing robot model');
    await vi.advanceTimersByTimeAsync(300);
    await again;
    expect(loadJson).toHaveBeenCalledTimes(4);
    rig.dispose();
  });

  it('cancels queued and in-flight low-priority work on room exit', async () => {
    vi.useFakeTimers();
    const prefetchRobotModel = vi.fn(async (_id: string, _signal: AbortSignal) => {});
    const tasks = new RobotModelTasks({ assets: { prefetchRobotModel } } as unknown as SimMasterRuntime);
    const robots = ['a', 'a', 'b'].map((profileId) => ({ profileId } as RenderRobotState));
    tasks.afterFrame('first', robots);
    tasks.stopWarmup();
    await vi.advanceTimersByTimeAsync(550);
    expect(prefetchRobotModel).not.toHaveBeenCalled();
    tasks.afterFrame('second', robots);
    await vi.advanceTimersByTimeAsync(550);
    tasks.dispose();
    await vi.advanceTimersByTimeAsync(1000);
    expect(prefetchRobotModel).toHaveBeenCalledOnce();
    expect(prefetchRobotModel.mock.calls[0][1].aborted).toBe(true);
  });

  it('cancels only the replaced model prefetch and skips the built-in path for custom packages', async () => {
    vi.useFakeTimers();
    const original = useAppStore.getState();
    const prefetchRobotModel = vi.fn(async (_id: string, _signal: AbortSignal) => {});
    prefetchRobotModel.mockImplementationOnce((_, signal) =>
      new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true })));
    const tasks = new RobotModelTasks({ assets: { prefetchRobotModel } } as unknown as SimMasterRuntime);
    const robots = ['a', 'b'].map(profileId => ({ profileId } as RenderRobotState));
    try {
      tasks.afterFrame('first', robots);
      await vi.advanceTimersByTimeAsync(510);
      original.registerCustomRobot({ ...original.robotCatalog[0], profileId: 'a' });
      tasks.invalidate('a');
      expect(prefetchRobotModel.mock.calls[0][1].aborted).toBe(true);
      tasks.afterFrame('first', robots);
      await vi.advanceTimersByTimeAsync(1200);
      expect(prefetchRobotModel.mock.calls.map(([id]) => id)).toEqual(['a', 'b']);
    } finally {
      tasks.dispose();
      useAppStore.setState(original);
    }
  });
});

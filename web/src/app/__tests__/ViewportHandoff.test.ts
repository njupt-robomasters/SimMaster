// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { IRenderBackend, RenderBackendId, RenderFrameState } from '@/contracts';
import type { InputAdapter } from '@/input';
import { useAppStore } from '@/store';
import { ArenaViewportController, buildMenuOrbitFrame } from '../ArenaViewportController';
import type { SimMasterRuntime } from '../SimMasterRuntime';

let controller: ArenaViewportController;
const original = useAppStore.getState();
const webgpu = 'three-webgpu';
const webgl = 'three-webgl2';
const native = 'render-shm';

function makeBackend(id: RenderBackendId) {
  let lost: ((error: Error) => void) | undefined;
  return {
    id,
    init: vi.fn(async (_canvas: HTMLCanvasElement) => {}),
    loadArena: vi.fn(async () => {}),
    ensureRobotModel: vi.fn(async () => {}),
    setQuality: vi.fn(), resize: vi.fn(),
    render: vi.fn((_frame: RenderFrameState) => {}),
    getIndustrialCameraSource: () => null,
    getStats: () => ({ ...original.renderStats, backendId: id }),
    hasPresentedFrame: vi.fn(() => true),
    onDeviceLost: (handler: (error: Error) => void) => { lost = handler; return () => { lost = undefined; }; },
    lose: () => lost?.(new Error('device lost')),
    dispose: vi.fn(),
  } satisfies IRenderBackend & { lose(): void };
}

const settle = async () => vi.advanceTimersByTimeAsync(0);

async function fixture(...backends: ReturnType<typeof makeBackend>[]) {
  const { arenaId, venueId, renderQuality } = original;
  const frames = new Map<number, FrameRequestCallback>();
  let seq = 0;
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { frames.set(++seq, cb); return seq; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  const tick = () => {
    expect(frames.size).toBe(1);
    const [[id, cb]] = frames;
    frames.delete(id);
    cb(id * 20);
    expect(frames.size).toBe(1);
  };
  const frame = { ...buildMenuOrbitFrame(arenaId, venueId, 2, 0, renderQuality), cameraMode: 2 as const };
  const stepFrame = vi.fn();
  const poll = vi.fn(() => null);
  const ready = vi.fn();
  const progress = vi.fn();
  const layers = {
    create: vi.fn(() => document.createElement('canvas')),
    reveal: vi.fn(), discard: vi.fn(),
  };
  const factory = vi.fn((id: RenderBackendId) => {
    const backend = backends.shift()!;
    expect(backend.id).toBe(id);
    return backend;
  });
  let onArena!: (id: typeof arenaId, venue: typeof venueId) => void;
  const runtime = {
    attachViewportBootDriver: () => () => {},
    subscribeArenaAssetsReady: (callback: typeof onArena) => { onArena = callback; return () => {}; },
    waitForBootAssetsReady: async () => {}, reportRestoreProgress: vi.fn(),
    notifyArenaVisualReady: vi.fn(), notifyArenaVisualFailure: vi.fn(), invalidateArenaVisualReady: vi.fn(),
    isTestSlowdownEnabled: () => false,
    session: {
      stepFrame, getLatestRenderFrame: () => frame,
      getLatestMatchSnapshot: () => ({ robots: [], elapsedSeconds: 0 }),
      getPerformanceStats: () => ({ localRobotTimeScale: 1 }),
    },
  };
  const first = backends[0];
  useAppStore.setState({
    activeRenderBackendId: first.id, screen: 'arena', selectedTeam: 'red', selectedRobotId: 3, cameraMode: 2,
  });
  controller = new ArenaViewportController({
    layers, onRenderProgress: progress, onVisualReadyKeyChange: ready,
  }, { runtime: runtime as unknown as SimMasterRuntime, backendFactory: factory });
  controller.mount(layers.create(), first.id, { poll } as unknown as InputAdapter);
  await settle();
  return { runtime, layers, stepFrame, poll, progress, ready, factory, tick, frames, onArena, frame };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  controller?.dispose();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  useAppStore.setState(original);
});

it('holds WebGPU until native presents the same session frame and leaves one input and rAF owner', async () => {
  const front = makeBackend(webgpu), next = makeBackend(native), back = makeBackend(webgl);
  next.hasPresentedFrame.mockReturnValue(false);
  const { tick, poll, stepFrame, layers, frames } = await fixture(front, next, back);
  tick(); tick();
  useAppStore.getState().setActiveRenderBackendId(native);
  await settle();
  tick(); tick();
  expect(poll).toHaveBeenCalledTimes(4);
  expect(stepFrame).toHaveBeenCalledTimes(4);
  expect(next.render).toHaveBeenCalledTimes(2);
  expect(next.render.mock.lastCall![0]).toBe(front.render.mock.lastCall![0]);
  expect(next.render.mock.lastCall![0].cameraMode).toBe(2);
  expect(front.dispose).not.toHaveBeenCalled();
  expect(layers.reveal).toHaveBeenCalledOnce();
  expect(front.init.mock.calls[0][0]).not.toBe(next.init.mock.calls[0][0]);
  next.hasPresentedFrame.mockReturnValue(true);
  tick();
  expect(layers.reveal.mock.invocationCallOrder[1]).toBeLessThan(front.dispose.mock.invocationCallOrder[0]);
  expect(useAppStore.getState().renderStats.backendId).toBe(native);
  useAppStore.getState().setActiveRenderBackendId(webgl);
  await settle();
  expect(next.dispose).not.toHaveBeenCalled();
  tick();
  expect(next.dispose).toHaveBeenCalledOnce();
  expect(stepFrame).toHaveBeenCalledTimes(6);
  expect(poll).toHaveBeenCalledTimes(6);
  controller.dispose();
  expect(frames.size).toBe(0);
});

it('waits for native replay to republish ready after a transient upload context loss', async () => {
  const front = makeBackend(native);
  const { tick, ready, runtime, factory } = await fixture(front);
  tick(); tick();
  front.hasPresentedFrame.mockReturnValue(false);
  tick(); tick();
  expect(ready.mock.lastCall?.[0]).toBeNull();
  expect(runtime.invalidateArenaVisualReady).toHaveBeenCalledOnce();
  front.hasPresentedFrame.mockReturnValue(true);
  tick();
  expect(ready.mock.lastCall?.[0]).toBeTruthy();
  expect(factory).toHaveBeenCalledOnce();
  expect(front.dispose).not.toHaveBeenCalled();
});

it.each(['before', 'during'])('preserves a forced device rebuild requested %s a map change', async when => {
  const front = makeBackend(native), first = makeBackend(native), second = makeBackend(native);
  const { tick, onArena, frame, factory } = await fixture(front, first, second);
  tick(); tick();
  if (when === 'before') {
    original.rebuildRenderContext();
    await settle();
  }
  const arenaId = original.arenaId === 'lab_flat' ? 'rmuc2027_7v7' : 'lab_flat';
  frame.arenaId = arenaId;
  useAppStore.setState({ arenaId });
  onArena(arenaId, original.venueId);
  if (when === 'during') original.rebuildRenderContext();
  await settle();
  expect(factory).toHaveBeenCalledTimes(when === 'before' ? 3 : 2);
  tick();
  expect(front.dispose).toHaveBeenCalledOnce();
  if (when === 'before') expect(first.dispose).toHaveBeenCalledOnce();
  expect((when === 'before' ? second : first).render).toHaveBeenCalledOnce();
});

it('cancels stale requests, rejects a late initializer and preserves the old surface on native timeout', async () => {
  const front = makeBackend(webgl), stale = makeBackend(webgpu), last = makeBackend(native);
  let finish!: () => void;
  stale.init.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
  last.hasPresentedFrame.mockReturnValue(false);
  const { tick, layers } = await fixture(front, stale, last);
  tick(); tick();
  original.setActiveRenderBackendId(webgpu);
  await settle();
  original.setActiveRenderBackendId(native);
  await settle();
  finish();
  await settle();
  tick();
  expect(stale.dispose).toHaveBeenCalledOnce();
  expect(stale.loadArena).not.toHaveBeenCalled();
  expect(front.dispose).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(90_001);
  expect(last.dispose).toHaveBeenCalledOnce();
  expect(layers.reveal).toHaveBeenCalledOnce();
  expect(useAppStore.getState().activeRenderBackendId).toBe(webgl);
  tick();
  expect(front.render).toHaveBeenCalledTimes(4);
});

it('invalidates visual ready on lost device, rebuilds, then falls back on a single-frame throw without breaking rAF', async () => {
  const a = makeBackend(webgpu), b = makeBackend(webgpu), c = makeBackend(webgl);
  const { tick, runtime, ready, stepFrame, poll } = await fixture(a, b, c);
  tick(); tick();
  expect(ready.mock.lastCall![0]).toBeTruthy();
  a.lose();
  expect(ready.mock.lastCall![0]).toBeNull();
  expect(runtime.invalidateArenaVisualReady).toHaveBeenCalledOnce();
  tick();
  await settle();
  tick();
  expect(ready.mock.lastCall![0]).toBeTruthy();
  b.render.mockImplementationOnce(() => { throw new Error('draw failure'); });
  tick();
  expect(ready.mock.lastCall![0]).toBeNull();
  await settle();
  tick();
  expect(ready.mock.lastCall![0]).toBeTruthy();
  expect(poll).toHaveBeenCalledTimes(6);
  expect(stepFrame).toHaveBeenCalledTimes(6);
  expect(useAppStore.getState().activeRenderBackendId).toBe(webgl);
  expect(useAppStore.getState().selectedRobotId).toBe(3);
  expect(useAppStore.getState().cameraMode).toBe(2);
});

it('fails a cold WebGPU init onto a fresh WebGL canvas and bounds persistent faults with explicit retry', async () => {
  const a = makeBackend(webgpu), b = makeBackend(webgl), c = makeBackend(webgl);
  a.init.mockRejectedValue(new Error('adapter unavailable'));
  b.render.mockImplementation(() => { throw new Error('bad context'); });
  const { tick, runtime, factory } = await fixture(a, b, c);
  expect(a.init.mock.calls[0][0]).not.toBe(b.init.mock.calls[0][0]);
  tick(); tick();
  expect(runtime.notifyArenaVisualFailure).toHaveBeenCalledOnce();
  expect(factory).toHaveBeenCalledTimes(2);
  original.rebuildRenderContext();
  await settle();
  tick();
  expect(c.render).toHaveBeenCalledOnce();
  expect(runtime.notifyArenaVisualReady).toHaveBeenCalledOnce();
});

// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { IRenderBackend, RenderBackendId, RenderFrameState } from '@/contracts';
import type { InputAdapter } from '@/input';
import { useAppStore } from '@/store';
import { ArenaViewportController, buildMenuOrbitFrame } from '../ArenaViewportController';
import { requestPhoneLandscape } from '../PhoneViewport';
import type { SimMasterRuntime } from '../SimMasterRuntime';

let controller: ArenaViewportController;
let bootAssetsReady: Promise<void>;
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
    setQuality: vi.fn(), resize: vi.fn(), invalidateRobotModel: vi.fn(),
    render: vi.fn((_frame: RenderFrameState) => {}),
    getIndustrialCameraSource: () => null,
    getStats: () => ({ ...original.renderStats, backendId: id }),
    hasPresentedFrame: vi.fn(() => true),
    isSuperseded: vi.fn(() => false),
    isPresentationLost: vi.fn(() => false),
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
  const frame: RenderFrameState = { ...buildMenuOrbitFrame(arenaId, venueId, 2, 0, renderQuality), cameraMode: 2 };
  const stepFrame = vi.fn();
  const poll = vi.fn(() => null);
  const ready = vi.fn();
  const progress = vi.fn();
  const layers = {
    create: vi.fn(() => document.createElement('canvas')),
    reveal: vi.fn(), discard: vi.fn(), remember: vi.fn(),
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
    waitForBootAssetsReady: () => bootAssetsReady, reportRestoreProgress: vi.fn(),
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

beforeEach(() => { vi.useFakeTimers(); bootAssetsReady = Promise.resolve(); });
afterEach(() => {
  requestPhoneLandscape(false);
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

it('falls back from a hung WebGPU request only after the cold download gate opens', async () => {
  const front = makeBackend(webgpu), fallback = makeBackend(webgl);
  let complete!: () => void;
  front.init.mockImplementation(() => new Promise<void>(resolve => { complete = resolve; }));
  let release!: () => void;
  bootAssetsReady = new Promise<void>(resolve => { release = resolve; });
  const { tick, factory } = await fixture(front, fallback);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(factory).toHaveBeenCalledOnce();
  release();
  await vi.advanceTimersByTimeAsync(15_001);
  complete();
  await settle();
  tick();
  expect(front.dispose).toHaveBeenCalledOnce();
  expect(fallback.render).toHaveBeenCalledOnce();
});

it('falls back immediately when a new asset root fails and the old native frame is display-only', async () => {
  const front = makeBackend(native), next = makeBackend(native), fallback = makeBackend(webgl);
  next.init.mockRejectedValue(new Error('renderer unavailable'));
  const { tick, factory, layers } = await fixture(front, next, fallback);
  tick();
  front.isSuperseded.mockReturnValue(true);
  front.hasPresentedFrame.mockReturnValue(false);
  original.rebuildRenderContext();
  await settle();
  tick();
  expect(factory).toHaveBeenCalledTimes(3);
  expect(front.dispose).toHaveBeenCalledOnce();
  expect(next.dispose).toHaveBeenCalledOnce();
  expect(fallback.render).toHaveBeenCalledOnce();
  expect(layers.reveal).toHaveBeenCalledTimes(2);
  expect(useAppStore.getState().activeRenderBackendId).toBe(webgl);
});

it('creates a fresh instance when returning to a superseded process mid-switch', async () => {
  const front = makeBackend(native), next = makeBackend(webgpu), replacement = makeBackend(native);
  const { tick, factory } = await fixture(front, next, replacement);
  tick();
  original.setActiveRenderBackendId(webgpu);
  await settle();
  front.isSuperseded.mockReturnValue(true);
  front.hasPresentedFrame.mockReturnValue(false);
  original.setActiveRenderBackendId(native);
  await settle();
  tick();
  expect(factory).toHaveBeenCalledTimes(3);
  expect(front.dispose).toHaveBeenCalledOnce();
  expect(next.dispose).toHaveBeenCalledOnce();
  expect(replacement.render).toHaveBeenCalledOnce();
});

it('restarts an initialized renderer that never presents its first image', async () => {
  const front = makeBackend(webgpu), fallback = makeBackend(webgl);
  front.hasPresentedFrame.mockReturnValue(false);
  const { tick, layers } = await fixture(front, fallback);
  tick();
  expect(layers.reveal).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(90_001);
  tick();
  expect(front.dispose).toHaveBeenCalledOnce();
  expect(fallback.render).toHaveBeenCalledOnce();
  expect(layers.reveal).toHaveBeenCalledOnce();
});

it('retains the latest size and same-ID registration through asynchronous candidate decode', async () => {
  let resized!: (size: { contentRect: { width: number; height: number } }[]) => void;
  vi.stubGlobal('ResizeObserver', class {
    constructor(listener: typeof resized) { resized = listener; }
    observe() {}
    disconnect() {}
  });
  const front = makeBackend(webgpu), next = makeBackend(webgl);
  let finish!: () => void;
  next.loadArena.mockImplementation(() => new Promise<void>(resolve => { finish = resolve; }));
  const { tick, factory } = await fixture(front, next);
  tick(); tick();
  original.setActiveRenderBackendId(webgl);
  await settle();
  resized([{ contentRect: { width: 720, height: 396 } }]);
  resized([{ contentRect: { width: 800, height: 450 } }]);
  const entry = { ...original.robotCatalog[0], profileId: original.selectedProfileId, isCustomImported: true };
  original.registerCustomRobot(entry);
  original.registerCustomRobot(entry);
  for (const backend of [front, next]) {
    expect(backend.invalidateRobotModel).toHaveBeenCalledTimes(2);
    expect(backend.invalidateRobotModel).toHaveBeenLastCalledWith(entry.profileId);
  }
  expect(next.render).not.toHaveBeenCalled();
  finish();
  await settle();
  tick();
  expect(next.resize).toHaveBeenLastCalledWith(800, 450, 1);
  expect(next.resize.mock.invocationCallOrder.at(-1)).toBeLessThan(next.render.mock.invocationCallOrder[0]);
  expect(factory).toHaveBeenCalledTimes(2);
});

it('keeps the live image during a camera-only change and snapshots the newly presented robot', async () => {
  const front = makeBackend(native);
  const { tick, frame, runtime, layers } = await fixture(front);
  frame.viewedRobotId = 3;
  tick(); tick();
  front.hasPresentedFrame.mockReturnValue(false);
  frame.viewedRobotId = 103;
  tick(); tick();
  expect(runtime.invalidateArenaVisualReady).not.toHaveBeenCalled();
  expect(layers.remember).toHaveBeenCalledOnce();
  front.hasPresentedFrame.mockReturnValue(true);
  tick(); tick();
  expect(layers.remember).toHaveBeenCalledTimes(2);
});

it('keeps the last surface available until the recovery overlay has copied it', async () => {
  const copy = vi.fn(() => true);
  const front = { ...makeBackend(native), drawLastFrameToCanvas: copy };
  const { tick, ready } = await fixture(front, makeBackend(webgl));
  tick(); tick();
  const freeze = document.createElement('canvas');
  ready.mockImplementation((key: string | null) => {
    if (key === null) controller.drawLastFrameToCanvas(freeze);
  });
  front.lose();
  expect(copy).toHaveBeenCalledExactlyOnceWith(freeze);
  expect(copy.mock.invocationCallOrder[0]).toBeLessThan(front.dispose.mock.invocationCallOrder[0]);
  expect(controller.drawLastFrameToCanvas(freeze)).toBe(false);
});

it('does not reuse an old ready key or accept an obsolete failure on a rapid round trip', async () => {
  const front = makeBackend(webgpu);
  const { ready, tick, onArena, frame, runtime } = await fixture(front);
  tick(); tick();
  ready.mockClear();
  runtime.notifyArenaVisualReady.mockClear();
  let reject!: (error: Error) => void;
  front.loadArena.mockImplementationOnce(() => new Promise<void>((_, fail) => { reject = fail; }));
  const { arenaId, venueId } = original;
  const other = arenaId === 'lab_flat' ? 'rmuc2027_7v7' : 'lab_flat';
  onArena(other, venueId);
  expect(ready).toHaveBeenLastCalledWith(null);
  front.hasPresentedFrame.mockReturnValue(false);
  onArena(arenaId, venueId);
  await settle();
  reject(new Error('retired load'));
  await settle();
  tick(); tick();
  expect(frame.arenaId).toBe(arenaId);
  expect(runtime.notifyArenaVisualFailure).not.toHaveBeenCalled();
  expect(runtime.notifyArenaVisualReady).not.toHaveBeenCalled();
  front.hasPresentedFrame.mockReturnValue(true);
  tick();
  expect(runtime.notifyArenaVisualReady).not.toHaveBeenCalled();
  tick();
  expect(runtime.notifyArenaVisualReady).toHaveBeenCalledExactlyOnceWith(arenaId, venueId);
  expect(ready).toHaveBeenLastCalledWith(`${arenaId}|${venueId}`);
});

it('waits for native replay to republish ready after a transient upload context loss', async () => {
  const front = makeBackend(native);
  const { tick, ready, runtime, factory } = await fixture(front);
  tick(); tick();
  front.hasPresentedFrame.mockReturnValue(false);
  front.isPresentationLost.mockReturnValue(true);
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

it.each([
  ['zh-CN', '未检测到可用硬件 Vulkan 驱动 (exitCode=1)\n[stderr] /home/test/libvulkan.so.1', '未检测到可用硬件 Vulkan 驱动'],
  ['en-US', 'No compatible Vulkan ICD (Vulkan 1.1 required)', 'No hardware Vulkan driver detected.'],
  ['zh-CN', 'No hardware Vulkan driver detected (software or unsupported devices: llvmpipe)', '未检测到可用硬件 Vulkan 驱动'],
] as const)('identifies missing Vulkan on a failed %s native handoff without showing raw diagnostics', async (language, detail, reason) => {
  const front = makeBackend(webgl), next = makeBackend(native);
  next.init.mockRejectedValue(new Error(detail));
  const { tick } = await fixture(front, next);
  tick(); tick();
  useAppStore.setState({ language });
  original.setActiveRenderBackendId(native);
  await settle();
  const state = useAppStore.getState();
  const message = state.toastNotifications.find(t => t.dedupeKey === 'render:backend-error')?.message;
  expect(message).toContain(reason);
  expect(message).toContain('WebGL2');
  expect(message).not.toMatch(/exitCode|stderr|\/home|llvmpipe|1\.1 required/);
  expect(state.activeRenderBackendId).toBe(webgl);
  expect(front.dispose).not.toHaveBeenCalled();
});

it('identifies the Vulkan loader failure when falling back without an existing surface', async () => {
  const next = makeBackend(native), fallback = makeBackend(webgl);
  next.init.mockRejectedValue(new Error('Vulkan loader unavailable (libvulkan.so.1)'));
  useAppStore.setState({ language: 'zh-CN' });
  const { tick } = await fixture(next, fallback);
  tick();
  const state = useAppStore.getState();
  expect(state.toastNotifications.at(-1)?.message).toBe('未检测到可用硬件 Vulkan 驱动，回退至 WebGL2');
  expect(state.activeRenderBackendId).toBe(webgl);
  expect(fallback.render).toHaveBeenCalledOnce();
});

it.each([webgpu, native] as const)('clears only stale fallback notices once %s presents', async target => {
  const front = makeBackend(webgl), nativeAttempt = makeBackend(native), retry = makeBackend(target);
  nativeAttempt.init.mockRejectedValue(new Error('No hardware Vulkan driver detected'));
  retry.hasPresentedFrame.mockReturnValue(false);
  const { tick } = await fixture(front, nativeAttempt, retry);
  tick(); tick();
  original.pushToast('warning', 'Interrupted', 7000, 'gpu:recovery');
  original.pushToast('success', 'Exported', 3600, 'diag:export');
  original.setActiveRenderBackendId(native);
  await settle();
  original.setActiveRenderBackendId(target);
  await settle();
  tick();
  const keys = () => useAppStore.getState().toastNotifications.map(item => item.dedupeKey);
  expect(keys()).toEqual(['gpu:recovery', 'diag:export', 'render:backend-error']);
  retry.hasPresentedFrame.mockReturnValue(true);
  tick();
  expect(keys()).toEqual(['diag:export']);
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

it.each([webgpu, webgl] as const)('reveals %s without drawing the old surface twice or disposing it before paint', async id => {
  const front = makeBackend(id === webgpu ? webgl : webgpu);
  const next = makeBackend(id);
  next.hasPresentedFrame.mockReturnValue(false);
  const { tick, layers } = await fixture(front, next);
  tick(); tick();
  original.setActiveRenderBackendId(id);
  await settle();
  tick();
  expect(front.render).toHaveBeenCalledTimes(3);
  expect(layers.reveal).toHaveBeenCalledOnce();
  next.hasPresentedFrame.mockReturnValue(true);
  tick();
  expect(front.render).toHaveBeenCalledTimes(3);
  expect(layers.reveal).toHaveBeenCalledTimes(2);
  expect(front.dispose).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(16);
  expect(front.dispose).toHaveBeenCalledOnce();
  controller.dispose();
  expect(front.dispose).toHaveBeenCalledOnce();
});

it('flushes pending idle disposals when closing the viewport immediately after a handoff', async () => {
  const front = makeBackend(webgpu), next = makeBackend(webgl);
  const idle = vi.fn(() => 42);
  const cancel = vi.fn();
  vi.stubGlobal('requestIdleCallback', idle);
  vi.stubGlobal('cancelIdleCallback', cancel);
  const { tick } = await fixture(front, next);
  tick(); tick();
  original.setActiveRenderBackendId(webgl);
  await settle();
  tick();
  expect(idle).toHaveBeenCalledOnce();
  expect(front.dispose).not.toHaveBeenCalled();
  controller.dispose();
  expect(cancel).toHaveBeenCalledWith(42);
  expect(front.dispose).toHaveBeenCalledOnce();
  expect(next.dispose).toHaveBeenCalledOnce();
});

it('uses idle budgets for candidate init, arena, models and warmup, and cancels stale slices', async () => {
  const front = makeBackend(webgl);
  const next = Object.assign(makeBackend(webgpu), { prewarmSceneAsync: vi.fn(async () => {}) });
  const { frames } = await fixture(front, next);
  const cancel = vi.fn();
  let runIdle!: IdleRequestCallback;
  vi.stubGlobal('requestIdleCallback', (cb: IdleRequestCallback) => { runIdle = cb; return 17; });
  vi.stubGlobal('cancelIdleCallback', cancel);
  const advanceFrame = () => {
    const [id, cb] = Array.from(frames).at(-1)!;
    frames.delete(id);
    cb(id * 20);
  };
  original.setActiveRenderBackendId(webgpu);
  await settle();
  advanceFrame();
  runIdle({ didTimeout: false, timeRemaining: () => 1 });
  await settle();
  expect(next.init).not.toHaveBeenCalled();
  runIdle({ didTimeout: true, timeRemaining: () => 0 });
  await settle();
  expect(next.init).toHaveBeenCalledOnce();
  expect(next.loadArena).not.toHaveBeenCalled();
  advanceFrame();
  runIdle({ didTimeout: false, timeRemaining: () => 8 });
  await settle();
  expect(next.loadArena).toHaveBeenCalledOnce();
  expect(next.ensureRobotModel).not.toHaveBeenCalled();
  advanceFrame();
  runIdle({ didTimeout: false, timeRemaining: () => 8 });
  await settle();
  expect(next.ensureRobotModel).toHaveBeenCalledOnce();
  expect(next.prewarmSceneAsync).not.toHaveBeenCalled();
  advanceFrame();
  original.setActiveRenderBackendId(webgl);
  await settle();
  expect(cancel).toHaveBeenCalledWith(17);
  expect(next.dispose).toHaveBeenCalledOnce();
  expect(next.prewarmSceneAsync).not.toHaveBeenCalled();
  expect(front.dispose).not.toHaveBeenCalled();
});

it.each([webgpu, webgl, native] as const)('commits only the last menu venue when a %s load is still in progress', async id => {
  const front = makeBackend(id);
  const { tick, ready, onArena, runtime } = await fixture(front);
  const { arenaId, venueId } = original;
  useAppStore.setState({ screen: 'menu' });
  tick(); tick();
  ready.mockClear();
  let finish!: () => void;
  front.loadArena.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
  onArena(arenaId, venueId === 'none' ? 'shenzhen_bay_sports_center_gymnasium' : 'none');
  onArena(arenaId, venueId);
  tick();
  expect(ready).not.toHaveBeenCalled();
  expect(front.render.mock.lastCall?.[0].venueId).toEqual(venueId);
  finish();
  await settle();
  expect(front.loadArena).toHaveBeenLastCalledWith(arenaId, venueId);
  tick(); tick();
  expect(ready).toHaveBeenCalledExactlyOnceWith(`${arenaId}|${venueId}`);
  expect(runtime.notifyArenaVisualReady).toHaveBeenLastCalledWith(arenaId, venueId);
  expect(front.render.mock.lastCall?.[0].venueId).toEqual(venueId);
});

it('syncs untransformed landscape canvas dimensions when html[data-landscape-fallback] toggles and across handoffs', async () => {
  vi.stubGlobal('innerWidth', 390);
  vi.stubGlobal('innerHeight', 844);
  vi.stubGlobal('devicePixelRatio', 2);

  const front = makeBackend(webgpu), next = makeBackend(webgl);
  const { tick, layers } = await fixture(front, next);
  const canvas = layers.create.mock.results[0].value as HTMLCanvasElement;
  let rotated = false;
  Object.defineProperty(canvas, 'clientWidth', { configurable: true, get: () => rotated ? 844 : 390 });
  Object.defineProperty(canvas, 'clientHeight', { configurable: true, get: () => rotated ? 390 : 844 });
  vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 844));
  layers.create.mockImplementation(() => {
    const nextCanvas = document.createElement('canvas');
    Object.defineProperty(nextCanvas, 'clientWidth', { configurable: true, value: 844 });
    Object.defineProperty(nextCanvas, 'clientHeight', { configurable: true, value: 390 });
    vi.spyOn(nextCanvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 844));
    return nextCanvas;
  });

  tick(); tick();
  rotated = true;
  requestPhoneLandscape(true);
  expect(front.resize).toHaveBeenLastCalledWith(844, 390, 2);

  // Handoff while landscape fallback is active must apply untransformed 844x390 before first render
  original.setActiveRenderBackendId(webgl);
  await settle();
  expect(next.resize).toHaveBeenLastCalledWith(844, 390, 2);
  expect(next.render).not.toHaveBeenCalled();
});

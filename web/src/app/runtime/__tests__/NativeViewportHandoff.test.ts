// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { IRenderBackend, RenderFrameState } from '@/contracts';
import type { RenderShmFrame } from '@/contracts/DesktopBridge';
import type { InputAdapter } from '@/input';
import { LocalEngineClient } from '@/net';
import { RenderShmBackend } from '@/render/RenderShmBackend';
import { packSmicFrame } from '@/render/SmicPacker';
import { canvasFixture, RenderPeer } from '@/render/__tests__/nativeRenderFixture';
import { createSampleFrame } from '@/render/__tests__/renderFrameFixture';
import { useAppStore } from '@/store';
import { ArenaViewportController } from '../../ArenaViewportController';
import { PlatformShellAdapter } from '../../PlatformShellAdapter';
import type { SimMasterRuntime } from '../../SimMasterRuntime';
import { EngineConnection } from '../EngineConnection';
import { EngineContext } from '../EngineContext';
import { NativeRenderClient } from '../NativeRenderClient';

const original = useAppStore.getState();

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1));
  vi.stubGlobal('cancelAnimationFrame', vi.fn());
  useAppStore.setState({
    activeRenderBackendId: 'three-webgl2', screen: 'arena', selectedTeam: 'red', selectedRobotId: 3, cameraMode: 2,
    capabilities: { ...original.capabilities, canUseNativeRender: true, localEngineConnected: true },
    lease: { ...original.lease, isSelfActiveController: true },
    sensorsStatus: { ...original.sensorsStatus, enabled: true, cameraWidth: 64, cameraHeight: 64, cameraFps: 30 },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  useAppStore.setState(original);
  localStorage.clear();
});

function webSurface() {
  return {
    id: 'three-webgl2' as const,
    init: vi.fn(async () => {}), loadArena: vi.fn(async () => {}), ensureRobotModel: vi.fn(async () => {}),
    setQuality: vi.fn(), resize: vi.fn(), getIndustrialCameraSource: () => null,
    render: vi.fn((_frame: RenderFrameState) => {}), dispose: vi.fn(),
    getStats: () => ({ ...original.renderStats, backendId: 'three-webgl2' as const }),
  } satisfies IRenderBackend;
}

it.each(['ws', 'shm'])('hands the live viewport and industrial camera to a v2 %s peer only on matching readback', async kind => {
  const peer = new RenderPeer();
  const engine = new LocalEngineClient({ clientKind: kind === 'ws' ? 'browser' : 'electron' });
  vi.spyOn(engine, 'isConnected').mockReturnValue(true);
  vi.spyOn(engine, 'prepareAssets').mockResolvedValue();
  vi.spyOn(engine, 'configureRender').mockResolvedValue({
    running: true, available: true, width: 96, height: 64, ticket: 'single-use',
  });
  vi.spyOn(engine, 'openRenderSocket').mockReturnValue(peer.asSocket());
  const sensor = vi.spyOn(engine, 'sendSmicFrame').mockReturnValue(true);
  const poll = vi.fn<() => RenderShmFrame | null>(() => null);
  const close = vi.fn();
  const shell = new PlatformShellAdapter(() => kind === 'shm' ? {
    isElectron: true, hasDirectRenderShm: true, openDirectRenderShm: () => ({ ok: true }),
    closeDirectRenderShm: close, pollRenderFrame: poll,
  } : undefined);
  const context = new EngineContext({ localEngine: engine, shell });
  const client = new NativeRenderClient(context, new EngineConnection(context));
  const frame = createSampleFrame();
  frame.cameraMode = 2;
  frame.industrialCamera = frame.mainCamera;
  const stepFrame = vi.fn();
  const input = { poll: vi.fn(() => null) };
  const runtime = {
    localEngine: engine,
    attachViewportBootDriver: () => () => {}, subscribeArenaAssetsReady: () => () => {},
    waitForBootAssetsReady: async () => {}, reportRestoreProgress: vi.fn(),
    notifyArenaVisualReady: vi.fn(), notifyArenaVisualFailure: vi.fn(), invalidateArenaVisualReady: vi.fn(),
    isTestSlowdownEnabled: () => false,
    session: {
      stepFrame, getLatestRenderFrame: () => frame,
      getLatestMatchSnapshot: () => ({ robots: [], elapsedSeconds: 0 }),
      getPerformanceStats: () => ({ localRobotTimeScale: 1 }),
    },
  };
  const incoming = canvasFixture();
  const originalWeb = webSurface();
  const nextWeb = webSurface();
  const candidates = [originalWeb, new RenderShmBackend(), nextWeb];
  const layers = {
    create: vi.fn(() => canvasFixture().canvas).mockReturnValueOnce(incoming.canvas),
    reveal: vi.fn(), discard: vi.fn(),
  };
  const viewport = new ArenaViewportController({ layers }, {
    runtime: runtime as unknown as SimMasterRuntime, backendFactory: () => candidates.shift()!,
  });
  const image = (seq: number, epoch = peer.init.switchEpoch) => {
    if (kind === 'ws') peer.image(seq, epoch);
    else poll.mockReturnValueOnce({
      width: 96, height: 64, format: 'bgra8', pixels: new Uint8Array(96 * 64 * 4),
      timestampNs: String((BigInt(epoch) << 32n) | BigInt(seq)),
    });
  };
  const packet = packSmicFrame({
    seq: 9, timestampNs: 342000000n, codec: 'rgba', width: 64, height: 64,
    payload: new Uint8Array(64 * 64 * 4),
  });
  client.bind();
  try {
    viewport.mount(canvasFixture().canvas, 'three-webgl2', input as unknown as InputAdapter);
    await vi.advanceTimersByTimeAsync(0);
    viewport.stepFrameTick(20);
    viewport.stepFrameTick(40);
    await client.switchRenderBackend('render-shm');
    await vi.advanceTimersByTimeAsync(0);
    viewport.stepFrameTick(60);
    expect(peer.init.transport).toBe(kind);
    expect(peer.scenes[0].getUint8(12)).toBe(2);
    expect(peer.scenes[0].getFloat32(24, true)).toBe(originalWeb.render.mock.lastCall![0].mainCamera.position.x);
    peer.ready();
    peer.onmessage!({ data: packet.buffer as ArrayBuffer });
    image(1, peer.init.switchEpoch + 1);
    viewport.stepFrameTick(80);
    expect(sensor).not.toHaveBeenCalled();
    expect(layers.reveal).toHaveBeenCalledOnce();
    expect(originalWeb.dispose).not.toHaveBeenCalled();
    expect(incoming.ctx.putImageData).not.toHaveBeenCalled();
    image(1);
    viewport.stepFrameTick(100);
    expect(layers.reveal.mock.lastCall![0]).toBe(incoming.canvas);
    expect(incoming.ctx.putImageData.mock.invocationCallOrder[0]).toBeLessThan(layers.reveal.mock.invocationCallOrder[1]);
    expect(layers.reveal.mock.invocationCallOrder[1]).toBeLessThan(originalWeb.dispose.mock.invocationCallOrder[0]);
    expect(useAppStore.getState().renderStatus.startupStage).toBe('ready');
    viewport.stepFrameTick(120);
    expect(peer.commands('settings.apply').at(-1)?.industrial).toMatchObject({ enabled: true, width: 64, height: 64 });
    peer.onmessage!({ data: packet.buffer as ArrayBuffer });
    expect(sensor).toHaveBeenCalledExactlyOnceWith(packet);
    expect(sensor.mock.calls[0][0].buffer).toBe(packet.buffer);
    await client.switchRenderBackend('three-webgl2');
    await vi.advanceTimersByTimeAsync(0);
    expect(peer.close).not.toHaveBeenCalled();
    viewport.stepFrameTick(140);
    expect(layers.reveal.mock.invocationCallOrder[2]).toBeLessThan(peer.close.mock.invocationCallOrder[0]);
    expect(peer.commands('session.shutdown')).toHaveLength(1);
    expect(close).toHaveBeenCalledTimes(kind === 'shm' ? 1 : 0);
    expect(stepFrame).toHaveBeenCalledTimes(7);
    expect(input.poll).toHaveBeenCalledTimes(7);
    expect(runtime.notifyArenaVisualFailure).not.toHaveBeenCalled();
  } finally {
    viewport.dispose();
    client.dispose();
  }
});

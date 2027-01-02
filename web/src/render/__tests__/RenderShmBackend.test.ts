import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RENDER_QUALITY } from '@/contracts';
import type { SimMasterDesktopBridge } from '@/contracts/DesktopBridge';
import { RENDER_FRAME_MAGIC } from '../RenderFrameEncoder';
import { computeRenderSurfaceSize, RenderShmBackend } from '../RenderShmBackend';
import { canvasFixture, gpu, RenderPeer, smfb } from './nativeRenderFixture';
import { createSampleFrame } from './renderFrameFixture';

async function setup(bridge?: SimMasterDesktopBridge, width = 96, height = 64) {
  const peer = new RenderPeer(bridge);
  const { canvas, ctx } = canvasFixture(width, height);
  const backend = new RenderShmBackend(() => peer.host);
  const frame = createSampleFrame();
  await backend.init(canvas, { ...DEFAULT_RENDER_QUALITY, selectedAdapterId: gpu.id, renderScale: 1.25 });
  const latest = () => vi.mocked(peer.host.publish).mock.calls.at(-1)![0];
  const render = () => backend.render(frame);
  return { peer, backend, frame, canvas, ctx, latest, render };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Render Protocol v2', () => {
  it('launches once at physical HiDPI resolution and pairs session.init with the first SRF2 camera', async () => {
    vi.stubGlobal('devicePixelRatio', 1.25);
    const { peer, frame, backend, render } = await setup(undefined, 1536, 864);
    expect(peer.host.launch).toHaveBeenCalledExactlyOnceWith({
      enabled: true, width: 1920, height: 1080, adapterId: gpu.id,
    });
    expect(peer.outbound).toHaveLength(0);
    await backend.loadArena(frame.arenaId, frame.venueId);
    frame.industrialCamera = frame.mainCamera;
    render();
    render();
    expect(peer.outbound).toHaveLength(2);
    expect(peer.binaryType).toBe('arraybuffer');
    expect(peer.init).toMatchObject({
      protocolVersion: 2, transport: 'ws', cameraSeq: 1, surfaceSeq: 1, adapterId: gpu.id,
      width: 1920, height: 1080, arenaId: frame.arenaId,
      settings: {
        quality: { preset: 'high', msaa: true },
        mainImaging: DEFAULT_RENDER_QUALITY.mainImaging, aimbotImaging: DEFAULT_RENDER_QUALITY.aimbotImaging,
      },
    });
    expect(peer.init.settings).not.toHaveProperty('appearance');
    for (const key of ['simulatedRayTracing', 'mainImaging', 'aimbotImaging', 'showOverheadHealthBars', 'selectedAdapterId', 'gpuPreference']) {
      expect(peer.init.settings.quality).not.toHaveProperty(key);
    }
    const scene = peer.scenes[0];
    expect(scene.getUint32(0, true)).toBe(RENDER_FRAME_MAGIC);
    expect(scene.getUint32(4, true)).toBe(peer.init.switchEpoch);
    expect(scene.getUint32(8, true)).toBe(1);
    expect(scene.getUint8(13)).toBe(1);
    expect(scene.getFloat32(24, true)).toBe(frame.mainCamera.position.x);
    expect(scene.getFloat32(72, true)).toBe(frame.mainCamera.position.x);
    expect(backend.hasPresentedFrame()).toBe(false);
    backend.dispose();
    expect(peer.commands('session.shutdown')).toHaveLength(1);
    expect(peer.close).toHaveBeenCalledOnce();
  });

  it('leaves the last image in place and sends nothing to the process rooted in a superseded asset tree', async () => {
    const { peer, backend, render, frame, ctx } = await setup();
    render();
    peer.ready();
    peer.image();
    render();
    expect(backend.hasPresentedFrame()).toBe(true);
    const sent = peer.outbound.length;
    expect(backend.isSuperseded()).toBe(false);
    Object.assign(peer.host, { assetsCurrent: false });
    expect(backend.isSuperseded()).toBe(true);
    await backend.ensureRobotModel('wheel_leg');
    render();
    expect(backend.hasPresentedFrame()).toBe(false);
    await backend.loadArena('rmul2027_3v3', frame.venueId);
    backend.render({ ...frame, arenaId: 'rmul2027_3v3' });
    expect(peer.outbound).toHaveLength(sent);
    expect(peer.commands('arena.load')).toHaveLength(0);
    expect(peer.commands('robot.load')).toHaveLength(0);
    expect(ctx.putImageData).toHaveBeenCalledOnce();
    backend.dispose();
    expect(peer.commands('session.shutdown')).toHaveLength(1);
  });

  it('never marks a launch or renderer progress as visual readiness, ignores stale and future camera stamps', async () => {
    const { peer, backend, latest, render, ctx } = await setup();
    render();
    peer.ready({ adapterFallback: true });
    peer.notify('load.progress', { stage: 'shaders', progress: 0, current: 0, total: 8, label: 'PSO', coldCompile: true });
    expect(latest()).toMatchObject({
      running: true, activeGpu: gpu.name, activeAdapterId: gpu.id, adapterFallback: true, hwRtCapable: true,
      supportsPlanarReflections: false,
      startupStage: 'shaders', startupProgress: 0, startupCurrent: 0, startupTotal: 8, startupColdCompile: true,
    });
    expect(peer.host.warn).toHaveBeenCalledWith('adapter', expect.stringContaining(gpu.id));
    peer.notify('load.progress', { stage: 'ready', progress: 1 });
    expect(latest().startupStage).toBe('first_frame');
    for (const [epoch, seq] of [[peer.init.switchEpoch + 1, 1], [peer.init.switchEpoch, 2], [peer.init.switchEpoch, 0]]) {
      peer.image(seq, epoch);
      render();
      expect(backend.hasPresentedFrame()).toBe(false);
    }
    expect(ctx.putImageData).not.toHaveBeenCalled();
    expect(peer.scenes).toHaveLength(1);
    peer.image();
    expect(backend.hasPresentedFrame()).toBe(false);
    render();
    expect(ctx.putImageData).toHaveBeenCalledOnce();
    expect(backend.hasPresentedFrame()).toBe(true);
    expect(latest()).toMatchObject({ startupProgress: 1, startupStage: 'ready' });
    peer.notify('frame.stats', { fps: 60, renderWorkMs: 5.4, gpuUtilizationPct: 47.4 });
    expect(backend.getStats()).toMatchObject({ fps: 60, renderWorkMs: 5.4, gpuUtilizationPct: 47.4 });
    peer.notify('frame.stats', { fps: 60, renderWorkMs: 4.5 });
    expect(backend.getStats().gpuUtilizationPct).toBeNull();
    backend.dispose();
  });

  it('keeps a changed camera hidden until the next readback after a cold load', async () => {
    const { peer, backend, render, ctx, frame } = await setup();
    vi.spyOn(performance, 'now').mockReturnValue(1);
    render();
    peer.ready();
    vi.mocked(performance.now).mockReturnValue(502);
    frame.mainCamera.target.x = 5;
    peer.image();
    render();
    expect(ctx.putImageData).not.toHaveBeenCalled();
    expect(peer.scenes[1].getUint32(8, true)).toBe(2);
    expect(peer.scenes[1].getFloat32(36, true)).toBe(5);
    peer.image(2);
    render();
    expect(backend.hasPresentedFrame()).toBe(true);
    backend.dispose();
  });

  it.each([1, 2] as const)('waits for the viewed robot when seat or spectator targets change in mode %i', async mode => {
    const { peer, backend, render, frame, ctx } = await setup();
    vi.spyOn(performance, 'now').mockReturnValue(10);
    frame.cameraMode = mode;
    frame.viewedRobotId = 3;
    render();
    peer.ready();
    for (const [seq, target] of [[1, 4], [2, 103]]) {
      frame.viewedRobotId = target;
      peer.image(seq);
      render();
      expect(backend.hasPresentedFrame()).toBe(false);
      expect(ctx.putImageData).not.toHaveBeenCalled();
      expect(peer.scenes.at(-1)?.getUint32(8, true)).toBe(seq + 1);
    }
    peer.image(3);
    render();
    expect(backend.hasPresentedFrame()).toBe(true);
    frame.viewedRobotId = 3;
    peer.image(4);
    render();
    expect(backend.hasPresentedFrame()).toBe(false);
    expect(ctx.putImageData).toHaveBeenCalledOnce();
    peer.image(5);
    render();
    expect(backend.hasPresentedFrame()).toBe(true);
    expect(ctx.putImageData).toHaveBeenCalledTimes(2);
    backend.dispose();
  });

  it('waits for the requested camera when the preview changes in the first display interval', async () => {
    const { peer, backend, render, frame, ctx } = await setup();
    frame.industrialCamera = frame.mainCamera;
    render();
    peer.ready();
    peer.image();
    backend.setQuality({ ...DEFAULT_RENDER_QUALITY, previewAimbotCamera: true });
    render();
    expect(backend.hasPresentedFrame()).toBe(false);
    expect(ctx.putImageData).not.toHaveBeenCalled();
    expect(peer.commands('settings.apply')[0].previewAimbotCamera).toBe(true);
    peer.image(2);
    render();
    expect(backend.hasPresentedFrame()).toBe(true);
    backend.dispose();
  });

  it('does not report the previous map or venue as ready while its final readback is in flight', async () => {
    const { peer, backend, render, frame, ctx } = await setup();
    render();
    peer.ready();
    peer.image();
    render();
    expect(backend.hasPresentedFrame()).toBe(true);
    const nextArena = 'rmul2027_3v3';
    await backend.loadArena(nextArena, frame.venueId);
    peer.image(2);
    render();
    expect(backend.hasPresentedFrame()).toBe(false);
    expect(peer.commands('arena.load')).toHaveLength(0);
    frame.arenaId = nextArena;
    render();
    expect(backend.hasPresentedFrame()).toBe(false);
    expect(ctx.putImageData).toHaveBeenCalledOnce();
    expect(peer.commands('arena.load')).toEqual([{ arenaId: nextArena }]);
    peer.image(3);
    render();
    expect(backend.hasPresentedFrame()).toBe(true);
    expect(backend.getStats().activeArenaId).toBe(nextArena);
    await backend.loadArena(nextArena, 'none');
    frame.venueId = 'none';
    peer.image(4);
    render();
    expect(backend.hasPresentedFrame()).toBe(false);
    expect(peer.commands('settings.apply').at(-1)?.venueId).toBe('none');
    peer.image(5);
    render();
    expect(backend.hasPresentedFrame()).toBe(true);
    expect(ctx.putImageData).toHaveBeenCalledTimes(3);
    backend.dispose();
  });

  it('sends the selected venue on a hot switch, and only the default probe for the lab', async () => {
    const { peer, backend, render, frame } = await setup();
    frame.venueId = 'none';
    try {
      render();
      peer.ready();
      peer.image();
      render();
      frame.venueId = 'shenzhen_bay_sports_center_gymnasium';
      await backend.loadArena(frame.arenaId, frame.venueId);
      peer.image(2);
      render();
      expect(peer.commands('settings.apply').at(-1)?.venueId).toBe('shenzhen_bay_sports_center_gymnasium');
      expect(backend.hasPresentedFrame()).toBe(false);
      peer.image(3);
      render();
      expect(backend.hasPresentedFrame()).toBe(true);
      frame.arenaId = 'lab_flat';
      await backend.loadArena(frame.arenaId, frame.venueId);
      peer.image(4);
      render();
      expect(peer.commands('settings.apply').at(-1)?.venueId).toBe('none');
    } finally {
      backend.dispose();
    }
  });

  it('keeps the actual presentation rate across suspension and the first visible readback', async () => {
    const peer = new RenderPeer();
    const { canvas, ctx } = canvasFixture();
    const page = new EventTarget();
    Object.assign(canvas, { ownerDocument: page });
    const remove = vi.spyOn(page, 'removeEventListener');
    const backend = new RenderShmBackend(() => peer.host);
    await backend.init(canvas, DEFAULT_RENDER_QUALITY);
    const frame = createSampleFrame();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    backend.render(frame);
    peer.ready();
    const draw = (seq: number, time: number) => {
      clock.mockReturnValue(time);
      peer.image(seq);
      backend.render(frame);
      expect(ctx.putImageData).toHaveBeenCalledTimes(seq);
      return backend.getStats();
    };
    draw(1, 0);
    const stats = draw(2, 20);
    expect(stats).toMatchObject({ fps: 50, frameTimeMs: 20 });
    expect(draw(3, 6020)).toMatchObject({ fps: 50, frameTimeMs: 20 });
    page.dispatchEvent(new Event('visibilitychange'));
    expect(draw(4, 6220)).toMatchObject({ fps: 50, frameTimeMs: 20 });
    expect(draw(5, 6250).frameTimeMs).toBeGreaterThan(20);
    backend.dispose();
    expect(remove).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
  });

  it('times out a stuck write queue even when the last submitted camera was acknowledged', async () => {
    const { peer, backend, render } = await setup();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(1);
    render();
    peer.ready();
    peer.image();
    peer.bufferedAmount = 1024 * 1024;
    render();
    // A suspended tab should not trip the watchdog.
    clock.mockReturnValue(100_000);
    render();
    for (let i = 1; i <= 10; ++i) {
      clock.mockReturnValue(100_000 + i * 1_000);
      render();
    }
    clock.mockReturnValue(110_001);
    expect(render).toThrow('readback timeout');
    backend.dispose();
  });

  it('bounds unacknowledged submissions and never advances skipped projectile or prop deltas', async () => {
    const { peer, backend, render, frame } = await setup();
    frame.projectiles[0].isResting = true;
    render();
    peer.ready();
    peer.image();
    for (let i = 0; i < 20; ++i) render();
    expect(peer.scenes).toHaveLength(4);
    peer.bufferedAmount = 1024 * 1024;
    frame.projectiles[0].position.x = 8;
    frame.props.redBaseHp = 200;
    peer.image(4);
    render();
    expect(peer.scenes).toHaveLength(4);
    peer.bufferedAmount = 0;
    render();
    const [first, next, , , catchup] = peer.scenes;
    expect(catchup.getUint32(8, true)).toBe(5);
    expect(catchup.byteLength).toBeGreaterThan(next.byteLength + 16);
    expect(first.byteLength).toBeGreaterThan(next.byteLength + 16);
    expect(new TextDecoder().decode(catchup.buffer)).toContain('"redBaseHp":200');
    backend.dispose();
  });

  it('resets scene deltas on arena.load, coalesces settings and never puts an image into control JSON', async () => {
    const { peer, backend, render, frame } = await setup();
    render();
    peer.ready({ backend: 'Vulkan', supportsPlanarReflections: true });
    peer.image();
    render();
    const previousSize = peer.scenes[0].byteLength;
    backend.setQuality({ ...DEFAULT_RENDER_QUALITY, preset: 'low' });
    backend.setQuality({ ...DEFAULT_RENDER_QUALITY, preset: 'ultra', rayTracing: true });
    frame.arenaId = 'rmul2027_3v3';
    await backend.loadArena(frame.arenaId, frame.venueId);
    await backend.ensureRobotModel('wheel_leg');
    render();
    expect(peer.commands('settings.apply')).toMatchObject([{
      quality: { preset: 'ultra', rayTracing: true },
    }]);
    expect(peer.commands('settings.apply')[0]).not.toHaveProperty('appearance');
    expect(peer.commands('settings.apply')[0].quality).not.toHaveProperty('simulatedRayTracing');
    expect(peer.commands('arena.load')).toEqual([{ arenaId: frame.arenaId }]);
    expect(peer.commands('robot.load')).toEqual([{ profileId: 'wheel_leg' }]);
    expect(peer.scenes.at(-1)!.byteLength).toBe(previousSize);
    for (const payload of peer.outbound.filter(item => typeof item === 'string')) {
      expect(payload).not.toMatch(/render\.configure|robots|projectiles|mainCamera/);
    }
    peer.notify('render.rayFallback', { reason: 'No RT', hwRtCapable: false, rayTracing: 'off' });
    backend.setQuality({ ...DEFAULT_RENDER_QUALITY, preset: 'ultra', rayTracing: true });
    render();
    expect(peer.host.warn).toHaveBeenCalledExactlyOnceWith('ray', 'No RT');
    expect(peer.commands('settings.apply').at(-1)?.quality).toMatchObject({ rayTracing: false });
    backend.dispose();
  });

  it('recovers the hardware preference after basic lighting and masks unsupported reflection controls', async () => {
    const { peer, backend, render, latest } = await setup();
    const quality = { ...DEFAULT_RENDER_QUALITY, rayTracing: true, planarReflections: true };
    backend.setQuality({ ...quality, preset: 'low' });
    render();
    expect(peer.init.settings.quality).toMatchObject({
      shadows: false, bloom: false, rayTracing: false, planarReflections: false,
    });
    peer.ready();
    peer.notify('render.rayFallback', { reason: 'Basic shading', hwRtCapable: true, rayTracing: 'off' });
    peer.image();
    backend.setQuality(quality);
    render();
    expect(latest().hwRtCapable).toBe(true);
    expect(latest().rayFallback).toBeUndefined();
    expect(peer.commands('settings.apply').at(-1)?.quality).toMatchObject({
      shadows: true, bloom: true, rayTracing: true, planarReflections: false,
    });
    backend.dispose();
  });

  it('keeps an explicit raster fallback when later settings still request hardware reflections', async () => {
    const { peer, backend, render, latest } = await setup();
    backend.setQuality({ ...DEFAULT_RENDER_QUALITY, rayTracing: true, planarReflections: true });
    render();
    peer.ready();
    peer.notify('render.rayFallback', { reason: 'PSO unavailable', hwRtCapable: false, rayTracing: 'off' });
    peer.image();
    render();
    expect(latest()).toMatchObject({ hwRtCapable: false, rayFallback: 'off' });
    expect(peer.commands('settings.apply').at(-1)?.quality).toMatchObject({
      rayTracing: false, planarReflections: false,
    });
    backend.dispose();
  });

  it('switches surfaces once for consecutive resizes and preserves the outgoing canvas until valid pixels arrive', async () => {
    expect(computeRenderSurfaceSize(2560, 1440)).toEqual({ width: 1920, height: 1080 });
    expect(computeRenderSurfaceSize(2560, 1353)).toEqual({ width: 1980, height: 1046 });
    const { peer, backend, render, canvas, ctx } = await setup();
    render();
    peer.ready();
    peer.image();
    render();
    backend.resize(900, 400, 1);
    backend.resize(160, 90, 1.5);
    render();
    expect(canvas.width).toBe(96);
    const size = { width: 240, height: 135 };
    expect(peer.commands('transport.select')).toEqual([{ ...size, transport: 'ws', surfaceSeq: 2 }]);
    peer.surface({ surfaceSeq: 1 });
    peer.image(2);
    render();
    expect(ctx.putImageData).toHaveBeenCalledOnce();
    peer.surface();
    peer.image(4, peer.init.switchEpoch, size);
    render();
    expect(canvas.width).toBe(240);
    expect(canvas.height).toBe(135);
    expect(peer.host.launch).toHaveBeenCalledOnce();
    backend.dispose();
  });

  it('reports SHM mapping failure then negotiates a new WS surface in the same session', async () => {
    const { backend, peer, render } = await setup({
      hasDirectRenderShm: true, openDirectRenderShm: () => ({ ok: false, error: 'No mapping' }),
      closeDirectRenderShm: vi.fn(), pollRenderFrame: () => null,
    });
    render();
    peer.ready();
    expect(peer.init.transport).toBe('shm');
    expect(peer.host.warn).toHaveBeenCalledWith('shm', expect.stringContaining('No mapping'));
    expect(peer.commands('transport.select')[0]).toMatchObject({ transport: 'ws', surfaceSeq: 2 });
    peer.surface();
    render();
    peer.image(2);
    render();
    expect(backend.hasPresentedFrame()).toBe(true);
    backend.dispose();
  });

  it('leaves capture and delivery to the local camera mapping', async () => {
    const { backend, peer, render, frame } = await setup();
    expect(backend.getIndustrialCameraSource()).toBeNull();
    frame.industrialCamera = frame.mainCamera;
    render();
    expect(peer.init.settings).not.toHaveProperty('industrial');
    backend.dispose();
  });

  it('refuses ambiguous capability and fallback reports', async () => {
    for (const invalid of ['session.ready', 'simulated', 'unknown']) {
      const { backend, peer, render } = await setup();
      const loss = vi.fn();
      backend.onDeviceLost(loss);
      render();
      if (invalid === 'session.ready') peer.ready({ adapterDetails: [{ ...gpu, hwRtCapable: 'false' }] });
      else {
        peer.ready();
        peer.notify('render.rayFallback', { reason: 'Unknown mode', hwRtCapable: false, rayTracing: invalid });
      }
      expect(loss).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        message: invalid === 'session.ready' ? 'Invalid render session' : 'Invalid render fallback',
      }));
      expect(backend.hasPresentedFrame()).toBe(false);
      backend.dispose();
    }
  });

  it('rejects malformed frames, signals loss once and stops only its own session', async () => {
    const { backend, peer, render } = await setup();
    const loss = vi.fn();
    backend.onDeviceLost(loss);
    render();
    peer.ready();
    peer.onmessage!({ data: smfb(peer.init, peer.init.switchEpoch, 1).slice(0, -1) });
    peer.onclose!();
    expect(loss).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'Invalid SMFB frame dimensions' }));
    expect(backend.hasPresentedFrame()).toBe(false);
    backend.dispose();
    backend.dispose();
    expect(peer.host.launch).toHaveBeenCalledOnce();
    expect(peer.close).toHaveBeenCalledOnce();
  });
});

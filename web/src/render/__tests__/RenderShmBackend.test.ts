import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RENDER_QUALITY,
  RobotLedState,
  type EngineStatePushPayload,
  type RenderFrameState,
  type RenderQualityConfig,
} from '@/contracts';
import {
  computeRenderSurfaceSize,
  RenderShmBackend,
  setDefaultRenderEngineTransport,
  type SimMasterDesktopBridge,
  type RenderEngineTransport,
  type RenderRayFallbackEvent,
  type RenderStatusWithFallback,
} from '../RenderShmBackend';

function createMockCanvas(rectWidth = 1000, rectHeight = 500): HTMLCanvasElement {
  return {
    width: rectWidth,
    height: rectHeight,
    getBoundingClientRect: () => ({
      width: rectWidth,
      height: rectHeight,
      top: 0,
      left: 0,
      right: rectWidth,
      bottom: rectHeight,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }),
    getContext: () => null,
  } as unknown as HTMLCanvasElement;
}

function createSampleFrame(arenaId = 'rmuc2027_7v7'): RenderFrameState {
  return {
    timestampMs: 1234,
    arenaId,
    venueId: 'default_studio',
    cameraMode: 3,
    mainCamera: {
      position: { x: 8, y: -6, z: 4 },
      target: { x: 0, y: 0, z: 0.5 },
      up: { x: 0, y: 0, z: 1 },
      fovDeg: 68,
      nearM: 0.045,
      farM: 120,
    },
    robots: [
      {
        robotId: 3,
        team: 'red',
        profileId: 'wheel_leg',
        stickerNumber: 3,
        position: { x: 1.5, y: 2.0, z: 0.2 },
        orientation: { x: 0, y: 0, z: 0, w: 1 },
        joints: { gimbal_yaw_joint: 0.4, gimbal_pitch_joint: -0.1 },
        gimbalYawRad: 0.4,
        gimbalPitchRad: -0.1,
        hp: 180,
        maxHp: 200,
        hpRatio: 0.9,
        respawnProgress: 0,
        ledState: RobotLedState.Normal,
        isLocalPlayer: true,
        isAlive: true,
      },
    ],
    projectiles: [
      {
        id: 1,
        caliberMm: 17,
        luminous: true,
        position: { x: 2, y: 0, z: 0.5 },
        velocity: { x: 24, y: 0, z: 0 },
        isResting: false,
      },
    ],
    props: {
      redBaseOpening: 0.5,
      blueBaseOpening: 0,
      redBaseHp: 5000,
      blueBaseHp: 5000,
      redOutpostAngleRad: 0.3,
      blueOutpostAngleRad: 0,
      redOutpostHp: 1000,
      blueOutpostHp: 1000,
      redOutpostOwner: 'red',
      blueOutpostOwner: 'blue',
      powerRuneAngleRad: 1.2,
      powerRuneLitMask: 1,
      powerRuneLockedMask: 0,
      powerRuneTeam: 'red',
      stationDoorOpenRed: 0,
      stationDoorOpenBlue: 0,
    },
    quality: {
      ...DEFAULT_RENDER_QUALITY,
      mainImaging: { ...DEFAULT_RENDER_QUALITY.mainImaging },
      aimbotImaging: { ...DEFAULT_RENDER_QUALITY.aimbotImaging },
    },
  };
}

function createMockTransport() {
  const pushListeners = new Set<(push: EngineStatePushPayload) => void>();
  const sent: Array<{ type: string; payload: unknown }> = [];
  const transport: RenderEngineTransport = {
    isConnected: () => true,
    sendRequest: vi.fn(async (type, payload) => {
      sent.push({ type, payload });
      return {
        available: true,
        running: true,
        shmName: 'simmaster_fb_1',
        width: 1920,
        height: 1080,
        backendName: 'Render · D3D12',
        activeGpu: 'RTX Test',
      } as never;
    }),
    onStatePush: (cb) => {
      pushListeners.add(cb);
      return () => pushListeners.delete(cb);
    },
  };
  return {
    transport,
    sent,
    emitPush: (push: EngineStatePushPayload) => {
      for (const cb of pushListeners) cb(push);
    },
  };
}

describe('RenderShmBackend', () => {
  const originalWindow = globalThis.window;

  afterEach(() => {
    setDefaultRenderEngineTransport(null);
    if (originalWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = originalWindow;
    }
  });

  it('computes exact 1:1 physical pixels on init and resize, bypassing non-integer renderScale', async () => {
    const configureDesktop = vi.fn();
    const { transport, sent } = createMockTransport();

    (globalThis as Record<string, unknown>).window = {
      devicePixelRatio: 1.25,
      simmasterDesktop: {
        isElectron: true,
        configureRender: configureDesktop,
      } satisfies SimMasterDesktopBridge,
    };

    const quality: RenderQualityConfig = {
      ...DEFAULT_RENDER_QUALITY,
      preset: 'ultra',
      renderScale: 1.25, // Must be bypassed for native render!
      msaa: true,
      rayTracing: true,
      mainImaging: { ...DEFAULT_RENDER_QUALITY.mainImaging, ispProfile: 'fpv-link', exposureEv: 0.31 },
      aimbotImaging: { ...DEFAULT_RENDER_QUALITY.aimbotImaging, exposureMs: 2.0 },
    };

    const backend = new RenderShmBackend({ engineClient: transport });
    await backend.init(createMockCanvas(1536, 864), quality);

    // 1536 * 1.25 = 1920, 864 * 1.25 = 1080 (exact physical 1080p, no renderScale distortion)
    expect(backend.getViewportPhysicalSize()).toEqual({ width: 1920, height: 1080 });
    expect(configureDesktop).toHaveBeenCalledWith(
      expect.objectContaining({
        width: 1920,
        height: 1080,
        quality: expect.objectContaining({
          msaa: true,
          rayTracing: true,
          mainImaging: expect.objectContaining({ ispProfile: 'fpv-link', exposureEv: 0.31 }),
          aimbotImaging: expect.objectContaining({ exposureMs: 2.0 }),
        }),
      }),
    );

    backend.resize(1280, 720, 1.5);
    expect(backend.getViewportPhysicalSize()).toEqual({ width: 1920, height: 1080 });

    backend.resize(1000, 600, 1.25);
    expect(backend.getViewportPhysicalSize()).toEqual({ width: 1250, height: 750 });
    expect(sent.some((m) => m.type === 'render.configure')).toBe(true);

    backend.dispose();
  });

  it('forwards live frame state (camera, robots, projectiles, props, arenaId) to desktop IPC and engine WS', async () => {
    const sendFrameDesktop = vi.fn();
    const { transport, sent } = createMockTransport();

    (globalThis as Record<string, unknown>).window = {
      devicePixelRatio: 1,
      simmasterDesktop: {
        isElectron: true,
        sendRenderFrameState: sendFrameDesktop,
        configureRender: vi.fn(),
      } satisfies SimMasterDesktopBridge,
    };

    const backend = new RenderShmBackend({ engineClient: transport });
    await backend.init(createMockCanvas(1280, 720), DEFAULT_RENDER_QUALITY);
    sent.length = 0;

    const frame = createSampleFrame('rmul2027_3v3');
    backend.render(frame);

    expect(sendFrameDesktop).toHaveBeenCalledTimes(1);
    expect(sendFrameDesktop).toHaveBeenCalledWith(frame);
    expect(sent.length).toBe(1);
    expect(sent[0].type).toBe('render.configure');
    expect(sent[0].payload).toMatchObject({
      enabled: true,
      width: 1280,
      height: 720,
      arenaId: 'rmul2027_3v3',
      frame,
    });

    backend.dispose();
  });

  it('handles incoming render.rayFallback event cleanly and disables future RT requests', async () => {
    const notifyFallbackDesktop = vi.fn();
    const configureDesktop = vi.fn();
    const fallbackEvents: RenderRayFallbackEvent[] = [];
    const { transport, emitPush } = createMockTransport();

    (globalThis as Record<string, unknown>).window = {
      devicePixelRatio: 1,
      simmasterDesktop: {
        isElectron: true,
        configureRender: configureDesktop,
        notifyRenderRayFallback: notifyFallbackDesktop,
      } satisfies SimMasterDesktopBridge,
    };

    const backend = new RenderShmBackend({
      engineClient: transport,
      onRayFallback: (ev) => fallbackEvents.push(ev),
    });
    await backend.init(createMockCanvas(1280, 720), {
      ...DEFAULT_RENDER_QUALITY,
      rayTracing: true,
    });

    const statusWithFallback: RenderStatusWithFallback = {
      available: true,
      running: true,
      shmName: 'simmaster_fb_1',
      width: 1280,
      height: 720,
      backendName: 'Render · D3D12',
      activeGpu: 'Mock GPU',
      event: 'render.rayFallback',
      rayFallback: {
        reason: 'Inline ray tracing PSO creation failed',
        hwRtCapable: false,
        rayTracing: 'off',
      },
    };
    emitPush({ render: statusWithFallback });

    expect(fallbackEvents).toHaveLength(1);
    expect(fallbackEvents[0]).toEqual({
      reason: 'Inline ray tracing PSO creation failed',
      hwRtCapable: false,
      rayTracing: 'off',
    });
    expect(notifyFallbackDesktop).toHaveBeenCalledWith(fallbackEvents[0]);
    expect(backend.getLastRayFallback()).toEqual(fallbackEvents[0]);

    // Subsequent setQuality keeps rayTracing off once hardware RT fallback has occurred
    configureDesktop.mockClear();
    backend.setQuality({ ...DEFAULT_RENDER_QUALITY, rayTracing: true });
    expect(configureDesktop).toHaveBeenCalledWith(
      expect.objectContaining({
        quality: expect.objectContaining({ rayTracing: false }),
      }),
    );

    backend.dispose();
  });

  it('uses registered default engine transport, sends fire-and-forget frame envelopes, and acks/replays SHM frames', async () => {
    const ackMock = vi.fn();
    const replayMock = vi.fn();
    let frameCb: ((f: { width: number; height: number; pixels: Uint8Array; format: 'bgra8' }) => void) | null = null;

    const sentEnvelopes: Array<{ type: string; payload: unknown }> = [];
    const sendRequestMock = vi.fn(async () => ({
      available: true,
      running: true,
      shmName: 'simmaster_fb_99',
      width: 1280,
      height: 720,
      backendName: 'Render · D3D12',
      activeGpu: 'RTX Test',
    }));

    const liveTransport: RenderEngineTransport = {
      isConnected: () => true,
      sendRequest: sendRequestMock as RenderEngineTransport['sendRequest'],
      sendEnvelope: vi.fn((env) => {
        sentEnvelopes.push(env);
        return true;
      }),
      onStatePush: () => () => {},
    };
    setDefaultRenderEngineTransport(liveTransport);

    (globalThis as Record<string, unknown>).window = {
      devicePixelRatio: 1,
      simmasterDesktop: {
        isElectron: true,
        configureRender: vi.fn(),
        onRenderFrame: (cb) => {
          frameCb = cb as typeof frameCb;
          return () => {
            frameCb = null;
          };
        },
        ackRenderFrame: ackMock,
        requestRenderFrameReplay: replayMock,
      } satisfies SimMasterDesktopBridge,
    };

    const backend = new RenderShmBackend();
    await backend.init(createMockCanvas(1280, 720), DEFAULT_RENDER_QUALITY);
    expect(replayMock).toHaveBeenCalledTimes(1);
    expect(sendRequestMock).toHaveBeenCalledTimes(1);

    // Duplicate resize with identical dimensions must NOT spam duplicate configure requests
    backend.resize(1280, 720, 1);
    expect(sendRequestMock).toHaveBeenCalledTimes(1);

    // Incoming SHM frame must trigger backpressure ack
    expect(frameCb).not.toBeNull();
    frameCb!({ width: 2, height: 2, pixels: new Uint8Array(16), format: 'bgra8' });
    expect(ackMock).toHaveBeenCalledTimes(1);
    expect(backend.getReceivedFrameCount()).toBe(1);

    // Frame state sync uses fire-and-forget sendEnvelope (zero sendRequest status flood)
    sendRequestMock.mockClear();
    backend.render(createSampleFrame('rmuc2027_7v7'));
    expect(sendRequestMock).not.toHaveBeenCalled();
    expect(sentEnvelopes).toHaveLength(1);
    expect(sentEnvelopes[0].type).toBe('render.configure');
    const next = createSampleFrame('rmuc2027_7v7');
    backend.render(next);
    expect(sentEnvelopes).toHaveLength(2);
    expect(sentEnvelopes[1].payload).toMatchObject({ frame: next });

    backend.dispose();
  });

  it('uses preserveDrawingBuffer:false, always acks invalid frames, and sends one diagnostic desktop frame', async () => {
    const ackMock = vi.fn();
    const sendFrameDesktop = vi.fn();
    let capturedContextAttrs: Record<string, unknown> | null = null;
    const canvas = {
      width: 1280,
      height: 720,
      getBoundingClientRect: () => ({
        width: 1280,
        height: 720,
        top: 0,
        left: 0,
        right: 1280,
        bottom: 720,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }),
      getContext: vi.fn((type: string, attrs?: Record<string, unknown>) => {
        if (type === 'webgl2') capturedContextAttrs = attrs ?? null;
        return null;
      }),
    } as unknown as HTMLCanvasElement;

    const { transport } = createMockTransport();
    (globalThis as Record<string, unknown>).window = {
      devicePixelRatio: 1,
      simmasterDesktop: {
        isElectron: true,
        configureRender: vi.fn(),
        sendRenderFrameState: sendFrameDesktop,
        ackRenderFrame: ackMock,
      } satisfies SimMasterDesktopBridge,
    };

    const backend = new RenderShmBackend({ engineClient: transport });
    await backend.init(canvas, DEFAULT_RENDER_QUALITY);

    // WebGL2 context requests preserveDrawingBuffer:false so ANGLE avoids extra 7.7MB backbuffer copies
    expect(capturedContextAttrs).toMatchObject({ preserveDrawingBuffer: false });

    // Even invalid/truncated frames MUST still invoke ackRenderFrame so main-process pump never stalls at 5 FPS
    backend.pushFrame({ width: 100, height: 100, pixels: new Uint8Array(8), format: 'bgra8' });
    expect(ackMock).toHaveBeenCalledTimes(1);

    // The main process only needs one readiness notification.
    const sample = createSampleFrame('rmuc2027_7v7');
    backend.render(sample);
    backend.render(sample);
    backend.render(sample);
    expect(sendFrameDesktop).toHaveBeenCalledTimes(1);

    backend.dispose();
  });

  it('caps SHM surface size to aspect-exact 1080p budget and polls direct zero-IPC SHM on render()', async () => {
    expect(computeRenderSurfaceSize(1920, 1080)).toEqual({ width: 1920, height: 1080 });
    expect(computeRenderSurfaceSize(2560, 1440)).toEqual({ width: 1920, height: 1080 });
    const ultrawide = computeRenderSurfaceSize(2560, 1353);
    expect(ultrawide).toEqual({ width: 1980, height: 1046 });
    expect(ultrawide.width * ultrawide.height).toBeLessThanOrEqual(1920 * 1080);

    const ackMock = vi.fn();
    const replayMock = vi.fn();
    const onFrameMock = vi.fn();
    let seq = 0;
    const pollMock = vi.fn(() => {
      seq += 1;
      return {
        width: 4,
        height: 2,
        pixels: new Uint8Array(4 * 2 * 4),
        format: 'bgra8' as const,
        frameSeq: String(seq),
      };
    });

    const { transport } = createMockTransport();
    (globalThis as Record<string, unknown>).window = {
      devicePixelRatio: 1,
      simmasterDesktop: {
        isElectron: true,
        hasDirectRenderShm: true,
        isDirectRenderShmOpen: () => true,
        pollRenderFrame: pollMock,
        onRenderFrame: onFrameMock,
        ackRenderFrame: ackMock,
        requestRenderFrameReplay: replayMock,
        configureRender: vi.fn(),
      } satisfies SimMasterDesktopBridge,
    };

    const backend = new RenderShmBackend({ engineClient: transport });
    await backend.init(createMockCanvas(2560, 1353), DEFAULT_RENDER_QUALITY);

    expect(backend.getViewportPhysicalSize()).toEqual({ width: 1980, height: 1046 });
    expect(backend.getStats().backendBadge).toBe('光追渲染器 · D3D12/Vulkan');
    // Direct SHM poll on init fetched Frame 1 with ZERO IPC subscription / replay / ack
    expect(onFrameMock).not.toHaveBeenCalled();
    expect(replayMock).not.toHaveBeenCalled();
    expect(ackMock).not.toHaveBeenCalled();
    expect(backend.getReceivedFrameCount()).toBe(1);

    // Each render() rAF tick polls directly from SHM with ZERO ackRenderFrame IPC round-trip
    backend.render(createSampleFrame('rmuc2027_7v7'));
    expect(backend.getReceivedFrameCount()).toBe(2);
    expect(ackMock).not.toHaveBeenCalled();

    backend.dispose();
  });

  it('forwards industrialCamera mount pose in render.configure frame envelope while keeping JS industrial source null', async () => {
    const sentEnvelopes: Array<{ type: string; payload: unknown }> = [];
    const transport: RenderEngineTransport = {
      isConnected: () => true,
      sendRequest: vi.fn(async () => ({
        available: true,
        running: true,
        shmName: 'simmaster_fb_1',
        width: 1280,
        height: 720,
        backendName: 'Render · D3D12',
        activeGpu: 'RTX Test',
      }) as never),
      sendEnvelope: vi.fn((env) => {
        sentEnvelopes.push(env);
        return true;
      }),
      onStatePush: () => () => {},
    };

    const backend = new RenderShmBackend({ engineClient: transport });
    await backend.init(createMockCanvas(1280, 720), DEFAULT_RENDER_QUALITY);
    expect(backend.getIndustrialCameraSource()).toBeNull();

    const frameWithIndustrial: RenderFrameState = {
      ...createSampleFrame('rmuc2027_7v7'),
      industrialCamera: {
        position: { x: 0.2, y: 0, z: 0.55 },
        target: { x: 4.2, y: 0, z: 0.55 },
        up: { x: 0, y: 0, z: 1 },
        fovDeg: 56,
        nearM: 0.04,
        farM: 120,
      },
    };
    backend.render(frameWithIndustrial);

    expect(sentEnvelopes).toHaveLength(1);
    expect(sentEnvelopes[0].type).toBe('render.configure');
    expect((sentEnvelopes[0].payload as { frame?: RenderFrameState }).frame?.industrialCamera).toEqual(
      frameWithIndustrial.industrialCamera,
    );

    backend.dispose();
  });
});

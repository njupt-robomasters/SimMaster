import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RENDER_QUALITY,
  type IIndustrialCameraSource,
  type IRenderBackend,
  type IndustrialCameraConfig,
  type IndustrialFramePacket,
  type RenderQualityConfig,
  type SensorsBridgeStatus,
} from '@/contracts';
import {
  ArenaViewportController,
  normalizeIndustrialCameraConfig,
  resolveIndustrialCameraConfigFromState,
} from '@/app/ArenaViewportController';
import {
  LocalEngineBridge,
  normalizeCameraLiveSettings,
} from '@/app/runtime/LocalEngineBridge';
import type { InputAdapter } from '@/input';
import {
  LocalEngineClient,
  type EngineWebSocketLike,
} from '@/net/LocalEngineClient';
import { computeIndustrialCameraExposure, IndustrialCameraStreamer } from '@/render/IndustrialCameraStreamer';
import { computeImagingExposure } from '@/render/ThreeJsRenderBackend';
import { WebLocalSession } from '@/sim/WebLocalSession';
import { useAppStore } from '@/store';

class MockEngineSocket implements EngineWebSocketLike {
  readyState = 0;
  binaryType = 'arraybuffer';
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;

  sentEnvelopes: Array<{ id?: string; type: string; payload: unknown }> = [];

  constructor(_url: string) {
    queueMicrotask(() => {
      this.readyState = 1;
      this.onopen?.({});
    });
  }

  send(data: string | Uint8Array | ArrayBuffer): void {
    if (typeof data !== 'string') return;
    const env = JSON.parse(data) as { id?: string; type: string; payload: unknown };
    this.sentEnvelopes.push(env);
    if (env.type === 'engine.hello') {
      this.emitServer({
        id: env.id,
        type: 'engine.welcome',
        payload: {
          protocolVersion: 1,
          engineApiVersion: 2,
          hostMode: 'desktop-embedded' as const,
          engineVersion: '0.1.0',
          enginePid: 4242,
          osPlatform: 'windows',
          capabilities: {
            localEngineConnected: true,
            isElectronShell: true,
            availableMcuBackends: ['qemu'], canUseOpenOcd: true,
            canBridgeWslSensors: true,
            canUseNativeRender: false,
            allowDirectControlInRoom: true,
            availableRenderBackends: ['three-webgpu', 'three-webgl2'],
            hasWebGpu: true,
            isSecureContext: true,
          },
          lease: {
            activeControllerClientId: 'test-cli',
            activeControllerKind: 'electron',
            activeControllerLabel: 'Test',
            isSelfActiveController: true,
            connectedClientsCount: 1,
            leaseEpoch: 1,
          },
          gpus: [],
          render: {
            available: false,
            running: false,
            width: 1280,
            height: 720,
          },
          sensors: makeSensorsStatus({
            enabled: true,
            cameraWidth: 640,
            cameraHeight: 480,
            cameraFps: 30,
            cameraLiveSettings: {
              width: 640,
              height: 480,
              frameRate: 30,
              exposureUs: 2000,
              gainDb: 0,
              autoExposure: false,
              streaming: false,
              revision: 0,
            },
          }),
          mcuBoards: [],
        },
      });
    } else if (env.type === 'sensors.wslList') {
      this.emitServer({
        id: env.id,
        type: 'sensors.wslList',
        payload: { distros: ['Ubuntu'], selectedDistro: 'Ubuntu' },
      });
    }
  }

  emitServer(envelope: { id?: string; type: string; payload: unknown }): void {
    queueMicrotask(() => {
      this.onmessage?.({ data: JSON.stringify(envelope) });
    });
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.({});
  }
}

function makeSensorsStatus(overrides: Partial<SensorsBridgeStatus> = {}): SensorsBridgeStatus {
  return {
    enabled: true,
    usbipPort: 3241,
    usbipListening: true,
    cameraMode: 'hikvision-u3v',
    cameraWidth: 640,
    cameraHeight: 480,
    cameraFps: 30,
    cameraBandwidthMbps: 0,
    cdcSerialAttached: false,
    mid360UdpEnabled: false,
    mid360TargetHost: '127.0.0.1',
    mid360TargetPort: 56301,
    mid360PointsPerSec: 0,
    selectedWslDistro: 'Ubuntu',
    availableWslDistros: ['Ubuntu'],
    lastError: null,
    cdcSerialEnabled: true,
    cameraExposureMs: 2.0,
    cameraGainDb: 0.0,
    ...overrides,
  };
}

describe('Hikrobot GenICam live exposure/gain/resolution back-propagation & pre-pack fixes', () => {
  afterEach(() => {
    useAppStore.getState().resetStore();
    vi.restoreAllMocks();
  });

  it('syncs incoming cameraLiveSettings to aimbotImaging & IndustrialCameraStreamer with zero sensors.configure feedback loop', async () => {
    let activeSocket: MockEngineSocket | null = null;
    class CapturingMockSocket extends MockEngineSocket {
      constructor(url: string) {
        super(url);
        activeSocket = this;
      }
    }

    const client = new LocalEngineClient({
      clientId: 'test-cli',
      clientKind: 'electron',
      WebSocketImpl: CapturingMockSocket,
    });
    const bridge = new LocalEngineBridge({ localEngine: client });
    bridge.bind();

    // Seed custom initial aimbotImaging (3.5 ms) to verify revision=0 welcome does NOT overwrite it.
    useAppStore.getState().patchAimbotImaging({ exposureMs: 3.5, gainDb: 1.5, autoExposure: false });

    const configuredCalls: IndustrialCameraConfig[] = [];
    const qualityCalls: RenderQualityConfig[] = [];
    let deliverFrame!: (packet: IndustrialFramePacket) => void;
    const mockIndustrialSource: IIndustrialCameraSource = {
      configure: (cfg) => configuredCalls.push({ ...cfg }),
      subscribe: (listener) => { deliverFrame = listener; return () => {}; },
      getBandwidthMbps: () => 0,
    };
    const mockBackend: IRenderBackend = {
      id: 'three-webgl2',
      init: async () => {},
      loadArena: async () => {},
      ensureRobotModel: async () => {},
      setQuality: (q) => qualityCalls.push(q),
      resize: () => {},
      render: () => {},
      getIndustrialCameraSource: () => mockIndustrialSource,
      getStats: () => ({
        backendId: 'three-webgl2',
        backendBadge: 'WebGL2',
        gpuName: 'TestGPU',
        fps: 60,
        frameTimeMs: 16.6,
        drawCalls: 1,
        triangles: 100,
        activeArenaId: 'lab_flat',
      }),
      dispose: () => {},
    };

    const controller = new ArenaViewportController(
      {},
      {
        backendFactory: () => mockBackend,
        runtime: {
          attachViewportBootDriver: () => () => {},
          subscribeArenaAssetsReady: () => () => {},
          waitForBootAssetsReady: async () => {},
          reportRestoreProgress: () => {},
          notifyArenaVisualReady: () => {},
          resolveAssetUrl: (p: string) => p,
          localEngine: client,
          session: {
            setRenderQuality: () => {},
            setOrbitMenuActive: () => {},
            getLatestMatchSnapshot: () => useAppStore.getState().matchSnapshot,
            subscribeShotFired: () => () => {},
          },
        } as unknown as NonNullable<ConstructorParameters<typeof ArenaViewportController>[1]>['runtime'],
      },
    );

    const fakeCanvas = {
      width: 640,
      height: 480,
      getBoundingClientRect: () => ({ width: 640, height: 480 }),
    } as unknown as HTMLCanvasElement;
    const fakeInput = {
      setDriverContext: () => {},
      clearTransientInputs: () => {},
      exitPointerLock: () => {},
    } as unknown as InputAdapter;

    controller.mount(fakeCanvas, 'three-webgl2', fakeInput);
    await client.connectToPort(18740);
    await new Promise((r) => setTimeout(r, 10));

    // Welcome with revision=0 must leave user's aimbotImaging intact (3.5 ms, 1.5 dB)
    expect(useAppStore.getState().renderQuality.aimbotImaging.exposureMs).toBe(3.5);
    expect(useAppStore.getState().renderQuality.aimbotImaging.gainDb).toBe(1.5);

    const sensorsConfigureBefore = activeSocket!.sentEnvelopes.filter((e) => e.type === 'sensors.configure').length;
    expect(sensorsConfigureBefore).toBe(0);

    // Device-driven GenICam change at 1280x720, 90 fps, 4 ms and 12 dB.
    activeSocket!.emitServer({
      type: 'sensors.status',
      payload: makeSensorsStatus({
        enabled: true,
        cameraWidth: 1280,
        cameraHeight: 720,
        cameraFps: 90,
        cameraExposureMs: 4.0,
        cameraGainDb: 12.0,
        cameraLiveSettings: {
          width: 1280,
          height: 720,
          frameRate: 90,
          exposureUs: 4000,
          gainDb: 12.0,
          autoExposure: false,
          streaming: true,
          revision: 1,
        },
      }),
    });
    await new Promise((r) => setTimeout(r, 10));

    const rq1 = useAppStore.getState().renderQuality;
    expect(rq1.aimbotImaging.exposureMs).toBe(4);
    expect(rq1.aimbotImaging.gainDb).toBe(12);
    expect(rq1.aimbotImaging.autoExposure).toBe(false);
    expect(rq1.aimbotExposureMs).toBe(4);

    // Verify rendered exposure multiplier updates immediately (brighter than default 2ms 0dB = 0.125)
    const expAfter = computeIndustrialCameraExposure(rq1.aimbotImaging);
    expect(expAfter).toBeCloseTo((4.0 / 16.0) * Math.pow(10, 12.0 / 20.0), 4);
    expect(computeImagingExposure(rq1.aimbotImaging)).toBeCloseTo(expAfter, 6);

    // Verify IndustrialCameraStreamer.configure received 1280x720 @ 90fps with 4x smaller native BayerRG8 wire codec for hikvision-u3v
    const lastCfg = configuredCalls[configuredCalls.length - 1];
    expect(lastCfg).toBeDefined();
    expect(lastCfg.enabled).toBe(true);
    expect(lastCfg.width).toBe(1280);
    expect(lastCfg.height).toBe(720);
    expect(lastCfg.targetFps).toBe(90);
    expect(lastCfg.codec).toBe('bayer_rg8');
    expect(qualityCalls.some((q) => q.aimbotImaging.exposureMs === 4 && q.aimbotImaging.gainDb === 12)).toBe(true);

    // Push revision=2 with AutoExposure=true and extreme/odd values -> clamped cleanly
    activeSocket!.emitServer({
      type: 'sensors.status',
      payload: makeSensorsStatus({
        enabled: true,
        cameraWidth: 1281,
        cameraHeight: 61,
        cameraFps: 240,
        cameraLiveSettings: {
          width: 1281,
          height: 61,
          frameRate: 240,
          exposureUs: 50000, // 50 ms
          gainDb: 60,        // clamped to 48 dB
          autoExposure: true,
          streaming: true,
          revision: 2,
        },
      }),
    });
    await new Promise((r) => setTimeout(r, 10));

    const rq2 = useAppStore.getState().renderQuality;
    expect(rq2.aimbotImaging.exposureMs).toBe(50);
    expect(rq2.aimbotImaging.gainDb).toBe(48);
    expect(rq2.aimbotImaging.autoExposure).toBe(true);

    const lastCfg2 = configuredCalls[configuredCalls.length - 1];
    expect(lastCfg2.width).toBe(1280); // even clamped
    expect(lastCfg2.height).toBe(64);  // min 64 even
    expect(lastCfg2.targetFps).toBe(240);

    const packet: IndustrialFramePacket = {
      seq: 1, timestampNs: 123n, width: 2, height: 2, codec: 'bayer_rg8', payload: new Uint8Array(4),
    };
    const send = vi.spyOn(client, 'sendSmicFrame');
    const lease = useAppStore.getState().lease;
    useAppStore.getState().setLease({ ...lease, isSelfActiveController: false });
    expect(configuredCalls.at(-1)?.enabled).toBe(false);
    deliverFrame(packet);
    expect(send).not.toHaveBeenCalled();
    useAppStore.getState().setLease(lease);
    expect(configuredCalls.at(-1)?.enabled).toBe(true);
    deliverFrame(packet);
    expect(send).toHaveBeenCalledOnce();

    const status = useAppStore.getState().sensorsStatus;
    useAppStore.getState().patchSensorsStatus({
      cameraMeasuredFps: 90, cameraBandwidthMbps: 10,
      cameraLiveSettings: { ...status.cameraLiveSettings!, streaming: false, revision: 3 },
    });
    expect(configuredCalls.at(-1)?.enabled).toBe(false);
    deliverFrame(packet);
    expect(send).toHaveBeenCalledOnce();

    // STRICT ONE-WAY GUARANTEE: zero sensors.configure messages bounced back to Engine!
    const sensorsConfigureAfter = activeSocket!.sentEnvelopes.filter((e) => e.type === 'sensors.configure').length;
    expect(sensorsConfigureAfter).toBe(0);

    controller.dispose();
    bridge.dispose();
    client.disconnect();
  });

  it('normalizes GenICam settings & IndustrialCameraStreamer accepts 64..1920 even dimensions', () => {
    const norm = normalizeCameraLiveSettings({
      width: 129,
      height: 97,
      frameRate: 240,
      exposureUs: 5, // 0.005 ms -> clamps to 0.01 ms
      gainDb: -4,    // clamps to 0 dB
      autoExposure: false,
      streaming: true,
      revision: 3,
    });
    expect(norm.width).toBe(128);
    expect(norm.height).toBe(96);
    expect(norm.frameRate).toBe(240);
    expect(norm.exposureMs).toBe(0.01);
    expect(norm.gainDb).toBe(0);

    const streamer = new IndustrialCameraStreamer();
    streamer.configure({
      enabled: true,
      width: 128,
      height: 96,
      targetFps: 30,
      codec: 'mjpeg',
      jpegQuality: 0.8,
      exposureEv: -3.0,
    });
    expect(streamer.getConfig().width).toBe(128);
    expect(streamer.getConfig().height).toBe(96);
    streamer.dispose();

    const cfg = normalizeIndustrialCameraConfig({
      enabled: true,
      width: 1921,
      height: 55,
      targetFps: 5,
      exposureEv: -2,
    });
    expect(cfg.width).toBe(1920);
    expect(cfg.height).toBe(64);
    expect(cfg.targetFps).toBe(10);

    const resolved = resolveIndustrialCameraConfigFromState({
      capabilities: { ...useAppStore.getState().capabilities, localEngineConnected: true },
      lease: { ...useAppStore.getState().lease, isSelfActiveController: true },
      sensorsStatus: makeSensorsStatus({
        enabled: true,
        cameraWidth: 640,
        cameraHeight: 480,
        cameraFps: 30,
        cameraLiveSettings: {
          width: 1440,
          height: 1080,
          frameRate: 45,
          exposureUs: 4000,
          gainDb: 6,
          autoExposure: false,
          streaming: true,
          revision: 5,
        },
      }),
      renderQuality: DEFAULT_RENDER_QUALITY,
    });
    expect(resolved.width).toBe(1440);
    expect(resolved.height).toBe(1080);
    expect(resolved.targetFps).toBe(45);
  });

  it('pre-pack fix #1: WebLocalSession.buildMatchSnapshot propagates isMatchFireLocked from authoritative tick', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);

    session.applyAuthoritativeMatchTick({
      sequence: 10,
      resetSequence: 1,
      stage: 4,
      robots: [
        { robotId: 3, hp: 200, maxHp: 200, online: true, isMatchFireLocked: true },
        { robotId: 103, hp: 200, maxHp: 200, online: true, locked: true },
      ],
    });

    const snap = session.getLatestMatchSnapshot();
    const r3 = snap.robots.find((r) => r.robotId === 3);
    const r103 = snap.robots.find((r) => r.robotId === 103);
    expect(r3?.isMatchFireLocked).toBe(true);
    expect(r3?.shooterPowerOn).toBe(false);
    expect(r103?.isMatchFireLocked).toBe(true);
    expect(r103?.shooterPowerOn).toBe(false);

    session.dispose();
  });

  it('pre-pack fix #3: WebGpuNodeMaterials guards both pow() calls in gradedLdr against WGSL pow(0.0, y) NaN', () => {
    const src = readFileSync(
      resolve(__dirname, '../../render/WebGpuNodeMaterials.ts'),
      'utf8',
    );
    const emitter = readFileSync(resolve(__dirname, '../../render/three/EmitterToneMapping.ts'), 'utf8');
    expect(src).toContain('emitterColor(tslMod, lin, ldrOutput.rgb)');
    expect(emitter).toContain('pow(max(chromaClamped, vec3(1e-6, 1e-6, 1e-6)), vec3(1.0 / 2.2))');
    expect(emitter).toContain('step(vec3(1e-6, 1e-6, 1e-6), chromaClamped)');
    expect(src).toContain('pow(max(clampedCol, vec3(1e-6, 1e-6, 1e-6)), vec3(float(1.0).div(safeGamma)))');
    expect(src).toContain('step(vec3(1e-6, 1e-6, 1e-6), clampedCol)');
  });
});

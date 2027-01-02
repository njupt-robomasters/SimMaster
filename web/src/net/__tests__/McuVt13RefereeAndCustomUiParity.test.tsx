// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_WEB_CAPABILITIES,
  LOCAL_ENGINE_PROTOCOL_VERSION,
  MatchStage,
  type EngineWelcomePayload,
  type IRenderBackend,
  type MatchSnapshot,
  type RenderFrameState,
  type SightGraphicPrimitive,
  type SimPerformanceStats,
} from '@/contracts';
import { ArenaViewportController } from '@/app/ArenaViewportController';
import { SimMasterRuntime } from '@/app/SimMasterRuntime';
import {
  computeVt13MouseCounts,
  sanitizeMatchSnapshotForRefereeSync,
} from '@/app/runtime/LocalEngineBridge';
import { InputAdapter } from '@/input';
import { LocalEngineClient, type EngineWebSocketLike, type McuHilPosePayload } from '@/net';
import { DEFAULT_VT13_STATE, useAppStore } from '@/store';
import { CustomUiCanvas } from '@/ui/hud/CustomUiCanvas';
import { deriveLiveRefereeValues } from '@/ui/panels/oscilloscope/refereeSignalCatalog';

function createFakeLocalEngineWs() {
  const sentEnvelopes: Array<{ id?: string; type: string; payload: Record<string, unknown> }> = [];
  let activeSocket: FakeWs | null = null;

  class FakeWs implements EngineWebSocketLike {
    readyState = 0;
    binaryType = 'arraybuffer';
    onopen: ((ev: unknown) => void) | null = null;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    onclose: ((ev: unknown) => void) | null = null;

    constructor() {
      activeSocket = this;
      queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.({});
      });
    }

    emitServer(type: string, payload: unknown, id?: string): void {
      this.onmessage?.({
        data: JSON.stringify({ ...(id ? { id } : {}), type, payload }),
      });
    }

    send(data: string | Uint8Array | ArrayBuffer): void {
      if (typeof data !== 'string') return;
      const env = JSON.parse(data) as { id?: string; type: string; payload: Record<string, unknown> };
      sentEnvelopes.push(env);

      if (env.type === 'engine.hello') {
        const welcome: EngineWelcomePayload = {
          protocolVersion: LOCAL_ENGINE_PROTOCOL_VERSION,
          engineApiVersion: 2,
          hostMode: 'standalone' as const,
          engineVersion: '0.1.0',
          enginePid: 4242,
          osPlatform: 'windows',
          capabilities: {
            ...DEFAULT_WEB_CAPABILITIES,
            localEngineConnected: true,
            availableMcuBackends: ['qemu'], canUseOpenOcd: true,
            canBridgeWslSensors: true,
          },
          lease: {
            activeControllerClientId: String(env.payload.clientId ?? 'cli-1'),
            activeControllerKind: 'browser',
            activeControllerLabel: 'Test Browser',
            isSelfActiveController: true,
            connectedClientsCount: 1,
            leaseEpoch: 1,
          },
          gpus: [],
          render: {
            available: false,
            running: false,
            width: 0,
            height: 0,
          },
          sensors: {
            enabled: false,
            usbipPort: 0,
            usbipListening: false,
            cameraMode: 'uvc-mjpeg',
            cameraWidth: 1280,
            cameraHeight: 720,
            cameraFps: 60,
            cameraBandwidthMbps: 0,
            cdcSerialAttached: false,
            mid360UdpEnabled: false,
            mid360TargetHost: '127.0.0.1',
            mid360TargetPort: 56301,
            mid360PointsPerSec: 0,
            selectedWslDistro: '',
            availableWslDistros: [],
            lastError: null,
          },
          mcuBoards: [],
        };
        queueMicrotask(() => this.emitServer('engine.welcome', welcome, env.id));
      } else if (env.type === 'mcu.startHil') {
        queueMicrotask(() =>
          this.emitServer(
            'mcu.hilStatus',
            {
              running: true,
              arenaId: String(env.payload.arenaId ?? 'rmuc2027_7v7'),
              profileId: String(env.payload.profileId ?? 'wheel_leg'),
              robotId: Number(env.payload.robotId ?? 3),
              localRobotTimeScale: 1.0,
              publishHz: 60,
              backend: 'qemu',
              propJointCount: 40,
              activeRemoteCount: 0,
              boards: [],
            },
            env.id,
          ),
        );
      }
    }

    close(): void {
      this.readyState = 3;
    }
  }

  return { WsCtor: FakeWs, sentEnvelopes, getSocket: () => activeSocket };
}

function createFakeRenderBackend(): IRenderBackend {
  return {
    id: 'three-webgl2',
    init: vi.fn(async () => {}),
    loadArena: vi.fn(async () => {}),
    ensureRobotModel: vi.fn(async () => {}),
    render: vi.fn((_frame: RenderFrameState) => {}),
    resize: vi.fn(),
    setQuality: vi.fn(),
    getIndustrialCameraSource: () => null,
    getStats: vi.fn(() => ({
      backendId: 'three-webgl2' as const,
      backendBadge: 'WebGL2',
      gpuName: 'Mock',
      fps: 60,
      frameTimeMs: 16.6,
      drawCalls: 10,
      triangles: 1000,
      activeArenaId: 'rmuc2027_7v7' as const,
    })),
    dispose: vi.fn(),
  };
}

const DEFAULT_PERF: SimPerformanceStats = {
  worldTimeScale: 1,
  localRobotTimeScale: 1,
  physicsStepMs: 0.5,
  physicsHz: 1000,
  isLocalSlowdownActive: false,
  engineBackend: 'local-native-mujoco',
};

describe('MCU VT13 Mouse-Y, Referee Parity, Heat/Energy & 0x0301 Custom UI', () => {
  let root: Root | null = null;
  let hostEl: HTMLDivElement | null = null;

  beforeEach(() => {
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    useAppStore.getState().resetStore();
    useAppStore.setState({
      screen: 'arena',
      arenaId: 'rmuc2027_7v7',
      venueId: 'shenzhen_bay_sports_center_gymnasium',
      selectedTeam: 'red',
      selectedRobotId: 3,
      selectedProfileId: 'wheel_leg',
      controlSource: 'mcu',
      vt13State: { ...DEFAULT_VT13_STATE, pressedKeys: {} },
    });
  });

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    hostEl?.remove();
    hostEl = null;
    vi.unstubAllGlobals();
  });

  it('matches native RenderViewportControl.Input.cs VT13 mouse X/Y/Z signs and integer-Y sensitivity formula 1:1', () => {
    // Default sensitivity = 36:
    // X = trunc(dx * 0.1 * 60 * 36 / 100) = trunc(dx * 2.16)
    // Y = trunc(-dy * 0.1 * trunc(60 * 36 / 100)) = trunc(-dy * 2.1)
    // Z = trunc(wheel * 100)
    const upRight = computeVt13MouseCounts(100, -100, 1, 36);
    expect(upRight.mouseX).toBe(216); // Right -> +X
    expect(upRight.mouseY).toBe(210); // Up (dy < 0) -> +Y (previously inverted!)
    expect(upRight.mouseZ).toBe(100); // Scroll up -> +Z

    const downLeft = computeVt13MouseCounts(-100, 100, -2, 36);
    expect(downLeft.mouseX).toBe(-216); // Left -> -X
    expect(downLeft.mouseY).toBe(-210); // Down (dy > 0) -> -Y
    expect(downLeft.mouseZ).toBe(-200); // Scroll down -> -Z

    // Sensitivity = 50 (60*50/100 = 30) and 100 (60*100/100 = 60)
    expect(computeVt13MouseCounts(10, -10, 0, 50)).toEqual({ mouseX: 30, mouseY: 30, mouseZ: 0 });
    expect(computeVt13MouseCounts(10, -10, 0, 100)).toEqual({ mouseX: 60, mouseY: 60, mouseZ: 0 });

    // Clamps cleanly to signed int16 range and never emits -0 or NaN
    expect(computeVt13MouseCounts(1_000_000, -1_000_000, 1_000, 100)).toEqual({
      mouseX: 32767,
      mouseY: 32767,
      mouseZ: 32767,
    });
    expect(computeVt13MouseCounts(Number.NaN, Number.POSITIVE_INFINITY, Number.NaN, 36)).toEqual({
      mouseX: 0,
      mouseY: 0,
      mouseZ: 0,
    });
  });

  it('forwards mouse-up -> positive mouseY, preserves RMB in MCU mode with autoAim=off, suppresses capture-entry LMB, and clears deltas on idle frame', async () => {
    const fake = createFakeLocalEngineWs();
    const client = new LocalEngineClient({ clientId: 'vt13-cli', WebSocketImpl: fake.WsCtor });
    const runtime = new SimMasterRuntime({
      localEngine: client,
      enableWasmWorker: false,
      registerGlobalDiag: false,
    });
    runtime.engineBridge.bind();
    await runtime.session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3, 1);
    await client.connectToPort(18740);
    await new Promise((r) => setTimeout(r, 20));

    const adapter = new InputAdapter({
      officialSensitivitySlider: 36,
      initialCameraMode: 1,
      isLoggedInPlayer: true,
      robotActiveOnline: true,
      allowDirectDrive: true,
      autoAimMode: 'off', // Must NOT drop RMB in MCU mode!
    });
    adapter.setDriverContext({
      autoAimMode: 'off',
      isMcuMode: true,
      allowDirectDrive: true,
      isLoggedInPlayer: true,
      robotActiveOnline: true,
    });

    const controller = new ArenaViewportController(
      {},
      { runtime, backendFactory: () => createFakeRenderBackend(), now: () => 1000 },
    );
    controller.mount(document.createElement('canvas'), 'three-webgl2', adapter);
    await new Promise((r) => setTimeout(r, 20));

    // Move mouse UP (dy = -50), RIGHT (dx = +40), scroll UP (+1), press RMB (autoAim=off), press LMB with capture suppression
    adapter.injectMouseDelta(40, -50);
    adapter.injectWheel(1);
    adapter.injectMouseButton(2, true, false);
    adapter.getPointerButtonState().markCaptureEnteredByLeftButton();
    adapter.injectMouseButton(0, true, false);

    // Step frame 1: must transmit mouseX > 0, mouseY > 0, mouseZ = +100, mouseRight = true, mouseLeft = false (suppressed)
    (controller as unknown as { stepFrameTick: (nowMs: number, dtSec: number) => void }).stepFrameTick(1000, 1 / 60);
    const vt13Frames1 = fake.sentEnvelopes.filter((e) => e.type === 'mcu.vt13');
    expect(vt13Frames1.length).toBeGreaterThanOrEqual(1);
    const first = vt13Frames1[vt13Frames1.length - 1].payload;
    expect(first.mouseX).toBe(86); // trunc(40 * 2.16)
    expect(first.mouseY).toBe(105); // trunc(-(-50) * 2.1) > 0!
    expect(first.mouseZ).toBe(100);
    expect(first.mouseRight).toBe(true);
    expect(first.mouseLeft).toBe(false);

    // Release LMB then press again -> LMB is no longer suppressed; no mouse movement -> deltas must reset to 0!
    adapter.injectMouseButton(0, false, false);
    adapter.injectMouseButton(0, true, false);
    (controller as unknown as { stepFrameTick: (nowMs: number, dtSec: number) => void }).stepFrameTick(1050, 1 / 60);
    const vt13Frames2 = fake.sentEnvelopes.filter((e) => e.type === 'mcu.vt13');
    const second = vt13Frames2[vt13Frames2.length - 1].payload;
    expect(second.mouseX).toBe(0);
    expect(second.mouseY).toBe(0);
    expect(second.mouseZ).toBe(0);
    expect(second.mouseLeft).toBe(true);
    expect(second.mouseRight).toBe(true);

    controller.dispose();
    runtime.engineBridge.dispose();
    client.disconnect();
  });

  it('wires MCU discharged shots to barrel heat, ammo consumption, overheat lock, energy/overpower, and immediate sim.refereeSync', async () => {
    const fake = createFakeLocalEngineWs();
    const client = new LocalEngineClient({ clientId: 'heat-cli', WebSocketImpl: fake.WsCtor });
    const runtime = new SimMasterRuntime({
      localEngine: client,
      enableWasmWorker: false,
      registerGlobalDiag: false,
    });
    runtime.engineBridge.bind();
    await runtime.session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3, 1);
    await client.connectToPort(18740);
    await new Promise((r) => setTimeout(r, 20));

    // Enter real InProgress stage and buy ammo so shots consume real ammo & trigger real overheat lock
    runtime.session.applyRefereeCommand('start-running');
    runtime.session.applyRefereeCommand('add-gold', 1, 500);
    runtime.session.getRefereeEngine().buyAmmo(3, { atSupplyOrBuffPoint: true, amount: 50 });

    const controller = new ArenaViewportController(
      {},
      { runtime, backendFactory: () => createFakeRenderBackend(), now: () => 2000 },
    );
    controller.mount(document.createElement('canvas'), 'three-webgl2', new InputAdapter());
    await new Promise((r) => setTimeout(r, 20));

    const beforeRobot = runtime.session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!;
    const ammoBefore = beforeRobot.ammoRemaining;
    const heatBefore = beforeRobot.currentHeat;

    // Emit MCU HIL pose with 3 discharged 17mm shots + real MCU energy snapshot (including overpower cut!)
    const pose: McuHilPosePayload = {
      running: true,
      robotId: 3,
      profileId: 'wheel_leg',
      arenaId: 'rmuc2027_7v7',
      simTimeSec: 5.0,
      mcuTimeUs: 5_000_000,
      localRobotTimeScale: 1.0,
      position: { x: 0, y: 0, z: 0.25 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
      linearVelocity: { x: 0, y: 0, z: 0 },
      angularVelocity: { x: 0, y: 0, z: 0 },
      gimbalYawRad: 0,
      gimbalPitchRad: 0,
      joints: {},
      isGrounded: true,
      physicsStepMs: 0.5,
      cpuLoadPct: 20,
      memoryMb: 120,
      circuitBreakerTrips: 0,
      boards: [],
      energy: {
        powerW: 72.45,
        bufferJ: 41.2,
        capacitorJ: 1500,
        capacityJ: 2000,
        thrustScale: 1,
        cutSeconds: 2.5,
        capacitorEnabled: true,
        limitEnabled: true,
        limitW: 60,
      },
      shots: [
        { speedMps: 24.5, origin: { x: 0.2, y: 0, z: 0.4 }, velocity: { x: 24.5, y: 0, z: 0 } },
        { speedMps: 24.5, origin: { x: 0.2, y: 0, z: 0.4 }, velocity: { x: 24.5, y: 0, z: 0 } },
        { speedMps: 24.5, origin: { x: 0.2, y: 0, z: 0.4 }, velocity: { x: 24.5, y: 0, z: 0 } },
      ],
    };
    fake.getSocket()!.emitServer('mcu.hilPose', pose);

    const afterSnap = runtime.session.getLatestMatchSnapshot();
    const afterRobot = afterSnap.robots.find((r) => r.robotId === 3)!;
    expect(afterRobot.currentHeat).toBeCloseTo(heatBefore + 30, 3); // 3 x 17mm shots = +30 heat
    expect(afterRobot.ammoRemaining).toBe(ammoBefore - 3);
    expect(afterSnap.localChassisEnergy?.powerW).toBeCloseTo(72.45, 2);
    expect(afterSnap.localChassisEnergy?.bufferJ).toBeCloseTo(41.2, 2);
    expect(afterRobot.chassisCutSeconds).toBeGreaterThan(0);

    // Must have immediately flushed sim.refereeSync with updated barrel heat & fractional power
    const refSyncs = fake.sentEnvelopes.filter((e) => e.type === 'sim.refereeSync');
    expect(refSyncs.length).toBeGreaterThanOrEqual(1);
    const lastSyncRobots = refSyncs[refSyncs.length - 1].payload.robots as Array<{ robotId: number; currentHeat: number }>;
    expect(lastSyncRobots.find((r) => r.robotId === 3)?.currentHeat).toBeCloseTo(heatBefore + 30, 3);

    // Exceeding heatLimit locks barrel (isHeatLocked = true)
    for (let i = 0; i < 12; i += 1) {
      runtime.session.applyMcuDischargedShot(3, { x: 0.2, y: 0, z: 0.4 }, { x: 24.5, y: 0, z: 0 });
    }
    const overheated = runtime.session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!;
    expect(overheated.currentHeat).toBeGreaterThan(overheated.heatLimit);
    expect(overheated.isHeatLocked).toBe(true);

    controller.dispose();
    runtime.engineBridge.dispose();
    client.disconnect();
  });

  it('forwards Web armor hits to mcu.triggerHit and forwards MCU 0x0301 customUiGraphics through CustomUiCanvas (all 8 primitives + layer order + clear)', async () => {
    const fake = createFakeLocalEngineWs();
    const client = new LocalEngineClient({ clientId: 'ui-cli', WebSocketImpl: fake.WsCtor });
    const runtime = new SimMasterRuntime({
      localEngine: client,
      enableWasmWorker: false,
      registerGlobalDiag: false,
    });
    runtime.engineBridge.bind();
    await runtime.session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3, 1);
    await client.connectToPort(18740);
    await new Promise((r) => setTimeout(r, 20));

    // Reconcile HIL so bridge enters active MCU HIL state
    await runtime.engineBridge.reconcileMcuHilLifecycle();
    await new Promise((r) => setTimeout(r, 20));
    expect(runtime.engineBridge.isMcuHilActive()).toBe(true);

    const controller = new ArenaViewportController(
      {},
      { runtime, backendFactory: () => createFakeRenderBackend(), now: () => 3000 },
    );
    controller.mount(document.createElement('canvas'), 'three-webgl2', new InputAdapter());
    const unbindHits = controller.bindArmorHitFeedback(3);
    await new Promise((r) => setTimeout(r, 20));

    // Trigger a real robot-armor hit callback on local robot 3
    runtime.session.onArmorHit?.({
      shotId: 1,
      shooterId: 103,
      targetId: 3,
      surfaceKind: 'robot-armor',
      armorId: 2,
      worldPosition: { x: 0.3, y: 0.1, z: 0.2 },
      impactNormalSpeedMps: 24.5,
      flightTimeSeconds: 0.08,
      ammoType: '17mm',
      hitPosXMm: 110.8,
      hitPosYMm: 91,
    });

    const hitEnvs = fake.sentEnvelopes.filter((e) => e.type === 'mcu.triggerHit');
    expect(hitEnvs.length).toBe(1);
    expect(hitEnvs[0].payload).toEqual({ armorId: 2, hitPosXMm: 111, hitPosYMm: 91, reason: 0 });

    // Deliver all 8 official 0x0301 graphic primitives (deliberately unsorted layers: 9, 0, 5, 2, 1, 8, 7, 4)
    const graphics: SightGraphicPrimitive[] = [
      { name: 8, type: 7, layer: 9, color: 8, width: 3, x: 800, y: 900, endX: 0, endY: 0, radius: 0, startAngle: 0, endAngle: 0, fontSize: 28, text: 'CAP 98%' },
      { name: 1, type: 0, layer: 0, color: 0, width: 3, x: 100, y: 200, endX: 400, endY: 500, radius: 0, startAngle: 0, endAngle: 0, fontSize: 0, text: '' },
      { name: 2, type: 1, layer: 5, color: 1, width: 2, x: 50, y: 60, endX: 150, endY: 160, radius: 0, startAngle: 0, endAngle: 0, fontSize: 0, text: '' },
      { name: 3, type: 2, layer: 2, color: 2, width: 4, x: 960, y: 540, endX: 0, endY: 0, radius: 80, startAngle: 0, endAngle: 0, fontSize: 0, text: '' },
      { name: 4, type: 3, layer: 1, color: 3, width: 2, x: 960, y: 540, endX: 120, endY: 60, radius: 0, startAngle: 0, endAngle: 0, fontSize: 0, text: '' },
      { name: 5, type: 4, layer: 4, color: 6, width: 5, x: 960, y: 540, endX: 100, endY: 100, radius: 0, startAngle: 30, endAngle: 210, fontSize: 0, text: '' },
      { name: 6, type: 5, layer: 8, color: 8, width: 2, x: 300, y: 700, endX: 0, endY: 0, radius: 0, startAngle: 0, endAngle: 0, fontSize: 20, text: '12.345' },
      { name: 7, type: 6, layer: 7, color: 4, width: 2, x: 300, y: 650, endX: 0, endY: 0, radius: 0, startAngle: 0, endAngle: 0, fontSize: 24, text: '-42' },
    ];

    fake.getSocket()!.emitServer('mcu.hilPose', {
      running: true,
      robotId: 3,
      profileId: 'wheel_leg',
      arenaId: 'rmuc2027_7v7',
      simTimeSec: 6.0,
      mcuTimeUs: 6_000_000,
      localRobotTimeScale: 1.0,
      position: { x: 0, y: 0, z: 0.25 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
      linearVelocity: { x: 0, y: 0, z: 0 },
      angularVelocity: { x: 0, y: 0, z: 0 },
      gimbalYawRad: 0,
      gimbalPitchRad: 0,
      joints: {},
      isGrounded: true,
      physicsStepMs: 0.5,
      cpuLoadPct: 10,
      memoryMb: 100,
      circuitBreakerTrips: 0,
      boards: [],
      customUiGraphics: graphics,
    } satisfies McuHilPosePayload);

    const snapWithUi = runtime.session.getLatestMatchSnapshot();
    expect(snapWithUi.customUiGraphics).toHaveLength(8);

    // Render CustomUiCanvas with spied 2D context verifying all 8 primitives, Blue team color 0, layer order, and alphabetic baseline
    const drawLog: string[] = [];
    const fakeCtx = {
      strokeStyle: '',
      fillStyle: '',
      lineWidth: 1,
      lineCap: 'butt',
      lineJoin: 'miter',
      font: '',
      textAlign: 'left',
      textBaseline: 'alphabetic',
      setTransform: vi.fn(),
      clearRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      translate: vi.fn(),
      scale: vi.fn(),
      beginPath: vi.fn(),
      rect: vi.fn(),
      clip: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(() => drawLog.push(`stroke:${fakeCtx.strokeStyle}`)),
      strokeRect: vi.fn(() => drawLog.push(`strokeRect:${fakeCtx.strokeStyle}`)),
      arc: vi.fn(() => drawLog.push(`arc:${fakeCtx.strokeStyle}`)),
      ellipse: vi.fn(() => drawLog.push(`ellipse:${fakeCtx.strokeStyle}`)),
      fillText: vi.fn((text: string, x: number, y: number) => drawLog.push(`text:${text}@${x},${y}:${fakeCtx.textBaseline}`)),
    };
    const getCtxSpy = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockImplementation((() => fakeCtx) as unknown as typeof HTMLCanvasElement.prototype.getContext);

    let resized!: () => void;
    const disconnected = vi.fn();
    vi.stubGlobal('ResizeObserver', class {
      constructor(draw: () => void) { resized = draw; }
      observe() {}
      disconnect = disconnected;
    });

    hostEl = document.createElement('div');
    document.body.appendChild(hostEl);
    root = createRoot(hostEl);
    act(() => {
      root!.render(<CustomUiCanvas graphics={snapWithUi.customUiGraphics} visible isBlueTeam />);
    });

    expect(hostEl.querySelector('[data-custom-ui-canvas]')?.getAttribute('data-custom-ui-count')).toBe('8');
    // Layer 0 (Line, color index 0 on Blue team -> #4398FF) draws FIRST; Layer 9 ('CAP 98%') draws LAST at y = (1080-900)+28 = 208
    expect(drawLog[0]).toBe('stroke:#4398FF');
    expect(drawLog).toContain('ellipse:#FF932D');
    expect(drawLog).toContain('arc:#AFF72B');
    expect(drawLog).toContain('strokeRect:#FFEB36');
    expect(drawLog).toContain('text:-42@300,454:alphabetic');
    expect(drawLog).toContain('text:12.345@300,400:alphabetic');
    expect(drawLog[drawLog.length - 1]).toBe('text:CAP 98%@800,208:alphabetic');

    drawLog.length = 0;
    const arc = graphics.find(g => g.type === 4)!;
    const hidden = graphics.filter(g => g.type >= 5).map(g => ({ ...g, width: 0 }));
    act(() => {
      root!.render(<CustomUiCanvas graphics={[
        ...hidden, { ...arc, startAngle: 360, endAngle: 0 }, { ...arc, startAngle: 0, endAngle: 360 },
      ]} visible isBlueTeam />);
    });
    expect(drawLog).toHaveLength(2);
    expect(drawLog[0]).toMatch(/^ellipse:/);
    expect(drawLog[1]).toMatch(/^stroke:/);
    const canvas = hostEl.querySelector('canvas')!;
    Object.defineProperty(canvas, 'clientWidth', { value: 640 });
    resized();
    expect(canvas.width).toBe(640 * Math.min(window.devicePixelRatio, 2));
    expect(drawLog).toHaveLength(4);

    // visible=false (showCustomUi off) unmounts canvas cleanly
    act(() => {
      root!.render(<CustomUiCanvas graphics={snapWithUi.customUiGraphics} visible={false} isBlueTeam />);
    });
    expect(hostEl.querySelector('[data-custom-ui-canvas]')).toBeNull();
    expect(disconnected).toHaveBeenCalledTimes(2);

    // Clear Custom UI clears local graphics AND emits mcu.clearCustomUi over WS
    runtime.session.clearMcuCustomUiGraphics();
    runtime.engineBridge.sendMcuClearCustomUi();
    expect(runtime.session.getLatestMatchSnapshot().customUiGraphics).toHaveLength(0);
    expect(fake.sentEnvelopes.some((e) => e.type === 'mcu.clearCustomUi')).toBe(true);

    getCtxSpy.mockRestore();
    unbindHits();
    controller.dispose();
    runtime.engineBridge.dispose();
    client.disconnect();
  });

  it('sanitizes NaN/Infinity in sim.refereeSync and matches native formulas in refereeSignalCatalog', () => {
    const baseSnap: MatchSnapshot = {
      sequence: 4.8,
      resetSequence: 1,
      arenaId: 'rmuc2027_7v7',
      stage: MatchStage.InProgress,
      phaseRemainingSeconds: 300,
      elapsedSeconds: 120,
      redGold: Number.NaN,
      blueGold: 200,
      redBaseHp: 5000,
      blueBaseHp: 5000,
      redOutpostHp: 1500,
      blueOutpostHp: 1500,
      redScore: 0,
      blueScore: 0,
      redControl: 10,
      blueControl: 5,
      winnerTeam: 0,
      winReasonCode: 0,
      currentRound: 1,
      totalRounds: 1,
      muzzleSpeedMps: 25,
      redAmmoPurchased: 150,
      blueAmmoPurchased: 50,
      robots: [
        {
          robotId: 7,
          team: 'red',
          profileId: 'wheel_leg',
          hp: 400,
          maxHp: 400,
          level: 1,
          experience: 0,
          ammoRemaining: 100,
          ammoReserve: 50,
          currentHeat: 25,
          heatLimit: 100,
          coolingRate: 60,
          baseCoolingRate: 20,
          chassisPowerWatts: 62.47,
          chassisPowerLimitWatts: 100.5,
          superCapEnergyRatio: 0.5,
          chassisCutSeconds: 3, // Chassis cut ONLY (gimbal stays ON!)
          overpowerRemainingSeconds: 0,
          respawnRemainingSeconds: 0,
          respawnTotalSeconds: 0,
          invulnerableSeconds: 0,
          weaknessRemainingSeconds: 0,
          fireLockRemainingSeconds: 0,
          isAlive: true,
          isOnline: true,
          isDisabled: true,
          isHeatLocked: false,
          isRedCardEjected: false,
          yellowCards: 0,
          inSupplyZone: false,
          damageDealt: 100,
          kills: 0,
          rfidMask1: 0x8000_0005,
          rfidMask2: 0x0000_0301,
          hasParticipated: true,
          outOfCombatSeconds: 0,
          sentry: {
            posture: 3, enhanced: false, runeAvailable: true, remaining: [180, 180, 60],
            enhancedRemaining: [15, 15, 15], ammoPurchased: 10, remoteAmmoOrders: 1, remoteHealOrders: 0,
          },
          buffs: [
            { kind: 0, value: 0.25, remainingSeconds: 5, totalSeconds: 5 }, // Defense 25%
            { kind: 1, value: 40.0, remainingSeconds: 5, totalSeconds: 5 }, // Healing 40 HP/s on 400 MaxHp -> 10%
            { kind: 2, value: 3.0, remainingSeconds: 5, totalSeconds: 5 },  // CoolingMultiplier 3x on base 20 -> delta 40/s
            { kind: 4, value: 1.5, remainingSeconds: 5, totalSeconds: 5 },  // Attack 1.5x -> +50%
            { kind: 5, value: 0.30, remainingSeconds: 5, totalSeconds: 5 }, // Vulnerability 30%
          ],
        },
      ],
      territories: [],
      rune: {
        angleRad: 0,
        direction: 1,
        redStage: 0,
        blueStage: 0,
        redLitMask: 0,
        blueLitMask: 0,
        redRemainingSec: 0,
        blueRemainingSec: 0,
        isLarge: false,
        isStopped: false,
        redOpportunities: 1,
        blueOpportunities: 0,
        redLarge: false,
        blueLarge: false,
      },
      customUiGraphics: [],
    };

    const sanitized = sanitizeMatchSnapshotForRefereeSync(baseSnap);
    expect(sanitized.redGold).toBe(0);
    expect(sanitized.sequence).toBe(5);
    expect(sanitized.robots[0].chassisPowerWatts).toBeCloseTo(62.47, 4);
    expect(sanitized.robots[0].chassisPowerLimitWatts).toBeCloseTo(100.5, 4);

    // Check deriveLiveRefereeValues matches native RefereeLink.Downlink.cs 1:1
    const live = deriveLiveRefereeValues({
      matchSnapshot: sanitized,
      selectedRobotId: 7,
      perfStats: DEFAULT_PERF,
      mcuBoards: [],
      controlSource: 'mcu',
      timeSec: 120,
      rawSample: { gimbal_yaw_rad: Math.PI / 2 },
    });
    expect(live.shooter_barrel_cooling_value).toBe(20); // Base cooling, NOT buffed 60
    expect(live.power_management_gimbal_output).toBe(1); // Chassis cut MUST NOT kill gimbal!
    expect(live.power_management_chassis_output).toBe(0);
    expect(live.power_management_shooter_output).toBe(1);
    expect(live.recovery_buff).toBe(10);
    expect(live.cooling_buff).toBe(40);
    expect(live.defence_buff).toBe(25);
    expect(live.vulnerability_buff).toBe(30);
    expect(live.attack_buff).toBe(50);
    expect(live.rfid_status).toBe(0x0000_0005); // 31-bit masked
    expect(live.rfid_status_2).toBe(0x0101); // 9-bit masked
    expect(live.angle).toBeCloseTo(180, 3); // (270 - 90) mod 360 = 180
    expect(live.out_of_combat).toBe(1);
    expect(live.team_ammo_quota_left).toBe(850); // 1000 - 150
    expect(live.rune_available).toBe(1);

    // Outside InProgress, RFID must be 0
    const liveWait = deriveLiveRefereeValues({
      matchSnapshot: { ...sanitized, stage: MatchStage.NotStarted },
      selectedRobotId: 7,
      perfStats: DEFAULT_PERF,
      mcuBoards: [],
      controlSource: 'mcu',
      timeSec: 120,
      rawSample: {},
    });
    expect(liveWait.rfid_status).toBe(0);
    expect(liveWait.rfid_status_2).toBe(0);
  });
});

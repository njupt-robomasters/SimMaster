import { afterEach, expect, it, vi } from 'vitest';
import {
  DEFAULT_RENDER_QUALITY,
  RobotLedState,
  type IRenderBackend,
  type RenderFrameState,
  type RenderRobotState,
} from '@/contracts';
import { ArenaViewportController } from '@/app/ArenaViewportController';
import type { SimMasterRuntime } from '@/app/SimMasterRuntime';
import type { InputAdapter } from '@/input';
import { useAppStore } from '@/store';
import { normalizeRenderPropState } from '../../ThreeJsRenderBackend';
import { createSampleFrame } from '../../__tests__/renderFrameFixture';
import { createMockCanvas } from './mockCanvas';

afterEach(() => {
  vi.restoreAllMocks();
});

it('normalizes menu props independently of the lens and never overrides an empty live arena', () => {
  const menuFrame: RenderFrameState = {
    menuOrbit: true,
    timestampMs: 0,
    arenaId: 'rmuc2027_7v7',
    venueId: 'shenzhen_bay_sports_center_gymnasium',
    cameraMode: 3,
    mainCamera: {
      position: { x: 10, y: 10, z: 6 },
      target: { x: 0, y: 0, z: 1 },
      up: { x: 0, y: 0, z: 1 },
      fovDeg: 68,
      nearM: 0.04,
      farM: 240,
    },
    robots: [],
    projectiles: [],
    quality: DEFAULT_RENDER_QUALITY,
    props: {
      redBaseOpening: 0,
      blueBaseOpening: 0,
      redBaseHp: 5000,
      blueBaseHp: 5000,
      redOutpostAngleRad: 0,
      blueOutpostAngleRad: 0,
      redOutpostHp: 1000,
      blueOutpostHp: 1000,
      redOutpostOwner: 'red',
      blueOutpostOwner: 'blue',
      powerRuneAngleRad: 0,
      powerRuneLitMask: 0x1f,
      powerRuneLockedMask: 0x03,
      powerRuneTeam: 'red',
      stationDoorOpenRed: 0,
      stationDoorOpenBlue: 0,
      redCoreStage: 3,
      blueCoreStage: 2,
    },
  };

  const normalizedMenu = normalizeRenderPropState(menuFrame);
  expect(normalizedMenu.powerRuneTeam).toBe('none');
  expect(normalizedMenu.powerRuneLitMask).toBe(0);
  expect(normalizedMenu.powerRuneLockedMask).toBe(0);
  expect(normalizedMenu.redCoreStage).toBe(0);
  expect(normalizedMenu.blueCoreStage).toBe(0);

  expect(normalizeRenderPropState({
    ...menuFrame, mainCamera: { ...menuFrame.mainCamera, fovDeg: 82 },
  })).toMatchObject({ redCoreStage: 0, blueCoreStage: 0, powerRuneLitMask: 0 });
  expect(normalizeRenderPropState({ ...menuFrame, menuOrbit: false })).toBe(menuFrame.props);

  // Live arena frame with a robot must NOT be overridden
  const liveFrame = {
    ...menuFrame,
    robots: [{ ...createSampleFrame().robots[0], robotId: 1 }],
  };
  const normalizedLive = normalizeRenderPropState(liveFrame);
  expect(normalizedLive.powerRuneTeam).toBe('red');
  expect(normalizedLive.redCoreStage).toBe(3);
  expect(normalizedLive.blueCoreStage).toBe(2);
});

it('FIX #4: ArenaViewportController overlaps backend.init with waitForBootAssetsReady AND overlaps loadArena with ensureRobotModel on arena screen', async () => {
  const prevState = useAppStore.getState();
  useAppStore.setState({
    screen: 'arena',
    arenaId: 'rmuc2027_7v7',
    venueId: 'shenzhen_bay_sports_center_gymnasium',
    selectedProfileId: 'wheel_leg',
  });

  let resolveInit!: () => void;
  let resolveBootAssets!: () => void;
  let resolveLoadArena!: () => void;
  let resolveEnsureRobot!: () => void;

  const events: string[] = [];
  const prewarmCalls: Array<{ robots?: RenderFrameState['robots'] }> = [];

  const mockBackend: IRenderBackend & {
    prewarmSceneAsync: (opts?: { robots?: RenderFrameState['robots'] }) => Promise<void>;
  } = {
    id: 'three-webgpu',
    init: vi.fn(
      () =>
        new Promise<void>((resolve) => {
          events.push('init:start');
          resolveInit = () => {
            events.push('init:done');
            resolve();
          };
        }),
    ),
    loadArena: vi.fn(
      () =>
        new Promise<void>((resolve) => {
          events.push('loadArena:start');
          resolveLoadArena = () => {
            events.push('loadArena:done');
            resolve();
          };
        }),
    ),
    ensureRobotModel: vi.fn(
      () =>
        new Promise<void>((resolve) => {
          events.push('ensureRobot:start');
          resolveEnsureRobot = () => {
            events.push('ensureRobot:done');
            resolve();
          };
        }),
    ),
    prewarmSceneAsync: vi.fn(async (opts?: { robots?: RenderFrameState['robots'] }) => {
      events.push('prewarm:start');
      prewarmCalls.push({ robots: opts?.robots });
    }),
    setQuality: vi.fn(),
    resize: vi.fn(),
    render: vi.fn(),
    getIndustrialCameraSource: () => null,
    getStats: () => ({
      backendId: 'three-webgpu',
      backendBadge: 'Three.js · WebGPU',
      gpuName: 'Mock GPU',
      fps: 60,
      frameTimeMs: 16.6,
      drawCalls: 0,
      triangles: 0,
      activeArenaId: 'rmuc2027_7v7',
    }),
    dispose: vi.fn(),
  };

  const hydratedRobot: RenderRobotState = {
    robotId: 3,
    team: 'red',
    profileId: 'wheel_leg',
    armorNumber: 3,
    position: { x: 0, y: 0, z: 0.2 },
    orientation: { x: 0, y: 0, z: 0, w: 1 },
    joints: {},
    gimbalYawRad: 0,
    gimbalPitchRad: 0,
    hp: 200,
    maxHp: 200,
    hpRatio: 1,
    heatRatio: 0, isHeatLocked: false,
    respawnProgress: 0,
    ledState: RobotLedState.Normal,
    isLocalPlayer: true,
    isAlive: true,
  };

  const mockRuntime = {
    attachViewportBootDriver: vi.fn(() => () => {}),
    subscribeArenaAssetsReady: vi.fn(() => () => {}),
    resolveAssetUrl: vi.fn(async (rel: string) => rel),
    reportRestoreProgress: vi.fn(),
    waitForBootAssetsReady: vi.fn(
      () =>
        new Promise<void>((resolve) => {
          events.push('bootAssets:start');
          resolveBootAssets = () => {
            events.push('bootAssets:done');
            resolve();
          };
        }),
    ),
    isArenaRestoreSessionPending: () => false,
    invalidateArenaVisualReady: vi.fn(),
    notifyArenaVisualReady: vi.fn(),
    localEngine: { isConnected: () => false, sendSmicFrame: vi.fn() },
    session: {
      getLatestRenderFrame: () => ({
        mainCamera: {
          position: { x: 1, y: 2, z: 3 },
          target: { x: 0, y: 0, z: 0 },
          up: { x: 0, y: 0, z: 1 },
          fovDeg: 68,
          nearM: 0.04,
          farM: 140,
        },
        robots: [hydratedRobot],
      }),
    },
  } as unknown as SimMasterRuntime;

  try {
    const ctrl = new ArenaViewportController(
      {},
      {
        runtime: mockRuntime,
        backendFactory: () => mockBackend,
      },
    );
    ctrl.mount(createMockCanvas(), 'three-webgpu', {} as InputAdapter);

    // 1. Both init AND waitForBootAssetsReady MUST have started concurrently BEFORE either resolves!
    await vi.waitFor(() => {
      expect(events).toContain('init:start');
      expect(events).toContain('bootAssets:start');
    });
    expect(events).not.toContain('init:done');
    expect(events).not.toContain('bootAssets:done');

    resolveBootAssets();
    resolveInit();

    // 2. Both loadArena AND ensureRobotModel MUST have started concurrently BEFORE either resolves!
    await vi.waitFor(() => {
      expect(events).toContain('loadArena:start');
      expect(events).toContain('ensureRobot:start');
    });
    expect(events).not.toContain('loadArena:done');
    expect(events).not.toContain('ensureRobot:done');

    resolveEnsureRobot();
    resolveLoadArena();

    // 3. Prewarm runs after both settle and receives the hydrated initial robot
    await vi.waitFor(() => {
      expect(events).toContain('prewarm:start');
    });
    expect(prewarmCalls).toHaveLength(1);
    expect(prewarmCalls[0].robots).toEqual([hydratedRobot]);

    ctrl.dispose();
  } finally {
    useAppStore.setState({
      screen: prevState.screen,
      arenaId: prevState.arenaId,
      venueId: prevState.venueId,
      selectedProfileId: prevState.selectedProfileId,
    });
  }
});

it('pauses rendering during arena switches, prewarms, and commits only after two rendered frames', async () => {
  const prevState = useAppStore.getState();
  useAppStore.setState({
    screen: 'arena',
    arenaId: 'rmuc2027_7v7',
    venueId: 'shenzhen_bay_sports_center_gymnasium',
    selectedProfileId: 'wheel_leg',
  });

  let arenaReadyCb: ((a: string, v: string) => void) | undefined;
  let resolveSwitchLoad!: () => void;
  let switchLoadCount = 0;
  const renderCalls: Array<{ arenaId: string; venueId: string }> = [];
  const progressReports: Array<{ key: string; percent?: number; phaseLabel?: string }> = [];

  const mockBackend: IRenderBackend & {
    prewarmSceneAsync: (opts?: {
      onStage?: (fraction01: number, stageLabel: string, currentFile?: string) => void;
    }) => Promise<void>;
  } = {
    id: 'three-webgpu',
    init: vi.fn(async () => {}),
    loadArena: vi.fn((arenaId: string) => {
      if (arenaId === 'rmul2027_3v3') {
        switchLoadCount += 1;
        return new Promise<void>((resolve) => {
          resolveSwitchLoad = resolve;
        });
      }
      return Promise.resolve();
    }),
    ensureRobotModel: vi.fn(async () => {}),
    prewarmSceneAsync: vi.fn(async (opts) => {
      opts?.onStage?.(0.5, '编译场地着色器', 'field');
      opts?.onStage?.(1, '渲染管线预热完成');
    }),
    setQuality: vi.fn(),
    resize: vi.fn(),
    render: vi.fn((frame: RenderFrameState) => {
      renderCalls.push({ arenaId: frame.arenaId, venueId: frame.venueId });
    }),
    getIndustrialCameraSource: () => null,
    getStats: () => ({
      backendId: 'three-webgpu',
      backendBadge: 'Three.js · WebGPU',
      gpuName: 'Mock GPU',
      fps: 60,
      frameTimeMs: 16.6,
      drawCalls: 0,
      triangles: 0,
      activeArenaId: 'rmul2027_3v3',
    }),
    dispose: vi.fn(),
  };

  const visualReadyKeys: Array<string | null> = [];
  const notifyVisualReady = vi.fn();
  let currentSessionArena = 'rmuc2027_7v7';
  const mockRuntime = {
    attachViewportBootDriver: vi.fn(() => () => {}),
    subscribeArenaAssetsReady: vi.fn((cb: (a: string, v: string) => void) => {
      arenaReadyCb = cb;
      return () => {
        arenaReadyCb = undefined;
      };
    }),
    resolveAssetUrl: vi.fn(async (rel: string) => rel),
    reportRestoreProgress: vi.fn(),
    reportArenaSwitchProgress: vi.fn((key: string, patch: { percent?: number; phaseLabel?: string }) => {
      progressReports.push({ key, percent: patch.percent, phaseLabel: patch.phaseLabel });
    }),
    waitForBootAssetsReady: vi.fn(async () => {}),
    isArenaRestoreSessionPending: () => false,
    isArenaSwitchSessionPending: () => false,
    isTestSlowdownEnabled: () => false,
    invalidateArenaVisualReady: vi.fn(),
    notifyArenaVisualReady: notifyVisualReady,
    engineBridge: { isMcuHilActive: () => false },
    localEngine: { isConnected: () => false, sendSmicFrame: vi.fn() },
    session: {
      stepFrame: vi.fn(),
      pushInput: vi.fn(),
      getLatestMatchSnapshot: () => ({
        arenaId: currentSessionArena,
        stage: 0,
        robots: [],
        elapsedSeconds: 0,
      }),
      getPerformanceStats: () => ({
        localRobotTimeScale: 1,
        physicsStepMs: 1,
        physicsHz: 250,
        isLocalSlowdownActive: false,
        engineBackend: 'wasm-mujoco',
      }),
      getLatestRenderFrame: () => ({
        timestampMs: 100,
        arenaId: currentSessionArena,
        venueId: 'shenzhen_bay_sports_center_gymnasium',
        cameraMode: 3,
        mainCamera: {
          position: { x: 1, y: 2, z: 3 },
          target: { x: 0, y: 0, z: 0 },
          up: { x: 0, y: 0, z: 1 },
          fovDeg: 68,
          nearM: 0.04,
          farM: 140,
        },
        robots: [],
        projectiles: [],
        quality: DEFAULT_RENDER_QUALITY,
        props: {} as RenderFrameState['props'],
      }),
    },
  } as unknown as SimMasterRuntime;

  try {
    const ctrl = new ArenaViewportController(
      { onVisualReadyKeyChange: (k) => visualReadyKeys.push(k) },
      { runtime: mockRuntime, backendFactory: () => mockBackend },
    );
    ctrl.mount(createMockCanvas(), 'three-webgpu', { poll: () => null } as unknown as InputAdapter);

    // Wait for initial boot to finish
    await vi.waitFor(() => {
      expect(mockBackend.prewarmSceneAsync).toHaveBeenCalledTimes(1);
    });
    // A duplicate assets-ready event cannot bypass either frame.
    arenaReadyCb!('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium');
    expect(mockRuntime.invalidateArenaVisualReady).not.toHaveBeenCalled();
    ctrl.stepFrameTick(16);
    expect(notifyVisualReady).not.toHaveBeenCalled();
    ctrl.stepFrameTick(36);
    expect(notifyVisualReady).toHaveBeenCalledWith('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium');
    expect(mockBackend.ensureRobotModel).toHaveBeenCalledTimes(1);

    // Now trigger an arena switch to 3V3 while 60Hz ticks continue firing
    renderCalls.length = 0;
    progressReports.length = 0;
    notifyVisualReady.mockClear();
    expect(arenaReadyCb).toBeDefined();
    arenaReadyCb!('rmul2027_3v3', 'shenzhen_bay_sports_center_gymnasium');

    await vi.waitFor(() => {
      expect(switchLoadCount).toBe(1);
    });
    expect(mockRuntime.invalidateArenaVisualReady).toHaveBeenCalledOnce();
    expect(vi.mocked(mockRuntime.invalidateArenaVisualReady).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(mockBackend.loadArena).mock.invocationCallOrder[1]);

    // While arenaSwitchInFlight is true, stepFrameTick MUST NOT call backend.render() with stale 7V7 frame!
    ctrl.stepFrameTick(56);
    ctrl.stepFrameTick(76);
    expect(renderCalls).toHaveLength(0);

    // Resolve 3V3 loadArena -> prewarmSceneAsync runs and emits 55% -> 80%..96%
    currentSessionArena = 'rmul2027_3v3';
    resolveSwitchLoad();
    await vi.waitFor(() => {
      expect(mockBackend.prewarmSceneAsync).toHaveBeenCalledTimes(2);
    });

    expect(progressReports.some((r) => r.percent === 55 && r.phaseLabel === '正在装配 3D 赛场与材质…')).toBe(true);
    expect(progressReports.some((r) => r.percent === 80 && r.phaseLabel === '正在预热渲染管线…')).toBe(true);
    // Switching arenas MUST NOT re-parse the already-loaded robot GLB
    expect(mockBackend.ensureRobotModel).toHaveBeenCalledTimes(1);

    ctrl.stepFrameTick(96);
    expect(renderCalls).toHaveLength(1);
    expect(notifyVisualReady).not.toHaveBeenCalled();
    ctrl.stepFrameTick(116);
    expect(renderCalls).toHaveLength(2);
    expect(renderCalls[0]).toEqual({ arenaId: 'rmul2027_3v3', venueId: 'shenzhen_bay_sports_center_gymnasium' });
    expect(notifyVisualReady).toHaveBeenCalledWith('rmul2027_3v3', 'shenzhen_bay_sports_center_gymnasium');
    expect(visualReadyKeys[visualReadyKeys.length - 1]).toBe('rmul2027_3v3|shenzhen_bay_sports_center_gymnasium');

    ctrl.dispose();
  } finally {
    useAppStore.setState({
      screen: prevState.screen,
      arenaId: prevState.arenaId,
      venueId: prevState.venueId,
      selectedProfileId: prevState.selectedProfileId,
    });
  }
});

// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RENDER_QUALITY,
  DEFAULT_WEB_CAPABILITIES,
  NATIVE_KEY_BINDINGS,
  type AssetLoadProgress,
  type AssetManifest,
  type IRenderBackend,
  type RenderFrameState,
} from '@/contracts';
import { AssetManager, assetManager } from '@/assets';
import { audioManager } from '@/audio';
import { IDENTITY_STORAGE_KEY, identityService } from '@/identity';
import { resetSplashSlogansStateForTests } from '@/i18n';
import type { InputAdapter } from '@/input';
import { LocalEngineClient, type McuHilPosePayload } from '@/net';
import { WebLocalSession } from '@/sim';
import { DEFAULT_MCU_RUNTIME, useAppStore } from '@/store';
import { DEFAULT_AUDIO_CONFIG } from '@/store/catalog';
import { ArenaViewportController } from '../ArenaViewportController';
import {
  clearPersistedSession,
  computeManifestHash,
  evaluateBootRestore,
  savePersistedSession,
  type PersistedSessionState,
} from '../SessionPersistence';
import { SimMasterRuntime, simMasterRuntime } from '../SimMasterRuntime';

vi.mock('@/ui/ArenaViewport', () => ({
  ArenaViewport: () => React.createElement('div', { 'data-mock-arena-viewport': 'true' }),
}));

import { App } from '@/App';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let hostEl: HTMLDivElement | null = null;
let root: Root | null = null;

async function mountApp(): Promise<HTMLDivElement> {
  hostEl = document.createElement('div');
  document.body.appendChild(hostEl);
  root = createRoot(hostEl);
  await act(async () => {
    root!.render(<App />);
  });
  return hostEl;
}

function makeTestManifest(appVersion = '0.14.0', fieldVersion = 'v2'): AssetManifest {
  const entries = [
    {
      path: 'i18n/zh-CN.json',
      body: JSON.stringify({ hello: 'world' }),
      bundleId: 'core',
      stage: 0 as const,
      contentType: 'application/json',
    },
    {
      path: 'environments/default_studio/stadium.glb',
      body: 'venue-studio-glb-payload',
      bundleId: 'venue_default_studio',
      stage: 1 as const,
      contentType: 'model/gltf-binary',
    },
    {
      path: 'arenas/rmuc2027_7v7/field.glb',
      body: 'rmuc-7v7-field-glb-payload-' + fieldVersion,
      bundleId: 'arena_rmuc2027_7v7',
      stage: 1 as const,
      contentType: 'model/gltf-binary',
    },
  ];

  const files = entries.map((e) => ({
    path: e.path,
    sizeBytes: new TextEncoder().encode(e.body).byteLength,
    body: e.body,
    sha256: createHash('sha256').update(e.body).digest('hex'),
    contentType: e.contentType,
    bundleId: e.bundleId,
    stage: e.stage,
  }));

  const sumBytes = (id: string) =>
    files.filter((f) => f.bundleId === id).reduce((acc, f) => acc + f.sizeBytes, 0);
  const countFiles = (id: string) => files.filter((f) => f.bundleId === id).length;

  return {
    schemaVersion: 1,
    appVersion,
    generatedAtIso: '2026-12-26T00:00:00.000Z',
    maxSingleFileBytes: 26_214_400,
    totalBytes: files.reduce((acc, f) => acc + f.sizeBytes, 0),
    bundles: {
      core: {
        id: 'core',
        labelKey: 'assetBundle.core',
        stage: 0,
        kind: 'core',
        totalBytes: sumBytes('core'),
        fileCount: countFiles('core'),
        dependencies: [],
      },
      venue_default_studio: {
        id: 'venue_default_studio',
        labelKey: 'venue.default_studio.label',
        stage: 1,
        kind: 'venue',
        totalBytes: sumBytes('venue_default_studio'),
        fileCount: countFiles('venue_default_studio'),
        dependencies: ['core'],
      },
      arena_rmuc2027_7v7: {
        id: 'arena_rmuc2027_7v7',
        labelKey: 'arena.rmuc2027_7v7.label',
        stage: 1,
        kind: 'arena',
        totalBytes: sumBytes('arena_rmuc2027_7v7'),
        fileCount: countFiles('arena_rmuc2027_7v7'),
        dependencies: ['core', 'venue_default_studio'],
      },
    },
    files,
  };
}

function makeMockAssetManager(manifest: AssetManifest) {
  const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === './assets/manifest.json') {
      return new Response(JSON.stringify(manifest), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    const cleanUrl = url.split('?')[0];
    const rel = cleanUrl.replace(/^\.\/assets\//, '');
    const match = manifest.files.find((f) => f.path === rel) as { body: string; contentType: string } | undefined;
    return match ? new Response(match.body, { headers: { 'Content-Type': match.contentType } }) : new Response(null, { status: 404 });
  });

  const manager = new AssetManager({
    fetchImpl: fetchImpl as unknown as typeof fetch,
    forceMemory: true,
  });
  return { manager, fetchImpl };
}

function createMockCanvas(): HTMLCanvasElement {
  return {
    width: 1280,
    height: 720,
    style: { filter: '' },
    getBoundingClientRect: () => ({ width: 1280, height: 720 }),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    getContext: () => null,
  } as unknown as HTMLCanvasElement;
}

describe('Clean-Slate Version Update, MCU Runtime Telemetry & Zero-Freeze Robot Login', () => {
  const origRaf = globalThis.requestAnimationFrame;

  beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    window.localStorage.clear();
    window.sessionStorage.clear();
    clearPersistedSession();
    useAppStore.getState().resetStore();
    useAppStore.getState().setLanguage('zh-CN');
  });

  afterEach(() => {
    globalThis.requestAnimationFrame = origRaf;
    vi.restoreAllMocks();
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    if (hostEl) {
      hostEl.remove();
      hostEl = null;
    }
    window.localStorage.clear();
    window.sessionStorage.clear();
    useAppStore.getState().resetStore();
  });

  it('reads both dictionaries and the menu slogan from the verified core bundle without a second fetch', async () => {
    resetSplashSlogansStateForTests();
    let ready!: () => void;
    const gate = new Promise<void>((resolve) => { ready = resolve; });
    vi.spyOn(simMasterRuntime, 'bootstrap').mockResolvedValue();
    vi.spyOn(simMasterRuntime, 'waitForBootAssetsReady').mockReturnValue(gate);
    vi.spyOn(simMasterRuntime.multiplayer, 'startLobbyDiscovery').mockResolvedValue();
    const read = vi.spyOn(assetManager, 'getText').mockImplementation(async (path) =>
      path.endsWith('.txt') ? '一场比赛' : '{}');
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 404 }));
    const menu = await mountApp();
    expect(read).not.toHaveBeenCalled();
    await act(async () => { ready(); });
    expect(menu.querySelector('[data-main-menu-splash]')?.textContent).toBe('一场比赛');
    await act(async () => { useAppStore.getState().setLanguage('en-US'); });
    expect(read.mock.calls.map(([path]) => path).sort()).toEqual([
      'i18n/en-US.json', 'i18n/splashes.zh-CN.txt', 'i18n/zh-CN.json',
    ]);
    expect(fetch.mock.calls.some(([url]) => String(url).includes('/i18n/'))).toBe(false);
    resetSplashSlogansStateForTests();
  });

  it('1) Clean-slate version update from arena wipes non-identity caches, preserves Ed25519 identity/UID, returns directly to menu with zero confirmation modal', async () => {
    // Create a real Ed25519 identity stored in localStorage vault
    const createdId = await identityService.createIdentity('AcePilot');
    const savedRawIdentity = window.localStorage.getItem(IDENTITY_STORAGE_KEY);
    expect(savedRawIdentity).toBeTruthy();

    // Seed non-identity stale configs & session data
    window.localStorage.setItem('simmaster.stale.config', '{"old":true}');
    window.sessionStorage.setItem('simmaster.temp.flag', 'stale');

    const oldManifest = makeTestManifest('0.13.0', 'v1');
    const newManifest = makeTestManifest('0.14.0', 'v2');

    // Verify evaluateBootRestore detects currentBuildVersion mismatch directly
    const directBuildDecision = evaluateBootRestore(
      {
        schemaVersion: 2,
        appVersion: '0.13.0',
        manifestHash: computeManifestHash(oldManifest),
        savedAtMs: Date.now(),
        screen: 'arena',
        arenaId: 'rmuc2027_7v7',
        venueId: 'default_studio',
        selectedProfileId: 'wheel_leg',
        selectedTeam: 'red',
        selectedRobotId: 3,
        controlSource: 'direct',
        cameraMode: 1,
        hadCompletedInitialLoad: true,
      },
      oldManifest,
      { currentBuildVersion: '0.14.0-rc1' },
    );
    expect(directBuildDecision.mode).toBe('full-reload-updated');
    expect(directBuildDecision.skipSplash).toBe(false);
    if (directBuildDecision.mode === 'full-reload-updated') {
      expect(directBuildDecision.previousVersion).toBe('0.13.0');
      expect(directBuildDecision.nextVersion).toBe('0.14.0-rc1');
    }

    // Persist previous arena session from older build
    savePersistedSession({
      schemaVersion: 2,
      appVersion: oldManifest.appVersion,
      manifestHash: computeManifestHash(oldManifest),
      savedAtMs: Date.now(),
      screen: 'arena',
      arenaId: 'rmul2027_3v3',
      venueId: 'none',
      selectedProfileId: 'tunnel_sentry',
      selectedTeam: 'blue',
      selectedRobotId: 103,
      controlSource: 'direct',
      cameraMode: 1,
      hadCompletedInitialLoad: true,
    });

    // Simulate store previously sitting in arena with stale overlays/room state & customized in-memory prefs
    useAppStore.setState({
      screen: 'arena',
      arenaId: 'rmul2027_3v3',
      venueId: 'none',
      selectedProfileId: 'tunnel_sentry',
      selectedTeam: 'blue',
      selectedRobotId: 103,
      identity: createdId,
      renderQuality: {
        ...DEFAULT_RENDER_QUALITY,
        preset: 'ultra',
        maxFps: 120,
        mainImaging: { ...DEFAULT_RENDER_QUALITY.mainImaging },
        aimbotImaging: { ...DEFAULT_RENDER_QUALITY.aimbotImaging },
      },
      audioConfig: { enabled: false, bgmVolume: 0.91, sfxVolume: 0.12 },
      keyBindings: { ...NATIVE_KEY_BINDINGS, moveForward: 'KeyI' },
      language: 'en-US',
      currentRoom: {
        roomId: 'old-room',
        roomCode: '999888',
        roomName: 'Old Room',
        hostName: 'AcePilot',
        arenaId: 'rmul2027_3v3',
        venueId: 'none',
        format: '3V3',
        memberCount: 1,
        maxMembers: 6,
        hasPassword: false,
        allowDirectControl: true,
        source: 'webrtc-public',
        lastSeenMs: Date.now(),
      },
    });
    useAppStore.getState().openOverlay('oscilloscope');

    const { manager } = makeMockAssetManager(newManifest);
    const clearCacheSpy = vi.spyOn(manager, 'clearCache');
    const mockEngine = new LocalEngineClient({ clientKind: 'browser' });
    vi.spyOn(mockEngine, 'probeAndConnect').mockResolvedValue(null);

    const runtime = new SimMasterRuntime({
      assetManager: manager,
      localEngine: mockEngine,
      enableWasmWorker: false,
      visualReadyTimeoutMs: 120,
      registerGlobalDiag: false,
      buildVersion: 'v0.14.0',
    });
    const unsubReady = runtime.subscribeArenaAssetsReady((a, v) => {
      runtime.notifyArenaVisualReady(a, v);
    });

    await runtime.bootstrap();
    unsubReady();

    // Non-identity caches/storage wiped, asset cache cleared, Ed25519 identity & UID preserved 100%!
    expect(clearCacheSpy).toHaveBeenCalledTimes(1);
    expect(window.localStorage.getItem('simmaster.stale.config')).toBeNull();
    expect(window.sessionStorage.getItem('simmaster.temp.flag')).toBeNull();
    expect(window.localStorage.getItem(IDENTITY_STORAGE_KEY)).toBe(savedRawIdentity);
    expect(identityService.getIdentity()?.publicPlayerId).toBe(createdId.publicPlayerId);
    expect(identityService.getIdentity()?.privateKeyB64).toBe(createdId.privateKeyB64);

    // Store returned directly to Main Menu with ZERO blocking confirmation modal and a lightweight info toast
    const st = useAppStore.getState();
    expect(st.bootDecision?.mode).toBe('full-reload-updated');
    if (st.bootDecision?.mode === 'full-reload-updated') {
      expect(st.bootDecision.silent).toBe(false);
    }
    expect(st.screen).toBe('menu');
    expect(st.currentRoom).toBeNull();
    expect(st.roomMembers).toEqual([]);
    expect(st.openOverlays.oscilloscope).toBe(false);
    expect(st.identity?.publicPlayerId).toBe(createdId.publicPlayerId);
    // In-memory prefs reset to defaults and audioManager re-synced without repopulating cleared storage
    expect(st.renderQuality.preset).toBe(DEFAULT_RENDER_QUALITY.preset);
    expect(st.renderQuality.maxFps).toBe(DEFAULT_RENDER_QUALITY.maxFps);
    expect(st.audioConfig).toEqual(DEFAULT_AUDIO_CONFIG);
    expect(st.keyBindings).toEqual(NATIVE_KEY_BINDINGS);
    expect(st.language).toBe('auto');
    expect(audioManager.getState().bgmVolume).toBeCloseTo(DEFAULT_AUDIO_CONFIG.bgmVolume, 4);
    expect(audioManager.getState().sfxVolume).toBeCloseTo(DEFAULT_AUDIO_CONFIG.sfxVolume, 4);
    expect(audioManager.getState().muted).toBe(!DEFAULT_AUDIO_CONFIG.enabled);
    expect(window.localStorage.getItem('simmaster.prefs.v1')).toBeNull();
    expect(window.localStorage.getItem('simmaster.audio.v1')).toBeNull();
    expect(st.toastNotifications.some((t) => t.message.includes('版本已更新'))).toBe(true);

    // Mount App root and verify NO blocking VersionUpdatedModal is shown
    vi.spyOn(simMasterRuntime, 'bootstrap').mockResolvedValue(undefined);
    vi.spyOn(simMasterRuntime, 'subscribeLoadProgress').mockImplementation((cb) => {
      cb(null);
      return () => {};
    });

    const container = await mountApp();
    expect(container.querySelector('[data-version-updated-modal="true"]')).toBeNull();

    runtime.session.dispose();
    manager.dispose();
  });

  it('2) Clean-slate version update when already on menu wipes non-identity caches silently (no modal, no toast)', async () => {
    const createdId = await identityService.createIdentity('MenuPilot');
    const savedRawIdentity = window.localStorage.getItem(IDENTITY_STORAGE_KEY);
    window.localStorage.setItem('simmaster.old.menu.pref', 'legacy');

    const manifest = makeTestManifest('0.14.0', 'v2');
    const persistedMenu: PersistedSessionState & { buildVersion?: string } = {
      schemaVersion: 2,
      appVersion: manifest.appVersion,
      buildVersion: 'build-old-sha',
      manifestHash: computeManifestHash(manifest),
      savedAtMs: Date.now(),
      screen: 'menu',
      arenaId: 'rmuc2027_7v7',
      venueId: 'default_studio',
      selectedProfileId: 'wheel_leg',
      selectedTeam: 'red',
      selectedRobotId: 3,
      controlSource: 'direct',
      cameraMode: 3,
      hadCompletedInitialLoad: true,
    };
    savePersistedSession(persistedMenu);

    const { manager } = makeMockAssetManager(manifest);
    const clearCacheSpy = vi.spyOn(manager, 'clearCache');
    const mockEngine = new LocalEngineClient({ clientKind: 'browser' });
    vi.spyOn(mockEngine, 'probeAndConnect').mockResolvedValue(null);

    const runtime = new SimMasterRuntime({
      assetManager: manager,
      localEngine: mockEngine,
      enableWasmWorker: false,
      visualReadyTimeoutMs: 120,
      registerGlobalDiag: false,
      buildVersion: 'build-new-sha',
    });
    const unsubReady = runtime.subscribeArenaAssetsReady((a, v) => {
      runtime.notifyArenaVisualReady(a, v);
    });

    await runtime.bootstrap();
    unsubReady();

    expect(clearCacheSpy).toHaveBeenCalledTimes(1);
    expect(window.localStorage.getItem('simmaster.old.menu.pref')).toBeNull();
    expect(window.localStorage.getItem(IDENTITY_STORAGE_KEY)).toBe(savedRawIdentity);
    expect(identityService.getIdentity()?.publicPlayerId).toBe(createdId.publicPlayerId);

    const st = useAppStore.getState();
    expect(st.bootDecision?.mode).toBe('full-reload-updated');
    if (st.bootDecision?.mode === 'full-reload-updated') {
      expect(st.bootDecision.silent).toBe(true);
    }
    expect(st.screen).toBe('menu');
    expect(st.toastNotifications).toHaveLength(0);

    runtime.session.dispose();
    manager.dispose();
  });

  it('3) setControlSource, robot/arena switches, and ArenaViewportController guard mcuRuntime & perfStats against stale RTF', async () => {
    const st = useAppStore.getState();
    expect(st.mcuRuntime).toEqual(DEFAULT_MCU_RUNTIME);

    st.patchCapabilities({
      ...DEFAULT_WEB_CAPABILITIES,
      localEngineConnected: true,
      availableMcuBackends: ['renode'], canUseOpenOcd: true,
    });
    st.setScreen('arena');
    st.setArenaId('lab_flat');
    st.setSelectedTeam('red');
    st.setSelectedRobotId(3);
    st.setSelectedProfileId('wheel_leg');
    st.setMcuBoards([
      {
        boardId: 'up',
        boardName: 'Gimbal Board',
        role: 'C_BOARD',
        firmwarePath: 'up.elf',
        running: true,
        simSpeedRatio: 0.99,
        mips: 42,
        gdbPort: 0,
        gdbConnected: false,
        canTxRateHz: 500,
        canRxRateHz: 500,
        uartTxBytes: 0,
        uartRxBytes: 0,
        faultText: null,
      },
    ]);
    st.setPerfStats({
      ...st.perfStats,
      localRobotTimeScale: 1.0,
      isLocalSlowdownActive: true,
    });

    // Switch direct -> mcu synchronously zeroes RTF & marks starting
    useAppStore.getState().setControlSource('mcu');
    let cur = useAppStore.getState();
    expect(cur.controlSource).toBe('mcu');
    expect(cur.mcuRuntime).toEqual({
      phase: 'starting',
      rtf: 0,
      loadPct: -1,
      systemCpuPct: -1,
      error: null,
    });
    expect(cur.perfStats.localRobotTimeScale).toBe(0);
    expect(cur.perfStats.isLocalSlowdownActive).toBe(false);
    expect(cur.mcuBoards[0].running).toBe(false);
    expect(cur.mcuBoards[0].simSpeedRatio).toBe(0);

    // Live running RTF is NOT wiped if setControlSource('mcu') is called again while already 'mcu'
    useAppStore.getState().setMcuRuntime({ phase: 'running', rtf: 0.87, loadPct: 52, systemCpuPct: 34 });
    useAppStore.getState().setPerfStats({ ...useAppStore.getState().perfStats, localRobotTimeScale: 0.87 });
    useAppStore.getState().setControlSource('mcu');
    expect(useAppStore.getState().mcuRuntime.phase).toBe('running');
    expect(useAppStore.getState().mcuRuntime.rtf).toBeCloseTo(0.87, 5);

    // Changing selectedProfileId / selectedRobotId / arenaId while in MCU arena resets to starting & 0 RTF
    useAppStore.getState().setSelectedProfileId('tunnel_sentry');
    expect(useAppStore.getState().mcuRuntime.phase).toBe('starting');
    expect(useAppStore.getState().mcuRuntime.rtf).toBe(0);
    expect(useAppStore.getState().perfStats.localRobotTimeScale).toBe(0);

    useAppStore.getState().setMcuRuntime({ phase: 'running', rtf: 0.91 });
    useAppStore.getState().setSelectedRobotId(4);
    expect(useAppStore.getState().mcuRuntime.phase).toBe('starting');
    expect(useAppStore.getState().mcuRuntime.rtf).toBe(0);

    useAppStore.getState().setMcuRuntime({ phase: 'running', rtf: 0.92 });
    useAppStore.getState().setArenaId('rmuc2027_7v7');
    expect(useAppStore.getState().mcuRuntime.phase).toBe('starting');
    expect(useAppStore.getState().mcuRuntime.rtf).toBe(0);

    // Verify ArenaViewportController never leaks direct-mode 1.0 RTF while MCU pose is absent,
    // updates mcuRuntime when active HIL pose arrives, and clears cleanly on clearLatestMcuHilPose()
    const session = new WebLocalSession({
      enableWasmWorker: false,
      autoRunLoop: false,
      initialArenaId: 'rmuc2027_7v7',
      initialProfileId: 'tunnel_sentry',
      initialRobotId: 4,
    });
    await session.startArena('rmuc2027_7v7', 'default_studio', 'tunnel_sentry', 4);
    session.setControlSource('mcu');
    let hilPoseListener: ((pose: McuHilPosePayload) => void) | null = null;
    const mockBackend: IRenderBackend = {
      id: 'three-webgl2',
      init: vi.fn(async () => {}),
      loadArena: vi.fn(async () => {}),
      ensureRobotModel: vi.fn(async () => {}),
      setQuality: vi.fn(),
      resize: vi.fn(),
      render: vi.fn(),
      getIndustrialCameraSource: () => null,
      getStats: () => ({
        backendId: 'three-webgl2',
        backendBadge: 'WebGL2',
        gpuName: 'MockGPU',
        fps: 60,
        frameTimeMs: 16.6,
        drawCalls: 1,
        triangles: 100,
        activeArenaId: 'rmuc2027_7v7',
      }),
      dispose: vi.fn(),
    };
    const mockRuntime = {
      session,
      attachViewportBootDriver: () => () => {},
      subscribeArenaAssetsReady: () => () => {},
      resolveAssetUrl: async (rel: string) => rel,
      reportRestoreProgress: vi.fn(),
      waitForBootAssetsReady: async () => {},
      isArenaRestoreSessionPending: () => false,
      isTestSlowdownEnabled: () => false,
      notifyArenaVisualReady: vi.fn(),
      engineBridge: { isMcuHilActive: () => false, syncPropState: vi.fn() },
      localEngine: {
        isConnected: () => false,
        onMcuHilPose: (cb: (pose: McuHilPosePayload) => void) => {
          hilPoseListener = cb;
          return () => {
            hilPoseListener = null;
          };
        },
        getLatestMcuHilPose: () => null,
      },
    } as unknown as SimMasterRuntime;

    globalThis.requestAnimationFrame = vi.fn(() => 1);
    const ctrl = new ArenaViewportController(
      {},
      { runtime: mockRuntime, backendFactory: () => mockBackend, now: () => 1000 },
    );
    ctrl.mount(createMockCanvas(), 'three-webgl2', {
      poll: () => null,
      setDriverContext: vi.fn(),
    } as unknown as InputAdapter);
    await vi.waitFor(() => {
      expect(mockBackend.loadArena).toHaveBeenCalled();
    });

    // Tick while MCU starting (no HIL pose yet): perfStats.localRobotTimeScale MUST remain 0 (never 1.0!)
    ctrl.stepFrameTick(1100);
    expect(useAppStore.getState().perfStats.localRobotTimeScale).toBe(0);
    expect(useAppStore.getState().perfStats.isLocalSlowdownActive).toBe(false);
    expect(useAppStore.getState().mcuRuntime.phase).toBe('starting');

    // Deliver live HIL pose -> updates mcuRuntime & perfStats
    const emitHilPose = hilPoseListener as ((pose: McuHilPosePayload) => void) | null;
    expect(emitHilPose).not.toBeNull();
    const pose = {
      running: true,
      robotId: 4,
      profileId: 'tunnel_sentry',
      arenaId: 'rmuc2027_7v7',
      simTimeSec: 2,
      mcuTimeUs: 2_000_000,
      localRobotTimeScale: 0.84,
      position: { x: 0, y: 0, z: 0.2 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
      linearVelocity: { x: 0, y: 0, z: 0 },
      angularVelocity: { x: 0, y: 0, z: 0 },
      gimbalYawRad: 0,
      gimbalPitchRad: 0,
      joints: {},
      isGrounded: true,
      physicsStepMs: 1.1,
      cpuLoadPct: 44,
      systemCpuPct: 27,
      memoryMb: 120,
      circuitBreakerTrips: 0,
      boards: [],
    } as McuHilPosePayload & { systemCpuPct: number };
    emitHilPose!(pose);
    const published = vi.fn();
    const unsub = useAppStore.subscribe(published);
    try {
      ctrl.stepFrameTick(1200);
    } finally {
      unsub();
    }
    expect(published).toHaveBeenCalledTimes(1);
    expect(published.mock.calls[0][0]).toMatchObject({
      matchSnapshot: { arenaId: 'rmuc2027_7v7' },
      minimapRobots: expect.arrayContaining([expect.objectContaining({ robotId: 4, x: 0, y: 0 })]),
      perfStats: { localRobotTimeScale: 0.84 }, renderStats: { fps: 60 }, mcuRuntime: { rtf: 0.84 },
    });
    expect(useAppStore.getState().mcuRuntime).toEqual({
      phase: 'running',
      rtf: 0.84,
      loadPct: 44,
      systemCpuPct: 27,
      error: null,
    });
    expect(useAppStore.getState().perfStats.localRobotTimeScale).toBeCloseTo(0.84, 5);

    // Late joiners receive poses immediately, even if the last backend change preceded their connection.
    const state = useAppStore.getState();
    state.patchCapabilities({ availableMcuBackends: ['qemu', 'renode'] });
    state.setLease({ ...state.lease, isSelfActiveController: false });
    expect(useAppStore.getState().mcuBackend).toBe('qemu');
    emitHilPose!({ ...pose, backend: 'renode', localRobotTimeScale: 0.96, mcuTimeUs: 2_010_000 });
    expect(useAppStore.getState().mcuRuntime.backend).toBe('renode');
    expect(useAppStore.getState().mcuBackend).toBe('qemu');
    expect(session.getMcuHilTelemetry()?.localRobotTimeScale).toBe(0.96);
    emitHilPose!({ ...pose, backend: 'qemu', mcuTimeUs: 2_020_000 });
    expect(session.getMcuHilTelemetry()?.localRobotTimeScale).toBe(0.96);

    // clearLatestMcuHilPose() prevents stale pose from continuing to report running RTF
    ctrl.clearLatestMcuHilPose();
    ctrl.stepFrameTick(1300);
    expect(useAppStore.getState().perfStats.localRobotTimeScale).toBe(0);

    // Switching back to 'direct' resets cleanly to 'idle' & restores 1.0 wasm scale
    useAppStore.getState().setControlSource('direct');
    cur = useAppStore.getState();
    expect(cur.controlSource).toBe('direct');
    expect(cur.mcuRuntime).toEqual({
      phase: 'idle',
      rtf: 0,
      loadPct: -1,
      systemCpuPct: -1,
      error: null,
    });
    expect(cur.perfStats.localRobotTimeScale).toBe(1);
    expect(cur.perfStats.isLocalSlowdownActive).toBe(false);
    expect(cur.perfStats.engineBackend).toBe('mujoco-wasm');

    ctrl.dispose();
    session.dispose();
  });

  it('4) applyPlayerVehicleConfig yields 1 rAF, loads only the selected model and syncs multiplayer seats on login and logout', async () => {
    const manifest = makeTestManifest('0.14.0', 'v2');
    const { manager } = makeMockAssetManager(manifest);
    const mockEngine = new LocalEngineClient({ clientKind: 'browser' });
    vi.spyOn(mockEngine, 'probeAndConnect').mockResolvedValue(null);

    const runtime = new SimMasterRuntime({
      assetManager: manager,
      localEngine: mockEngine,
      enableWasmWorker: false,
      visualReadyTimeoutMs: 200,
      registerGlobalDiag: false,
    });
    await runtime.session.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 0, 3);

    // Mock multiplayer connected state & selectSeat spy
    const selectSeatSpy = vi.fn(() => ({ ok: true }));
    const mpMock = runtime.multiplayer as unknown as {
      isConnected?: () => boolean;
      selectSeat: typeof selectSeatSpy;
    };
    mpMock.isConnected = () => true;
    mpMock.selectSeat = selectSeatSpy;

    const ensuredProfiles: string[] = [];
    const mockBackend: IRenderBackend = {
      id: 'three-webgl2',
      init: vi.fn(async () => {}),
      loadArena: vi.fn(async () => {}),
      ensureRobotModel: vi.fn(async (profileId: string) => {
        ensuredProfiles.push(profileId);
      }),
      setQuality: vi.fn(),
      resize: vi.fn(),
      render: vi.fn((_frame: RenderFrameState) => {}),
      getIndustrialCameraSource: () => null,
      getStats: () => ({
        backendId: 'three-webgl2',
        backendBadge: 'WebGL2',
        gpuName: 'MockGPU',
        fps: 60,
        frameTimeMs: 16.6,
        drawCalls: 1,
        triangles: 100,
        activeArenaId: 'rmuc2027_7v7',
      }),
      dispose: vi.fn(),
    };

    useAppStore.setState({
      screen: 'arena',
      arenaId: 'rmuc2027_7v7',
      venueId: 'default_studio',
      selectedTeam: 'spectator',
      selectedRobotId: 0,
      selectedProfileId: 'wheel_leg',
    });

    const ctrl = new ArenaViewportController(
      {},
      { runtime, backendFactory: () => mockBackend, now: () => 1000 },
    );

    // Commit both frames before changing the player's seat.
    ctrl.mount(createMockCanvas(), 'three-webgl2', {
      poll: () => null,
      setCameraMode: vi.fn(),
      setDriverContext: vi.fn(),
    } as unknown as InputAdapter);
    await vi.waitFor(() => {
      expect(mockBackend.loadArena).toHaveBeenCalledTimes(1);
    });
    ctrl.stepFrameTick(1016);
    ctrl.stepFrameTick(1036);
    expect(ensuredProfiles).toEqual(['wheel_leg']);
    ensuredProfiles.length = 0;

    // Intercept rAF to verify applyPlayerVehicleConfig yields 1 rAF BEFORE ensureRobotModel runs
    const rafQueue: FrameRequestCallback[] = [];
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });

    const progressEvents: Array<AssetLoadProgress | null> = [];
    const unsubProgress = runtime.subscribeLoadProgress((p) => progressEvents.push(p));

    const selectedSeats: number[] = [];
    const stopTrackingSeats = useAppStore.subscribe((state, previous) => {
      if (state.selectedRobotId !== previous.selectedRobotId) selectedSeats.push(state.selectedRobotId);
    });
    const loginPromise = ctrl.applyPlayerVehicleConfig(
      {
        team: 'red',
        robotId: 3,
        profileId: 'wheel_leg',
        controlSource: 'direct',
        autoAimMode: 'enemy',
        sensitivity: 40,
        chassisPriority: 'health',
        weaponPriority: 'cooling',
        muzzleSpeedMps: 24,
      },
      null,
    );

    // Immediately on click tick BEFORE rAF fires:
    // Non-blocking progress bar (15%) is already emitted and heavy model load has NOT blocked the click frame!
    expect(
      progressEvents.some(
        (e) =>
          e !== null &&
          !e.isBlocking &&
          !e.canCancel &&
          e.percent === 15 &&
          e.phaseLabel === '正在部署战车…' &&
          e.currentFile === 'robots/wheel_leg/model/robot.glb',
      ),
    ).toBe(true);
    expect(ensuredProfiles).toHaveLength(0);
    expect(rafQueue.length).toBeGreaterThanOrEqual(1);

    // Flush only the currently queued animation frame callbacks so a self-rescheduling render loop cannot spin
    const pendingRaf = rafQueue.splice(0, rafQueue.length);
    for (const cb of pendingRaf) {
      cb(1052);
    }
    await loginPromise;
    stopTrackingSeats();
    expect(selectedSeats).toEqual([3]);

    expect(ensuredProfiles).toContain('wheel_leg');
    expect(
      progressEvents.some(
        (e) => e !== null && !e.isBlocking && e.percent === 45 && e.phaseLabel === '正在加载战车模型与物理…',
      ),
    ).toBe(true);
    expect(
      progressEvents.some(
        (e) => e !== null && !e.isBlocking && e.percent === 100 && e.phaseLabel === '战车已就绪',
      ),
    ).toBe(true);
    expect(progressEvents[progressEvents.length - 1]).toBeNull();

    // Multiplayer seat synced for robot login (robotId=3, role=0, profileId='wheel_leg')
    expect(selectSeatSpy).toHaveBeenCalledWith(3, 0, 'wheel_leg');

    // Now logout back to spectator -> calls multiplayer.selectSeat(0, 1, 'wheel_leg')
    selectSeatSpy.mockClear();
    await ctrl.applyPlayerVehicleConfig(
      {
        team: 'spectator',
        robotId: 0,
        profileId: 'wheel_leg',
        controlSource: 'direct',
        autoAimMode: 'enemy',
        sensitivity: 40,
        chassisPriority: 'health',
        weaponPriority: 'cooling',
        muzzleSpeedMps: 24,
      },
      null,
    );
    expect(selectSeatSpy).toHaveBeenCalledWith(0, 1, 'wheel_leg');
    expect(useAppStore.getState().selectedTeam).toBe('spectator');
    expect(useAppStore.getState().selectedRobotId).toBe(0);

    expect(ensuredProfiles).toEqual(['wheel_leg']);

    unsubProgress();
    ctrl.dispose();
    runtime.session.dispose();
    manager.dispose();
  });
});

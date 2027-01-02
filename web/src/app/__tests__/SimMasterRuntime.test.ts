// @vitest-environment jsdom
import { strFromU8, unzipSync } from 'fflate';
import { offlineLogger } from '@/logging';
import { createHash } from 'node:crypto';
import { Blob as NodeBlob } from 'node:buffer';
import { APP_VERSION } from '@/net/ProtoCodec';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssetLoadProgress, AssetManifest, IRenderBackend } from '@/contracts';
import { AssetManager } from '@/assets';
import { IDENTITY_STORAGE_KEY, identityService } from '@/identity';
import { LocalEngineClient } from '@/net';
import { createRoomBus, flushBus } from '@/net/__tests__/roomBus';
import { recoveryRoom } from '@/net/__tests__/roomRecoveryFixture';
import { passwordHash } from '@/net/multiplayer/join';
import type { InputAdapter } from '@/input';
import type { ScenePrewarmOptions } from '@/render/ThreeJsRenderBackend';
import { ArenaViewportController } from '../ArenaViewportController';
import { PlatformShellAdapter } from '../PlatformShellAdapter';
import { useAppStore } from '@/store';
import { readHydratedSessionInitials } from '@/store/useAppStore';
import {
  BUILD_STAMP_STORAGE_KEY,
  clearPersistedSession,
  computeManifestHash,
  loadBuildStamp,
  loadPersistedSession,
  saveBuildStamp,
  savePersistedSession,
  SESSION_STORAGE_KEY,
} from '../SessionPersistence';
import { SimMasterRuntime } from '../SimMasterRuntime';
import { joinRoomByCodeAndSync } from '../runtime/RuntimeCommandRegistrar';

beforeEach(() => {
  const language = vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
  return () => language.mockRestore();
});

function makeTestManifest(): AssetManifest {
  const entries = [
    {
      path: 'i18n/zh-CN.json',
      body: JSON.stringify({ hello: 'world' }),
      bundleId: 'core',
      stage: 0 as const,
      contentType: 'application/json',
    },
    {
      path: 'arenas/shared/floor.webp',
      body: 'shared-floor-tex-payload-0123456789',
      bundleId: 'shared_arena_textures',
      stage: 1 as const,
      contentType: 'image/webp',
    },
    {
      path: 'environments/shenzhen_bay_sports_center_gymnasium/stadium.glb',
      body: 'venue-studio-glb-payload-abcdef',
      bundleId: 'venue_shenzhen_bay_sports_center_gymnasium',
      stage: 1 as const,
      contentType: 'model/gltf-binary',
    },
    {
      path: 'arenas/rmuc2027_7v7/field.glb',
      body: 'rmuc-7v7-field-glb-payload-0123456789abcdef',
      bundleId: 'arena_rmuc2027_7v7',
      stage: 1 as const,
      contentType: 'model/gltf-binary',
    },
    {
      path: 'arenas/rmul2027_3v3/field.glb',
      body: 'rmul-3v3-field-glb-payload-xyz987654321',
      bundleId: 'arena_rmul2027_3v3',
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
    appVersion: '0.1.0',
    generatedAtIso: '2026-12-25T19:00:00.000Z',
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
      shared_arena_textures: {
        id: 'shared_arena_textures',
        labelKey: 'assetBundle.sharedArenaTextures',
        stage: 1,
        kind: 'arena',
        totalBytes: sumBytes('shared_arena_textures'),
        fileCount: countFiles('shared_arena_textures'),
        dependencies: ['core'],
      },
      venue_shenzhen_bay_sports_center_gymnasium: {
        id: 'venue_shenzhen_bay_sports_center_gymnasium',
        labelKey: 'venue.shenzhen_bay_sports_center_gymnasium.label',
        stage: 1,
        kind: 'venue',
        totalBytes: sumBytes('venue_shenzhen_bay_sports_center_gymnasium'),
        fileCount: countFiles('venue_shenzhen_bay_sports_center_gymnasium'),
        dependencies: ['core'],
      },
      arena_rmuc2027_7v7: {
        id: 'arena_rmuc2027_7v7',
        labelKey: 'arena.rmuc2027_7v7.label',
        stage: 1,
        kind: 'arena',
        totalBytes: sumBytes('arena_rmuc2027_7v7'),
        fileCount: countFiles('arena_rmuc2027_7v7'),
        dependencies: ['core', 'shared_arena_textures', 'venue_shenzhen_bay_sports_center_gymnasium'],
      },
      arena_rmul2027_3v3: {
        id: 'arena_rmul2027_3v3',
        labelKey: 'arena.rmul2027_3v3.label',
        stage: 1,
        kind: 'arena',
        totalBytes: sumBytes('arena_rmul2027_3v3'),
        fileCount: countFiles('arena_rmul2027_3v3'),
        dependencies: ['core', 'shared_arena_textures'],
      },
    },
    files,
  };
}

function makeMockAssetManager(manifest: AssetManifest, fetchDelayMs = 0) {
  const fetchedUrls: string[] = [];
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === './assets/manifest.json') {
      return new Response(JSON.stringify(manifest), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (fetchDelayMs > 0) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, fetchDelayMs);
        init?.signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          },
          { once: true },
        );
      });
    }
    if (init?.signal?.aborted) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }
    const cleanUrl = url.split('?')[0];
    fetchedUrls.push(cleanUrl);
    const rel = cleanUrl.replace(/^\.\/assets\//, '');
    const match = manifest.files.find((f) => f.path === rel) as { body: string; contentType: string } | undefined;
    return match ? new Response(match.body, { headers: { 'Content-Type': match.contentType } }) : new Response(null, { status: 404 });
  });

  const manager = new AssetManager({
    fetchImpl: fetchImpl as unknown as typeof fetch,
    forceMemory: true,
  });
  return { manager, fetchedUrls, fetchImpl };
}

describe('SimMasterRuntime startup preload, visual-ready handshake, zero-splash restore & arena switch', () => {
  beforeEach(() => {
    // A saved fixture represents the same tab after an explicit reload.
    vi.spyOn(performance, 'getEntriesByType').mockImplementation(type =>
      type === 'navigation' ? [{ type: 'reload' } as PerformanceNavigationTiming] : []);
    window.localStorage.clear();
    window.sessionStorage.clear();
    clearPersistedSession();
    useAppStore.getState().resetStore();
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('exports the live cache through the player command, including after eviction', async () => {
    const { manager } = makeMockAssetManager(makeTestManifest());
    const runtime = new SimMasterRuntime({ assetManager: manager, enableWasmWorker: false, registerGlobalDiag: false });
    runtime.subscribeArenaAssetsReady((arena, venue) => runtime.notifyArenaVisualReady(arena, venue));
    try {
      await runtime.bootstrap();
      const capture = vi.spyOn(offlineLogger, 'exportDiagnosticBundle');
      for (const empty of [false, true]) {
        if (empty) await manager.clearCache();
        const summary = await manager.getCacheSummary();
        await useAppStore.getState().commands.exportDiagnosticLogsZip!();
        const exportResult = await capture.mock.results.at(-1)!.value;
        const zip = unzipSync(exportResult.zipBytes);
        expect(JSON.parse(strFromU8(zip['state/asset-cache.json']))).toMatchObject({ ...summary, status: 'ok' });
        expect(strFromU8(zip['SUMMARY.md'])).toContain(empty ? '0 bundles · 0 files · 0 B' : '4 bundles · 4 files');
        expect(JSON.parse(strFromU8(zip['state/environment.json']))).toMatchObject({
          protocolVersion: APP_VERSION, manifestVersion: '0.1.0', connectionPath: 'n/a',
        });
        const { renderStats, renderContextRevision } = useAppStore.getState();
        expect(JSON.parse(strFromU8(zip['state/runtime-state.json'])).state.render).toMatchObject({
          backendId: renderStats.backendId, backendBadge: renderStats.backendBadge,
          gpuName: renderStats.gpuName, contextRevision: renderContextRevision,
          fps: renderStats.fps, frameTimeMs: renderStats.frameTimeMs,
        });
      }
    } finally {
      await runtime.dispose();
      manager.dispose();
    }
  });

  it('saves a signaling list once per edit without dispatching another save while mirroring it', async () => {
    const { manager } = makeMockAssetManager(makeTestManifest());
    const runtime = new SimMasterRuntime({ assetManager: manager, enableWasmWorker: false, registerGlobalDiag: false });
    runtime.subscribeArenaAssetsReady((arena, venue) => runtime.notifyArenaVisualReady(arena, venue));
    const replace = vi.spyOn(runtime.relayPool, 'replaceRelays');
    try {
      await runtime.bootstrap();
      const store = useAppStore.getState();
      const defaults = store.relays;
      expect(replace).not.toHaveBeenCalled();
      const added = store.addRelay('mqtt', 'wss://Example.org/mqtt');
      expect(replace).toHaveBeenCalledTimes(1);
      expect(useAppStore.getState().relays.at(-1)?.url).toBe('wss://example.org/mqtt');
      store.toggleRelay(added.id);
      expect(runtime.relayPool.getRelays().at(-1)?.enabled).toBe(false);
      store.removeRelay(added.id);
      store.setRelays(defaults);
      expect(replace).toHaveBeenCalledTimes(4);
      expect(runtime.relayPool.getRelays()).toEqual(useAppStore.getState().relays);
    } finally {
      await runtime.dispose();
      manager.dispose();
    }
  });

  it('finishes a fast code join on the host arena when the map changes during the first visual commit', async () => {
    const { manager } = makeMockAssetManager(makeTestManifest());
    await manager.loadManifest();
    const runtime = new SimMasterRuntime({ assetManager: manager, enableWasmWorker: false, registerGlobalDiag: false });
    const roomCode = '612403';
    const provisional = {
      ...runtime.multiplayer.getSnapshot(), roomCode,
      status: 'connected' as const, arenaId: 'rmul2027_3v3' as const,
    };
    const authoritative = {
      ...provisional,
      arenaId: 'rmuc2027_7v7' as const, format: '7V7', arenaEpoch: 5,
    };
    const snapshot = vi.spyOn(runtime.multiplayer, 'getSnapshot').mockReturnValue(provisional);
    vi.spyOn(runtime.multiplayer, 'joinRoomByCode').mockResolvedValue(provisional);
    vi.spyOn(runtime.multiplayer, 'getArenaEpoch').mockReturnValue(authoritative.arenaEpoch);
    const visualCommits: string[] = [];
    runtime.subscribeArenaAssetsReady((arena, venue) => {
      visualCommits.push(arena);
      if (arena === provisional.arenaId) {
        snapshot.mockReturnValue(authoritative);
        useAppStore.getState().setArenaId(authoritative.arenaId);
        void runtime.switchArenaPreview(authoritative.arenaId, authoritative.venueId);
      }
      runtime.notifyArenaVisualReady(arena, venue);
    });
    try {
      useAppStore.getState().setScreen('lobby');
      await joinRoomByCodeAndSync(runtime.multiplayer, (a, v) => runtime.switchArenaPreview(a, v), roomCode,
        undefined, (params) => runtime.enterArenaSession(params));
      expect(visualCommits).toEqual([provisional.arenaId, authoritative.arenaId]);
      expect(runtime.getActiveVisualReadyKey()).toBe('rmuc2027_7v7|shenzhen_bay_sports_center_gymnasium');
      expect(runtime.session.getArenaId()).toBe(authoritative.arenaId);
      expect(runtime.session.getMonotonicResetSequence()).toBe(authoritative.arenaEpoch);
      expect(useAppStore.getState()).toMatchObject({
        screen: 'arena', selectedTeam: 'spectator', selectedRobotId: 0,
        arenaId: authoritative.arenaId, matchSnapshot: { arenaId: authoritative.arenaId },
      });
    } finally {
      await runtime.dispose();
      manager.dispose();
    }
  });

  it('preloads core + default 7V7 arena + dependencies on cold boot Splash and waits for visual-ready handshake before closing Splash', async () => {
    const manifest = makeTestManifest();
    const { manager, fetchedUrls } = makeMockAssetManager(manifest);
    const mockEngine = new LocalEngineClient({ clientKind: 'browser' });
    const probeSpy = vi.spyOn(mockEngine, 'probeAndConnect').mockResolvedValue(null);

    const runtime = new SimMasterRuntime({
      assetManager: manager,
      localEngine: mockEngine,
      registerGlobalDiag: false,
    });

    const events: Array<AssetLoadProgress | null> = [];
    runtime.subscribeLoadProgress((p) => events.push(p));
    expect(events[0]).toMatchObject({ percent: 0, isBlocking: true });

    const waitForVisual = vi.spyOn(runtime, 'waitForArenaVisualReady');
    // Simulate decoded model, shader batches, then two submitted frames.
    let visualReadyNotified = false;
    const unsubReady = runtime.subscribeArenaAssetsReady((arenaId, venueId) => {
      if (arenaId === 'rmuc2027_7v7' && venueId === 'shenzhen_bay_sports_center_gymnasium') {
        runtime.reportRestoreProgress({ percent: 76, phaseLabel: '解码 3D 赛场与贴图' });
        runtime.reportRestoreProgress({ percent: 30, phaseLabel: 'GPU 后端已就绪' });
        runtime.reportRestoreProgress({ percent: 82, phaseLabel: '编译赛场着色器' });
        runtime.reportRestoreProgress({ percent: 90, phaseLabel: '编译道具着色器' });
        runtime.reportRestoreProgress({ percent: 96, phaseLabel: '渲染 3D 赛场首帧' });
        runtime.reportRestoreProgress({ percent: 98, phaseLabel: '呈现 3D 赛场首帧' });
        setTimeout(() => {
          visualReadyNotified = true;
          runtime.notifyArenaVisualReady(arenaId, venueId);
        }, 25);
      }
    });

    await runtime.bootstrap();
    unsubReady();
    expect(events.slice(0, -1).every((progress) => progress?.isBlocking)).toBe(true);

    // 1) Downloaded core + shared_arena_textures + venue_shenzhen_bay_sports_center_gymnasium + arena_rmuc2027_7v7 during Splash!
    expect(fetchedUrls).toContain('./assets/i18n/zh-CN.json');
    expect(fetchedUrls).toContain('./assets/arenas/shared/floor.webp');
    expect(fetchedUrls).toContain('./assets/environments/shenzhen_bay_sports_center_gymnasium/stadium.glb');
    expect(fetchedUrls).toContain('./assets/arenas/rmuc2027_7v7/field.glb');
    expect(fetchedUrls).not.toContain('./assets/arenas/rmul2027_3v3/field.glb');

    // 2) Keep the cold download total throughout 3D assembly and never move backwards.
    expect(visualReadyNotified).toBe(true);
    expect(waitForVisual).toHaveBeenCalledWith('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 30_000);
    const blockingEvents = events.filter((e): e is AssetLoadProgress => Boolean(e && e.isBlocking));
    expect(blockingEvents.length).toBeGreaterThanOrEqual(3);
    expect(blockingEvents.some((e) => e.phaseLabel.includes('RMUC 2027 7V7'))).toBe(true);
    const assembly = blockingEvents.findIndex((e) => e.phaseLabel === '正在装配 3D 赛场...');
    expect(assembly).toBeGreaterThan(0);
    expect(blockingEvents.slice(0, assembly).every((e) => e.percent <= 70)).toBe(true);
    const stages = blockingEvents.slice(assembly);
    expect(stages.map((e) => e.percent)).toEqual([70, 76, 82, 90, 96, 98, 100]);
    expect(stages.every((e) => e.totalBytes > 0 && e.downloadedBytes === e.totalBytes)).toBe(true);
    expect(stages.at(-1)?.phaseLabel).toContain('首帧就绪');
    expect(events[events.length - 1]).toBeNull();

    // 3) Pure Web stays independent from Desktop on cold boot (zero silent localhost probe; only explicit handoff probes)
    expect(probeSpy).not.toHaveBeenCalled();

    // 4) Desktop download toast uses concise player-facing copy without raw internal dev paths
    vi.spyOn(window, 'open').mockReturnValue(null);
    useAppStore.getState().commands.openDesktopDownload?.();
    const toasts = useAppStore.getState().toastNotifications;
    expect(toasts.some((t) => t.message.includes('SimMaster 桌面端'))).toBe(true);
    expect(toasts.some((t) => t.message.includes('release/windows-x64'))).toBe(false);
    expect(toasts.some((t) => t.message.includes('dist-preview'))).toBe(false);

    await runtime.dispose();
    manager.dispose();
  });

  it('waits for slow downloads, follows real viewport work through a long compile, and counts two rendered menu frames', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', undefined);
    const { manager } = makeMockAssetManager(makeTestManifest());
    let releaseDownload!: () => void;
    let releaseCompile!: () => void;
    const pendingDownload = new Promise<void>((resolve) => { releaseDownload = resolve; });
    const pendingCompile = new Promise<void>((resolve) => { releaseCompile = resolve; });
    const originalLoad = manager.loadBundlesWithDeps.bind(manager);
    const load = vi.spyOn(manager, 'loadBundlesWithDeps').mockImplementation(async (...args) => {
      await pendingDownload;
      return originalLoad(...args);
    });
    const runtime = new SimMasterRuntime({ assetManager: manager, enableWasmWorker: false, registerGlobalDiag: false });
    const backend: IRenderBackend & { prewarmSceneAsync(options: ScenePrewarmOptions): Promise<void> } = {
      id: 'three-webgl2',
      init: async () => {},
      loadArena: vi.fn(async (_arena, _venue, onDecode) => {
        onDecode?.(0.5, 'arenas/rmuc2027_7v7/floor-print.png');
      }),
      prewarmSceneAsync: vi.fn(async ({ onStage }) => {
        onStage?.(0.5, '编译着色器');
        await pendingCompile;
        onStage?.(1, '后处理管线就绪');
      }),
      setQuality: vi.fn(),
      resize: vi.fn(),
      render: vi.fn(),
      dispose: vi.fn(),
      ensureRobotModel: vi.fn(async () => {}),
      getStats: () => useAppStore.getState().renderStats,
      getIndustrialCameraSource: () => null,
    };
    const percentages: number[] = [];
    runtime.subscribeLoadProgress((p) => { if (p?.isBlocking) percentages.push(p.percent); });
    const controller = new ArenaViewportController({}, { runtime, backendFactory: () => backend });
    try {
      controller.mount(document.createElement('canvas'), backend.id, {} as InputAdapter);
      const boot = runtime.bootstrap();
      await vi.waitFor(() => expect(load).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(16_000);
      expect(backend.loadArena).not.toHaveBeenCalled();
      releaseDownload();
      await vi.waitFor(() => expect(backend.prewarmSceneAsync).toHaveBeenCalledWith(expect.objectContaining({ coldBoot: true })));
      expect(percentages).toContain(76);
      expect(percentages).toContain(82);
      expect(runtime.getLastLoadProgress()?.percent).toBe(89);
      await vi.advanceTimersByTimeAsync(9000);
      expect(runtime.getLastLoadProgress()?.percent).toBe(89);
      releaseCompile();
      await vi.advanceTimersByTimeAsync(1);
      expect(runtime.getLastLoadProgress()?.percent).toBe(96);
      controller.stepFrameTick(26_000);
      expect(runtime.getLastLoadProgress()?.percent).toBe(98);
      expect(runtime.getActiveVisualReadyKey()).toBeNull();
      controller.stepFrameTick(26_050);
      await boot;
      expect(backend.render).toHaveBeenCalledTimes(2);
      expect(percentages.at(-1)).toBe(100);
      expect(runtime.getActiveVisualReadyKey()).toBe('rmuc2027_7v7|shenzhen_bay_sports_center_gymnasium');
      expect(runtime.getLastLoadProgress()).toBeNull();
    } finally {
      controller.dispose();
      vi.unstubAllGlobals();
      vi.useRealTimers();
      await runtime.dispose();
      manager.dispose();
    }
  });

  it('keeps the splash on a slow GPU after the watchdog releases bootstrap, then fades on a late ready frame', async () => {
    const { manager } = makeMockAssetManager(makeTestManifest());
    const runtime = new SimMasterRuntime({
      assetManager: manager, enableWasmWorker: false, visualReadyTimeoutMs: 60, registerGlobalDiag: false,
    });
    const detach = runtime.attachViewportBootDriver();
    const events: Array<AssetLoadProgress | null> = [];
    runtime.subscribeLoadProgress((p) => events.push(p));
    runtime.subscribeArenaAssetsReady(() => {
      runtime.reportRestoreProgress({ percent: 89, phaseLabel: '编译着色器' });
    });
    try {
      await runtime.bootstrap();
      expect(runtime.getLastLoadProgress()).toMatchObject({ isBlocking: true, percent: 89, error: expect.stringContaining('重试') });
      expect(loadBuildStamp()).toBeNull();
      expect(events.every((p) => p?.isBlocking && p.percent < 100)).toBe(true);
      runtime.notifyArenaVisualReady('rmul2027_3v3', 'none');
      expect(runtime.getLastLoadProgress()?.percent).toBe(89);
      runtime.notifyArenaVisualReady('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium');
      expect(runtime.getLastLoadProgress()).toMatchObject({ percent: 100, isBlocking: true, error: null });
      await vi.waitFor(() => expect(runtime.getLastLoadProgress()).toBeNull());
      expect(loadBuildStamp()).not.toBeNull();
    } finally {
      detach();
      await runtime.dispose();
      manager.dispose();
    }
  });

  it.each(['renderer', 'assets'])('keeps a retryable splash if %s fails before the first frame', async (source) => {
    const { manager, fetchedUrls } = makeMockAssetManager(makeTestManifest());
    const runtime = new SimMasterRuntime({ assetManager: manager, enableWasmWorker: false, registerGlobalDiag: false });
    const detach = runtime.attachViewportBootDriver();
    try {
      if (source === 'renderer') {
        runtime.notifyArenaVisualFailure('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', '渲染初始化失败');
      } else {
        vi.spyOn(manager, 'loadBundlesWithDeps').mockRejectedValueOnce(new Error('Failed to fetch'));
      }
      await runtime.bootstrap();
      expect(runtime.getActiveVisualReadyKey()).toBeNull();
      expect(runtime.getLastLoadProgress()).toMatchObject({
        isBlocking: true,
        percent: source === 'renderer' ? 70 : 0,
        error: expect.stringContaining(source === 'renderer' ? '渲染初始化失败' : '网络请求失败'),
      });
      expect(loadBuildStamp()).toBeNull();
      expect(window.localStorage.getItem(SESSION_STORAGE_KEY)).toBeNull();
      expect(runtime.getInitialBlockingSplashProgress()?.isBlocking).toBe(true);
      // Retrying reuses verified bytes but stays blocking until the first successful frame.
      await runtime.dispose();
      useAppStore.getState().resetStore();
      const retry = new SimMasterRuntime({ assetManager: manager, enableWasmWorker: false, registerGlobalDiag: false });
      retry.subscribeArenaAssetsReady((arena, venue) => retry.notifyArenaVisualReady(arena, venue));
      try {
        await retry.bootstrap();
        expect(useAppStore.getState().bootDecision?.skipSplash).toBe(false);
        expect(fetchedUrls.filter((url) => url.endsWith('field.glb'))).toHaveLength(1);
        expect(loadBuildStamp()).not.toBeNull();
      } finally {
        await retry.dispose();
      }
    } finally {
      detach();
      await runtime.dispose();
      manager.dispose();
    }
  });

  it('finishes cold bootstrap on a headless client without an attached viewport or visual-ready signal', async () => {
    const manifest = makeTestManifest();
    const { manager } = makeMockAssetManager(manifest);
    const mockEngine = new LocalEngineClient({ clientKind: 'browser' });
    vi.spyOn(mockEngine, 'probeAndConnect').mockResolvedValue(null);

    const runtime = new SimMasterRuntime({
      assetManager: manager,
      localEngine: mockEngine,
      visualReadyTimeoutMs: 60,
      registerGlobalDiag: false,
    });

    const events: Array<AssetLoadProgress | null> = [];
    runtime.subscribeLoadProgress((p) => events.push(p));

    await runtime.bootstrap();
    // No UI is attached. Finish without ever reporting a successful visual handshake.
    expect(events.some((event) => event?.percent === 100)).toBe(false);
    expect(events[events.length - 1]).toBeNull();

    await runtime.dispose();
    manager.dispose();
  });

  it('strictly skips Splash on zero-splash instant-restore refresh while driving smooth non-blocking 3D ready progress until Frame 1', async () => {
    const manifest = makeTestManifest();
    const { manager } = makeMockAssetManager(manifest);
    const mockEngine = new LocalEngineClient({ clientKind: 'browser' });
    vi.spyOn(mockEngine, 'probeAndConnect').mockResolvedValue(null);

    // Pre-populate cache with core + arena_rmul2027_3v3 + shared_arena_textures
    await manager.loadBundlesWithDeps(['core', 'arena_rmul2027_3v3']);

    // Persist a fresh SoloSetup session matching the manifest hash
    savePersistedSession({
      schemaVersion: 2,
      appVersion: manifest.appVersion,
      manifestHash: computeManifestHash(manifest),
      savedAtMs: Date.now(),
      screen: 'solo',
      arenaId: 'rmul2027_3v3',
      venueId: 'none',
      selectedProfileId: 'wheel_leg',
      selectedTeam: 'red',
      selectedRobotId: 3,
      controlSource: 'direct',
      cameraMode: 3,
      hadCompletedInitialLoad: true,
    });

    const runtime = new SimMasterRuntime({
      assetManager: manager,
      localEngine: mockEngine,
      visualReadyTimeoutMs: 500,
      registerGlobalDiag: false,
    });

    const events: Array<AssetLoadProgress | null> = [];
    runtime.subscribeLoadProgress((p) => events.push(p));

    await runtime.bootstrap();

    const st = useAppStore.getState();
    expect(st.bootDecision?.mode).toBe('instant-restore');
    expect(st.bootDecision?.skipSplash).toBe(true);
    expect(st.screen).toBe('solo-setup');
    expect(st.arenaId).toBe('rmul2027_3v3');
    // ZERO blocking Splash events ever emitted!
    expect(events.some((e) => Boolean(e && e.isBlocking))).toBe(false);

    // Non-blocking progress started immediately (20% -> 55% -> 85%) while waiting for Frame 1
    const nonBlockingBeforeReady = events.filter(
      (e): e is AssetLoadProgress => Boolean(e && !e.isBlocking),
    );
    expect(nonBlockingBeforeReady.some((e) => e.percent === 20)).toBe(true);
    expect(nonBlockingBeforeReady.some((e) => e.percent === 55)).toBe(true);
    expect(nonBlockingBeforeReady.some((e) => e.percent === 85)).toBe(true);
    expect(events[events.length - 1]).not.toBeNull();

    // Once ArenaViewport renders Frame 1, transitions to 100% and clears cleanly to null
    runtime.notifyArenaVisualReady('rmul2027_3v3', 'none');
    await new Promise((r) => setTimeout(r, 35));

    const allNonBlocking = events.filter(
      (e): e is AssetLoadProgress => Boolean(e && !e.isBlocking),
    );
    expect(allNonBlocking.some((e) => e.percent === 100 && e.phaseLabel.includes('首帧就绪'))).toBe(
      true,
    );
    expect(events[events.length - 1]).toBeNull();

    await runtime.dispose();
    manager.dispose();
  });

  it('clears instant-restore non-blocking progress bar on visual-ready timeout so refresh never gets stuck', async () => {
    const manifest = makeTestManifest();
    const { manager } = makeMockAssetManager(manifest);
    const mockEngine = new LocalEngineClient({ clientKind: 'browser' });
    vi.spyOn(mockEngine, 'probeAndConnect').mockResolvedValue(null);

    await manager.loadBundlesWithDeps(['core', 'arena_rmul2027_3v3']);
    savePersistedSession({
      schemaVersion: 2,
      appVersion: manifest.appVersion,
      manifestHash: computeManifestHash(manifest),
      savedAtMs: Date.now(),
      screen: 'menu',
      arenaId: 'rmul2027_3v3',
      venueId: 'none',
      selectedProfileId: 'wheel_leg',
      selectedTeam: 'red',
      selectedRobotId: 3,
      controlSource: 'direct',
      cameraMode: 3,
      hadCompletedInitialLoad: true,
    });

    const runtime = new SimMasterRuntime({
      assetManager: manager,
      localEngine: mockEngine,
      visualReadyTimeoutMs: 80,
      registerGlobalDiag: false,
    });

    const events: Array<AssetLoadProgress | null> = [];
    runtime.subscribeLoadProgress((p) => events.push(p));

    await runtime.bootstrap();
    expect(events.some((e) => Boolean(e && !e.isBlocking))).toBe(true);
    expect(events.some((e) => Boolean(e && e.isBlocking))).toBe(false);

    // Wait past visualReadyTimeoutMs without ever calling notifyArenaVisualReady
    await new Promise((r) => setTimeout(r, 120));
    expect(events[events.length - 1]).toBeNull();

    await runtime.dispose();
    manager.dispose();
  });

  it('drives unified non-blocking AssetLoadingOverlay milestones (10% -> rAF yield -> 30% -> 55% -> 80% -> 100% -> null) across uncached & cached arena switches and keeps venue-only toggles instant', async () => {
    const manifest = makeTestManifest();
    const { manager } = makeMockAssetManager(manifest);
    const mockEngine = new LocalEngineClient({ clientKind: 'browser' });
    vi.spyOn(mockEngine, 'probeAndConnect').mockResolvedValue(null);

    // Prime initial boot (7V7)
    const runtime = new SimMasterRuntime({
      assetManager: manager,
      localEngine: mockEngine,
      enableWasmWorker: false,
      visualReadyTimeoutMs: 1000,
      registerGlobalDiag: false,
    });
    const unsubBoot = runtime.subscribeArenaAssetsReady((a, v) => {
      runtime.notifyArenaVisualReady(a, v);
    });
    await runtime.bootstrap();
    unsubBoot();

    // Case A: Switch to uncached 3V3 -> emits 10% -> 30% -> [download] -> 55% -> 80% (viewport prewarm) -> 100% -> null
    const switchEventsA: Array<AssetLoadProgress | null> = [];
    const unsubProgressA = runtime.subscribeLoadProgress((p) => switchEventsA.push(p));
    const unsubViewportA = runtime.subscribeArenaAssetsReady((a, v) => {
      if (a === 'rmul2027_3v3') {
        setTimeout(() => {
          runtime.reportArenaSwitchProgress(`${a}|${v}`, {
            percent: 80,
            phaseLabel: '正在预热渲染管线…',
            currentFile: `arenas/${a}/field.glb`,
          });
          runtime.notifyArenaVisualReady(a, v);
        }, 20);
      }
    });

    await runtime.switchArenaPreview('rmul2027_3v3', 'shenzhen_bay_sports_center_gymnasium');
    unsubViewportA();
    unsubProgressA();

    const nonBlockingA = switchEventsA.filter(
      (e): e is AssetLoadProgress => Boolean(e && !e.isBlocking),
    );
    expect(switchEventsA.some((e) => Boolean(e && e.isBlocking))).toBe(false);
    expect(nonBlockingA.some((e) => e.percent === 10 && e.phaseLabel.includes('正在切换赛场 · RMUL 2027 3V3'))).toBe(true);
    expect(nonBlockingA.some((e) => e.percent === 30 && e.phaseLabel === '正在校验本地缓存…')).toBe(true);
    expect(nonBlockingA.some((e) => e.percent === 55 && e.phaseLabel === '正在装配 3D 赛场与材质…')).toBe(true);
    expect(nonBlockingA.some((e) => e.percent === 80 && e.phaseLabel === '正在预热渲染管线…')).toBe(true);
    expect(nonBlockingA.some((e) => e.percent === 100 && e.phaseLabel.includes('首帧就绪'))).toBe(true);
    expect(switchEventsA[switchEventsA.length - 1]).toBeNull();

    // Strictly monotonic percentages across the switch lifecycle
    const percentsA = nonBlockingA.map((e) => e.percent);
    for (let i = 1; i < percentsA.length; i += 1) {
      expect(percentsA[i]).toBeGreaterThanOrEqual(percentsA[i - 1]);
    }

    // Case B: Switch back to ALREADY cached 7V7 -> yields 1 rAF right after 10% BEFORE cache/GPU work,
    // skips network download, reports 10% -> 30% -> 55% -> 80% -> 100% and dismisses cleanly with zero hold!
    const rafCallbacks: FrameRequestCallback[] = [];
    const origRaf = globalThis.requestAnimationFrame;
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });

    const loadBundlesSpy = vi.spyOn(manager, 'loadBundlesWithDeps');
    const switchEventsB: Array<AssetLoadProgress | null> = [];
    const unsubProgressB = runtime.subscribeLoadProgress((p) => switchEventsB.push(p));
    const unsubFast = runtime.subscribeArenaAssetsReady((a, v) => {
      runtime.reportArenaSwitchProgress(`${a}|${v}`, {
        percent: 80,
        phaseLabel: '正在预热渲染管线…',
        currentFile: `arenas/${a}/field.glb`,
      });
      runtime.notifyArenaVisualReady(a, v);
    });

    try {
      const switchPromiseB = runtime.switchArenaPreview('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium');
      // Immediately on click tick BEFORE rAF fires: 10% overlay is ALREADY emitted, heavy bundle/GPU work has NOT started!
      expect(switchEventsB.some((e) => e && !e.isBlocking && e.percent === 10 && e.phaseLabel === '正在切换赛场 · RMUC 2027 7V7')).toBe(true);
      expect(loadBundlesSpy).not.toHaveBeenCalled();
      expect(rafCallbacks.length).toBe(1);

      // Flush the 1-frame yield so the cached switch completes cleanly on Frame 1
      const tResume = performance.now();
      rafCallbacks.shift()!(tResume);
      await switchPromiseB;
      expect(performance.now() - tResume).toBeLessThan(120);
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      unsubFast();
      unsubProgressB();
    }

    const nonBlockingB = switchEventsB.filter((e): e is AssetLoadProgress => Boolean(e && !e.isBlocking));
    expect(nonBlockingB.some((e) => e.percent === 10 && e.phaseLabel === '正在切换赛场 · RMUC 2027 7V7')).toBe(true);
    expect(nonBlockingB.some((e) => e.percent === 30 && e.phaseLabel === '正在校验本地缓存…')).toBe(true);
    expect(nonBlockingB.some((e) => e.percent === 55 && e.phaseLabel === '正在装配 3D 赛场与材质…')).toBe(true);
    expect(nonBlockingB.some((e) => e.percent === 80 && e.phaseLabel === '正在预热渲染管线…')).toBe(true);
    expect(nonBlockingB.some((e) => e.percent === 100)).toBe(true);
    expect(nonBlockingB.every((e) => e.totalBytes === 0)).toBe(true);
    expect(switchEventsB[switchEventsB.length - 1]).toBeNull();

    // Case C: Venue-only toggle on the SAME arena (7V7 shenzhen_bay_sports_center_gymnasium -> none) stays instant with ZERO overlay popup
    const switchEventsC: Array<AssetLoadProgress | null> = [];
    const unsubProgressC = runtime.subscribeLoadProgress((p) => switchEventsC.push(p));
    const unsubVenue = runtime.subscribeArenaAssetsReady((a, v) => {
      runtime.notifyArenaVisualReady(a, v);
    });
    await runtime.switchArenaPreview('rmuc2027_7v7', 'none');
    unsubVenue();
    unsubProgressC();
    expect(switchEventsC.filter((e) => e !== null)).toHaveLength(0);

    // Case D: In-arena map switch via enterArenaSession (7V7 -> 3V3) emits identical non-blocking milestones
    // and dismisses cleanly right after Frame 1 commits
    const switchEventsD: Array<AssetLoadProgress | null> = [];
    const unsubProgressD = runtime.subscribeLoadProgress((p) => switchEventsD.push(p));
    const unsubSolo = runtime.subscribeArenaAssetsReady((a, v) => {
      runtime.reportArenaSwitchProgress(`${a}|${v}`, {
        percent: 80,
        phaseLabel: '正在预热渲染管线…',
        currentFile: `arenas/${a}/field.glb`,
      });
      runtime.notifyArenaVisualReady(a, v);
    });
    await runtime.enterArenaSession({
      arenaId: 'rmul2027_3v3',
      venueId: 'shenzhen_bay_sports_center_gymnasium',
      profileId: 'wheel_leg',
      robotId: 0,
      team: 'spectator',
      controlSource: 'direct',
    });
    unsubSolo();
    unsubProgressD();

    const nonBlockingD = switchEventsD.filter((e): e is AssetLoadProgress => Boolean(e && !e.isBlocking));
    expect(switchEventsD.some((e) => Boolean(e && e.isBlocking))).toBe(false);
    expect(nonBlockingD.some((e) => e.percent === 10 && e.phaseLabel === '正在切换赛场 · RMUL 2027 3V3')).toBe(true);
    expect(nonBlockingD.some((e) => e.percent === 30 && e.phaseLabel === '正在校验本地缓存…')).toBe(true);
    expect(nonBlockingD.some((e) => e.percent === 55 && e.phaseLabel === '正在装配 3D 赛场与材质…')).toBe(true);
    expect(nonBlockingD.some((e) => e.percent === 80 && e.phaseLabel === '正在预热渲染管线…')).toBe(true);
    expect(nonBlockingD.some((e) => e.percent === 100)).toBe(true);
    expect(switchEventsD[switchEventsD.length - 1]).toBeNull();

    // Case E: Backend engine switch routes cleanly onto unified non-blocking AssetLoadingOverlay
    const switchEventsE: Array<AssetLoadProgress | null> = [];
    const unsubProgressE = runtime.subscribeLoadProgress((p) => switchEventsE.push(p));
    runtime.beginBackendSwitch('rmul2027_3v3', 'shenzhen_bay_sports_center_gymnasium');
    expect(switchEventsE.some((e) => e && !e.isBlocking && e.percent === 15 && e.phaseLabel === '正在切换渲染引擎…')).toBe(true);
    runtime.notifyArenaVisualReady('rmul2027_3v3', 'shenzhen_bay_sports_center_gymnasium');
    await new Promise((r) => setTimeout(r, 35));
    unsubProgressE();
    expect(switchEventsE[switchEventsE.length - 1]).toBeNull();

    await runtime.dispose();
    manager.dispose();
  });

  it('cancels an uncached mid-session arena switch cleanly and reverts store arenaId', async () => {
    const manifest = makeTestManifest();
    const { manager } = makeMockAssetManager(manifest, 120);
    const mockEngine = new LocalEngineClient({ clientKind: 'browser' });
    vi.spyOn(mockEngine, 'probeAndConnect').mockResolvedValue(null);

    const runtime = new SimMasterRuntime({
      assetManager: manager,
      localEngine: mockEngine,
      visualReadyTimeoutMs: 500,
      registerGlobalDiag: false,
    });
    // Mark 7V7 as already rendered and load manifest
    await manager.loadManifest(true);
    runtime.notifyArenaVisualReady('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium');
    useAppStore.getState().setArenaId('rmul2027_3v3');

    const switchPromise = runtime.switchArenaPreview('rmul2027_3v3', 'shenzhen_bay_sports_center_gymnasium');
    await new Promise((r) => setTimeout(r, 25));
    runtime.cancelActiveAssetLoad();
    await switchPromise;

    // Reverted back to previously rendered arena cleanly
    expect(useAppStore.getState().arenaId).toBe('rmuc2027_7v7');

    await runtime.dispose();
    manager.dispose();
  });

  it('hydrates saved arena snapshot synchronously at t = 0 ms on F5 reload into arena (NEVER flashes lab_flat)', async () => {
    const manifest = makeTestManifest();
    const { manager } = makeMockAssetManager(manifest);
    const mockEngine = new LocalEngineClient({ clientKind: 'browser' });
    vi.spyOn(mockEngine, 'probeAndConnect').mockResolvedValue(null);

    await manager.loadBundlesWithDeps(['core', 'arena_rmuc2027_7v7', 'venue_shenzhen_bay_sports_center_gymnasium']);

    // 1. Persisted 7V7 arena session (logged-in Red #3, FPV)
    savePersistedSession({
      schemaVersion: 2,
      appVersion: manifest.appVersion,
      manifestHash: computeManifestHash(manifest),
      savedAtMs: Date.now(),
      screen: 'arena',
      arenaId: 'rmuc2027_7v7',
      venueId: 'shenzhen_bay_sports_center_gymnasium',
      selectedProfileId: 'wheel_leg',
      selectedTeam: 'red',
      selectedRobotId: 3,
      controlSource: 'direct',
      cameraMode: 1,
      hadCompletedInitialLoad: true,
    });

    const hydrated = readHydratedSessionInitials();
    expect(hydrated?.screen).toBe('arena');
    expect(hydrated?.arenaId).toBe('rmuc2027_7v7');
    expect(hydrated?.venueId).toBe('shenzhen_bay_sports_center_gymnasium');
    expect(hydrated?.selectedRobotId).toBe(3);
    expect(hydrated?.cameraMode).toBe(1);

    // Simulate store already hydrated to 'arena' at module boot before SimMasterRuntime constructs
    useAppStore.setState({
      screen: 'arena',
      arenaId: 'rmuc2027_7v7',
      venueId: 'shenzhen_bay_sports_center_gymnasium',
      selectedTeam: 'red',
      selectedRobotId: 3,
      cameraMode: 1,
      matchSnapshot: null,
    });

    const runtime = new SimMasterRuntime({
      assetManager: manager,
      localEngine: mockEngine,
      enableWasmWorker: false,
      visualReadyTimeoutMs: 500,
      registerGlobalDiag: false,
    });

    // Synchronously at t = 0 ms (BEFORE bootstrap() even runs!):
    const t0Snap = runtime.session.getLatestMatchSnapshot();
    const t0Frame = runtime.session.getLatestRenderFrame();
    const t0Progress = runtime.getLastLoadProgress();

    expect(t0Snap.arenaId).toBe('rmuc2027_7v7');
    expect(t0Snap.arenaId).not.toBe('lab_flat');
    expect(t0Snap.redBaseHp).toBeGreaterThan(0);
    expect(t0Snap.redOutpostHp).toBeGreaterThan(0);
    expect(t0Snap.robots.length).toBeGreaterThanOrEqual(10);
    expect(t0Snap.robots.find((r) => r.robotId === 3)?.isOnline).toBe(true);
    expect(t0Frame.arenaId).toBe('rmuc2027_7v7');
    expect(t0Frame.venueId).toBe('shenzhen_bay_sports_center_gymnasium');
    expect(t0Frame.cameraMode).toBe(1);
    expect(useAppStore.getState().matchSnapshot?.arenaId).toBe('rmuc2027_7v7');
    expect(t0Progress).not.toBeNull();
    expect(t0Progress?.isBlocking).toBe(false);

    // Track every store matchSnapshot update across full instant-restore bootstrap -> NEVER lab_flat!
    const observedArenaIds = new Set<string>([t0Snap.arenaId]);
    const unsubStore = useAppStore.subscribe((state) => {
      if (state.matchSnapshot) observedArenaIds.add(state.matchSnapshot.arenaId);
    });
    const progressEvents: Array<AssetLoadProgress | null> = [];
    const unsubProgress = runtime.subscribeLoadProgress((p) => progressEvents.push(p));

    await runtime.bootstrap();
    unsubStore();

    expect(observedArenaIds.has('lab_flat')).toBe(false);
    expect(observedArenaIds.has('rmuc2027_7v7')).toBe(true);
    expect(useAppStore.getState().screen).toBe('arena');
    expect(useAppStore.getState().matchSnapshot?.arenaId).toBe('rmuc2027_7v7');
    expect(runtime.isArenaRestoreSessionPending()).toBe(false);
    expect(progressEvents.some((e) => Boolean(e && e.isBlocking))).toBe(false);

    runtime.notifyArenaVisualReady('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium');
    await new Promise((r) => setTimeout(r, 35));
    unsubProgress();
    expect(progressEvents[progressEvents.length - 1]).toBeNull();
    await runtime.dispose();

    // 2. Persisted 3V3 Spectator & 1V1 sessions also match synchronously at t = 0 ms (never lab_flat)
    for (const [arenaId, team, robotId, cam] of [
      ['rmul2027_3v3', 'spectator', 0, 3],
      ['rmul2027_1v1', 'blue', 103, 2],
    ] as const) {
      savePersistedSession({
        schemaVersion: 2,
        appVersion: manifest.appVersion,
        manifestHash: computeManifestHash(manifest),
        savedAtMs: Date.now(),
        screen: 'arena',
        arenaId,
        venueId: 'none',
        selectedProfileId: 'wheel_leg',
        selectedTeam: team,
        selectedRobotId: robotId,
        controlSource: 'direct',
        cameraMode: cam,
        hadCompletedInitialLoad: true,
      });

      const rt = new SimMasterRuntime({
        assetManager: manager,
        localEngine: mockEngine,
        enableWasmWorker: false,
        registerGlobalDiag: false,
      });
      const snap = rt.session.getLatestMatchSnapshot();
      expect(snap.arenaId).toBe(arenaId);
      expect(snap.arenaId).not.toBe('lab_flat');
      expect(rt.session.getLatestRenderFrame().cameraMode).toBe(cam);
      if (team === 'spectator') {
        expect(snap.robots.every((r) => !r.isOnline)).toBe(true);
      } else {
        expect(snap.robots.find((r) => r.robotId === robotId)?.isOnline).toBe(true);
      }
      await rt.dispose();
    }

    // 3. Incomplete persisted session (hadCompletedInitialLoad=false) does NOT synchronously hydrate 'arena'
    savePersistedSession({
      schemaVersion: 2,
      appVersion: manifest.appVersion,
      manifestHash: computeManifestHash(manifest),
      savedAtMs: Date.now(),
      screen: 'arena',
      arenaId: 'rmuc2027_7v7',
      venueId: 'shenzhen_bay_sports_center_gymnasium',
      selectedProfileId: 'wheel_leg',
      selectedTeam: 'red',
      selectedRobotId: 3,
      controlSource: 'direct',
      cameraMode: 1,
      hadCompletedInitialLoad: false,
    });
    expect(readHydratedSessionInitials()).toBeNull();

    manager.dispose();
  });

  it('pre-seeds non-blocking restore progress for all persisted screens, registers commands before async logger init, and never flickers null during bootstrap', async () => {
    const manifest = makeTestManifest();
    const { manager } = makeMockAssetManager(manifest);
    const mockEngine = new LocalEngineClient({ clientKind: 'browser' });
    vi.spyOn(mockEngine, 'probeAndConnect').mockResolvedValue(null);

    await manager.loadBundlesWithDeps(['core', 'arena_rmuc2027_7v7', 'venue_shenzhen_bay_sports_center_gymnasium']);

    savePersistedSession({
      schemaVersion: 2,
      appVersion: manifest.appVersion,
      manifestHash: computeManifestHash(manifest),
      savedAtMs: Date.now(),
      screen: 'menu',
      arenaId: 'rmuc2027_7v7',
      venueId: 'shenzhen_bay_sports_center_gymnasium',
      selectedProfileId: 'wheel_leg',
      selectedTeam: 'red',
      selectedRobotId: 3,
      controlSource: 'direct',
      cameraMode: 3,
      hadCompletedInitialLoad: true,
    });

    const runtime = new SimMasterRuntime({
      assetManager: manager,
      localEngine: mockEngine,
      enableWasmWorker: false,
      visualReadyTimeoutMs: 500,
      registerGlobalDiag: false,
    });

    // Non-blocking restore progress is pre-seeded at t = 0 even for 'menu' persisted sessions
    expect(runtime.getLastLoadProgress()).not.toBeNull();
    expect(runtime.getLastLoadProgress()?.isBlocking).toBe(false);

    // Delay initLoggerEnvironment to verify commands are registered synchronously BEFORE it resolves
    let releaseLogger!: () => void;
    vi.spyOn(runtime.engineBridge, 'initLoggerEnvironment').mockImplementation(
      () => new Promise<void>((resolve) => { releaseLogger = resolve; }),
    );

    const detachViewport = runtime.attachViewportBootDriver();
    const observed: Array<AssetLoadProgress | null> = [];
    const unsub = runtime.subscribeLoadProgress((p) => observed.push(p));

    const bootPromise = runtime.bootstrap();

    // Before initLoggerEnvironment resolves: commands are ALREADY wired and ZERO null flicker occurred!
    expect(typeof useAppStore.getState().commands.startSoloSession).toBe('function');
    expect(typeof useAppStore.getState().commands.leaveToMenu).toBe('function');
    expect(observed.every((e) => e !== null && !e.isBlocking)).toBe(true);

    releaseLogger();
    await bootPromise;

    // Still zero null flicker while waiting for visual-ready
    expect(observed.every((e) => e !== null && !e.isBlocking)).toBe(true);

    // Notifying visual-ready completes and clears promptly (completeHoldMs = 0, no 180ms hold)
    const tBeforeReady = performance.now();
    runtime.notifyArenaVisualReady('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium');
    await new Promise((r) => setTimeout(r, 40));
    expect(observed[observed.length - 1]).toBeNull();
    expect(performance.now() - tBeforeReady).toBeLessThan(150);

    unsub();
    detachViewport();
    await runtime.dispose();
    manager.dispose();
  });

  it('saves only the verified JOIN inputs and personal view settings, and forgets the room on exit', async () => {
    const player = await identityService.createIdentity('Owner');
    const { manager } = makeMockAssetManager(makeTestManifest());
    const mockEngine = new LocalEngineClient({ clientKind: 'browser' });
    vi.spyOn(mockEngine, 'probeAndConnect').mockResolvedValue(null);
    const runtime = new SimMasterRuntime({
      assetManager: manager, localEngine: mockEngine, network: createRoomBus(), enableWasmWorker: false, registerGlobalDiag: false,
    });
    runtime.subscribeArenaAssetsReady((arena, venue) => runtime.notifyArenaVisualReady(arena, venue));
    try {
      await runtime.bootstrap();
      const st = useAppStore.getState();
      const mp = runtime.multiplayer;
      const roomCode = '986201';
      await mp.hostRoom({
        roomCode, roomName: 'Room Private Name', arenaId: 'rmuc2027_7v7', password: 'secret-match-password',
        venueId: 'shenzhen_bay_sports_center_gymnasium', broadcastInLobby: false, robotId: 3, profileId: 'wheel_leg',
      });
      st.setScreen('arena');
      st.setPlayerSelection({ robotId: 3, team: 'red', profileId: 'wheel_leg' });
      st.setCameraMode(2);
      const pwdHash = passwordHash(roomCode, 'secret-match-password');
      expect(loadPersistedSession()).toMatchObject({
        roomCode, pwdHash, cameraMode: 2, selectedRobotId: 0, selectedTeam: 'spectator',
      });
      mp.setRoomAccess({ allowJoin: false });
      mp.applyLobbyRules({ allowDebugMode: true });
      mp.bumpArenaEpoch(8);
      const raw = window.sessionStorage.getItem(SESSION_STORAGE_KEY)!;
      expect(raw).not.toContain(player.publicPlayerId);
      expect(raw).not.toMatch(/Room Private Name|secret-match-password|slotVehicles|allowJoin|rules|epoch|metaRevision/i);
      expect(window.localStorage.getItem(SESSION_STORAGE_KEY)).toBeNull();
      await mp.leaveRoom();
      expect(loadPersistedSession()?.roomCode).toBeUndefined();
      expect(window.sessionStorage.getItem(SESSION_STORAGE_KEY)).not.toContain(pwdHash);
    } finally {
      await runtime.dispose();
      manager.dispose();
      await identityService.clearIdentityAsync();
    }
  });

  it.each([false, true])('reclaims the verified live seat on reload without issuing another seat request (delayed model %s)', async delayed => {
    const room = await recoveryRoom([], 'reload');
    const manifest = makeTestManifest();
    const { manager } = makeMockAssetManager(manifest);
    const engine = new LocalEngineClient({ clientKind: 'browser' });
    vi.spyOn(engine, 'probeAndConnect').mockResolvedValue(null);
    let runtime: SimMasterRuntime | undefined;
    try {
      const { publicPlayerId } = await identityService.createIdentity('Guest');
      const previous = await room.client('Guest', identityService);
      await previous.joinRoomByCode(room.code, { password: 'reload' });
      expect(previous.selectSeat(103, 0).ok).toBe(true);
      expect(room.host.setMemberAdmin(publicPlayerId, true)).toBe(true);
      await flushBus();
      const resume = previous.getResumeInfo()!;
      await previous.dispose();
      await flushBus();
      await manager.loadBundlesWithDeps(['core', 'arena_rmuc2027_7v7', 'venue_shenzhen_bay_sports_center_gymnasium']);
      savePersistedSession({
        schemaVersion: 2, appVersion: manifest.appVersion, manifestHash: computeManifestHash(manifest),
        savedAtMs: Date.now(), hadCompletedInitialLoad: true, screen: 'arena',
        arenaId: 'rmuc2027_7v7', venueId: 'shenzhen_bay_sports_center_gymnasium', selectedProfileId: 'wheel_leg',
        selectedTeam: 'spectator', selectedRobotId: 0, controlSource: 'direct', cameraMode: 2, ...resume,
      });
      runtime = new SimMasterRuntime({
        assetManager: manager, localEngine: engine, network: room.bus, enableWasmWorker: false, registerGlobalDiag: false,
      });
      const mp = runtime.multiplayer;
      const join = vi.spyOn(mp, 'joinRoomByCode');
      const seat = vi.spyOn(mp, 'selectSeat');
      const attach = runtime.session.setLocalPlayerSeat.bind(runtime.session);
      const loadSeat = vi.spyOn(runtime.session, 'setLocalPlayerSeat');
      let ready!: () => void;
      const model = new Promise<void>(resolve => { ready = resolve; });
      if (delayed) loadSeat.mockImplementation(async (...args) => { await model; return attach(...args); });
      expect(runtime.session.getLocalRobotId()).toBe(0);
      runtime.subscribeArenaAssetsReady((arena, venue) => runtime?.notifyArenaVisualReady(arena, venue));
      await runtime.bootstrap();
      await flushBus();
      expect(join.mock.calls).toEqual([[room.code, { pwdHash: resume.pwdHash }]]);
      await join.mock.results[0].value;
      expect(loadSeat).toHaveBeenCalledOnce();
      ready();
      await loadSeat.mock.results[0].value;
      expect(seat).not.toHaveBeenCalled();
      expect(mp.getSnapshot().members.find(m => m.uid === publicPlayerId)).toMatchObject({ robotId: 103, isAdmin: true });
      expect(useAppStore.getState()).toMatchObject({ selectedRobotId: 103, selectedTeam: 'blue', cameraMode: 2 });
      expect(runtime.session.getLocalRobotId()).toBe(103);
      expect(runtime.session.getCameraStateMachine().currentMode).toBe(2);
      expect(loadPersistedSession()).toMatchObject({ ...resume, selectedRobotId: 0 });
    } finally {
      await runtime?.dispose();
      manager.dispose();
      await room.dispose();
      await identityService.clearIdentityAsync();
    }
  });

  it('uses the build stamp for silent updates and opens the menu after browser restart', async () => {
    // jsdom Blob lacks arrayBuffer(), which is required for payload validation during migration.
    vi.stubGlobal('Blob', NodeBlob);
    const manifest = makeTestManifest();
    const { manager, fetchedUrls } = makeMockAssetManager(manifest);
    const clearCacheSpy = vi.spyOn(manager, 'clearCache');
    const mockEngine = new LocalEngineClient({ clientKind: 'browser' });
    vi.spyOn(mockEngine, 'probeAndConnect').mockResolvedValue(null);

    await manager.loadBundlesWithDeps(['core', 'arena_rmuc2027_7v7', 'venue_shenzhen_bay_sports_center_gymnasium']);
    fetchedUrls.length = 0;
    const field = manifest.files.find(file => file.bundleId === 'arena_rmuc2027_7v7')!;
    field.path = 'arenas/rmuc2027_7v7/models/field.glb';

    saveBuildStamp({
      schemaVersion: 1, appVersion: manifest.appVersion, buildVersion: 'old-build#1',
      manifestHash: computeManifestHash(manifest), savedAtMs: Date.now(),
    });
    window.localStorage.setItem('simmaster.legacy.pref', 'stale');

    // A stamp has no active screen or seat.
    expect(readHydratedSessionInitials()).toBeNull();
    expect(window.localStorage.getItem(SESSION_STORAGE_KEY)).toBeNull();

    const runtime1 = new SimMasterRuntime({
      assetManager: manager,
      localEngine: mockEngine,
      enableWasmWorker: false,
      visualReadyTimeoutMs: 120,
      registerGlobalDiag: false,
      buildVersion: 'new-build#2',
    });
    const unsub1 = runtime1.subscribeArenaAssetsReady((a, v) => {
      runtime1.notifyArenaVisualReady(a, v);
    });
    await runtime1.bootstrap();
    unsub1();

    // Landed cleanly on Main Menu, wiped stale caches silently (NO modal, silent boot decision), and recorded new build stamp
    expect(useAppStore.getState().screen).toBe('menu');
    const decision1 = useAppStore.getState().bootDecision;
    expect(decision1?.mode).toBe('full-reload-updated');
    if (decision1?.mode === 'full-reload-updated') {
      expect(decision1.silent).toBe(true);
    }
    expect(clearCacheSpy).toHaveBeenCalledWith(undefined, { staleOnly: true });
    expect(fetchedUrls).toEqual([]);
    expect((await manager.getCacheSummary()).bundles.find(b => b.bundleId === field.bundleId)?.isComplete).toBe(true);
    expect(window.localStorage.getItem('simmaster.legacy.pref')).toBeNull();
    expect(window.localStorage.getItem(SESSION_STORAGE_KEY)).toBeNull();
    expect(window.localStorage.getItem(BUILD_STAMP_STORAGE_KEY)).toBeTruthy();
    expect(loadBuildStamp()?.buildVersion).toBe('new-build#2');
    await runtime1.dispose();

    // A new browser process loses sessionStorage. Reopening must start at the menu.
    useAppStore.getState().resetStore();
    clearCacheSpy.mockClear();
    saveBuildStamp({
      schemaVersion: 1,
      buildVersion: 'new-build#2',
      appVersion: manifest.appVersion,
      manifestHash: computeManifestHash(manifest),
      savedAtMs: Date.now(),
    });
    savePersistedSession({
      schemaVersion: 2,
      appVersion: manifest.appVersion,
      buildVersion: 'new-build#2',
      manifestHash: computeManifestHash(manifest),
      savedAtMs: Date.now(),
      screen: 'arena',
      arenaId: 'rmuc2027_7v7',
      venueId: 'shenzhen_bay_sports_center_gymnasium',
      selectedProfileId: 'wheel_leg',
      selectedTeam: 'red',
      selectedRobotId: 3,
      controlSource: 'direct',
      cameraMode: 1,
      hadCompletedInitialLoad: true,
    });

    window.sessionStorage.clear();
    const navSpy = vi
      .spyOn(performance, 'getEntriesByType')
      .mockImplementation((type: string) =>
        type === 'navigation' ? ([{ type: 'navigate' }] as unknown as PerformanceEntryList) : [],
      );

    expect(readHydratedSessionInitials()).toBeNull();

    const runtime2 = new SimMasterRuntime({
      assetManager: manager,
      localEngine: mockEngine,
      enableWasmWorker: false,
      visualReadyTimeoutMs: 120,
      registerGlobalDiag: false,
      buildVersion: 'new-build#2',
    });
    const unsub2 = runtime2.subscribeArenaAssetsReady((a, v) => {
      runtime2.notifyArenaVisualReady(a, v);
    });
    await runtime2.bootstrap();
    unsub2();
    navSpy.mockRestore();

    expect(useAppStore.getState().screen).toBe('menu');
    expect(clearCacheSpy).not.toHaveBeenCalled();

    await runtime2.dispose();
    manager.dispose();
  });

  it('Electron Desktop enables localBundledMode automatically, skips IndexedDB copy & blocking Splash on exe upgrade, preserves Ed25519 identity, and never shows cloud/download labels', async () => {
    const manifest = makeTestManifest();
    const createdId = await identityService.createIdentity('DesktopPilot');
    const savedRawIdentity = window.localStorage.getItem(IDENTITY_STORAGE_KEY);
    expect(savedRawIdentity).toBeTruthy();

    // Simulate upgrading packaged SimMaster.exe sharing %APPDATA%\SimMaster localStorage
    saveBuildStamp({
      schemaVersion: 1,
      buildVersion: 'desktop-v0.1.0-old',
      appVersion: '0.1.0',
      manifestHash: 'mf2-old-hash',
      savedAtMs: Date.now() - 60_000,
    });
    window.localStorage.setItem('simmaster.stale.desktop.pref', 'old');

    const idbOpenSpy = vi.fn(() => {
      throw new Error('Electron localBundledMode must not open IndexedDB');
    });
    const fakeIdb = { open: idbOpenSpy, deleteDatabase: vi.fn() } as unknown as IDBFactory;

    const fetchedAssetBlobs: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === './assets/manifest.json') {
        return new Response(JSON.stringify(manifest), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      fetchedAssetBlobs.push(url);
      return new Response('local-file-bytes', { status: 200 });
    });

    const manager = new AssetManager({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      indexedDB: fakeIdb,
    });
    const electronShell = new PlatformShellAdapter(
      () => ({ isElectron: true, platform: 'win32' }) as never,
    );
    const mockEngine = new LocalEngineClient({ clientKind: 'electron' });
    vi.spyOn(mockEngine, 'probeAndConnect').mockResolvedValue(null);

    const runtime = new SimMasterRuntime({
      assetManager: manager,
      localEngine: mockEngine,
      platformShell: electronShell,
      enableWasmWorker: false,
      visualReadyTimeoutMs: 500,
      registerGlobalDiag: false,
      buildVersion: 'desktop-v0.13.1-new',
    });

    // Automatically switched AssetManager into localBundledMode!
    expect(manager.isLocalBundledMode()).toBe(true);

    const events: Array<AssetLoadProgress | null> = [];
    const unsubProgress = runtime.subscribeLoadProgress((p) => events.push(p));
    const unsubReady = runtime.subscribeArenaAssetsReady((a, v) => {
      runtime.notifyArenaVisualReady(a, v);
    });

    await runtime.bootstrap();
    await new Promise((r) => setTimeout(r, 30));

    // 1) Stale non-identity storage wiped, Ed25519 identity & UID preserved 100%!
    expect(window.localStorage.getItem('simmaster.stale.desktop.pref')).toBeNull();
    expect(window.localStorage.getItem(IDENTITY_STORAGE_KEY)).toBe(savedRawIdentity);
    expect(identityService.getIdentity()?.publicPlayerId).toBe(createdId.publicPlayerId);
    expect(loadBuildStamp()?.buildVersion).toBe('desktop-v0.13.1-new');

    // 2) ZERO blocking Splash events, ZERO asset blob downloads, ZERO IndexedDB opens!
    expect(events.some((e) => Boolean(e && e.isBlocking))).toBe(false);
    expect(fetchedAssetBlobs).toHaveLength(0);
    expect(idbOpenSpy).not.toHaveBeenCalled();

    // 3) Phase labels use local wording and NEVER mention 云端资源 or 正在下载赛场资源!
    const nonNullEvents = events.filter((e): e is AssetLoadProgress => e !== null);
    expect(nonNullEvents.some((e) => e.phaseLabel.includes('正在加载本地赛场资源 · RMUC 2027 7V7'))).toBe(true);
    expect(nonNullEvents.some((e) => e.phaseLabel.includes('云端资源'))).toBe(false);
    expect(nonNullEvents.some((e) => e.phaseLabel.includes('正在下载赛场资源'))).toBe(false);

    // 4) Direct local ./assets/ resolution without blob duplication
    expect(await runtime.resolveAssetUrl('arenas/rmuc2027_7v7/field.glb')).toBe(
      './assets/arenas/rmuc2027_7v7/field.glb',
    );

    // 5) Mid-session arena switch also never says 正在下载赛场资源 or copies blobs to IDB
    const switchEvents: Array<AssetLoadProgress | null> = [];
    const unsubSwitch = runtime.subscribeLoadProgress((p) => switchEvents.push(p));
    await runtime.switchArenaPreview('rmul2027_3v3', 'shenzhen_bay_sports_center_gymnasium');
    unsubSwitch();

    const switchNonNull = switchEvents.filter((e): e is AssetLoadProgress => e !== null);
    expect(switchNonNull.some((e) => e.phaseLabel.includes('正在下载赛场资源'))).toBe(false);
    expect(switchNonNull.some((e) => e.phaseLabel.includes('云端资源'))).toBe(false);
    expect(fetchedAssetBlobs).toHaveLength(0);
    expect(idbOpenSpy).not.toHaveBeenCalled();

    unsubReady();
    unsubProgress();
    await runtime.dispose();
    manager.dispose();
  });

  it('uses the slim non-blocking bottom bar (never popping full-screen Splash) on fresh tab reopen when cache is warm and version unchanged, while showing Splash at Frame 0 on true cold visit or version update', async () => {
    const manifest = makeTestManifest();
    const { manager } = makeMockAssetManager(manifest);
    const mockEngine = new LocalEngineClient({ clientKind: 'browser' });
    vi.spyOn(mockEngine, 'probeAndConnect').mockResolvedValue(null);

    // Pre-cache all default startup bundles (core + shared_arena_textures + arena_rmuc2027_7v7 + venue_shenzhen_bay_sports_center_gymnasium)
    await manager.loadBundlesWithDeps(['core', 'arena_rmuc2027_7v7', 'venue_shenzhen_bay_sports_center_gymnasium']);

    // Simulate closing the tab (sessionStorage cleared) while keeping localStorage buildStamp for the same version
    window.sessionStorage.clear();
    saveBuildStamp({
      schemaVersion: 1,
      buildVersion: 'v0.1.0-same',
      appVersion: manifest.appVersion,
      manifestHash: computeManifestHash(manifest),
      savedAtMs: Date.now(),
    });

    const warmRuntime = new SimMasterRuntime({
      assetManager: manager,
      localEngine: mockEngine,
      visualReadyTimeoutMs: 500,
      registerGlobalDiag: false,
      buildVersion: 'v0.1.0-same',
    });

    // Frame 0 synchronously skips blocking Splash on warm-cache same-version reopen!
    expect(warmRuntime.getInitialBlockingSplashProgress()).toBeNull();

    const warmEvents: Array<AssetLoadProgress | null> = [];
    const unsubWarm = warmRuntime.subscribeLoadProgress((p) => warmEvents.push(p));
    await warmRuntime.bootstrap();
    unsubWarm();

    expect(useAppStore.getState().bootDecision?.skipSplash).toBe(true);
    expect(warmEvents.some((e) => Boolean(e && e.isBlocking))).toBe(false);
    expect(warmEvents.some((e) => Boolean(e && !e.isBlocking))).toBe(true);
    // The uncached 3V3 bundle is unrelated to the ready menu scene.
    expect(warmEvents.at(-1)).toMatchObject({ cachedFileCount: 4, totalFileCount: 4 });
    warmRuntime.notifyArenaVisualReady('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium');
    await new Promise((r) => setTimeout(r, 25));
    expect(warmRuntime.getLastLoadProgress()).toBeNull();

    // Conversely, on a new version update or true first-ever visit, Frame 0 synchronously returns blocking Splash
    const updateRuntime = new SimMasterRuntime({
      assetManager: manager,
      localEngine: mockEngine,
      visualReadyTimeoutMs: 500,
      registerGlobalDiag: false,
      buildVersion: 'v0.1.0-next',
    });
    const frame0Update = updateRuntime.getInitialBlockingSplashProgress();
    expect(frame0Update).not.toBeNull();
    expect(frame0Update?.isBlocking).toBe(true);
    expect(frame0Update?.phaseLabel).toContain('新版本');

    window.localStorage.clear();
    const coldRuntime = new SimMasterRuntime({
      assetManager: manager,
      localEngine: mockEngine,
      visualReadyTimeoutMs: 500,
      registerGlobalDiag: false,
      buildVersion: 'v0.1.0-next',
    });
    const frame0Cold = coldRuntime.getInitialBlockingSplashProgress();
    expect(frame0Cold).not.toBeNull();
    expect(frame0Cold?.isBlocking).toBe(true);

    await warmRuntime.dispose();
    await updateRuntime.dispose();
    await coldRuntime.dispose();
    manager.dispose();
  });
});

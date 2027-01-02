// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RENDER_QUALITY, type IRenderBackend, type RenderQualityConfig } from '@/contracts';
import { offlineLogger } from '@/logging';
import { useAppStore } from '@/store';
import { patchUserPreferences, readUserPreferences } from '@/app/UserPreferencesStore';
import { ViewportSurfaces } from '@/ui/arena/ViewportSurfaces';
import { RenderQualityTransition } from '../RenderQualityTransition';
import { ViewportHandoff } from '../ViewportHandoff';
import { ArenaTransitions } from '../loading/ArenaTransitions';
import { LoadProgress } from '../loading/LoadProgress';
import { ViewportReadiness } from '../loading/ViewportReadiness';
import type { SimMasterRuntime } from '../../SimMasterRuntime';

const high: RenderQualityConfig = { ...DEFAULT_RENDER_QUALITY, preset: 'high', msaa: true, renderScale: 1 };
const ultra: RenderQualityConfig = { ...high, preset: 'ultra', renderScale: 1.25 };

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('RenderQualityTransition error recovery (#91)', () => {
  it('clears pending state, aborts signal, resets progress to null before fail, and allows immediate retry', async () => {
    const progress = vi.fn();
    const fail = vi.fn();
    const setQuality = vi.fn();
    const prepareQuality = vi
      .fn<(q: RenderQualityConfig, signal: AbortSignal) => Promise<void>>()
      .mockRejectedValueOnce(new Error('WebGPU pipeline creation failed'))
      .mockResolvedValueOnce(undefined);
    const transition = new RenderQualityTransition(
      { setQuality, prepareQuality } as unknown as IRenderBackend,
      high,
      progress,
      fail,
    );

    transition.request(ultra);
    await vi.advanceTimersByTimeAsync(150);

    // Progress MUST clear to null (never stuck at 45%) and fail() MUST receive the error.
    expect(progress.mock.calls.map(c => c[0])).toEqual([10, 45, null]);
    expect(fail).toHaveBeenCalledTimes(1);
    expect(prepareQuality.mock.calls[0][1].aborted).toBe(true);

    // Pending was cleared on error so retrying the exact same preset succeeds cleanly.
    transition.request(ultra);
    await vi.advanceTimersByTimeAsync(150);
    expect(prepareQuality).toHaveBeenCalledTimes(2);
    expect(transition.beforeDraw(ultra)).toBe(ultra);
    expect(setQuality).toHaveBeenCalledExactlyOnceWith(ultra);
    expect(progress.mock.lastCall).toEqual([null]);
  });
});

describe('ViewportHandoff fallback preference isolation (#91)', () => {
  it('does not overwrite persisted activeRenderBackendId when falling back from WebGPU to WebGL2', async () => {
    patchUserPreferences({ activeRenderBackendId: 'three-webgpu' });
    useAppStore.setState({
      activeRenderBackendId: 'three-webgpu',
      arenaId: 'rmuc2027_7v7',
      venueId: 'shenzhen_bay_sports_center_gymnasium',
      renderQuality: high,
    });

    let created = 0;
    const factory = vi.fn((id: string) => {
      created += 1;
      const isFailingWebGpu = id === 'three-webgpu' && created === 1;
      const backend: Partial<IRenderBackend> = {
        id: id as IRenderBackend['id'],
        init: vi.fn(async () => {
          if (isFailingWebGpu) throw new Error('WebGPU adapter unavailable');
        }),
        loadArena: vi.fn(async () => {}),
        ensureRobotModel: vi.fn(async () => {}),
        resize: vi.fn(),
        setQuality: vi.fn(),
        render: vi.fn(),
        hasPresentedFrame: vi.fn(() => true),
        onDeviceLost: vi.fn(() => () => {}),
        getStats: vi.fn(() => ({
          backendId: id as IRenderBackend['id'],
          backendBadge: id,
          gpuName: 'mock',
          fps: 60,
          frameTimeMs: 16.6,
          drawCalls: 1,
          triangles: 10,
          activeArenaId: 'rmuc2027_7v7',
        })),
        dispose: vi.fn(),
      };
      return backend as IRenderBackend;
    });

    const runtime = {
      waitForBootAssetsReady: vi.fn(async () => {}),
      waitForArenaAssets: vi.fn(async () => true),
      reportRestoreProgress: vi.fn(),
      getAssetManager: vi.fn(() => ({ getManifest: () => null })),
      notifyArenaVisualReady: vi.fn(),
      notifyArenaVisualFailure: vi.fn(),
    } as unknown as SimMasterRuntime;

    const canvas = document.createElement('canvas');
    const handoff = new ViewportHandoff(runtime, factory, {
      layers: {
        create: () => canvas,
        reveal: vi.fn(),
        discard: vi.fn(),
      },
      activate: vi.fn(),
      invalidate: vi.fn(),
      stalled: vi.fn(),
      presented: vi.fn(),
      modelFailure: vi.fn(),
    });

    handoff.request('three-webgpu');
    await vi.advanceTimersByTimeAsync(10);

    // Runtime store fell back to WebGL2, while persisted preference stays 'three-webgpu'.
    expect(useAppStore.getState().activeRenderBackendId).toBe('three-webgl2');
    expect(readUserPreferences().activeRenderBackendId).toBe('three-webgpu');
    handoff.dispose();
  });
});

describe('ArenaTransitions superseded arena switch (#91)', () => {
  it('suppresses false ERROR [ARENA] logs and error toasts when enterArena is superseded', async () => {
    const errorLogSpy = vi.spyOn(offlineLogger, 'error');
    const pushToast = vi.fn();
    useAppStore.setState({ pushToast } as Partial<ReturnType<typeof useAppStore.getState>>);

    let rejectFirstStart!: (err: Error) => void;
    let startCalls = 0;
    const startArena = vi.fn(async () => {
      startCalls += 1;
      if (startCalls === 1) {
        return new Promise<void>((_, reject) => {
          rejectFirstStart = reject;
        });
      }
    });

    const lifecycle = new AbortController();
    const viewport = new ViewportReadiness(500);
    const progress = new LoadProgress(viewport, lifecycle.signal, null);
    const transitions = new ArenaTransitions(
      {
        session: {
          startArena,
          setCameraMode: vi.fn(),
          setRenderQuality: vi.fn(),
          getLatestMatchSnapshot: vi.fn(() => null as never),
          getPerformanceStats: vi.fn(() => null as never),
        },
        assets: {
          cancelActiveLoad: vi.fn(),
          getManifest: vi.fn(() => null),
          prefetchStage3Audio: vi.fn(async () => null),
          getCacheSummary: vi.fn(async () => ({
            totalCachedBytes: 0,
            totalCachedFiles: 0,
            bundles: [],
          }) as never),
          loadBundlesWithDeps: vi.fn(async () => ({
            bundleIds: [],
            totalFileCount: 0,
            cachedFileCount: 0,
            updatedFileCount: 0,
            totalBytes: 0,
            loadedBytes: 0,
            skippedCount: 0,
            cancelled: false,
          }) as never),
        },
        localEngine: {
          isConnected: vi.fn(() => false),
          getControlLease: vi.fn(() => ({ isSelfActiveController: false }) as never),
          prepareAssets: vi.fn(async () => {}),
        },
        multiplayer: {
          getSelfPeerId: vi.fn(() => ''),
          getSnapshot: vi.fn(() => ({ roomCode: null, status: 'idle', connectionNotice: null }) as never),
          getArenaEpoch: vi.fn(() => 0),
          leaveRoom: vi.fn(async () => {}),
        },
        shell: { isElectron: () => false },
        lifetime: lifecycle.signal,
        customProfiles: () => new Set<string>(),
        onEntered: vi.fn(),
      },
      viewport,
      progress,
    );

    const first = transitions.enterArenaSession({
      arenaId: 'rmuc2027_7v7',
      venueId: 'shenzhen_bay_sports_center_gymnasium',
      team: 'red',
      profileId: 'wheel_leg',
      robotId: 3,
      controlSource: 'direct',
      initialCameraMode: 2,
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(typeof rejectFirstStart).toBe('function');

    // Supersede with a rapid switch to lab_flat before first completes.
    const second = transitions.enterArenaSession({
      arenaId: 'lab_flat',
      venueId: 'shenzhen_bay_sports_center_gymnasium',
      team: 'red',
      profileId: 'wheel_leg',
      robotId: 3,
      controlSource: 'direct',
      initialCameraMode: 2,
    });
    viewport.notifyArenaVisualReady('lab_flat', 'shenzhen_bay_sports_center_gymnasium');
    rejectFirstStart(new Error('session interrupted after supersede'));
    await vi.advanceTimersByTimeAsync(50);
    await Promise.all([first, second]);

    expect(errorLogSpy).not.toHaveBeenCalled();
    expect(pushToast).not.toHaveBeenCalledWith('error', expect.anything(), expect.anything(), expect.anything());
    viewport.dispose();
    lifecycle.abort();
  });
});

describe('ViewportSurfaces zero-dimension guard (#91)', () => {
  it('ignores zero-width or zero-height canvases in remember() without creating NaN backup sizes', () => {
    const host = document.createElement('div');
    const freeze = document.createElement('canvas');
    const surfaces = new ViewportSurfaces(host, freeze, vi.fn(), vi.fn(() => false));
    const zeroCanvas = document.createElement('canvas');
    zeroCanvas.width = 0;
    zeroCanvas.height = 0;

    expect(() => surfaces.remember(zeroCanvas)).not.toThrow();
    surfaces.markReady(false);
    expect(Number.isNaN(freeze.height)).toBe(false);
  });
});

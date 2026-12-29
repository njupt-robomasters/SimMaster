// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AssetManager } from '@/assets';
import { AUDIO_TRACKS, audioManager } from '@/audio';
import type { AssetManifest, IRenderBackend } from '@/contracts';
import { InputAdapter } from '@/input';
import { useAppStore } from '@/store';
import { ArenaViewportController } from '../ArenaViewportController';
import { SimMasterRuntime } from '../SimMasterRuntime';

// Exercise the published dependency graph with small, integrity-checked payloads.
function makeAssets() {
  const manifest: AssetManifest = JSON.parse(readFileSync(resolve(__dirname, '../../../../assets/manifest.json'), 'utf8'));
  const body = new Uint8Array([42]);
  const sha256 = createHash('sha256').update(body).digest('hex');
  for (const file of manifest.files) Object.assign(file, { sizeBytes: 1, sha256 });
  for (const bundle of Object.values(manifest.bundles)) bundle.totalBytes = bundle.fileCount;
  manifest.totalBytes = manifest.files.length;
  const requests: string[] = [];
  const assets = new AssetManager({
    forceMemory: true,
    fetchImpl: async (url) => {
      const path = String(url).split('?')[0].replace('./assets/', '');
      if (path === 'manifest.json') return Response.json(manifest);
      requests.push(path);
      return new Response(body);
    },
  });
  return { assets, requests, manifest };
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  useAppStore.getState().resetStore();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('loads only menu music at launch and queues match music for idle time after arena entry', async () => {
  const { assets, requests, manifest } = makeAssets();
  const runtime = new SimMasterRuntime({ assetManager: assets, enableWasmWorker: false, registerGlobalDiag: false });
  const startedWithManifest: boolean[] = [];
  vi.spyOn(audioManager, 'playBgm').mockImplementation(async (track) => {
    startedWithManifest.push(Boolean(assets.getManifest()));
    return Boolean(await assets.getBlob(AUDIO_TRACKS[track].path));
  });
  const prefetch = vi.spyOn(assets, 'prefetchStage3Audio');
  const idle: Array<() => void> = [];
  vi.stubGlobal('requestIdleCallback', (callback: () => void) => idle.push(callback));
  vi.spyOn(runtime.multiplayer, 'startLobbyDiscovery').mockResolvedValue();
  runtime.subscribeArenaAssetsReady((a, v) => runtime.notifyArenaVisualReady(a, v));
  try {
    await runtime.bootstrap();
    await vi.waitFor(() => expect(requests).toContain(AUDIO_TRACKS.robot_heart.path));
    expect(startedWithManifest).toEqual([true]);
    expect(prefetch).not.toHaveBeenCalled();
    expect(requests.filter((p) => /^(audio|robots)\//.test(p))).toEqual([AUDIO_TRACKS.robot_heart.path]);
    const { arenaId, venueId, selectedProfileId: profileId } = useAppStore.getState();
    await runtime.handleStartSolo({ arenaId, venueId, profileId, robotId: 3, team: 'red', controlSource: 'direct' });
    expect(useAppStore.getState().screen).toBe('arena');
    expect(requests.filter((p) => p.startsWith('robots/') && p.endsWith('.glb'))).toEqual([
      `robots/${profileId}/model/robot.glb`,
    ]);
    expect(requests.some((p) => p.endsWith('.elf'))).toBe(false);
    const combat = manifest.files.filter((f) => f.bundleId === 'audio_sfx_combat').map((f) => f.path);
    expect(requests).toEqual(expect.arrayContaining(combat));
    expect(prefetch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ deferToIdle: true }));
    expect(requests).not.toContain(AUDIO_TRACKS.prep_3min.path);
    expect(requests).not.toContain(AUDIO_TRACKS.match_loop.path);
    const start = requests.length;
    idle.forEach((run) => run());
    await prefetch.mock.results[0].value;
    expect(requests.slice(start).sort()).toEqual([AUDIO_TRACKS.match_loop.path, AUDIO_TRACKS.prep_3min.path]);
  } finally {
    await runtime.dispose();
    assets.dispose();
  }
});

it('never prewarms the robot catalog in the menu and loads only the selection on setup and arena screens', async () => {
  vi.useFakeTimers();
  const runtime = new SimMasterRuntime({ enableWasmWorker: false, registerGlobalDiag: false });
  const ensureRobotModel = vi.fn(async () => {});
  const backend: IRenderBackend = {
    id: 'three-webgl2',
    init: async () => {}, loadArena: async () => {}, ensureRobotModel,
    getStats: () => useAppStore.getState().renderStats,
    getIndustrialCameraSource: () => null, resize() {}, setQuality() {}, render() {}, dispose() {},
  };
  const controller = new ArenaViewportController({}, { runtime, backendFactory: () => backend });
  try {
    controller.mount(document.createElement('canvas'), 'three-webgl2', new InputAdapter());
    await vi.advanceTimersByTimeAsync(500);
    expect(runtime.getActiveVisualReadyKey()).toBeTruthy();
    expect(ensureRobotModel).not.toHaveBeenCalled();
    controller.ensureSelectedRobotModel('menu', 'unselected');
    controller.ensureSelectedRobotModel('lobby', 'unselected');
    controller.ensureSelectedRobotModel('solo-setup', 'preview');
    controller.ensureSelectedRobotModel('arena', 'selected');
    expect(ensureRobotModel.mock.calls).toEqual([
      ['preview', expect.any(Function)],
      ['selected', expect.any(Function)],
    ]);
  } finally {
    controller.dispose();
    await runtime.dispose();
  }
});

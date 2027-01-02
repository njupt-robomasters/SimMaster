// @vitest-environment jsdom
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AssetManager } from '@/assets';
import { AUDIO_TRACKS, audioManager } from '@/audio';
import type { AssetLoadProgress, AssetManifest, IRenderBackend } from '@/contracts';
import { InputAdapter } from '@/input';
import { useAppStore } from '@/store';
import { ArenaViewportController } from '../ArenaViewportController';
import { SimMasterRuntime } from '../SimMasterRuntime';

// Exercise the published dependency graph with small, integrity-checked payloads.
function makeAssets(onFetch?: (path: string) => Promise<void>) {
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
      await onFetch?.(path);
      return new Response(body);
    },
  });
  return { assets, requests, manifest };
}

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue();
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  localStorage.clear();
  sessionStorage.clear();
  useAppStore.getState().resetStore();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('lets a native menu switch reach the viewport only after its asset root is active', async () => {
  const { assets } = makeAssets();
  const runtime = new SimMasterRuntime({ assetManager: assets, enableWasmWorker: false, registerGlobalDiag: false });
  vi.spyOn(runtime.multiplayer, 'startLobbyDiscovery').mockResolvedValue();
  const ready = vi.fn(runtime.notifyArenaVisualReady.bind(runtime));
  runtime.subscribeArenaAssetsReady(ready);
  let release!: () => void;
  const published = new Promise<void>(resolve => { release = resolve; });
  try {
    await runtime.bootstrap();
    ready.mockClear();
    const engine = runtime.localEngine;
    vi.spyOn(engine, 'isConnected').mockReturnValue(true);
    vi.spyOn(engine, 'getControlLease').mockReturnValue({ ...engine.getControlLease(), isSelfActiveController: true });
    const prepare = vi.spyOn(engine, 'prepareAssets').mockReturnValue(published);
    useAppStore.setState({ activeRenderBackendId: 'render-shm', arenaId: 'rmul2027_3v3' });
    const preview = runtime.switchArenaPreview('rmul2027_3v3', 'shenzhen_bay_sports_center_gymnasium');
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
    expect(ready).not.toHaveBeenCalled();
    release();
    await preview;
    expect(ready).toHaveBeenCalledExactlyOnceWith('rmul2027_3v3', 'shenzhen_bay_sports_center_gymnasium');
  } finally {
    release();
    await runtime.dispose();
  }
});

it('publishes the selected vehicle before entering the unchanged native home scene', async () => {
  const { assets, requests } = makeAssets();
  const runtime = new SimMasterRuntime({ assetManager: assets, enableWasmWorker: false, registerGlobalDiag: false });
  vi.spyOn(runtime.multiplayer, 'startLobbyDiscovery').mockResolvedValue();
  runtime.subscribeArenaAssetsReady((a, v) => runtime.notifyArenaVisualReady(a, v));
  let release!: () => void;
  const published = new Promise<void>(resolve => { release = resolve; });
  try {
    await runtime.bootstrap();
    const { arenaId, venueId, selectedProfileId: profileId } = useAppStore.getState();
    expect(requests.some(p => p.startsWith('robots/') && !p.startsWith('robots/shared/'))).toBe(false);
    const engine = runtime.localEngine;
    vi.spyOn(engine, 'isConnected').mockReturnValue(true);
    vi.spyOn(engine, 'getControlLease').mockReturnValue({ ...engine.getControlLease(), isSelfActiveController: true });
    const prepare = vi.spyOn(engine, 'prepareAssets').mockReturnValue(published);
    const start = vi.spyOn(runtime.session, 'startArena');
    useAppStore.setState({ activeRenderBackendId: 'render-shm' });
    const entering = runtime.enterArenaSession({ arenaId, venueId, profileId, robotId: 3, team: 'red', controlSource: 'direct' });
    await vi.waitFor(() => expect(prepare).toHaveBeenCalledOnce());
    expect(start).not.toHaveBeenCalled();
    expect(useAppStore.getState().screen).not.toBe('arena');
    release();
    await entering;
    expect(start).toHaveBeenCalledOnce();
    expect(useAppStore.getState().screen).toBe('arena');
  } finally {
    release();
    await runtime.dispose();
  }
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
    expect(
      requests.filter((p) => /^(audio|robots)\//.test(p) && !p.startsWith('robots/shared/')),
    ).toEqual([AUDIO_TRACKS.robot_heart.path]);
    const { arenaId, venueId, selectedProfileId: profileId } = useAppStore.getState();
    const progress: Array<AssetLoadProgress | null> = [];
    const unsubscribe = runtime.subscribeLoadProgress(p => progress.push(p));
    await useAppStore.getState().commands.getMinimapUrl!(arenaId);
    const firstEntryRequest = requests.length;
    await runtime.enterArenaSession({ arenaId, venueId, profileId, robotId: 3, team: 'red', controlSource: 'direct' });
    unsubscribe();
    expect(requests.filter(p => p === `arenas/${arenaId}/minimap.png`)).toHaveLength(1);
    expect(requests.slice(firstEntryRequest).filter(p => p.startsWith('arenas/') || p.startsWith('environments/'))).toEqual([]);
    expect(progress[0]).toBeNull();
    expect(progress.at(-1)).toBeNull();
    const active = progress.slice(1, -1);
    expect(active.length).toBeGreaterThan(0);
    expect(active.every(p => p && /准备比赛资源|Preparing match assets/.test(p.phaseLabel))).toBe(true);
    expect(active.at(-1)?.canCancel).toBe(false);
    expect(useAppStore.getState().screen).toBe('arena');
    expect(
      requests.filter((p) => p.startsWith('robots/') && !p.startsWith('robots/shared/') && p.endsWith('.glb')),
    ).toEqual([
      `robots/${profileId}/model/robot.glb`,
    ]);
    expect(
      requests.some(
        (p) =>
          p.endsWith('.elf') ||
          p.includes('/local/ecu.json') ||
          p.includes('/local/drivers/') ||
          (p.includes('/local/') && p !== `robots/${profileId}/local/controller.js`),
      ),
    ).toBe(false);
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

function latch() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { promise, open };
}

const three = {
  arenaId: 'rmul2027_3v3', venueId: 'shenzhen_bay_sports_center_gymnasium', profileId: 'wheel_leg',
  robotId: 0, team: 'spectator', controlSource: 'direct',
} as const;

it('keeps progress continuous when the host changes the map during robot download', async () => {
  const downloading = latch(), downloaded = latch();
  const { assets, requests } = makeAssets(async path => {
    if (path.startsWith('robots/') && !path.startsWith('robots/shared/') && path.endsWith('.glb')) { downloading.open(); await downloaded.promise; }
  });
  const runtime = new SimMasterRuntime({ assetManager: assets, enableWasmWorker: false, registerGlobalDiag: false });
  const mp = runtime.multiplayer;
  vi.spyOn(mp, 'startLobbyDiscovery').mockResolvedValue();
  vi.spyOn(audioManager, 'playBgm').mockResolvedValue(true);
  runtime.subscribeArenaAssetsReady((arena, venue) => runtime.notifyArenaVisualReady(arena, venue));
  try {
    await runtime.bootstrap();
    const state = useAppStore.getState();
    state.setScreen('lobby');
    const room = { ...mp.getSnapshot(), roomCode: '993412', status: 'connected' as const,
      arenaId: state.arenaId, venueId: state.venueId };
    const snapshot = vi.spyOn(mp, 'getSnapshot').mockReturnValue(room);
    const progress: Array<number | undefined> = [];
    const unsubscribe = runtime.subscribeLoadProgress(p => progress.push(p?.percent));
    const entry = runtime.enterArenaSession({ ...three, arenaId: room.arenaId, joiningRoomCode: room.roomCode });
    await downloading.promise;
    snapshot.mockReturnValue({ ...room, arenaId: three.arenaId, format: '3V3' });
    downloaded.open();
    await entry;
    unsubscribe();
    expect(useAppStore.getState().arenaId).toBe(three.arenaId);
    expect(
      requests.filter(p => p.startsWith('robots/') && !p.startsWith('robots/shared/') && p.endsWith('.glb')),
    ).toHaveLength(1);
    const active = progress.slice(1, -1);
    expect(active).not.toContain(undefined);
    expect(active).toEqual([...active].sort((a, b) => a! - b!));
  } finally {
    downloaded.open();
    await runtime.dispose();
    assets.dispose();
  }
});

it('joins an in-flight menu preview, keeping one bar until robot decoding and the scene are ready', async () => {
  const downloading = latch(), downloaded = latch(), decoding = latch(), decoded = latch();
  const field = `arenas/${three.arenaId}/field.glb`;
  const { assets, requests } = makeAssets(async path => {
    if (path === field) { downloading.open(); await downloaded.promise; }
  });
  const runtime = new SimMasterRuntime({ assetManager: assets, enableWasmWorker: false, registerGlobalDiag: false });
  vi.spyOn(runtime.multiplayer, 'startLobbyDiscovery').mockResolvedValue();
  vi.spyOn(audioManager, 'playBgm').mockResolvedValue(true);
  const scenes: string[] = [];
  runtime.subscribeArenaAssetsReady((arena, venue) => {
    scenes.push(arena);
    runtime.reportArenaSwitchProgress(`${arena}|${venue}`, { percent: 96 });
    runtime.notifyArenaVisualReady(arena, venue);
  }, async () => {
    decoding.open();
    await decoded.promise;
  });
  try {
    await runtime.bootstrap();
    const progress: Array<AssetLoadProgress | null> = [];
    const unsubscribe = runtime.subscribeLoadProgress(p => progress.push(p));
    const state = useAppStore.getState();
    state.setArenaId(three.arenaId);
    const preview = state.commands.previewArena!(three.arenaId, three.venueId);
    await downloading.promise;
    state.setScreen('solo-setup');
    const entry = runtime.enterArenaSession(three);
    downloaded.open();
    await decoding.promise;
    expect(useAppStore.getState().screen).toBe('solo-setup');
    const token = runtime.beginTransientTaskProgress('unrelated model');
    runtime.updateTransientTaskProgress(90, 'unrelated model', '', token);
    runtime.endTransientTaskProgress(token);
    decoded.open();
    await Promise.all([preview, entry]);
    unsubscribe();
    expect(useAppStore.getState().screen).toBe('arena');
    expect(scenes.filter(a => a === three.arenaId)).toHaveLength(1);
    expect(requests.filter(p => p === field)).toHaveLength(1);
    expect(progress.at(-1)).toBeNull();
    const active = progress.slice(1, -1);
    expect(active.every(p => p && p.phaseLabel !== 'unrelated model')).toBe(true);
    const model = active.filter(p => p?.totalBytes && p.currentFile.startsWith('robots/'));
    expect(model.length).toBeGreaterThan(1);
    expect(model[0]!.percent).toBeLessThan(80);
    expect(model.at(-1)!.percent).toBeGreaterThan(model[0]!.percent);
    expect(model.every(p => p!.canCancel)).toBe(true);
    const values = active.map(p => p!.percent);
    expect(values.at(-1)).toBe(100);
    expect(values).toEqual([...values].sort((a, b) => a - b));
  } finally {
    downloaded.open(); decoded.open();
    await runtime.dispose();
    assets.dispose();
  }
});

it.each(['back', 'cancel', 'reselect'])('discards obsolete downloads on %s and lets the next entry succeed', async action => {
  const downloading = latch(), downloaded = latch();
  const { assets } = makeAssets(async path => {
    if (path === `arenas/${three.arenaId}/field.glb`) { downloading.open(); await downloaded.promise; }
  });
  const runtime = new SimMasterRuntime({ assetManager: assets, enableWasmWorker: false, registerGlobalDiag: false });
  vi.spyOn(runtime.multiplayer, 'startLobbyDiscovery').mockResolvedValue();
  vi.spyOn(audioManager, 'playBgm').mockResolvedValue(true);
  runtime.subscribeArenaAssetsReady((arena, venue) => runtime.notifyArenaVisualReady(arena, venue));
  try {
    await runtime.bootstrap();
    const state = useAppStore.getState();
    if (action === 'reselect') state.setArenaId(three.arenaId);
    else state.setScreen('solo-setup');
    const first = action === 'reselect'
      ? runtime.switchArenaPreview(three.arenaId, three.venueId)
      : runtime.enterArenaSession(three);
    await downloading.promise;
    if (action === 'reselect') {
      state.setArenaId(state.arenaId);
      await runtime.switchArenaPreview(state.arenaId, state.venueId);
    } else if (action === 'back') state.setScreen('menu');
    else runtime.cancelActiveAssetLoad();
    downloaded.open();
    await first;
    expect(useAppStore.getState().screen).toBe(action === 'cancel' ? 'solo-setup' : 'menu');
    expect(useAppStore.getState().arenaId).toBe(state.arenaId);
    expect(runtime.getLastLoadProgress()).toBeNull();
    expect(runtime.getActiveVisualReadyKey()).toBe(`${state.arenaId}|${state.venueId}`);
    await runtime.enterArenaSession(three);
    expect(useAppStore.getState().screen).toBe('arena');
    expect(useAppStore.getState().arenaId).toBe(three.arenaId);
  } finally {
    downloaded.open();
    await runtime.dispose();
    assets.dispose();
  }
});

it.each(['host', 'join', 'back', 'cancel', 'failed'])('avoids a separate map preview on room entry (%s)', async action => {
  const hosting = action !== 'join';
  const downloading = latch(), downloaded = latch();
  const { assets, requests } = makeAssets(async path => {
    if (path !== `arenas/${three.arenaId}/field.glb`) return;
    downloading.open();
    await downloaded.promise;
    if (action === 'failed') throw new Error('Missing match asset');
  });
  const runtime = new SimMasterRuntime({ assetManager: assets, enableWasmWorker: false, registerGlobalDiag: false });
  const mp = runtime.multiplayer;
  vi.spyOn(mp, 'startLobbyDiscovery').mockResolvedValue();
  const subscribe = vi.spyOn(mp, 'subscribe');
  const preview = vi.spyOn(runtime, 'switchArenaPreview');
  vi.spyOn(audioManager, 'playBgm').mockResolvedValue(true);
  runtime.subscribeArenaAssetsReady((arena, venue) => runtime.notifyArenaVisualReady(arena, venue));
  try {
    await runtime.bootstrap();
    const state = useAppStore.getState();
    state.setScreen(hosting ? 'solo-setup' : 'lobby');
    const room = {
      ...mp.getSnapshot(), roomCode: '739821',
      status: 'connected' as const, isHost: hosting, hostUid: 'host', roomName: 'Match', arenaId: three.arenaId, format: '3V3' as const,
    };
    const sync = subscribe.mock.calls.at(-1)![0];
    const idle = mp.getSnapshot();
    const snapshot = vi.spyOn(mp, 'getSnapshot').mockReturnValue(room);
    const leave = vi.spyOn(mp, 'leaveRoom').mockImplementation(async () => {
      snapshot.mockReturnValue(idle);
      // Cancellation must clear the projected room even if the idle event arrives late.
      if (action !== 'cancel') sync(idle);
    });
    const connected = latch();
    const connect = async () => {
      sync({ ...room, status: hosting ? 'hosting' as const : 'joining' as const });
      await connected.promise;
      sync(room);
      return room;
    };
    vi.spyOn(mp, 'hostRoom').mockImplementation(connect);
    vi.spyOn(mp, 'joinRoomByCode').mockImplementation(connect);
    const run = hosting ? state.commands.createRoom!({
      arenaId: room.arenaId, venueId: room.venueId, roomName: room.roomName, rules: room.rules,
    }) : state.commands.joinRoomByCode!(room.roomCode);
    expect(useAppStore.getState().arenaId).toBe(state.arenaId);
    expect(preview).not.toHaveBeenCalled();
    if (action === 'back') state.setScreen('menu');
    connected.open();
    if (action !== 'back') await downloading.promise;
    if (action === 'cancel') runtime.cancelActiveAssetLoad();
    downloaded.open();
    await run;
    const current = useAppStore.getState();
    expect(preview).not.toHaveBeenCalled();
    if (action === 'host' || action === 'join') {
      expect(current.screen).toBe('arena');
      expect(current.arenaId).toBe(room.arenaId);
      expect(current.currentRoom?.roomCode).toBe(room.roomCode);
      expect(leave).not.toHaveBeenCalled();
    } else {
      expect(leave).toHaveBeenCalledOnce();
      expect(current.currentRoom).toBeNull();
      expect(current.hostUid).toBeNull();
      expect(current.arenaId).toBe(state.arenaId);
      expect(current.screen).toBe(action === 'back' ? 'menu' : 'solo-setup');
      expect(current.toastNotifications.some(t => t.message.includes('房间已开启'))).toBe(false);
      if (action === 'back') expect(requests.some(p => p.includes(three.arenaId))).toBe(false);
      if (action === 'cancel') {
        await current.commands.startSoloSession!(three);
        expect(useAppStore.getState()).toMatchObject({ screen: 'arena', currentRoom: null, hostUid: null });
      }
    }
  } finally {
    downloaded.open();
    await runtime.dispose();
    assets.dispose();
  }
});

it('defers the selected robot until arena entry, including on the match setup screen', async () => {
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
      ['selected', expect.any(Function)],
    ]);
  } finally {
    controller.dispose();
    await runtime.dispose();
  }
});

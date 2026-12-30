import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AssetManager } from '@/assets';
import {
  LOCAL_ENGINE_PROTOCOL_VERSION, minEngineApiVersion,
  type EngineAssetPlan, type EngineWelcomePayload, type MatchSnapshot, type RoomMemberView,
} from '@/contracts';
import { LocalEngineClient, type EngineWebSocketLike } from '@/net';
import { useAppStore } from '@/store';
import { EngineAssetBinding, EngineAssetSyncError } from '../EngineAssetBinding';

const cleanups: Array<() => void> = [];
const paths = (plan: EngineAssetPlan) => plan.files.map(f => f.path);

beforeEach(() => {
  useAppStore.getState().resetStore();
  useAppStore.setState({ language: 'en-US', arenaId: 'lab_flat', venueId: 'none', selectedProfileId: 'wheel_leg' });
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function createContext(options: { local?: boolean; overridden?: boolean; follower?: boolean; entry?: () => AbortSignal | undefined } = {}) {
  const state = useAppStore.getState();
  const welcome: EngineWelcomePayload = {
    protocolVersion: LOCAL_ENGINE_PROTOCOL_VERSION, engineApiVersion: minEngineApiVersion,
    engineVersion: 'test', enginePid: 1, hostMode: 'standalone', osPlatform: 'linux',
    assetsLocal: Boolean(options.local), assetsOverridden: options.overridden, assetSession: 'lease-token',
    capabilities: { ...state.capabilities, localEngineConnected: true },
    lease: {
      ...state.lease, isSelfActiveController: !options.follower, activeControllerClientId: options.follower ? 'other' : 'me',
      leaseEpoch: 1, connectedClientsCount: 1,
    },
    sensors: state.sensorsStatus, mcuBoards: [], gpus: [], render: state.renderStatus,
  };
  let socket!: TestSocket;
  class TestSocket implements EngineWebSocketLike {
    readyState = 1;
    binaryType = 'arraybuffer';
    onopen: EngineWebSocketLike['onopen'] = null;
    onclose: EngineWebSocketLike['onclose'] = null;
    onerror: EngineWebSocketLike['onerror'] = null;
    onmessage: EngineWebSocketLike['onmessage'] = null;
    constructor() {
      socket = this;
      queueMicrotask(() => this.onopen?.({}));
    }
    send(data: string | ArrayBuffer | Uint8Array): void {
      const { id, type } = JSON.parse(String(data));
      if (type === 'engine.hello') this.emit('engine.welcome', welcome, id);
    }
    emit(type: string, payload: unknown, id?: string): void {
      this.onmessage?.({ data: JSON.stringify({ id, type, payload }) });
    }
    close(): void { this.readyState = 3; }
  }
  const assets = new AssetManager({
    forceMemory: true,
    fetchImpl: async () => new Response(readFileSync(resolve(__dirname, '../../../../../assets/manifest.json'), 'utf8')),
  });
  if (!options.local) await assets.loadManifest();
  const engine = new LocalEngineClient({ clientId: 'me', token: 'client-secret', WebSocketImpl: TestSocket });
  const lifetime = new AbortController();
  const updateMcuPackage = vi.fn(async (_profile: string, publish: () => Promise<void>) => publish());
  const binding = new EngineAssetBinding(engine, assets, async () => {}, updateMcuPackage, options.entry);
  binding.bind(lifetime.signal);
  const notify = vi.fn();
  engine.onAssetsCommitted(notify);
  const plans: EngineAssetPlan[] = [];
  const commits: EngineAssetPlan[] = [];
  const uploads: Blob[] = [];
  const http = vi.fn(async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    expect(headers.get('Authorization')).toBe('Bearer client-secret');
    expect(headers.get('X-SimMaster-Client')).toBe('lease-token');
    if (init.method === 'PUT') uploads.push(init.body as Blob);
    else {
      const plan = JSON.parse(String(init.body)) as EngineAssetPlan;
      if (url.endsWith('/plan')) {
        plans.push(plan);
        const missing = plan.files.filter(f => f.path.startsWith('imports/')).map(f => f.sha256);
        return Response.json({ local: welcome.assetsLocal, ready: false, missing });
      }
      commits.push(plan);
    }
    return new Response(null, { status: 204 });
  });
  vi.stubGlobal('fetch', http);
  cleanups.push(() => { lifetime.abort(); engine.disconnect(); assets.dispose(); });
  return {
    engine, binding, notify, plans, commits, uploads, http, updateMcuPackage, assets,
    connect: async () => state.applyEngineWelcome(await engine.connectToPort(18740)),
    changeLease: (active: boolean) => {
      const prev = engine.getControlLease();
      const lease = { ...prev, isSelfActiveController: active, leaseEpoch: prev.leaseEpoch + 1 };
      socket.emit('control.leaseChanged', lease);
      state.setLease(lease);
    },
  };
}

describe('Engine scene lifecycle', () => {
  it('keeps an idle controller from preloading the selected robot or room before entry', async () => {
    const { connect, engine, plans, commits, changeLease } = await createContext();
    const prepare = vi.spyOn(engine, 'prepareAssets');
    await connect();
    const store = useAppStore.getState();
    store.setScreen('lobby');
    store.setArenaId('rmul2027_3v3');
    store.setSelectedProfileId('tunnel_sentry');
    changeLease(false);
    changeLease(true);
    expect(prepare).not.toHaveBeenCalled();
    expect(plans).toHaveLength(0);

    store.setScreen('arena');
    await vi.waitFor(() => expect(commits).toHaveLength(1));
    expect(paths(commits[0])).toEqual(expect.arrayContaining([
      'arenas/rmul2027_3v3/field.glb', 'robots/tunnel_sentry/model/robot.glb',
    ]));
    expect(paths(commits[0])).not.toContain('robots/wheel_leg/robot.json');
    store.setScreen('menu');
    store.setSelectedProfileId('wheel_leg');
    expect(prepare).toHaveBeenCalledOnce();
  });

  it('prepares the home field for native rendering without fetching robot files', async () => {
    const { connect, engine, commits } = await createContext();
    await connect();
    await engine.prepareAssets();
    expect(paths(commits[0])).toContain('arenas/lab_flat/field.glb');
    expect(paths(commits[0]).some(path => path.startsWith('robots/'))).toBe(false);
    await engine.prepareAssets();
    expect(commits).toHaveLength(1);
    useAppStore.getState().setScreen('arena');
    await vi.waitFor(() => expect(commits).toHaveLength(2));
    expect(paths(commits[1])).toContain('robots/wheel_leg/model/robot.glb');
    await engine.prepareAssets();
    expect(commits).toHaveLength(2);
  });

  it('coalesces a native preview with entry without publishing a stale field-only view', async () => {
    const { connect, engine, commits, notify } = await createContext();
    await connect();
    const first = engine.prepareAssets();
    useAppStore.getState().setScreen('arena');
    await Promise.all([first, engine.prepareAssets()]);
    expect(commits).toHaveLength(1);
    expect(paths(commits[0])).toContain('robots/wheel_leg/firmware/up.elf');
    expect(notify).toHaveBeenCalledOnce();
  });

  it('does not inherit an aborted native upload on immediate re-entry to the same scene', async () => {
    let entry: AbortController | undefined;
    const { connect, engine, http, commits } = await createContext({ entry: () => entry?.signal });
    await connect();
    http.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
      init.signal!.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    }));
    entry = new AbortController();
    const stale = engine.prepareAssets();
    await vi.waitFor(() => expect(http).toHaveBeenCalledOnce());
    entry.abort();
    entry = new AbortController();
    const [prior, fresh] = await Promise.allSettled([stale, engine.prepareAssets()]);
    if (prior.status === 'rejected') expect(prior.reason.name).toBe('AbortError');
    expect(fresh.status).toBe('fulfilled');
    expect(commits).toHaveLength(1);
    expect(paths(commits[0])).toContain('robots/wheel_leg/model/robot.glb');
  });

  it('never publishes an unconfirmed ZIP when the same client immediately retakes control', async () => {
    const { connect, engine, binding, http, commits, changeLease } = await createContext({ local: true });
    await connect();
    useAppStore.setState({ screen: 'arena', controlSource: 'mcu' });
    await engine.prepareAssets();
    http.mockImplementationOnce(async () => {
      changeLease(false);
      changeLease(true);
      return Response.json({ local: true, ready: false, missing: [] });
    });
    const install = vi.fn();
    await expect(binding.registerArchive('wheel_leg', new Blob(['v2']), new Map([['robot.json', 'v2']]), install))
      .rejects.toThrow('Robot control changed');
    await engine.prepareAssets();
    expect(install).not.toHaveBeenCalled();
    expect(commits).toEqual([{ files: [] }]);
  });

  it('publishes on arena welcome, map, vehicle, venue and newly occupied profiles only', async () => {
    useAppStore.setState({ screen: 'arena' });
    const { connect, engine, commits, plans, notify } = await createContext();
    await connect();
    await vi.waitFor(() => expect(commits).toHaveLength(1));
    expect(paths(commits[0])).toContain('arenas/lab_flat/field.glb');
    const store = useAppStore.getState();
    store.setArenaId('rmul2027_3v3');
    await vi.waitFor(() => expect(commits).toHaveLength(2));
    expect(paths(commits[1])).toContain('arenas/rmul2027_3v3/field.glb');
    store.setSelectedProfileId('tunnel_sentry');
    await vi.waitFor(() => expect(commits).toHaveLength(3));
    expect(paths(commits[2])).toContain('robots/tunnel_sentry/firmware/main.elf');
    expect(paths(commits[2])).not.toContain('robots/wheel_leg/robot.json');
    store.setVenueId('default_studio');
    await vi.waitFor(() => expect(commits).toHaveLength(4));
    expect(paths(commits[3])).toContain('environments/default_studio/env.hdr');
    const seated = {
      robotId: 3, role: 0, isOnline: true, isVerifiedIdentity: true, profileId: 'wheel_leg',
    } as RoomMemberView;
    store.setRoomMembers([seated]);
    await vi.waitFor(() => expect(commits).toHaveLength(5));
    expect(paths(commits[4])).toContain('robots/wheel_leg/robot.json');
    store.setRoomMembers([{ ...seated, rttMs: 80 }]);
    await Promise.all([engine.prepareAssets(), engine.prepareAssets()]);
    expect(plans).toHaveLength(5);
    expect(notify).toHaveBeenCalledTimes(5);
  });

  it('loads the model of a referee-activated robot without a room member and ignores telemetry changes', async () => {
    useAppStore.setState({ screen: 'arena', selectedRobotId: 3 });
    const { connect, engine, commits } = await createContext();
    await connect();
    await engine.prepareAssets();
    const snapshot = (online: boolean, hp: number) => ({
      arenaId: 'lab_flat', robots: [{ robotId: 107, profileId: 'tunnel_sentry', isOnline: online, hp }],
    }) as MatchSnapshot;
    const { setMatchSnapshot } = useAppStore.getState();
    expect(paths(commits[0])).not.toContain('robots/tunnel_sentry/model/robot.glb');
    setMatchSnapshot(snapshot(true, 400));
    await vi.waitFor(() => expect(commits).toHaveLength(2));
    expect(paths(commits[1])).toContain('robots/tunnel_sentry/model/robot.glb');
    setMatchSnapshot(snapshot(true, 380));
    await engine.prepareAssets();
    expect(commits).toHaveLength(2);
    setMatchSnapshot(snapshot(false, 0));
    await vi.waitFor(() => expect(commits).toHaveLength(3));
    expect(paths(commits[2])).not.toContain('robots/tunnel_sentry/model/robot.glb');
  });

  it('cancels a background plan on exit without pulling the next menu choice', async () => {
    const { connect, http, commits } = await createContext();
    await connect();
    let pending: AbortSignal | null = null;
    http.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
      pending = init.signal!;
      pending.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    }));
    const store = useAppStore.getState();
    store.setScreen('arena');
    await vi.waitFor(() => expect(pending).toBeTruthy());
    store.setScreen('menu');
    store.setSelectedProfileId('tunnel_sentry');
    expect(pending!.aborted).toBe(true);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(http).toHaveBeenCalledOnce();
    expect(commits).toHaveLength(0);
    expect(useAppStore.getState().toastNotifications).toEqual([]);
  });

  it('publishes just the menu scene and custom ZIP on import, including a rollback', async () => {
    const { connect, binding, commits } = await createContext();
    await connect();
    const fail = vi.fn(async () => { throw new Error('invalid model'); });
    await expect(binding.registerArchive('demo', new Blob(['zip']), new Map([['robot.json', 'v1']]), fail))
      .rejects.toThrow('invalid model');
    expect(commits).toHaveLength(2);
    expect(paths(commits[0])).toContain('imports/demo.zip');
    expect(paths(commits[1])).not.toContain('imports/demo.zip');
    expect(commits.flatMap(paths).some(path => path.startsWith('robots/'))).toBe(false);
  });

  it('skips a local tree, syncs the original ZIP at import, then clears the overlay exactly once', async () => {
    const { connect, engine, binding, http, commits, uploads, notify } = await createContext({ local: true });
    await connect();
    await engine.prepareAssets();
    expect(http).not.toHaveBeenCalled();
    const archive = new Blob(['imported zip bytes']);
    await binding.registerArchive('demo', archive, new Map([['robot.json', 'demo']]), vi.fn());
    await vi.waitFor(() => expect(commits).toHaveLength(1));
    expect(uploads[0]).toBe(archive);
    expect(paths(commits[0])).toEqual(['imports/demo.zip']);
    const store = useAppStore.getState();
    store.setSelectedProfileId('demo');
    await engine.prepareAssets();
    expect(commits).toHaveLength(1);
    store.setSelectedProfileId('wheel_leg');
    await engine.prepareAssets();
    await engine.prepareAssets();
    expect(commits[1]).toEqual({ files: [] });
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('compares normalized files against the current package and refuses case-only aliases', async () => {
    const { connect, engine, binding, assets, commits, updateMcuPackage } = await createContext();
    await connect();
    await engine.prepareAssets();
    const files = new Map(assets.getManifest()!.files.filter(f => f.path.startsWith('robots/wheel_leg/'))
      .map(file => [file.path.slice('robots/wheel_leg/'.length), file.sha256]));
    const install = vi.fn();
    await expect(binding.registerArchive('WHEEL_LEG', new Blob(['bad']), files, install)).rejects.toThrow('capitalization');
    expect(install).not.toHaveBeenCalled();
    expect(commits).toHaveLength(1);
    await binding.registerArchive('wheel_leg', new Blob(['official']), files, install);
    await binding.registerArchive('wheel_leg', new Blob(['repacked']), new Map(files), install);
    expect(install).toHaveBeenCalledTimes(2);
    expect(updateMcuPackage).not.toHaveBeenCalled();
    expect(commits).toHaveLength(2);
    const changed = new Map(files).set('firmware/up.elf', 'replacement');
    await binding.registerArchive('wheel_leg', new Blob(['new']), changed, install);
    expect(updateMcuPackage).toHaveBeenCalledOnce();
    expect(commits).toHaveLength(3);
  });

  it('rejects a changed package before touching a live direct drive, then allows it after leaving', async () => {
    const { connect, engine, binding, http, commits, updateMcuPackage } = await createContext({ local: true });
    await connect();
    await engine.prepareAssets();
    useAppStore.setState({ screen: 'arena', selectedRobotId: 3, selectedTeam: 'red', controlSource: 'direct' });
    const install = vi.fn();
    const replace = () => binding.registerArchive('wheel_leg', new Blob(['zip']), new Map([['robot.json', 'v2']]), install);
    await expect(replace()).rejects.toThrow('Leave the driver');
    expect(install).not.toHaveBeenCalled();
    expect(http).not.toHaveBeenCalled();
    expect(updateMcuPackage).not.toHaveBeenCalled();
    useAppStore.getState().setScreen('menu');
    await replace();
    expect(install).toHaveBeenCalledWith(true);
    expect(paths(commits[0])).toEqual(['imports/wheel_leg.zip']);
  });

  it('keeps the old Web package and verifies the old Engine view on a rejected update', async () => {
    const { connect, engine, binding, http, commits, uploads } = await createContext({ local: true });
    await connect();
    await engine.prepareAssets();
    const original = new Blob(['v1']);
    const install = vi.fn();
    await binding.registerArchive('wheel_leg', original, new Map([['robot.json', 'v1']]), install);
    http.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await expect(binding.registerArchive('wheel_leg', new Blob(['v2']), new Map([['robot.json', 'v2']]), install))
      .rejects.toBeInstanceOf(EngineAssetSyncError);
    expect(install).toHaveBeenCalledOnce();
    expect(commits).toEqual([commits[0], commits[0]]);
    expect(uploads).toEqual([original, original]);
    expect(useAppStore.getState().toastNotifications).toHaveLength(1);
  });

  it('restores the prior view after a committed ZIP fails to activate in Web physics', async () => {
    const { connect, engine, binding, commits } = await createContext({ local: true });
    await connect();
    await engine.prepareAssets();
    const install = vi.fn().mockRejectedValue(new Error('activation failed'));
    await expect(binding.registerArchive('wheel_leg', new Blob(['new']), new Map([['robot.json', '2']]), install))
      .rejects.toThrow('activation failed');
    expect(commits.map(paths)).toEqual([['imports/wheel_leg.zip'], []]);
    await engine.prepareAssets();
    expect(commits).toHaveLength(2);
  });

  it('does not install or retry a replacement when control changes during its upload', async () => {
    const { connect, engine, binding, http, commits, changeLease } = await createContext({ local: true });
    await connect();
    await engine.prepareAssets();
    const install = vi.fn();
    const update = () => binding.registerArchive('wheel_leg', new Blob(['v2']), new Map([['robot.json', 'v2']]), install);
    http.mockImplementationOnce(async () => {
      changeLease(false);
      return Response.json({ local: true, ready: false, missing: [] });
    });
    await expect(update()).rejects.toThrow('Robot control changed');
    expect(http).toHaveBeenCalledOnce();
    useAppStore.setState({ screen: 'arena', controlSource: 'mcu' });
    await expect(update()).rejects.toThrow('Take control');
    expect(install).not.toHaveBeenCalled();
    expect(commits).toHaveLength(0);
    changeLease(true);
    await engine.prepareAssets();
    expect(commits).toEqual([{ files: [] }]);
  });

  it('keeps the pending ZIP in a replacement scene when switching maps during its plan', async () => {
    const { connect, engine, binding, http, commits, uploads } = await createContext();
    await connect();
    await engine.prepareAssets();
    http.mockImplementationOnce(async () => {
      useAppStore.getState().setArenaId('rmul2027_1v1');
      return Response.json({ local: false, ready: false, missing: [] });
    });
    const install = vi.fn();
    await binding.registerArchive('demo', new Blob(['zip']), new Map([['robot.json', 'v1']]), install);
    expect(install).toHaveBeenCalledOnce();
    expect(uploads).toHaveLength(1);
    expect(paths(commits.at(-1)!)).toEqual(expect.arrayContaining(['arenas/rmul2027_1v1/field.glb', 'imports/demo.zip']));
    useAppStore.getState().setArenaId('lab_flat');
    await engine.prepareAssets();
    expect(paths(commits.at(-1)!)).not.toContain('imports/demo.zip');
  });

  it('clears a previous controller’s overlay on the initial local handshake', async () => {
    const { connect, engine, commits } = await createContext({ local: true, overridden: true });
    await connect();
    await engine.prepareAssets();
    expect(commits).toEqual([{ files: [] }]);
  });

  it('does not publish as a follower, and checks for an overlay after taking control', async () => {
    const { connect, engine, http, commits, changeLease } = await createContext({ local: true, follower: true });
    await connect();
    useAppStore.getState().setArenaId('rmul2027_3v3');
    expect(http).not.toHaveBeenCalled();
    changeLease(true);
    await engine.prepareAssets();
    expect(commits).toEqual([{ files: [] }]);
    changeLease(false);
    await expect(engine.prepareAssets()).rejects.toThrow('controller lease');
    expect(commits).toHaveLength(1);
  });

  it('cancels obsolete work while earlier callers wait for the new view, without a false failure toast', async () => {
    const { connect, engine, http, commits, notify } = await createContext();
    useAppStore.setState({ screen: 'arena' });
    let pending: AbortSignal | null = null;
    http.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
      pending = init.signal!;
      pending.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    }));
    await connect();
    const old = engine.prepareAssets();
    await vi.waitFor(() => expect(pending).toBeTruthy());
    useAppStore.getState().setArenaId('rmul2027_1v1');
    await old;
    expect(pending!.aborted).toBe(true);
    expect(commits).toHaveLength(1);
    expect(paths(commits[0])).toContain('arenas/rmul2027_1v1/field.glb');
    expect(notify).toHaveBeenCalledOnce();
    expect(useAppStore.getState().toastNotifications).toEqual([]);
  });

  it('shows one clear error on rejection, does not publish and permits retry', async () => {
    const { connect, engine, http, commits, notify } = await createContext();
    http.mockResolvedValueOnce(new Response(null, { status: 403 }));
    await connect();
    await expect(engine.prepareAssets()).rejects.toBeInstanceOf(EngineAssetSyncError);
    expect(commits).toHaveLength(0);
    expect(notify).not.toHaveBeenCalled();
    expect(useAppStore.getState().toastNotifications).toMatchObject([
      { kind: 'error', message: 'Engine asset sync failed. Refresh the asset manifest.' },
    ]);
    await engine.prepareAssets();
    expect(notify).toHaveBeenCalledOnce();
  });
});

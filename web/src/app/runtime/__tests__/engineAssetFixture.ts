import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import { AssetManager } from '@/assets';
import {
  LOCAL_ENGINE_PROTOCOL_VERSION, minEngineApiVersion,
  type EngineAssetPlan, type EngineWelcomePayload,
} from '@/contracts';
import { LocalEngineClient, type EngineWebSocketLike } from '@/net';
import { useAppStore } from '@/store';
import { EngineAssetBinding } from '../EngineAssetBinding';

const cleanups: Array<() => void> = [];
export const paths = (plan: EngineAssetPlan) => plan.files.map(f => f.path);

beforeEach(() => {
  useAppStore.getState().resetStore();
  useAppStore.setState({ language: 'en-US', arenaId: 'lab_flat', venueId: 'none', selectedProfileId: 'wheel_leg' });
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

export async function createContext(options: { local?: boolean; overridden?: boolean; follower?: boolean; entry?: () => AbortSignal | undefined } = {}) {
  const state = useAppStore.getState();
  const welcome: EngineWelcomePayload = {
    protocolVersion: LOCAL_ENGINE_PROTOCOL_VERSION, engineApiVersion: minEngineApiVersion,
    engineVersion: 'test', enginePid: 1, hostMode: 'standalone', osPlatform: 'linux',
    assetsLocal: Boolean(options.local), assetsOverridden: options.overridden, assetSession: 'lease-token',
    capabilities: { ...state.capabilities, localEngineConnected: true, availableMcuBackends: ['qemu'] },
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
  const reads: string[] = [];
  const assets = new AssetManager({
    forceMemory: true, localBundledMode: options.local,
    fetchImpl: async url => {
      const path = String(url).split('?')[0].replace('./assets/', '');
      reads.push(path);
      return new Response(new Uint8Array(readFileSync(resolve(__dirname, '../../../../../assets', path))));
    },
  });
  await assets.loadManifest();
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
    engine, binding, notify, plans, commits, uploads, http, updateMcuPackage, assets, reads,
    connect: async () => state.applyEngineWelcome(await engine.connectToPort(18740)),
    changeLease: (active: boolean) => {
      const prev = engine.getControlLease();
      const lease = { ...prev, isSelfActiveController: active, leaseEpoch: prev.leaseEpoch + 1 };
      socket.emit('control.leaseChanged', lease);
      state.setLease(lease);
    },
  };
}

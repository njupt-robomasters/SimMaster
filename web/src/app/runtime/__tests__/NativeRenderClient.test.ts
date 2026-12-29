// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RenderStatus } from '@/contracts';
import { patchUserPreferences, readUserPreferences } from '@/app/UserPreferencesStore';
import { LocalEngineClient } from '@/net';
import { createNativeRenderHost } from '@/render/NativeRenderHost';
import { RenderPeer } from '@/render/__tests__/nativeRenderFixture';
import { useAppStore } from '@/store';
import { EngineContext } from '../EngineContext';
import { EngineConnection } from '../EngineConnection';
import { NativeRenderClient } from '../NativeRenderClient';

const launch = { enabled: true, width: 96, height: 64 };
const ready: RenderStatus = {
  available: true, running: true, width: 96, height: 64,
  activeGpu: 'A', backendName: 'Metal', shmName: '', startupStage: 'ready',
};

function setup(waitForInitialViewport?: () => Promise<void>) {
  const engine = new LocalEngineClient({ clientKind: 'browser' });
  const context = new EngineContext({ localEngine: engine, waitForInitialViewport });
  const connection = new EngineConnection(context);
  const client = new NativeRenderClient(context, connection);
  const listeners = new Set<() => void>();
  const publishAssets = () => { for (const listener of listeners) listener(); };
  vi.spyOn(engine, 'onAssetsCommitted').mockImplementation(listener => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  });
  const prepare = vi.spyOn(engine, 'prepareAssets').mockImplementation(async () => publishAssets());
  const configure = vi.spyOn(engine, 'configureRender').mockResolvedValue({ ...ready, ticket: 'single-use' });
  const open = vi.spyOn(engine, 'openRenderSocket').mockImplementation(() => new RenderPeer().asSocket());
  client.bind();
  return { client, context, prepare, configure, open, publishAssets, listeners };
}

beforeEach(() => {
  localStorage.clear();
  useAppStore.getState().resetStore();
  useAppStore.setState(s => ({
    activeRenderBackendId: 'three-webgl2',
    capabilities: { ...s.capabilities, canUseNativeRender: true, localEngineConnected: true },
    lease: { ...s.lease, isSelfActiveController: true },
  }));
  patchUserPreferences({ activeRenderBackendId: 'render-shm' });
});

afterEach(() => {
  delete window.simmasterDesktop;
  vi.restoreAllMocks();
  useAppStore.getState().resetStore();
  localStorage.clear();
});

describe('Native render session ownership', () => {
  it('retires blocked launch notices on first presentation without hiding live degradation', async () => {
    const { client } = setup();
    const keys = () => useAppStore.getState().toastNotifications.map(t => t.dedupeKey);
    try {
      useAppStore.getState().patchCapabilities({ canUseNativeRender: false });
      await client.switchRenderBackend('render-shm');
      useAppStore.getState().patchCapabilities({ canUseNativeRender: true });
      useAppStore.setState(s => ({ lease: { ...s.lease, isSelfActiveController: false } }));
      await client.switchRenderBackend('render-shm');
      useAppStore.setState(s => ({ lease: { ...s.lease, isSelfActiveController: true } }));
      await client.switchRenderBackend('render-shm');
      const host = createNativeRenderHost(new AbortController());
      await host.launch(launch);
      host.publish({ ...ready, startupStage: 'shaders' });
      host.warn('shm', 'no shared frames');
      expect(keys()).toEqual(['render:unavailable', 'render:lease', 'render:shm']);
      host.publish(ready);
      expect(keys()).toEqual(['render:shm']);
    } finally { client.dispose(); }
  });

  it('only withdraws warnings after the last session using that fallback is retired', async () => {
    const { client } = setup();
    const keys = () => useAppStore.getState().toastNotifications.map(t => t.dedupeKey);
    try {
      await client.switchRenderBackend('render-shm');
      const first = new AbortController(), next = new AbortController();
      const front = createNativeRenderHost(first);
      front.warn('adapter', 'adapter removed');
      front.warn('shm', 'no shared frames');
      front.publish(ready);
      const replacement = createNativeRenderHost(next);
      replacement.warn('shm', 'no shared frames');
      replacement.warn('ray', 'using simulated rays');
      replacement.publish(ready);
      expect(keys()).toEqual(['render:adapter', 'render:shm', 'render:ray']);
      first.abort();
      expect(keys()).toEqual(['render:shm', 'render:ray']);
      await client.switchRenderBackend('three-webgl2');
      expect(keys()).toEqual(['render:shm', 'render:ray']);
      next.abort();
      expect(keys()).toEqual([]);
    } finally { client.dispose(); }
  });

  it('keeps WebGL2 during crash recovery but allows an explicit native request', async () => {
    window.simmasterDesktop = { webGpuRecovery: 'gpu-crash' };
    const wait = vi.fn(async () => {});
    const { client } = setup(wait);
    try {
      await client.restoreNativeRender();
      expect(wait).not.toHaveBeenCalled();
      expect(useAppStore.getState().activeRenderBackendId).toBe('three-webgl2');
      await client.switchRenderBackend('render-shm');
      expect(useAppStore.getState().activeRenderBackendId).toBe('render-shm');
    } finally { client.dispose(); }
  });

  it.each(['user', 'reconnect', 'lease'])('discards a delayed reload after a %s change', async change => {
    let resume!: () => void;
    const { client, context } = setup(() => new Promise<void>(resolve => { resume = resolve; }));
    try {
      const request = client.restoreNativeRender();
      if (change === 'user') await client.switchRenderBackend('three-webgl2');
      if (change === 'reconnect') ++context.engineConnectionSeq;
      if (change === 'lease') useAppStore.setState(s => ({ lease: { ...s.lease, isSelfActiveController: false } }));
      resume();
      await request;
      expect(useAppStore.getState().activeRenderBackendId).toBe('three-webgl2');
      expect(useAppStore.getState().renderStarting).toBe(false);
    } finally { client.dispose(); }
  });

  it('rebuilds only once per later asset publication and restores the front status on candidate cancellation', async () => {
    const { client, publishAssets, listeners } = setup();
    try {
      await client.restoreNativeRender();
      const revision = useAppStore.getState().renderContextRevision;
      const front = new AbortController();
      const first = createNativeRenderHost(front);
      await first.launch(launch);
      expect(first.assetsCurrent).toBe(true);
      first.publish(ready);
      const replacement = new AbortController();
      const second = createNativeRenderHost(replacement);
      await second.launch(launch);
      second.publish({ ...ready, activeGpu: 'B', startupStage: 'shaders' });
      first.publish({ ...ready, renderWorkMs: 9 });
      expect(useAppStore.getState().renderStatus.activeGpu).toBe('B');
      expect(useAppStore.getState().renderStarting).toBe(true);
      expect(useAppStore.getState().renderContextRevision).toBe(revision);
      expect(second.assetsCurrent).toBe(true);
      publishAssets();
      expect(first.assetsCurrent).toBe(false);
      expect(second.assetsCurrent).toBe(false);
      expect(useAppStore.getState().renderContextRevision).toBe(revision + 1);
      replacement.abort();
      expect(useAppStore.getState().renderStatus).toMatchObject({ activeGpu: 'A', renderWorkMs: 9 });
      expect(useAppStore.getState().renderStarting).toBe(false);
      expect(listeners.size).toBe(1);
      await client.switchRenderBackend('three-webgl2');
      publishAssets();
      expect(useAppStore.getState().renderContextRevision).toBe(revision + 1);
      front.abort();
      expect(listeners.size).toBe(0);
      expect(useAppStore.getState().renderStatus.running).toBe(false);
    } finally { client.dispose(); }
  });

  it('retains the saved native preference on lease loss and never opens a canceled launch', async () => {
    const { client, prepare, configure, open } = setup();
    try {
      await client.restoreNativeRender();
      let resume!: () => void;
      prepare.mockImplementationOnce(() => new Promise<void>(resolve => { resume = resolve; }));
      const lifetime = new AbortController();
      const request = createNativeRenderHost(lifetime).launch(launch);
      useAppStore.setState(s => ({ lease: { ...s.lease, isSelfActiveController: false } }));
      expect(useAppStore.getState().activeRenderBackendId).not.toBe('render-shm');
      expect(readUserPreferences().activeRenderBackendId).toBe('render-shm');
      lifetime.abort();
      resume();
      await expect(request).rejects.toMatchObject({ name: 'AbortError' });
      expect(configure).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
    } finally { client.dispose(); }
  });
});

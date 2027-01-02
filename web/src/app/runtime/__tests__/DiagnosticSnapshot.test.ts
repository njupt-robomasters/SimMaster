import { createHash } from 'node:crypto';
import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import { AssetManager } from '@/assets';
import { ASSET_CACHE_SCHEMA_VERSION, type CachedAssetRecord } from '@/assets/assetDb';
import { offlineLogger } from '@/logging';
import { LocalEngineClient, type UnifiedMultiplayerManager } from '@/net';
import { useAppStore } from '@/store';
import { bindDiagnosticSources } from '../DiagnosticSources';
import { EngineContext } from '../EngineContext';
import { EngineDiagnostics } from '../EngineDiagnostics';

function store() {
  const payload = 'cache';
  const record: CachedAssetRecord = {
    path: 'core/test.txt', sizeBytes: payload.length, contentType: 'text/plain', bundleId: 'core',
    schemaVersion: ASSET_CACHE_SCHEMA_VERSION, updatedAt: 1, blob: new Blob([payload]),
    sha256: createHash('sha256').update(payload).digest('hex'),
  };
  const state = { reads: 0, writes: 0, fault: '', records: [record] };
  const db = {
    close() {},
    objectStoreNames: { contains: () => true },
    transaction(_store: string, mode: string) {
      if (mode !== 'readonly') {
        state.writes++;
        throw new Error('Diagnostic scan attempted a write');
      }
      state.reads++;
      if (state.fault === 'transaction') throw new Error('Database closed');
      const tx = {
        oncomplete() {}, onabort() {}, onerror() {},
        objectStore() {
          return {
            getAll() {
              const req = { result: [...state.records], onsuccess() {}, onerror() {} };
              queueMicrotask(() => {
                if (state.fault === 'getAll') return req.onerror();
                req.onsuccess();
                if (state.fault === 'abort') tx.onabort();
                else tx.oncomplete();
              });
              return req;
            },
          };
        },
      };
      return tx;
    },
  };
  const indexedDB = {
    open() {
      const request = { result: db, onsuccess() {} };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  } as unknown as IDBFactory;
  return { state, indexedDB };
}

async function capture() {
  const bundle = await offlineLogger.exportDiagnosticBundle(null, { autoDownload: false });
  const zip = unzipSync(bundle.zipBytes);
  const cache = JSON.parse(strFromU8(zip['state/asset-cache.json']));
  const environment = JSON.parse(strFromU8(zip['state/environment.json']));
  expect(cache.sampledAtIso).toBe(environment.sampledAtIso);
  return { cache, environment, summary: strFromU8(zip['SUMMARY.md']) };
}

describe('diagnostic asset snapshot', () => {
  it('reads committed storage once per ZIP even after a different tab evicts the hot index', async () => {
    const { state, indexedDB } = store();
    const manager = new AssetManager({ indexedDB });
    const lifetime = new AbortController();
    bindDiagnosticSources(manager, {} as UnifiedMultiplayerManager, lifetime.signal);
    try {
      expect((await manager.getCacheSummary()).totalCachedFiles).toBe(1);
      expect(state.reads).toBe(1);
      const hit = await capture();
      expect(hit.cache).toMatchObject({ status: 'ok', totalCachedFiles: 1, totalCachedBytes: 5 });
      expect(hit.environment.cachedBundlesCount).toBe(1);
      expect(state.reads).toBe(2);
      state.records = [];
      const empty = await capture();
      expect(empty.cache).toMatchObject({ status: 'ok', totalCachedFiles: 0, totalCachedBytes: 0 });
      expect(empty.summary).toContain('0 bundles · 0 files · 0 B');
      expect((await manager.getCacheSummary()).totalCachedFiles).toBe(1);
      expect(state.reads).toBe(3);
      expect(state.writes).toBe(0);
    } finally {
      lifetime.abort();
      manager.dispose();
    }
  });

  it.each(['transaction', 'getAll', 'abort', 'invalid'])('preserves storage failure on %s without repairing or presenting an empty cache', async fault => {
    const { state, indexedDB } = store();
    const manager = new AssetManager({ indexedDB });
    const lifetime = new AbortController();
    bindDiagnosticSources(manager, {} as UnifiedMultiplayerManager, lifetime.signal);
    try {
      await manager.getCacheSummary();
      state.fault = fault;
      if (fault === 'invalid') state.records[0].blob = new Blob(['corrupt-length']);
      const failed = await capture();
      expect(failed.cache.status).toBe('error');
      expect(failed.environment.cachedBundlesCount).toBeNull();
      expect(failed.summary).not.toContain('0 files');
      expect(state.reads).toBe(2);
      expect(state.writes).toBe(0);
    } finally {
      lifetime.abort();
      manager.dispose();
    }
  });
});

describe('diagnostic engine capture', () => {
  it.each(['disconnected', 'paired', 'timeout', 'failed'])(
    'keeps frontend diagnostics and identifies %s without exposing the transport error',
    async status => {
      const engine = new LocalEngineClient();
      const diagnostics = new EngineDiagnostics(new EngineContext({ localEngine: engine }));
      const previous = useAppStore.getState();
      const attempted = status === 'timeout' || status === 'failed';
      try {
        vi.spyOn(engine, 'isConnected').mockReturnValue(status !== 'disconnected');
        vi.spyOn(engine, 'isPaired').mockReturnValue(status === 'paired');
        const reason = status === 'timeout' ? 'request timed out' : 'request closed';
        const request = vi.spyOn(engine, 'requestLogsBundle').mockRejectedValue(new Error(reason + ' private-value'));
        const exported = vi.spyOn(offlineLogger, 'exportDiagnosticBundle');
        const toast = vi.fn(() => 'logs:export');
        useAppStore.setState({ pushToast: toast });
        const result = await diagnostics.exportDiagnosticLogs({ autoDownload: false });
        expect(request).toHaveBeenCalledTimes(attempted ? 1 : 0);
        expect(result?.files).toContain('SUMMARY.md');
        expect(result?.files).not.toContain('logs/engine.log');
        const bundle = await exported.mock.results[0].value;
        const zip = unzipSync(bundle.zipBytes);
        expect(JSON.parse(strFromU8(zip['state/environment.json'])).nativeCapture.status).toBe(status);
        expect(strFromU8(zip['SUMMARY.md'])).toContain('**Local Engine Logs** ' + status);
        for (const content of Object.values(zip)) expect(strFromU8(content)).not.toContain('private-value');
        expect(toast).toHaveBeenCalledWith(
          attempted ? 'warning' : 'success', expect.any(String), 3600, 'logs:export',
        );
      } finally {
        vi.restoreAllMocks();
        useAppStore.setState(previous, true);
      }
    },
  );
});

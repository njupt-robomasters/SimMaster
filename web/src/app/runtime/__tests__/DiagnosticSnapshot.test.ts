import { createHash } from 'node:crypto';
import { strFromU8, unzipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { AssetManager } from '@/assets';
import { ASSET_CACHE_SCHEMA_VERSION, type CachedAssetRecord } from '@/assets/assetDb';
import { offlineLogger } from '@/logging';
import type { UnifiedMultiplayerManager } from '@/net';
import { bindDiagnosticSources } from '../DiagnosticSources';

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
  return { cache, environment, summary: strFromU8(zip['summary.md']) };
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
      if (fault === 'invalid') state.records[0].blob = new Blob(['other']);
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

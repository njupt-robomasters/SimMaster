import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AssetFileEntry, AssetManifest } from '@/contracts';
import { resolveAssetObjectUrl } from '@/app/runtime/bundleCatalogResolver';
import { AssetManager } from '../AssetManager';
import { ASSET_CACHE_SCHEMA_VERSION, AssetStorage, type CachedAssetRecord } from '../assetDb';
import { AssetIntegrityError, readAssetResponse } from '../assetIntegrity';

const path = 'core/example.json';
const payload = '{"n":1}';
const wrong = '{"n":2}';

function entry(name = path, body = payload): AssetFileEntry {
  return { path: name, sizeBytes: Buffer.byteLength(body), sha256: createHash('sha256').update(body).digest('hex'),
    bundleId: 'core', contentType: 'application/json', stage: 0 };
}

function record(name = path, body = payload, updatedAt = 100): CachedAssetRecord {
  return { ...entry(name, body), schemaVersion: ASSET_CACHE_SCHEMA_VERSION, updatedAt,
    blob: new Blob([body], { type: 'application/json' }) };
}

function manifest(): AssetManifest {
  return {
    schemaVersion: 1, appVersion: '0.1.0', generatedAtIso: new Date().toISOString(),
    maxSingleFileBytes: 26_214_400, totalBytes: payload.length,
    bundles: { core: { id: 'core', labelKey: 'core', stage: 0, kind: 'core', totalBytes: payload.length,
      fileCount: 1, dependencies: [] } }, files: [entry()],
  };
}

/** Small transaction model that commits all staged changes together and can reject a quota write. */
function storeFixture(initial: CachedAssetRecord[] = []) {
  const data = new Map(initial.map(r => [r.path, r]));
  const state = { failures: 0, writes: 0, evicted: [] as string[], closed: false, onPut: () => {} };
  const db = {
    objectStoreNames: { contains: (name: string) => name === 'assets' }, close() { state.closed = true; },
    onversionchange: undefined as (() => void) | undefined,
    transaction() {
      const deletes: string[] = [];
      const puts: CachedAssetRecord[] = [];
      const tx = { oncomplete: () => {}, onabort: () => {}, error: null as DOMException | null,
        objectStore: () => ({
          getAll: () => read([...data.values()]), get: (name: string) => read(data.get(name)),
          delete(name: string) { deletes.push(name); },
          clear() { deletes.push(...data.keys()); },
          put(r: CachedAssetRecord) {
            state.writes++;
            state.onPut();
            if (state.failures > 0) {
              --state.failures;
              tx.error = new DOMException('storage full', 'QuotaExceededError');
            } else puts.push(r);
          },
        }),
      };
      queueMicrotask(() => {
        if (tx.error) return tx.onabort();
        for (const name of deletes) { data.delete(name); state.evicted.push(name); }
        for (const r of puts) data.set(r.path, r);
        tx.oncomplete();
      });
      return tx;
    },
  };
  function read<T>(result: T) {
    const request = { result, onsuccess: () => {} };
    queueMicrotask(() => request.onsuccess());
    return request;
  }
  const idb = { open: () => read(db) } as unknown as IDBFactory;
  return { data, idb, state, changeVersion: () => db.onversionchange?.() };
}

function managerFor(serve: () => Response, indexedDB?: IDBFactory, files = manifest()) {
  const fetchImpl = vi.fn(async (input: RequestInfo | URL) => String(input).endsWith('/manifest.json')
    ? Response.json(files) : serve());
  return { manager: new AssetManager({ indexedDB, fetchImpl }), fetchImpl };
}

afterEach(() => vi.unstubAllGlobals());

describe('manifest integrity across preload, lazy reads, cache repair and quota pressure', () => {
  it('discards a late manifest without revoking the URL from the newer directory', async () => {
    let release!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { release = resolve; });
    const newer = manifest();
    newer.files = [entry(path, wrong)];
    newer.appVersion = 'next';
    let calls = 0;
    const manager = new AssetManager({
      forceMemory: true,
      fetchImpl: async input => {
        if (!String(input).endsWith('/manifest.json')) return Response.json({ n: 2 });
        return ++calls === 1 ? pending : Response.json(newer);
      },
    });
    try {
      const first = manager.loadManifest();
      await manager.loadManifest();
      const url = await manager.getObjectUrl(path);
      expect(url).toBeTruthy();
      release(Response.json(manifest()));
      await expect(first).rejects.toMatchObject({ name: 'AbortError' });
      expect(manager.getManifest()?.appVersion).toBe('next');
      expect(await manager.getObjectUrl(path)).toBe(url);
      expect(await manager.getText(path)).toBe(wrong);
    } finally {
      manager.dispose();
    }
  });

  it('rebuilds its metadata on the next read after a version change, never on diagnostic export', async () => {
    const { idb, data, state, changeVersion } = storeFixture([record()]);
    const open = vi.spyOn(idb, 'open');
    const storage = new AssetStorage({ indexedDB: idb });
    try {
      await expect(storage.readDiagnosticMeta()).rejects.toThrow('Asset storage unavailable');
      expect(open).not.toHaveBeenCalled();
      expect((await storage.getAllMeta()).map(meta => meta.path)).toEqual([path]);
      changeVersion();
      expect(state.closed).toBe(true);
      data.clear();
      data.set('new', record('new'));
      await expect(storage.readDiagnosticMeta()).rejects.toThrow('Asset storage unavailable');
      expect(open).toHaveBeenCalledTimes(1);
      expect((await storage.getAllMeta()).map(meta => meta.path)).toEqual(['new']);
      expect(open).toHaveBeenCalledTimes(2);
    } finally {
      storage.dispose();
      open.mockRestore();
    }
  });

  it.each(['legacy/example.json', path])('reuses a verified v2 record from %s and clears only its new bundle', async source => {
    const old = { ...record(source), bundleId: 'old-core' };
    const { idb, data } = storeFixture([old]);
    const { manager, fetchImpl } = managerFor(() => { throw new Error('unexpected download'); }, idb);
    const loaded = await manager.loadStage0Core();
    expect(loaded).toMatchObject({ downloadedFileCount: 0, cachedFileCount: 1, downloadedBytes: 0 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect([...data.keys()]).toEqual([path]);
    expect(data.get(path)).toMatchObject({ path, bundleId: 'core', sha256: old.sha256 });
    expect(await manager.getText(path)).toBe(payload);
    expect(await manager.clearCache('old-core')).toBe(0);
    expect(await manager.clearCache('core')).toBe(1);
    expect(data.size).toBe(0);
    manager.dispose();
  });

  it('retires both copies of an identical probe when two halls move together', async () => {
    const { idb, data } = storeFixture([record('old/one'), record('old/two')]);
    const storage = new AssetStorage({ indexedDB: idb });
    const files = new Map(['new/one', 'new/two'].map(key => [key, entry(key)]));
    await storage.reconcileManifest(files, new AbortController().signal);
    expect([...data.keys()].sort()).toEqual([...files.keys()]);
    storage.dispose();
  });

  it('rolls back a failed rename and retries from the original verified bytes on refresh', async () => {
    const { idb, data, state } = storeFixture([record('old')]);
    state.failures = 1;
    const { manager } = managerFor(() => { throw new Error('unexpected download'); }, idb);
    await manager.loadManifest();
    await manager.clearCache(undefined, { staleOnly: true });
    expect([...data.keys()]).toEqual(['old']);
    expect(await manager.getBlob('old')).toBeNull();
    expect((await manager.getCacheSummary()).totalCachedFiles).toBe(0);
    await manager.loadManifest();
    expect([...data.keys()]).toEqual([path]);
    expect(await manager.getText(path)).toBe(payload);
    manager.dispose();
  });

  it('validates all entries, bundle totals and dependencies before moving any cached paths', async () => {
    const { idb, data, state } = storeFixture([record('old')]);
    const files = manifest();
    const { manager } = managerFor(() => Response.json({ n: 1 }), idb, files);
    files.bundles.core.fileCount++;
    await expect(manager.loadManifest()).rejects.toThrow(AssetIntegrityError);
    files.bundles.core.fileCount--;
    files.bundles.core.dependencies.push('missing');
    await expect(manager.loadManifest()).rejects.toThrow(AssetIntegrityError);
    files.bundles.core.dependencies = [];
    files.venues = [{ id: 'studio', labelKey: 'studio', envPath: 'missing.hdr' }];
    await expect(manager.loadManifest()).rejects.toThrow(AssetIntegrityError);
    files.venues = [{ id: 'none', labelKey: 'none' }];
    files.files[0].path = 'manifest.json';
    await expect(manager.loadManifest()).rejects.toThrow(AssetIntegrityError);
    expect(state.writes).toBe(0);
    expect([...data.keys()]).toEqual(['old']);
    expect(manager.getManifest()).toBeNull();
    manager.dispose();
  });

  it('does not migrate a size-corrupt payload or a different declared type despite identical hash metadata', async () => {
    const { idb, data } = storeFixture([
      { ...record('bad'), blob: new Blob(['truncated'], { type: 'application/json' }) },
      { ...record('binary'), contentType: 'application/octet-stream', blob: new Blob([payload], { type: 'application/octet-stream' }) },
    ]);
    const { manager } = managerFor(() => Response.json({ n: 1 }), idb);
    const loaded = await manager.loadStage0Core();
    expect(loaded.downloadedFileCount).toBe(1);
    expect(data.has('bad')).toBe(false);
    expect(data.has('binary')).toBe(true);
    expect(await manager.clearCache(undefined, { staleOnly: true })).toBe(1);
    expect([...data.keys()]).toEqual([path]);
    manager.dispose();
  });

  it('orders clears and evictions after queued writes and allows subsequent downloads', async () => {
    const { idb, data } = storeFixture();
    const storage = new AssetStorage({ indexedDB: idb });
    const write = (name: string) => storage.put(entry(name), record(name).blob);
    const results = await Promise.all([write('a'), write('b'), storage.clearAll(), write('c'), write('d'), storage.deletePath('d')]);
    expect(results[2]).toBe(2);
    expect([...data.keys()]).toEqual(['c']);
    expect((await storage.getAllMeta()).map(m => m.path)).toEqual(['c']);
    storage.dispose();
  });

  it('drops pending writes and releases an IndexedDB connection opened after disposal', async () => {
    const { idb, state, data } = storeFixture();
    const storage = new AssetStorage({ indexedDB: idb });
    const opening = storage.init();
    const putting = storage.put(entry(), record().blob);
    storage.dispose();
    await Promise.all([opening, putting]);
    expect(state.closed).toBe(true);
    expect(data.size).toBe(0);
    expect(await storage.getRecord(path)).toBeNull();
    expect(await storage.getAllMeta()).toEqual([]);
  });

  it('keeps a failed quota write out of memory after disposal', async () => {
    const { idb, state } = storeFixture();
    state.failures = 1;
    const storage = new AssetStorage({ indexedDB: idb });
    state.onPut = () => storage.dispose();
    await storage.put(entry(), record().blob);
    expect(state.writes).toBe(1);
    expect(await storage.getRecord(path)).toBeNull();
  });

  it.each(['clear', 'dispose'])('does not restore a late lazy download or URL after %s', async operation => {
    const { idb, data } = storeFixture();
    let finish!: (response: Response) => void;
    const late = new Promise<Response>(resolve => { finish = resolve; });
    let fetched!: () => void;
    const started = new Promise<void>(resolve => { fetched = resolve; });
    const manager = new AssetManager({ indexedDB: idb, fetchImpl: async input => {
      if (String(input).endsWith('/manifest.json')) return Response.json(manifest());
      fetched();
      return late;
    } });
    await manager.loadManifest();
    const pending = manager.getObjectUrl(path);
    await started;
    if (operation === 'clear') await manager.clearCache();
    else manager.dispose();
    finish(Response.json({ n: 1 }));
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(data.size).toBe(0);
    manager.dispose();
  });

  it.each([
    ['short', payload.slice(1), 'application/json', /Size mismatch/],
    ['long', payload + '!', 'application/json', /Size mismatch/],
    ['MIME', payload, 'text/html; charset=utf-8', /MIME mismatch/],
    ['digest', wrong, 'application/json', /SHA-256 mismatch/],
  ] as const)('rejects %s data consistently, including plain HTTP LAN', async (_case, body, mime, reason) => {
    vi.stubGlobal('crypto', {});
    const { manager } = managerFor(() => new Response(body, { headers: { 'Content-Type': mime } }));
    await expect(manager.loadStage0Core()).rejects.toThrow(reason);
    await expect(manager.getText(path)).rejects.toThrow(reason);
    await expect(manager.getJson(path)).rejects.toThrow(reason);
    await expect(resolveAssetObjectUrl(path, new Map(), manager)).rejects.toThrow(reason);
    await expect(manager.refetchAsset(path)).rejects.toThrow(reason);
    await expect(manager.storeRepairedAsset(path, new TextEncoder().encode(body).buffer, mime)).rejects.toThrow(reason);
    expect((await manager.getCacheSummary()).totalCachedFiles).toBe(0);
    manager.dispose();
  });

  it('rejects an oversized manifest before any blob fetch and retains the last valid directory', async () => {
    const files = manifest();
    const { manager, fetchImpl } = managerFor(() => Response.json({ n: 1 }), undefined, files);
    const original = await manager.loadManifest();
    files.files[0].sizeBytes = 26_214_401;
    files.maxSingleFileBytes = 99_000_000;
    await expect(manager.loadManifest()).rejects.toThrow(AssetIntegrityError);
    expect(manager.getManifest()).toBe(original);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    manager.dispose();
  });

  it('stops an overrun before reading the rest of the stream', async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(50)); }, cancel,
    }));
    await expect(readAssetResponse(entry(), response)).rejects.toThrow(/Size mismatch/);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it.each(['application/json; charset=utf-8', 'application/octet-stream', 'text/plain', 'TEXT/JSON'])
    ('verifies decompressed bytes with a compatible static-host MIME (%s)', async (type) => {
      const response = new Response(payload, { headers: { 'Content-Type': type, 'Content-Length': '250', 'Content-Encoding': 'br' } });
      expect(new TextDecoder().decode(await readAssetResponse(entry(), response))).toBe(payload);
    });

  it('evicts size-corrupt records on preload and self-heals unparseable persisted blobs on lazy decode without rehashing healthy records', async () => {
    const sizeCorrupt = { ...record(), blob: new Blob(['bad-size-payload'], { type: 'application/json' }) };
    const healthy = record('healthy', '{"n":3}');
    const healthyArrayBufSpy = vi.spyOn(healthy.blob, 'arrayBuffer');
    const { data, idb } = storeFixture([sizeCorrupt, healthy]);
    const { manager, fetchImpl } = managerFor(() => Response.json({ n: 1 }), idb);
    const result = await manager.loadStage0Core();
    expect(result.downloadedFileCount).toBe(1);
    expect(await data.get(path)!.blob.text()).toBe(payload);
    expect(data.has('healthy')).toBe(true);
    // Schema v3 startup scan MUST NOT read/rehash healthy blobs into ArrayBuffers.
    expect(healthyArrayBufSpy).not.toHaveBeenCalled();
    // Corrupt JSON on disk of the exact same byte length self-heals on decode failure.
    data.set(path, { ...record(), blob: new Blob(['!'.repeat(payload.length)], { type: 'application/json' }) });
    expect(await manager.getJson(path)).toEqual({ n: 1 });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    manager.dispose();
  });

  it('evicts the least recently read unprotected record once and keeps the in-flight batch', async () => {
    const { idb, state, data } = storeFixture([record('requested', payload, 1), record('hot', payload, 2), record('cold', payload, 3)]);
    const storage = new AssetStorage({ indexedDB: idb });
    await storage.getRecord('hot');
    state.failures = 1;
    await storage.put(entry(), record().blob, new Set(['requested']));
    expect(state.writes).toBe(2);
    expect(state.evicted).toEqual(['cold']);
    expect(data.has(path)).toBe(true);
    expect(await storage.hasBlob('cold')).toBe(false);
    expect(await storage.hasBlob('hot')).toBe(true);
    storage.dispose();
  });

  it('rolls back failed eviction and gives the memory version precedence over stale disk data', async () => {
    const { idb, state, data } = storeFixture([record('sibling'), record(path, wrong)]);
    const storage = new AssetStorage({ indexedDB: idb });
    state.failures = 2;
    await storage.put(entry(), record().blob);
    expect(state.writes).toBe(2);
    expect(state.evicted).toEqual([]);
    expect(data.has('sibling')).toBe(true);
    expect(await data.get(path)!.blob.text()).toBe(wrong);
    expect(await (await storage.getBlob(path))?.text()).toBe(payload);
    expect((await storage.getMeta(path))?.sha256).toBe(entry().sha256);
    storage.dispose();
  });
});

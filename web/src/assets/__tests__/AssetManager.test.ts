import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { AssetLoadProgress, AssetManifest } from '@/contracts';
import {
  ASSET_CACHE_DB_NAME,
  ASSET_CACHE_SCHEMA_VERSION,
  AssetStorage,
  type CachedAssetRecord,
} from '../assetDb';
import { AssetManager } from '../AssetManager';
import { formatBytes, formatSpeed } from '../format';

function hash(body: string): string {
  return createHash('sha256').update(body).digest('hex');
}

function dataFor(hello = 'world') {
  return {
    'i18n/zh-CN.json': {
      bundleId: 'core',
      stage: 0 as const,
      contentType: 'application/json',
      body: JSON.stringify({ hello }),
    },
    'i18n/en-US.json': {
      bundleId: 'core',
      stage: 0 as const,
      contentType: 'application/json',
      body: JSON.stringify({ greeting: 'hello' }),
    },
    'arenas/shared/floor.webp': {
      bundleId: 'shared_arena_textures',
      stage: 1 as const,
      contentType: 'image/webp',
      body: 'tex-bytes-0123456789',
    },
    'environments/shenzhen_bay_sports_center_gymnasium/stadium.glb': {
      bundleId: 'venue_shenzhen_bay_sports_center_gymnasium',
      stage: 1 as const,
      contentType: 'model/gltf-binary',
      body: 'studio-glb-bytes',
    },
    'arenas/rmuc2027_7v7/field.glb': {
      bundleId: 'arena_rmuc2027_7v7',
      stage: 1 as const,
      contentType: 'model/gltf-binary',
      body: 'rmuc-field-bytes-payload',
    },
    'audio/bgm/match_loop.mp3': {
      bundleId: 'audio_bgm',
      stage: 3 as const,
      contentType: 'audio/mpeg',
      body: 'mp3-match-loop-data',
    },
  };
}

function responseFor(url: string): Response {
  const files = dataFor();
  const path = url.split('?')[0].slice('./assets/'.length) as keyof typeof files;
  return makeStreamingResponse(files[path].body, files[path].contentType);
}

function makeManifest(hello?: string): AssetManifest {
  const files = Object.entries(dataFor(hello)).map(([path, item]) => ({
    path,
    sizeBytes: new TextEncoder().encode(item.body).byteLength,
    sha256: hash(item.body),
    contentType: item.contentType,
    bundleId: item.bundleId,
    stage: item.stage,
  }));

  const bundleSize = (id: string) =>
    files.filter((f) => f.bundleId === id).reduce((s, f) => s + f.sizeBytes, 0);
  const bundleCount = (id: string) => files.filter((f) => f.bundleId === id).length;

  return {
    schemaVersion: 1,
    appVersion: '0.1.0',
    generatedAtIso: '2026-12-25T17:35:00.000Z',
    maxSingleFileBytes: 26_214_400,
    totalBytes: files.reduce((s, f) => s + f.sizeBytes, 0),
    bundles: {
      core: {
        id: 'core',
        labelKey: 'assetBundle.core',
        stage: 0,
        kind: 'core',
        totalBytes: bundleSize('core'),
        fileCount: bundleCount('core'),
        dependencies: [],
      },
      shared_arena_textures: {
        id: 'shared_arena_textures',
        labelKey: 'assetBundle.sharedArenaTextures',
        stage: 1,
        kind: 'arena',
        totalBytes: bundleSize('shared_arena_textures'),
        fileCount: bundleCount('shared_arena_textures'),
        dependencies: ['core'],
      },
      venue_shenzhen_bay_sports_center_gymnasium: {
        id: 'venue_shenzhen_bay_sports_center_gymnasium',
        labelKey: 'venue.shenzhen_bay_sports_center_gymnasium.label',
        stage: 1,
        kind: 'venue',
        totalBytes: bundleSize('venue_shenzhen_bay_sports_center_gymnasium'),
        fileCount: bundleCount('venue_shenzhen_bay_sports_center_gymnasium'),
        dependencies: ['core'],
      },
      arena_rmuc2027_7v7: {
        id: 'arena_rmuc2027_7v7',
        labelKey: 'arena.rmuc2027_7v7.label',
        stage: 1,
        kind: 'arena',
        totalBytes: bundleSize('arena_rmuc2027_7v7'),
        fileCount: bundleCount('arena_rmuc2027_7v7'),
        dependencies: ['core', 'shared_arena_textures', 'venue_shenzhen_bay_sports_center_gymnasium'],
      },
      audio_bgm: {
        id: 'audio_bgm',
        labelKey: 'assetBundle.audioBgm',
        stage: 3,
        kind: 'audio',
        totalBytes: bundleSize('audio_bgm'),
        fileCount: bundleCount('audio_bgm'),
        dependencies: ['core'],
      },
    },
    files,
  };
}

function makeStreamingResponse(payload: string, contentType = 'application/octet-stream'): Response {
  const bytes = new TextEncoder().encode(payload);
  const mid = Math.max(1, Math.floor(bytes.byteLength / 2));
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice(0, mid));
      if (mid < bytes.byteLength) {
        controller.enqueue(bytes.slice(mid));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': contentType },
  });
}

describe('AssetManager', () => {
  it('loads Stage 0, hits cache with 0 file fetches on reload, and incrementally updates only changed SHA-256 files', async () => {
    let activeManifest = makeManifest();
    const filePayloads = new Map<string, string>([
      ['./assets/i18n/zh-CN.json', JSON.stringify({ hello: 'world' })],
      ['./assets/i18n/en-US.json', JSON.stringify({ greeting: 'hello' })],
    ]);
    const manifestCacheModes: Array<RequestCache | undefined> = [];
    const fetchedAssetUrls: string[] = [];

    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === './assets/manifest.json') {
        manifestCacheModes.push(init?.cache);
        return new Response(JSON.stringify(activeManifest), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      fetchedAssetUrls.push(url);
      const body = filePayloads.get(url.split('?')[0]);
      if (body === undefined) {
        return new Response('Not found', { status: 404 });
      }
      return makeStreamingResponse(body, 'application/json');
    });

    const manager = new AssetManager({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      forceMemory: true,
    });

    const progressEvents: AssetLoadProgress[] = [];
    manager.onProgress((p) => {
      if (p) progressEvents.push(p);
    });

    // 1) Initial Stage 0 load downloads both core files.
    const first = await manager.loadStage0Core();
    expect(first.totalFileCount).toBe(2);
    expect(first.downloadedFileCount).toBe(2);
    expect(first.cachedFileCount).toBe(0);
    expect(first.updatedFileCount).toBe(0);
    expect(fetchedAssetUrls).toHaveLength(2);
    expect(manifestCacheModes[0]).toBe('no-store');
    expect(progressEvents.some((p) => p.percent === 100)).toBe(true);
    expect(await manager.getJson('i18n/zh-CN.json')).toEqual({ hello: 'world' });

    // 2) Second Stage 0 load with identical SHA-256 hits cache: 0 asset file network fetches.
    fetchedAssetUrls.length = 0;
    const second = await manager.loadStage0Core();
    expect(second.totalFileCount).toBe(2);
    expect(second.cachedFileCount).toBe(2);
    expect(second.downloadedFileCount).toBe(0);
    expect(second.updatedFileCount).toBe(0);
    expect(fetchedAssetUrls).toHaveLength(0);
    expect(manifestCacheModes[1]).toBe('no-store');

    // 3) Mutate SHA-256 for ONLY `i18n/zh-CN.json` -> incremental re-fetch of ONLY that file.
    activeManifest = makeManifest('updated-v2');
    filePayloads.set('./assets/i18n/zh-CN.json', JSON.stringify({ hello: 'updated-v2' }));
    fetchedAssetUrls.length = 0;

    const third = await manager.loadStage0Core();
    expect(third.totalFileCount).toBe(2);
    expect(third.cachedFileCount).toBe(1);
    expect(third.downloadedFileCount).toBe(1);
    expect(third.updatedFileCount).toBe(1);
    expect(fetchedAssetUrls).toEqual(['./assets/i18n/zh-CN.json?v=' + activeManifest.files[0].sha256.slice(0, 8)]);
    expect(await manager.getJson('i18n/zh-CN.json')).toEqual({ hello: 'updated-v2' });

    manager.dispose();
  });

  it('resolves transitive dependencies, tracks cache summary, and supports clearCache per bundle', async () => {
    const manifest = makeManifest();
    const fetched: string[] = [];

    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === './assets/manifest.json') {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      fetched.push(url);
      return responseFor(url);
    });

    const manager = new AssetManager({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      forceMemory: true,
    });

    const result = await manager.loadBundleWithDeps('arena_rmuc2027_7v7', { blocking: false });
    expect(result.bundleIds).toEqual([
      'core',
      'shared_arena_textures',
      'venue_shenzhen_bay_sports_center_gymnasium',
      'arena_rmuc2027_7v7',
    ]);
    expect(result.downloadedFileCount).toBe(5);
    expect(fetched).toHaveLength(5);

    const summary = await manager.getCacheSummary();
    expect(summary.totalCachedFiles).toBe(5);
    const rmuc = summary.bundles.find((b) => b.bundleId === 'arena_rmuc2027_7v7');
    expect(rmuc?.isComplete).toBe(true);
    const bgm = summary.bundles.find((b) => b.bundleId === 'audio_bgm');
    expect(bgm?.isComplete).toBe(false);

    const removed = await manager.clearCache('venue_shenzhen_bay_sports_center_gymnasium');
    expect(removed).toBe(1);

    const afterClear = await manager.getCacheSummary();
    expect(afterClear.totalCachedFiles).toBe(4);
    expect(afterClear.bundles.find((b) => b.bundleId === 'venue_shenzhen_bay_sports_center_gymnasium')?.isComplete).toBe(
      false,
    );
    expect(afterClear.bundles.find((b) => b.bundleId === 'core')?.isComplete).toBe(true);

    manager.dispose();
  });

  it('supports cancellation via AbortSignal and silent Stage 3 audio prefetch', async () => {
    const manifest = makeManifest();
    let shouldFailAudio = true;

    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === './assets/manifest.json') {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      if (init?.signal?.aborted) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      }
      if (url.includes('match_loop.mp3') && shouldFailAudio) {
        return new Response('server busy', { status: 503 });
      }
      return responseFor(url);
    });

    const manager = new AssetManager({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      forceMemory: true,
    });

    await manager.loadStage0Core();

    // Silent Stage 3 prefetch does not throw when audio fails.
    const failedPrefetch = await manager.prefetchStage3Audio({ deferToIdle: false });
    expect(failedPrefetch?.failedFiles).toEqual(['audio/bgm/match_loop.mp3']);

    // Retry succeeds cleanly.
    shouldFailAudio = false;
    const okPrefetch = await manager.prefetchStage3Audio({ deferToIdle: false });
    expect(okPrefetch?.failedFiles).toEqual([]);
    expect(okPrefetch?.downloadedFileCount).toBe(1);

    // Pre-aborted signal returns cancelled result cleanly.
    const controller = new AbortController();
    controller.abort();
    const cancelled = await manager.loadBundleWithDeps('arena_rmuc2027_7v7', {
      blocking: false,
      forceManifestRefresh: false,
      signal: controller.signal,
    });
    expect(cancelled.cancelled).toBe(true);

    manager.dispose();
  });

  it('shares a low-priority transfer with playback and lets playback finish when prefetch is cancelled', async () => {
    const track = 'audio/bgm/match_loop.mp3';
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const musicRequests: RequestInit[] = [];
    const manager = new AssetManager({
      forceMemory: true,
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.endsWith('manifest.json')) return Response.json(makeManifest());
        if (url.includes(track)) {
          musicRequests.push(init!);
          await gate;
        }
        return responseFor(url);
      },
    });
    try {
      await manager.loadStage0Core();
      const controller = new AbortController();
      const prefetch = manager.prefetchStage3Audio({ signal: controller.signal });
      await vi.waitFor(() => expect(musicRequests).toHaveLength(1));
      expect(musicRequests[0].priority).toBe('low');
      const play = manager.getBlob(track);
      await new Promise((resolve) => setTimeout(resolve, 0));
      controller.abort();
      expect((await prefetch)?.cancelled).toBe(true);
      expect(musicRequests[0].signal?.aborted).toBe(false);
      release();
      expect(await (await play)?.text()).toBe(dataFor()[track].body);
      expect(musicRequests).toHaveLength(1);
    } finally {
      release();
      manager.dispose();
    }
  });

  it('checks the cache again when a queued file has finished loading on demand', async () => {
    const previewFile = 'arenas/rmuc2027_7v7/field.glb';
    let fieldRequests = 0;
    const manager = new AssetManager({
      forceMemory: true,
      concurrency: 1,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith('manifest.json')) return Response.json(makeManifest());
        if (url.includes('arenas/shared/floor.webp')) await manager.getArrayBuffer(previewFile);
        if (url.includes(previewFile)) fieldRequests += 1;
        return responseFor(url);
      },
    });
    try {
      const loaded = await manager.loadBundleWithDeps('arena_rmuc2027_7v7');
      expect(fieldRequests).toBe(1);
      expect(loaded).toMatchObject({ cachedFileCount: 1, downloadedFileCount: 4 });
      expect(loaded.cachedBytes + loaded.downloadedBytes).toBe(loaded.totalBytes);
    } finally {
      manager.dispose();
    }
  });

  it('hands off a pending 7V7 preview without clearing entry progress or transferring the field twice', async () => {
    const events: Array<AssetLoadProgress | null> = [];
    const requests: AbortSignal[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const manager = new AssetManager({
      forceMemory: true,
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.endsWith('manifest.json')) return Response.json(makeManifest());
        if (url.includes('field.glb')) {
          requests.push(init!.signal!);
          await gate;
        }
        return responseFor(url);
      },
    });
    try {
      await manager.loadStage0Core();
      manager.onProgress(p => events.push(p));
      const options = { forceManifestRefresh: false, blocking: false, clearOnComplete: false };
      const preview = manager.loadBundleWithDeps('arena_rmuc2027_7v7', { ...options, phaseLabel: 'preview' });
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      const entry = manager.loadBundlesWithDeps(['audio_bgm', 'arena_rmuc2027_7v7'], {
        ...options, phaseLabel: 'entry', concurrency: 1,
      });
      expect((await preview).cancelled).toBe(true);
      await vi.waitFor(() => expect(events.some(p => p?.phaseLabel === 'entry')).toBe(true));
      expect.soft(requests[0].aborted).toBe(false);
      release();
      const result = await entry;
      expect(result.cancelled).toBe(false);
      expect.soft(requests).toHaveLength(1);
      const progress = events.slice(events.findIndex(p => p?.phaseLabel === 'entry'));
      expect(progress.map(p => p?.phaseLabel)).not.toContain(undefined);
      expect(result.cachedFileCount + result.downloadedFileCount).toBe(result.totalFileCount);
      events.length = 0;
      const again = await manager.loadBundleWithDeps('arena_rmuc2027_7v7', {
        ...options, skipEmitWhenFullyCached: true,
      });
      expect(again.downloadedBytes).toBe(0);
      expect(events).toEqual([]);
      expect(requests).toHaveLength(1);
    } finally {
      release();
      manager.dispose();
    }
  });

  it('aborts unneeded files when a cached destination replaces a foreground load', async () => {
    const events: Array<AssetLoadProgress | null> = [];
    let pending: AbortSignal | undefined;
    const manager = new AssetManager({
      forceMemory: true,
      fetchImpl: async (input, init) => {
        const url = String(input);
        if (url.endsWith('manifest.json')) return Response.json(makeManifest());
        if (url.includes('field.glb')) {
          pending = init!.signal!;
          await new Promise((_, reject) => pending!.addEventListener('abort', () => reject(pending!.reason)));
        }
        return responseFor(url);
      },
    });
    try {
      await manager.loadStage0Core();
      const preview = manager.loadBundleWithDeps('arena_rmuc2027_7v7', { forceManifestRefresh: false });
      await vi.waitFor(() => expect(pending).toBeDefined());
      manager.onProgress(p => events.push(p));
      const stale = await manager.loadBundleWithDeps('core', {
        forceManifestRefresh: false, signal: AbortSignal.abort(), phaseLabel: 'obsolete',
      });
      expect(stale.cancelled).toBe(true);
      expect(pending!.aborted).toBe(false);
      expect(events.some(p => p?.phaseLabel === 'obsolete')).toBe(false);
      await manager.loadBundleWithDeps('core', {
        forceManifestRefresh: false, clearOnComplete: false, phaseLabel: 'return',
      });
      expect(pending!.aborted).toBe(true);
      expect((await preview).cancelled).toBe(true);
      expect(events.at(-1)?.phaseLabel).toBe('return');
    } finally {
      manager.dispose();
    }
  });

  it('formats byte sizes and transfer speeds clearly', () => {
    expect(formatBytes(0)).toBe('0.00 MB');
    expect(formatBytes(512 * 1024)).toBe('512.0 KB');
    expect(formatBytes(2.5 * 1024 * 1024)).toBe('2.50 MB');
    expect(formatSpeed(0)).toBe('0.0 MB/s');
    expect(formatSpeed(3.4 * 1024 * 1024)).toBe('3.4 MB/s');
  });

  it('loads multiple root bundles with unified maxPercent scaling, clearOnComplete=false, and skipEmitWhenFullyCached=true', async () => {
    const manifest = makeManifest();
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === './assets/manifest.json') {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      return responseFor(url);
    });

    const manager = new AssetManager({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      forceMemory: true,
    });

    const events: Array<AssetLoadProgress | null> = [];
    manager.onProgress((p) => events.push(p));

    const first = await manager.loadBundlesWithDeps(['core', 'arena_rmuc2027_7v7'], {
      blocking: true,
      primaryBundleId: 'arena_rmuc2027_7v7',
      maxPercent: 95,
      clearOnComplete: false,
    });
    expect(first.downloadedFileCount).toBe(5);
    expect(first.totalBytes).toBeGreaterThan(0);
    // Ended at 95% and did NOT emit null because clearOnComplete=false
    const nonNull = events.filter((e): e is AssetLoadProgress => e !== null);
    expect(nonNull[nonNull.length - 1]?.percent).toBe(95);
    const readyFiles = nonNull.map(p => p.cachedFileCount + p.downloadedFileCount!);
    expect([...new Set(readyFiles)]).toEqual([0, 1, 2, 3, 4, 5]);
    expect(events[events.length - 1]).not.toBeNull();

    // Second call with skipEmitWhenFullyCached=true emits ZERO progress events
    events.length = 0;
    const second = await manager.loadBundlesWithDeps(['core', 'arena_rmuc2027_7v7'], {
      blocking: false,
      skipEmitWhenFullyCached: true,
    });
    expect(second.cachedFileCount).toBe(5);
    expect(second.downloadedFileCount).toBe(0);
    expect(events).toHaveLength(0);

    manager.dispose();
  });

  it('uses single-path IndexedDB (simmaster-assets, schema v2) atomically without touching CacheStorage, and auto-rebuilds on schema mismatch/corrupt open', async () => {
    class MockSingleStoreIdb {
      readonly dbs = new Map<
        string,
        { version: number; stores: Map<string, Map<string, unknown>> }
      >();
      readonly deletedDbs: string[] = [];
      failFirstOpenWithVersionError = false;
      openAttempts = 0;

      seed(dbName: string, version: number, storeName: string, entries: Array<[string, unknown]>) {
        const store = new Map<string, unknown>(entries);
        this.dbs.set(dbName, { version, stores: new Map([[storeName, store]]) });
      }

      deleteDatabase(name: string): IDBOpenDBRequest {
        this.deletedDbs.push(name);
        this.dbs.delete(name);
        const req = {
          onsuccess: null as (() => void) | null,
          onerror: null as (() => void) | null,
          onblocked: null as (() => void) | null,
        };
        queueMicrotask(() => req.onsuccess?.());
        return req as unknown as IDBOpenDBRequest;
      }

      open(name: string, version = 1): IDBOpenDBRequest {
        this.openAttempts += 1;
        const req = {
          result: null as unknown as IDBDatabase,
          error: null as Error | null,
          onupgradeneeded: null as ((ev: { oldVersion: number }) => void) | null,
          onsuccess: null as (() => void) | null,
          onerror: null as (() => void) | null,
          onblocked: null as (() => void) | null,
        };

        queueMicrotask(() => {
          if (this.failFirstOpenWithVersionError) {
            this.failFirstOpenWithVersionError = false;
            const err = new Error('VersionError: existing version higher');
            err.name = 'VersionError';
            req.error = err;
            req.onerror?.();
            return;
          }

          let entry = this.dbs.get(name);
          const oldVersion = entry?.version ?? 0;
          if (entry && version < entry.version) {
            const err = new Error('VersionError');
            err.name = 'VersionError';
            req.error = err;
            req.onerror?.();
            return;
          }
          if (!entry) {
            entry = { version, stores: new Map() };
            this.dbs.set(name, entry);
          }

          const db = {
            get objectStoreNames() {
              const names = Array.from(entry!.stores.keys());
              return Object.assign(names, {
                contains: (storeName: string) => entry!.stores.has(storeName),
              });
            },
            createObjectStore: (storeName: string) => {
              if (!entry!.stores.has(storeName)) entry!.stores.set(storeName, new Map());
              return { createIndex: () => {} };
            },
            deleteObjectStore: (storeName: string) => {
              entry!.stores.delete(storeName);
            },
            transaction: (storeName: string) => {
              const backing = entry!.stores.get(storeName)!;
              const tx = {
                oncomplete: null as (() => void) | null,
                onerror: null as (() => void) | null,
                onabort: null as (() => void) | null,
                objectStore: () => ({
                  put: (rec: CachedAssetRecord) => {
                    backing.set(rec.path, rec);
                    queueMicrotask(() => tx.oncomplete?.());
                  },
                  get: (key: string) => {
                    const getReq = {
                      result: backing.get(key),
                      onsuccess: null as (() => void) | null,
                      onerror: null as (() => void) | null,
                    };
                    queueMicrotask(() => getReq.onsuccess?.());
                    return getReq;
                  },
                  getAll: () => {
                    const getAllReq = {
                      result: Array.from(backing.values()),
                      onsuccess: null as (() => void) | null,
                      onerror: null as (() => void) | null,
                    };
                    queueMicrotask(() => getAllReq.onsuccess?.());
                    return getAllReq;
                  },
                  delete: (key: string) => {
                    backing.delete(key);
                    queueMicrotask(() => tx.oncomplete?.());
                  },
                  clear: () => {
                    backing.clear();
                    queueMicrotask(() => tx.oncomplete?.());
                  },
                }),
              };
              return tx;
            },
            close: () => {},
          } as unknown as IDBDatabase;

          req.result = db;
          if (oldVersion !== version) {
            entry.version = version;
            req.onupgradeneeded?.({ oldVersion });
          }
          req.onsuccess?.();
        });

        return req as unknown as IDBOpenDBRequest;
      }
    }

    // Even if CacheStorage exists globally, AssetStorage MUST NEVER call caches.open()!
    const cacheOpenSpy = vi.fn();
    const g = globalThis as unknown as { caches?: { open: typeof cacheOpenSpy } };
    const origCaches = g.caches;
    g.caches = { open: cacheOpenSpy };

    try {
      // 1) Corrupted / VersionError on open -> silently deletes & rebuilds `simmaster-assets`
      const idb = new MockSingleStoreIdb();
      idb.seed(ASSET_CACHE_DB_NAME, 99, 'stale_store', [['old.glb', { broken: true }]]);
      idb.failFirstOpenWithVersionError = true;

      const storage = new AssetStorage({ indexedDB: idb as unknown as IDBFactory });
      await storage.init();

      expect(storage.getDbName()).toBe('simmaster-assets');
      expect(storage.getBackend()).toBe('indexeddb');
      expect(idb.deletedDbs).toContain('simmaster-assets');
      expect(cacheOpenSpy).not.toHaveBeenCalled();

      // 2) Single-transaction atomic put/get/delete with required fields
      const blob = new Blob(['mesh-data-123'], { type: 'model/gltf-binary' });
      await storage.put(
        {
          path: 'arenas/rmuc2027_7v7/field.glb',
          sha256: hash('mesh-data-123'),
          sizeBytes: blob.size,
          bundleId: 'arena_rmuc2027_7v7',
          contentType: 'model/gltf-binary',
        },
        blob,
      );

      const stored = await storage.getRecord('arenas/rmuc2027_7v7/field.glb');
      expect(stored).not.toBeNull();
      expect(stored!.path).toBe('arenas/rmuc2027_7v7/field.glb');
      expect(stored!.sha256).toBe(hash('mesh-data-123'));
      expect(stored!.sizeBytes).toBe(blob.size);
      expect(stored!.contentType).toBe('model/gltf-binary');
      expect(stored!.schemaVersion).toBe(ASSET_CACHE_SCHEMA_VERSION);
      expect(typeof stored!.updatedAt).toBe('number');
      expect(stored!.blob).toBe(blob);

      // 3) Internal schemaVersion mismatch silently clears & rebuilds store cleanly
      const rawStore = idb.dbs.get(ASSET_CACHE_DB_NAME)!.stores.get('assets')!;
      rawStore.set('arenas/rmuc2027_7v7/field.glb', {
        ...stored!,
        schemaVersion: 1,
      });
      expect(await storage.getRecord('arenas/rmuc2027_7v7/field.glb')).toBeNull();
      expect(rawStore.size).toBe(0);

      storage.dispose();
    } finally {
      if (origCaches === undefined) delete g.caches;
      else g.caches = origCaches;
    }
  });

  it('supports evictCachedAsset, refetchAsset, and resolveUrl({ forceRefresh: true }) for corrupt-blob self-heal', async () => {
    let manifest = makeManifest('corrupt-v1');
    let version = 1;
    const fetchedUrls: string[] = [];

    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === './assets/manifest.json') {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      fetchedUrls.push(url);
      if (!url.includes('i18n/zh-CN.json')) return responseFor(url);
      return makeStreamingResponse(
        JSON.stringify({ hello: version === 1 ? 'corrupt-v1' : 'healed-v2' }),
        'application/json',
      );
    });

    const manager = new AssetManager({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      forceMemory: true,
    });

    expect(manager.getManifestUrl()).toBe('./assets/manifest.json');
    await manager.loadStage0Core();
    expect(await manager.getJson('i18n/zh-CN.json')).toEqual({ hello: 'corrupt-v1' });

    // Evict ONLY i18n/zh-CN.json — i18n/en-US.json stays cached
    await manager.evictCachedAsset('i18n/zh-CN.json');
    const summaryAfterEvict = await manager.getCacheSummary();
    expect(summaryAfterEvict.totalCachedFiles).toBe(1);

    // Refetch fresh copy from network origin (?v=<sha8>)
    version = 2;
    manifest = makeManifest('healed-v2');
    await manager.loadManifest();
    fetchedUrls.length = 0;
    const refreshedUrl = await manager.resolveUrl('i18n/zh-CN.json', { forceRefresh: true });
    expect(refreshedUrl).toBeTruthy();
    expect(fetchedUrls).toEqual(['./assets/i18n/zh-CN.json?v=' + manifest.files[0].sha256.slice(0, 8)]);
    expect(await manager.getJson('i18n/zh-CN.json')).toEqual({ hello: 'healed-v2' });

    manager.dispose();
  });

  it('auto self-heals corrupt cached JSON in getJson/decodeWithSelfHeal without evicting healthy siblings', async () => {
    const manifest = makeManifest('repaired-ok');
    const fetchedUrls: Array<{ url: string; cache?: RequestCache }> = [];

    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === './assets/manifest.json') {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      fetchedUrls.push({ url, cache: init?.cache });
      if (url.startsWith('./assets/i18n/zh-CN.json')) {
        return makeStreamingResponse(
          JSON.stringify({ hello: 'repaired-ok' }),
          'application/json',
        );
      }
      return makeStreamingResponse(JSON.stringify({ greeting: 'hello' }), 'application/json');
    });

    const manager = new AssetManager({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      forceMemory: true,
    });

    await manager.loadStage0Core();
    const memory = (manager as unknown as { storage: { memRecords: Map<string, CachedAssetRecord> } }).storage.memRecords;
    const record = memory.get('i18n/zh-CN.json')!;
    record.blob = new Blob(['!'.repeat(record.sizeBytes)], { type: record.contentType });
    fetchedUrls.length = 0;

    // getJson detects corrupt cached JSON, evicts ONLY i18n/zh-CN.json, fetches the versioned URL with no-store, and repairs cache
    const healed = await manager.getJson<{ hello: string }>('i18n/zh-CN.json');
    expect(healed).toEqual({ hello: 'repaired-ok' });
    expect(fetchedUrls).toEqual([
      { url: './assets/i18n/zh-CN.json?v=' + manifest.files[0].sha256.slice(0, 8), cache: 'no-store' },
    ]);

    // Subsequent reads hit repaired cache with 0 network fetches, and sibling stayed cached throughout
    fetchedUrls.length = 0;
    expect(await manager.getJson('i18n/zh-CN.json')).toEqual({ hello: 'repaired-ok' });
    expect(await manager.getJson('i18n/en-US.json')).toEqual({ greeting: 'hello' });
    expect(fetchedUrls).toHaveLength(0);

    manager.dispose();
  });

  it('caches IndexedDB metadata in memory (zero repeated full-store scans) and reads each record at most once in getObjectUrl / getArrayBuffer', async () => {
    const manifest = makeManifest();
    const storeMap = new Map<string, CachedAssetRecord>();
    let getAllCalls = 0;
    let openCursorCalls = 0;
    let getCalls = 0;

    const fakeIdb = {
      deleteDatabase: () => {
        const req = { onsuccess: null as (() => void) | null, onerror: null, onblocked: null };
        queueMicrotask(() => req.onsuccess?.());
        return req as unknown as IDBOpenDBRequest;
      },
      open: () => {
        const req = {
          result: null as unknown as IDBDatabase,
          error: null,
          onupgradeneeded: null as ((ev: { oldVersion: number }) => void) | null,
          onsuccess: null as (() => void) | null,
          onerror: null,
          onblocked: null,
        };
        queueMicrotask(() => {
          const db = {
            objectStoreNames: Object.assign(['assets'], {
              contains: (name: string) => name === 'assets',
            }),
            createObjectStore: () => ({ createIndex: () => {} }),
            deleteObjectStore: () => {},
            transaction: () => {
              const tx = {
                oncomplete: null as (() => void) | null,
                onerror: null,
                onabort: null,
                objectStore: () => ({
                  put: (rec: CachedAssetRecord) => {
                    storeMap.set(rec.path, rec);
                    queueMicrotask(() => tx.oncomplete?.());
                  },
                  get: (key: string) => {
                    getCalls += 1;
                    const r = { result: storeMap.get(key), onsuccess: null as (() => void) | null, onerror: null };
                    queueMicrotask(() => r.onsuccess?.());
                    return r;
                  },
                  getAll: () => {
                    getAllCalls += 1;
                    const r = {
                      result: Array.from(storeMap.values()),
                      onsuccess: null as (() => void) | null,
                      onerror: null,
                    };
                    queueMicrotask(() => r.onsuccess?.());
                    return r;
                  },
                  openCursor: () => {
                    openCursorCalls += 1;
                    const values = Array.from(storeMap.values());
                    let idx = 0;
                    const r = { result: null as unknown, onsuccess: null as (() => void) | null, onerror: null };
                    const step = () => {
                      if (idx >= values.length) {
                        r.result = null;
                      } else {
                        const value = values[idx++];
                        r.result = { value, continue: () => queueMicrotask(step) };
                      }
                      r.onsuccess?.();
                    };
                    queueMicrotask(step);
                    return r;
                  },
                  delete: (key: string) => {
                    storeMap.delete(key);
                    queueMicrotask(() => tx.oncomplete?.());
                  },
                  clear: () => {
                    storeMap.clear();
                    queueMicrotask(() => tx.oncomplete?.());
                  },
                }),
              };
              return tx;
            },
            close: () => {},
          } as unknown as IDBDatabase;
          req.result = db;
          req.onsuccess?.();
        });
        return req as unknown as IDBOpenDBRequest;
      },
    } as unknown as IDBFactory;

    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const createObjectUrlSpy = vi.fn(() => 'blob:mock/asset-url');
    URL.createObjectURL = createObjectUrlSpy;
    URL.revokeObjectURL = vi.fn();

    try {
      const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === './assets/manifest.json') {
          return new Response(JSON.stringify(manifest), { status: 200 });
        }
        return responseFor(url);
      });

      const manager = new AssetManager({
        fetchImpl: fetchImpl as unknown as typeof fetch,
        indexedDB: fakeIdb,
      });

      await manager.loadBundleWithDeps('arena_rmuc2027_7v7', { blocking: false });
      expect(getAllCalls).toBe(1);
      expect(openCursorCalls).toBe(0);

      // Repeated getCacheSummary() + loadBundleWithDeps() hits in-memory metaCache with ZERO extra IDB scans or gets!
      const getsBefore = getCalls;
      await manager.getCacheSummary();
      await manager.getCacheSummary();
      await manager.getCacheSummary();
      const reloaded = await manager.loadBundleWithDeps('arena_rmuc2027_7v7', {
        blocking: false,
        forceManifestRefresh: false,
      });
      expect(reloaded.cachedFileCount).toBe(5);
      expect(openCursorCalls).toBe(0);
      expect(getAllCalls).toBe(1);
      expect(getCalls).toBe(getsBefore);

      // getObjectUrl() performs at most ONE IDB record read, and subsequent call hits objectUrls cache with ZERO IDB reads!
      const getsBeforeUrl = getCalls;
      const url1 = await manager.getObjectUrl('arenas/rmuc2027_7v7/field.glb');
      expect(url1).toBe('blob:mock/asset-url');
      expect(getCalls - getsBeforeUrl).toBe(1);

      const url2 = await manager.getObjectUrl('arenas/rmuc2027_7v7/field.glb');
      expect(url2).toBe('blob:mock/asset-url');
      expect(getCalls - getsBeforeUrl).toBe(1);

      // getArrayBuffer() reads Blob.arrayBuffer() directly without calling URL.createObjectURL
      createObjectUrlSpy.mockClear();
      const buf = await manager.getArrayBuffer('arenas/rmuc2027_7v7/field.glb');
      expect(buf).not.toBeNull();
      expect(buf!.byteLength).toBeGreaterThan(0);
      expect(createObjectUrlSpy).not.toHaveBeenCalled();

      manager.dispose();
    } finally {
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
    }
  });

  it('supports Electron localBundledMode: resolves local ./assets/ directly with 0 IndexedDB opens/writes, 0 blocking Splash downloads, and accurate cache summary', async () => {
    const manifest = makeManifest();
    const idbOpenSpy = vi.fn(() => {
      throw new Error('IndexedDB MUST NOT be opened in localBundledMode');
    });
    const idbDeleteSpy = vi.fn(() => {
      throw new Error('IndexedDB MUST NOT be deleted in localBundledMode');
    });
    const fakeIdb = {
      open: idbOpenSpy,
      deleteDatabase: idbDeleteSpy,
    } as unknown as IDBFactory;

    const fetchedUrls: string[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url === './assets/manifest.json') {
        return new Response(JSON.stringify(manifest), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === './assets/arenas/rmuc2027_7v7/field.glb') {
        return new Response('local-glb-bytes', {
          status: 200,
          headers: { 'Content-Type': 'model/gltf-binary' },
        });
      }
      if (url === './assets/i18n/zh-CN.json') {
        return new Response(JSON.stringify({ hello: 'local-electron' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('Not found', { status: 404 });
    });

    const origCreateObjectURL = URL.createObjectURL;
    const createObjectUrlSpy = vi.fn(() => 'blob:unexpected');
    URL.createObjectURL = createObjectUrlSpy;

    try {
      const manager = new AssetManager({
        fetchImpl: fetchImpl as unknown as typeof fetch,
        indexedDB: fakeIdb,
        localBundledMode: true,
      });

      const progressEvents: Array<AssetLoadProgress | null> = [];
      manager.onProgress((p) => progressEvents.push(p));

      // 1) loadStage0Core and loadBundleWithDeps only fetch manifest.json (0 blob downloads, 0 IDB calls, 0 blocking splash events)
      const stage0 = await manager.loadStage0Core({ blocking: true });
      expect(stage0.downloadedFileCount).toBe(0);
      expect(stage0.cachedFileCount).toBe(2);
      expect(stage0.totalFileCount).toBe(2);

      const arenaRes = await manager.loadBundleWithDeps('arena_rmuc2027_7v7', {
        blocking: false,
        forceManifestRefresh: false,
      });
      expect(arenaRes.downloadedFileCount).toBe(0);
      expect(arenaRes.cachedFileCount).toBe(5);
      expect(fetchedUrls).toEqual(['./assets/manifest.json']);
      expect(progressEvents.some((e) => Boolean(e && e.isBlocking))).toBe(false);

      // 2) Stage 3 audio prefetch is a fast no-op in localBundledMode
      expect(await manager.prefetchStage3Audio({ deferToIdle: false })).toBeNull();
      expect(fetchedUrls).toEqual(['./assets/manifest.json']);

      // 3) getObjectUrl resolves directly to ./assets/<path> without URL.createObjectURL or IndexedDB
      const fieldUrl = await manager.getObjectUrl('arenas/rmuc2027_7v7/field.glb');
      expect(fieldUrl).toBe('./assets/arenas/rmuc2027_7v7/field.glb');
      expect(createObjectUrlSpy).not.toHaveBeenCalled();

      // 4) getArrayBuffer / getJson read directly from local ./assets/<path> without IndexedDB
      const buf = await manager.getArrayBuffer('arenas/rmuc2027_7v7/field.glb');
      expect(buf).not.toBeNull();
      expect(new TextDecoder().decode(buf!)).toBe('local-glb-bytes');
      expect(await manager.getJson('i18n/zh-CN.json')).toEqual({ hello: 'local-electron' });

      // 5) getCacheSummary & getAssetDirectorySnapshot report accurate complete local bundled stats with 0 IDB calls
      const summary = await manager.getCacheSummary();
      expect(summary.totalCachedFiles).toBe(manifest.files.length);
      expect(summary.totalCachedBytes).toBe(manifest.totalBytes);
      expect(summary.bundles.every((b) => b.isComplete)).toBe(true);

      const dirSnap = await manager.getAssetDirectorySnapshot();
      expect(dirSnap.folders.length).toBeGreaterThan(0);
      expect(dirSnap.folders.every((f) => f.cachedFiles === f.totalFiles)).toBe(true);

      // 6) clearCache is a safe no-op that never opens IndexedDB
      expect(await manager.clearCache()).toBe(0);

      expect(idbOpenSpy).not.toHaveBeenCalled();
      expect(idbDeleteSpy).not.toHaveBeenCalled();
      manager.dispose();
    } finally {
      URL.createObjectURL = origCreateObjectURL;
    }
  });

  it('downloadAllBundles incrementally fetches only uncached bundles, isolates progress from global listeners, and supports clean mid-stream cancellation without corrupting cache', async () => {
    const manifest = makeManifest();
    const fetchedUrls: string[] = [];
    let releaseSlowChunk!: () => void;
    let slowChunkStarted!: () => void;
    const slowChunkStartedPromise = new Promise<void>((r) => {
      slowChunkStarted = r;
    });
    let slowFileShouldBlock = true;

    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === './assets/manifest.json') {
        return new Response(JSON.stringify(manifest), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      fetchedUrls.push(url);
      if (url.includes('match_loop.mp3') && slowFileShouldBlock) {
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode('partial-'));
            slowChunkStarted();
            await new Promise<void>((resolve, reject) => {
              releaseSlowChunk = resolve;
              init?.signal?.addEventListener('abort', () => {
                const err = new Error('Aborted');
                err.name = 'AbortError';
                reject(err);
              });
            }).catch((err) => {
              controller.error(err);
            });
          },
        });
        return new Response(stream, { status: 200 });
      }
      return responseFor(url);
    });

    const manager = new AssetManager({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      forceMemory: true,
      concurrency: 1,
    });

    // 1) Pre-cache Stage 0 core (2 files) first
    await manager.loadStage0Core();
    fetchedUrls.length = 0;

    // 2) Subscribe global progress listener — downloadAllBundles MUST NOT disturb it!
    const globalEvents: Array<AssetLoadProgress | null> = [];
    manager.onProgress((p) => {
      if (p) globalEvents.push(p);
    });

    const inlineEvents: AssetLoadProgress[] = [];
    const abortCtrl = new AbortController();
    const firstRunPromise = manager.downloadAllBundles({
      signal: abortCtrl.signal,
      concurrency: 1,
      onProgress: (p) => inlineEvents.push(p),
    });

    // Wait until the slow last file (audio/bgm/match_loop.mp3) begins streaming, then cancel!
    await slowChunkStartedPromise;
    abortCtrl.abort();
    const cancelledResult = await firstRunPromise;

    expect(cancelledResult.cancelled).toBe(true);
    expect(cancelledResult.cachedFileCount).toBe(2); // core files skipped!
    expect(cancelledResult.downloadedFileCount).toBe(3); // floor.webp, stadium.glb, field.glb completed before cancel
    expect(globalEvents).toHaveLength(0);
    expect(inlineEvents.length).toBeGreaterThan(0);
    // Stage 0 core files were NOT re-fetched
    expect(fetchedUrls.some((u) => u.includes('i18n/zh-CN.json'))).toBe(false);
    expect(fetchedUrls.some((u) => u.includes('i18n/en-US.json'))).toBe(false);

    // Partial aborted match_loop.mp3 MUST NOT be stored in cache; completed 5 files ARE cached cleanly!
    const summaryAfterCancel = await manager.getCacheSummary();
    expect(summaryAfterCancel.totalCachedFiles).toBe(5);
    expect(summaryAfterCancel.bundles.find((b) => b.bundleId === 'audio_bgm')?.isComplete).toBe(
      false,
    );

    // 3) Re-run downloadAllBundles -> skips all 5 cached files and downloads ONLY audio/bgm/match_loop.mp3!
    slowFileShouldBlock = false;
    fetchedUrls.length = 0;
    inlineEvents.length = 0;
    const finalResult = await manager.downloadAllBundles({
      concurrency: 1,
      onProgress: (p) => inlineEvents.push(p),
    });

    expect(finalResult.cancelled).toBe(false);
    expect(finalResult.cachedFileCount).toBe(5);
    expect(finalResult.downloadedFileCount).toBe(1);
    expect(fetchedUrls).toEqual(['./assets/audio/bgm/match_loop.mp3?v=' + manifest.files.at(-1)!.sha256.slice(0, 8)]);
    expect(inlineEvents[inlineEvents.length - 1]?.percent).toBe(100);
    expect(globalEvents).toHaveLength(0);

    const finalSummary = await manager.getCacheSummary();
    expect(finalSummary.totalCachedFiles).toBe(manifest.files.length);
    expect(finalSummary.bundles.every((b) => b.isComplete)).toBe(true);
    expect(releaseSlowChunk).toBeDefined();

    manager.dispose();
  });
});

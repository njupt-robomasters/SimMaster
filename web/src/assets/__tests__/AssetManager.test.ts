import { describe, expect, it, vi } from 'vitest';
import type { AssetLoadProgress, AssetManifest } from '@/contracts';
import { AssetManager } from '../AssetManager';
import { formatBytes, formatSpeed } from '../format';

function makeManifest(overrides?: {
  coreFileHash?: string;
  i18nHash?: string;
}): AssetManifest {
  const manifestData = {
    'i18n/zh-CN.json': {
      bundleId: 'core',
      stage: 0 as const,
      contentType: 'application/json',
      body: JSON.stringify({ hello: 'world' }),
      sha256: overrides?.i18nHash ?? 'hash-i18n-v1',
    },
    'arenas/manifest.json': {
      bundleId: 'core',
      stage: 0 as const,
      contentType: 'application/json',
      body: JSON.stringify({ arenas: ['rmul2027_3v3'] }),
      sha256: overrides?.coreFileHash ?? 'hash-arena-manifest-v1',
    },
    'textures/floor.webp': {
      bundleId: 'shared_arena_textures',
      stage: 1 as const,
      contentType: 'image/webp',
      body: 'tex-bytes-0123456789',
      sha256: 'hash-floor-v1',
    },
    'venues/studio.glb': {
      bundleId: 'venue_default_studio',
      stage: 1 as const,
      contentType: 'model/gltf-binary',
      body: 'studio-glb-bytes',
      sha256: 'hash-studio-v1',
    },
    'arenas/rmuc2027_7v7/field.glb': {
      bundleId: 'arena_rmuc2027_7v7',
      stage: 1 as const,
      contentType: 'model/gltf-binary',
      body: 'rmuc-field-bytes-payload',
      sha256: 'hash-rmuc-v1',
    },
    'audio/match_loop.mp3': {
      bundleId: 'audio_bgm',
      stage: 3 as const,
      contentType: 'audio/mpeg',
      body: 'mp3-match-loop-data',
      sha256: 'hash-bgm-match-v1',
    },
  };

  const files = Object.entries(manifestData).map(([path, item]) => ({
    path,
    sizeBytes: new TextEncoder().encode(item.body).byteLength,
    sha256: item.sha256,
    contentType: item.contentType,
    bundleId: item.bundleId,
    stage: item.stage,
  }));

  const bundleSize = (id: string) =>
    files.filter((f) => f.bundleId === id).reduce((s, f) => s + f.sizeBytes, 0);
  const bundleCount = (id: string) => files.filter((f) => f.bundleId === id).length;

  return {
    schemaVersion: 1,
    appVersion: '0.13.0',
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
      venue_default_studio: {
        id: 'venue_default_studio',
        labelKey: 'venue.default_studio.label',
        stage: 1,
        kind: 'venue',
        totalBytes: bundleSize('venue_default_studio'),
        fileCount: bundleCount('venue_default_studio'),
        dependencies: ['core'],
      },
      arena_rmuc2027_7v7: {
        id: 'arena_rmuc2027_7v7',
        labelKey: 'arena.rmuc2027_7v7.label',
        stage: 1,
        kind: 'arena',
        totalBytes: bundleSize('arena_rmuc2027_7v7'),
        fileCount: bundleCount('arena_rmuc2027_7v7'),
        dependencies: ['core', 'shared_arena_textures', 'venue_default_studio'],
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
      ['./assets/arenas/manifest.json', JSON.stringify({ arenas: ['rmul2027_3v3'] })],
    ]);
    const manifestCacheModes: Array<RequestCache | undefined> = [];
    const fetchedAssetUrls: string[] = [];

    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === './assets/asset-manifest.json') {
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
    activeManifest = makeManifest({ i18nHash: 'hash-i18n-v2' });
    filePayloads.set('./assets/i18n/zh-CN.json', JSON.stringify({ hello: 'updated-v2' }));
    fetchedAssetUrls.length = 0;

    const third = await manager.loadStage0Core();
    expect(third.totalFileCount).toBe(2);
    expect(third.cachedFileCount).toBe(1);
    expect(third.downloadedFileCount).toBe(1);
    expect(third.updatedFileCount).toBe(1);
    expect(fetchedAssetUrls).toEqual(['./assets/i18n/zh-CN.json?v=hash-i18']);
    expect(await manager.getJson('i18n/zh-CN.json')).toEqual({ hello: 'updated-v2' });

    manager.dispose();
  });

  it('resolves transitive dependencies, tracks cache summary, and supports clearCache per bundle', async () => {
    const manifest = makeManifest();
    const fetched: string[] = [];

    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === './assets/asset-manifest.json') {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      fetched.push(url);
      return makeStreamingResponse(`payload:${url}`);
    });

    const manager = new AssetManager({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      forceMemory: true,
    });

    const result = await manager.loadBundleWithDeps('arena_rmuc2027_7v7', { blocking: false });
    expect(result.bundleIds).toEqual([
      'core',
      'shared_arena_textures',
      'venue_default_studio',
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

    const removed = await manager.clearCache('venue_default_studio');
    expect(removed).toBe(1);

    const afterClear = await manager.getCacheSummary();
    expect(afterClear.totalCachedFiles).toBe(4);
    expect(afterClear.bundles.find((b) => b.bundleId === 'venue_default_studio')?.isComplete).toBe(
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
      if (url === './assets/asset-manifest.json') {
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
      return makeStreamingResponse(`data:${url}`);
    });

    const manager = new AssetManager({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      forceMemory: true,
    });

    await manager.loadStage0Core();

    // Silent Stage 3 prefetch does not throw when audio fails.
    const failedPrefetch = await manager.prefetchStage3Audio({ deferToIdle: false });
    expect(failedPrefetch?.failedFiles).toEqual(['audio/match_loop.mp3']);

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
      if (url === './assets/asset-manifest.json') {
        return new Response(JSON.stringify(manifest), { status: 200 });
      }
      return makeStreamingResponse(`payload:${url}`);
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
});

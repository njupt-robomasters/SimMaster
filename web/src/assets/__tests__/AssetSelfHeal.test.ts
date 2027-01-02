import { createHash } from 'node:crypto';
import * as THREE from 'three';
import { RGBELoader } from 'three/examples/jsm/loaders/RGBELoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { describe, expect, it, vi } from 'vitest';
import type { AssetManifest } from '@/contracts';
import { AssetManager } from '../AssetManager';
import { AssetModelLoader } from '@/render/AssetModelLoader';

function buildMinimalGlbBuffer(images?: Array<{ uri: string }>): ArrayBuffer {
  const gltfJson: Record<string, unknown> = {
    asset: { version: '2.0' },
    scenes: [{}],
    scene: 0,
  };
  if (images) {
    gltfJson.images = images;
  }
  const jsonBytes = new TextEncoder().encode(JSON.stringify(gltfJson));
  const pad = (4 - (jsonBytes.byteLength % 4)) % 4;
  const padded = new Uint8Array(jsonBytes.byteLength + pad);
  padded.set(jsonBytes);
  padded.fill(0x20, jsonBytes.byteLength);

  const buf = new ArrayBuffer(12 + 8 + padded.byteLength);
  const dv = new DataView(buf);
  dv.setUint32(0, 0x46546c67, true); // 'glTF'
  dv.setUint32(4, 2, true);
  dv.setUint32(8, buf.byteLength, true);
  dv.setUint32(12, padded.byteLength, true);
  dv.setUint32(16, 0x4e4f534a, true); // 'JSON'
  new Uint8Array(buf, 20).set(padded);
  return buf;
}

function makeSelfHealManifest(payloads: Record<string, string | ArrayBuffer | Uint8Array>): AssetManifest {
  const files = [
    {
      path: 'i18n/en-US.json',
      contentType: 'application/json',
      bundleId: 'core',
      stage: 0 as const,
    },
    {
      path: 'arenas/test/field.glb',
      contentType: 'model/gltf-binary',
      bundleId: 'arena_test',
      stage: 1 as const,
    },
    {
      path: 'arenas/test/floor-print.png',
      contentType: 'image/png',
      bundleId: 'arena_test',
      stage: 1 as const,
    },
    {
      path: 'environments/shenzhen_bay_sports_center_gymnasium/env.hdr',
      contentType: 'image/vnd.radiance',
      bundleId: 'arena_test',
      stage: 1 as const,
    },
    {
      path: 'arenas/test/floor-print.json',
      contentType: 'application/json',
      bundleId: 'arena_test',
      stage: 1 as const,
    },
    {
      path: 'arenas/test/physics/props.xml',
      contentType: 'application/xml',
      bundleId: 'arena_test',
      stage: 1 as const,
    },
    {
      path: 'arenas/test/ext-albedo.webp',
      contentType: 'image/webp',
      bundleId: 'arena_test',
      stage: 1 as const,
    },
  ].map((file) => {
    const payload = payloads[file.path];
    const bytes = typeof payload === 'string' ? new TextEncoder().encode(payload) : new Uint8Array(payload);
    return { ...file, sizeBytes: bytes.byteLength, sha256: createHash('sha256').update(bytes).digest('hex') };
  });

  return {
    schemaVersion: 1,
    appVersion: '0.1.0',
    generatedAtIso: '2026-12-25T18:00:00.000Z',
    maxSingleFileBytes: 26_214_400,
    totalBytes: files.reduce((s, f) => s + f.sizeBytes, 0),
    bundles: {
      core: {
        id: 'core',
        labelKey: 'assetBundle.core',
        stage: 0,
        kind: 'core',
        totalBytes: files[0].sizeBytes,
        fileCount: 1,
        dependencies: [],
      },
      arena_test: {
        id: 'arena_test',
        labelKey: 'arena.test.label',
        stage: 1,
        kind: 'arena',
        totalBytes: files.slice(1).reduce((s, f) => s + f.sizeBytes, 0),
        fileCount: files.length - 1,
        dependencies: ['core'],
      },
    },
    files,
  };
}

describe('AssetModelLoader + AssetManager end-to-end corrupt-blob self-heal', () => {
  it('self-heals corrupt cached blobs across loadGlb, loadTexture, loadHdr, loadJson, and loadText, persisting repaired bytes back into simmaster-assets without evicting healthy siblings', async () => {
    const validGlb = buildMinimalGlbBuffer();
    const repairedPngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const repairedHdrBytes = new TextEncoder().encode('#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n');
    const repairedJsonText = JSON.stringify({ version: 2, ok: true });
    const repairedXmlText = '<mujoco model="healed"><worldbody/></mujoco>';
    const healthySiblingText = JSON.stringify({ greeting: 'hello' });

    const manifest = makeSelfHealManifest({
      'i18n/en-US.json': healthySiblingText,
      'arenas/test/field.glb': validGlb,
      'arenas/test/floor-print.png': repairedPngBytes,
      'environments/shenzhen_bay_sports_center_gymnasium/env.hdr': repairedHdrBytes,
      'arenas/test/floor-print.json': repairedJsonText,
      'arenas/test/physics/props.xml': repairedXmlText,
      'arenas/test/ext-albedo.webp': new Uint8Array([0x52, 0x49, 0x46, 0x46]),
    });
    const originFetchCalls: Array<{ url: string; cache?: RequestCache }> = [];
    const blobStore = new Map<string, Blob>();
    let blobSeq = 0;

    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob) => {
      const id = `blob:https://simmaster.local/${++blobSeq}`;
      blobStore.set(id, blob);
      return id;
    });
    URL.revokeObjectURL = vi.fn((url: string) => {
      blobStore.delete(url);
    });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('blob:')) {
        const blob = blobStore.get(url);
        if (!blob) return new Response('gone', { status: 404 });
        return new Response(await blob.arrayBuffer(), {
          status: 200,
          headers: { 'Content-Type': blob.type || 'application/octet-stream' },
        });
      }

      if (url === './assets/manifest.json') {
        return new Response(JSON.stringify(manifest), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      originFetchCalls.push({ url, cache: init?.cache });

      if (url.startsWith('./assets/i18n/en-US.json')) {
        return new Response(healthySiblingText, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.startsWith('./assets/arenas/test/field.glb')) {
        return new Response(validGlb, {
          status: 200,
          headers: { 'Content-Type': 'model/gltf-binary' },
        });
      }
      if (url.startsWith('./assets/arenas/test/floor-print.png')) {
        return new Response(
          repairedPngBytes,
          { status: 200, headers: { 'Content-Type': 'image/png' } },
        );
      }
      if (url.startsWith('./assets/environments/shenzhen_bay_sports_center_gymnasium/env.hdr')) {
        return new Response(
          repairedHdrBytes,
          { status: 200, headers: { 'Content-Type': 'image/vnd.radiance' } },
        );
      }
      if (url.startsWith('./assets/arenas/test/floor-print.json')) {
        return new Response(repairedJsonText, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.startsWith('./assets/arenas/test/physics/props.xml')) {
        return new Response(repairedXmlText, {
          status: 200,
          headers: { 'Content-Type': 'application/xml' },
        });
      }
      if (url.startsWith('./assets/arenas/test/ext-albedo.webp')) {
        return new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46]), {
          status: 200,
          headers: { 'Content-Type': 'image/webp' },
        });
      }
      return new Response('Not Found', { status: 404 });
    });

    const origFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const texSpy = vi
      .spyOn(THREE.TextureLoader.prototype, 'loadAsync')
      .mockImplementation(async (url: string) => {
        if (url.startsWith('blob:')) {
          throw new Error('Corrupt cached PNG blob');
        }
        return new THREE.Texture();
      });

    const hdrSpy = vi
      .spyOn(RGBELoader.prototype, 'loadAsync')
      .mockImplementation(async (url: string) => {
        if (url.startsWith('blob:')) {
          throw new Error('Corrupt cached HDR blob');
        }
        return new THREE.DataTexture();
      });

    try {
      const manager = new AssetManager({
        fetchImpl: fetchMock as unknown as typeof fetch,
        forceMemory: true,
      });

      // Simulate a corrupt browser cache after a successful verified download.
      await manager.loadBundleWithDeps('arena_test', { blocking: false });
      const storage = (manager as unknown as { storage: { memRecords: Map<string, { blob: Blob }> } }).storage;
      for (const file of manifest.files.slice(1, 6)) {
        storage.memRecords.get(file.path)!.blob = new Blob([new Uint8Array(file.sizeBytes)], { type: file.contentType });
      }
      originFetchCalls.length = 0;

      const warnings: string[] = [];
      const loader = new AssetModelLoader({
        assetUrlResolver: async (rel) => {
          const blobUrl = await manager.getObjectUrl(rel);
          return blobUrl ?? manager.getAssetUrl(rel);
        },
        corruptAssetRecovery: manager,
        onWarn: (msg) => warnings.push(msg),
      });

      // 1) loadGlb self-heals
      const gltf = await loader.loadGlb('arenas/test/field.glb');
      expect(gltf.scene).toBeDefined();

      // 2) loadTexture self-heals & writes repaired PNG bytes back to AssetManager
      const tex = await loader.loadTexture('arenas/test/floor-print.png', { srgb: false });
      expect(tex).toBeInstanceOf(THREE.Texture);

      // 3) loadHdr self-heals & writes repaired HDR bytes back to AssetManager
      const hdr = await loader.loadHdr('environments/shenzhen_bay_sports_center_gymnasium/env.hdr');
      expect(hdr).toBeInstanceOf(THREE.DataTexture);

      // 4) loadJson self-heals & writes repaired JSON bytes back to AssetManager
      const json = await loader.loadJson<{ version: number; ok: boolean }>(
        'arenas/test/floor-print.json',
      );
      expect(json).toEqual({ version: 2, ok: true });

      // 5) loadText (XML) self-heals & writes repaired XML bytes back to AssetManager
      const xml = await loader.loadText('arenas/test/physics/props.xml');
      expect(xml).toContain('<mujoco model="healed">');

      // Verify ALL FIVE hit origin with `?v=<sha8>` and `cache: 'no-store'`
      expect(originFetchCalls).toEqual(
        expect.arrayContaining(manifest.files.slice(1, 6).map((file) => ({
          url: './assets/' + file.path + '?v=' + file.sha256.slice(0, 8), cache: 'no-store',
        }))),
      );

      // Healthy sibling `i18n/en-US.json` was NEVER evicted or re-fetched
      expect(originFetchCalls.some((c) => c.url.includes('i18n/en-US.json'))).toBe(false);

      // Verify repaired bytes are now stored back inside AssetManager (`simmaster-assets`)!
      const storedGlb = await manager.getArrayBuffer('arenas/test/field.glb');
      expect(storedGlb?.byteLength).toBe(validGlb.byteLength);

      const storedPng = new Uint8Array((await manager.getArrayBuffer('arenas/test/floor-print.png'))!);
      expect(Array.from(storedPng)).toEqual(Array.from(repairedPngBytes));

      const storedHdr = await manager.getText('environments/shenzhen_bay_sports_center_gymnasium/env.hdr');
      expect(storedHdr).toContain('#?RADIANCE');

      expect(await manager.getJson('arenas/test/floor-print.json')).toEqual({
        version: 2,
        ok: true,
      });
      expect(await manager.getText('arenas/test/physics/props.xml')).toBe(repairedXmlText);
      expect(warnings).toHaveLength(5);

      loader.dispose();
      manager.dispose();
    } finally {
      globalThis.fetch = origFetch;
      URL.createObjectURL = origCreateObjectURL;
      URL.revokeObjectURL = origRevokeObjectURL;
      texSpy.mockRestore();
      hdrSpy.mockRestore();
    }
  });

  it('self-heals corrupt external blob texture referenced by a GLB and bypasses HTTP cache for manifest.json', async () => {
    const glbWithExternal = buildMinimalGlbBuffer([{ uri: 'ext-albedo.webp' }]);
    const evicted: string[] = [];
    const repaired: string[] = [];
    const fetchCalls: Array<{ url: string; cache?: RequestCache }> = [];

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      fetchCalls.push({ url, cache: init?.cache });
      if (url === './assets/manifest.json') {
        return new Response(JSON.stringify({ schemaVersion: 1 }), { status: 200 });
      }
      if (url === './assets/arenas/test/field.glb') {
        return new Response(glbWithExternal, { status: 200 });
      }
      if (url === './assets/arenas/test/ext-albedo.webp?v=cafebabe') {
        return new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46]), {
          status: 200,
          headers: { 'Content-Type': 'image/webp' },
        });
      }
      return new Response('Not Found', { status: 404 });
    }) as unknown as typeof fetch;

    let parseCalls = 0;
    const parseSpy = vi
      .spyOn(GLTFLoader.prototype, 'parseAsync')
      .mockImplementation(async () => {
        parseCalls += 1;
        if (parseCalls === 1) {
          throw new Error('Failed to load external blob texture ext-albedo.webp');
        }
        return { scene: new THREE.Group(), scenes: [] } as unknown as Awaited<
          ReturnType<GLTFLoader['parseAsync']>
        >;
      });

    try {
      const loader = new AssetModelLoader({
        assetUrlResolver: async (rel) => {
          if (rel === 'arenas/test/ext-albedo.webp') {
            return 'blob:https://simmaster.local/corrupt-ext-tex';
          }
          return `./assets/${rel}`;
        },
        corruptAssetRecovery: {
          evictCachedAsset: async (rel) => {
            evicted.push(rel);
          },
          getAssetUrl: (rel) =>
            rel === 'arenas/test/ext-albedo.webp'
              ? './assets/arenas/test/ext-albedo.webp?v=cafebabe'
              : `./assets/${rel}`,
          storeRepairedAsset: async (rel) => {
            repaired.push(rel);
          },
        },
        onWarn: () => {},
      });

      const gltf = await loader.loadGlb('arenas/test/field.glb');
      expect(gltf.scene).toBeDefined();
      expect(parseCalls).toBe(2);
      expect(evicted).toEqual(['arenas/test/ext-albedo.webp']);
      expect(repaired).toEqual(['arenas/test/ext-albedo.webp']);

      // manifest.json HTTP load MUST pass cache: 'no-cache'
      const manifestResp = await loader.loadJson<{ schemaVersion: number }>('manifest.json');
      expect(manifestResp.schemaVersion).toBe(1);
      expect(fetchCalls).toContainEqual({
        url: './assets/manifest.json',
        cache: 'no-cache',
      });

      loader.dispose();
    } finally {
      globalThis.fetch = origFetch;
      parseSpy.mockRestore();
    }
  });
});

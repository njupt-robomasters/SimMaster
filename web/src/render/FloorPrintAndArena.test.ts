import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import {
  ArenaSceneManager,
  suppressLegacyFloorMarkingsForPatches,
  type FloorPrintManifestJson,
} from './ArenaSceneManager';
import { AssetModelLoader } from './AssetModelLoader';

const ASSETS_ROOT = path.resolve(__dirname, '../../../assets');

describe('Lossless floor-print asset integrity & legacy marking suppression', () => {
  it('ships strictly lossless floor-print.png matching floor-print.json atlas SHA-256 with no lossy webp', () => {
    const arenaDir = path.join(ASSETS_ROOT, 'arenas/rmuc2027_7v7');
    const pngPath = path.join(arenaDir, 'floor-print.png');
    const webpPath = path.join(arenaDir, 'floor-print.webp');
    const jsonPath = path.join(arenaDir, 'floor-print.json');
    const manifestPath = path.join(ASSETS_ROOT, 'manifest.json');
    const legacyManifestPath = path.join(ASSETS_ROOT, 'asset-manifest.json');

    expect(fs.existsSync(pngPath)).toBe(true);
    expect(fs.existsSync(webpPath)).toBe(false);
    expect(fs.existsSync(manifestPath)).toBe(true);
    expect(fs.existsSync(legacyManifestPath)).toBe(false);

    const pngBuf = fs.readFileSync(pngPath);
    const pngSha = crypto.createHash('sha256').update(pngBuf).digest('hex');
    const fpJson = JSON.parse(fs.readFileSync(jsonPath, 'utf8')) as { atlas: string };
    expect(pngSha).toBe(fpJson.atlas);

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      files: Array<{ path: string; sha256: string; compression: string; sizeBytes: number }>;
    };
    const pngEntry = manifest.files.find((f) => f.path === 'arenas/rmuc2027_7v7/floor-print.png');
    const webpEntry = manifest.files.find((f) => f.path === 'arenas/rmuc2027_7v7/floor-print.webp');
    expect(webpEntry).toBeUndefined();
    expect(pngEntry).toBeDefined();
    expect(pngEntry!.sha256).toBe(pngSha);
    expect(pngEntry!.compression).toBe('none');
    expect(pngEntry!.sizeBytes).toBe(pngBuf.byteLength);
  });

  it('suppressLegacyFloorMarkingsForPatches removes overlapping coplanar & skirt tris even under 14-bit Int16 quantization while keeping elevated wall markings', () => {
    const manifest: FloorPrintManifestJson = {
      version: 1,
      pixelsPerMetre: 128,
      patches: [
        {
          material: 'Matte PVC court',
          plane: [0, 0, 0],
          offset: [0, 0],
          vertices: [
            [-5, -5],
            [5, -5],
            [5, 5],
            [-5, -5],
            [5, 5],
            [-5, 5],
          ],
        },
      ],
    };

    const root = new THREE.Group();
    // Mimic Meshopt 14-bit quantized node transform (scale = 10, normalized Int16 attributes)
    const quantizedParent = new THREE.Group();
    quantizedParent.scale.setScalar(10);
    root.add(quantizedParent);

    const enc = (v: number) => Math.round((v / 10) * 32767);
    // Tri 0: coplanar red floor stripe at y = 0.001 inside patch (MUST BE REMOVED)
    // Tri 1: vertical 1.5mm skirt wall of extruded floor stripe at y in [0, 0.0015] (MUST BE REMOVED)
    // Tri 2: elevated horizontal red marking on top of barrier at y = 0.54 (MUST BE KEPT)
    const rawPos = new Int16Array([
      // Tri 0
      enc(0.0), enc(0.001), enc(0.0),
      enc(1.0), enc(0.001), enc(0.0),
      enc(0.5), enc(0.001), enc(1.0),
      // Tri 1 (vertical skirt)
      enc(0.0), enc(0.0), enc(0.0),
      enc(1.0), enc(0.0), enc(0.0),
      enc(0.5), enc(0.0015), enc(0.0),
      // Tri 2 (elevated wall cap)
      enc(0.0), enc(0.54), enc(0.0),
      enc(1.0), enc(0.54), enc(0.0),
      enc(0.5), enc(0.54), enc(1.0),
    ]);
    const redGeo = new THREE.BufferGeometry();
    redGeo.setAttribute('position', new THREE.BufferAttribute(rawPos, 3, true));
    redGeo.setIndex([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    const redMat = new THREE.MeshStandardMaterial({ name: 'Floor markings red' });
    const redMesh = new THREE.Mesh(redGeo, redMat);
    quantizedParent.add(redMesh);

    const whiteMesh = new THREE.Mesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshStandardMaterial({ name: 'Floor markings white' }),
    );
    quantizedParent.add(whiteMesh);

    suppressLegacyFloorMarkingsForPatches(root, manifest);

    expect(whiteMesh.visible).toBe(false);
    expect(redMesh.visible).toBe(true);
    const keptIdx = redMesh.geometry.getIndex()!;
    expect(keptIdx.count).toBe(3);
    expect([keptIdx.getX(0), keptIdx.getX(1), keptIdx.getX(2)]).toEqual([6, 7, 8]);
  });

  it('does not fetch non-existent props.xml or floor-print.json when loading rmul2027_3v3 or rmul2027_1v1', async () => {
    const manifestJson = JSON.parse(
      fs.readFileSync(path.join(ASSETS_ROOT, 'manifest.json'), 'utf8'),
    );
    const arenasManifestJson = JSON.parse(
      fs.readFileSync(path.join(ASSETS_ROOT, 'arenas/manifest.json'), 'utf8'),
    );

    const requestedPaths: string[] = [];
    const mockLoader = {
      loadJson: vi.fn(async (relPath: string) => {
        requestedPaths.push(relPath);
        if (relPath === 'arenas/manifest.json') return arenasManifestJson;
        if (relPath === 'manifest.json') return manifestJson;
        throw new Error(`Unexpected 404 JSON fetch: ${relPath}`);
      }),
      loadText: vi.fn(async (relPath: string) => {
        requestedPaths.push(relPath);
        throw new Error(`Unexpected 404 text fetch: ${relPath}`);
      }),
      loadGlb: vi.fn(async (relPath: string) => {
        requestedPaths.push(relPath);
        return { scene: new THREE.Group() };
      }),
      loadTexture: vi.fn(async (relPath: string) => {
        requestedPaths.push(relPath);
        return new THREE.Texture();
      }),
      loadHdr: vi.fn(async () => null),
      resolveUrl: vi.fn(async (relPath: string) => relPath),
      dispose: vi.fn(),
    } as unknown as AssetModelLoader;

    const scene = new THREE.Scene();
    const mgr = new ArenaSceneManager(scene, mockLoader, false, 4);

    await mgr.loadArena('rmul2027_3v3', 'none');
    await mgr.loadArena('rmul2027_1v1', 'none');

    expect(requestedPaths).not.toContain('arenas/rmul2027_3v3/physics/props.xml');
    expect(requestedPaths).not.toContain('arenas/rmul2027_3v3/floor-print.json');
    expect(requestedPaths).not.toContain('arenas/rmul2027_1v1/physics/props.xml');
    expect(requestedPaths).not.toContain('arenas/rmul2027_1v1/floor-print.json');
    expect(requestedPaths).toContain('arenas/rmul2027_3v3/field.glb');
    expect(requestedPaths).toContain('arenas/rmul2027_3v3/perimeter.glb');
    expect(requestedPaths).toContain('arenas/rmul2027_1v1/field.glb');
    expect(requestedPaths).toContain('arenas/rmul2027_1v1/perimeter.glb');

    mgr.dispose();
  });

  it('never rewrites lossless floor-print.png or floor-nir905.png to .webp and loads venue atomically in parallel', async () => {
    const requested: string[] = [];
    const loader = new AssetModelLoader({
      assetBaseUrl: './assets',
      assetUrlResolver: async (rel) => {
        requested.push(rel);
        return `blob://${rel}`;
      },
    });

    const fpUrl = await loader.resolveTextureUrl('arenas/rmuc2027_7v7/floor-print.png');
    const nirUrl = await loader.resolveTextureUrl('arenas/rmuc2027_7v7/floor-nir905.png');
    const courtUrl = await loader.resolveTextureUrl('arenas/rmuc2027_7v7/textures/court-color.png');

    expect(fpUrl).toBe('blob://arenas/rmuc2027_7v7/floor-print.png');
    expect(nirUrl).toBe('blob://arenas/rmuc2027_7v7/floor-nir905.png');
    expect(courtUrl).toBe('blob://arenas/rmuc2027_7v7/textures/court-color.webp');
    expect(requested).not.toContain('arenas/rmuc2027_7v7/floor-print.webp');
    expect(requested).not.toContain('arenas/rmuc2027_7v7/floor-nir905.webp');
    loader.dispose();

    // Verify atomic reveal: ArenaRoot/PropsRoot/VenueRoot stay hidden while venue.glb is still pending,
    // and flip visible together once venue + field finish loading!
    let resolveVenue!: (v: { scene: THREE.Group }) => void;
    const venuePromise = new Promise<{ scene: THREE.Group }>((r) => {
      resolveVenue = r;
    });
    const mockLoader = {
      loadJson: vi.fn(async (relPath: string) => {
        if (relPath === 'arenas/manifest.json') {
          return {
            arenas: [{ id: 'rmul2027_1v1', assetPath: 'arenas/rmul2027_1v1/field.glb' }],
            venues: [{ id: 'default_studio', assetPath: 'venues/default_studio/venue.glb' }],
          };
        }
        return { files: [{ path: 'arenas/rmul2027_1v1/field.glb' }] };
      }),
      loadText: vi.fn(async () => ''),
      loadGlb: vi.fn((relPath: string) => {
        if (relPath.includes('venue.glb')) return venuePromise;
        return Promise.resolve({ scene: new THREE.Group() });
      }),
      loadTexture: vi.fn(async () => new THREE.Texture()),
      loadHdr: vi.fn(async () => null),
      resolveUrl: vi.fn(async (relPath: string) => relPath),
      dispose: vi.fn(),
    } as unknown as AssetModelLoader;

    const scene = new THREE.Scene();
    const mgr = new ArenaSceneManager(scene, mockLoader, false, 4);
    const loadTask = mgr.loadArena('rmul2027_1v1', 'default_studio');

    // Wait a tick for parallel fetches to start — venue is pending, so all 3 root groups MUST stay hidden!
    await new Promise((r) => setTimeout(r, 15));
    const arenaRoot = scene.getObjectByName('ArenaRoot')!;
    const propsRoot = scene.getObjectByName('PropsRoot')!;
    const venueRoot = scene.getObjectByName('VenueRoot')!;
    expect(arenaRoot.visible).toBe(false);
    expect(propsRoot.visible).toBe(false);
    expect(venueRoot.visible).toBe(false);

    // Resolve venue -> all 3 groups flip visible atomically together!
    resolveVenue({ scene: new THREE.Group() });
    await loadTask;
    expect(arenaRoot.visible).toBe(true);
    expect(propsRoot.visible).toBe(true);
    expect(venueRoot.visible).toBe(true);
    mgr.dispose();
  });

  it('auto self-heals corrupt cached blob URLs for GLB, texture, JSON, and XML by evicting from simmaster-assets and retrying once from origin (?v=<sha8>)', async () => {
    const evicted: string[] = [];
    const repaired: string[] = [];
    const warnings: string[] = [];
    const shaByPath: Record<string, string> = {
      'arenas/test/field.glb': '11223344aabbccdd',
      'arenas/test/floor-print.png': '55667788eeff0011',
      'arenas/test/floor-print.json': '99aabbcc11223344',
      'arenas/test/physics/props.xml': 'ddeeff0055667788',
    };

    const recovery = {
      evictCachedAsset: vi.fn(async (relPath: string) => {
        evicted.push(relPath);
      }),
      getAssetUrl: (relPath: string) => {
        const sha = shaByPath[relPath];
        return sha ? `./assets/${relPath}?v=${sha.slice(0, 8)}` : `./assets/${relPath}`;
      },
      storeRepairedAsset: vi.fn(async (relPath: string) => {
        repaired.push(relPath);
      }),
    };

    // Build a minimal valid GLB buffer (empty valid glTF 2.0 scene)
    const gltfJsonStr = JSON.stringify({ asset: { version: '2.0' }, scenes: [{}], scene: 0 });
    const gltfJsonRaw = new TextEncoder().encode(gltfJsonStr);
    const pad = (4 - (gltfJsonRaw.byteLength % 4)) % 4;
    const gltfJsonPadded = new Uint8Array(gltfJsonRaw.byteLength + pad);
    gltfJsonPadded.set(gltfJsonRaw);
    gltfJsonPadded.fill(0x20, gltfJsonRaw.byteLength);
    const validGlb = new ArrayBuffer(12 + 8 + gltfJsonPadded.byteLength);
    const dv = new DataView(validGlb);
    dv.setUint32(0, 0x46546c67, true); // 'glTF'
    dv.setUint32(4, 2, true);
    dv.setUint32(8, validGlb.byteLength, true);
    dv.setUint32(12, gltfJsonPadded.byteLength, true);
    dv.setUint32(16, 0x4e4f534a, true); // 'JSON'
    new Uint8Array(validGlb, 20).set(gltfJsonPadded);

    const fetchCalls: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      fetchCalls.push(url);
      // Corrupt cached blob responses
      if (url === 'blob:https://simmaster.local/corrupt-glb') {
        return new Response(new Uint8Array([0x00, 0x01, 0x02]), { status: 200 });
      }
      if (url === 'blob:https://simmaster.local/corrupt-json') {
        return new Response('{broken json!!!', { status: 200 });
      }
      if (url === 'blob:https://simmaster.local/corrupt-xml') {
        return new Response('NOT_XML_AT_ALL', { status: 200 });
      }
      // Healthy origin responses (?v=<sha8>)
      if (url === './assets/arenas/test/field.glb?v=11223344') {
        return new Response(validGlb, {
          status: 200,
          headers: { 'Content-Type': 'model/gltf-binary' },
        });
      }
      if (url === './assets/arenas/test/floor-print.json?v=99aabbcc') {
        return new Response(JSON.stringify({ version: 1, pixelsPerMetre: 128, patches: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url === './assets/arenas/test/physics/props.xml?v=ddeeff00') {
        return new Response('<mujoco model="props"><worldbody/></mujoco>', {
          status: 200,
          headers: { 'Content-Type': 'application/xml' },
        });
      }
      return new Response('Not Found', { status: 404 });
    }) as unknown as typeof fetch;

    const texLoadCalls: string[] = [];
    const texSpy = vi
      .spyOn(THREE.TextureLoader.prototype, 'loadAsync')
      .mockImplementation(async (url: string) => {
        texLoadCalls.push(url);
        if (url === 'blob:https://simmaster.local/corrupt-tex') {
          throw new Error('Failed to decode corrupted blob image');
        }
        if (url === './assets/arenas/test/floor-print.png?v=55667788') {
          return new THREE.Texture();
        }
        throw new Error(`Unexpected texture URL: ${url}`);
      });

    try {
      const loader = new AssetModelLoader({
        assetUrlResolver: async (rel) => {
          if (rel === 'arenas/test/field.glb') return 'blob:https://simmaster.local/corrupt-glb';
          if (rel === 'arenas/test/floor-print.png') return 'blob:https://simmaster.local/corrupt-tex';
          if (rel === 'arenas/test/floor-print.json') return 'blob:https://simmaster.local/corrupt-json';
          if (rel === 'arenas/test/physics/props.xml') return 'blob:https://simmaster.local/corrupt-xml';
          return `./assets/${rel}`;
        },
        corruptAssetRecovery: recovery,
        onWarn: (msg) => warnings.push(msg),
      });

      // 1) Corrupt GLB blob -> evicts & retries ONCE from ?v=11223344
      const gltf = await loader.loadGlb('arenas/test/field.glb');
      expect(gltf.scene).toBeDefined();

      // 2) Corrupt Texture blob -> evicts & retries ONCE from ?v=55667788
      const tex = await loader.loadTexture('arenas/test/floor-print.png', { srgb: false });
      expect(tex).toBeInstanceOf(THREE.Texture);

      // 3) Corrupt JSON blob -> evicts & retries ONCE from ?v=99aabbcc
      const json = await loader.loadJson<{ version: number }>('arenas/test/floor-print.json');
      expect(json.version).toBe(1);

      // 4) Corrupt XML blob -> evicts & retries ONCE from ?v=ddeeff00
      const xml = await loader.loadText('arenas/test/physics/props.xml');
      expect(xml).toContain('<mujoco');

      expect(evicted).toEqual([
        'arenas/test/field.glb',
        'arenas/test/floor-print.png',
        'arenas/test/floor-print.json',
        'arenas/test/physics/props.xml',
      ]);
      expect(fetchCalls).toContain('./assets/arenas/test/field.glb?v=11223344');
      expect(fetchCalls).toContain('./assets/arenas/test/floor-print.json?v=99aabbcc');
      expect(fetchCalls).toContain('./assets/arenas/test/physics/props.xml?v=ddeeff00');
      expect(texLoadCalls).toEqual([
        'blob:https://simmaster.local/corrupt-tex',
        './assets/arenas/test/floor-print.png?v=55667788',
      ]);
      expect(repaired).toEqual([
        'arenas/test/field.glb',
        'arenas/test/floor-print.json',
        'arenas/test/physics/props.xml',
      ]);
      expect(warnings).toHaveLength(4);
      expect(warnings.every((w) => w.includes('simmaster-assets'))).toBe(true);

      loader.dispose();
    } finally {
      globalThis.fetch = origFetch;
      texSpy.mockRestore();
    }
  });
});

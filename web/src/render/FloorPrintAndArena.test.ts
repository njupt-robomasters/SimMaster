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

  it('removes a Road deck print skirt and its back while retaining the upward deck under the decal', () => {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute([
      0, 0, 0, 1, 0, 0, 1, 0.00482, 0,
      0, 0, 0, 1, 0, 0, 0, 0, 1,
      0, 0, 0, 0, 0, 1, 1, 0, 0,
    ], 3));
    geometry.setIndex([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    geometry.computeVertexNormals();
    const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ name: 'Road deck' }));
    suppressLegacyFloorMarkingsForPatches(mesh, {
      version: 1, pixelsPerMetre: 128, remove: { 'Road deck': [[1, 2]] },
      patches: [{ material: 'Matte PVC court', plane: [0, 0, 0], offset: [0, 0], vertices: [[0, 0], [1, 0], [0, 1]] }],
    });
    expect(Array.from(mesh.geometry.getIndex()!.array)).toEqual([6, 7, 8]);
  });

  it('does not fetch non-existent props.xml or floor-print.json when loading rmul2027_3v3 or rmul2027_1v1', async () => {
    const manifestJson = JSON.parse(
      fs.readFileSync(path.join(ASSETS_ROOT, 'manifest.json'), 'utf8'),
    );

    const requestedPaths: string[] = [];
    const mockLoader = {
      loadJson: vi.fn(async (relPath: string) => {
        requestedPaths.push(relPath);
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

    expect(requestedPaths.filter((path) => path.endsWith('manifest.json'))).toEqual(['manifest.json']);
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
    const courtUrl = await loader.resolveTextureUrl('arenas/shared/court-color.png');

    expect(fpUrl).toBe('blob://arenas/rmuc2027_7v7/floor-print.png');
    expect(nirUrl).toBe('blob://arenas/rmuc2027_7v7/floor-nir905.png');
    expect(courtUrl).toBe('blob://arenas/shared/court-color.webp');
    expect(requested).not.toContain('arenas/rmuc2027_7v7/floor-print.webp');
    expect(requested).not.toContain('arenas/rmuc2027_7v7/floor-nir905.webp');
    loader.dispose();

    // Verify atomic reveal: ArenaRoot/PropsRoot/VenueRoot stay hidden while stadium.glb is still pending,
    // and flip visible together once venue + field finish loading!
    let resolveVenue!: (v: { scene: THREE.Group }) => void;
    const venuePromise = new Promise<{ scene: THREE.Group }>((r) => {
      resolveVenue = r;
    });
    const mockLoader = {
      loadJson: vi.fn(async (relPath: string) => {
        if (relPath === 'manifest.json') {
          return {
            arenas: [{ id: 'rmul2027_1v1', assetPath: 'arenas/rmul2027_1v1/field.glb' }],
            venues: [{ id: 'shenzhen_bay_sports_center_gymnasium', assetPath: 'environments/shenzhen_bay_sports_center_gymnasium/stadium.glb' }],
            files: [{ path: 'arenas/rmul2027_1v1/field.glb' }, { path: 'environments/shenzhen_bay_sports_center_gymnasium/stadium.glb' }],
          };
        }
        throw new Error('Unexpected JSON request: ' + relPath);
      }),
      loadText: vi.fn(async () => ''),
      loadGlb: vi.fn((relPath: string) => {
        if (relPath.includes('stadium.glb')) return venuePromise;
        return Promise.resolve({ scene: new THREE.Group() });
      }),
      loadTexture: vi.fn(async () => new THREE.Texture()),
      loadHdr: vi.fn(async () => null),
      resolveUrl: vi.fn(async (relPath: string) => relPath),
      dispose: vi.fn(),
    } as unknown as AssetModelLoader;

    const scene = new THREE.Scene();
    const mgr = new ArenaSceneManager(scene, mockLoader, false, 4);
    const loadTask = mgr.loadArena('rmul2027_1v1', 'shenzhen_bay_sports_center_gymnasium');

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

  it('configures near-vertical overhead truss shadows, opposing rims, non-shadow perimeter, and calibrated PBR/IBL across GLBs', async () => {
    // Build synthetic field, perimeter, venue, and prop meshes covering all material calibration paths
    const fieldScene = new THREE.Group();
    const normalTex = new THREE.Texture();
    const pvcMat = new THREE.MeshStandardMaterial({
      name: 'Matte PVC court',
      color: new THREE.Color(0.162, 0.168, 0.182),
      roughness: 0.98,
      metalness: 0,
      normalMap: normalTex,
      normalScale: new THREE.Vector2(0.042, 0.042),
    });
    const deckMat = new THREE.MeshStandardMaterial({
      name: 'Printed platform deck',
      color: new THREE.Color(0.62, 0.66, 0.72),
      roughness: 0.98,
      metalness: 0,
      normalMap: normalTex,
      normalScale: new THREE.Vector2(0.042, 0.042),
    });
    const concreteMat = new THREE.MeshStandardMaterial({
      name: 'Industrial field concrete',
      color: new THREE.Color(0.286, 0.293, 0.304),
      roughness: 0.98,
      metalness: 0,
      normalMap: normalTex,
      normalScale: new THREE.Vector2(0.18, 0.18),
    });
    fieldScene.add(
      new THREE.Mesh(new THREE.BoxGeometry(28, 0.1, 15), pvcMat),
      new THREE.Mesh(new THREE.BoxGeometry(4, 0.2, 4), deckMat),
      new THREE.Mesh(new THREE.BoxGeometry(1, 0.5, 1), concreteMat),
    );

    const perimScene = new THREE.Group();
    const railMat = new THREE.MeshStandardMaterial({
      name: 'Perimeter rails',
      color: new THREE.Color(0.022, 0.026, 0.032),
      roughness: 0.96,
      metalness: 0.08,
    });
    const netMat = new THREE.MeshStandardMaterial({
      name: 'Perimeter filtered net',
      transparent: true,
      opacity: 0.74,
      roughness: 0.98,
    });
    const railMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), railMat);
    const netMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 1), netMat);
    perimScene.add(railMesh, netMesh);

    const venueScene = new THREE.Group();
    const tiersMat = new THREE.MeshStandardMaterial({
      name: 'Grandstand tiers',
      color: new THREE.Color(0.10, 0.10, 0.10),
      roughness: 1.0,
    });
    const balconyMat = new THREE.MeshStandardMaterial({
      name: 'Venue LED balcony',
      emissiveIntensity: 1.42,
      color: new THREE.Color(0.2, 0.4, 0.8),
      emissive: new THREE.Color(0.055, 0.17, 0.42),
    });
    const aisleMat = new THREE.MeshStandardMaterial({
      name: 'Venue stair nosing',
      emissiveIntensity: 0.45,
      color: new THREE.Color(0.2, 0.126, 0.073),
      emissive: new THREE.Color(0.2, 0.126, 0.073),
    });
    venueScene.add(
      new THREE.Mesh(new THREE.BoxGeometry(2, 1, 2), tiersMat),
      new THREE.Mesh(new THREE.BoxGeometry(2, 0.1, 0.1), balconyMat),
      new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 2), aisleMat),
    );

    const basePropScene = new THREE.Group();
    const joint0 = new THREE.Group();
    joint0.name = 'joint_0';
    const baseFrameMat = new THREE.MeshStandardMaterial({
      name: 'Base frame',
      color: new THREE.Color(0.022, 0.026, 0.031),
      roughness: 0.78,
      metalness: 0.14,
      normalMap: normalTex,
      normalScale: new THREE.Vector2(0.09, 0.09),
    });
    const propFinishMat = new THREE.MeshStandardMaterial({
      name: 'Official prop finish',
      color: new THREE.Color(0.009, 0.011, 0.017),
      roughness: 0.72,
      metalness: 0.13,
      normalScale: new THREE.Vector2(0, 0),
    });
    const crystalMat = new THREE.MeshStandardMaterial({
      name: 'Crystal sleeve',
      transparent: true,
      opacity: 0.34,
      roughness: 0.18,
      metalness: 0.04,
    });
    crystalMat.userData = { lightRole: 10, team: 0, slot: 0, joint: 0 };
    const runeDiffuserMat = new THREE.MeshStandardMaterial({
      name: 'Prop LEDs red',
      roughness: 0.42,
      metalness: 0,
    });
    runeDiffuserMat.userData = { lightRole: 1, team: 0, slot: 0, joint: 0 };
    joint0.add(
      new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), baseFrameMat),
      new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), propFinishMat),
      new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), crystalMat),
      new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), runeDiffuserMat),
    );
    basePropScene.add(joint0);

    const mockLoader = {
      loadJson: vi.fn(async () => {
        return {
          arenas: [{ id: 'rmuc2027_7v7', assetPath: 'arenas/rmuc2027_7v7/field.glb' }],
          venues: [{ id: 'shenzhen_bay_sports_center_gymnasium', assetPath: 'environments/shenzhen_bay_sports_center_gymnasium/stadium.glb' }],
          files: [
            { path: 'environments/shenzhen_bay_sports_center_gymnasium/stadium.glb' },
            { path: 'arenas/rmuc2027_7v7/field.glb' },
            { path: 'arenas/rmuc2027_7v7/perimeter.glb' },
            { path: 'arenas/rmuc2027_7v7/physics/props.xml' },
            { path: 'arenas/rmuc2027_7v7/props/base.glb' },
          ],
        };
      }),
      loadText: vi.fn(async () => '<mujoco model="props"><worldbody/></mujoco>'),
      loadGlb: vi.fn(async (relPath: string) => {
        if (relPath.endsWith('field.glb')) return { scene: fieldScene };
        if (relPath.endsWith('perimeter.glb')) return { scene: perimScene };
        if (relPath.endsWith('stadium.glb')) return { scene: venueScene };
        if (relPath.endsWith('base.glb')) return { scene: basePropScene };
        return { scene: new THREE.Group() };
      }),
      loadTexture: vi.fn(async () => new THREE.Texture()),
      loadHdr: vi.fn(async () => null),
      resolveUrl: vi.fn(async (relPath: string) => relPath),
      dispose: vi.fn(),
    } as unknown as AssetModelLoader;

    const fakeEnvTex = new THREE.Texture();
    const fakePmrem = {
      fromScene: vi.fn(() => ({ texture: fakeEnvTex, dispose: vi.fn() })),
      fromEquirectangular: vi.fn(() => ({ texture: fakeEnvTex, dispose: vi.fn() })),
      dispose: vi.fn(),
    };

    const scene = new THREE.Scene();
    const mgr = new ArenaSceneManager(scene, mockLoader, false, 16);
    mgr.initEnvironment(fakePmrem);
    await mgr.loadArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium');

    // 1. Overhead keyLight near-vertical (< 2 deg tilt -> < 9cm shadow offset at 3.4m Rune height) + dual opposing non-shadow rims
    const dirLights = scene.children.filter((c): c is THREE.DirectionalLight => c instanceof THREE.DirectionalLight);
    expect(dirLights).toHaveLength(3);
    const keyLight = dirLights.find((l) => l.castShadow)!;
    const rimLights = dirLights.filter((l) => !l.castShadow);
    expect(keyLight).toBeDefined();
    expect(rimLights).toHaveLength(2);
    expect(keyLight.target.position.x).toBeCloseTo(14, 2);
    expect(keyLight.target.position.z).toBeCloseTo(-7.5, 2);
    const horizOffset = Math.hypot(
      keyLight.position.x - keyLight.target.position.x,
      keyLight.position.z - keyLight.target.position.z,
    );
    const tiltDeg = (Math.atan2(horizOffset, keyLight.position.y) * 180) / Math.PI;
    expect(tiltDeg).toBeLessThan(2.0);
    expect(3.4 * (horizOffset / keyLight.position.y)).toBeLessThan(0.1);
    expect(keyLight.shadow.radius).toBeCloseTo(3.2, 2);
    expect(keyLight.shadow.camera.near).toBeCloseTo(4.0, 2);
    expect(keyLight.shadow.camera.far).toBeCloseTo(28.0, 2);

    // 2. Perimeter casts/receives ZERO shadows & rails have satin finish
    const arenaRoot = scene.getObjectByName('ArenaRoot')!;
    const foundMats = new Map<string, THREE.MeshStandardMaterial>();
    arenaRoot.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      const mat = obj.material as THREE.MeshStandardMaterial;
      foundMats.set(mat.name, mat);
      if (mat.name === 'Perimeter rails' || mat.name === 'Perimeter filtered net') {
        expect(obj.castShadow).toBe(false);
        expect(obj.receiveShadow).toBe(false);
      }
    });
    expect(foundMats.get('Matte PVC court')!.roughness).toBeCloseTo(0.84, 2);
    expect(foundMats.get('Matte PVC court')!.normalScale.x).toBeCloseTo(0.22, 2);
    expect(foundMats.get('Printed platform deck')!.normalScale.x).toBeCloseTo(0.28, 2);
    expect(foundMats.get('Industrial field concrete')!.normalScale.x).toBeCloseTo(0.38, 2);
    expect(foundMats.get('Perimeter rails')!.roughness).toBeCloseTo(0.58, 2);
    expect(foundMats.get('Perimeter filtered net')!.depthWrite).toBe(false);

    // 3. Venue seating cuts reflected spill while retaining authored LED levels
    const venueRoot = scene.getObjectByName('VenueRoot')!;
    venueRoot.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      const mat = obj.material as THREE.MeshStandardMaterial;
      if (mat.name === 'Grandstand tiers') {
        expect(mat.color.r).toBeCloseTo(0.1 * 0.0085, 5);
        expect(mat.metalness).toBeGreaterThanOrEqual(0.9);
        expect(mat.envMap).toBe(fakeEnvTex);
      } else if (mat.name === 'Venue LED balcony') {
        expect(mat.emissiveIntensity).toBe(balconyMat.emissiveIntensity);
      } else if (mat.name === 'Venue stair nosing') {
        expect(mat.emissiveIntensity).toBe(aisleMat.emissiveIntensity);
      }
    });

    // 4. Props: Crystal sleeve upgraded to MeshPhysicalMaterial, metal-mr roughness preserved, AND ALL light targets get explicit envMap
    const propsRoot = scene.getObjectByName('PropsRoot')!;
    let checkedCrystal = false;
    let checkedDiffuser = false;
    let checkedBaseFrame = false;
    let checkedPropFinish = false;
    propsRoot.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      const mat = obj.material as THREE.MeshStandardMaterial;
      if (mat.name === 'Crystal sleeve') {
        checkedCrystal = true;
        expect(mat).toBeInstanceOf(THREE.MeshPhysicalMaterial);
        expect((mat as THREE.MeshPhysicalMaterial).clearcoat).toBe(1.0);
        expect((mat as THREE.MeshPhysicalMaterial).ior).toBeCloseTo(1.49, 2);
        expect(mat.envMap).toBe(fakeEnvTex);
      } else if (mat.name === 'Prop LEDs red') {
        checkedDiffuser = true;
        expect(mat.envMap).toBe(fakeEnvTex);
        expect(mat.envMapIntensity).toBeCloseTo(0.55, 2);
      } else if (mat.name === 'Base frame') {
        checkedBaseFrame = true;
        expect(mat.roughness).toBeGreaterThanOrEqual(0.8);
        expect(mat.envMap).toBe(fakeEnvTex);
      } else if (mat.name === 'Official prop finish') {
        checkedPropFinish = true;
        expect(mat.roughness).toBeLessThanOrEqual(0.58);
        expect(mat.envMap).toBe(fakeEnvTex);
      }
    });
    expect(checkedCrystal).toBe(true);
    expect(checkedDiffuser).toBe(true);
    expect(checkedBaseFrame).toBe(true);
    expect(checkedPropFinish).toBe(true);

    mgr.dispose();
  });
});

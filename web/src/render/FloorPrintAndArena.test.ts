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
    const manifestPath = path.join(ASSETS_ROOT, 'asset-manifest.json');

    expect(fs.existsSync(pngPath)).toBe(true);
    expect(fs.existsSync(webpPath)).toBe(false);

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
      fs.readFileSync(path.join(ASSETS_ROOT, 'asset-manifest.json'), 'utf8'),
    );
    const arenasManifestJson = JSON.parse(
      fs.readFileSync(path.join(ASSETS_ROOT, 'arenas/manifest.json'), 'utf8'),
    );

    const requestedPaths: string[] = [];
    const mockLoader = {
      loadJson: vi.fn(async (relPath: string) => {
        requestedPaths.push(relPath);
        if (relPath === 'arenas/manifest.json') return arenasManifestJson;
        if (relPath === 'asset-manifest.json') return manifestJson;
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
});

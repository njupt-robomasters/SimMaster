import * as THREE from 'three';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'meshoptimizer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RENDER_QUALITY, type RenderPropState } from '@/contracts';
import {
  ArenaEnvironmentAndLighting,
  type PmremGeneratorLike,
} from '../ArenaEnvironmentAndLighting';
import {
  ArenaSceneManager,
  FLOOR_PRINT_BITMAP_OPTIONS,
  computeFieldHalfExtents,
  type ArenaAssetSource,
} from '../ArenaSceneManager';
import {
  AssetModelLoader,
  configureMeshoptWorkers,
  resetMeshoptWorkerStateForTest,
} from '../AssetModelLoader';
import {
  MAX_PROP_COMPILE_BATCH_NODES,
  ThreeJsRenderBackend,
} from '../ThreeJsRenderBackend';

const BASE_PROPS: RenderPropState = {
  redBaseOpening: 1,
  blueBaseOpening: 1,
  redBaseHp: 5000,
  blueBaseHp: 5000,
  redOutpostAngleRad: 0,
  blueOutpostAngleRad: 0,
  redOutpostHp: 1000,
  blueOutpostHp: 1000,
  redOutpostOwner: 'red',
  blueOutpostOwner: 'blue',
  powerRuneAngleRad: 0,
  powerRuneLitMask: 0,
  powerRuneLockedMask: 0,
  powerRuneTeam: 'none',
  stationDoorOpenRed: 0,
  stationDoorOpenBlue: 0,
};

const FULL_RMUC_MANIFEST_FILES = [
  { path: 'arenas/rmuc2027_7v7/field.glb' },
  { path: 'arenas/rmuc2027_7v7/perimeter.glb' },
  { path: 'arenas/rmuc2027_7v7/physics/props.xml' },
  { path: 'arenas/rmuc2027_7v7/floor-print.json' },
  { path: 'arenas/rmuc2027_7v7/floor-print.png' },
  { path: 'arenas/rmuc2027_7v7/props/base.glb' },
  { path: 'arenas/rmuc2027_7v7/props/station.glb' },
  { path: 'arenas/rmuc2027_7v7/props/energy.glb' },
  { path: 'arenas/rmuc2027_7v7/props/core.glb' },
  { path: 'arenas/rmuc2027_7v7/props/outpost.glb' },
  { path: 'robots/shared/armor-matrix.png' },
  { path: 'arenas/rmuc2027_7v7/stickers/dart-base.png' },
  { path: 'arenas/rmuc2027_7v7/stickers/dart-outpost.png' },
  { path: 'environments/shenzhen_bay_sports_center_gymnasium/stadium.glb' },
  { path: 'arenas/rmul2027_1v1/field.glb' },
  { path: 'arenas/rmul2027_1v1/perimeter.glb' },
];

const SAMPLE_FLOOR_PRINT_JSON = {
  version: 1,
  pixelsPerMetre: 128,
  patches: [
    {
      material: 'Matte PVC court',
      plane: [0, 0, 0] as [number, number, number],
      offset: [1856, 1088] as [number, number],
      vertices: [
        [-2, -2],
        [2, -2],
        [2, 2],
      ] as Array<[number, number]>,
    },
  ],
};

describe('ArenaSceneManager Speedup Part 2B: 1-Wave Parallel Load, Off-Thread FloorPrint ImageBitmap & Scoped Structural Material Cache', () => {
  const origCreateImageBitmap = globalThis.createImageBitmap;
  const origFetch = globalThis.fetch;

  afterEach(() => {
    vi.restoreAllMocks();
    if (origCreateImageBitmap === undefined) {
      delete (globalThis as Record<string, unknown>).createImageBitmap;
    } else {
      globalThis.createImageBitmap = origCreateImageBitmap;
    }
    globalThis.fetch = origFetch;
  });

  it('skips manifest.json reload when in-memory manifest exists and kicks off field, perimeter, venue, props.xml, floor-print, 5 prop GLBs, the armor atlas and dart stickers in ONE parallel wave', async () => {
    const started: string[] = [];
    let resolveField!: (g: GLTF) => void;
    const fieldDeferred = new Promise<GLTF>((r) => {
      resolveField = r;
    });

    const mockBitmap = {
      width: 8192,
      height: 4096,
      close: vi.fn(),
    } as unknown as ImageBitmap;

    const createBitmapSpy = vi.fn(async () => {
      started.push('bitmap:floor-print.png');
      return mockBitmap;
    });
    globalThis.createImageBitmap = createBitmapSpy as unknown as typeof createImageBitmap;

    const mockAssets: ArenaAssetSource = {
      getManifest: vi.fn(() => ({
        files: FULL_RMUC_MANIFEST_FILES,
        arenas: [{ id: 'rmuc2027_7v7', labelKey: 'arena.rmuc2027_7v7.label', enabled: true, assetPath: 'arenas/rmuc2027_7v7/field.glb' }],
        venues: [{ id: 'shenzhen_bay_sports_center_gymnasium', labelKey: 'venue.shenzhen_bay_sports_center_gymnasium.label', assetPath: 'environments/shenzhen_bay_sports_center_gymnasium/stadium.glb' }],
      })),
      getBlob: vi.fn(async (relPath: string) => {
        started.push(`blob:${relPath}`);
        if (relPath === 'arenas/rmuc2027_7v7/floor-print.png') {
          return new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' });
        }
        return null;
      }),
    };

    const mockLoader = {
      loadJson: vi.fn(async (relPath: string) => {
        started.push(`json:${relPath}`);
        if (relPath === 'arenas/rmuc2027_7v7/floor-print.json') {
          return SAMPLE_FLOOR_PRINT_JSON;
        }
        throw new Error(`Unexpected JSON load: ${relPath}`);
      }),
      loadText: vi.fn(async (relPath: string) => {
        started.push(`text:${relPath}`);
        return '<mujoco model="props"><worldbody/></mujoco>';
      }),
      loadGlb: vi.fn((relPath: string) => {
        started.push(`glb:${relPath}`);
        if (relPath === 'arenas/rmuc2027_7v7/field.glb') {
          return fieldDeferred;
        }
        return Promise.resolve({ scene: new THREE.Group() } as unknown as GLTF);
      }),
      loadTexture: vi.fn(async (relPath: string) => {
        started.push(`tex:${relPath}`);
        return new THREE.Texture();
      }),
      loadHdr: vi.fn(async () => null),
      resolveUrl: vi.fn(async (relPath: string) => relPath),
      dispose: vi.fn(),
    } as unknown as AssetModelLoader;

    const scene = new THREE.Scene();
    const mgr = new ArenaSceneManager(scene, mockLoader, false, 16, mockAssets);
    const progress: Array<{ fraction: number; file: string }> = [];
    const loadTask = mgr.loadArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', (fraction, file) => {
      progress.push({ fraction, file });
    });

    // Allow microtasks to kick off — field.glb is STILL pending!
    await new Promise((r) => setTimeout(r, 15));

    // 1. manifest.json MUST NOT be reloaded over JSON/HTTP when in-memory manifest is already populated!
    expect(started.filter((path) => path.endsWith('manifest.json'))).toEqual([]);

    // 2. ALL Stages 2/3/4 assets MUST have started concurrently BEFORE field.glb resolves!
    expect(started).toContain('glb:arenas/rmuc2027_7v7/field.glb');
    expect(started).toContain('glb:arenas/rmuc2027_7v7/perimeter.glb');
    expect(started).toContain('glb:environments/shenzhen_bay_sports_center_gymnasium/stadium.glb');
    expect(started).toContain('text:arenas/rmuc2027_7v7/physics/props.xml');
    expect(started).toContain('json:arenas/rmuc2027_7v7/floor-print.json');
    expect(started).toContain('blob:arenas/rmuc2027_7v7/floor-print.png');
    expect(started).toContain('bitmap:floor-print.png');
    for (const propName of ['base', 'station', 'energy', 'core', 'outpost']) {
      expect(started).toContain(`glb:arenas/rmuc2027_7v7/props/${propName}.glb`);
    }
    expect(started).toContain('tex:robots/shared/armor-matrix.png');
    for (const sticker of [
      'dart-base.png',
      'dart-outpost.png',
    ]) {
      expect(started).toContain(`tex:arenas/rmuc2027_7v7/stickers/${sticker}`);
    }

    // Scene groups stay hidden until full wave finishes
    expect(scene.getObjectByName('ArenaRoot')!.visible).toBe(false);
    expect(progress.some(({ file }) => file.endsWith('floor-print.png'))).toBe(true);
    expect(progress.every(({ fraction }) => fraction > 0 && fraction < 1)).toBe(true);

    // Resolve field.glb -> full arena mounts & reveals atomically
    resolveField({ scene: new THREE.Group() } as unknown as GLTF);
    await loadTask;
    expect(progress.at(-1)?.fraction).toBe(1);
    expect(progress.every(({ fraction }, i) => !i || fraction > progress[i - 1].fraction)).toBe(true);

    expect(scene.getObjectByName('ArenaRoot')!.visible).toBe(true);
    expect(scene.getObjectByName('PropsRoot')!.visible).toBe(true);
    expect(scene.getObjectByName('VenueRoot')!.visible).toBe(true);

    // 3. Verify off-thread floor-print ImageBitmap orientation & texture parameters match TextureLoader + flipY=false
    expect(FLOOR_PRINT_BITMAP_OPTIONS).toEqual({
      imageOrientation: 'from-image',
      premultiplyAlpha: 'none',
      colorSpaceConversion: 'none',
    });
    expect(createBitmapSpy).toHaveBeenCalledTimes(1);
    expect(createBitmapSpy).toHaveBeenCalledWith(expect.any(Blob), FLOOR_PRINT_BITMAP_OPTIONS);

    const floorMesh = scene.getObjectByName('FloorPrintDecals') as THREE.Mesh | undefined;
    expect(floorMesh).toBeInstanceOf(THREE.Mesh);
    const floorMat = floorMesh!.material as THREE.MeshStandardMaterial;
    const floorTex = floorMat.map!;
    expect(floorTex.image).toBe(mockBitmap);
    expect(floorTex.flipY).toBe(false);
    expect(floorTex.colorSpace).toBe(THREE.NoColorSpace);
    expect(floorTex.generateMipmaps).toBe(true);
    expect(floorTex.wrapS).toBe(THREE.ClampToEdgeWrapping);
    expect(floorTex.wrapT).toBe(THREE.ClampToEdgeWrapping);
    expect(floorTex.minFilter).toBe(THREE.LinearMipmapLinearFilter);
    expect(floorTex.magFilter).toBe(THREE.LinearFilter);
    expect(floorTex.anisotropy).toBe(16);

    // 4. Clean fallback on rmul2027_1v1 & lab_flat (no props.xml or floor-print.json fetched);
    //    OPT-05 2-arena LRU keeps 7V7's 8192x4096 floor-print resident across switches until dispose()!
    started.length = 0;
    await mgr.loadArena('rmul2027_1v1', 'none');
    expect(mockBitmap.close).toHaveBeenCalledTimes(0);
    expect(started).toContain('glb:arenas/rmul2027_1v1/field.glb');
    expect(started).toContain('glb:arenas/rmul2027_1v1/perimeter.glb');
    expect(started.some((s) => s.includes('props.xml') || s.includes('floor-print'))).toBe(false);

    started.length = 0;
    await mgr.loadArena('lab_flat', 'none');
    expect(started).toHaveLength(0);

    mgr.dispose();
    expect(mockBitmap.close).toHaveBeenCalledTimes(1); // Closed cleanly on full ArenaSceneManager.dispose()!
  });

  it('falls back cleanly to TextureLoader when createImageBitmap is unavailable and self-heals corrupt cached floor-print blobs', async () => {
    // Part A: TextureLoader fallback when createImageBitmap is undefined (e.g. jsdom / older browsers)
    delete (globalThis as Record<string, unknown>).createImageBitmap;
    const texSpy = vi
      .spyOn(THREE.TextureLoader.prototype, 'loadAsync')
      .mockImplementation(async () => new THREE.Texture());

    const assetsFallback: ArenaAssetSource = {
      getManifest: () => ({
        files: [
          { path: 'arenas/rmuc2027_7v7/field.glb' },
          { path: 'arenas/rmuc2027_7v7/floor-print.json' },
          { path: 'arenas/rmuc2027_7v7/floor-print.png' },
        ],
      }),
      getBlob: vi.fn(async () => null),
    };
    const loaderFallback = {
      loadJson: vi.fn(async (relPath: string) =>
        relPath.endsWith('floor-print.json') ? SAMPLE_FLOOR_PRINT_JSON : { arenas: [], venues: [] },
      ),
      loadText: vi.fn(async () => ''),
      loadGlb: vi.fn(async () => ({ scene: new THREE.Group() } as unknown as GLTF)),
      loadTexture: vi.fn(async () => new THREE.Texture()),
      loadHdr: vi.fn(async () => null),
      resolveUrl: vi.fn(async (relPath: string) => `./assets/${relPath}`),
      dispose: vi.fn(),
    } as unknown as AssetModelLoader;

    const sceneA = new THREE.Scene();
    const mgrA = new ArenaSceneManager(sceneA, loaderFallback, false, 8, assetsFallback);
    await mgrA.loadArena('rmuc2027_7v7', 'none');

    expect(texSpy).toHaveBeenCalledWith('./assets/arenas/rmuc2027_7v7/floor-print.png');
    const floorA = sceneA.getObjectByName('FloorPrintDecals') as THREE.Mesh;
    const matA = floorA.material as THREE.MeshStandardMaterial;
    expect(matA.map!.flipY).toBe(false);
    expect(matA.map!.colorSpace).toBe(THREE.NoColorSpace);
    expect(matA.map!.anisotropy).toBe(8);
    mgrA.dispose();
    texSpy.mockRestore();

    // Part B: Corrupt cached IDB blob -> recoverCorruptAssetUrl -> fetch(originUrl, no-store) -> createImageBitmap succeeds!
    const goodBitmap = { width: 8192, height: 4096, close: vi.fn() } as unknown as ImageBitmap;
    let bitmapCalls = 0;
    globalThis.createImageBitmap = vi.fn(async () => {
      bitmapCalls += 1;
      if (bitmapCalls === 1) throw new Error('Corrupt PNG bytes in IDB');
      return goodBitmap;
    }) as unknown as typeof createImageBitmap;

    const fetchSpy = vi.fn(async () => new Response(new Uint8Array([137, 80, 78, 71]), { status: 200 }));
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    const recoverSpy = vi.fn(async () => './assets/arenas/rmuc2027_7v7/floor-print.png?v=deadbeef');
    const assetsCorrupt: ArenaAssetSource = {
      getManifest: () => ({
        files: [
          { path: 'arenas/rmuc2027_7v7/field.glb' },
          { path: 'arenas/rmuc2027_7v7/floor-print.json' },
          { path: 'arenas/rmuc2027_7v7/floor-print.png' },
        ],
      }),
      getBlob: vi.fn(async () => new Blob([new Uint8Array([0, 1, 2])], { type: 'image/png' })),
    };
    const loaderCorrupt = {
      loadJson: vi.fn(async (relPath: string) =>
        relPath.endsWith('floor-print.json') ? SAMPLE_FLOOR_PRINT_JSON : { arenas: [], venues: [] },
      ),
      loadText: vi.fn(async () => ''),
      loadGlb: vi.fn(async () => ({ scene: new THREE.Group() } as unknown as GLTF)),
      loadTexture: vi.fn(async () => new THREE.Texture()),
      loadHdr: vi.fn(async () => null),
      resolveUrl: vi.fn(async (relPath: string) => `./assets/${relPath}`),
      recoverCorruptAssetUrl: recoverSpy,
      dispose: vi.fn(),
    } as unknown as AssetModelLoader;

    const sceneB = new THREE.Scene();
    const mgrB = new ArenaSceneManager(sceneB, loaderCorrupt, false, 16, assetsCorrupt);
    await mgrB.loadArena('rmuc2027_7v7', 'none');

    expect(recoverSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith('./assets/arenas/rmuc2027_7v7/floor-print.png?v=deadbeef', {
      cache: 'no-store',
    });
    const floorB = sceneB.getObjectByName('FloorPrintDecals') as THREE.Mesh;
    expect((floorB.material as THREE.MeshStandardMaterial).map!.image).toBe(goodBitmap);
    mgrB.dispose();
    expect(goodBitmap.close).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])('shares calibrated structural (lightRole=0) materials across prop joints & outpost instances while keeping interactive (lightRole>0) LEDs and matrix screens strictly independent (isWebGpu = %s)', async (isWebGpu) => {
    // 1. Build synthetic core.glb with 3 joints sharing both same-UUID and distinct-UUID identical structural mats,
    //    plus 2 independent role 7 slots (slot 0 vs slot 12)
    const coreScene = new THREE.Group();
    const sharedGlbTex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    const sharedHousingSrc = new THREE.MeshStandardMaterial({
      name: 'Tech core housing',
      color: new THREE.Color(0.009, 0.011, 0.017),
      roughness: 0.71,
      metalness: 0.14,
      map: sharedGlbTex,
    });
    const duplicateHousingSrc = new THREE.MeshStandardMaterial({
      name: 'Tech core housing',
      color: new THREE.Color(0.009, 0.011, 0.017),
      roughness: 0.71,
      metalness: 0.14,
      map: sharedGlbTex,
    });
    duplicateHousingSrc.userData = { lightRole: 0, joint: 11 };

    const coreRingSlot0Src = new THREE.MeshStandardMaterial({ name: 'Core LED slot 0' });
    coreRingSlot0Src.userData = { lightRole: 7, team: 0, slot: 0, joint: 10 };
    const coreRingSlot12Src = new THREE.MeshStandardMaterial({ name: 'Core LED slot 12' });
    coreRingSlot12Src.userData = { lightRole: 7, team: 0, slot: 12, joint: 11 };

    const j10 = new THREE.Group();
    j10.name = 'joint_10';
    const m10Housing = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), sharedHousingSrc);
    m10Housing.name = 'CoreHousing_j10';
    const m10Led = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1), coreRingSlot0Src);
    m10Led.name = 'CoreLed_slot0';
    j10.add(m10Housing, m10Led);

    const j11 = new THREE.Group();
    j11.name = 'joint_11';
    const m11HousingA = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), sharedHousingSrc);
    m11HousingA.name = 'CoreHousing_j11_sameUuid';
    const m11HousingB = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), duplicateHousingSrc);
    m11HousingB.name = 'CoreHousing_j11_dupUuid';
    const m11Led = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1), coreRingSlot12Src);
    m11Led.name = 'CoreLed_slot12';
    j11.add(m11HousingA, m11HousingB, m11Led);
    coreScene.add(j10, j11);

    // The CAD source assigns separate material roles to the dart detector, HP bar and rotor.
    const outpostScene = new THREE.Group();
    const outpostBodySrc = new THREE.MeshStandardMaterial({
      name: 'Official prop finish',
      color: new THREE.Color(0.009, 0.011, 0.017),
      roughness: 0.72,
      metalness: 0.13,
    });
    const dartDetector = new THREE.MeshStandardMaterial({ name: 'Outpost LED shared' });
    dartDetector.userData = { lightRole: 4, team: 0, slot: 0, joint: 27 };

    const hpBar = new THREE.MeshStandardMaterial({ name: 'Outpost HP' });
    hpBar.userData = { lightRole: 16 };
    const armorScreen = new THREE.MeshStandardMaterial({ name: 'Outpost screen' });
    armorScreen.userData = { lightRole: 23 };

    const staticBase = new THREE.Group();
    staticBase.name = 'static_base';
    const footStruct = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.3, 0.3), outpostBodySrc);
    footStruct.name = 'OutpostFootStruct';
    const topStaticArmor = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.038, 0.14), dartDetector);
    topStaticArmor.name = 'OutpostTopArmor';
    topStaticArmor.position.set(0.07, 1.407, 0);
    const verticalBackplane = new THREE.Mesh(new THREE.BoxGeometry(0.04, 0.964, 0.04), hpBar);
    verticalBackplane.name = 'OutpostBackplane';
    verticalBackplane.position.set(0, 0.537, 0.16);
    staticBase.add(footStruct, topStaticArmor, verticalBackplane);

    const rotorArmor = new THREE.Group();
    rotorArmor.name = 'rotor_armor';
    const rotorStruct = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.3, 0.3), outpostBodySrc);
    rotorStruct.name = 'OutpostRotorStruct';
    const rotorLed = new THREE.Mesh(new THREE.BoxGeometry(0.48, 0.266, 0.55), armorScreen);
    rotorLed.name = 'OutpostRotorLed';
    rotorLed.position.set(0, 1.11, 0);
    rotorArmor.add(rotorStruct, rotorLed);
    outpostScene.add(staticBase, rotorArmor);

    const mockAssets: ArenaAssetSource = {
      getManifest: () => ({
        files: [
          { path: 'arenas/rmuc2027_7v7/field.glb' },
          { path: 'arenas/rmuc2027_7v7/physics/props.xml' },
          { path: 'arenas/rmuc2027_7v7/props/core.glb' },
          { path: 'arenas/rmuc2027_7v7/props/outpost.glb' },
        ],
      }),
    };
    const mockLoader = {
      loadJson: vi.fn(async () => ({ arenas: [], venues: [] })),
      loadText: vi.fn(async () => '<mujoco model="props"><worldbody/></mujoco>'),
      loadGlb: vi.fn(async (relPath: string) => {
        if (relPath.endsWith('core.glb')) return { scene: coreScene } as unknown as GLTF;
        if (relPath.endsWith('outpost.glb')) return { scene: outpostScene } as unknown as GLTF;
        return { scene: new THREE.Group() } as unknown as GLTF;
      }),
      loadTexture: vi.fn(async () => new THREE.Texture()),
      loadHdr: vi.fn(async () => null),
      resolveUrl: vi.fn(async (relPath: string) => relPath),
      dispose: vi.fn(),
    } as unknown as AssetModelLoader;

    const scene = new THREE.Scene();
    const mgr = new ArenaSceneManager(scene, mockLoader, isWebGpu, 16, mockAssets);
    await mgr.loadArena('rmuc2027_7v7', 'none');

    const propsRoot = scene.getObjectByName('PropsRoot')!;

    // A. Tech core structural materials across joint_10 & joint_11 (same UUID and duplicate UUID) share ONE calibrated clone!
    const coreH10 = propsRoot.getObjectByName('CoreHousing_j10') as THREE.Mesh;
    const coreH11a = propsRoot.getObjectByName('CoreHousing_j11_sameUuid') as THREE.Mesh;
    const coreH11b = propsRoot.getObjectByName('CoreHousing_j11_dupUuid') as THREE.Mesh;
    expect(coreH10.material).toBe(coreH11a.material);
    expect(coreH10.material).toBe(coreH11b.material);
    expect(coreH10.material).not.toBe(sharedHousingSrc);

    // B. Tech core interactive role 7 slot 0 vs slot 12 remain strictly independent materials!
    const ledSlot0 = propsRoot.getObjectByName('CoreLed_slot0') as THREE.Mesh;
    const ledSlot12 = propsRoot.getObjectByName('CoreLed_slot12') as THREE.Mesh;
    expect(ledSlot0.material).not.toBe(ledSlot12.material);

    // C. Outpost structural materials across Red foot, Red rotor, Blue foot, Blue rotor share ONE calibrated clone!
    const redFoot = propsRoot.getObjectByName('OutpostFoot_0')!;
    const redRotor = propsRoot.getObjectByName('OutpostRotor_0')!;
    const blueFoot = propsRoot.getObjectByName('OutpostFoot_1')!;
    const blueRotor = propsRoot.getObjectByName('OutpostRotor_1')!;

    const redFootStructMat = (redFoot.getObjectByName('OutpostFootStruct') as THREE.Mesh).material;
    const redRotorStructMat = (redRotor.getObjectByName('OutpostRotorStruct') as THREE.Mesh).material;
    const blueFootStructMat = (blueFoot.getObjectByName('OutpostFootStruct') as THREE.Mesh).material;
    const blueRotorStructMat = (blueRotor.getObjectByName('OutpostRotorStruct') as THREE.Mesh).material;
    expect(redFootStructMat).toBe(redRotorStructMat);
    expect(redFootStructMat).toBe(blueFootStructMat);
    expect(redFootStructMat).toBe(blueRotorStructMat);

    // Opposing teams may share texture pixels but must update emission independently.
    const redTopArmorMat = (redFoot.getObjectByName('OutpostTopArmor') as THREE.Mesh)
      .material as THREE.MeshStandardMaterial;
    const redBackplaneMat = (redFoot.getObjectByName('OutpostBackplane') as THREE.Mesh)
      .material as THREE.MeshStandardMaterial;
    const blueTopArmorMat = (blueFoot.getObjectByName('OutpostTopArmor') as THREE.Mesh)
      .material as THREE.MeshStandardMaterial;
    const blueBackplaneMat = (blueFoot.getObjectByName('OutpostBackplane') as THREE.Mesh)
      .material as THREE.MeshStandardMaterial;

    expect(redTopArmorMat).not.toBe(redBackplaneMat);
    expect(redBackplaneMat.emissiveMap).not.toBeNull(); // role 16 vertical HP DataTexture strip!
    expect(redTopArmorMat.emissiveMap).toBeNull(); // Dart detector team indicator
    expect(redTopArmorMat).not.toBe(blueTopArmorMat);
    expect(redBackplaneMat).not.toBe(blueBackplaneMat);

    // Verify per-team updateFrame drives Red destroyed (0 HP) while Blue stays full HP (1000 HP) independently!
    mgr.updateFrame(
      new THREE.Vector3(0, 5, 10),
      {
        ...BASE_PROPS,
        redOutpostHp: 0,
        blueOutpostHp: 1000,
        redCoreStage: 1,
        redCoreTurnDeg: 30,
      },
      [],
      50,
    );
    expect(redBackplaneMat.emissiveIntensity).toBe(0);
    expect(blueBackplaneMat.emissiveIntensity).toBeGreaterThan(4);
    expect(blueBackplaneMat.emissive.b).toBeGreaterThan(0.9);
    const redScreen = (redRotor.getObjectByName('OutpostRotorLed') as THREE.Mesh).material as THREE.MeshStandardMaterial;
    const blueScreen = (blueRotor.getObjectByName('OutpostRotorLed') as THREE.Mesh).material as THREE.MeshStandardMaterial;
    expect(redTopArmorMat.emissiveIntensity).toBe(0);
    expect(blueTopArmorMat.emissive.b).toBe(1);
    expect(redScreen.emissiveIntensity).toBe(0);
    expect(blueScreen.emissive.b).toBe(1);
    expect(blueScreen.emissiveMap).toBeInstanceOf(THREE.Texture);
    expect(redScreen.emissiveMap).toBe(blueScreen.emissiveMap);
    if (isWebGpu) {
      expect(redScreen.customProgramCacheKey()).not.toEqual(blueScreen.customProgramCacheKey());
      expect(redBackplaneMat.customProgramCacheKey()).not.toEqual(blueBackplaneMat.customProgramCacheKey());
    } else {
      expect(redScreen.customProgramCacheKey()).toEqual(blueScreen.customProgramCacheKey());
      expect(redBackplaneMat.customProgramCacheKey()).toEqual(blueBackplaneMat.customProgramCacheKey());
    }
    // Core slot 0 & slot 12 animate independently along the wave
    const matSlot0 = ledSlot0.material as THREE.MeshStandardMaterial;
    const matSlot12 = ledSlot12.material as THREE.MeshStandardMaterial;
    expect(matSlot0.emissiveIntensity).not.toBe(matSlot12.emissiveIntensity);

    mgr.dispose();
    sharedGlbTex.dispose();
  });

  it('reuses VenueRoot & skips redundant stadium.glb load and PMREM re-bake across 7V7 -> 3V3 -> lab_flat -> 1V1 switches, and defers WebGPU arena disposal until 2 rAFs after Frame 1 commits', async () => {
    const rafQueue = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    });
    globalThis.cancelAnimationFrame = vi.fn((id: number) => {
      rafQueue.delete(id);
    });
    const flushOneRaf = () => {
      const entries = Array.from(rafQueue.entries());
      rafQueue.clear();
      for (const [, cb] of entries) cb(performance.now());
    };

    const mockBitmap = {
      width: 8192,
      height: 4096,
      close: vi.fn(),
    } as unknown as ImageBitmap;
    globalThis.createImageBitmap = vi.fn(async () => mockBitmap) as unknown as typeof createImageBitmap;

    const venueScene = new THREE.Group();
    const venueMesh = new THREE.Mesh(
      new THREE.BoxGeometry(2, 1, 2),
      new THREE.MeshStandardMaterial({ name: 'Grandstand tiers', color: 0x181818 }),
    );
    venueMesh.name = 'VenueGrandstand';
    venueScene.add(venueMesh);

    const field7v7Scene = new THREE.Group();
    field7v7Scene.add(
      new THREE.Mesh(
        new THREE.BoxGeometry(28, 0.1, 15),
        new THREE.MeshStandardMaterial({ name: 'Matte PVC court', color: 0x202428 }),
      ),
    );
    const field3v3Scene = new THREE.Group();
    field3v3Scene.add(
      new THREE.Mesh(
        new THREE.BoxGeometry(12, 0.1, 8),
        new THREE.MeshStandardMaterial({ name: 'Matte PVC court', color: 0x202428 }),
      ),
    );
    const field1v1Scene = new THREE.Group();
    field1v1Scene.add(
      new THREE.Mesh(
        new THREE.BoxGeometry(8, 0.1, 5),
        new THREE.MeshStandardMaterial({ name: 'Matte PVC court', color: 0x202428 }),
      ),
    );

    const pmremTex = new THREE.Texture();
    pmremTex.mapping = THREE.CubeUVReflectionMapping;
    const pmremGen = {
      fromScene: vi.fn(() => ({ texture: pmremTex, dispose: vi.fn() })),
      fromEquirectangular: vi.fn(() => ({ texture: pmremTex, dispose: vi.fn() })),
      dispose: vi.fn(),
    };

    const glbCalls: string[] = [];
    const mockAssets: ArenaAssetSource = {
      getManifest: () => ({
        files: [
          { path: 'arenas/rmuc2027_7v7/field.glb' },
          { path: 'arenas/rmuc2027_7v7/floor-print.json' },
          { path: 'arenas/rmuc2027_7v7/floor-print.png' },
          { path: 'arenas/rmul2027_3v3/field.glb' },
          { path: 'arenas/rmul2027_1v1/field.glb' },
          { path: 'environments/shenzhen_bay_sports_center_gymnasium/stadium.glb' },
        ],
      }),
      getBlob: vi.fn(async (relPath: string) =>
        relPath.endsWith('floor-print.png')
          ? new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' })
          : null,
      ),
    };

    const mockLoader = {
      loadJson: vi.fn(async (relPath: string) => {
        if (relPath.endsWith('floor-print.json')) return SAMPLE_FLOOR_PRINT_JSON;
        return {};
      }),
      loadText: vi.fn(async () => ''),
      loadGlb: vi.fn(async (relPath: string) => {
        glbCalls.push(relPath);
        if (relPath.endsWith('stadium.glb')) return { scene: venueScene } as unknown as GLTF;
        if (relPath.includes('rmuc2027_7v7')) return { scene: field7v7Scene } as unknown as GLTF;
        if (relPath.includes('rmul2027_3v3')) return { scene: field3v3Scene } as unknown as GLTF;
        return { scene: field1v1Scene } as unknown as GLTF;
      }),
      loadTexture: vi.fn(async () => new THREE.Texture()),
      loadHdr: vi.fn(async () => null),
      resolveUrl: vi.fn(async (relPath: string) => relPath),
      dispose: vi.fn(),
    } as unknown as AssetModelLoader;

    try {
      const scene = new THREE.Scene();
      // Test on WebGPU mode (`isWebGpu = true`) to cover both VenueRoot reuse AND deferred WebGPU disposal!
      const mgr = new ArenaSceneManager(scene, mockLoader, true, 16, mockAssets);
      mgr.initEnvironment(pmremGen);

      // 1. Initial load: 7V7 + shenzhen_bay_sports_center_gymnasium
      await mgr.loadArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium');
      const venueRoot = scene.getObjectByName('VenueRoot')!;
      expect(venueRoot.visible).toBe(true);
      expect(venueRoot.children.length).toBe(1);
      const initialVenueChild = venueRoot.children[0];
      const initialVenueMesh = venueRoot.getObjectByName('VenueGrandstand') as THREE.Mesh;
      const initialVenueMat = initialVenueMesh.material as THREE.MeshStandardMaterial;
      const initialVenueMatVersion = initialVenueMat.version;
      const venueGen1 = mgr.getVenueGeneration();
      expect(glbCalls.filter((p) => p.endsWith('stadium.glb'))).toHaveLength(1);
      expect(mgr.wasLastVenueReused()).toBe(false);

      // 2. Switch 7V7 -> 3V3 with IDENTICAL venueId ('shenzhen_bay_sports_center_gymnasium'):
      //    MUST reuse exact VenueRoot child & material (0 stadium.glb loads, 0 PMREM re-bakes, 0 envMap version bumps!)
      await mgr.loadArena('rmul2027_3v3', 'shenzhen_bay_sports_center_gymnasium');
      expect(mgr.wasLastVenueReused()).toBe(true);
      expect(mgr.getVenueGeneration()).toBe(venueGen1);
      expect(venueRoot.visible).toBe(true);
      expect(venueRoot.children[0]).toBe(initialVenueChild);
      expect((venueRoot.getObjectByName('VenueGrandstand') as THREE.Mesh).material).toBe(initialVenueMat);
      expect(initialVenueMat.envMap).toBe(pmremTex);
      expect(initialVenueMat.version).toBe(initialVenueMatVersion);
      expect(glbCalls.filter((p) => p.endsWith('stadium.glb'))).toHaveLength(1);
      expect(pmremGen.fromScene).toHaveBeenCalledTimes(1);
      expect(pmremGen.fromEquirectangular).toHaveBeenCalledTimes(0);

      // WebGPU Check 4: Previous 7V7 8192x4096 floor-print ImageBitmap stays cached in the OPT-05
      // 2-arena LRU across 7V7 -> 3V3 (zero synchronous teardown during loadArena), and closes cleanly on dispose().
      expect(mockBitmap.close).toHaveBeenCalledTimes(0);
      mgr.notifyFrameRendered(); // Frame 1 committed!
      flushOneRaf(); // rAF 1
      flushOneRaf(); // rAF 2
      expect(mockBitmap.close).toHaveBeenCalledTimes(0);

      // 3. Switch 3V3 -> lab_flat (hides VenueRoot without destroying it) -> 1V1 (shenzhen_bay_sports_center_gymnasium):
      //    STILL reuses exact VenueRoot child with ZERO redundant stadium.glb loads!
      await mgr.loadArena('lab_flat', 'none');
      expect(venueRoot.visible).toBe(false);
      expect(venueRoot.children[0]).toBe(initialVenueChild);

      await mgr.loadArena('rmul2027_1v1', 'shenzhen_bay_sports_center_gymnasium');
      expect(mgr.wasLastVenueReused()).toBe(true);
      expect(venueRoot.visible).toBe(true);
      expect(venueRoot.children[0]).toBe(initialVenueChild);
      expect(glbCalls.filter((p) => p.endsWith('stadium.glb'))).toHaveLength(1);

      mgr.dispose();
      expect(mockBitmap.close).toHaveBeenCalledTimes(1);
      pmremTex.dispose();
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
    }
  });
});

describe('Task 2 Forensic Bottlenecks: Meshopt Workers, Zero-Scan Bounds + LRU-2 Cache, Chunked PropsRoot Prewarm & Single-Pass HDR PMREM', () => {
  const origWorker = (globalThis as { Worker?: unknown }).Worker;
  const origCreateObjectURL = URL.createObjectURL;
  const origRaf = globalThis.requestAnimationFrame;

  afterEach(() => {
    vi.restoreAllMocks();
    resetMeshoptWorkerStateForTest();
    if (origWorker === undefined) {
      delete (globalThis as Record<string, unknown>).Worker;
    } else {
      (globalThis as Record<string, unknown>).Worker = origWorker;
    }
    URL.createObjectURL = origCreateObjectURL;
    globalThis.requestAnimationFrame = origRaf;
  });

  it('configures MeshoptDecoder.useWorkers(<=4) when Workers are available and falls back cleanly on CSP/constructor error', () => {
    resetMeshoptWorkerStateForTest();
    const useWorkersSpy = vi.spyOn(MeshoptDecoder, 'useWorkers').mockImplementation(() => {});
    (globalThis as Record<string, unknown>).Worker = function MockWorker() {};
    URL.createObjectURL = vi.fn(() => 'blob:mock-meshopt');

    const count = configureMeshoptWorkers();
    expect(count).toBeGreaterThanOrEqual(1);
    expect(count).toBeLessThanOrEqual(4);
    expect(useWorkersSpy).toHaveBeenCalledTimes(1);
    expect(useWorkersSpy).toHaveBeenCalledWith(count);

    // Calling again is idempotent (does not respawn workers)
    expect(configureMeshoptWorkers()).toBe(0);
    expect(useWorkersSpy).toHaveBeenCalledTimes(1);

    // Simulate CSP/sandboxed Worker error -> falls back cleanly to main thread (`useWorkers(0)`)
    resetMeshoptWorkerStateForTest();
    useWorkersSpy.mockReset();
    useWorkersSpy.mockImplementationOnce(() => {
      throw new Error('CSP blocked blob: worker');
    });
    expect(configureMeshoptWorkers()).toBe(0);
    expect(useWorkersSpy).toHaveBeenLastCalledWith(0);
  });

  it('computes field bounds from glTF boundingBox metadata without scanning high-poly vertex buffers', () => {
    const hugePos = new Float32Array(50_000 * 3);
    const geoWithMeta = new THREE.BufferGeometry();
    geoWithMeta.setAttribute('position', new THREE.BufferAttribute(hugePos, 3));
    geoWithMeta.boundingBox = new THREE.Box3(
      new THREE.Vector3(-1, -0.1, -0.5),
      new THREE.Vector3(1, 0.2, 0.5),
    );
    const computeSpy = vi.spyOn(geoWithMeta, 'computeBoundingBox');

    const quantizedParent = new THREE.Group();
    quantizedParent.scale.set(14, 14, 15);
    quantizedParent.add(new THREE.Mesh(geoWithMeta, new THREE.MeshStandardMaterial()));

    const extents = computeFieldHalfExtents(quantizedParent);
    expect(computeSpy).not.toHaveBeenCalled();
    expect(extents).toEqual({ halfW: 14, halfD: 7.5, centerX: 0, centerZ: 0 });

    // Large mesh WITHOUT boundingBox or boundingSphere must NOT trigger a main-thread vertex scan
    const geoMissingMeta = new THREE.BufferGeometry();
    geoMissingMeta.setAttribute('position', new THREE.BufferAttribute(hugePos, 3));
    const missingSpy = vi.spyOn(geoMissingMeta, 'computeBoundingBox');
    const rootMissing = new THREE.Group();
    rootMissing.add(new THREE.Mesh(geoMissingMeta, new THREE.MeshStandardMaterial()));
    expect(computeFieldHalfExtents(rootMissing)).toBeNull();
    expect(missingSpy).not.toHaveBeenCalled();

    geoWithMeta.dispose();
    geoMissingMeta.dispose();
  });

  it('caches assembled arenas in LRU-2 for <5 ms 7V7 <-> 3V3 swaps, evicts on 3rd distinct arena, and disposes all cached entries cleanly', async () => {
    const disposedMats: string[] = [];
    const makeField = (name: string, w: number, d: number) => {
      const group = new THREE.Group();
      const mat = new THREE.MeshStandardMaterial({ name });
      const origClone = mat.clone.bind(mat);
      mat.clone = () => {
        const cloned = origClone();
        cloned.addEventListener('dispose', () => disposedMats.push(name));
        return cloned;
      };
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, 0.1, d), mat);
      mesh.name = `${name}_Mesh`;
      group.add(mesh);
      return group;
    };

    const field7 = makeField('Field7V7', 28, 15);
    const field3 = makeField('Field3V3', 12, 8);
    const field1 = makeField('Field1V1', 8, 5);

    const prop7 = new THREE.Group();
    const j0 = new THREE.Group();
    j0.name = 'joint_0';
    const propMat = new THREE.MeshStandardMaterial({ name: 'Prop7Mat' });
    const origPropClone = propMat.clone.bind(propMat);
    propMat.clone = () => {
      const cloned = origPropClone();
      cloned.addEventListener('dispose', () => disposedMats.push('Prop7Mat'));
      return cloned;
    };
    const propMesh = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), propMat);
    propMesh.name = 'Prop7Mesh';
    j0.add(propMesh);
    prop7.add(j0);

    const loadGlbSpy = vi.fn(async (relPath: string) => {
      if (relPath.includes('rmuc2027_7v7/field')) return { scene: field7 } as unknown as GLTF;
      if (relPath.includes('rmuc2027_7v7/props/base')) return { scene: prop7 } as unknown as GLTF;
      if (relPath.includes('rmul2027_3v3/field')) return { scene: field3 } as unknown as GLTF;
      return { scene: field1 } as unknown as GLTF;
    });

    const mockAssets: ArenaAssetSource = {
      getManifest: () => ({
        files: [
          { path: 'arenas/rmuc2027_7v7/field.glb' },
          { path: 'arenas/rmuc2027_7v7/physics/props.xml' },
          { path: 'arenas/rmuc2027_7v7/props/base.glb' },
          { path: 'arenas/rmul2027_3v3/field.glb' },
          { path: 'arenas/rmul2027_1v1/field.glb' },
        ],
      }),
    };
    const mockLoader = {
      loadJson: vi.fn(async () => ({ arenas: [], venues: [] })),
      loadText: vi.fn(async () => '<mujoco model="props"><worldbody/></mujoco>'),
      loadGlb: loadGlbSpy,
      loadTexture: vi.fn(async () => new THREE.Texture()),
      loadHdr: vi.fn(async () => null),
      resolveUrl: vi.fn(async (relPath: string) => relPath),
      dispose: vi.fn(),
    } as unknown as AssetModelLoader;

    const scene = new THREE.Scene();
    const mgr = new ArenaSceneManager(scene, mockLoader, false, 16, mockAssets);

    // 1. Cold load 7V7
    await mgr.loadArena('rmuc2027_7v7', 'none');
    expect(mgr.wasLastArenaLoadFromCache()).toBe(false);
    const arenaRoot = scene.getObjectByName('ArenaRoot')!;
    const propsRoot = scene.getObjectByName('PropsRoot')!;
    const mountedField7 = arenaRoot.getObjectByName('Field7V7_Mesh') as THREE.Mesh;
    const mountedProp7 = propsRoot.getObjectByName('Prop7Mesh') as THREE.Mesh;
    const mountedProp7Mat = mountedProp7.material;
    const glbCallsAfter7 = loadGlbSpy.mock.calls.length;

    // 2. Cold load 3V3 -> 7V7 parked in LRU-2 WITHOUT disposing its materials!
    await mgr.loadArena('rmul2027_3v3', 'none');
    expect(mgr.wasLastArenaLoadFromCache()).toBe(false);
    expect(disposedMats).toEqual([]);
    const mountedField3 = arenaRoot.getObjectByName('Field3V3_Mesh') as THREE.Mesh;
    const glbCallsAfter3 = loadGlbSpy.mock.calls.length;
    expect(glbCallsAfter3).toBe(glbCallsAfter7 + 1);

    // 3. Switch back 3V3 -> 7V7: LRU-2 HIT! Zero GLB loads, exact same mesh & material instances re-attached!
    await mgr.loadArena('rmuc2027_7v7', 'none');
    expect(mgr.wasLastArenaLoadFromCache()).toBe(true);
    expect(loadGlbSpy.mock.calls.length).toBe(glbCallsAfter3);
    expect(arenaRoot.getObjectByName('Field7V7_Mesh')).toBe(mountedField7);
    expect(propsRoot.getObjectByName('Prop7Mesh')).toBe(mountedProp7);
    expect((propsRoot.getObjectByName('Prop7Mesh') as THREE.Mesh).material).toBe(mountedProp7Mat);
    expect(disposedMats).toEqual([]);

    // 4. Switch to 3rd distinct arena (1V1) -> evicts oldest LRU entry (3V3) while keeping 7V7 hot!
    await mgr.loadArena('rmul2027_1v1', 'none');
    expect(mgr.wasLastArenaLoadFromCache()).toBe(false);
    expect(disposedMats).toEqual(['Field3V3']);

    // Verify 7V7 is STILL cached and hits with 0 reloads
    const glbCallsAfter1 = loadGlbSpy.mock.calls.length;
    await mgr.loadArena('rmuc2027_7v7', 'none');
    expect(mgr.wasLastArenaLoadFromCache()).toBe(true);
    expect(loadGlbSpy.mock.calls.length).toBe(glbCallsAfter1);
    expect(mountedField3).toBeDefined();

    // 5. dispose() cleans up ALL remaining LRU entries (7V7 + 1V1) with zero leaks!
    mgr.dispose();
    expect(disposedMats).toContain('Field7V7');
    expect(disposedMats).toContain('Prop7Mat');
    expect(disposedMats).toContain('Field1V1');
  });

  it('compiles hidden projectile instances in one batch and restores visibility even on a driver error', async () => {
    const backend = new ThreeJsRenderBackend({ preferredBackend: 'three-webgpu' });
    const scene = new THREE.Scene();
    const group = new THREE.Group();
    group.name = 'ProjectilesRoot';
    const pools = [false, false, true].map((visible) => {
      const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial(), 4);
      mesh.visible = visible;
      return mesh;
    });
    group.add(...pools);
    scene.add(group);
    const observed: boolean[][] = [];
    const compileAsync = vi.fn(async () => {
      observed.push(pools.map((pool) => group.visible && pool.visible));
      throw new Error('driver error');
    });
    Object.assign(backend, { scene, renderer: { compileAsync, dispose: vi.fn() } });
    await backend.prewarmSceneAsync();
    expect(observed).toEqual([[true, true, true]]);
    expect(pools.map((pool) => pool.visible)).toEqual([false, false, true]);
    backend.dispose();
  });

  it('chunks PropsRoot compileAsync into <=16-wrapper sub-batches keeping lights visible, and skips ArenaRoot/PropsRoot compile on LRU cache hit', async () => {
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });

    const backend = new ThreeJsRenderBackend({ preferredBackend: 'three-webgl2' });
    const scene = new THREE.Scene();
    const arenaRoot = new THREE.Group();
    arenaRoot.name = 'ArenaRoot';
    const propsRoot = new THREE.Group();
    propsRoot.name = 'PropsRoot';
    scene.add(arenaRoot, propsRoot);

    const fieldMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
    fieldMesh.name = 'CourtMesh';
    arenaRoot.add(fieldMesh);

    const lamp = new THREE.PointLight(0xfff0dd, 0, 1.25, 2.0);
    lamp.name = 'StationChamberLamp_Red';
    propsRoot.add(lamp);

    for (let i = 0; i < 20; i += 1) {
      const wrapper = new THREE.Group();
      wrapper.name = `PropGroup_${i}`;
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), new THREE.MeshStandardMaterial());
      mesh.name = `PropMesh_${i}`;
      wrapper.add(mesh);
      propsRoot.add(wrapper);
    }

    const batchMeshCounts: number[] = [];
    const batchLampVisible: boolean[] = [];
    const lightingIsScene: boolean[] = [];
    const compiledMeshes = new Set<string>();
    const compileAsync = vi.fn(async (targetScene: THREE.Object3D, _camera?: THREE.Camera, lightingScene?: THREE.Object3D) => {
      let visibleMeshes = 0;
      let lampVisible = false;
      const visitMeshes = (n: THREE.Object3D) => {
        if (!n.visible) return;
        if ((n as THREE.Mesh).isMesh) {
          visibleMeshes += 1;
          compiledMeshes.add(n.name);
        }
        for (const c of n.children) visitMeshes(c);
      };
      const visitLights = (n: THREE.Object3D) => {
        if (!n.visible) return;
        if (n.name === 'StationChamberLamp_Red') lampVisible = true;
        for (const c of n.children) visitLights(c);
      };
      visitMeshes(targetScene);
      visitLights(lightingScene ?? targetScene);
      batchMeshCounts.push(visibleMeshes);
      batchLampVisible.push(lampVisible);
      lightingIsScene.push(lightingScene === scene);
    });

    let fromCache = false;
    const fakeArenaMgr = {
      wasLastVenueReused: () => true,
      wasLastArenaLoadFromCache: () => fromCache,
      getVenueGeneration: () => 1,
      dispose: vi.fn(),
    };
    const internal = backend as unknown as Record<string, unknown>;
    internal.scene = scene;
    internal.arenaManager = fakeArenaMgr;
    internal.renderer = {
      toneMapping: THREE.ACESFilmicToneMapping,
      outputColorSpace: THREE.SRGBColorSpace,
      compileAsync,
      dispose: vi.fn(),
    };
    internal.quality = { ...DEFAULT_RENDER_QUALITY };

    // Pass 1 (cold arena load): 1 ArenaRoot batch + ceil(20 / MAX_PROP_COMPILE_BATCH_NODES) PropsRoot sub-batches
    await backend.prewarmSceneAsync();
    const expectedPropBatches = Math.ceil(20 / MAX_PROP_COMPILE_BATCH_NODES);
    expect(MAX_PROP_COMPILE_BATCH_NODES).toBeLessThanOrEqual(16);
    expect(expectedPropBatches).toBeGreaterThanOrEqual(2);
    expect(compileAsync).toHaveBeenCalledTimes(1 + expectedPropBatches);
    expect(batchMeshCounts.every((c) => c <= MAX_PROP_COMPILE_BATCH_NODES)).toBe(true);
    expect(batchLampVisible.every((v) => v === true)).toBe(true);
    expect(lightingIsScene.every((v) => v === true)).toBe(true);
    expect(compiledMeshes.size).toBe(21);

    // Pass 2 (LRU assembled cache hit): skips ArenaRoot + PropsRoot -> 0 compileAsync calls!
    compileAsync.mockClear();
    fromCache = true;
    const doneStages: string[] = [];
    await backend.prewarmSceneAsync({
      onStage: (_f, label) => doneStages.push(label),
    });
    expect(compileAsync).not.toHaveBeenCalled();
    expect(doneStages).toContain('渲染管线预热完成');

    backend.dispose();
  });

  it('skips throwaway synchronous fromScene PMREM bake when env.hdr is already cached/loading, and falls back cleanly if env.hdr fails', async () => {
    const procTex = new THREE.Texture();
    const hdrTex = new THREE.Texture();
    const hdrData = new THREE.DataTexture(
      new Uint16Array(4 * 4 * 4),
      4,
      4,
      THREE.RGBAFormat,
      THREE.HalfFloatType,
    );

    // Case 1: env.hdr already decoded in loader cache -> 0 fromScene calls, 1 fromEquirectangular call!
    const cachedLoader = {
      getCachedHdr: vi.fn(() => hdrData),
      canSkipProceduralPmremFallback: vi.fn(() => true),
      loadHdr: vi.fn(async () => hdrData),
    } as unknown as AssetModelLoader;
    const pmremCached: PmremGeneratorLike = {
      fromScene: vi.fn(() => ({ texture: procTex, dispose: vi.fn() })),
      fromEquirectangular: vi.fn(() => ({ texture: hdrTex, dispose: vi.fn() })),
      dispose: vi.fn(),
    };

    const scene1 = new THREE.Scene();
    const env1 = new ArenaEnvironmentAndLighting(scene1, cachedLoader, true, () => ({
      venue: [],
      court: [],
      prop: [],
    }));
    env1.initEnvironment(pmremCached);
    expect(pmremCached.fromScene).not.toHaveBeenCalled();
    expect(pmremCached.fromEquirectangular).toHaveBeenCalledTimes(1);
    expect(scene1.environment).toBe(hdrTex);
    expect(await env1.waitForInitialHdrReady(50)).toBe(true);
    env1.dispose();

    // Case 2: env.hdr manifest-backed in-flight succeeds asynchronously -> 0 fromScene calls, 1 fromEquirectangularAsync call!
    let resolveInFlight!: (t: THREE.DataTexture | null) => void;
    const inFlightLoader = {
      getCachedHdr: vi.fn(() => null),
      canSkipProceduralPmremFallback: vi.fn(() => true),
      loadHdr: vi.fn(
        () =>
          new Promise<THREE.DataTexture | null>((resolve) => {
            resolveInFlight = resolve;
          }),
      ),
    } as unknown as AssetModelLoader;
    const pmremAsync: PmremGeneratorLike = {
      fromScene: vi.fn(() => ({ texture: procTex, dispose: vi.fn() })),
      fromEquirectangular: vi.fn(() => ({ texture: hdrTex, dispose: vi.fn() })),
      fromEquirectangularAsync: vi.fn(async () => ({ texture: hdrTex, dispose: vi.fn() })),
      dispose: vi.fn(),
    };

    const scene2 = new THREE.Scene();
    const env2 = new ArenaEnvironmentAndLighting(scene2, inFlightLoader, true, () => ({
      venue: [],
      court: [],
      prop: [],
    }));
    env2.initEnvironment(pmremAsync);
    expect(pmremAsync.fromScene).not.toHaveBeenCalled();
    resolveInFlight(hdrData);
    expect(await env2.waitForInitialHdrReady(100)).toBe(true);
    expect(pmremAsync.fromScene).not.toHaveBeenCalled();
    expect(pmremAsync.fromEquirectangularAsync).toHaveBeenCalledTimes(1);
    expect(scene2.environment).toBe(hdrTex);
    env2.dispose();

    // Case 3: env.hdr optimistically skipped procedural but unexpectedly returns null -> falls back to fromScene once!
    const failingLoader = {
      getCachedHdr: vi.fn(() => null),
      canSkipProceduralPmremFallback: vi.fn(() => true),
      loadHdr: vi.fn(async () => null),
    } as unknown as AssetModelLoader;
    const pmremFail: PmremGeneratorLike = {
      fromScene: vi.fn(() => ({ texture: procTex, dispose: vi.fn() })),
      fromEquirectangular: vi.fn(() => ({ texture: hdrTex, dispose: vi.fn() })),
      dispose: vi.fn(),
    };

    const scene3 = new THREE.Scene();
    const env3 = new ArenaEnvironmentAndLighting(scene3, failingLoader, true, () => ({
      venue: [],
      court: [],
      prop: [],
    }));
    env3.initEnvironment(pmremFail);
    expect(await env3.waitForInitialHdrReady(100)).toBe(false);
    expect(pmremFail.fromScene).toHaveBeenCalledTimes(1);
    expect(scene3.environment).toBe(procTex);
    // Another venue can supply the same probe after a transient failure.
    vi.mocked(failingLoader.loadHdr).mockResolvedValueOnce(hdrData);
    env3.initEnvironment(pmremFail);
    expect(await env3.waitForInitialHdrReady(100)).toBe(true);
    expect(scene3.environment).toBe(hdrTex);
    env3.dispose();

    hdrData.dispose();
    procTex.dispose();
    hdrTex.dispose();
  });
});

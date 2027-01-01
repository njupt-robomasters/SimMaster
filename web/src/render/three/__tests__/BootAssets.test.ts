import * as THREE from 'three';
import { afterEach, expect, it, vi } from 'vitest';
import {
  ArenaEnvironmentAndLighting,
  waitForSceneInitialHdrReady,
  type PmremGeneratorLike,
} from '../../ArenaEnvironmentAndLighting';
import { AssetModelLoader, detectWebpSupportOnce } from '../../AssetModelLoader';

/** Build a valid GLB with an embedded WebP bufferView image and EXT_texture_webp extension. */
function buildGlbWithEmbeddedWebp(webpBytes: Uint8Array, extraLabel = 'mat'): ArrayBuffer {
  const binPad = (4 - (webpBytes.byteLength % 4)) % 4;
  const binLen = webpBytes.byteLength + binPad;

  const gltfJson = {
    asset: { version: '2.0' },
    extensionsUsed: ['EXT_texture_webp'],
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: `${extraLabel}_node`, mesh: 0 }],
    meshes: [{ primitives: [{ attributes: {}, material: 0 }] }],
    materials: [
      {
        name: extraLabel,
        pbrMetallicRoughness: {
          baseColorTexture: { index: 0 },
        },
      },
    ],
    textures: [{ extensions: { EXT_texture_webp: { source: 0 } } }],
    images: [{ mimeType: 'image/webp', bufferView: 0 }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: webpBytes.byteLength }],
    buffers: [{ byteLength: binLen }],
  };

  const jsonRaw = new TextEncoder().encode(JSON.stringify(gltfJson));
  const jsonPad = (4 - (jsonRaw.byteLength % 4)) % 4;
  const jsonLen = jsonRaw.byteLength + jsonPad;

  const totalLen = 12 + 8 + jsonLen + 8 + binLen;
  const buf = new ArrayBuffer(totalLen);
  const dv = new DataView(buf);
  dv.setUint32(0, 0x46546c67, true); // 'glTF'
  dv.setUint32(4, 2, true);
  dv.setUint32(8, totalLen, true);
  dv.setUint32(12, jsonLen, true);
  dv.setUint32(16, 0x4e4f534a, true); // 'JSON'
  const u8 = new Uint8Array(buf);
  u8.set(jsonRaw, 20);
  u8.fill(0x20, 20 + jsonRaw.byteLength, 20 + jsonLen);

  const binHeaderOffset = 20 + jsonLen;
  dv.setUint32(binHeaderOffset, binLen, true);
  dv.setUint32(binHeaderOffset + 4, 0x004e4942, true); // 'BIN\0'
  u8.set(webpBytes, binHeaderOffset + 8);
  return buf;
}

const origCreateImageBitmap = (globalThis as { createImageBitmap?: unknown }).createImageBitmap;

afterEach(() => {
  vi.restoreAllMocks();
  if (origCreateImageBitmap !== undefined) {
    (globalThis as { createImageBitmap?: unknown }).createImageBitmap = origCreateImageBitmap;
  } else {
    delete (globalThis as { createImageBitmap?: unknown }).createImageBitmap;
  }
});

it('FIX #2: deduplicates shared embedded WebP textures across GLBs, reads GLBs directly via getArrayBuffer, and decodes loadTextureBitmap off-main-thread', async () => {
  const sharedWebpPayload = new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
    0x56, 0x50, 0x38, 0x20, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88,
  ]);
  const fieldGlb = buildGlbWithEmbeddedWebp(sharedWebpPayload, 'field_metal');
  const baseGlb = buildGlbWithEmbeddedWebp(sharedWebpPayload, 'base_metal');
  const stationGlb = buildGlbWithEmbeddedWebp(sharedWebpPayload, 'station_metal');
  const floorPrintBlob = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])], {
    type: 'image/png',
  });

  const closedBitmaps: number[] = [];
  let bitmapId = 0;
  const createImageBitmapMock = vi.fn(async (_blob: Blob, _opts?: ImageBitmapOptions) => {
    const id = ++bitmapId;
    return {
      width: 1024,
      height: 1024,
      close: vi.fn(() => closedBitmaps.push(id)),
    } as unknown as ImageBitmap;
  });
  (globalThis as { createImageBitmap?: unknown }).createImageBitmap = createImageBitmapMock;

  const urlResolver = vi.fn(async (rel: string) => `blob:should-not-be-used/${rel}`);
  const getArrayBufferMock = vi.fn(async (rel: string) => {
    if (rel === 'arenas/rmuc/field.glb') return fieldGlb.slice(0);
    if (rel === 'arenas/rmuc/props/base.glb') return baseGlb.slice(0);
    if (rel === 'arenas/rmuc/props/station.glb') return stationGlb.slice(0);
    return null;
  });
  const getBlobMock = vi.fn(async (rel: string) => {
    if (rel === 'arenas/rmuc/floor-print.png') return floorPrintBlob;
    return null;
  });

  // Verify module-level WebP probe returns the exact same Promise singleton
  const webpA = detectWebpSupportOnce();
  const webpB = detectWebpSupportOnce();
  expect(webpA).toBe(webpB);

  const loader = new AssetModelLoader({
    assetUrlResolver: urlResolver,
    corruptAssetRecovery: {
      evictCachedAsset: vi.fn(async () => {}),
      getArrayBuffer: getArrayBufferMock,
      getBlob: getBlobMock,
    },
  });

  // Load 3 separate GLBs that share identical embedded WebP texture bytes concurrently
  const [gltf1, gltf2, gltf3] = await Promise.all([
    loader.loadGlb('arenas/rmuc/field.glb'),
    loader.loadGlb('arenas/rmuc/props/base.glb'),
    loader.loadGlb('arenas/rmuc/props/station.glb'),
  ]);

  // Direct ArrayBuffer path bypassed assetUrlResolver completely!
  expect(urlResolver).not.toHaveBeenCalled();
  expect(getArrayBufferMock).toHaveBeenCalledTimes(3);

  // 3 GLBs shared the exact same decoded ImageBitmap -> createImageBitmap called ONLY ONCE!
  expect(createImageBitmapMock).toHaveBeenCalledTimes(1);

  // Extract baseColor map from each GLTF and confirm they share the same underlying Source
  const getFirstMap = (root: THREE.Object3D): THREE.Texture | null => {
    let found: THREE.Texture | null = null;
    root.traverse((o) => {
      if (o instanceof THREE.Mesh && o.material instanceof THREE.MeshStandardMaterial && o.material.map) {
        found = o.material.map;
      }
    });
    return found;
  };
  const map1 = getFirstMap(gltf1.scene);
  const map2 = getFirstMap(gltf2.scene);
  const map3 = getFirstMap(gltf3.scene);
  expect(map1).toBeInstanceOf(THREE.Texture);
  expect(map2).toBeInstanceOf(THREE.Texture);
  expect(map3).toBeInstanceOf(THREE.Texture);
  expect(map1!.source).toBe(map2!.source);
  expect(map2!.source).toBe(map3!.source);
  // Cloned wrappers have distinct identities so per-material settings stay isolated
  expect(map1).not.toBe(map2);

  // Off-main-thread loadTextureBitmap for lossless floor-print.png (direct getBlob, no WebP rewrite)
  const fpTex = await loader.loadTextureBitmap('arenas/rmuc/floor-print.png', {
    srgb: false,
    flipY: false,
    preserveFormat: true,
    wrapS: THREE.ClampToEdgeWrapping,
    wrapT: THREE.ClampToEdgeWrapping,
  });
  expect(getBlobMock).toHaveBeenCalledWith('arenas/rmuc/floor-print.png');
  expect(createImageBitmapMock).toHaveBeenCalledTimes(2);
  expect(fpTex.colorSpace).toBe(THREE.NoColorSpace);
  expect(fpTex.flipY).toBe(false);
  expect(fpTex.wrapS).toBe(THREE.ClampToEdgeWrapping);

  // Dispose cleans up and closes every cached ImageBitmap
  loader.dispose();
  expect(closedBitmaps).toEqual([1, 2]);
});

it('FIX #3: waitForInitialHdrReady resolves fast when cached HDR completes and caps slow cold networks at timeoutMs', async () => {
  const procTex = new THREE.Texture();
  const hdrTex = new THREE.Texture();
  let resolveFastHdr!: (tex: THREE.DataTexture | null) => void;

  const fastLoader = {
    loadHdr: vi.fn(
      () =>
        new Promise<THREE.DataTexture | null>((resolve) => {
          resolveFastHdr = resolve;
        }),
    ),
  } as unknown as AssetModelLoader;
  const pmremGen: PmremGeneratorLike = {
    fromScene: vi.fn(() => ({ texture: procTex, dispose: vi.fn() })),
    fromEquirectangular: vi.fn(() => ({ texture: hdrTex, dispose: vi.fn() })),
    dispose: vi.fn(),
  };

  const sceneA = new THREE.Scene();
  const envA = new ArenaEnvironmentAndLighting(sceneA, fastLoader, true, () => ({
    venue: [],
    court: [],
    prop: [],
  }));
  envA.initEnvironment(pmremGen);

  const waitA = waitForSceneInitialHdrReady(sceneA, 150);
  const hdrData = new THREE.DataTexture(new Uint16Array(4 * 4 * 4), 4, 4, THREE.RGBAFormat, THREE.HalfFloatType);
  resolveFastHdr(hdrData);
  expect(await waitA).toBe(true);
  expect(sceneA.environment).toBe(hdrTex);
  // Subsequent wait returns immediately once settled
  expect(await envA.waitForInitialHdrReady(10)).toBe(true);
  envA.dispose();

  // Slow cold network case: never resolves -> strictly capped at timeoutMs (25 ms)
  const slowLoader = {
    loadHdr: vi.fn(() => new Promise<THREE.DataTexture | null>(() => {})),
  } as unknown as AssetModelLoader;
  const sceneB = new THREE.Scene();
  const envB = new ArenaEnvironmentAndLighting(sceneB, slowLoader, true, () => ({
    venue: [],
    court: [],
    prop: [],
  }));
  envB.initEnvironment(pmremGen);
  vi.useFakeTimers();
  try {
    const settled = vi.fn();
    const slowWait = waitForSceneInitialHdrReady(sceneB, 25).then(settled);
    await vi.advanceTimersByTimeAsync(24);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith(false);
    await slowWait;
  } finally {
    vi.useRealTimers();
    envB.dispose();
  }

  hdrData.dispose();
  procTex.dispose();
  hdrTex.dispose();
});

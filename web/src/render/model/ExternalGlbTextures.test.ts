import * as THREE from 'three';
import { afterEach, expect, it, vi } from 'vitest';
import { AssetModelLoader } from '../AssetModelLoader';

const modelPath = 'arenas/test/field.glb';
const imagePath = 'arenas/shared/court-color.webp';

function externalTextureGlb(): ArrayBuffer {
  const data = new TextEncoder().encode(JSON.stringify({
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: {}, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }],
    textures: [{ source: 0, sampler: 0 }],
    samplers: [{ minFilter: 9728, wrapS: 33648 }],
    images: [{ uri: '../shared/court-color.webp', extras: { surface: 'court' } }],
  }));
  const jsonLength = Math.ceil(data.byteLength / 4) * 4;
  const glb = new ArrayBuffer(20 + jsonLength);
  const header = new DataView(glb);
  [0x46546c67, 2, glb.byteLength, jsonLength, 0x4e4f534a].forEach((v, i) => header.setUint32(i * 4, v, true));
  new Uint8Array(glb, 20).fill(0x20).set(data);
  return glb;
}

function materialMap(root: THREE.Object3D): THREE.Texture {
  const mesh = root.children[0];
  if (!(mesh instanceof THREE.Mesh) || !(mesh.material instanceof THREE.MeshStandardMaterial)
    || !mesh.material.map) throw new Error('Missing glTF base-color texture');
  return mesh.material.map;
}

afterEach(() => vi.unstubAllGlobals());

it('shares the preferred external image with standalone textures while isolating glTF sampler state', async () => {
  const close = vi.fn();
  const decode = vi.fn(async () => ({ width: 2, height: 2, close }));
  const read = vi.fn(async () => new Blob(['image']));
  const resolve = vi.fn();
  vi.stubGlobal('createImageBitmap', decode);
  const loader = new AssetModelLoader({
    assetArrayBufferResolver: async () => externalTextureGlb(),
    assetBlobResolver: read,
    assetUrlResolver: resolve,
    corruptAssetRecovery: null,
  });
  try {
    const [glb, standalone] = await Promise.all([
      loader.loadGlb(modelPath),
      loader.loadTextureBitmap(imagePath, { wrapS: THREE.ClampToEdgeWrapping }),
    ]);
    const texture = materialMap(glb.scene);
    expect(texture).not.toBe(standalone);
    expect(texture.source).toBe(standalone.source);
    expect(texture.wrapS).toBe(THREE.MirroredRepeatWrapping);
    expect(texture.generateMipmaps).toBe(false);
    expect(texture.userData.surface).toBe('court');
    expect(standalone.wrapS).toBe(THREE.ClampToEdgeWrapping);
    expect(read).toHaveBeenCalledExactlyOnceWith(imagePath);
    expect(resolve).not.toHaveBeenCalled();
    expect(decode).toHaveBeenCalledTimes(1);
  } finally {
    loader.dispose();
  }
  expect(close).toHaveBeenCalledTimes(1);
});

it('retries the model once and evicts only the corrupt cached external image', async () => {
  const model = externalTextureGlb();
  const evictCachedAsset = vi.fn();
  const origin = vi.fn(async (url: string) => new Response(url.endsWith('.glb') ? model : 'valid'));
  const repaired = { width: 2, height: 2, close: vi.fn() };
  const decode = vi.fn(async (blob: Blob) => {
    if (await blob.text() !== 'valid') throw new Error('Invalid image');
    return repaired;
  });
  vi.stubGlobal('fetch', origin);
  vi.stubGlobal('createImageBitmap', decode);
  const loader = new AssetModelLoader({
    assetBaseUrl: './bundle/',
    assetBlobResolver: async () => new Blob(['invalid']),
    corruptAssetRecovery: {
      evictCachedAsset,
      getAssetUrl: path => `./assets/${path}?v=deadbeef`,
    },
    onWarn: vi.fn(),
  });
  try {
    const glb = await loader.loadGlb(modelPath);
    expect(materialMap(glb.scene).image).toBe(repaired);
    expect(await loader.loadGlb(modelPath)).toBe(glb);
    expect(evictCachedAsset).toHaveBeenCalledExactlyOnceWith(imagePath);
    expect(origin.mock.calls).toEqual([
      [`./bundle/${modelPath}`, undefined],
      [`./bundle/${modelPath}`, { cache: 'no-store' }],
      [`./bundle/${imagePath}?v=deadbeef`, { cache: 'no-store' }],
    ]);
    expect(decode).toHaveBeenCalledTimes(2);
  } finally {
    loader.dispose();
  }
  expect(repaired.close).toHaveBeenCalledTimes(1);
});

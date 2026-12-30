import { afterEach, expect, it, vi } from 'vitest';
import { AssetModelLoader } from '../AssetModelLoader';
import { DecodedAssetPool } from '../DecodedAssetPool';

afterEach(() => vi.unstubAllGlobals());

it('never repairs a corrupt imported package from the built-in model sharing its profile ID', async () => {
  const origin = vi.fn();
  const evictCachedAsset = vi.fn();
  vi.stubGlobal('fetch', origin);
  const loader = new AssetModelLoader({
    importedRobot: true, assetArrayBufferResolver: async () => new ArrayBuffer(5),
    corruptAssetRecovery: { evictCachedAsset }, onWarn: vi.fn(),
  });
  await expect(loader.loadGlb('robots/custom/model/robot.glb')).rejects.toThrow();
  expect(origin).not.toHaveBeenCalled();
  expect(evictCachedAsset).not.toHaveBeenCalled();
  loader.dispose();
});

it('reuses the same immutable bitmap across backends but creates isolated textures', async () => {
  const pool = new DecodedAssetPool();
  const decode = vi.fn(async () => ({ width: 2, height: 2, close: vi.fn() }));
  vi.stubGlobal('createImageBitmap', decode);
  const getBlob = vi.fn(async () => new Blob(['texture']));
  const opts = {
    decodedAssets: pool,
    corruptAssetRecovery: {
      getBlob, evictCachedAsset: vi.fn(),
      getManifest: () => ({ files: ['a.webp', 'b.webp'].map(path => ({ path, sha256: 'same' })) }),
    },
  };
  const old = new AssetModelLoader(opts);
  const next = new AssetModelLoader(opts);
  const [a, b] = await Promise.all([old.loadTexture('a.webp'), next.loadTexture('b.webp')]);
  expect(a.image).toBe(b.image);
  expect(a).not.toBe(b);
  expect(a.source).not.toBe(b.source);
  expect(decode).toHaveBeenCalledTimes(1);
  expect(getBlob).toHaveBeenCalledTimes(1);
  old.dispose();
  expect(b.image.close).not.toHaveBeenCalled();
  const flipped = await next.loadTexture('b.webp', { flipY: true });
  expect(flipped.image).not.toBe(b.image);
  next.dispose();
  pool.dispose();
  await Promise.resolve();
  expect(b.image.close).toHaveBeenCalledTimes(1);
  expect(flipped.image.close).toHaveBeenCalledTimes(1);
});

it('shares in-flight mesh bytes, drops failed decodes and evicts least recently used entries', async () => {
  const pool = new DecodedAssetPool(8);
  const decode = vi.fn(async () => new Uint8Array(4));
  const [a, b] = await Promise.all([pool.geometry('a', decode), pool.geometry('a', decode)]);
  expect(a).toBe(b);
  await expect(pool.geometry('b', async () => { throw new Error('decode'); })).rejects.toThrow();
  await pool.geometry('b', decode);
  await pool.geometry('a', decode);
  await pool.geometry('c', decode);
  expect(decode).toHaveBeenCalledTimes(3);
  expect(await pool.geometry('a', decode)).toBe(a);
  await pool.geometry('b', decode);
  expect(decode).toHaveBeenCalledTimes(4);
  pool.dispose();
});

it.each([false, true])('shares exactly one repair when the first requester is disposed = %s', async disposeFirst => {
  const pool = new DecodedAssetPool();
  const repaired = { width: 2, height: 2, close: vi.fn() };
  const bitmap = vi.fn(async (blob: Blob) => {
    if (await blob.text() === 'broken') throw new Error('corrupt texture');
    return repaired;
  });
  const getBlob = vi.fn(async () => new Blob(['broken']));
  const evictCachedAsset = vi.fn();
  const storeRepairedAsset = vi.fn();
  const origin = vi.fn(async () => new Response('ok'));
  vi.stubGlobal('createImageBitmap', bitmap);
  vi.stubGlobal('fetch', origin);
  const opts = {
    decodedAssets: pool,
    corruptAssetRecovery: {
      getBlob, evictCachedAsset, storeRepairedAsset,
      getManifest: () => ({ files: [{ path: 'a.webp', sha256: 'same' }] }),
    },
    onWarn: vi.fn(),
  };
  const old = new AssetModelLoader(opts);
  const next = new AssetModelLoader(opts);
  const first = old.loadTexture('a.webp');
  const second = next.loadTexture('a.webp');
  if (disposeFirst) old.dispose();
  const [a, b] = await Promise.all([first, second]);
  expect(b.image).toBe(repaired);
  if (!disposeFirst) expect(a.image).toBe(repaired);
  expect(evictCachedAsset).toHaveBeenCalledTimes(1);
  expect(storeRepairedAsset).toHaveBeenCalledTimes(1);
  expect(origin).toHaveBeenCalledTimes(1);
  expect(getBlob).toHaveBeenCalledTimes(1);
  old.dispose();
  next.dispose();
  pool.dispose();
  await Promise.resolve();
  expect(repaired.close).toHaveBeenCalledTimes(1);
});

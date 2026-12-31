import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { afterEach, expect, it, vi } from 'vitest';
import { ArenaSceneManager, type ArenaAssetSource } from '../ArenaSceneManager';
import { AssetModelLoader } from '../AssetModelLoader';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function field(name: string): Promise<GLTF> {
  return new GLTFLoader().parseAsync(JSON.stringify({
    asset: { version: '2.0' }, scene: 0, scenes: [{ name, nodes: [] }],
  }), '');
}

it.each(['switch', 'dispose'])('closes a stale preloaded floor bitmap once after %s', async action => {
  const scene = new THREE.Scene();
  const loader = new AssetModelLoader();
  const source: ArenaAssetSource = {
    getManifest: () => ({
      arenas: [], venues: [],
      files: [
        { path: 'arenas/old/floor-print.json' },
        { path: 'arenas/old/floor-print.png' },
      ],
    }),
    getBlob: async () => new Blob(['atlas']),
  };
  const close = vi.fn();
  const decode = vi.fn(async () => ({ width: 16, height: 8, close }));
  vi.stubGlobal('createImageBitmap', decode);
  let complete!: (value: GLTF) => void;
  const pending = new Promise<GLTF>(resolve => { complete = resolve; });
  vi.spyOn(loader, 'loadGlb').mockImplementation(path =>
    path === 'arenas/old/field.glb' ? pending : field('NewField'));
  vi.spyOn(loader, 'loadJson').mockResolvedValue({
    version: 1, pixelsPerMetre: 128,
    patches: [{ plane: [0, 0, 0], offset: [0, 0], vertices: [[0, 0], [0, 1], [1, 0]] }],
  });

  const manager = new ArenaSceneManager(scene, loader, false, 1, source);
  const progress = vi.fn();
  try {
    const loading = manager.loadArena('old', 'none', progress);
    if (action === 'switch') await manager.loadArena('new', 'none');
    else manager.dispose();
    complete(await field('OldField'));
    await loading;
    expect(decode).toHaveBeenCalledOnce();
    expect(progress).not.toHaveBeenCalledWith(1, 'arenas/old/field.glb');
    expect(close).toHaveBeenCalledOnce();
    expect(scene.getObjectByName('OldField')).toBeUndefined();
    expect(scene.getObjectByName('FloorPrintDecals')).toBeUndefined();
    if (action === 'switch') {
      expect(manager.getActiveArenaId()).toBe('new');
      expect(scene.getObjectByName('NewField')?.parent?.name).toBe('ArenaRoot');
    }
  } finally {
    if (action === 'switch') manager.dispose();
    loader.dispose();
  }
  expect(close).toHaveBeenCalledOnce();
});

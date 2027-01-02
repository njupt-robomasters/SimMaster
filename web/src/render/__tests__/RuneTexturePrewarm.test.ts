import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { expect, it, vi } from 'vitest';
import { ArenaSceneManager } from '../ArenaSceneManager';
import { AssetModelLoader, disposeGltfResources } from '../AssetModelLoader';
import { ThreeJsRenderBackend } from '../ThreeJsRenderBackend';

async function emptyModel() {
  return new GLTFLoader().parseAsync(JSON.stringify({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [] }],
  }), '');
}

async function energyModel() {
  const gltf = await emptyModel();
  const joint = new THREE.Group();
  joint.name = 'joint_1';
  gltf.scene.add(joint);
  const geometry = new THREE.PlaneGeometry();
  for (const team of [0, 1]) {
    for (let slot = 0; slot < 5; slot++) {
      for (const lightRole of [1, 14]) {
        const material = new THREE.MeshStandardMaterial();
        material.userData = { lightRole, team, slot, joint: 1 };
        joint.add(new THREE.Mesh(geometry, material));
      }
    }
  }
  return gltf;
}

it.each([true, false])('prewarms the permanent textures of all 20 arms and bullseyes even while dark (isWebGpu = %s)', async isWebGpu => {
  const backend = new ThreeJsRenderBackend();
  const scene = new THREE.Scene();
  const loader = new AssetModelLoader();
  const atlas = new THREE.Texture();
  const field = await emptyModel();
  const energy = await energyModel();
  vi.spyOn(loader, 'loadGlb').mockImplementation(async path => path.endsWith('energy.glb') ? energy : field);
  vi.spyOn(loader, 'loadText').mockResolvedValue('<mujoco model="props"><worldbody/></mujoco>');
  vi.spyOn(loader, 'loadTexture').mockResolvedValue(atlas);
  const arenaManager = new ArenaSceneManager(scene, loader, isWebGpu, 16, {
    getManifest: () => ({
      arenas: [], venues: [],
      files: [
        { path: 'arenas/rune/physics/props.xml' },
        { path: 'arenas/rune/props/energy.glb' },
      ],
    }),
  });
  const initTexture = vi.fn<(texture: THREE.Texture) => void>();
  Object.assign(backend, { scene, arenaManager, renderer: { initTexture, dispose: vi.fn() } });
  try {
    await backend.prewarmSceneAsync();
    expect(initTexture).not.toHaveBeenCalled();

    await arenaManager.loadArena('rune', 'none');
    const materials: THREE.MeshStandardMaterial[] = [];
    scene.getObjectByName('PropsRoot')?.traverse(node => {
      if (node instanceof THREE.Mesh && node.material instanceof THREE.MeshStandardMaterial) {
        materials.push(node.material);
      }
    });
    expect(materials).toHaveLength(20);
    expect(new Set(materials.map(material => material.customProgramCacheKey())).size).toBe(isWebGpu ? 20 : 1);

    await backend.prewarmSceneAsync();
    const uploaded = initTexture.mock.calls.map(([texture]) => texture);
    expect(uploaded).toHaveLength(20);
    expect(new Set(uploaded).size).toBe(20);
    materials.forEach((material, index) => {
      expect(uploaded[index]).toBe(material.emissiveMap);
      expect(uploaded[index]).toBeInstanceOf(THREE.DataTexture);
    });

    await arenaManager.loadArena('empty', 'none');
    expect(arenaManager.runePatternTextures).toHaveLength(0);
    await arenaManager.loadArena('rune', 'none');
    expect(arenaManager.wasLastArenaLoadFromCache()).toBe(true);
    const restored = arenaManager.runePatternTextures;
    expect(restored).toHaveLength(20);
    restored.forEach((texture, index) => expect(texture).toBe(uploaded[index]));
  } finally {
    backend.dispose();
    loader.dispose();
    disposeGltfResources(energy);
    disposeGltfResources(field);
    atlas.dispose();
    vi.restoreAllMocks();
  }
});

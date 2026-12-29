import * as THREE from 'three';
import { expect, it, vi } from 'vitest';
import { ArenaSceneManager } from '../ArenaSceneManager';
import { AssetModelLoader } from '../AssetModelLoader';
import { ThreeJsRenderBackend } from '../ThreeJsRenderBackend';
import { prepareInteractivePropLightTarget, type ArenaPropLightTarget } from '../ArenaPropMaterials';

it('prewarms the permanent textures of all 20 arms and bullseyes even while dark', async () => {
  const backend = new ThreeJsRenderBackend();
  const scene = new THREE.Scene();
  const arenaManager = new ArenaSceneManager(scene, new AssetModelLoader(), false);
  const initTexture = vi.fn();
  const targets: ArenaPropLightTarget[] = [];
  const dispose: Array<{ dispose(): void }> = [];
  Object.assign(backend, { scene, arenaManager, renderer: { initTexture, dispose: vi.fn() } });
  try {
    await backend.prewarmSceneAsync();
    expect(initTexture).not.toHaveBeenCalled();

    for (const team of [0, 1] as const) {
      for (let slot = 0; slot < 5; slot++) {
        for (const role of [1, 14]) {
          const mesh = new THREE.Mesh(new THREE.PlaneGeometry(), new THREE.MeshStandardMaterial());
          dispose.push(mesh.geometry, mesh.material);
          targets.push(prepareInteractivePropLightTarget(mesh, mesh.material, role, team, slot, 1, dispose));
        }
      }
    }
    Object.assign(arenaManager, { propLightTargets: targets });
    await backend.prewarmSceneAsync();
    const uploaded = initTexture.mock.calls.map(([texture]) => texture);
    expect(uploaded).toHaveLength(20);
    expect(new Set(uploaded).size).toBe(20);
    expect(new Set(targets.map(t => t.material.customProgramCacheKey())).size).toBe(20);
    targets.forEach((target, index) => {
      expect(uploaded[index]).toBe(target.material.emissiveMap);
      expect(uploaded[index]).toBeInstanceOf(THREE.DataTexture);
    });
  } finally {
    backend.dispose();
    for (const resource of dispose) resource.dispose();
  }
});

import * as THREE from 'three';
import { expect, it, vi } from 'vitest';
import { WebGpuCameraPost } from '../WebGpuCameraPost';

it('retires pending HDR work and reuses real TSL quads until the target changes', async () => {
  const first = new THREE.Texture();
  const replacement = new THREE.Texture();
  const post = new WebGpuCameraPost();
  try {
    expect(post.get(first)).toBeNull();
    post.reset();
    expect(post.get(replacement)).toBeNull();
    await vi.waitFor(() => expect(post.get(replacement)).not.toBeNull(), { timeout: 3000 });
    const pass = post.get(replacement)!;
    expect(pass.hdrTexture).toBe(replacement);
    expect(post.get(replacement)).toBe(pass);
    const materials: THREE.Material[] = [];
    const renderer = {
      toneMapping: THREE.ACESFilmicToneMapping,
      toneMappingExposure: 1,
      render(object: THREE.Object3D) {
        const quad = object as THREE.Mesh<THREE.BufferGeometry, THREE.Material>;
        materials.push(quad.material);
      },
    };
    pass.render(renderer);
    pass.renderBayer?.(renderer);
    expect(materials.map(material => material.name)).toEqual([
      'SimMaster.IndustrialPostMat', 'SimMaster.IndustrialBayerPostMat',
    ]);
    const disposed = vi.fn();
    for (const material of materials) material.addEventListener('dispose', disposed);
    post.disable();
    expect(post.get(replacement)).toBeNull();
    post.reset();
    post.reset();
    expect(disposed).toHaveBeenCalledTimes(2);
  } finally {
    post.reset();
    replacement.dispose();
    first.dispose();
  }
});

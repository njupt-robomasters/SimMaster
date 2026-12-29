import * as THREE from 'three';
import { expect, it } from 'vitest';
import type { RenderProjectileState } from '@/contracts';
import { MAX_HEAVY_RESTING_INSTANCES, ProjectileTrailRenderer } from '../ProjectileTrailRenderer';

function pellet(id: number, caliberMm: 17 | 42, luminous = true): RenderProjectileState {
  return {
    id, caliberMm, luminous, isResting: true, ageSeconds: 0.5,
    position: { x: id / 10, y: 0.2, z: 0.1 },
    velocity: { x: 0, y: 0, z: 0 },
  };
}

it('leaves unchanged matrices clean, uploads only changed rows and hides stale slots on expiry', () => {
  const renderer = new ProjectileTrailRenderer(new THREE.Scene());
  const camera = new THREE.Vector3();
  const shots = [pellet(1, 17), pellet(2, 17), pellet(3, 17), pellet(4, 42), pellet(5, 42, false)];
  try {
    renderer.update(shots, camera, 0);
    const meshes = [renderer.restingBallMesh, renderer.luminousRestingBallMesh, renderer.heavyRestingBallMesh];
    const versions = meshes.map(mesh => mesh.instanceMatrix.version);
    // Model the completed WebGL upload, then skip one presentation between subsequent updates.
    for (const mesh of meshes) mesh.instanceMatrix.clearUpdateRanges();
    renderer.update(shots, camera, 16);
    expect(meshes.map(mesh => mesh.instanceMatrix.version)).toEqual(versions);
    expect(renderer.getPoolStats().activeCount).toBe(0);
    shots[1].position.x = 1.25;
    renderer.update(shots, camera, 32);
    expect(meshes[0].instanceMatrix.updateRanges).toEqual([{ start: 16, count: 16 }]);
    expect(meshes[0].instanceMatrix.array[28]).toBe(1.25);
    shots.splice(2, 1);
    renderer.update(shots, camera, 48);
    expect(meshes[0].instanceMatrix.updateRanges).toEqual([{ start: 16, count: 32 }]);
    expect(meshes[0].instanceMatrix.array[32]).toBe(0);
    expect(meshes[0].instanceMatrix.array[45]).toBe(-1e6);
    const initialRadius = meshes[1].instanceMatrix.array[0];
    camera.x = 14;
    renderer.update(shots, camera, 64);
    expect(meshes[1].instanceMatrix.array[0]).toBeGreaterThan(initialRadius);
    renderer.reset();
    for (const mesh of meshes) {
      expect(mesh.visible).toBe(false);
      expect(mesh.instanceMatrix.array[0]).toBe(0);
    }
  } finally {
    renderer.dispose();
  }
});

it('uploads the swapped slot and the retired tail without touching unrelated rows', () => {
  const renderer = new ProjectileTrailRenderer(new THREE.Scene());
  try {
    const camera = new THREE.Vector3();
    const shots = Array.from({ length: 128 }, (_, i) => pellet(i, 17));
    renderer.update(shots, camera, 0);
    const matrix = renderer.restingBallMesh.instanceMatrix;
    matrix.clearUpdateRanges();
    shots[2] = shots.pop()!;
    renderer.update(shots, camera, 16);
    expect(matrix.updateRanges).toEqual([{ start: 32, count: 16 }, { start: 127 * 16, count: 16 }]);
  } finally {
    renderer.dispose();
  }
});

it('shares one fixed heavy floor budget between both appearances', () => {
  const renderer = new ProjectileTrailRenderer(new THREE.Scene());
  try {
    const batch = Array.from({ length: 300 }, (_, i) => pellet(i, 42, i % 2 === 0));
    renderer.update(batch, new THREE.Vector3(), 0);
    expect(renderer.activeHeavyRestingCount).toBe(MAX_HEAVY_RESTING_INSTANCES);
    expect(renderer.heavyRestingBallMesh.visible && renderer.luminousRestingBallMesh.visible).toBe(true);
  } finally {
    renderer.dispose();
  }
});

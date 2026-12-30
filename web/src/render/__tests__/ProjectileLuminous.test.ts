import * as THREE from 'three';
import { expect, it } from 'vitest';
import { DEFAULT_RENDER_QUALITY, type RenderProjectileState } from '@/contracts';
import { gradeLinearHdrPixelToSrgb, resolveIndustrialGradingParams } from '../IndustrialCameraStreamer';
import { ProjectileTrailRenderer, RADIUS_17MM_M, RADIUS_42MM_M } from '../ProjectileTrailRenderer';

function projectile(id: number, caliberMm: 17 | 42, luminous: boolean, isResting = false): RenderProjectileState {
  return {
    id, caliberMm, luminous, isResting, ageSeconds: 0.05,
    position: { x: 1, y: id * 0.1, z: 0.5 },
    velocity: { x: isResting ? 0 : 16, y: 0, z: 0 },
  };
}

function radius(mesh: THREE.InstancedMesh) {
  const matrix = new THREE.Matrix4();
  mesh.getMatrixAt(0, matrix);
  return new THREE.Vector3().setFromMatrixScale(matrix).x;
}

it('separates luminous and white 42 mm TPE in flight, on the floor and through the low-exposure ISP', () => {
  const renderer = new ProjectileTrailRenderer(new THREE.Scene());
  const camera = new THREE.Vector3(0, 0.5, 0);
  try {
    const small = projectile(1, 17, true);
    const white = projectile(2, 42, false);
    const glowing = projectile(3, 42, true);
    renderer.update([small, white, glowing, projectile(4, 42, true, true), projectile(5, 42, false, true)], camera, 10);

    expect(renderer.activeHeavyFlyingCount).toBe(2);
    expect(renderer.activeHeavyRestingCount).toBe(2);
    expect(renderer.activeHeavyStreakCount).toBe(2);
    expect(radius(renderer.flyingBallMesh)).toBeCloseTo(RADIUS_17MM_M, 6);
    for (const mesh of [
      renderer.heavyFlyingBallMesh, renderer.luminousFlyingBallMesh,
      renderer.heavyRestingBallMesh, renderer.luminousRestingBallMesh,
    ]) {
      expect(mesh.visible).toBe(true);
      expect(radius(mesh)).toBeCloseTo(RADIUS_42MM_M, 6);
    }
    const ball = renderer.luminousFlyingBallMesh.material as THREE.MeshStandardMaterial;
    const floor = renderer.luminousRestingBallMesh.material as THREE.MeshStandardMaterial;
    const plain = renderer.heavyFlyingBallMesh.material as THREE.MeshStandardMaterial;
    expect(ball.transparent).toBe(true);
    expect(ball.opacity).toBeGreaterThan(0.5);
    expect(ball.opacity).toBeLessThan(1);
    expect(ball.normalMap).toBe(plain.normalMap);
    expect(plain.transparent).toBe(false);
    expect(plain.emissiveIntensity).toBe(0);
    expect(floor.depthWrite).toBe(true);
    expect(floor.transparent).toBe(false);
    expect(floor.emissiveIntensity).toBeGreaterThan(0);
    expect(floor.emissiveIntensity).toBeLessThan(1);
    const tail = new THREE.Color();
    renderer.heavyStreakMesh.getColorAt(0, tail);
    const whiteTail = tail.g;
    expect(whiteTail).toBeLessThan(1);
    renderer.heavyStreakMesh.getColorAt(1, tail);
    expect(tail.g).toBeGreaterThan(whiteTail);
    expect(tail.g).toBeLessThan(1.85);

    const isp = resolveIndustrialGradingParams({
      ...DEFAULT_RENDER_QUALITY.aimbotImaging,
      autoExposure: false, exposureMs: 2, gainDb: 0, ispProfile: 'hikvision-low-exp',
    });
    expect(isp.exposure).toBeCloseTo(0.125, 6);
    const rgb = ball.emissive.clone().multiplyScalar(ball.emissiveIntensity * ball.opacity);
    const [r, g, b] = gradeLinearHdrPixelToSrgb(rgb.r, rgb.g, rgb.b, isp);
    expect(g).toBeGreaterThan(0.5);
    expect(g).toBeGreaterThan(b);
    expect(b).toBeGreaterThan(r);

    renderer.update([white], camera, 20);
    expect(renderer.luminousFlyingBallMesh.visible).toBe(false);
    expect(renderer.luminousRestingBallMesh.visible).toBe(false);
    expect(radius(renderer.luminousFlyingBallMesh)).toBe(0);
    renderer.update([glowing], camera, 30);
    renderer.reset();
    expect(renderer.luminousFlyingBallMesh.visible).toBe(false);
    expect(renderer.activeHeavyFlyingCount).toBe(0);
  } finally {
    renderer.dispose();
  }
});

import * as THREE from 'three';
import { expect, it } from 'vitest';
import { DEFAULT_RENDER_QUALITY, type RenderProjectileState } from '@/contracts';
import { gradeLinearHdrPixelToSrgb, resolveIndustrialGradingParams } from '../IndustrialCameraStreamer';
import { LIVE_BLOOM_THRESHOLD } from '../PostProcessingSettings';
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
    const { material, geometry } = renderer.heavyStreakMesh;
    const dwell = 2 * (geometry.getAttribute('uv1').getX(1) - .25);
    expect(tail.g * (material as THREE.MeshBasicMaterial).opacity * dwell).toBeGreaterThan(LIVE_BLOOM_THRESHOLD);
    expect(tail.g).toBeGreaterThan(tail.b);
    expect(tail.b).toBeGreaterThan(tail.r);
    renderer.exposeTrails(camera, DEFAULT_RENDER_QUALITY.aimbotImaging);
    renderer.heavyStreakMesh.getColorAt(1, tail);
    expect(tail.g).toBeLessThan(1.85);
    renderer.heavyStreakMesh.getColorAt(0, tail);
    expect(tail.g).toBeCloseTo(whiteTail);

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

it('decays the 42 mm landing pulse independently without reuploading settled transforms', () => {
  const renderer = new ProjectileTrailRenderer(new THREE.Scene());
  const eye = new THREE.Vector3();
  const flight = projectile(1, 42, true);
  const floor = [projectile(1, 42, true, true), projectile(2, 42, true, true)];
  try {
    renderer.update([flight], eye, 0);
    renderer.update(floor, eye, 16);
    const mesh = renderer.luminousRestingBallMesh;
    const gain = mesh.geometry.getAttribute('uv1') as THREE.InstancedBufferAttribute;
    const material = mesh.material as THREE.MeshStandardMaterial;
    expect(material.emissiveMap?.channel).toBe(1);
    expect(material.depthWrite).toBe(true);
    expect(renderer.activeHeavyRestingCount).toBe(2);
    expect(renderer.activeHeavyStreakCount).toBe(0);
    const impact = gain.getX(0);
    expect(impact).toBeGreaterThan(.6);
    expect(gain.getX(1)).toBe(.25);
    const version = mesh.instanceMatrix.version;
    renderer.update(floor, eye, 116);
    expect(gain.getX(0)).toBeLessThan(impact);
    expect(gain.getX(0)).toBeGreaterThan(.25);
    for (let i = 2; i <= 8; i++) renderer.update(floor, eye, 16 + 100 * i);
    expect(gain.getX(0)).toBe(.25);
    const settled = gain.version;
    renderer.update(floor, eye, 916);
    expect(gain.version).toBe(settled);
    expect(mesh.instanceMatrix.version).toBe(version);
  } finally {
    renderer.dispose();
  }
});

it('faces a crossing streak toward an oblique camera and preserves the physical shutter endpoints', () => {
  const renderer = new ProjectileTrailRenderer(new THREE.Scene());
  const camera = new THREE.PerspectiveCamera(57, 1.6, .02, 300);
  camera.position.set(-1, 2, 3);
  const head = new THREE.Vector3(1, .5, -.1);
  camera.lookAt(head);
  camera.updateMatrixWorld();
  const shot = projectile(1, 17, true);
  shot.velocity.x = 24;
  try {
    renderer.update([shot], camera.position, 0, { ...DEFAULT_RENDER_QUALITY.mainImaging, exposureEv: 0 }, camera);
    const matrix = new THREE.Matrix4();
    renderer.streakMesh.getMatrixAt(0, matrix);
    const view = camera.getWorldDirection(new THREE.Vector3());
    const normal = new THREE.Vector3(0, 0, 1).transformDirection(matrix);
    expect(normal.dot(view)).toBeCloseTo(-1, 5);
    const tip = new THREE.Vector3().applyMatrix4(matrix).project(camera);
    const end = new THREE.Vector3(0, -1, 0).applyMatrix4(matrix).project(camera);
    expect(tip.distanceTo(head.clone().project(camera))).toBeLessThan(1e-6);
    const tail = head.clone().add(new THREE.Vector3(-.24, 0, 0)).project(camera);
    expect(end.x).toBeCloseTo(tail.x, 5);
    expect(end.y).toBeCloseTo(tail.y, 5);
    expect(end.z).toBeCloseTo(tip.z, 5);
  } finally {
    renderer.dispose();
  }
});

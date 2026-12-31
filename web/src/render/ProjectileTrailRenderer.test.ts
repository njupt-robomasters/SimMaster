import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_RENDER_QUALITY, type RenderProjectileState, type RenderPropState } from '@/contracts';
import { ArenaSceneManager } from './ArenaSceneManager';
import { shutterSeconds } from './ProjectileExposure';
import type { AssetModelLoader } from './AssetModelLoader';
import { mujocoDirToThree, mujocoPosToThree } from './CoordinateTransform';
import {
  FLYING_EMISSIVE_PEAK_17MM,
  HEAVY_42MM_METALNESS,
  HEAVY_42MM_RESTING_ROUGHNESS,
  HEAVY_42MM_ROUGHNESS,
  STREAK_OPACITY,
  HEAVY_42MM_STREAK_RADIUS_SCALE,
  HEAVY_42MM_TRAIL_CHROMA_RGB,
  RESTING_EMISSIVE_PEAK,
  PHOSPHOR_TRAIL_PEAK,
  PHOSPHOR_HALO_RADIUS,
  PHOSPHOR_MIN_DWELL,
  SENSOR_TRAIL_PEAK,
  WHITE_TRAIL_PEAK,
  PHOSPHOR_CHROMA_RGB,
} from './ProjectileAppearance';
import {
  MAX_ACTIVE_INSTANCES,
  MAX_HEAVY_ACTIVE_INSTANCES,
  MAX_HEAVY_RESTING_INSTANCES,
  MAX_RESTING_INSTANCES,
  ProjectileTrailRenderer,
  RADIUS_17MM_M,
  RADIUS_42MM_M,
  computeAdaptiveBallRadius,
  computePhosphorCharge,
  isHeavy42mmProjectile,
} from './ProjectileTrailRenderer';
import { DEFAULT_BLOOM_THRESHOLD, computePeakBloomExcess } from './ThreeJsRenderBackend';
import { LIVE_BLOOM_THRESHOLD } from './PostProcessingSettings';

function makeProjectile(overrides: Partial<RenderProjectileState> = {}): RenderProjectileState {
  return {
    id: 1,
    ageSeconds: 0.05,
    caliberMm: 17,
    luminous: overrides.caliberMm !== 42,
    position: { x: 2.0, y: 0.0, z: 0.5 },
    velocity: { x: 24.0, y: 0.0, z: 0.0 },
    isResting: false,
    ...overrides,
  };
}

function decomposeInstance(
  mesh: THREE.InstancedMesh,
  index: number,
): { pos: THREE.Vector3; quat: THREE.Quaternion; scale: THREE.Vector3 } {
  const mat = new THREE.Matrix4();
  mesh.getMatrixAt(index, mat);
  const pos = new THREE.Vector3();
  const quat = new THREE.Quaternion();
  const scale = new THREE.Vector3();
  mat.decompose(pos, quat, scale);
  return { pos, quat, scale };
}

function readInstanceColor(mesh: THREE.InstancedMesh, index: number): THREE.Color {
  const col = new THREE.Color();
  mesh.getColorAt(index, col);
  return col;
}

describe('ProjectileTrailRenderer', () => {
  it('matches automatic EV, manual exposure, and the native 30 ms shutter limit independently of gain', () => {
    const main = DEFAULT_RENDER_QUALITY.mainImaging;
    expect(shutterSeconds(main)).toBeCloseTo(.01 * 2 ** .065, 7);
    expect(shutterSeconds({ ...main, exposureEv: 3 })).toBe(.03);
    expect(shutterSeconds({ ...main, autoExposure: false, exposureMs: .7, gainDb: 24 })).toBeCloseTo(.0007, 7);
    expect(shutterSeconds({ ...main, ispProfile: 'hikvision-low-exp', exposureMs: 2 })).toBe(.002);
  });

  it('clips the second FPV frame and secondary view to their own shutter and screen dwell', () => {
    const renderer = new ProjectileTrailRenderer(new THREE.Scene());
    const camera = new THREE.PerspectiveCamera(51, 1.6, .02, 300);
    camera.lookAt(1, 0, 0);
    const main = { ...DEFAULT_RENDER_QUALITY.mainImaging, exposureEv: 0 };
    const shot = makeProjectile({ ageSeconds: 0, position: { x: .16, y: 0, z: -.08 } });
    renderer.update([shot], camera.position, 0, main, camera);
    expect(renderer.activeStreakCount).toBe(0);
    shot.ageSeconds = .016;
    shot.position.x += .384;
    renderer.update([shot], camera.position, 16, main, camera);
    const trail = renderer.streakMesh;
    const lengthOnHeadPlane = (meters: number) => meters * .08 / (.544 - meters);
    expect(decomposeInstance(trail, 0).scale.y).toBeCloseTo(lengthOnHeadPlane(.24), 5);
    const uv = trail.geometry.getAttribute('uv1');
    expect((trail.material as THREE.MeshBasicMaterial).alphaMap?.channel).toBe(1);
    expect(uv.count).toEqual(MAX_ACTIVE_INSTANCES);
    const projected = lengthOnHeadPlane(.24);
    expect(2 * RADIUS_17MM_M / projected).toBeLessThan(PHOSPHOR_MIN_DWELL);
    expect((uv.getX(0) - .25) * 2).toBeCloseTo(PHOSPHOR_MIN_DWELL, 5);
    expect(decomposeInstance(trail, 0).scale.x).toBeCloseTo(RADIUS_17MM_M * PHOSPHOR_HALO_RADIUS, 5);
    renderer.exposeTrails(camera.position, DEFAULT_RENDER_QUALITY.aimbotImaging, camera);
    expect(decomposeInstance(trail, 0).scale.y).toBeCloseTo(lengthOnHeadPlane(.048), 5);
    expect(uv.getX(0)).toBeCloseTo(.75, 5);
    expect(decomposeInstance(trail, 0).scale.x).toBeCloseTo(RADIUS_17MM_M, 5);
    expect(readInstanceColor(trail, 0).g).toBeLessThanOrEqual(SENSOR_TRAIL_PEAK);
    renderer.exposeTrails(camera.position, { ...main, exposureEv: 3 }, camera);
    expect(decomposeInstance(trail, 0).scale.y).toBeCloseTo(lengthOnHeadPlane(.384), 5);
    renderer.exposeTrails(camera.position, main, camera);
    expect(decomposeInstance(trail, 0).scale.y).toBeCloseTo(lengthOnHeadPlane(.24), 5);
    expect((uv.getX(0) - .25) * 2).toBeCloseTo(2 * RADIUS_17MM_M / projected, 5);
    expect(trail.geometry.getAttribute('uv1')).toBe(uv);
    renderer.dispose();
  });

  it.each([17, 42] as const)('clips %i mm trails to flight before the first observed frame', (caliberMm) => {
    const renderer = new ProjectileTrailRenderer(new THREE.Scene());
    const camera = new THREE.Vector3();
    const ball = caliberMm === 17 ? renderer.flyingBallMesh : renderer.heavyFlyingBallMesh;
    const trail = caliberMm === 17 ? renderer.streakMesh : renderer.heavyStreakMesh;
    const shot = makeProjectile({ caliberMm, ageSeconds: 0 });
    renderer.update([shot], camera, 0);
    expect(ball.geometry.instanceCount).toBe(1);
    expect(trail.geometry.instanceCount).toBe(0);
    renderer.update([shot], camera, 50);
    expect(trail.geometry.instanceCount).toBe(0);
    shot.ageSeconds = 0.001;
    shot.position.x += 0.0239;
    renderer.update([shot], camera, 66);
    expect(trail.geometry.instanceCount).toBe(1);
    expect(decomposeInstance(trail, 0).scale.y).toBeCloseTo(0.0239, 5);
    // Re-entry sees one actual millisecond. The 35 mm minimum must not invent distance.
    renderer.reset();
    renderer.update([shot], camera, 500);
    expect(decomposeInstance(trail, 0).scale.y).toBeCloseTo(0.024, 5);
    renderer.update([], camera, 510);
    shot.ageSeconds = 0;
    renderer.update([shot], camera, 520);
    expect(trail.geometry.instanceCount).toBe(0);
    renderer.dispose();
  });

  it('has ZERO muzzle-flash mesh, keeps InstancedMesh.count permanently fixed at capacity (WebGPU UBO-freeze guard), and zero-scales inactive slots', () => {
    const scene = new THREE.Scene();
    const renderer = new ProjectileTrailRenderer(scene);

    // Real electric friction-wheel launchers produce zero muzzle flash (no screen white flash).
    // Three 17 mm pools, two 42 mm sphere pairs and a shared per-instance 42 mm streak pool.
    expect(renderer.group.children.length).toBe(8);
    expect(renderer.group.getObjectByName('ProjectileMuzzleFlashes')).toBeUndefined();
    expect('muzzleFlashMesh' in renderer).toBe(false);

    // Every InstancedMesh keeps mesh.count permanently fixed at maxCount (<= 768, 49,152B << 64 KiB WebGPU UBO limit)
    // and starts hidden (visible = false, activeCount = 0) with all slots zero-scaled off-frustum.
    expect(MAX_ACTIVE_INSTANCES).toBe(512);
    expect(MAX_RESTING_INSTANCES).toBe(768);
    expect(MAX_HEAVY_ACTIVE_INSTANCES).toBe(128);
    expect(MAX_HEAVY_RESTING_INSTANCES).toBe(256);
    expect(renderer.flyingBallMesh.count).toBe(MAX_ACTIVE_INSTANCES);
    expect(renderer.streakMesh.count).toBe(MAX_ACTIVE_INSTANCES);
    expect(renderer.restingBallMesh.count).toBe(MAX_RESTING_INSTANCES);
    expect(renderer.heavyFlyingBallMesh.count).toBe(MAX_HEAVY_ACTIVE_INSTANCES);
    expect(renderer.heavyStreakMesh.count).toBe(MAX_HEAVY_ACTIVE_INSTANCES);
    expect(renderer.heavyRestingBallMesh.count).toBe(MAX_HEAVY_RESTING_INSTANCES);
    expect(renderer.activeFlyingCount).toBe(0);
    expect(renderer.activeStreakCount).toBe(0);
    expect(renderer.activeRestingCount).toBe(0);
    expect(renderer.activeHeavyFlyingCount).toBe(0);
    expect(renderer.activeHeavyStreakCount).toBe(0);
    expect(renderer.activeHeavyRestingCount).toBe(0);

    for (const child of renderer.group.children) {
      expect(child).toBeInstanceOf(THREE.InstancedMesh);
      const inst = child as THREE.InstancedMesh;
      expect(inst.visible).toBe(false);
      expect(inst.count).toBe(inst.instanceMatrix.count);
      expect(inst.instanceMatrix.count).toBeLessThanOrEqual(768);
      expect(inst.instanceMatrix.count * 64).toBeLessThan(65_536);
      const slot0 = decomposeInstance(inst, 0);
      const slotLast = decomposeInstance(inst, inst.count - 1);
      expect(slot0.scale.lengthSq()).toBe(0);
      expect(slot0.pos.y).toBe(-1e6);
      expect(slotLast.scale.lengthSq()).toBe(0);
      expect(slotLast.pos.y).toBe(-1e6);
    }

    // Firing 1 shot -> rapid-fire 8 shots -> shrinking to 2 shots -> reset():
    // mesh.count MUST stay permanently invariant at capacity while inactive slots stay zero-scaled!
    const camPos = new THREE.Vector3(0, 0.5, 0);
    const fpvShot = makeProjectile({ id: 42, position: { x: 0.45, y: 0.0, z: 0.44 }, velocity: { x: 24, y: 0, z: 0 } });
    renderer.update([fpvShot], camPos, 1000);
    expect(renderer.flyingBallMesh.geometry.instanceCount).toBe(1);
    expect(renderer.streakMesh.geometry.instanceCount).toBe(1);
    expect(renderer.restingBallMesh.geometry.instanceCount).toBe(0);
    expect(renderer.activeFlyingCount).toBe(1);
    expect(renderer.activeStreakCount).toBe(1);
    expect(renderer.activeRestingCount).toBe(0);
    expect(renderer.flyingBallMesh.count).toBe(MAX_ACTIVE_INSTANCES);
    expect(renderer.streakMesh.count).toBe(MAX_ACTIVE_INSTANCES);
    expect(renderer.restingBallMesh.count).toBe(MAX_RESTING_INSTANCES);
    expect(renderer.flyingBallMesh.visible).toBe(true);
    expect(renderer.streakMesh.visible).toBe(true);
    expect(renderer.restingBallMesh.visible).toBe(false);
    expect(decomposeInstance(renderer.flyingBallMesh, 1).scale.lengthSq()).toBe(0);

    const rapidBurst = Array.from({ length: 8 }, (_, idx) =>
      makeProjectile({
        id: 100 + idx,
        position: { x: 1.0 + idx * 0.6, y: 0.0, z: 0.5 },
        velocity: { x: 24, y: 0, z: 0 },
      }),
    );
    renderer.update(rapidBurst, camPos, 1016);
    expect(renderer.flyingBallMesh.geometry.instanceCount).toBe(8);
    expect(renderer.streakMesh.geometry.instanceCount).toBe(8);
    expect(renderer.activeFlyingCount).toBe(8);
    expect(renderer.activeStreakCount).toBe(8);
    expect(renderer.flyingBallMesh.count).toBe(MAX_ACTIVE_INSTANCES);
    expect(renderer.streakMesh.count).toBe(MAX_ACTIVE_INSTANCES);
    for (let i = 0; i < 8; i++) {
      const slot = decomposeInstance(renderer.flyingBallMesh, i);
      expect(slot.scale.x).toBeGreaterThan(0);
      expect(slot.pos.x).toBeCloseTo(1.0 + i * 0.6, 4);
    }
    expect(decomposeInstance(renderer.flyingBallMesh, 8).scale.lengthSq()).toBe(0);

    // Shrink burst from 8 down to 2 -> tail slots [2 .. 7] MUST be cleared back to zero-scale off-frustum!
    renderer.update(rapidBurst.slice(0, 2), camPos, 1032);
    for (const mesh of [renderer.flyingBallMesh, renderer.streakMesh]) {
      expect(mesh.geometry.instanceCount).toBe(2);
      expect(mesh.instanceMatrix.updateRanges).toEqual([{ start: 0, count: 2 * 16 }]);
      expect(mesh.instanceColor?.updateRanges).toEqual([{ start: 0, count: 2 * 3 }]);
    }
    expect(renderer.activeFlyingCount).toBe(2);
    expect(renderer.activeStreakCount).toBe(2);
    expect(renderer.flyingBallMesh.count).toBe(MAX_ACTIVE_INSTANCES);
    expect(renderer.streakMesh.count).toBe(MAX_ACTIVE_INSTANCES);
    for (let i = 2; i < 8; i++) {
      const clearedBall = decomposeInstance(renderer.flyingBallMesh, i);
      const clearedStreak = decomposeInstance(renderer.streakMesh, i);
      expect(clearedBall.scale.lengthSq()).toBe(0);
      expect(clearedBall.pos.y).toBe(-1e6);
      expect(clearedStreak.scale.lengthSq()).toBe(0);
      expect(clearedStreak.pos.y).toBe(-1e6);
    }

    renderer.reset();
    expect(renderer.flyingBallMesh.geometry.instanceCount).toBe(0);
    expect(renderer.streakMesh.geometry.instanceCount).toBe(0);
    expect(renderer.activeFlyingCount).toBe(0);
    expect(renderer.activeStreakCount).toBe(0);
    expect(renderer.activeRestingCount).toBe(0);
    expect(renderer.flyingBallMesh.count).toBe(MAX_ACTIVE_INSTANCES);
    expect(renderer.streakMesh.count).toBe(MAX_ACTIVE_INSTANCES);
    expect(renderer.restingBallMesh.count).toBe(MAX_RESTING_INSTANCES);
    expect(renderer.flyingBallMesh.visible).toBe(false);
    expect(renderer.streakMesh.visible).toBe(false);
    expect(renderer.restingBallMesh.visible).toBe(false);
    expect(decomposeInstance(renderer.flyingBallMesh, 0).scale.lengthSq()).toBe(0);
    expect(decomposeInstance(renderer.streakMesh, 0).scale.lengthSq()).toBe(0);

    renderer.dispose();
  });

  it('submits only the live prefix on both render paths for all eight projectile pools', () => {
    const scene = new THREE.Scene();
    const renderer = new ProjectileTrailRenderer(scene);
    const camera = new THREE.PerspectiveCamera();
    const gl = Object.create(THREE.WebGLRenderer.prototype);
    const gpu = { isWebGPURenderer: true } as unknown as THREE.WebGLRenderer;
    const active = [makeProjectile(), makeProjectile({ id: 2, caliberMm: 42 }),
      makeProjectile({ id: 3, caliberMm: 42, luminous: true })];
    const floor = active.map(p => ({ ...p, id: p.id + 3, isResting: true }));
    renderer.update([...active, ...floor], camera.position, 0);
    for (const child of renderer.group.children) {
      const mesh = child as typeof renderer.flyingBallMesh;
      const count = mesh === renderer.heavyStreakMesh ? 2 : 1;
      expect(mesh.geometry.isInstancedBufferGeometry).toBe(true);
      expect(mesh.geometry.instanceCount).toBe(count);
      const args = [scene, camera, mesh.geometry, mesh.material as THREE.Material, renderer.group] as const;
      mesh.onBeforeRender(gl, ...args);
      expect(mesh.count).toBe(count);
      mesh.onAfterRender(gl, ...args);
      expect(mesh.count).toBe(mesh.instanceMatrix.count);
      mesh.onBeforeRender(gpu, ...args);
      expect(mesh.count).toBe(mesh.instanceMatrix.count);
      mesh.onAfterRender(gpu, ...args);
    }
    renderer.update([], camera.position, 16);
    for (const child of renderer.group.children) {
      expect((child as typeof renderer.flyingBallMesh).geometry.instanceCount).toBe(0);
      expect(child.visible).toBe(false);
    }
    renderer.dispose();
  });

  it('renders authentic native render mint-cyan phosphor glow (G > B > R) calibrated above LIVE bloom threshold (2.55) without white blowout', () => {
    const scene = new THREE.Scene();
    const renderer = new ProjectileTrailRenderer(scene);
    const camNear = new THREE.Vector3(0, 0.5, 0);

    const p17 = makeProjectile({ id: 10, caliberMm: 17, position: { x: 1.5, y: 0, z: 0.5 } });
    const p42 = makeProjectile({
      id: 11,
      caliberMm: 42,
      position: { x: 1.8, y: 0, z: 0.5 },
      velocity: { x: 15, y: 0, z: 0 },
    });
    renderer.update([p17, p42], camNear, 1000);

    expect(renderer.activeFlyingCount).toBe(1);
    expect(renderer.activeRestingCount).toBe(0);
    expect(renderer.activeHeavyFlyingCount).toBe(1);
    expect(renderer.activeHeavyRestingCount).toBe(0);
    expect(renderer.flyingBallMesh.count).toBe(MAX_ACTIVE_INSTANCES);
    expect(renderer.restingBallMesh.count).toBe(MAX_RESTING_INSTANCES);
    expect(renderer.heavyFlyingBallMesh.count).toBe(MAX_HEAVY_ACTIVE_INSTANCES);
    expect(renderer.heavyRestingBallMesh.count).toBe(MAX_HEAVY_RESTING_INSTANCES);

    const inst17 = decomposeInstance(renderer.flyingBallMesh, 0);
    const inst42 = decomposeInstance(renderer.heavyFlyingBallMesh, 0);
    expect(inst17.scale.x).toBeCloseTo(RADIUS_17MM_M, 5);
    expect(inst42.scale.x).toBeCloseTo(RADIUS_42MM_M, 5);
    expect(RADIUS_42MM_M).toBeCloseTo(0.02125, 6);
    expect(RADIUS_42MM_M / RADIUS_17MM_M).toBeCloseTo(2.5, 4);

    // The green peak and strong cyan shoulder stay distinct after exposure.
    const col17 = readInstanceColor(renderer.flyingBallMesh, 0);
    expect(col17.g).toBeCloseTo(FLYING_EMISSIVE_PEAK_17MM, 2);
    expect(col17.g).toBeGreaterThan(col17.b);
    expect(col17.b).toBeGreaterThan(col17.r * 3.0);
    expect(col17.r / col17.g).toBeCloseTo(PHOSPHOR_CHROMA_RGB[0], 3);
    expect(col17.b / col17.g).toBeCloseTo(PHOSPHOR_CHROMA_RGB[2], 3);

    // Calibrated HDR peak (~3.8-4.2): crisp visible phosphor bloom excess above LIVE_BLOOM_THRESHOLD (2.55)
    // without blowing out ACES Filmic to white.
    const peak17 = Math.max(col17.r, col17.g, col17.b);
    expect(peak17).toBeGreaterThanOrEqual(3.8);
    expect(peak17).toBeLessThanOrEqual(4.25);
    const liveExcess = computePeakBloomExcess(col17.r, col17.g, col17.b, LIVE_BLOOM_THRESHOLD);
    expect(liveExcess[1]).toBeGreaterThan(1.2);
    expect(liveExcess[1]).toBeLessThan(2.0);
    const defaultExcess = computePeakBloomExcess(col17.r, col17.g, col17.b, DEFAULT_BLOOM_THRESHOLD);
    expect(defaultExcess[1]).toBeGreaterThan(1.8);

    // Phosphor decay matches native two-exponential curve
    expect(computePhosphorCharge(0)).toBeCloseTo(1.0, 5);
    expect(computePhosphorCharge(0.9)).toBeCloseTo(0.7 * 0.5 + 0.3 * Math.pow(2, -0.9 / 3.5), 5);

    // Distant broadcast camera scales subtly without looking cartoonish (capped at 2.5x)
    const rNear = computeAdaptiveBallRadius(RADIUS_17MM_M, 1.5, false);
    const rMid = computeAdaptiveBallRadius(RADIUS_17MM_M, 12.0, false);
    const rFar = computeAdaptiveBallRadius(RADIUS_17MM_M, 45.0, false);
    expect(rNear).toBeCloseTo(RADIUS_17MM_M, 6);
    expect(rMid).toBeGreaterThan(rNear);
    expect(rFar).toBeCloseTo(RADIUS_17MM_M * 2.5, 6);

    renderer.dispose();
  });

  it('draws uniform-width NormalBlending capsule streaks aligned to velocity and clamped at spawn/bounce/FPV-near', () => {
    const scene = new THREE.Scene();
    const renderer = new ProjectileTrailRenderer(scene);
    const camPos = new THREE.Vector3(0, 1.0, 5.0);

    // Streak material must use NormalBlending (never AdditiveBlending) so overlapping head+streak never blows out white
    const streakMat = renderer.streakMesh.material as THREE.MeshBasicMaterial;
    expect(streakMat.blending).toBe(THREE.NormalBlending);
    expect(streakMat.transparent).toBe(true);
    expect(streakMat.depthWrite).toBe(false);

    // One flat quad carries the whole radial profile without overlapping shells.
    const posAttr = renderer.streakMesh.geometry.getAttribute('position') as THREE.BufferAttribute;
    expect(posAttr.count).toBe(4);
    for (let i = 0; i < posAttr.count; i++) {
      expect(Math.abs(posAttr.getX(i))).toBe(1);
      expect(posAttr.getZ(i)).toBe(0);
    }

    // Diagonal 3D velocity in MuJoCo Z-up
    const velMj = { x: 18.0, y: 12.0, z: 6.0 };
    const speed = Math.hypot(velMj.x, velMj.y, velMj.z);
    const expectedDir = mujocoDirToThree(velMj).normalize();

    // First observed after 50 ms in flight. The full shutter fits behind this ball.
    const p1 = makeProjectile({ id: 21, position: { x: 2.0, y: 1.0, z: 0.6 }, velocity: velMj });
    renderer.update([p1], camPos, 1000);

    expect(renderer.activeStreakCount).toBe(1);
    expect(renderer.streakMesh.count).toBe(MAX_ACTIVE_INSTANCES);
    const streak1 = decomposeInstance(renderer.streakMesh, 0);
    const ball1 = decomposeInstance(renderer.flyingBallMesh, 0);
    const streakAxis = new THREE.Vector3(0, 1, 0).applyQuaternion(streak1.quat).normalize();
    expect(streakAxis.dot(expectedDir)).toBeGreaterThan(0.9999);
    expect(streak1.scale.x).toBeCloseTo(ball1.scale.x * PHOSPHOR_HALO_RADIUS, 5);
    expect(streak1.scale.y).toBeCloseTo(speed * .01, 3);

    const streakCol1 = readInstanceColor(renderer.streakMesh, 0);
    expect(streakCol1.g).toBeCloseTo(PHOSPHOR_TRAIL_PEAK, 2);
    expect(streakCol1.b).toBeGreaterThan(streakCol1.r * 3.0);
    expect(streakCol1.r / streakCol1.g).toBeGreaterThan(PHOSPHOR_CHROMA_RGB[0]);
    const dwell = 2 * (renderer.streakMesh.geometry.getAttribute('uv1').getX(0) - .25);

    // Save the first observed tail position.
    const head1 = mujocoPosToThree(p1.position);
    const spawnPos = head1.clone().addScaledVector(expectedDir, -streak1.scale.y);

    // Frame 2: advance forward by 0.10m -> tail must NEVER go behind spawnPos
    const dt2 = 0.1 / speed;
    const p2 = makeProjectile({
      id: 21,
      position: {
        x: p1.position.x + velMj.x * dt2,
        y: p1.position.y + velMj.y * dt2,
        z: p1.position.z + velMj.z * dt2,
      },
      velocity: velMj,
    });
    renderer.update([p2], camPos, 1000 + dt2 * 1000);
    const streak2 = decomposeInstance(renderer.streakMesh, 0);
    const tail2 = streak2.pos.clone().addScaledVector(expectedDir, -streak2.scale.y);
    expect(tail2.clone().sub(spawnPos).dot(expectedDir)).toBeGreaterThanOrEqual(-1e-5);

    // Frame 3: simulate bounce off wall (reverse X velocity, small 0.08m post-bounce move)
    const bouncePos = mujocoPosToThree(p2.position);
    const velBounce = { x: -12.0, y: 4.0, z: 2.0 };
    const bounceSpeed = Math.hypot(-12, 4, 2);
    const dirBounce = mujocoDirToThree(velBounce).normalize();
    const p3 = makeProjectile({
      id: 21,
      position: {
        x: p2.position.x + (velBounce.x / bounceSpeed) * 0.08,
        y: p2.position.y + (velBounce.y / bounceSpeed) * 0.08,
        z: p2.position.z + (velBounce.z / bounceSpeed) * 0.08,
      },
      velocity: velBounce,
    });
    renderer.update([p3], camPos, 1020);
    const streak3 = decomposeInstance(renderer.streakMesh, 0);
    expect(streak3.scale.y).toBeLessThanOrEqual(0.0801);
    const tail3 = streak3.pos.clone().addScaledVector(dirBounce, -streak3.scale.y);
    expect(tail3.clone().sub(bouncePos).dot(dirBounce)).toBeGreaterThanOrEqual(-1e-4);

    // The actual composed center clears bloom, while the soft fringe does not.
    const { data, width, height } = streakMat.map!.image;
    const texData = data as Uint8Array;
    const mid = Math.floor(width / 2);
    const texel = (x: number, y: number, channel = 3) => texData[(y * width + x) * 4 + channel] / 255;
    const row = Math.floor(height / 2);
    expect(texel(mid, 0)).toBe(0);
    expect(texel(mid, height - 1)).toBe(1);
    const wing = Math.round(mid / 3);
    expect(texel(0, row)).toBe(0);
    expect(texel(wing, row)).toBeGreaterThan(0);
    expect(texel(wing, height - 1)).toBe(0);
    expect(texel(wing, row)).toBeCloseTo(texel(2 * mid - wing, row), 6);
    expect(texel(wing, row, 0)).toBeLessThan(texel(mid, row, 0));
    const radiance = streakCol1.g * streakMat.opacity * dwell;
    expect(streakCol1.b * texel(wing, row, 2)).toBeGreaterThan(3 * streakCol1.r * texel(wing, row, 0));
    expect(texel(mid, row) * radiance).toBeGreaterThan(LIVE_BLOOM_THRESHOLD);
    expect(texel(wing, row) * radiance).toBeLessThan(LIVE_BLOOM_THRESHOLD);

    // Clip in-flight shots approaching the lens without cutting a distant crossing shot.
    const fpvCam = new THREE.Vector3(0, 0.5, 0);
    const lens = new THREE.PerspectiveCamera(51, 1.6, .055, 300);
    lens.position.copy(fpvCam);
    lens.lookAt(1, .5, 0);
    const nearShot = makeProjectile({
      id: 77,
      position: { x: 0.22, y: 0.0, z: 0.45 }, // 0.22m ahead of lens along +X
      velocity: { x: 24.0, y: 0.0, z: 0.0 },
    });
    const sentryMuzzleShot = makeProjectile({
      id: 79,
      position: { x: 0.07, y: 0.0, z: 0.48 },
      velocity: { x: 24.0, y: 0.0, z: 0.0 },
    });
    const distantCrossShot = makeProjectile({
      id: 78,
      position: { x: 5, y: 5.0, z: 0.5 },
      velocity: { x: 24.0, y: 0.0, z: 0.0 },
    });
    renderer.update([nearShot, sentryMuzzleShot, distantCrossShot], fpvCam, 1100, undefined, lens);
    expect(renderer.activeStreakCount).toBe(3);
    expect(renderer.streakMesh.count).toBe(MAX_ACTIVE_INSTANCES);
    const nearStreak = decomposeInstance(renderer.streakMesh, 0);
    const sentryStreak = decomposeInstance(renderer.streakMesh, 1);
    const farStreak = decomposeInstance(renderer.streakMesh, 2);
    expect(nearStreak.scale.y).toBeCloseTo((0.22 - lens.near) * .05 / lens.near, 3);
    expect(sentryStreak.scale.y).toBeCloseTo((0.07 - lens.near) * .02 / lens.near, 3);
    expect(farStreak.scale.y).toBeCloseTo(.24 * 5 / (5 - .24), 3);

    renderer.dispose();
  });

  it('smoothly dims slowing/resting projectiles below 1.85 bloom threshold so floor pellets never create bloom soup', () => {
    const scene = new THREE.Scene();
    const renderer = new ProjectileTrailRenderer(scene);
    const camPos = new THREE.Vector3(0, 2, 4);

    // Resting material stays strictly below bloom threshold (1.85) & soft-knee start (1.3875)
    const restMat = renderer.restingBallMesh.material as THREE.MeshStandardMaterial;
    expect(restMat.emissiveIntensity).toBeCloseTo(RESTING_EMISSIVE_PEAK, 3);
    expect(restMat.emissive.g).toBeGreaterThan(restMat.emissive.b);
    expect(restMat.emissive.b).toBeGreaterThan(restMat.emissive.r * 3.0);
    const restExcess = computePeakBloomExcess(
      restMat.emissive.r * restMat.emissiveIntensity,
      restMat.emissive.g * restMat.emissiveIntensity,
      restMat.emissive.b * restMat.emissiveIntensity,
      DEFAULT_BLOOM_THRESHOLD,
    );
    expect(restExcess).toEqual([0, 0, 0]);

    // Launch fast projectile -> full flying glow (~4.0)
    renderer.update([makeProjectile({ id: 50, velocity: { x: 24, y: 0, z: 0 } })], camPos, 1000);
    expect(renderer.activeFlyingCount).toBe(1);
    expect(renderer.activeRestingCount).toBe(0);
    expect(renderer.flyingBallMesh.count).toBe(MAX_ACTIVE_INSTANCES);
    expect(renderer.restingBallMesh.count).toBe(MAX_RESTING_INSTANCES);
    const glowFly = readInstanceColor(renderer.flyingBallMesh, 0).g;
    expect(glowFly).toBeCloseTo(FLYING_EMISSIVE_PEAK_17MM, 1);

    // Immediately stops (speed < 0.25 m/s) -> smoothly decays over frames instead of snapping on frame 1
    renderer.update(
      [makeProjectile({ id: 50, velocity: { x: 0.1, y: 0, z: 0 }, isResting: true })],
      camPos,
      1020,
    );
    expect(renderer.activeFlyingCount).toBe(1);
    const glowSettling = readInstanceColor(renderer.flyingBallMesh, 0).g;
    expect(glowSettling).toBeLessThan(glowFly);
    expect(glowSettling).toBeGreaterThan(RESTING_EMISSIVE_PEAK);
    expect(renderer.activeStreakCount).toBe(0);

    // After ~700 ms of resting, fully settled into sub-bloom restingBallMesh
    for (let step = 1; step <= 35; step++) {
      renderer.update(
        [makeProjectile({ id: 50, velocity: { x: 0, y: 0, z: 0 }, isResting: true })],
        camPos,
        1020 + step * 20,
      );
    }
    expect(renderer.activeFlyingCount).toBe(0);
    expect(renderer.flyingBallMesh.count).toBe(MAX_ACTIVE_INSTANCES);
    expect(renderer.flyingBallMesh.visible).toBe(false);
    expect(renderer.activeRestingCount).toBe(1);
    expect(renderer.restingBallMesh.count).toBe(MAX_RESTING_INSTANCES);
    expect(renderer.restingBallMesh.visible).toBe(true);
    expect(renderer.activeStreakCount).toBe(0);
    expect(renderer.streakMesh.count).toBe(MAX_ACTIVE_INSTANCES);
    expect(renderer.streakMesh.visible).toBe(false);

    renderer.dispose();
  });

  it('renders 42mm Heavy (重装) white dimpled golf-ball TPE projectiles & restrained cool-silver trail separately from 17mm UV phosphor with WebGPU UBO safety', () => {
    const scene = new THREE.Scene();
    const renderer = new ProjectileTrailRenderer(scene);
    const camPos = new THREE.Vector3(0, 0.6, 0);

    expect(isHeavy42mmProjectile(makeProjectile({ caliberMm: 17 }))).toBe(false);
    expect(isHeavy42mmProjectile(makeProjectile({ caliberMm: 42 }))).toBe(true);

    // 42mm matte-satin white dimpled golf-ball TPE PBR materials (both airborne & resting)
    const heavyFlyMat = renderer.heavyFlyingBallMesh.material as THREE.MeshStandardMaterial;
    const heavyRestMat = renderer.heavyRestingBallMesh.material as THREE.MeshStandardMaterial;
    const heavyStreakMat = renderer.heavyStreakMesh.material as THREE.MeshBasicMaterial;

    expect(heavyFlyMat).toBeInstanceOf(THREE.MeshStandardMaterial);
    expect(heavyRestMat).toBeInstanceOf(THREE.MeshStandardMaterial);
    expect(heavyFlyMat.roughness).toBeCloseTo(HEAVY_42MM_ROUGHNESS, 3);
    expect(heavyRestMat.roughness).toBeCloseTo(HEAVY_42MM_RESTING_ROUGHNESS, 3);
    expect(heavyFlyMat.metalness).toBeCloseTo(HEAVY_42MM_METALNESS, 3);
    expect(heavyRestMat.metalness).toBeCloseTo(HEAVY_42MM_METALNESS, 3);
    expect(heavyFlyMat.emissiveIntensity).toBe(0);
    expect(heavyRestMat.emissiveIntensity).toBe(0);

    // Zero bloom blowout on both airborne & resting 42mm white golf balls (and no neon green cast)
    expect(
      computePeakBloomExcess(
        heavyFlyMat.emissive.r * heavyFlyMat.emissiveIntensity,
        heavyFlyMat.emissive.g * heavyFlyMat.emissiveIntensity,
        heavyFlyMat.emissive.b * heavyFlyMat.emissiveIntensity,
        DEFAULT_BLOOM_THRESHOLD,
      ),
    ).toEqual([0, 0, 0]);
    expect(
      computePeakBloomExcess(
        heavyRestMat.emissive.r * heavyRestMat.emissiveIntensity,
        heavyRestMat.emissive.g * heavyRestMat.emissiveIntensity,
        heavyRestMat.emissive.b * heavyRestMat.emissiveIntensity,
        DEFAULT_BLOOM_THRESHOLD,
      ),
    ).toEqual([0, 0, 0]);

    // Procedural golf-ball dimple albedo + tangent-space normal maps exist with authentic variation
    expect(heavyFlyMat.map).toBeInstanceOf(THREE.DataTexture);
    expect(heavyFlyMat.normalMap).toBeInstanceOf(THREE.DataTexture);
    expect(heavyRestMat.map).toBe(heavyFlyMat.map);
    expect(heavyRestMat.normalMap).toBe(heavyFlyMat.normalMap);
    const albedoBytes = heavyFlyMat.map!.image.data as Uint8Array;
    const normalBytes = heavyFlyMat.normalMap!.image.data as Uint8Array;
    let minAlbedo = 255;
    let maxAlbedo = 0;
    let dimpleNormalPixels = 0;
    for (let i = 0; i < albedoBytes.length; i += 4) {
      const r = albedoBytes[i];
      const g = albedoBytes[i + 1];
      const b = albedoBytes[i + 2];
      minAlbedo = Math.min(minAlbedo, r, g, b);
      maxAlbedo = Math.max(maxAlbedo, r, g, b);
      // Neutral crisp white (no fluorescent green tint: |g - r| <= 8)
      expect(Math.abs(g - r)).toBeLessThanOrEqual(8);
      if (Math.abs(normalBytes[i] - 128) > 10 || Math.abs(normalBytes[i + 1] - 128) > 10) {
        dimpleNormalPixels++;
      }
    }
    expect(minAlbedo).toBeGreaterThanOrEqual(215);
    expect(maxAlbedo).toBeGreaterThanOrEqual(244);
    expect(maxAlbedo - minAlbedo).toBeGreaterThanOrEqual(15);
    expect(dimpleNormalPixels).toBeGreaterThan(1000);

    // Restrained cool-silver-white flight trail material (NormalBlending, translucent, sub-bloom)
    expect(heavyStreakMat.blending).toBe(THREE.NormalBlending);
    expect(heavyStreakMat.transparent).toBe(true);
    expect(heavyStreakMat.opacity).toBeCloseTo(STREAK_OPACITY, 3);

    // Mixed live frame: 1 flying 17mm + 1 resting 17mm + 2 flying 42mm + 2 resting 42mm
    const mixed: RenderProjectileState[] = [
      makeProjectile({ id: 1, caliberMm: 17, position: { x: 1.5, y: 0, z: 0.6 }, velocity: { x: 24, y: 0, z: 0 } }),
      makeProjectile({ id: 2, caliberMm: 17, position: { x: 1.8, y: 0.2, z: 0.0085 }, velocity: { x: 0, y: 0, z: 0 }, isResting: true }),
      makeProjectile({ id: 3, caliberMm: 42, position: { x: 1.6, y: -0.2, z: 0.6 }, velocity: { x: 15.5, y: 0, z: 0 } }),
      makeProjectile({ id: 4, caliberMm: 42, position: { x: 2.0, y: 0.1, z: 0.55 }, velocity: { x: 14.0, y: 0, z: 0 } }),
      makeProjectile({ id: 5, caliberMm: 42, position: { x: 1.2, y: 0.3, z: 0.02125 }, velocity: { x: 0, y: 0, z: 0 }, isResting: true }),
      makeProjectile({ id: 6, caliberMm: 42, position: { x: 1.4, y: -0.3, z: 0.02125 }, velocity: { x: 0, y: 0, z: 0 }, isResting: true }),
    ];

    const heavyFlyMatBuf = renderer.heavyFlyingBallMesh.instanceMatrix.array;
    const heavyRestMatBuf = renderer.heavyRestingBallMesh.instanceMatrix.array;
    const heavyStreakMatBuf = renderer.heavyStreakMesh.instanceMatrix.array;
    const heavyStreakColBuf = renderer.heavyStreakMesh.instanceColor!.array;

    renderer.update(mixed, camPos, 1000);

    // Clean separation: 17mm stays in 17mm meshes, 42mm stays in 42mm golf-ball meshes
    expect(renderer.activeFlyingCount).toBe(1);
    expect(renderer.activeRestingCount).toBe(1);
    expect(renderer.activeStreakCount).toBe(1);
    expect(renderer.activeHeavyFlyingCount).toBe(2);
    expect(renderer.activeHeavyRestingCount).toBe(2);
    expect(renderer.activeHeavyStreakCount).toBe(2);
    expect(renderer.heavyFlyingBallMesh.visible).toBe(true);
    expect(renderer.heavyRestingBallMesh.visible).toBe(true);
    expect(renderer.heavyStreakMesh.visible).toBe(true);

    // Physical 42.5mm diameter scale (radius = 0.02125m) on both airborne & resting instances
    const fly42 = decomposeInstance(renderer.heavyFlyingBallMesh, 0);
    const rest42 = decomposeInstance(renderer.heavyRestingBallMesh, 0);
    const streak42 = decomposeInstance(renderer.heavyStreakMesh, 0);
    expect(fly42.scale.x).toBeCloseTo(RADIUS_42MM_M, 5);
    expect(rest42.scale.x).toBeCloseTo(RADIUS_42MM_M, 5);
    expect(streak42.scale.x).toBeCloseTo(RADIUS_42MM_M * HEAVY_42MM_STREAK_RADIUS_SCALE, 5);
    expect(streak42.scale.y).toBeGreaterThan(0);

    // Cool-silver-white streak color: neutral-cool (B >= G >= R, strictly below default bloom threshold 1.85)
    const streakCol42 = readInstanceColor(renderer.heavyStreakMesh, 0);
    expect(streakCol42.b).toBeGreaterThanOrEqual(streakCol42.g);
    expect(streakCol42.g).toBeGreaterThanOrEqual(streakCol42.r);
    expect(streakCol42.r / streakCol42.b).toBeCloseTo(HEAVY_42MM_TRAIL_CHROMA_RGB[0] / HEAVY_42MM_TRAIL_CHROMA_RGB[2], 3);
    expect(Math.max(streakCol42.r, streakCol42.g, streakCol42.b)).toBeLessThanOrEqual(WHITE_TRAIL_PEAK + 0.01);
    expect(computePeakBloomExcess(streakCol42.r, streakCol42.g, streakCol42.b, DEFAULT_BLOOM_THRESHOLD)).toEqual([0, 0, 0]);
    expect(computePeakBloomExcess(streakCol42.r, streakCol42.g, streakCol42.b, LIVE_BLOOM_THRESHOLD)).toEqual([0, 0, 0]);

    // Shrink 42mm counts and verify WebGPU fixed capacity invariance + zero-scaled inactive slots + zero buffer reallocation
    renderer.update([mixed[2]], camPos, 1016);
    expect(renderer.activeHeavyFlyingCount).toBe(1);
    expect(renderer.activeHeavyRestingCount).toBe(0);
    expect(renderer.activeHeavyStreakCount).toBe(1);
    expect(renderer.heavyFlyingBallMesh.count).toBe(MAX_HEAVY_ACTIVE_INSTANCES);
    expect(renderer.heavyRestingBallMesh.count).toBe(MAX_HEAVY_RESTING_INSTANCES);
    expect(renderer.heavyStreakMesh.count).toBe(MAX_HEAVY_ACTIVE_INSTANCES);
    expect(renderer.heavyRestingBallMesh.visible).toBe(false);
    expect(decomposeInstance(renderer.heavyFlyingBallMesh, 1).scale.lengthSq()).toBe(0);
    expect(decomposeInstance(renderer.heavyRestingBallMesh, 0).scale.lengthSq()).toBe(0);
    expect(decomposeInstance(renderer.heavyStreakMesh, 1).scale.lengthSq()).toBe(0);

    // Ricochet continuity: when a 42mm golf ball bounces off an armor plate (reversing direction),
    // it stays rendered with its cool-silver streak clamped at the bounce point, then transitions to resting.
    renderer.update(
      [
        makeProjectile({
          id: 99,
          caliberMm: 42,
          position: { x: 3.0, y: 0, z: 0.8 },
          velocity: { x: 16.0, y: 0, z: 0 },
        }),
      ],
      camPos,
      1100,
    );
    expect(renderer.activeHeavyFlyingCount).toBe(1);
    expect(renderer.activeHeavyStreakCount).toBe(1);

    // Rebound off armor plate along (-0.707, 0, +0.707) by 0.09m -> stays visible & streak length <= 0.09m!
    renderer.update(
      [
        makeProjectile({
          id: 99,
          caliberMm: 42,
          position: { x: 3.0 - 0.0636, y: 0, z: 0.8 + 0.0636 },
          velocity: { x: -5.66, y: 0, z: 5.66 },
        }),
      ],
      camPos,
      1116,
    );
    expect(renderer.activeHeavyFlyingCount).toBe(1);
    expect(renderer.activeHeavyStreakCount).toBe(1);
    const bounceStreak42 = decomposeInstance(renderer.heavyStreakMesh, 0);
    expect(bounceStreak42.scale.y).toBeLessThanOrEqual(0.0905);
    expect(bounceStreak42.scale.y).toBeGreaterThan(0.05);

    // Settles on floor -> cleanly switches to heavyRestingBallMesh (never vanishes!)
    renderer.update(
      [
        makeProjectile({
          id: 99,
          caliberMm: 42,
          position: { x: 2.2, y: 0, z: 0.02125 },
          velocity: { x: 0, y: 0, z: 0 },
          isResting: true,
        }),
      ],
      camPos,
      2500,
    );
    expect(renderer.activeHeavyFlyingCount).toBe(0);
    expect(renderer.activeHeavyStreakCount).toBe(0);
    expect(renderer.activeHeavyRestingCount).toBe(1);
    expect(renderer.heavyRestingBallMesh.visible).toBe(true);

    // Zero GPU typed-array reallocations
    expect(renderer.heavyFlyingBallMesh.instanceMatrix.array).toBe(heavyFlyMatBuf);
    expect(renderer.heavyRestingBallMesh.instanceMatrix.array).toBe(heavyRestMatBuf);
    expect(renderer.heavyStreakMesh.instanceMatrix.array).toBe(heavyStreakMatBuf);
    expect(renderer.heavyStreakMesh.instanceColor!.array).toBe(heavyStreakColBuf);

    renderer.reset();
    expect(renderer.activeHeavyFlyingCount).toBe(0);
    expect(renderer.activeHeavyRestingCount).toBe(0);
    expect(renderer.activeHeavyStreakCount).toBe(0);
    expect(renderer.heavyFlyingBallMesh.count).toBe(MAX_HEAVY_ACTIVE_INSTANCES);
    expect(renderer.heavyRestingBallMesh.count).toBe(MAX_HEAVY_RESTING_INSTANCES);
    expect(renderer.heavyStreakMesh.count).toBe(MAX_HEAVY_ACTIVE_INSTANCES);
    expect(renderer.heavyFlyingBallMesh.visible).toBe(false);
    expect(renderer.heavyRestingBallMesh.visible).toBe(false);
    expect(renderer.heavyStreakMesh.visible).toBe(false);

    renderer.dispose();
  });

  it('reuses pre-allocated buffers & tracking records with zero per-frame allocations', () => {
    const scene = new THREE.Scene();
    const renderer = new ProjectileTrailRenderer(scene);
    const camPos = new THREE.Vector3(0, 1, 3);

    const initialPool = renderer.getPoolStats();
    const flyingMatBuf = renderer.flyingBallMesh.instanceMatrix.array;
    const flyingColBuf = renderer.flyingBallMesh.instanceColor!.array;
    const restingMatBuf = renderer.restingBallMesh.instanceMatrix.array;
    const streakMatBuf = renderer.streakMesh.instanceMatrix.array;
    const streakColBuf = renderer.streakMesh.instanceColor!.array;

    const batch: RenderProjectileState[] = Array.from({ length: 32 }, (_, idx) =>
      makeProjectile({
        id: idx + 1,
        position: { x: 1 + idx * 0.2, y: 0, z: 0.5 },
        velocity: { x: 24, y: 0, z: 0 },
      }),
    );

    // Run 60 frames with births, steady flight, expirations, and fresh respawns
    for (let f = 0; f < 60; f++) {
      for (const p of batch) p.position.x += 0.4;
      renderer.update(batch, camPos, 1000 + f * 16.67);
    }
    renderer.update([], camPos, 2100);
    expect(renderer.getPoolStats().activeCount).toBe(0);
    expect(renderer.getPoolStats().pooledCount).toBe(initialPool.allocatedRecords);

    for (let i = 0; i < batch.length; i++) batch[i].id += 1000;
    renderer.update(batch, camPos, 2116.67);

    // Zero new tracking records allocated & zero GPU typed-array reallocations
    expect(renderer.getPoolStats().allocatedRecords).toBe(initialPool.allocatedRecords);
    expect(renderer.flyingBallMesh.instanceMatrix.array).toBe(flyingMatBuf);
    expect(renderer.flyingBallMesh.instanceColor!.array).toBe(flyingColBuf);
    expect(renderer.restingBallMesh.instanceMatrix.array).toBe(restingMatBuf);
    expect(renderer.streakMesh.instanceMatrix.array).toBe(streakMatBuf);
    expect(renderer.streakMesh.instanceColor!.array).toBe(streakColBuf);

    renderer.dispose();
  });

  it('integrates cleanly with ArenaSceneManager.updateFrame and disposes all scene nodes', () => {
    const mockLoader = {
      loadJson: vi.fn(async () => ({ arenas: [], venues: [] })),
      loadText: vi.fn(async () => ''),
      loadGlb: vi.fn(async () => ({ scene: new THREE.Group() })),
      loadTexture: vi.fn(async () => new THREE.Texture()),
      loadHdr: vi.fn(async () => null),
      resolveUrl: vi.fn(async (p: string) => p),
      dispose: vi.fn(),
    } as unknown as AssetModelLoader;

    const scene = new THREE.Scene();
    const mgr = new ArenaSceneManager(scene, mockLoader, false, 4);
    expect(scene.getObjectByName('ProjectilesRoot')).toBeDefined();

    const dummyProps: RenderPropState = {
      redBaseOpening: 0,
      blueBaseOpening: 0,
      redBaseHp: 5000,
      blueBaseHp: 5000,
      redOutpostAngleRad: 0,
      blueOutpostAngleRad: 0,
      redOutpostHp: 1500,
      blueOutpostHp: 1500,
      redOutpostOwner: 'red',
      blueOutpostOwner: 'blue',
      powerRuneAngleRad: 0,
      powerRuneLitMask: 0,
      powerRuneLockedMask: 0,
      powerRuneTeam: 'none',
      stationDoorOpenRed: 0,
      stationDoorOpenBlue: 0,
    };

    mgr.updateFrame(
      new THREE.Vector3(0, 1, 3),
      dummyProps,
      [makeProjectile({ id: 7, position: { x: 2, y: 0, z: 0.6 }, velocity: { x: 24, y: 0, z: 0 } })],
      1000,
    );

    const pr = mgr.getProjectileRenderer();
    expect(pr.activeFlyingCount).toBe(1);
    expect(pr.activeStreakCount).toBe(1);
    expect(pr.flyingBallMesh.count).toBe(MAX_ACTIVE_INSTANCES);
    expect(pr.streakMesh.count).toBe(MAX_ACTIVE_INSTANCES);
    expect(pr.heavyFlyingBallMesh.count).toBe(MAX_HEAVY_ACTIVE_INSTANCES);
    expect(pr.heavyRestingBallMesh.count).toBe(MAX_HEAVY_RESTING_INSTANCES);
    expect(pr.heavyStreakMesh.count).toBe(MAX_HEAVY_ACTIVE_INSTANCES);
    expect(pr.group.children.length).toBe(8);

    mgr.dispose();
    expect(scene.getObjectByName('ProjectilesRoot')).toBeUndefined();
  });
});

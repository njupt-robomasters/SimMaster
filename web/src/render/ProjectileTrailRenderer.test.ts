import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import type { RenderProjectileState, RenderPropState } from '@/contracts';
import { ArenaSceneManager } from './ArenaSceneManager';
import type { AssetModelLoader } from './AssetModelLoader';
import { mujocoDirToThree, mujocoPosToThree } from './CoordinateTransform';
import {
  FLYING_EMISSIVE_PEAK_17MM,
  MUZZLE_FLASH_DURATION_SEC,
  ProjectileTrailRenderer,
  RADIUS_17MM_M,
  RADIUS_42MM_M,
  RESTING_EMISSIVE_PEAK,
  STREAK_MAX_LENGTH_M,
  STREAK_MIN_LENGTH_M,
  computeAdaptiveBallRadius,
  computeStreakLengthM,
} from './ProjectileTrailRenderer';
import { DEFAULT_BLOOM_THRESHOLD, computePeakBloomExcess } from './ThreeJsRenderBackend';

function makeProjectile(overrides: Partial<RenderProjectileState> = {}): RenderProjectileState {
  return {
    id: 1,
    ammoType: '17mm',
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
  it('renders authentic 17mm/42mm UV-fluorescent flying balls with HDR peak in 6.0-9.0 and subtle broadcast scaling', () => {
    const scene = new THREE.Scene();
    const renderer = new ProjectileTrailRenderer(scene);
    const camNear = new THREE.Vector3(0, 0.5, 0);

    const p17 = makeProjectile({ id: 10, ammoType: '17mm', position: { x: 1.5, y: 0, z: 0.5 } });
    const p42 = makeProjectile({ id: 11, ammoType: '42mm', position: { x: 1.8, y: 0, z: 0.5 }, velocity: { x: 15, y: 0, z: 0 } });
    renderer.update([p17, p42], camNear, 1000);

    expect(renderer.flyingBallMesh.count).toBe(2);
    expect(renderer.restingBallMesh.count).toBe(0);

    const inst17 = decomposeInstance(renderer.flyingBallMesh, 0);
    const inst42 = decomposeInstance(renderer.flyingBallMesh, 1);
    expect(inst17.scale.x).toBeCloseTo(RADIUS_17MM_M, 5);
    expect(inst42.scale.x).toBeCloseTo(RADIUS_42MM_M, 5);

    const col17 = readInstanceColor(renderer.flyingBallMesh, 0);
    const peak17 = Math.max(col17.r, col17.g, col17.b);
    expect(peak17).toBeGreaterThanOrEqual(6.0);
    expect(peak17).toBeLessThanOrEqual(9.0);
    expect(col17.g).toBeGreaterThan(col17.r);
    expect(col17.g).toBeGreaterThan(col17.b);

    // Flying projectile triggers strong fluorescent green bloom excess above 1.85 threshold
    const excess = computePeakBloomExcess(col17.r, col17.g, col17.b, DEFAULT_BLOOM_THRESHOLD);
    expect(excess[1]).toBeGreaterThan(4.0);

    // Distant broadcast camera scales subtly without looking cartoonish (capped at 2.5x)
    const rNear = computeAdaptiveBallRadius(RADIUS_17MM_M, 1.5, false);
    const rMid = computeAdaptiveBallRadius(RADIUS_17MM_M, 12.0, false);
    const rFar = computeAdaptiveBallRadius(RADIUS_17MM_M, 45.0, false);
    expect(rNear).toBeCloseTo(RADIUS_17MM_M, 6);
    expect(rMid).toBeGreaterThan(rNear);
    expect(rFar).toBeCloseTo(RADIUS_17MM_M * 2.5, 6);

    renderer.dispose();
  });

  it('aligns high-speed streaks strictly along velocity, clamps to [0.06m, 0.55m], and never extends behind spawn or bounce points', () => {
    const scene = new THREE.Scene();
    const renderer = new ProjectileTrailRenderer(scene);
    const camPos = new THREE.Vector3(0, 1.0, 5.0);

    // Diagonal 3D velocity in MuJoCo Z-up
    const velMj = { x: 18.0, y: 12.0, z: 6.0 };
    const speed = Math.hypot(velMj.x, velMj.y, velMj.z);
    const expectedDir = mujocoDirToThree(velMj).normalize();

    // Frame 1 (birth): 24 m/s -> ~0.374m streak right out of muzzle
    const p1 = makeProjectile({ id: 21, position: { x: 2.0, y: 1.0, z: 0.6 }, velocity: velMj });
    renderer.update([p1], camPos, 1000);

    expect(renderer.streakMesh.count).toBe(1);
    const streak1 = decomposeInstance(renderer.streakMesh, 0);
    const streakAxis = new THREE.Vector3(0, 1, 0).applyQuaternion(streak1.quat).normalize();
    expect(streakAxis.dot(expectedDir)).toBeGreaterThan(0.9999);
    expect(streak1.scale.y).toBeCloseTo(speed / 60, 3);
    expect(streak1.scale.y).toBeGreaterThanOrEqual(STREAK_MIN_LENGTH_M);
    expect(streak1.scale.y).toBeLessThanOrEqual(STREAK_MAX_LENGTH_M);

    // Capture spawn muzzle point from Frame 1 tail
    const head1 = mujocoPosToThree(p1.position);
    const spawnPos = head1.clone().addScaledVector(expectedDir, -streak1.scale.y);

    // Frame 2: advance forward by 0.10m -> tail must NEVER go behind spawnPos
    const dt2 = 0.10 / speed;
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
    const dirBounce = mujocoDirToThree(velBounce).normalize();
    const p3 = makeProjectile({
      id: 21,
      position: {
        x: p2.position.x + (velBounce.x / Math.hypot(-12, 4, 2)) * 0.08,
        y: p2.position.y + (velBounce.y / Math.hypot(-12, 4, 2)) * 0.08,
        z: p2.position.z + (velBounce.z / Math.hypot(-12, 4, 2)) * 0.08,
      },
      velocity: velBounce,
    });
    renderer.update([p3], camPos, 1020);
    const streak3 = decomposeInstance(renderer.streakMesh, 0);
    expect(streak3.scale.y).toBeLessThanOrEqual(0.0801);
    const tail3 = streak3.pos.clone().addScaledVector(dirBounce, -streak3.scale.y);
    expect(tail3.clone().sub(bouncePos).dot(dirBounce)).toBeGreaterThanOrEqual(-1e-4);

    // Pure helper clamping checks
    expect(computeStreakLengthM(1.2, 0.02, 1.0)).toBe(0);
    expect(computeStreakLengthM(2.0, 0.03, 1.0)).toBeCloseTo(STREAK_MIN_LENGTH_M, 5);
    expect(computeStreakLengthM(50.0, 0.8, 5.0)).toBeCloseTo(STREAK_MAX_LENGTH_M, 5);
    expect(computeStreakLengthM(24.0, 0.4, 0.12)).toBeCloseTo(0.12, 5);

    // Verify tapered streak gradient texture fades cleanly from tail (alpha=0) to bright white-green head (alpha=255)
    const streakMat = renderer.streakMesh.material as THREE.MeshBasicMaterial;
    const texData = streakMat.map!.image.data as Uint8Array;
    expect(texData[3]).toBe(0); // tail alpha = 0
    expect(texData[texData.length - 1]).toBe(255); // head alpha = 255
    expect(texData[texData.length - 3]).toBe(255); // head green = 255

    renderer.dispose();
  });

  it('emits a 45ms directional muzzle-flash pulse on first appearance of a fired projectile and expires cleanly', () => {
    const scene = new THREE.Scene();
    const renderer = new ProjectileTrailRenderer(scene);
    const camPos = new THREE.Vector3(0, 0.5, 2.0);
    const shot = makeProjectile({ id: 99, position: { x: 1.5, y: 0, z: 0.5 }, velocity: { x: 24, y: 0, z: 0 } });

    // t = 0 ms: birth pulse active at peak brightness
    renderer.update([shot], camPos, 2000);
    expect(renderer.muzzleFlashMesh.count).toBe(1);
    const col0 = readInstanceColor(renderer.muzzleFlashMesh, 0);
    expect(col0.g).toBeCloseTo(9.0, 2);

    // t = 20 ms (< 45 ms): still active, dimmer, and NOT duplicated for same ID
    const shotMoved = makeProjectile({ id: 99, position: { x: 1.98, y: 0, z: 0.5 }, velocity: { x: 24, y: 0, z: 0 } });
    renderer.update([shotMoved], camPos, 2020);
    expect(renderer.muzzleFlashMesh.count).toBe(1);
    const col20 = readInstanceColor(renderer.muzzleFlashMesh, 0);
    expect(col20.g).toBeGreaterThan(0.5);
    expect(col20.g).toBeLessThan(col0.g);

    // t = 46 ms (>= 45 ms): flash expired cleanly
    const shotLater = makeProjectile({ id: 99, position: { x: 2.6, y: 0, z: 0.5 }, velocity: { x: 24, y: 0, z: 0 } });
    renderer.update([shotLater], camPos, 2000 + MUZZLE_FLASH_DURATION_SEC * 1000 + 1);
    expect(renderer.muzzleFlashMesh.count).toBe(0);

    // Pre-existing resting ball NEVER emits a muzzle flash
    const resting = makeProjectile({ id: 100, position: { x: 3, y: 0, z: 0.01 }, velocity: { x: 0, y: 0, z: 0 }, isResting: true });
    renderer.update([shotLater, resting], camPos, 2060);
    expect(renderer.muzzleFlashMesh.count).toBe(0);

    renderer.dispose();
  });

  it('smoothly dims slowing/resting projectiles below 1.85 bloom threshold so floor pellets never create bloom soup', () => {
    const scene = new THREE.Scene();
    const renderer = new ProjectileTrailRenderer(scene);
    const camPos = new THREE.Vector3(0, 2, 4);

    // Verify resting material itself stays strictly below bloom threshold (1.85) & soft-knee start (1.3875)
    const restMat = renderer.restingBallMesh.material as THREE.MeshStandardMaterial;
    expect(restMat.emissiveIntensity).toBeCloseTo(RESTING_EMISSIVE_PEAK, 3);
    const restExcess = computePeakBloomExcess(
      restMat.emissive.r * restMat.emissiveIntensity,
      restMat.emissive.g * restMat.emissiveIntensity,
      restMat.emissive.b * restMat.emissiveIntensity,
      DEFAULT_BLOOM_THRESHOLD,
    );
    expect(restExcess).toEqual([0, 0, 0]);

    // Launch fast projectile -> full flying glow (~7.8)
    renderer.update([makeProjectile({ id: 50, velocity: { x: 24, y: 0, z: 0 } })], camPos, 1000);
    expect(renderer.flyingBallMesh.count).toBe(1);
    expect(renderer.restingBallMesh.count).toBe(0);
    const glowFly = readInstanceColor(renderer.flyingBallMesh, 0).g;
    expect(glowFly).toBeCloseTo(FLYING_EMISSIVE_PEAK_17MM, 1);

    // Immediately stops (speed < 0.25 m/s) -> smoothly decays over frames instead of snapping on frame 1
    renderer.update(
      [makeProjectile({ id: 50, velocity: { x: 0.1, y: 0, z: 0 }, isResting: true })],
      camPos,
      1020,
    );
    expect(renderer.flyingBallMesh.count).toBe(1);
    const glowSettling = readInstanceColor(renderer.flyingBallMesh, 0).g;
    expect(glowSettling).toBeLessThan(glowFly);
    expect(glowSettling).toBeGreaterThan(RESTING_EMISSIVE_PEAK);
    expect(renderer.streakMesh.count).toBe(0);

    // After ~700 ms of resting, fully settled into sub-bloom restingBallMesh
    for (let step = 1; step <= 35; step++) {
      renderer.update(
        [makeProjectile({ id: 50, velocity: { x: 0, y: 0, z: 0 }, isResting: true })],
        camPos,
        1020 + step * 20,
      );
    }
    expect(renderer.flyingBallMesh.count).toBe(0);
    expect(renderer.restingBallMesh.count).toBe(1);
    expect(renderer.streakMesh.count).toBe(0);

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
    const flashMatBuf = renderer.muzzleFlashMesh.instanceMatrix.array;
    const flashColBuf = renderer.muzzleFlashMesh.instanceColor!.array;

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
    expect(renderer.muzzleFlashMesh.instanceMatrix.array).toBe(flashMatBuf);
    expect(renderer.muzzleFlashMesh.instanceColor!.array).toBe(flashColBuf);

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
      redBaseOpening: 0, blueBaseOpening: 0, redBaseHp: 5000, blueBaseHp: 5000,
      redOutpostAngleRad: 0, blueOutpostAngleRad: 0, redOutpostHp: 1500, blueOutpostHp: 1500,
      redOutpostOwner: 'red', blueOutpostOwner: 'blue', powerRuneAngleRad: 0,
      powerRuneLitMask: 0, powerRuneLockedMask: 0, powerRuneTeam: 'none',
      stationDoorOpenRed: 0, stationDoorOpenBlue: 0,
    };

    mgr.updateFrame(
      new THREE.Vector3(0, 1, 3),
      dummyProps,
      [makeProjectile({ id: 7, position: { x: 2, y: 0, z: 0.6 }, velocity: { x: 24, y: 0, z: 0 } })],
      1000,
    );

    const pr = mgr.getProjectileRenderer();
    expect(pr.flyingBallMesh.count).toBe(1);
    expect(pr.streakMesh.count).toBe(1);
    expect(pr.muzzleFlashMesh.count).toBe(1);

    mgr.dispose();
    expect(scene.getObjectByName('ProjectilesRoot')).toBeUndefined();
  });
});

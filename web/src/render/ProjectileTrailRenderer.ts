import * as THREE from 'three';
import { RESTING_PROJECTILE_BUDGET, type RenderProjectileState } from '@/contracts';
import { RestingProjectileBuffer } from './RestingProjectileBuffer';
import { mujocoDirToThree, mujocoPosToThree } from './CoordinateTransform';
import {
  buildCapsuleStreakGeometry, createProjectileMaterials, makeInstancedMesh, HIDDEN_INSTANCE_MATRIX,
  FLYING_EMISSIVE_PEAK_17MM, RESTING_EMISSIVE_PEAK, PHOSPHOR_CHROMA_RGB,
  STREAK_EMISSIVE_PEAK_17MM, STREAK_EMISSIVE_PEAK_42MM, HEAVY_42MM_STREAK_RADIUS_SCALE,
  HEAVY_42MM_TRAIL_CHROMA_RGB, LUMINOUS_42MM_CHROMA_RGB, LUMINOUS_42MM_EMISSIVE_PEAK,
} from './ProjectileAppearance';

export const RADIUS_17MM_M = 0.0085;
/** Official 42mm Heavy (`重装`) dimpled golf-ball TPE sphere: 42.5 ± 0.5 mm diameter -> 0.02125 m radius. */
export const RADIUS_42MM_M = 0.02125;
export const STREAK_MIN_SPEED_MPS = 1.5;
export const RESTING_SPEED_THRESHOLD_MPS = 0.25;
export const SHUTTER_DT_SEC = 1 / 60;
export const STREAK_MIN_LENGTH_M = 0.035;
export const STREAK_MAX_LENGTH_M = 0.55;

// Strictly <= 768 instances per InstancedMesh (768 * 64B = 49,152B << 65,536B WebGPU uniform buffer limit).
export const MAX_ACTIVE_INSTANCES = 512;
export const MAX_RESTING_INSTANCES = RESTING_PROJECTILE_BUDGET[17];
export const MAX_HEAVY_ACTIVE_INSTANCES = 128;
export const MAX_HEAVY_RESTING_INSTANCES = RESTING_PROJECTILE_BUDGET[42];

const PREWARMED_POOL = 256;
export const CAMERA_NEAR_MARGIN_M = 0.055;
const CAMERA_AXIS_GUARD_RADIUS_SQ = 0.18 * 0.18;
const GLOW_SETTLE_RATE = 8.0;
const BOUNCE_DOT_THRESHOLD = 0.72;

interface TrackedProjectile {
  id: number;
  lastSeenFrame: number;
  ageSec: number;
  glow: number;
  spawnX: number;
  spawnY: number;
  spawnZ: number;
  prevX: number;
  prevY: number;
  prevZ: number;
  prevDirX: number;
  prevDirY: number;
  prevDirZ: number;
  hasPrevDir: boolean;
}

const _pos = new THREE.Vector3();
const _vel = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _quat = new THREE.Quaternion();
const _scale = new THREE.Vector3();
const _mat = new THREE.Matrix4();
const _color = new THREE.Color();
const _up = new THREE.Vector3(0, 1, 0);

/** Reliably identifies 42mm Heavy (`重装`) projectiles across airborne & resting states. */
export function isHeavy42mmProjectile(p: RenderProjectileState): boolean {
  return p.caliberMm === 42;
}

/** Two-exponential UV phosphor decay matching native render (`projectiles.hlsl:37`). */
export function computePhosphorCharge(ageSec: number): number {
  const safeAge = Math.max(0, ageSec);
  return 0.7 * Math.pow(2, -safeAge / 0.9) + 0.3 * Math.pow(2, -safeAge / 3.5);
}

/** Distance-adaptive ball radius keeping distant Broadcast pellets readable without cartoon bloat. */
export function computeAdaptiveBallRadius(baseRadius: number, distanceM: number, isResting: boolean): number {
  if (!Number.isFinite(distanceM) || distanceM <= 2.5) return baseRadius;
  const maxFactor = isResting ? 1.55 : baseRadius < 0.015 ? 2.5 : 1.75;
  const growthPerM = isResting ? 0.00055 : 0.00115;
  return Math.min(baseRadius * maxFactor, baseRadius + (distanceM - 2.5) * growthPerM);
}

/** Clamped exposure streak length (`vel * shutterDt`, `[0.035m, 0.55m]`, never behind spawn/bounce). */
export function computeStreakLengthM(
  speedMps: number,
  frameTravelM: number,
  forwardTravelFromSpawnM: number,
): number {
  if (speedMps <= STREAK_MIN_SPEED_MPS || forwardTravelFromSpawnM <= 1e-4) return 0;
  const desired = THREE.MathUtils.clamp(
    Math.max(speedMps * SHUTTER_DT_SEC, frameTravelM * 0.95),
    STREAK_MIN_LENGTH_M,
    STREAK_MAX_LENGTH_M,
  );
  return Math.min(desired, forwardTravelFromSpawnM);
}

function flushMesh(mesh: THREE.InstancedMesh, count: number, prevCount: number): number {
  for (let i = count; i < prevCount; i++) {
    mesh.setMatrixAt(i, HIDDEN_INSTANCE_MATRIX);
  }
  mesh.visible = count > 0;
  if (count > 0 || prevCount > 0) {
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  }
  return count;
}

function resetInstancedMesh(mesh: THREE.InstancedMesh, maxCount: number): void {
  for (let i = 0; i < maxCount; i++) {
    mesh.setMatrixAt(i, HIDDEN_INSTANCE_MATRIX);
  }
  mesh.count = maxCount;
  mesh.visible = false;
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
}

/**
 * Clamp a streak tail so a freshly fired FPV shot travelling directly away from the camera lens
 * never clips into the near plane, without ever clipping projectiles flying past at a distance.
 */
function clampNearCameraTailLength(
  desiredLengthM: number,
  headPos: THREE.Vector3,
  dir: THREE.Vector3,
  cameraPos: THREE.Vector3,
): number {
  const rx = headPos.x - cameraPos.x;
  const ry = headPos.y - cameraPos.y;
  const rz = headPos.z - cameraPos.z;
  const alongCam = rx * dir.x + ry * dir.y + rz * dir.z;
  if (alongCam <= 0) return desiredLengthM;
  const perpSq = rx * rx + ry * ry + rz * rz - alongCam * alongCam;
  if (perpSq >= CAMERA_AXIS_GUARD_RADIUS_SQ) return desiredLengthM;
  return Math.max(0, Math.min(desiredLengthM, alongCam - CAMERA_NEAR_MARGIN_M));
}

/**
 * Zero-allocation instanced 17mm & 42mm Heavy (`重装`) projectile renderer:
 * - 17mm: authentic UV-charged mint-cyan phosphor glow (`Vec{48, 310, 178}` chroma), uniform-width
 *   rounded-end motion-blur capsule streaks (`NormalBlending`), and sub-bloom pale TPU resting pellets
 * - 42.5 mm dimpled TPE: translucent phosphor (RMUC) or white (RMUL), selected per shot.
 * - All InstancedMeshes maintain fixed UBO-safe capacity (`<= 768`) before first render for WebGPU parity
 * - Electric friction-wheel launchers have zero muzzle flash
 */
export class ProjectileTrailRenderer {
  readonly group = new THREE.Group();
  readonly flyingBallMesh: THREE.InstancedMesh;
  readonly restingBallMesh: THREE.InstancedMesh;
  readonly streakMesh: THREE.InstancedMesh;
  readonly heavyFlyingBallMesh: THREE.InstancedMesh;
  readonly heavyRestingBallMesh: THREE.InstancedMesh;
  readonly heavyStreakMesh: THREE.InstancedMesh;
  readonly luminousFlyingBallMesh: THREE.InstancedMesh;
  readonly luminousRestingBallMesh: THREE.InstancedMesh;

  private readonly scene: THREE.Scene;
  private readonly textures: THREE.DataTexture[];
  private readonly trackedById = new Map<number, TrackedProjectile>();
  private readonly activeRecords: TrackedProjectile[] = [];
  private readonly freePool: TrackedProjectile[] = [];
  private allocatedRecordCount = 0;
  private frameCounter = 0;
  private lastTimestampMs = -1;
  private prevFlyingCount = 0;
  private prevStreakCount = 0;
  private readonly smallFloor: RestingProjectileBuffer;
  private prevHeavyFlyingCount = 0;
  private prevHeavyStreakCount = 0;
  private readonly whiteFloor: RestingProjectileBuffer;
  private prevLuminousFlyingCount = 0;
  private readonly luminousFloor: RestingProjectileBuffer;

  constructor(scene: THREE.Scene) {
    this.scene = scene;
    this.group.name = 'ProjectilesRoot';
    const mats = createProjectileMaterials();
    this.textures = mats.textures;
    this.flyingBallMesh = makeInstancedMesh(
      new THREE.SphereGeometry(1, 10, 8), mats.flyingMat, MAX_ACTIVE_INSTANCES, 'ProjectileFlyingBalls', true, 7,
    );
    this.restingBallMesh = makeInstancedMesh(
      new THREE.SphereGeometry(1, 8, 6), mats.restingMat, MAX_RESTING_INSTANCES, 'ProjectileRestingBalls', false, 0,
    );
    this.streakMesh = makeInstancedMesh(
      buildCapsuleStreakGeometry(), mats.streakMat, MAX_ACTIVE_INSTANCES, 'ProjectileMotionStreaks', true, 8,
    );
    this.heavyStreakMesh = makeInstancedMesh(
      buildCapsuleStreakGeometry(), mats.heavyStreakMat, MAX_HEAVY_ACTIVE_INSTANCES, 'ProjectileHeavy42mmMotionStreaks', true, 7,
    );
    const heavyBall = (mat: THREE.Material, name: string, resting: boolean) => makeInstancedMesh(
      new THREE.SphereGeometry(1, resting ? 16 : 18, resting ? 10 : 12), mat,
      resting ? MAX_HEAVY_RESTING_INSTANCES : MAX_HEAVY_ACTIVE_INSTANCES, name, false, resting ? 0 : 6,
    );
    this.heavyFlyingBallMesh = heavyBall(mats.heavyFlyingMat, 'ProjectileHeavy42mmFlyingBalls', false);
    this.heavyRestingBallMesh = heavyBall(mats.heavyRestingMat, 'ProjectileHeavy42mmRestingBalls', true);
    this.luminousFlyingBallMesh = heavyBall(mats.luminousFlyingMat, 'ProjectileLuminous42mmFlyingBalls', false);
    this.luminousRestingBallMesh = heavyBall(mats.luminousRestingMat, 'ProjectileLuminous42mmRestingBalls', true);
    this.smallFloor = new RestingProjectileBuffer(this.restingBallMesh);
    this.whiteFloor = new RestingProjectileBuffer(this.heavyRestingBallMesh);
    this.luminousFloor = new RestingProjectileBuffer(this.luminousRestingBallMesh);
    this.group.add(
      this.restingBallMesh,
      this.heavyRestingBallMesh,
      this.flyingBallMesh,
      this.heavyFlyingBallMesh,
      this.streakMesh,
      this.heavyStreakMesh,
      this.luminousFlyingBallMesh,
      this.luminousRestingBallMesh,
    );
    this.scene.add(this.group);

    for (let i = 0; i < PREWARMED_POOL; i++) {
      this.freePool.push(this.emptyRecord());
    }
  }

  get activeFlyingCount(): number {
    return this.prevFlyingCount;
  }

  get activeStreakCount(): number {
    return this.prevStreakCount;
  }

  get activeRestingCount(): number {
    return this.smallFloor.visibleCount;
  }

  get activeHeavyFlyingCount(): number {
    return this.prevHeavyFlyingCount + this.prevLuminousFlyingCount;
  }

  get activeHeavyStreakCount(): number {
    return this.prevHeavyStreakCount;
  }

  get activeHeavyRestingCount(): number {
    return this.whiteFloor.visibleCount + this.luminousFloor.visibleCount;
  }

  getPoolStats(): { activeCount: number; pooledCount: number; allocatedRecords: number } {
    return {
      activeCount: this.activeRecords.length,
      pooledCount: this.freePool.length,
      allocatedRecords: this.allocatedRecordCount,
    };
  }

  private emptyRecord(): TrackedProjectile {
    this.allocatedRecordCount++;
    return {
      id: -1,
      lastSeenFrame: 0,
      ageSec: 0,
      glow: RESTING_EMISSIVE_PEAK,
      spawnX: 0,
      spawnY: 0,
      spawnZ: 0,
      prevX: 0,
      prevY: 0,
      prevZ: 0,
      prevDirX: 0,
      prevDirY: 1,
      prevDirZ: 0,
      hasPrevDir: false,
    };
  }

  private acquireRecord(id: number): TrackedProjectile {
    const rec = this.freePool.length > 0 ? this.freePool.pop()! : this.emptyRecord();
    rec.id = id;
    rec.ageSec = 0;
    rec.hasPrevDir = false;
    this.trackedById.set(id, rec);
    this.activeRecords.push(rec);
    return rec;
  }

  private restHeavy(luminous: boolean, radius: number): void {
    if (this.whiteFloor.written + this.luminousFloor.written >= MAX_HEAVY_RESTING_INSTANCES) return;
    (luminous ? this.luminousFloor : this.whiteFloor).append(_pos, radius);
  }

  update(projectiles: readonly RenderProjectileState[], cameraPosThree: THREE.Vector3, timestampMs: number): void {
    const dtSec =
      this.lastTimestampMs < 0
        ? SHUTTER_DT_SEC
        : timestampMs >= this.lastTimestampMs
          ? Math.min(0.1, (timestampMs - this.lastTimestampMs) * 0.001)
          : 0;
    this.lastTimestampMs = timestampMs;
    const frameId = ++this.frameCounter;
    const settleAlpha = dtSec > 0 ? 1 - Math.exp(-dtSec * GLOW_SETTLE_RATE) : 0;

    let flyingCount = 0;
    let streakCount = 0;
    let heavyFlyingCount = 0;
    let heavyStreakCount = 0;
    let luminousFlyingCount = 0;

    for (let i = 0; i < projectiles.length; i++) {
      const p = projectiles[i];
      mujocoPosToThree(p.position, _pos);
      const is42 = isHeavy42mmProjectile(p);
      const baseRadius = is42 ? RADIUS_42MM_M : RADIUS_17MM_M;
      let rec = this.trackedById.get(p.id);
      if (p.isResting && (is42 || !rec || rec.glow <= RESTING_EMISSIVE_PEAK + 0.08)) {
        const radius = computeAdaptiveBallRadius(baseRadius, _pos.distanceTo(cameraPosThree), true);
        if (is42) this.restHeavy(p.luminous, radius);
        else this.smallFloor.append(_pos, radius);
        continue;
      }
      mujocoDirToThree(p.velocity, _vel);
      const speed = p.isResting ? 0 : _vel.length();
      const isEffectivelyResting = p.isResting || speed < RESTING_SPEED_THRESHOLD_MPS;
      if (speed > 1e-6) _dir.copy(_vel).multiplyScalar(1 / speed);
      else _dir.set(0, 1, 0);

      let frameTravelM = 0;
      if (!rec) {
        rec = this.acquireRecord(p.id);
        rec.glow = isEffectivelyResting ? RESTING_EMISSIVE_PEAK : FLYING_EMISSIVE_PEAK_17MM;
        if (!isEffectivelyResting && speed > STREAK_MIN_SPEED_MPS) {
          const stepDt = dtSec > 1e-4 ? Math.min(dtSec, SHUTTER_DT_SEC) : SHUTTER_DT_SEC;
          const rawBirthTravel = THREE.MathUtils.clamp(speed * stepDt, STREAK_MIN_LENGTH_M, STREAK_MAX_LENGTH_M);
          const birthTravel = clampNearCameraTailLength(rawBirthTravel, _pos, _dir, cameraPosThree);
          rec.spawnX = _pos.x - _dir.x * birthTravel;
          rec.spawnY = _pos.y - _dir.y * birthTravel;
          rec.spawnZ = _pos.z - _dir.z * birthTravel;
        } else {
          rec.spawnX = _pos.x;
          rec.spawnY = _pos.y;
          rec.spawnZ = _pos.z;
        }
        rec.prevX = _pos.x;
        rec.prevY = _pos.y;
        rec.prevZ = _pos.z;
      } else {
        rec.ageSec += dtSec;
        frameTravelM = Math.hypot(_pos.x - rec.prevX, _pos.y - rec.prevY, _pos.z - rec.prevZ);
        if (
          rec.hasPrevDir &&
          speed > STREAK_MIN_SPEED_MPS &&
          rec.prevDirX * _dir.x + rec.prevDirY * _dir.y + rec.prevDirZ * _dir.z < BOUNCE_DOT_THRESHOLD
        ) {
          rec.spawnX = rec.prevX;
          rec.spawnY = rec.prevY;
          rec.spawnZ = rec.prevZ;
        }
      }

      rec.lastSeenFrame = frameId;

      if (is42) {
        const ballRadius = computeAdaptiveBallRadius(baseRadius, _pos.distanceTo(cameraPosThree), isEffectivelyResting);
        _quat.identity();
        _scale.set(ballRadius, ballRadius, ballRadius);
        _mat.compose(_pos, _quat, _scale);

        if (isEffectivelyResting) {
          this.restHeavy(p.luminous, ballRadius);
        } else if (heavyFlyingCount + luminousFlyingCount < MAX_HEAVY_ACTIVE_INSTANCES) {
          if (p.luminous) this.luminousFlyingBallMesh.setMatrixAt(luminousFlyingCount++, _mat);
          else this.heavyFlyingBallMesh.setMatrixAt(heavyFlyingCount++, _mat);
        }

        if (!p.isResting && speed > STREAK_MIN_SPEED_MPS && heavyStreakCount < MAX_HEAVY_ACTIVE_INSTANCES) {
          const fwd = (_pos.x - rec.spawnX) * _dir.x + (_pos.y - rec.spawnY) * _dir.y + (_pos.z - rec.spawnZ) * _dir.z;
          const rawLen = computeStreakLengthM(speed, frameTravelM, fwd);
          const streakLen = clampNearCameraTailLength(rawLen, _pos, _dir, cameraPosThree);
          if (streakLen > 1e-4) {
            const streakRadius = ballRadius * HEAVY_42MM_STREAK_RADIUS_SCALE;
            _quat.setFromUnitVectors(_up, _dir);
            _scale.set(streakRadius, streakLen, streakRadius);
            _mat.compose(_pos, _quat, _scale);
            this.heavyStreakMesh.setMatrixAt(heavyStreakCount, _mat);
            const speedBlend = THREE.MathUtils.smoothstep(speed, STREAK_MIN_SPEED_MPS, STREAK_MIN_SPEED_MPS + 3.5);
            const chroma = p.luminous ? LUMINOUS_42MM_CHROMA_RGB : HEAVY_42MM_TRAIL_CHROMA_RGB;
            const peak = p.luminous ? LUMINOUS_42MM_EMISSIVE_PEAK : STREAK_EMISSIVE_PEAK_42MM;
            _color.setRGB(chroma[0], chroma[1], chroma[2]).multiplyScalar(peak * THREE.MathUtils.lerp(0.55, 1.0, speedBlend));
            this.heavyStreakMesh.setColorAt(heavyStreakCount++, _color);
          }
        }
      } else {
        const charge = computePhosphorCharge(rec.ageSec);
        let targetGlow = RESTING_EMISSIVE_PEAK;
        if (!isEffectivelyResting) {
          const sT = THREE.MathUtils.clamp(
            (speed - RESTING_SPEED_THRESHOLD_MPS) / (STREAK_MIN_SPEED_MPS - RESTING_SPEED_THRESHOLD_MPS),
            0,
            1,
          );
          targetGlow =
            RESTING_EMISSIVE_PEAK +
            (FLYING_EMISSIVE_PEAK_17MM * charge - RESTING_EMISSIVE_PEAK) * (sT * sT * (3 - 2 * sT));
        }
        rec.glow += (targetGlow - rec.glow) * settleAlpha;

        const useRestingMesh = isEffectivelyResting && rec.glow <= RESTING_EMISSIVE_PEAK + 0.08;
        const ballRadius = computeAdaptiveBallRadius(baseRadius, _pos.distanceTo(cameraPosThree), useRestingMesh);
        _quat.identity();
        _scale.set(ballRadius, ballRadius, ballRadius);
        _mat.compose(_pos, _quat, _scale);

        if (useRestingMesh) {
          this.smallFloor.append(_pos, ballRadius);
        } else if (flyingCount < MAX_ACTIVE_INSTANCES) {
          this.flyingBallMesh.setMatrixAt(flyingCount, _mat);
          _color.setRGB(
            PHOSPHOR_CHROMA_RGB[0] * rec.glow,
            PHOSPHOR_CHROMA_RGB[1] * rec.glow,
            PHOSPHOR_CHROMA_RGB[2] * rec.glow,
          );
          this.flyingBallMesh.setColorAt(flyingCount++, _color);
        }

        if (!p.isResting && speed > STREAK_MIN_SPEED_MPS && streakCount < MAX_ACTIVE_INSTANCES) {
          const fwd = (_pos.x - rec.spawnX) * _dir.x + (_pos.y - rec.spawnY) * _dir.y + (_pos.z - rec.spawnZ) * _dir.z;
          const rawLen = computeStreakLengthM(speed, frameTravelM, fwd);
          const streakLen = clampNearCameraTailLength(rawLen, _pos, _dir, cameraPosThree);
          if (streakLen > 1e-4) {
            _quat.setFromUnitVectors(_up, _dir);
            _scale.set(ballRadius, streakLen, ballRadius);
            _mat.compose(_pos, _quat, _scale);
            this.streakMesh.setMatrixAt(streakCount, _mat);
            const speedBlend = THREE.MathUtils.smoothstep(speed, STREAK_MIN_SPEED_MPS, STREAK_MIN_SPEED_MPS + 1.5);
            const streakPeak = STREAK_EMISSIVE_PEAK_17MM * charge * THREE.MathUtils.lerp(0.6, 1.0, speedBlend);
            _color.setRGB(
              PHOSPHOR_CHROMA_RGB[0] * streakPeak,
              PHOSPHOR_CHROMA_RGB[1] * streakPeak,
              PHOSPHOR_CHROMA_RGB[2] * streakPeak,
            );
            this.streakMesh.setColorAt(streakCount++, _color);
          }
        }
      }

      rec.prevX = _pos.x;
      rec.prevY = _pos.y;
      rec.prevZ = _pos.z;
      if (speed > STREAK_MIN_SPEED_MPS) {
        rec.prevDirX = _dir.x;
        rec.prevDirY = _dir.y;
        rec.prevDirZ = _dir.z;
        rec.hasPrevDir = true;
      }
    }

    for (let i = this.activeRecords.length - 1; i >= 0; i--) {
      const rec = this.activeRecords[i];
      if (rec.lastSeenFrame !== frameId) {
        this.trackedById.delete(rec.id);
        this.activeRecords[i] = this.activeRecords[this.activeRecords.length - 1];
        this.activeRecords.pop();
        this.freePool.push(rec);
      }
    }

    this.prevFlyingCount = flushMesh(this.flyingBallMesh, flyingCount, this.prevFlyingCount);
    this.smallFloor.flush();
    this.prevStreakCount = flushMesh(this.streakMesh, streakCount, this.prevStreakCount);
    this.prevHeavyFlyingCount = flushMesh(this.heavyFlyingBallMesh, heavyFlyingCount, this.prevHeavyFlyingCount);
    this.whiteFloor.flush();
    this.prevLuminousFlyingCount = flushMesh(this.luminousFlyingBallMesh, luminousFlyingCount, this.prevLuminousFlyingCount);
    this.luminousFloor.flush();
    this.prevHeavyStreakCount = flushMesh(this.heavyStreakMesh, heavyStreakCount, this.prevHeavyStreakCount);
  }

  reset(): void {
    for (const record of this.activeRecords) this.freePool.push(record);
    this.activeRecords.length = 0;
    this.trackedById.clear();
    resetInstancedMesh(this.flyingBallMesh, MAX_ACTIVE_INSTANCES);
    this.smallFloor.reset();
    resetInstancedMesh(this.streakMesh, MAX_ACTIVE_INSTANCES);
    resetInstancedMesh(this.heavyFlyingBallMesh, MAX_HEAVY_ACTIVE_INSTANCES);
    this.whiteFloor.reset();
    resetInstancedMesh(this.heavyStreakMesh, MAX_HEAVY_ACTIVE_INSTANCES);
    resetInstancedMesh(this.luminousFlyingBallMesh, MAX_HEAVY_ACTIVE_INSTANCES);
    this.luminousFloor.reset();
    this.prevFlyingCount = 0;
    this.prevStreakCount = 0;
    this.prevHeavyFlyingCount = 0;
    this.prevHeavyStreakCount = 0;
    this.prevLuminousFlyingCount = 0;
    this.lastTimestampMs = -1;
  }

  dispose(): void {
    this.reset();
    this.scene.remove(this.group);
    for (const texture of this.textures) texture.dispose();
    for (const mesh of this.group.children) {
      if (!(mesh instanceof THREE.InstancedMesh)) continue;
      mesh.dispose();
      mesh.geometry.dispose();
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) m.dispose();
    }
  }
}

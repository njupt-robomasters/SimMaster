import * as THREE from 'three';
import { RESTING_PROJECTILE_BUDGET, type CameraImagingPreset, type RenderProjectileState } from '@/contracts';
import { MAX_SHUTTER_SEC, ProjectileExposure, shutterSeconds } from './ProjectileExposure';
import { RestingProjectileBuffer } from './RestingProjectileBuffer';
import { mujocoDirToThree, mujocoPosToThree } from './CoordinateTransform';
import {
  buildCapsuleStreakGeometry, createProjectileMaterials, makeInstancedMesh, HIDDEN_INSTANCE_MATRIX,
  setProjectileDrawCount, type ProjectileMesh,
  FLYING_EMISSIVE_PEAK_17MM, RESTING_EMISSIVE_PEAK, PHOSPHOR_CHROMA_RGB,
  WHITE_TRAIL_PEAK, HEAVY_42MM_STREAK_RADIUS_SCALE,
  HEAVY_42MM_TRAIL_CHROMA_RGB, LUMINOUS_42MM_CHROMA_RGB, LUMINOUS_42MM_LANDING_PEAK,
} from './ProjectileAppearance';

export const RADIUS_17MM_M = 0.0085;
/** Official 42mm Heavy (`重装`) dimpled golf-ball TPE sphere: 42.5 ± 0.5 mm diameter -> 0.02125 m radius. */
export const RADIUS_42MM_M = 0.02125;
export const STREAK_MIN_SPEED_MPS = 1.5;
export const RESTING_SPEED_THRESHOLD_MPS = 0.25;
const INITIAL_FRAME_DT_SEC = 1 / 60;

// Strictly <= 768 instances per InstancedMesh (768 * 64B = 49,152B << 65,536B WebGPU uniform buffer limit).
export const MAX_ACTIVE_INSTANCES = 512;
export const MAX_RESTING_INSTANCES = RESTING_PROJECTILE_BUDGET[17];
export const MAX_HEAVY_ACTIVE_INSTANCES = 128;
export const MAX_HEAVY_RESTING_INSTANCES = RESTING_PROJECTILE_BUDGET[42];

const PREWARMED_POOL = 256;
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

/** Reliably identifies 42mm Heavy (`重装`) projectiles across airborne & resting states. */
export function isHeavy42mmProjectile(p: RenderProjectileState): boolean {
  return p.caliberMm === 42;
}

/** Two-exponential UV phosphor decay matching native render (`projectiles.hlsl:37`). */
export function computePhosphorCharge(ageSec: number): number {
  const safeAge = Math.max(0, ageSec);
  return 0.7 * Math.pow(2, -safeAge / 0.9) + 0.3 * Math.pow(2, -safeAge / 3.5);
}

/** Distance-adaptive ball radius keeping distant Broadcast pellets readable without cartoon bloat.
 * Quantizes resting pellet distance to 1 m steps so camera movement does not dirty all 1024 resting
 * instances on every frame. */
export function computeAdaptiveBallRadius(baseRadius: number, distanceM: number, isResting: boolean): number {
  if (!Number.isFinite(distanceM) || distanceM <= 2.5) return baseRadius;
  const effectiveDist = isResting ? Math.floor(distanceM) : distanceM;
  if (effectiveDist <= 2.5) return baseRadius;
  const maxFactor = isResting ? 1.55 : baseRadius < 0.015 ? 2.5 : 1.75;
  const growthPerM = isResting ? 0.00055 : 0.00115;
  return Math.min(baseRadius * maxFactor, baseRadius + (effectiveDist - 2.5) * growthPerM);
}

function markActiveRows(attribute: THREE.InstancedBufferAttribute, count: number): void {
  // Every visible row is rewritten. Skipped frames need no pending tail beyond this draw.
  const components = count * attribute.itemSize;
  const range = attribute.updateRanges[0];
  if (range) range.count = components;
  else attribute.addUpdateRange(0, components);
  attribute.needsUpdate = true;
}

function flushMesh(mesh: ProjectileMesh, count: number): void {
  for (let i = count; i < mesh.geometry.instanceCount; i++) {
    mesh.setMatrixAt(i, HIDDEN_INSTANCE_MATRIX);
  }
  setProjectileDrawCount(mesh, count);
  if (count > 0) {
    markActiveRows(mesh.instanceMatrix, count);
    if (mesh.instanceColor) markActiveRows(mesh.instanceColor, count);
    const uv = mesh.geometry.getAttribute('uv1');
    if (uv instanceof THREE.InstancedBufferAttribute) markActiveRows(uv, count);
  }
}

/**
 * Zero-allocation instanced 17mm & 42mm Heavy (`重装`) projectile renderer:
 * - 17mm: UV-charged mint-cyan phosphor glow, uniform-width
 *   rounded-end motion-blur capsule streaks (`NormalBlending`), and sub-bloom pale TPU resting pellets
 * - 42.5 mm dimpled TPE: translucent phosphor (RMUC) or white (RMUL), selected per shot.
 * - All InstancedMeshes maintain fixed UBO-safe capacity (`<= 768`) before first render for WebGPU parity
 * - Electric friction-wheel launchers have zero muzzle flash
 */
export class ProjectileTrailRenderer {
  readonly group = new THREE.Group();
  readonly flyingBallMesh: ProjectileMesh;
  readonly restingBallMesh: ProjectileMesh;
  readonly streakMesh: ProjectileMesh;
  readonly heavyFlyingBallMesh: ProjectileMesh;
  readonly heavyRestingBallMesh: ProjectileMesh;
  readonly heavyStreakMesh: ProjectileMesh;
  readonly luminousFlyingBallMesh: ProjectileMesh;
  readonly luminousRestingBallMesh: ProjectileMesh;

  private readonly scene: THREE.Scene;
  private readonly textures: THREE.DataTexture[];
  private readonly trackedById = new Map<number, TrackedProjectile>();
  private readonly activeRecords: TrackedProjectile[] = [];
  private readonly freePool: TrackedProjectile[] = [];
  private allocatedRecordCount = 0;
  private frameCounter = 0;
  private lastTimestampMs = -1;
  private readonly smallTrails: ProjectileExposure;
  private readonly heavyTrails: ProjectileExposure;
  private readonly smallFloor: RestingProjectileBuffer;
  private readonly whiteFloor: RestingProjectileBuffer;
  private readonly luminousFloor: RestingProjectileBuffer;
  private readonly floorGlow = new THREE.InstancedBufferAttribute(new Float32Array(MAX_HEAVY_RESTING_INSTANCES * 2), 2);

  constructor(scene: THREE.Scene) {
    this.scene = scene;
    this.group.name = 'ProjectilesRoot';
    const mats = createProjectileMaterials();
    this.textures = mats.textures;
    this.flyingBallMesh = makeInstancedMesh(
      new THREE.SphereGeometry(1, 24, 16), mats.flyingMat, MAX_ACTIVE_INSTANCES, 'ProjectileFlyingBalls', true, 7,
    );
    this.restingBallMesh = makeInstancedMesh(
      new THREE.SphereGeometry(1, 10, 8), mats.restingMat, MAX_RESTING_INSTANCES, 'ProjectileRestingBalls', false, 0,
    );
    this.streakMesh = makeInstancedMesh(
      buildCapsuleStreakGeometry(), mats.streakMat, MAX_ACTIVE_INSTANCES, 'ProjectileMotionStreaks', true, 8,
    );
    this.heavyStreakMesh = makeInstancedMesh(
      buildCapsuleStreakGeometry(), mats.heavyStreakMat, MAX_HEAVY_ACTIVE_INSTANCES, 'ProjectileHeavy42mmMotionStreaks', true, 7,
    );
    const heavyBall = (mat: THREE.Material, name: string, resting: boolean) => makeInstancedMesh(
      new THREE.SphereGeometry(1, resting ? 16 : 32, resting ? 10 : 20), mat,
      resting ? MAX_HEAVY_RESTING_INSTANCES : MAX_HEAVY_ACTIVE_INSTANCES, name, false, resting ? 0 : 6,
    );
    this.heavyFlyingBallMesh = heavyBall(mats.heavyFlyingMat, 'ProjectileHeavy42mmFlyingBalls', false);
    this.heavyRestingBallMesh = heavyBall(mats.heavyRestingMat, 'ProjectileHeavy42mmRestingBalls', true);
    this.luminousFlyingBallMesh = heavyBall(mats.luminousFlyingMat, 'ProjectileLuminous42mmFlyingBalls', false);
    this.luminousRestingBallMesh = heavyBall(mats.luminousRestingMat, 'ProjectileLuminous42mmRestingBalls', true);
    this.smallTrails = new ProjectileExposure(this.streakMesh);
    this.heavyTrails = new ProjectileExposure(this.heavyStreakMesh);
    this.smallFloor = new RestingProjectileBuffer(this.restingBallMesh);
    this.whiteFloor = new RestingProjectileBuffer(this.heavyRestingBallMesh);
    this.luminousFloor = new RestingProjectileBuffer(this.luminousRestingBallMesh);
    this.luminousRestingBallMesh.geometry.setAttribute('uv1', this.floorGlow.setUsage(THREE.DynamicDrawUsage));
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
    return this.flyingBallMesh.geometry.instanceCount;
  }

  get activeStreakCount(): number {
    return this.streakMesh.geometry.instanceCount;
  }

  get activeRestingCount(): number {
    return this.smallFloor.visibleCount;
  }

  get activeHeavyFlyingCount(): number {
    return this.heavyFlyingBallMesh.geometry.instanceCount + this.luminousFlyingBallMesh.geometry.instanceCount;
  }

  get activeHeavyStreakCount(): number {
    return this.heavyStreakMesh.geometry.instanceCount;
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
    this.trackedById.set(id, rec);
    this.activeRecords.push(rec);
    return rec;
  }

  private restHeavy(luminous: boolean, radius: number, glow = RESTING_EMISSIVE_PEAK): void {
    if (this.whiteFloor.written + this.luminousFloor.written >= MAX_HEAVY_RESTING_INSTANCES) return;
    if (luminous) {
      const slot = this.luminousFloor.written;
      const fraction = (glow - RESTING_EMISSIVE_PEAK) / (LUMINOUS_42MM_LANDING_PEAK - RESTING_EMISSIVE_PEAK);
      const u = Math.fround(.25 + .5 * fraction);
      if (this.floorGlow.getX(slot) !== u) {
        this.floorGlow.setXY(slot, u, .5);
        this.floorGlow.needsUpdate = true;
      }
    }
    (luminous ? this.luminousFloor : this.whiteFloor).append(_pos, radius);
  }

  // IndustrialCameraStreamer re-exposes the same segment with a physical shutter only.
  exposeTrails(eye: THREE.Vector3, imaging?: CameraImagingPreset, camera?: THREE.PerspectiveCamera, display = false): void {
    const shutter = shutterSeconds(imaging);
    flushMesh(this.streakMesh, this.smallTrails.expose(eye, shutter, display, camera));
    flushMesh(this.heavyStreakMesh, this.heavyTrails.expose(eye, shutter, display, camera));
  }

  update(
    projectiles: readonly RenderProjectileState[], cameraPosThree: THREE.Vector3, timestampMs: number,
    imaging?: CameraImagingPreset, camera?: THREE.PerspectiveCamera,
  ): void {
    const dtSec =
      this.lastTimestampMs < 0
        ? INITIAL_FRAME_DT_SEC
        : timestampMs >= this.lastTimestampMs
          ? Math.min(0.1, (timestampMs - this.lastTimestampMs) * 0.001)
          : 0;
    this.lastTimestampMs = timestampMs;
    const frameId = ++this.frameCounter;
    const settleAlpha = dtSec > 0 ? 1 - Math.exp(-dtSec * GLOW_SETTLE_RATE) : 0;

    let flyingCount = 0;
    this.smallTrails.count = 0;
    let heavyFlyingCount = 0;
    this.heavyTrails.count = 0;
    let luminousFlyingCount = 0;

    for (let i = 0; i < projectiles.length; i++) {
      const p = projectiles[i];
      mujocoPosToThree(p.position, _pos);
      const is42 = isHeavy42mmProjectile(p);
      const baseRadius = is42 ? RADIUS_42MM_M : RADIUS_17MM_M;
      let rec = this.trackedById.get(p.id);
      if (p.isResting && (!p.luminous || !rec || rec.glow <= RESTING_EMISSIVE_PEAK + 0.08)) {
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

      if (!rec || p.ageSeconds === 0) {
        rec ??= this.acquireRecord(p.id);
        rec.ageSec = 0;
        rec.hasPrevDir = false;
        rec.glow = isEffectivelyResting ? RESTING_EMISSIVE_PEAK
          : is42 ? LUMINOUS_42MM_LANDING_PEAK : FLYING_EMISSIVE_PEAK_17MM;
        if (p.ageSeconds > 0 && !isEffectivelyResting && speed > STREAK_MIN_SPEED_MPS) {
          // A first sighting after a dropped frame may already be in flight.
          const birthTravel = speed * Math.min(p.ageSeconds, MAX_SHUTTER_SEC);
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
          rec.glow += (RESTING_EMISSIVE_PEAK - rec.glow) * settleAlpha;
          this.restHeavy(p.luminous, ballRadius, rec.glow);
        } else if (heavyFlyingCount + luminousFlyingCount < MAX_HEAVY_ACTIVE_INSTANCES) {
          if (p.luminous) {
            rec.glow = LUMINOUS_42MM_LANDING_PEAK;
            this.luminousFlyingBallMesh.setMatrixAt(luminousFlyingCount++, _mat);
          } else this.heavyFlyingBallMesh.setMatrixAt(heavyFlyingCount++, _mat);
        }

        if (!p.isResting && speed > STREAK_MIN_SPEED_MPS) {
          const fwd = (_pos.x - rec.spawnX) * _dir.x + (_pos.y - rec.spawnY) * _dir.y + (_pos.z - rec.spawnZ) * _dir.z;
          const speedBlend = THREE.MathUtils.smoothstep(speed, STREAK_MIN_SPEED_MPS, STREAK_MIN_SPEED_MPS + 3.5);
          const chroma = p.luminous ? LUMINOUS_42MM_CHROMA_RGB : HEAVY_42MM_TRAIL_CHROMA_RGB;
          const peak = p.luminous ? computePhosphorCharge(rec.ageSec) : WHITE_TRAIL_PEAK;
          _color.setRGB(chroma[0], chroma[1], chroma[2]).multiplyScalar(peak * THREE.MathUtils.lerp(0.55, 1.0, speedBlend));
          const radius = p.luminous ? ballRadius : ballRadius * HEAVY_42MM_STREAK_RADIUS_SCALE;
          this.heavyTrails.append(_pos, _dir, _color, speed, fwd, radius, p.luminous);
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

        if (!p.isResting && speed > STREAK_MIN_SPEED_MPS) {
          const fwd = (_pos.x - rec.spawnX) * _dir.x + (_pos.y - rec.spawnY) * _dir.y + (_pos.z - rec.spawnZ) * _dir.z;
          const speedBlend = THREE.MathUtils.smoothstep(speed, STREAK_MIN_SPEED_MPS, STREAK_MIN_SPEED_MPS + 1.5);
          const streakPeak = charge * THREE.MathUtils.lerp(0.6, 1.0, speedBlend);
          _color.setRGB(
            PHOSPHOR_CHROMA_RGB[0] * streakPeak,
            PHOSPHOR_CHROMA_RGB[1] * streakPeak,
            PHOSPHOR_CHROMA_RGB[2] * streakPeak,
          );
          this.smallTrails.append(_pos, _dir, _color, speed, fwd, ballRadius, true);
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

    flushMesh(this.flyingBallMesh, flyingCount);
    this.smallFloor.flush();

    flushMesh(this.heavyFlyingBallMesh, heavyFlyingCount);
    this.whiteFloor.flush();
    flushMesh(this.luminousFlyingBallMesh, luminousFlyingCount);
    this.luminousFloor.flush();
    this.exposeTrails(cameraPosThree, imaging, camera, imaging?.ispProfile !== 'hikvision-low-exp');
  }

  reset(): void {
    for (const record of this.activeRecords) this.freePool.push(record);
    this.activeRecords.length = 0;
    this.trackedById.clear();
    flushMesh(this.flyingBallMesh, 0);
    this.smallFloor.reset();
    this.smallTrails.count = this.heavyTrails.count = 0;
    flushMesh(this.streakMesh, 0);
    flushMesh(this.heavyFlyingBallMesh, 0);
    this.whiteFloor.reset();
    flushMesh(this.heavyStreakMesh, 0);
    flushMesh(this.luminousFlyingBallMesh, 0);
    this.luminousFloor.reset();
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

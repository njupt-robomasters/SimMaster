import * as THREE from 'three';
import type { RenderProjectileState } from '@/contracts';
import { mujocoDirToThree, mujocoPosToThree } from './CoordinateTransform';

export const RADIUS_17MM_M = 0.0085;
export const RADIUS_42MM_M = 0.021;
export const STREAK_MIN_SPEED_MPS = 1.5;
export const RESTING_SPEED_THRESHOLD_MPS = 0.25;
export const SHUTTER_DT_SEC = 1 / 60;
export const STREAK_MIN_LENGTH_M = 0.035;
export const STREAK_MAX_LENGTH_M = 0.55;

// Calibrated to native SimRender (Vec{48, 310, 178} / 100) & real UV-charged RoboMaster 17mm phosphor:
// luminous mint-cyan / aqua-green (#6DFFC6 family) cleanly above LIVE_BLOOM_THRESHOLD (2.55) so
// flying bullets & streaks exhibit a crisp phosphor glow under LIVE exposure without clipping ACES to white.
export const PHOSPHOR_CHROMA_RGB = [48 / 310, 1.0, 178 / 310] as const;
export const FLYING_EMISSIVE_PEAK_17MM = 4.0;
export const FLYING_EMISSIVE_PEAK_42MM = 4.2;
export const STREAK_EMISSIVE_PEAK_17MM = 3.85;
export const STREAK_EMISSIVE_PEAK_42MM = 4.05;
export const RESTING_EMISSIVE_PEAK = 0.72;

// Strictly <= 768 instances per InstancedMesh (768 * 64B = 49,152B << 65,536B WebGPU uniform buffer limit).
export const MAX_ACTIVE_INSTANCES = 512;
export const MAX_RESTING_INSTANCES = 768;

const PREWARMED_POOL = 256;
export const CAMERA_NEAR_MARGIN_M = 0.055;
const CAMERA_AXIS_GUARD_RADIUS_SQ = 0.18 * 0.18;
const GLOW_SETTLE_RATE = 8.0;
const BOUNCE_DOT_THRESHOLD = 0.72;
const HIDDEN_INSTANCE_MATRIX = new THREE.Matrix4().compose(
  new THREE.Vector3(0, -1e6, 0),
  new THREE.Quaternion(),
  new THREE.Vector3(0, 0, 0),
);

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

/** Two-exponential UV phosphor decay matching native SimRender (`projectiles.hlsl:37`). */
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

/**
 * Uniform-diameter rounded-end capsule rod along `+Y` spanning `y = -1` (closed rounded tail cap)
 * to `y = 0` (flush with the equator of the leading projectile sphere).
 */
function buildCapsuleStreakGeometry(): THREE.BufferGeometry {
  const rings: ReadonlyArray<readonly [number, number, number]> = [
    [-1.0, 0.0, 0.0],
    [-0.985, 0.56, 0.03],
    [-0.955, 0.88, 0.08],
    [-0.91, 1.0, 0.14],
    [-0.5, 1.0, 0.55],
    [-0.04, 1.0, 0.96],
    [0.0, 1.0, 1.0],
  ];
  const segs = 10;
  const stride = segs + 1;
  const pos = new Float32Array(rings.length * stride * 3);
  const norm = new Float32Array(rings.length * stride * 3);
  const uv = new Float32Array(rings.length * stride * 2);
  const idx: number[] = [];

  for (let iy = 0, p = 0, u = 0; iy < rings.length; iy++) {
    const [y, r, v] = rings[iy];
    const isTailTip = iy === 0;
    for (let ix = 0; ix <= segs; ix++) {
      const uf = ix / segs;
      const th = uf * Math.PI * 2;
      const cx = Math.cos(th);
      const sz = Math.sin(th);
      pos[p] = cx * r;
      pos[p + 1] = y;
      pos[p + 2] = sz * r;
      norm[p] = isTailTip ? 0 : cx;
      norm[p + 1] = isTailTip ? -1 : 0;
      norm[p + 2] = isTailTip ? 0 : sz;
      p += 3;
      uv[u] = uf;
      uv[u + 1] = v;
      u += 2;
    }
  }

  for (let iy = 0; iy < rings.length - 1; iy++) {
    for (let ix = 0; ix < segs; ix++) {
      const a = iy * stride + ix;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      idx.push(a, c, d, a, d, b);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geo.setIndex(idx);
  return geo;
}

/**
 * Uniform luminous capsule plateau texture (linear RGBA, `NoColorSpace`):
 * soft feather only across the trailing 18% cap (`alpha 0 -> 0.86`), then a solid steady
 * luminous bar (`alpha 0.86 -> 1.0`) preserving exact mint-cyan phosphor hue from tail to head.
 */
function createStreakGradientTexture(): THREE.DataTexture {
  const height = 64;
  const data = new Uint8Array(height * 4);
  for (let iy = 0; iy < height; iy++) {
    const v = iy / (height - 1);
    const tailT = THREE.MathUtils.clamp(v / 0.18, 0, 1);
    const tailRamp = tailT * tailT * (3 - 2 * tailT);
    const alpha = v < 0.18 ? tailRamp * 0.86 : THREE.MathUtils.lerp(0.86, 1.0, (v - 0.18) / 0.82);
    const o = iy * 4;
    data[o] = Math.round(THREE.MathUtils.lerp(0.84, 1.0, v) * 255);
    data[o + 1] = Math.round(THREE.MathUtils.lerp(0.88, 1.0, v) * 255);
    data[o + 2] = Math.round(THREE.MathUtils.lerp(0.9, 1.0, v) * 255);
    data[o + 3] = Math.round(alpha * 255);
  }
  const tex = new THREE.DataTexture(data, 1, height, THREE.RGBAFormat);
  tex.colorSpace = THREE.NoColorSpace;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

function makeInstancedMesh(
  geo: THREE.BufferGeometry,
  mat: THREE.Material,
  maxCount: number,
  name: string,
  withColor: boolean,
  renderOrder: number,
): THREE.InstancedMesh {
  const mesh = new THREE.InstancedMesh(geo, mat, maxCount);
  mesh.name = name;
  // Keep mesh.count permanently fixed at maxCount so Three.js r175 WebGPU InstancedMeshNode
  // compiles a full UBO array<mat4x4<f32>, maxCount> instead of freezing at 1 on the first shot.
  mesh.count = maxCount;
  mesh.visible = false;
  mesh.frustumCulled = false;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  mesh.renderOrder = renderOrder;
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  for (let i = 0; i < maxCount; i++) {
    mesh.setMatrixAt(i, HIDDEN_INSTANCE_MATRIX);
  }
  mesh.instanceMatrix.needsUpdate = true;
  if (withColor) {
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(maxCount * 3), 3);
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor.needsUpdate = true;
  }
  return mesh;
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
 * Zero-allocation instanced 17mm/42mm UV-charged fluorescent projectile renderer:
 * - Authentic mint-cyan phosphor glow (`Vec{48, 310, 178}` chroma matching real RoboMaster UV pellets)
 * - Continuous uniform-diameter rounded-end motion-blur capsule streaks (`NormalBlending`, zero blowout)
 * - Sub-bloom resting floor pellets (`0.72 < 1.3875`) with natural pale TPU body + soft phosphor afterglow
 * - Electric friction-wheel launchers have zero muzzle flash
 */
export class ProjectileTrailRenderer {
  readonly group = new THREE.Group();
  readonly flyingBallMesh: THREE.InstancedMesh;
  readonly restingBallMesh: THREE.InstancedMesh;
  readonly streakMesh: THREE.InstancedMesh;

  private readonly scene: THREE.Scene;
  private readonly streakTex: THREE.DataTexture;
  private readonly trackedById = new Map<number, TrackedProjectile>();
  private readonly activeRecords: TrackedProjectile[] = [];
  private readonly freePool: TrackedProjectile[] = [];
  private allocatedRecordCount = 0;
  private frameCounter = 0;
  private lastTimestampMs = -1;
  private prevFlyingCount = 0;
  private prevStreakCount = 0;
  private prevRestingCount = 0;

  constructor(scene: THREE.Scene) {
    this.scene = scene;
    this.group.name = 'ProjectilesRoot';
    this.streakTex = createStreakGradientTexture();

    const flyingMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      toneMapped: true,
    });
    const restingMat = new THREE.MeshStandardMaterial({
      color: 0xc5cf7c,
      emissive: new THREE.Color(PHOSPHOR_CHROMA_RGB[0], PHOSPHOR_CHROMA_RGB[1], PHOSPHOR_CHROMA_RGB[2]),
      emissiveIntensity: RESTING_EMISSIVE_PEAK,
      roughness: 0.42,
      metalness: 0.0,
    });
    const streakMat = new THREE.MeshBasicMaterial({
      map: this.streakTex,
      color: 0xffffff,
      transparent: true,
      opacity: 0.92,
      blending: THREE.NormalBlending,
      depthWrite: false,
      side: THREE.FrontSide,
      toneMapped: true,
    });

    this.flyingBallMesh = makeInstancedMesh(
      new THREE.SphereGeometry(1, 10, 8),
      flyingMat,
      MAX_ACTIVE_INSTANCES,
      'ProjectileFlyingBalls',
      true,
      7,
    );
    this.restingBallMesh = makeInstancedMesh(
      new THREE.SphereGeometry(1, 8, 6),
      restingMat,
      MAX_RESTING_INSTANCES,
      'ProjectileRestingBalls',
      false,
      0,
    );
    this.streakMesh = makeInstancedMesh(
      buildCapsuleStreakGeometry(),
      streakMat,
      MAX_ACTIVE_INSTANCES,
      'ProjectileMotionStreaks',
      true,
      8,
    );
    this.group.add(this.restingBallMesh, this.flyingBallMesh, this.streakMesh);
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
    return this.prevRestingCount;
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
    let restingCount = 0;
    let streakCount = 0;

    for (let i = 0; i < projectiles.length; i++) {
      const p = projectiles[i];
      mujocoPosToThree(p.position, _pos);
      mujocoDirToThree(p.velocity, _vel);
      const speed = p.isResting ? 0 : _vel.length();
      const is42 = p.ammoType === '42mm';
      const baseRadius = is42 ? RADIUS_42MM_M : RADIUS_17MM_M;
      const isEffectivelyResting = p.isResting || speed < RESTING_SPEED_THRESHOLD_MPS;
      if (speed > 1e-6) _dir.copy(_vel).multiplyScalar(1 / speed);
      else _dir.set(0, 1, 0);

      let rec = this.trackedById.get(p.id);
      let frameTravelM = 0;
      if (!rec) {
        rec = this.acquireRecord(p.id);
        rec.glow = isEffectivelyResting
          ? RESTING_EMISSIVE_PEAK
          : is42
            ? FLYING_EMISSIVE_PEAK_42MM
            : FLYING_EMISSIVE_PEAK_17MM;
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
      const charge = computePhosphorCharge(rec.ageSec);
      const peakBase = is42 ? FLYING_EMISSIVE_PEAK_42MM : FLYING_EMISSIVE_PEAK_17MM;
      let targetGlow = RESTING_EMISSIVE_PEAK;
      if (!isEffectivelyResting) {
        const sT = THREE.MathUtils.clamp(
          (speed - RESTING_SPEED_THRESHOLD_MPS) / (STREAK_MIN_SPEED_MPS - RESTING_SPEED_THRESHOLD_MPS),
          0,
          1,
        );
        targetGlow =
          RESTING_EMISSIVE_PEAK + (peakBase * charge - RESTING_EMISSIVE_PEAK) * (sT * sT * (3 - 2 * sT));
      }
      rec.glow += (targetGlow - rec.glow) * settleAlpha;

      const useRestingMesh = isEffectivelyResting && rec.glow <= RESTING_EMISSIVE_PEAK + 0.08;
      const ballRadius = computeAdaptiveBallRadius(baseRadius, _pos.distanceTo(cameraPosThree), useRestingMesh);
      _quat.identity();
      _scale.set(ballRadius, ballRadius, ballRadius);
      _mat.compose(_pos, _quat, _scale);

      if (useRestingMesh) {
        if (restingCount < MAX_RESTING_INSTANCES) {
          this.restingBallMesh.setMatrixAt(restingCount++, _mat);
        }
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
          const streakPeak =
            (is42 ? STREAK_EMISSIVE_PEAK_42MM : STREAK_EMISSIVE_PEAK_17MM) *
            charge *
            THREE.MathUtils.lerp(0.6, 1.0, speedBlend);
          _color.setRGB(
            PHOSPHOR_CHROMA_RGB[0] * streakPeak,
            PHOSPHOR_CHROMA_RGB[1] * streakPeak,
            PHOSPHOR_CHROMA_RGB[2] * streakPeak,
          );
          this.streakMesh.setColorAt(streakCount++, _color);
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
    this.prevRestingCount = flushMesh(this.restingBallMesh, restingCount, this.prevRestingCount);
    this.prevStreakCount = flushMesh(this.streakMesh, streakCount, this.prevStreakCount);
  }

  reset(): void {
    for (let i = 0; i < this.activeRecords.length; i++) {
      this.freePool.push(this.activeRecords[i]);
    }
    this.activeRecords.length = 0;
    this.trackedById.clear();
    resetInstancedMesh(this.flyingBallMesh, MAX_ACTIVE_INSTANCES);
    resetInstancedMesh(this.restingBallMesh, MAX_RESTING_INSTANCES);
    resetInstancedMesh(this.streakMesh, MAX_ACTIVE_INSTANCES);
    this.prevFlyingCount = 0;
    this.prevRestingCount = 0;
    this.prevStreakCount = 0;
    this.lastTimestampMs = -1;
  }

  dispose(): void {
    this.reset();
    this.scene.remove(this.group);
    this.streakTex.dispose();
    for (const mesh of [this.flyingBallMesh, this.restingBallMesh, this.streakMesh]) {
      mesh.geometry.dispose();
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) m.dispose();
    }
  }
}

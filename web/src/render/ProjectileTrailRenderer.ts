import * as THREE from 'three';
import type { RenderProjectileState } from '@/contracts';
import { mujocoDirToThree, mujocoPosToThree } from './CoordinateTransform';

export const RADIUS_17MM_M = 0.0085, RADIUS_42MM_M = 0.021;
export const STREAK_MIN_SPEED_MPS = 1.5, RESTING_SPEED_THRESHOLD_MPS = 0.25;
export const SHUTTER_DT_SEC = 1 / 60, MUZZLE_FLASH_DURATION_SEC = 0.045;
export const STREAK_MIN_LENGTH_M = 0.06, STREAK_MAX_LENGTH_M = 0.55;
export const FLYING_EMISSIVE_PEAK_17MM = 7.8, FLYING_EMISSIVE_PEAK_42MM = 8.6;
export const RESTING_EMISSIVE_PEAK = 0.85;
export const STREAK_EMISSIVE_PEAK_17MM = 7.2, STREAK_EMISSIVE_PEAK_42MM = 8.0;

// Strictly <= 768 instances per InstancedMesh (768 * 64B = 49,152B << 65,536B WebGPU maxUniformBufferBindingSize!)
const MAX_ACTIVE = 512, MAX_RESTING = 768, MAX_FLASHES = 64, PREWARMED_POOL = 256;
const CAMERA_NEAR_MARGIN_M = 0.055, GLOW_SETTLE_RATE = 8.0, BOUNCE_DOT_THRESHOLD = 0.72;
// Linear UV-charged fluorescent chartreuse-green (#D2FF4C family -> electric green bloom halo under ACES)
const UV17_RGB = [0.48, 1.0, 0.18] as const;
const UV42_RGB = [0.62, 1.0, 0.14] as const;

interface TrackedProjectile {
  id: number; lastSeenFrame: number; ageSec: number; glow: number;
  spawnX: number; spawnY: number; spawnZ: number;
  prevX: number; prevY: number; prevZ: number;
  prevDirX: number; prevDirY: number; prevDirZ: number; hasPrevDir: boolean;
}
interface MuzzleFlashSlot {
  active: boolean; ageSec: number; durationSec: number; baseRadius: number;
  px: number; py: number; pz: number; dx: number; dy: number; dz: number;
}

const _pos = new THREE.Vector3(), _vel = new THREE.Vector3(), _dir = new THREE.Vector3();
const _quat = new THREE.Quaternion(), _scale = new THREE.Vector3(), _mat = new THREE.Matrix4();
const _color = new THREE.Color(), _up = new THREE.Vector3(0, 1, 0);

/** Distance-adaptive ball radius keeping distant Broadcast pellets readable without cartoon bloat. */
export function computeAdaptiveBallRadius(baseRadius: number, distanceM: number, isResting: boolean): number {
  if (!Number.isFinite(distanceM) || distanceM <= 2.5) return baseRadius;
  const maxFactor = isResting ? 1.55 : baseRadius < 0.015 ? 2.5 : 1.75;
  const growthPerM = isResting ? 0.00055 : 0.00115;
  return Math.min(baseRadius * maxFactor, baseRadius + (distanceM - 2.5) * growthPerM);
}

/** Clamped exposure streak length (`vel * shutterDt`, `[0.06m, 0.55m]`, never behind spawn muzzle). */
export function computeStreakLengthM(speedMps: number, frameTravelM: number, forwardTravelFromSpawnM: number): number {
  if (speedMps <= STREAK_MIN_SPEED_MPS || forwardTravelFromSpawnM <= 1e-4) return 0;
  const desired = THREE.MathUtils.clamp(Math.max(speedMps * SHUTTER_DT_SEC, frameTravelM * 0.95), STREAK_MIN_LENGTH_M, STREAK_MAX_LENGTH_M);
  return Math.min(desired, forwardTravelFromSpawnM);
}

/** Tapered capsule-rod along `+Y` spanning `y = -1` (tail) to `y = 0` (projectile head). */
function buildTaperedStreakGeometry(): THREE.BufferGeometry {
  const rings: ReadonlyArray<readonly [number, number, number]> = [
    [-1.0, 0.08, 0.0], [-0.86, 0.48, 0.14], [-0.5, 0.84, 0.5], [-0.08, 1.06, 0.92], [0.0, 0.78, 1.0],
  ];
  const segs = 8, stride = segs + 1;
  const pos = new Float32Array(rings.length * stride * 3);
  const norm = new Float32Array(rings.length * stride * 3);
  const uv = new Float32Array(rings.length * stride * 2);
  const idx: number[] = [];
  for (let iy = 0, p = 0, u = 0; iy < rings.length; iy++) {
    const [y, r, v] = rings[iy];
    for (let ix = 0; ix <= segs; ix++) {
      const uf = ix / segs, th = uf * Math.PI * 2, cx = Math.cos(th), sz = Math.sin(th);
      pos[p] = cx * r; pos[p + 1] = y; pos[p + 2] = sz * r;
      norm[p] = cx; norm[p + 1] = 0; norm[p + 2] = sz;
      p += 3; uv[u] = uf; uv[u + 1] = v; u += 2;
    }
  }
  for (let iy = 0; iy < rings.length - 1; iy++) {
    for (let ix = 0; ix < segs; ix++) {
      const a = iy * stride + ix, b = a + 1, c = a + stride, d = c + 1;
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
/** Head-to-tail linear RGBA gradient (fluorescent white-green core -> smooth lime fade). */
function createStreakGradientTexture(): THREE.DataTexture {
  const height = 64, data = new Uint8Array(height * 4);
  for (let iy = 0; iy < height; iy++) {
    const v = iy / (height - 1), core = Math.pow(v, 3.2), o = iy * 4;
    data[o] = Math.round(THREE.MathUtils.lerp(0.36, 0.96, core) * 255);
    data[o + 1] = Math.round(THREE.MathUtils.lerp(0.88, 1.0, Math.pow(v, 0.8)) * 255);
    data[o + 2] = Math.round(THREE.MathUtils.lerp(0.18, 0.84, core) * 255);
    data[o + 3] = Math.round(Math.pow(v, 1.45) * 255);
  }
  const tex = new THREE.DataTexture(data, 1, height, THREE.RGBAFormat);
  tex.colorSpace = THREE.NoColorSpace; tex.magFilter = THREE.LinearFilter; tex.minFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping; tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false; tex.needsUpdate = true;
  return tex;
}
function makeInstancedMesh(geo: THREE.BufferGeometry, mat: THREE.Material, maxCount: number, name: string, withColor: boolean, renderOrder: number): THREE.InstancedMesh {
  const mesh = new THREE.InstancedMesh(geo, mat, maxCount);
  mesh.name = name; mesh.count = 0; mesh.visible = false; mesh.frustumCulled = false;
  mesh.castShadow = false; mesh.receiveShadow = false; mesh.renderOrder = renderOrder;
  mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  if (withColor) {
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(maxCount * 3), 3);
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
  }
  return mesh;
}
function flushMesh(mesh: THREE.InstancedMesh, count: number): void {
  mesh.count = count;
  mesh.visible = count > 0;
  if (count > 0) { mesh.instanceMatrix.needsUpdate = true; if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true; }
}

/**
 * Zero-allocation instanced 17mm/42mm UV-charged fluorescent projectile renderer:
 * - HDR UV-charged fluorescent flying balls + sub-bloom (`0.85 < 1.85`) resting floor beads
 * - Velocity-aligned tapered luminous motion streaks clamped strictly at spawn muzzle / bounce vertex
 * - 45ms directional muzzle-flash pulse emitted on first appearance of each fired projectile ID
 */
export class ProjectileTrailRenderer {
  readonly group = new THREE.Group();
  readonly flyingBallMesh: THREE.InstancedMesh;
  readonly restingBallMesh: THREE.InstancedMesh;
  readonly streakMesh: THREE.InstancedMesh;
  readonly muzzleFlashMesh: THREE.InstancedMesh;

  private readonly scene: THREE.Scene;
  private readonly streakTex: THREE.DataTexture;
  private readonly trackedById = new Map<number, TrackedProjectile>();
  private readonly activeRecords: TrackedProjectile[] = [];
  private readonly freePool: TrackedProjectile[] = [];
  private readonly flashes: MuzzleFlashSlot[] = [];
  private allocatedRecordCount = 0;
  private frameCounter = 0;
  private lastTimestampMs = -1;
  private flashWriteCursor = 0;

  constructor(scene: THREE.Scene) {
    this.scene = scene;
    this.group.name = 'ProjectilesRoot';
    this.streakTex = createStreakGradientTexture();

    const flyingMat = new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: true });
    const restingMat = new THREE.MeshStandardMaterial({
      color: 0xc8eb7a, emissive: new THREE.Color(0.36, 0.96, 0.24),
      emissiveIntensity: RESTING_EMISSIVE_PEAK, roughness: 0.5, metalness: 0.0,
    });
    const streakMat = new THREE.MeshBasicMaterial({
      map: this.streakTex, color: 0xffffff, transparent: true, opacity: 0.92,
      blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.FrontSide, toneMapped: true,
    });
    const flashMat = new THREE.MeshBasicMaterial({
      color: 0xffffff, transparent: true, opacity: 0.85,
      blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: true,
    });

    this.flyingBallMesh = makeInstancedMesh(new THREE.SphereGeometry(1, 10, 8), flyingMat, MAX_ACTIVE, 'ProjectileFlyingBalls', true, 7);
    this.restingBallMesh = makeInstancedMesh(new THREE.SphereGeometry(1, 8, 6), restingMat, MAX_RESTING, 'ProjectileRestingBalls', false, 0);
    this.streakMesh = makeInstancedMesh(buildTaperedStreakGeometry(), streakMat, MAX_ACTIVE, 'ProjectileMotionStreaks', true, 8);
    this.muzzleFlashMesh = makeInstancedMesh(new THREE.SphereGeometry(1, 10, 8), flashMat, MAX_FLASHES, 'ProjectileMuzzleFlashes', true, 9);
    this.group.add(this.restingBallMesh, this.flyingBallMesh, this.streakMesh, this.muzzleFlashMesh);
    this.scene.add(this.group);

    for (let i = 0; i < PREWARMED_POOL; i++) this.freePool.push(this.emptyRecord());
    for (let i = 0; i < MAX_FLASHES; i++) {
      this.flashes.push({ active: false, ageSec: 0, durationSec: MUZZLE_FLASH_DURATION_SEC, baseRadius: 0.032, px: 0, py: 0, pz: 0, dx: 0, dy: 0, dz: -1 });
    }
  }

  getPoolStats(): { activeCount: number; pooledCount: number; allocatedRecords: number } {
    return { activeCount: this.activeRecords.length, pooledCount: this.freePool.length, allocatedRecords: this.allocatedRecordCount };
  }

  private emptyRecord(): TrackedProjectile {
    this.allocatedRecordCount++;
    return {
      id: -1, lastSeenFrame: 0, ageSec: 0, glow: RESTING_EMISSIVE_PEAK,
      spawnX: 0, spawnY: 0, spawnZ: 0, prevX: 0, prevY: 0, prevZ: 0,
      prevDirX: 0, prevDirY: 1, prevDirZ: 0, hasPrevDir: false,
    };
  }

  private acquireRecord(id: number): TrackedProjectile {
    const rec = this.freePool.length > 0 ? this.freePool.pop()! : this.emptyRecord();
    rec.id = id; rec.ageSec = 0; rec.hasPrevDir = false;
    this.trackedById.set(id, rec);
    this.activeRecords.push(rec);
    return rec;
  }

  private spawnMuzzleFlash(px: number, py: number, pz: number, dx: number, dy: number, dz: number, is42: boolean): void {
    let slot = this.flashes[this.flashWriteCursor];
    for (let i = 0; i < MAX_FLASHES; i++) {
      const idx = (this.flashWriteCursor + i) % MAX_FLASHES;
      if (!this.flashes[idx].active) { slot = this.flashes[idx]; this.flashWriteCursor = (idx + 1) % MAX_FLASHES; break; }
    }
    if (slot.active) this.flashWriteCursor = (this.flashWriteCursor + 1) % MAX_FLASHES;
    slot.active = true; slot.ageSec = 0; slot.durationSec = MUZZLE_FLASH_DURATION_SEC;
    slot.baseRadius = is42 ? 0.052 : 0.032;
    slot.px = px; slot.py = py; slot.pz = pz; slot.dx = dx; slot.dy = dy; slot.dz = dz;
  }

  update(projectiles: readonly RenderProjectileState[], cameraPosThree: THREE.Vector3, timestampMs: number): void {
    const dtSec = this.lastTimestampMs < 0
      ? SHUTTER_DT_SEC
      : timestampMs >= this.lastTimestampMs ? Math.min(0.1, (timestampMs - this.lastTimestampMs) * 0.001) : 0;
    this.lastTimestampMs = timestampMs;
    const frameId = ++this.frameCounter;
    const settleAlpha = dtSec > 0 ? 1 - Math.exp(-dtSec * GLOW_SETTLE_RATE) : 0;

    for (let i = 0; i < MAX_FLASHES; i++) {
      const fl = this.flashes[i];
      if (fl.active) { fl.ageSec += dtSec; if (fl.ageSec >= fl.durationSec) fl.active = false; }
    }

    let flyingCount = 0, restingCount = 0, streakCount = 0;
    for (let i = 0; i < projectiles.length; i++) {
      const p = projectiles[i];
      mujocoPosToThree(p.position, _pos);
      mujocoDirToThree(p.velocity, _vel);
      const speed = p.isResting ? 0 : _vel.length();
      const is42 = p.ammoType === '42mm';
      const baseRadius = is42 ? RADIUS_42MM_M : RADIUS_17MM_M;
      const isEffectivelyResting = p.isResting || speed < RESTING_SPEED_THRESHOLD_MPS;
      if (speed > 1e-6) _dir.copy(_vel).multiplyScalar(1 / speed); else _dir.set(0, 1, 0);

      let rec = this.trackedById.get(p.id);
      let frameTravelM = 0;
      if (!rec) {
        rec = this.acquireRecord(p.id);
        rec.glow = isEffectivelyResting ? RESTING_EMISSIVE_PEAK : (is42 ? FLYING_EMISSIVE_PEAK_42MM : FLYING_EMISSIVE_PEAK_17MM);
        if (!isEffectivelyResting && speed > STREAK_MIN_SPEED_MPS) {
          const stepDt = dtSec > 1e-4 ? Math.min(dtSec, SHUTTER_DT_SEC) : SHUTTER_DT_SEC;
          let birthTravel = THREE.MathUtils.clamp(speed * stepDt, STREAK_MIN_LENGTH_M, STREAK_MAX_LENGTH_M);
          const alongCam = (_pos.x - cameraPosThree.x) * _dir.x + (_pos.y - cameraPosThree.y) * _dir.y + (_pos.z - cameraPosThree.z) * _dir.z;
          if (alongCam > 0 && alongCam < birthTravel + CAMERA_NEAR_MARGIN_M) {
            birthTravel = Math.max(0, Math.min(birthTravel, alongCam - CAMERA_NEAR_MARGIN_M));
          }
          rec.spawnX = _pos.x - _dir.x * birthTravel; rec.spawnY = _pos.y - _dir.y * birthTravel; rec.spawnZ = _pos.z - _dir.z * birthTravel;
          this.spawnMuzzleFlash(rec.spawnX, rec.spawnY, rec.spawnZ, _dir.x, _dir.y, _dir.z, is42);
        } else {
          rec.spawnX = _pos.x; rec.spawnY = _pos.y; rec.spawnZ = _pos.z;
        }
        rec.prevX = _pos.x; rec.prevY = _pos.y; rec.prevZ = _pos.z;
      } else {
        rec.ageSec += dtSec;
        frameTravelM = Math.hypot(_pos.x - rec.prevX, _pos.y - rec.prevY, _pos.z - rec.prevZ);
        if (rec.hasPrevDir && speed > STREAK_MIN_SPEED_MPS &&
            rec.prevDirX * _dir.x + rec.prevDirY * _dir.y + rec.prevDirZ * _dir.z < BOUNCE_DOT_THRESHOLD) {
          rec.spawnX = rec.prevX; rec.spawnY = rec.prevY; rec.spawnZ = rec.prevZ;
        }
      }

      rec.lastSeenFrame = frameId;
      const charge = 0.72 * Math.exp(-rec.ageSec * 0.65) + 0.28 * Math.exp(-rec.ageSec * 0.2);
      const peakBase = is42 ? FLYING_EMISSIVE_PEAK_42MM : FLYING_EMISSIVE_PEAK_17MM;
      let targetGlow = RESTING_EMISSIVE_PEAK;
      if (!isEffectivelyResting) {
        const sT = THREE.MathUtils.clamp((speed - RESTING_SPEED_THRESHOLD_MPS) / (STREAK_MIN_SPEED_MPS - RESTING_SPEED_THRESHOLD_MPS), 0, 1);
        targetGlow = RESTING_EMISSIVE_PEAK + (peakBase * charge - RESTING_EMISSIVE_PEAK) * (sT * sT * (3 - 2 * sT));
      }
      rec.glow += (targetGlow - rec.glow) * settleAlpha;

      const useRestingMesh = isEffectivelyResting && rec.glow <= RESTING_EMISSIVE_PEAK + 0.08;
      const ballRadius = computeAdaptiveBallRadius(baseRadius, _pos.distanceTo(cameraPosThree), useRestingMesh);
      _quat.identity(); _scale.set(ballRadius, ballRadius, ballRadius); _mat.compose(_pos, _quat, _scale);

      if (useRestingMesh) {
        if (restingCount < MAX_RESTING) this.restingBallMesh.setMatrixAt(restingCount++, _mat);
      } else if (flyingCount < MAX_ACTIVE) {
        this.flyingBallMesh.setMatrixAt(flyingCount, _mat);
        const rgb = is42 ? UV42_RGB : UV17_RGB;
        _color.setRGB(rgb[0] * rec.glow, rgb[1] * rec.glow, rgb[2] * rec.glow);
        this.flyingBallMesh.setColorAt(flyingCount++, _color);
      }

      if (!p.isResting && speed > STREAK_MIN_SPEED_MPS && streakCount < MAX_ACTIVE) {
        const fwd = (_pos.x - rec.spawnX) * _dir.x + (_pos.y - rec.spawnY) * _dir.y + (_pos.z - rec.spawnZ) * _dir.z;
        const streakLen = computeStreakLengthM(speed, frameTravelM, fwd);
        if (streakLen > 1e-4) {
          _quat.setFromUnitVectors(_up, _dir);
          const sr = ballRadius * 1.12;
          _scale.set(sr, streakLen, sr); _mat.compose(_pos, _quat, _scale);
          this.streakMesh.setMatrixAt(streakCount, _mat);
          const sp = (is42 ? STREAK_EMISSIVE_PEAK_42MM : STREAK_EMISSIVE_PEAK_17MM) * charge * THREE.MathUtils.clamp((speed - STREAK_MIN_SPEED_MPS) / 10.0, 0.35, 1.0);
          _color.setRGB((is42 ? 0.58 : 0.46) * sp, sp, (is42 ? 0.2 : 0.26) * sp);
          this.streakMesh.setColorAt(streakCount++, _color);
        }
      }

      rec.prevX = _pos.x; rec.prevY = _pos.y; rec.prevZ = _pos.z;
      if (speed > STREAK_MIN_SPEED_MPS) { rec.prevDirX = _dir.x; rec.prevDirY = _dir.y; rec.prevDirZ = _dir.z; rec.hasPrevDir = true; }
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

    let flashCount = 0;
    for (let i = 0; i < MAX_FLASHES; i++) {
      const fl = this.flashes[i];
      if (!fl.active) continue;
      const t = fl.ageSec / fl.durationSec, r = fl.baseRadius * (0.65 + 0.75 * Math.sqrt(t));
      _pos.set(fl.px, fl.py, fl.pz); _dir.set(fl.dx, fl.dy, fl.dz);
      _quat.setFromUnitVectors(_up, _dir); _scale.set(r, r * 1.6, r); _mat.compose(_pos, _quat, _scale);
      this.muzzleFlashMesh.setMatrixAt(flashCount, _mat);
      const peak = Math.pow(1 - t, 1.7) * 9.0;
      _color.setRGB(0.74 * peak, peak, 0.58 * peak);
      this.muzzleFlashMesh.setColorAt(flashCount++, _color);
    }

    flushMesh(this.flyingBallMesh, flyingCount); flushMesh(this.restingBallMesh, restingCount);
    flushMesh(this.streakMesh, streakCount); flushMesh(this.muzzleFlashMesh, flashCount);
  }
  reset(): void {
    for (let i = 0; i < this.activeRecords.length; i++) this.freePool.push(this.activeRecords[i]);
    this.activeRecords.length = 0; this.trackedById.clear();
    for (let i = 0; i < MAX_FLASHES; i++) this.flashes[i].active = false;
    this.flyingBallMesh.count = 0; this.restingBallMesh.count = 0;
    this.streakMesh.count = 0; this.muzzleFlashMesh.count = 0;
    this.lastTimestampMs = -1;
  }
  dispose(): void {
    this.reset(); this.scene.remove(this.group); this.streakTex.dispose();
    for (const mesh of [this.flyingBallMesh, this.restingBallMesh, this.streakMesh, this.muzzleFlashMesh]) {
      mesh.geometry.dispose();
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) m.dispose();
    }
  }
}

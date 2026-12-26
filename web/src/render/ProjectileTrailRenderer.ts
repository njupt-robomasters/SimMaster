import * as THREE from 'three';
import type { RenderProjectileState } from '@/contracts';
import { mujocoDirToThree, mujocoPosToThree } from './CoordinateTransform';

export const RADIUS_17MM_M = 0.0085;
/** Official 42mm Heavy (`重装`) dimpled golf-ball TPE sphere: 42.5 ± 0.5 mm diameter -> 0.02125 m radius. */
export const RADIUS_42MM_M = 0.02125;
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
export const STREAK_EMISSIVE_PEAK_17MM = 3.85;
export const RESTING_EMISSIVE_PEAK = 0.72;

// Official 42mm Heavy (`重装`) white Shore 90HA golf-ball TPE visuals:
// Crisp matte-satin off-white body + restrained cool-silver kinetic wake strictly below bloom threshold
// (< 1.3875 soft-knee / 1.85 default / 2.55 LIVE) so heavy shots never glow neon green or blow out white.
export const HEAVY_42MM_ALBEDO_HEX = 0xf4f6f9;
export const HEAVY_42MM_EMISSIVE_HEX = 0xeef3f8;
export const HEAVY_42MM_ROUGHNESS = 0.46;
export const HEAVY_42MM_RESTING_ROUGHNESS = 0.48;
export const HEAVY_42MM_METALNESS = 0.02;
export const HEAVY_42MM_FLYING_EMISSIVE_INTENSITY = 0.36;
export const HEAVY_42MM_RESTING_EMISSIVE_INTENSITY = 0.08;
export const FLYING_EMISSIVE_PEAK_42MM = HEAVY_42MM_FLYING_EMISSIVE_INTENSITY;
export const HEAVY_42MM_TRAIL_CHROMA_RGB = [0.86, 0.91, 0.97] as const;
export const STREAK_EMISSIVE_PEAK_42MM = 1.15;
export const HEAVY_42MM_STREAK_OPACITY = 0.56;
export const HEAVY_42MM_STREAK_RADIUS_SCALE = 0.88;

// Strictly <= 768 instances per InstancedMesh (768 * 64B = 49,152B << 65,536B WebGPU uniform buffer limit).
export const MAX_ACTIVE_INSTANCES = 512;
export const MAX_RESTING_INSTANCES = 768;
export const MAX_HEAVY_ACTIVE_INSTANCES = 128;
export const MAX_HEAVY_RESTING_INSTANCES = 256;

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

/** Reliably identifies 42mm Heavy (`重装`) projectiles across airborne & resting states. */
export function isHeavy42mmProjectile(p: RenderProjectileState): boolean {
  if (p.ammoType === '42mm') return true;
  if (p.caliberMm === 42) return true;
  if (typeof p.radiusM === 'number' && Number.isFinite(p.radiusM) && p.radiusM >= 0.015) return true;
  return false;
}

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
 * luminous bar (`alpha 0.86 -> 1.0`) preserving exact hue from tail to head.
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

/**
 * Procedural equirectangular golf-ball dimple albedo + tangent-space normal maps (`DataTexture`,
 * zero DOM dependency -> identical on WebGPU, WebGL2, and headless Node/Vitest).
 * Uses a 260-point Fibonacci sphere (`~4.5 mm` dimples on a `42.5 mm` sphere) with subtle
 * cavity occlusion over crisp matte-satin white TPE (`#F4F6F9`).
 */
export function createGolfBallTextures(): {
  albedoMap: THREE.DataTexture;
  normalMap: THREE.DataTexture;
} {
  const width = 128;
  const height = 64;
  const dimpleCount = 260;
  const dimpleRadiusRad = 0.108;
  const cosDimpleRadius = Math.cos(dimpleRadiusRad);
  const ySearchPad = Math.sin(dimpleRadiusRad) + 0.025;
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));

  const cx = new Float32Array(dimpleCount);
  const cy = new Float32Array(dimpleCount);
  const cz = new Float32Array(dimpleCount);
  for (let k = 0; k < dimpleCount; k++) {
    const y = 1 - (2 * k + 1) / dimpleCount;
    const r = Math.sqrt(Math.max(0, 1 - y * y));
    const th = k * goldenAngle;
    cx[k] = Math.cos(th) * r;
    cy[k] = y;
    cz[k] = Math.sin(th) * r;
  }

  const albedoData = new Uint8Array(width * height * 4);
  const normalData = new Uint8Array(width * height * 4);

  for (let iy = 0; iy < height; iy++) {
    const v = (iy + 0.5) / height;
    const theta = (1 - v) * Math.PI;
    const sinTheta = Math.sin(theta);
    const cosTheta = Math.cos(theta);

    // cy[k] is strictly decreasing with k -> narrow candidate latitude band for fast generation
    const kMin = Math.max(0, Math.floor(((1 - (cosTheta + ySearchPad)) * dimpleCount - 1) * 0.5));
    const kMax = Math.min(dimpleCount - 1, Math.ceil(((1 - (cosTheta - ySearchPad)) * dimpleCount - 1) * 0.5));

    for (let ix = 0; ix < width; ix++) {
      const u = (ix + 0.5) / width;
      const phi = u * Math.PI * 2;
      const cosPhi = Math.cos(phi);
      const sinPhi = Math.sin(phi);

      // Exact Three.js SphereGeometry outward normal & right-handed tangent basis (tu, tv)
      const px = -cosPhi * sinTheta;
      const py = cosTheta;
      const pz = sinPhi * sinTheta;
      const tux = sinPhi;
      const tuz = cosPhi;
      const tvx = cosPhi * cosTheta;
      const tvy = sinTheta;
      const tvz = -sinPhi * cosTheta;

      let bestDot = cosDimpleRadius;
      let bestK = -1;
      for (let k = kMin; k <= kMax; k++) {
        const d = px * cx[k] + py * cy[k] + pz * cz[k];
        if (d > bestDot) {
          bestDot = d;
          bestK = k;
        }
      }

      let nx = 0;
      let ny = 0;
      let nz = 1;
      let cavity = 0;

      if (bestK >= 0) {
        const clampedDot = Math.min(1, bestDot);
        const alpha = Math.acos(clampedDot);
        const t = alpha / dimpleRadiusRad;
        if (t < 1) {
          const rim = THREE.MathUtils.smoothstep(t, 0.72, 1.0);
          const slope = 0.64 * t * (1 - rim);
          // Tangent projection of vector from surface point toward dimple center
          const dtx = cx[bestK] - clampedDot * px;
          const dty = cy[bestK] - clampedDot * py;
          const dtz = cz[bestK] - clampedDot * pz;
          const dtLen = Math.hypot(dtx, dty, dtz);
          if (dtLen > 1e-6) {
            const invLen = slope / dtLen;
            nx = (dtx * tux + dtz * tuz) * invLen;
            ny = (dtx * tvx + dty * tvy + dtz * tvz) * invLen;
            nz = Math.sqrt(Math.max(0.04, 1 - nx * nx - ny * ny));
          }
          cavity = (1 - t * t) * (1 - THREE.MathUtils.smoothstep(t, 0.8, 1.0));
        }
      }

      const o = (iy * width + ix) * 4;
      // Crisp white TPE (#F4F6F9) with gentle concave dimple cavity shading (#DCE1E9)
      albedoData[o] = Math.round(THREE.MathUtils.lerp(244, 220, cavity));
      albedoData[o + 1] = Math.round(THREE.MathUtils.lerp(246, 225, cavity));
      albedoData[o + 2] = Math.round(THREE.MathUtils.lerp(249, 233, cavity));
      albedoData[o + 3] = 255;

      normalData[o] = Math.round((nx * 0.5 + 0.5) * 255);
      normalData[o + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      normalData[o + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      normalData[o + 3] = 255;
    }
  }

  const albedoMap = new THREE.DataTexture(albedoData, width, height, THREE.RGBAFormat);
  albedoMap.colorSpace = THREE.SRGBColorSpace;
  albedoMap.magFilter = THREE.LinearFilter;
  albedoMap.minFilter = THREE.LinearFilter;
  albedoMap.wrapS = THREE.RepeatWrapping;
  albedoMap.wrapT = THREE.ClampToEdgeWrapping;
  albedoMap.generateMipmaps = false;
  albedoMap.needsUpdate = true;

  const normalMap = new THREE.DataTexture(normalData, width, height, THREE.RGBAFormat);
  normalMap.colorSpace = THREE.NoColorSpace;
  normalMap.magFilter = THREE.LinearFilter;
  normalMap.minFilter = THREE.LinearFilter;
  normalMap.wrapS = THREE.RepeatWrapping;
  normalMap.wrapT = THREE.ClampToEdgeWrapping;
  normalMap.generateMipmaps = false;
  normalMap.needsUpdate = true;

  return { albedoMap, normalMap };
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
 * Zero-allocation instanced 17mm & 42mm Heavy (`重装`) projectile renderer:
 * - 17mm: authentic UV-charged mint-cyan phosphor glow (`Vec{48, 310, 178}` chroma), uniform-width
 *   rounded-end motion-blur capsule streaks (`NormalBlending`), and sub-bloom pale TPU resting pellets
 * - 42mm Heavy (`重装`): true 42.5 mm (`radius = 0.02125 m`) crisp matte-satin white dimpled golf-ball
 *   Shore 90HA TPE sphere (both airborne & resting) with a restrained cool-silver kinetic wake streak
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

  private readonly scene: THREE.Scene;
  private readonly streakTex: THREE.DataTexture;
  private readonly golfBallAlbedoTex: THREE.DataTexture;
  private readonly golfBallNormalTex: THREE.DataTexture;
  private readonly trackedById = new Map<number, TrackedProjectile>();
  private readonly activeRecords: TrackedProjectile[] = [];
  private readonly freePool: TrackedProjectile[] = [];
  private allocatedRecordCount = 0;
  private frameCounter = 0;
  private lastTimestampMs = -1;
  private prevFlyingCount = 0;
  private prevStreakCount = 0;
  private prevRestingCount = 0;
  private prevHeavyFlyingCount = 0;
  private prevHeavyStreakCount = 0;
  private prevHeavyRestingCount = 0;

  constructor(scene: THREE.Scene) {
    this.scene = scene;
    this.group.name = 'ProjectilesRoot';
    this.streakTex = createStreakGradientTexture();
    const golfTextures = createGolfBallTextures();
    this.golfBallAlbedoTex = golfTextures.albedoMap;
    this.golfBallNormalTex = golfTextures.normalMap;

    // 17mm UV fluorescent mint-cyan TPU materials (untouched)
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

    // 42mm Heavy (`重装`) crisp matte-satin white dimpled golf-ball TPE materials
    const heavyFlyingMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      map: this.golfBallAlbedoTex,
      normalMap: this.golfBallNormalTex,
      normalScale: new THREE.Vector2(0.75, 0.75),
      emissive: new THREE.Color(HEAVY_42MM_EMISSIVE_HEX),
      emissiveIntensity: HEAVY_42MM_FLYING_EMISSIVE_INTENSITY,
      roughness: HEAVY_42MM_ROUGHNESS,
      metalness: HEAVY_42MM_METALNESS,
    });
    const heavyRestingMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      map: this.golfBallAlbedoTex,
      normalMap: this.golfBallNormalTex,
      normalScale: new THREE.Vector2(0.75, 0.75),
      emissive: new THREE.Color(HEAVY_42MM_EMISSIVE_HEX),
      emissiveIntensity: HEAVY_42MM_RESTING_EMISSIVE_INTENSITY,
      roughness: HEAVY_42MM_RESTING_ROUGHNESS,
      metalness: HEAVY_42MM_METALNESS,
    });
    const heavyStreakMat = new THREE.MeshBasicMaterial({
      map: this.streakTex,
      color: 0xffffff,
      transparent: true,
      opacity: HEAVY_42MM_STREAK_OPACITY,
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
    this.heavyFlyingBallMesh = makeInstancedMesh(
      new THREE.SphereGeometry(1, 18, 12),
      heavyFlyingMat,
      MAX_HEAVY_ACTIVE_INSTANCES,
      'ProjectileHeavy42mmFlyingBalls',
      false,
      6,
    );
    this.heavyRestingBallMesh = makeInstancedMesh(
      new THREE.SphereGeometry(1, 16, 10),
      heavyRestingMat,
      MAX_HEAVY_RESTING_INSTANCES,
      'ProjectileHeavy42mmRestingBalls',
      false,
      0,
    );
    this.heavyStreakMesh = makeInstancedMesh(
      buildCapsuleStreakGeometry(),
      heavyStreakMat,
      MAX_HEAVY_ACTIVE_INSTANCES,
      'ProjectileHeavy42mmMotionStreaks',
      true,
      7,
    );

    this.group.add(
      this.restingBallMesh,
      this.heavyRestingBallMesh,
      this.flyingBallMesh,
      this.heavyFlyingBallMesh,
      this.streakMesh,
      this.heavyStreakMesh,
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
    return this.prevRestingCount;
  }

  get activeHeavyFlyingCount(): number {
    return this.prevHeavyFlyingCount;
  }

  get activeHeavyStreakCount(): number {
    return this.prevHeavyStreakCount;
  }

  get activeHeavyRestingCount(): number {
    return this.prevHeavyRestingCount;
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
    let heavyFlyingCount = 0;
    let heavyRestingCount = 0;
    let heavyStreakCount = 0;

    for (let i = 0; i < projectiles.length; i++) {
      const p = projectiles[i];
      mujocoPosToThree(p.position, _pos);
      mujocoDirToThree(p.velocity, _vel);
      const speed = p.isResting ? 0 : _vel.length();
      const is42 = isHeavy42mmProjectile(p);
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

      if (is42) {
        const ballRadius = computeAdaptiveBallRadius(baseRadius, _pos.distanceTo(cameraPosThree), isEffectivelyResting);
        _quat.identity();
        _scale.set(ballRadius, ballRadius, ballRadius);
        _mat.compose(_pos, _quat, _scale);

        if (isEffectivelyResting) {
          if (heavyRestingCount < MAX_HEAVY_RESTING_INSTANCES) {
            this.heavyRestingBallMesh.setMatrixAt(heavyRestingCount++, _mat);
          }
        } else if (heavyFlyingCount < MAX_HEAVY_ACTIVE_INSTANCES) {
          this.heavyFlyingBallMesh.setMatrixAt(heavyFlyingCount++, _mat);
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
            const streakPeak = STREAK_EMISSIVE_PEAK_42MM * THREE.MathUtils.lerp(0.55, 1.0, speedBlend);
            _color.setRGB(
              HEAVY_42MM_TRAIL_CHROMA_RGB[0] * streakPeak,
              HEAVY_42MM_TRAIL_CHROMA_RGB[1] * streakPeak,
              HEAVY_42MM_TRAIL_CHROMA_RGB[2] * streakPeak,
            );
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
    this.prevRestingCount = flushMesh(this.restingBallMesh, restingCount, this.prevRestingCount);
    this.prevStreakCount = flushMesh(this.streakMesh, streakCount, this.prevStreakCount);
    this.prevHeavyFlyingCount = flushMesh(this.heavyFlyingBallMesh, heavyFlyingCount, this.prevHeavyFlyingCount);
    this.prevHeavyRestingCount = flushMesh(this.heavyRestingBallMesh, heavyRestingCount, this.prevHeavyRestingCount);
    this.prevHeavyStreakCount = flushMesh(this.heavyStreakMesh, heavyStreakCount, this.prevHeavyStreakCount);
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
    resetInstancedMesh(this.heavyFlyingBallMesh, MAX_HEAVY_ACTIVE_INSTANCES);
    resetInstancedMesh(this.heavyRestingBallMesh, MAX_HEAVY_RESTING_INSTANCES);
    resetInstancedMesh(this.heavyStreakMesh, MAX_HEAVY_ACTIVE_INSTANCES);
    this.prevFlyingCount = 0;
    this.prevRestingCount = 0;
    this.prevStreakCount = 0;
    this.prevHeavyFlyingCount = 0;
    this.prevHeavyRestingCount = 0;
    this.prevHeavyStreakCount = 0;
    this.lastTimestampMs = -1;
  }

  dispose(): void {
    this.reset();
    this.scene.remove(this.group);
    this.streakTex.dispose();
    this.golfBallAlbedoTex.dispose();
    this.golfBallNormalTex.dispose();
    for (const mesh of [
      this.flyingBallMesh,
      this.restingBallMesh,
      this.streakMesh,
      this.heavyFlyingBallMesh,
      this.heavyRestingBallMesh,
      this.heavyStreakMesh,
    ]) {
      mesh.geometry.dispose();
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) m.dispose();
    }
  }
}

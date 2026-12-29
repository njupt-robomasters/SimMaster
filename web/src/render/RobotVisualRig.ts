import * as THREE from 'three';
import {
  RobotLedState,
  type CameraMode,
  type RenderRobotState,
  type RobotCncFinish,
  type RobotPlateFinish,
} from '@/contracts';
import { bindMaterialEnvMap } from './ArenaEnvironmentAndLighting';
import { AssetModelLoader, normalizeAssetPath } from './AssetModelLoader';
import {
  mujocoGimbalToThreeQuat,
  mujocoPosToThree,
  mujocoQuatToThree,
} from './CoordinateTransform';
import {
  OUT_OF_COMBAT_GREEN_HEX,
  UNIFIED_GREEN_LED,
} from './props/arenaPropTextures';

interface RobotManifestJson {
  profileId: string;
  visualPath?: string;
  materialsPath?: string;
  physicsPath?: string;
  standingPose?: {
    baseHeightM?: number;
    bodyHeightM?: number;
    collisionRadiusM?: number;
    collisionHeightM?: number;
    jointAnglesRad?: Record<string, number>;
  };
  joints?: {
    gimbalYaw?: { link?: string; joint?: string };
    gimbalPitch?: { link?: string; joint?: string };
  };
  mounts?: {
    fpv?: { mountLink?: string };
    rearLed?: {
      mountLink?: string;
      inverted?: boolean;
      tilt?: number;
    };
  };
}

interface RobotLinkBinding {
  joint: string;
  axis: [number, number, number];
  scale: number;
  slide: boolean;
  rest: number;
}

interface RobotMaterialsJson {
  profileId?: string;
  materials?: Record<string, { partId: string; materialGroup: string }>;
  links?: Record<string, RobotLinkBinding>;
}

interface LoadedRobotProfile {
  profileId: string;
  manifest: RobotManifestJson;
  materialsCfg: RobotMaterialsJson;
  xmlPivotsThree: Map<string, THREE.Vector3>;
  templateRoot: THREE.Object3D;
  ownedGeometries: THREE.BufferGeometry[];
  baseHeightM: number;
  bodyHeightM: number;
  roofHeightM: number;
  collisionRadiusM: number;
  rearLedInverted: boolean;
  healthBarUvReversed: boolean;
  gimbalYawJointName: string | null;
  gimbalPitchJointName: string | null;
  fpvMountLinkName: string | null;
}

interface BoundLinkRuntime {
  nodeName: string;
  pivotNode: THREE.Object3D;
  restPos: THREE.Vector3;
  restQuat: THREE.Quaternion;
  joint: string;
  axis: THREE.Vector3;
  scale: number;
  slide: boolean;
  rest: number;
  isFpvMount: boolean;
}

interface OverheadBarHandle {
  sprite: THREE.Sprite;
  canvases: [HTMLCanvasElement, HTMLCanvasElement];
  ctxs: [CanvasRenderingContext2D | null, CanvasRenderingContext2D | null];
  textures: [THREE.CanvasTexture, THREE.CanvasTexture];
  activeSlot: 0 | 1;
  texture: THREE.CanvasTexture;
  lastKey: string;
}

/**
 * Double-buffered 128x4 RGBA `DataTexture` strip for each robot's LI01 rear `health_bar`.
 * Ping-ponging two pre-allocated `DataTexture` slots on bucket change triggers synchronous GPU
 * upload + bind-group refresh across Three.js r175 WebGPU and WebGL2 with zero CanvasTexture
 * driver lag and zero cross-robot bind-group aliasing in multiplayer.
 */
interface RobotHealthStrip {
  width: number;
  height: number;
  buffers: [Uint8Array, Uint8Array];
  textures: [THREE.DataTexture, THREE.DataTexture];
  activeSlot: 0 | 1;
  lastKey: string;
}

interface ProceduralFinishTextures {
  carbonAlbedo: THREE.CanvasTexture | null;
  carbonNormal: THREE.CanvasTexture;
  carbonRoughness: THREE.CanvasTexture;
  cncNormal: THREE.CanvasTexture;
  cncRoughness: THREE.CanvasTexture;
}

interface RobotInstance {
  robotId: number;
  profileId: string;
  root: THREE.Group;
  visualContainer: THREE.Group;
  isPlaceholderVisual: boolean;
  placeholderTurret: THREE.Group | null;
  placeholderArmorMats: THREE.MeshStandardMaterial[];
  placeholderWireMat: THREE.MeshBasicMaterial | null;
  links: BoundLinkRuntime[];
  plateMats: THREE.MeshStandardMaterial[];
  cncMats: THREE.MeshStandardMaterial[];
  envBoundMats: THREE.MeshStandardMaterial[];
  armorLedMats: THREE.MeshStandardMaterial[];
  healthBarMats: THREE.MeshStandardMaterial[];
  auxLedMats: THREE.MeshStandardMaterial[];
  stickerMats: THREE.MeshStandardMaterial[];
  stickerBaseMaps: Map<THREE.MeshStandardMaterial, THREE.Texture | null>;
  ownedAtlasSlices: Set<THREE.Texture>;
  appliedStickerNum: number;
  baseHeightM: number;
  bodyHeightM: number;
  roofHeightM: number;
  contactShadowDiameterM: number;
  contactShadowMesh: THREE.Mesh;
  contactShadowMat: THREE.MeshBasicMaterial;
  rearLedInverted: boolean;
  healthBarUvReversed: boolean;
  overheadBar: OverheadBarHandle;
  healthStrip: RobotHealthStrip | null;
}

const VALID_STICKER_NUMBERS = new Set([1, 2, 3, 4, 5, 7]);
const CONTACT_SHADOW_BASE_OPACITY = 0.54;
const CONTACT_SHADOW_FADE_HEIGHT_M = 0.35;
const CONTACT_SHADOW_FLOOR_Y_M = 0.0035;

/**
 * Calibrated HDR emissive drives aligned with real RMUC/RMUL photos, native `render`,
 * and Web peak-channel studio bloom (`threshold = 1.85`).
 * Keeps armor/LI01 LEDs crisp and richly saturated while restraining bloom spill so
 * adjacent dark carbon-fiber and CNC chassis panels never wash out in neon haze.
 */
export const ROBOT_LED_EMISSIVE = {
  gameplay: {
    armor: 4.0,
    healthBar: 3.2,
    aux: 3.4,
    auxWhite: 3.1,
    healingWavePeak: 3.6,
    placeholderArmor: 4.0,
  },
  aimbotPreview: {
    armor: 14.0,
    healthBar: 9.0,
    aux: 9.5,
    auxWhite: 8.5,
    healingWavePeak: 10.0,
    placeholderArmor: 14.0,
  },
} as const;

/** Snug low-hanging overhead 3D HP bar center clearance above the turret roof (bottom edge 0.088 m, matching Native 0.082 m). */
export const OVERHEAD_BAR_ROOF_CLEARANCE_M = 0.12;
/** Compact 5.0:1 overhead 3D HP bar world dimensions (~30% sleeker than legacy 0.45 × 0.092 m). */
export const OVERHEAD_BAR_WIDTH_M = 0.32;
export const OVERHEAD_BAR_HEIGHT_M = 0.064;
/** Unified `已脱战` crisp emerald green palette (`#1CE08A`) shared by overhead bar & green LED strips. */
export const OVERHEAD_BAR_GREEN_HEX = OUT_OF_COMBAT_GREEN_HEX;
export const OVERHEAD_BAR_GREEN_BRIGHT_HEX = '#4DF2A8';
export const OVERHEAD_BAR_GREEN_BORDER = 'rgba(28, 224, 138, 0.88)';

// Exact linear team & LI01 indicator colors matching backend/render/shaders/props.hlsli:75-85,
// with green LI01 strip unified to the HUD `已脱战` (#1CE08A) crisp emerald palette.
const COL_TEAM_RED = new THREE.Color(1.0, 0.006, 0.002);
const COL_TEAM_BLUE = new THREE.Color(0.008, 0.055, 1.0);
const COL_REAR_YELLOW = new THREE.Color(1.0, 0.69, 0.001);
export const COL_REAR_GREEN = UNIFIED_GREEN_LED.clone();
const COL_WHITE = new THREE.Color(1.0, 1.0, 1.0);
const COL_OFF = new THREE.Color(0.0, 0.0, 0.0);
const COL_DIFFUSER_UNLIT = new THREE.Color(0.014, 0.016, 0.021);

const _tmpQuat = new THREE.Quaternion();
const _tmpInvQuat = new THREE.Quaternion();
const _tmpVec = new THREE.Vector3();
const _tmpScale = new THREE.Vector3();

function createCanvas2D(width: number, height: number): HTMLCanvasElement {
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }
  return { width, height, getContext: () => null } as unknown as HTMLCanvasElement;
}

function linearToSrgbByte(linear: number): number {
  const c = THREE.MathUtils.clamp(linear, 0, 1);
  const srgb = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return Math.round(THREE.MathUtils.clamp(srgb, 0, 1) * 255);
}

/**
 * Generate cached procedural tileable 2x2 carbon-twill and brushed anodized CNC
 * albedo, normal & roughness maps (matching backend/render/shaders/material.hlsli carbonTwill + surfaceGrain).
 */
function createProceduralFinishTextures(maxAnisotropy: number): ProceduralFinishTextures {
  const size = 256;

  // 1. Carbon 2x2 twill albedo modulation, normal & roughness maps
  const cAlbedoCanvas = createCanvas2D(size, size);
  const cNormCanvas = createCanvas2D(size, size);
  const cRoughCanvas = createCanvas2D(size, size);
  const cAlbedoCtx = typeof cAlbedoCanvas.getContext === 'function' ? cAlbedoCanvas.getContext('2d') : null;
  const cNormCtx = typeof cNormCanvas.getContext === 'function' ? cNormCanvas.getContext('2d') : null;
  const cRoughCtx = typeof cRoughCanvas.getContext === 'function' ? cRoughCanvas.getContext('2d') : null;
  let hasCarbonAlbedo = false;

  if (cAlbedoCtx && cNormCtx && cRoughCtx && typeof ImageData !== 'undefined') {
    const aImg = cAlbedoCtx.createImageData(size, size);
    const nImg = cNormCtx.createImageData(size, size);
    const rImg = cRoughCtx.createImageData(size, size);
    const cell = 32; // 8x8 weave cells across 256px tile
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const cx = Math.floor(x / cell);
        const cy = Math.floor(y / cell);
        const lx = (x % cell) / cell;
        const ly = (y % cell) / cell;
        const phase = ((cx + cy) & 3) < 2; // 2x2 diagonal twill pattern
        const u = phase ? lx : ly;
        const v = phase ? ly : lx;
        // Smooth crowned tow profile + subtle cross-tow slope
        const slope = Math.cos(u * Math.PI) * 0.44;
        const crossSlope = Math.cos(v * Math.PI) * 0.15;
        const nx = phase ? slope : crossSlope;
        const ny = phase ? crossSlope : slope;
        const nz = Math.sqrt(Math.max(0.1, 1 - nx * nx - ny * ny));
        const idx = (y * size + x) * 4;
        nImg.data[idx] = Math.round((nx * 0.5 + 0.5) * 255);
        nImg.data[idx + 1] = Math.round((ny * 0.5 + 0.5) * 255);
        nImg.data[idx + 2] = Math.round((nz * 0.5 + 0.5) * 255);
        nImg.data[idx + 3] = 255;

        // Crisp 2x2 twill albedo contrast: alternating warp/weft tows with dark interstitial resin valleys
        const crown = Math.sin(u * Math.PI);
        const crossCrown = Math.sin(v * Math.PI);
        const towBase = phase ? 0.96 : 0.78;
        const albedoLin = THREE.MathUtils.clamp(
          towBase * (0.66 + 0.34 * Math.pow(crown, 0.65)) * (0.88 + 0.12 * crossCrown),
          0.52,
          1.0,
        );
        const aByte = linearToSrgbByte(albedoLin);
        aImg.data[idx] = aByte;
        aImg.data[idx + 1] = aByte;
        aImg.data[idx + 2] = aByte;
        aImg.data[idx + 3] = 255;

        // Roughness variation: alternating warp/weft satin tow sheen vs matte crevices (0.72..1.00)
        const roughVal = phase ? 0.72 + 0.24 * (1 - crown) : 0.86 + 0.14 * (1 - crown);
        const rByte = Math.round(THREE.MathUtils.clamp(roughVal, 0, 1) * 255);
        rImg.data[idx] = rByte;
        rImg.data[idx + 1] = rByte;
        rImg.data[idx + 2] = rByte;
        rImg.data[idx + 3] = 255;
      }
    }
    cAlbedoCtx.putImageData(aImg, 0, 0);
    cNormCtx.putImageData(nImg, 0, 0);
    cRoughCtx.putImageData(rImg, 0, 0);
    hasCarbonAlbedo = true;
  }

  // 2. Brushed anodized CNC micro-grain normal & roughness maps
  const mNormCanvas = createCanvas2D(size, size);
  const mRoughCanvas = createCanvas2D(size, size);
  const mNormCtx = typeof mNormCanvas.getContext === 'function' ? mNormCanvas.getContext('2d') : null;
  const mRoughCtx = typeof mRoughCanvas.getContext === 'function' ? mRoughCanvas.getContext('2d') : null;

  if (mNormCtx && mRoughCtx && typeof ImageData !== 'undefined') {
    const nImg = mNormCtx.createImageData(size, size);
    const rImg = mRoughCtx.createImageData(size, size);
    // Deterministic row streaks (machining tool marks)
    const rowNoise = new Float32Array(size);
    let seed = 1337;
    for (let y = 0; y < size; y++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      rowNoise[y] = (seed / 0xffffffff) * 2 - 1;
    }
    for (let y = 0; y < size; y++) {
      const prev = rowNoise[(y + size - 1) % size];
      const cur = rowNoise[y];
      const next = rowNoise[(y + 1) % size];
      const dy = (next - prev) * 0.14;
      for (let x = 0; x < size; x++) {
        const fine = Math.sin((x / size) * Math.PI * 16 + cur * 4.0) * 0.04;
        const nx = fine;
        const ny = dy;
        const nz = Math.sqrt(Math.max(0.2, 1 - nx * nx - ny * ny));
        const idx = (y * size + x) * 4;
        nImg.data[idx] = Math.round((nx * 0.5 + 0.5) * 255);
        nImg.data[idx + 1] = Math.round((ny * 0.5 + 0.5) * 255);
        nImg.data[idx + 2] = Math.round((nz * 0.5 + 0.5) * 255);
        nImg.data[idx + 3] = 255;

        const rVal = THREE.MathUtils.clamp(0.84 + cur * 0.12 + fine * 0.5, 0.70, 1.0);
        const rByte = Math.round(rVal * 255);
        rImg.data[idx] = rByte;
        rImg.data[idx + 1] = rByte;
        rImg.data[idx + 2] = rByte;
        rImg.data[idx + 3] = 255;
      }
    }
    mNormCtx.putImageData(nImg, 0, 0);
    mRoughCtx.putImageData(rImg, 0, 0);
  }

  const setup = (
    canvas: HTMLCanvasElement,
    colorSpace: THREE.ColorSpace = THREE.NoColorSpace,
  ): THREE.CanvasTexture => {
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = colorSpace;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.anisotropy = maxAnisotropy;
    tex.needsUpdate = true;
    return tex;
  };

  return {
    carbonAlbedo: hasCarbonAlbedo ? setup(cAlbedoCanvas, THREE.SRGBColorSpace) : null,
    carbonNormal: setup(cNormCanvas),
    carbonRoughness: setup(cRoughCanvas),
    cncNormal: setup(mNormCanvas),
    cncRoughness: setup(mRoughCanvas),
  };
}

/**
 * Shared soft radial ambient-occlusion contact shadow decal texture (pure black RGB + radial alpha
 * tapering strictly to 0 before the quad edge so tires look physically planted on the PVC court).
 */
function createContactShadowTexture(): THREE.CanvasTexture {
  const size = 128;
  const canvas = createCanvas2D(size, size);
  const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;

  if (ctx && typeof ImageData !== 'undefined') {
    const img = ctx.createImageData(size, size);
    const data = img.data;
    for (let y = 0; y < size; y++) {
      const ny = ((y + 0.5) / size) * 2 - 1;
      for (let x = 0; x < size; x++) {
        const nx = ((x + 0.5) / size) * 2 - 1;
        const r = Math.hypot(nx, ny);
        let alpha = 0;
        if (r < 0.96) {
          const core = r < 0.62 ? Math.pow(1 - r / 0.62, 2.0) * 0.55 : 0;
          const penumbra = Math.pow(1 - r / 0.96, 2.4) * 0.45;
          alpha = THREE.MathUtils.clamp(core + penumbra, 0, 1);
        }
        const idx = (y * size + x) * 4;
        data[idx] = 0;
        data[idx + 1] = 0;
        data[idx + 2] = 0;
        data[idx + 3] = Math.round(alpha * 255);
      }
    }
    ctx.putImageData(img, 0, 0);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.NoColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

function hasUsableUvs(geo: THREE.BufferGeometry): boolean {
  const uvAttr = geo.getAttribute('uv');
  if (!uvAttr || uvAttr.count === 0) return false;
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  const step = Math.max(1, Math.floor(uvAttr.count / 256));
  for (let i = 0; i < uvAttr.count; i += step) {
    const u = uvAttr.getX(i);
    const v = uvAttr.getY(i);
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  return maxU - minU > 1e-4 || maxV - minV > 1e-4;
}

const HEALTH_STRIP_WIDTH = 128;
const HEALTH_STRIP_HEIGHT = 4;

function makeLinearHealthStripTexture(
  data: Uint8Array,
  width: number,
  height: number,
): THREE.DataTexture {
  const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat);
  tex.colorSpace = THREE.NoColorSpace;
  tex.flipY = false;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

function createRobotHealthStrip(): RobotHealthStrip {
  const byteLen = HEALTH_STRIP_WIDTH * HEALTH_STRIP_HEIGHT * 4;
  // Pre-fill both buffers to full white (100% strip coverage) so Frame 0 before first redraw
  // can never sample an all-zero transparent texture on WebGPU/WebGL2.
  const buf0 = new Uint8Array(byteLen);
  const buf1 = new Uint8Array(byteLen);
  buf0.fill(255);
  buf1.fill(255);
  const tex0 = makeLinearHealthStripTexture(buf0, HEALTH_STRIP_WIDTH, HEALTH_STRIP_HEIGHT);
  const tex1 = makeLinearHealthStripTexture(buf1, HEALTH_STRIP_WIDTH, HEALTH_STRIP_HEIGHT);
  return {
    width: HEALTH_STRIP_WIDTH,
    height: HEALTH_STRIP_HEIGHT,
    buffers: [buf0, buf1],
    textures: [tex0, tex1],
    activeSlot: 0,
    lastKey: '',
  };
}

/**
 * Isolates dynamic per-robot emissive/sprite materials in Three.js r175 WebGPU's
 * `Nodes.nodeBuilderCache` (where `RenderObject.getMaterialCacheKey()` hashes only
 * `texture.mapping`, ignoring `texture.uuid` and `material.uuid`), preventing Red and Blue
 * multiplayer robots from sharing one `NodeMaterialObserver` / `MaterialReferenceNode`.
 */
function tagRobotDynamicCacheKey(mat: THREE.Material, tag: string): void {
  const prevCacheKey = mat.customProgramCacheKey.bind(mat);
  mat.customProgramCacheKey = () => {
    const base = prevCacheKey();
    if (!base) return tag;
    if (base.includes(tag)) return base;
    return `${tag}|${base}`;
  };
}

/**
 * Verifies that an existing `health_bar` mesh UV channel actually covers the full `[0, 1]`
 * lateral `u` range linearly along link-local `Z` (rejecting V-only, zero, or cropped/inset UVs
 * that would truncate outer ends of the physical LI01 strip).
 */
function hasFullSpanHealthBarUvs(geo: THREE.BufferGeometry): boolean {
  const posAttr = geo.getAttribute('position');
  const uvAttr = geo.getAttribute('uv');
  if (!posAttr || !uvAttr || posAttr.count < 2 || uvAttr.count !== posAttr.count) return false;

  let minU = Infinity;
  let maxU = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  let uAtMinZ = 0;
  let uAtMaxZ = 0;

  for (let i = 0; i < posAttr.count; i++) {
    const u = uvAttr.getX(i);
    const z = posAttr.getZ(i);
    if (!Number.isFinite(u) || !Number.isFinite(z)) return false;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (z < minZ) {
      minZ = z;
      uAtMinZ = u;
    }
    if (z > maxZ) {
      maxZ = z;
      uAtMaxZ = u;
    }
  }

  if (maxZ - minZ <= 1e-5) return false;
  if (minU > 0.02 || maxU < 0.98 || maxU - minU < 0.96) return false;
  if (Math.abs(uAtMaxZ - uAtMinZ) < 0.85) return false;
  return true;
}

/**
 * Synthesize canonical full-span `[0, 1]` `TEXCOORD_0` UVs on UV-less, zero-UV, or cropped-UV
 * `health_bar` meshes from vertex local Z span (`u = (z - minZ) / (maxZ - minZ)`, `v = 0.5`),
 * matching `backend/render/assets/resident.cpp:222` & `props.hlsli:260` 1:1.
 */
function synthesizeHealthBarUvs(mesh: THREE.Mesh, ownedGeometries: THREE.BufferGeometry[]): void {
  const geo = mesh.geometry;
  if (!geo || hasFullSpanHealthBarUvs(geo)) return;
  const posAttr = geo.getAttribute('position');
  if (!posAttr || posAttr.count === 0) return;

  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < posAttr.count; i++) {
    const z = posAttr.getZ(i);
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const span = Math.max(1e-5, maxZ - minZ);
  const cloned = geo.clone();
  const uvs = new Float32Array(posAttr.count * 2);
  for (let i = 0; i < posAttr.count; i++) {
    uvs[i * 2] = THREE.MathUtils.clamp((posAttr.getZ(i) - minZ) / span, 0, 1);
    uvs[i * 2 + 1] = 0.5;
  }
  cloned.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  mesh.geometry = cloned;
  ownedGeometries.push(cloned);
}

/**
 * Detect whether an existing `health_bar` mesh maps `u` inversely along link-local `Z`
 * (e.g. inverted LI01 mounting where `u=1` at `-Z` and `u=0` at `+Z`).
 */
function detectHealthBarUvReversed(mesh: THREE.Mesh): boolean | null {
  const geo = mesh.geometry;
  if (!geo) return null;
  const posAttr = geo.getAttribute('position');
  const uvAttr = geo.getAttribute('uv');
  if (!posAttr || !uvAttr || posAttr.count < 2) return null;

  let minZ = Infinity;
  let maxZ = -Infinity;
  let uAtMinZ = 0;
  let uAtMaxZ = 1;
  for (let i = 0; i < posAttr.count; i++) {
    const z = posAttr.getZ(i);
    if (z < minZ) {
      minZ = z;
      uAtMinZ = uvAttr.getX(i);
    }
    if (z > maxZ) {
      maxZ = z;
      uAtMaxZ = uvAttr.getX(i);
    }
  }
  if (maxZ - minZ <= 1e-5 || Math.abs(uAtMaxZ - uAtMinZ) <= 0.1) return null;
  return uAtMaxZ < uAtMinZ;
}

/**
 * Pure reference evaluator for the continuous LI01 main health strip mask,
 * matching `backend/render/shaders/props.hlsli:103-109` 1:1 (symmetric team HP,
 * unidirectional green healing sweep / full-supply solid green, and respawn progress).
 */
export function evaluateHealthStripMask(
  u: number,
  fraction: number,
  wavePhase: number,
  unidirectional: boolean,
  uvReversed: boolean,
): number {
  const clampedFrac = THREE.MathUtils.clamp(fraction, 0, 1);
  if (clampedFrac <= 0.001) return 0;

  // lateral in [-1, +1] along link-local Z (-Z = left from behind, +Z = right from behind)
  const lateral = uvReversed ? 1 - 2 * u : 2 * u - 1;
  const position = unidirectional ? 0.5 + 0.5 * lateral : Math.abs(lateral);

  if (clampedFrac >= 0.999 && wavePhase < 0) {
    return 1;
  }

  const edge = 1 - THREE.MathUtils.smoothstep(position, clampedFrac - 0.004, clampedFrac + 0.004);
  if (edge <= 0.001) return 0;

  if (wavePhase >= 0) {
    const raw = wavePhase - position / clampedFrac;
    const sweep = raw - Math.floor(raw);
    const waveGain =
      (0.58 + 1.25 * (1 - THREE.MathUtils.smoothstep(sweep, 0.02, 0.39))) / 1.83;
    return edge * waveGain;
  }

  return edge;
}

/**
 * Synthesize physical-meter box-projected UVs for UV-less CAD `plate` and `cnc` meshes so
 * procedural carbon-twill and brushed-CNC normal/roughness maps stay uniform across
 * `KHR_mesh_quantization` link scales without stretching or subpixel moiré.
 */
function synthesizeBoxProjectedUvs(
  mesh: THREE.Mesh,
  tilesPerMeter: number,
  ownedGeometries: THREE.BufferGeometry[],
): void {
  const geo = mesh.geometry;
  if (!geo || hasUsableUvs(geo)) return;
  const posAttr = geo.getAttribute('position');
  if (!posAttr || posAttr.count === 0) return;
  const normAttr = geo.getAttribute('normal');

  mesh.getWorldScale(_tmpScale);
  const sx = Math.abs(_tmpScale.x) > 1e-5 ? Math.abs(_tmpScale.x) : 1;
  const sy = Math.abs(_tmpScale.y) > 1e-5 ? Math.abs(_tmpScale.y) : 1;
  const sz = Math.abs(_tmpScale.z) > 1e-5 ? Math.abs(_tmpScale.z) : 1;

  const cloned = geo.clone();
  const uvs = new Float32Array(posAttr.count * 2);
  for (let i = 0; i < posAttr.count; i++) {
    const x = posAttr.getX(i) * sx;
    const y = posAttr.getY(i) * sy;
    const z = posAttr.getZ(i) * sz;
    const nx = normAttr ? Math.abs(normAttr.getX(i)) : 0;
    const ny = normAttr ? Math.abs(normAttr.getY(i)) : 1;
    const nz = normAttr ? Math.abs(normAttr.getZ(i)) : 0;

    let u: number;
    let v: number;
    if (nx >= ny && nx >= nz) {
      u = z * tilesPerMeter;
      v = y * tilesPerMeter;
    } else if (ny >= nx && ny >= nz) {
      u = x * tilesPerMeter;
      v = z * tilesPerMeter;
    } else {
      u = x * tilesPerMeter;
      v = y * tilesPerMeter;
    }
    uvs[i * 2] = u;
    uvs[i * 2 + 1] = v;
  }
  cloned.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  mesh.geometry = cloned;
  ownedGeometries.push(cloned);
}

function parseRobotXmlBodyPivots(xml: string): Map<string, THREE.Vector3> {
  const pivots = new Map<string, THREE.Vector3>();
  const bodyRe = /<body\b([^>]*?)>/g;
  let match: RegExpExecArray | null;
  while ((match = bodyRe.exec(xml)) !== null) {
    const attrs = match[1];
    const nameMatch = /\bname\s*=\s*["']([^"']+)["']/.exec(attrs);
    const posMatch = /\bpos\s*=\s*["']([^"']+)["']/.exec(attrs);
    if (!nameMatch || !posMatch) continue;
    const nums = posMatch[1].trim().split(/\s+/).map(Number);
    if (nums.length === 3 && nums.every(Number.isFinite)) {
      pivots.set(
        nameMatch[1],
        mujocoPosToThree({ x: nums[0], y: nums[1], z: nums[2] }),
      );
    }
  }
  return pivots;
}

function applyPlateFinishStyle(
  mat: THREE.MeshStandardMaterial,
  finish: RobotPlateFinish,
  textures: ProceduralFinishTextures,
): void {
  // Deep photorealistic plate finishes calibrated for explicit `env.hdr` PMREM IBL
  // (upper-hemisphere mean ~3.10) + dual studio rim lights under ACESFilmicToneMapping.
  // Restrained envMapIntensity avoids the pale milky-grey washout on dark carbon/composite plates.
  switch (finish) {
    case 'matte':
      mat.color.setRGB(0.017, 0.020, 0.025);
      mat.metalness = 0.03;
      mat.roughness = 0.74;
      mat.map = null;
      mat.normalMap = null;
      mat.roughnessMap = null;
      mat.envMapIntensity = 0.16;
      break;
    case 'green':
      mat.color.setRGB(0.088, 0.349, 0.194);
      mat.metalness = 0.03;
      mat.roughness = 0.50;
      mat.map = null;
      mat.normalMap = null;
      mat.roughnessMap = null;
      mat.envMapIntensity = 0.24;
      break;
    case 'amber':
      mat.color.setRGB(0.741, 0.394, 0.064);
      mat.metalness = 0.03;
      mat.roughness = 0.44;
      mat.map = null;
      mat.normalMap = null;
      mat.roughnessMap = null;
      mat.envMapIntensity = 0.26;
      break;
    case 'carbon':
    default:
      mat.color.setRGB(0.025, 0.028, 0.034);
      mat.metalness = 0.12;
      mat.roughness = 0.44;
      mat.map = textures.carbonAlbedo;
      mat.normalMap = textures.carbonNormal;
      mat.normalScale.set(0.48, 0.48);
      mat.roughnessMap = textures.carbonRoughness;
      mat.envMapIntensity = 0.22;
      break;
  }
  mat.needsUpdate = true;
}

function applyCncFinishStyle(
  mat: THREE.MeshStandardMaterial,
  finish: RobotCncFinish,
  textures: ProceduralFinishTextures,
): void {
  if (finish === 'raw') {
    // Gleaming brushed silver aluminum with rich tonal shading (pops starkly against black carbon/anodized)
    mat.color.setRGB(0.68, 0.71, 0.75);
    mat.metalness = 0.92;
    mat.roughness = 0.26;
    mat.normalMap = textures.cncNormal;
    mat.normalScale.set(0.22, 0.22);
    mat.roughnessMap = textures.cncRoughness;
    mat.envMapIntensity = 0.48;
  } else {
    // Rich dark black anodized aluminum with tight, crisp metallic bevel speculars
    mat.color.setRGB(0.036, 0.042, 0.050);
    mat.metalness = 0.78;
    mat.roughness = 0.34;
    mat.normalMap = textures.cncNormal;
    mat.normalScale.set(0.18, 0.18);
    mat.roughnessMap = textures.cncRoughness;
    mat.envMapIntensity = 0.32;
  }
  mat.needsUpdate = true;
}

/**
 * Tune robot material finishes from `materials.json` `materialGroup` calibrated against
 * studio HDR PMREM IBL (`env.hdr`) and ACESFilmicToneMapping so dark carbon, anodized frames,
 * armor shells, and rubber tires retain deep contrast while brushed metal & LEDs pop crisply.
 */
function tuneRobotMaterial(
  mat: THREE.MeshStandardMaterial,
  group: string,
  plateFinish: RobotPlateFinish,
  cncFinish: RobotCncFinish,
  textures: ProceduralFinishTextures,
): void {
  switch (group) {
    case 'plate': {
      applyPlateFinishStyle(mat, plateFinish, textures);
      return;
    }
    case 'cnc': {
      applyCncFinishStyle(mat, cncFinish, textures);
      return;
    }
    case 'motor': {
      // Dark brushed gunmetal motor housings: distinct metallic contrast vs black carbon/rubber
      mat.color.setRGB(0.072, 0.082, 0.094);
      mat.metalness = 0.78;
      mat.roughness = 0.36;
      mat.envMapIntensity = 0.34;
      break;
    }
    case 'rubber': {
      // Deep matte charcoal rubber tires with zero grey specular sheen
      mat.color.setRGB(0.015, 0.017, 0.021);
      mat.metalness = 0.0;
      mat.roughness = 0.90;
      mat.envMapIntensity = 0.08;
      break;
    }
    case 'armor_body': {
      // Deep black anodized/molded armor shell so white ID numbers & glowing LED bars pop sharply
      mat.color.setRGB(0.015, 0.018, 0.023);
      mat.metalness = 0.06;
      mat.roughness = 0.60;
      mat.envMapIntensity = 0.18;
      break;
    }
    case 'sticker': {
      mat.color.setRGB(0.92, 0.92, 0.94);
      mat.metalness = 0.0;
      mat.roughness = 0.68;
      mat.envMapIntensity = 0.20;
      mat.side = THREE.FrontSide;
      mat.polygonOffset = true;
      mat.polygonOffsetFactor = -1;
      mat.polygonOffsetUnits = -2;
      break;
    }
    case 'armor_led': {
      mat.color.copy(COL_DIFFUSER_UNLIT);
      mat.metalness = 0.0;
      mat.roughness = 0.24;
      mat.envMapIntensity = 0.22;
      mat.emissive.copy(COL_TEAM_RED);
      mat.emissiveIntensity = ROBOT_LED_EMISSIVE.gameplay.armor;
      mat.toneMapped = true;
      mat.side = THREE.FrontSide;
      mat.polygonOffset = true;
      mat.polygonOffsetFactor = -1;
      mat.polygonOffsetUnits = -2;
      break;
    }
    case 'health_bar': {
      mat.color.copy(COL_DIFFUSER_UNLIT);
      mat.metalness = 0.0;
      mat.roughness = 0.30;
      mat.envMapIntensity = 0.22;
      mat.emissive.copy(COL_TEAM_RED);
      mat.emissiveIntensity = ROBOT_LED_EMISSIVE.gameplay.healthBar;
      mat.toneMapped = true;
      mat.side = THREE.FrontSide;
      mat.polygonOffset = true;
      mat.polygonOffsetFactor = -1;
      mat.polygonOffsetUnits = -2;
      break;
    }
    case 'aux_led': {
      mat.color.copy(COL_DIFFUSER_UNLIT);
      mat.metalness = 0.0;
      mat.roughness = 0.30;
      mat.envMapIntensity = 0.22;
      mat.emissive.copy(COL_TEAM_RED);
      mat.emissiveIntensity = ROBOT_LED_EMISSIVE.gameplay.aux;
      mat.toneMapped = true;
      mat.side = THREE.FrontSide;
      mat.polygonOffset = true;
      mat.polygonOffsetFactor = -1;
      mat.polygonOffsetUnits = -2;
      break;
    }
    default: {
      mat.roughness = Math.max(0.28, mat.roughness);
      mat.envMapIntensity = Math.min(0.32, Math.max(0.18, mat.envMapIntensity));
      break;
    }
  }
  mat.needsUpdate = true;
}

function createOverheadBar(robotId: number): OverheadBarHandle {
  const mkSlot = () => {
    const canvas = createCanvas2D(320, 64);
    const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.minFilter = THREE.LinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.generateMipmaps = false;
    return { canvas, ctx, texture };
  };
  const s0 = mkSlot();
  const s1 = mkSlot();

  const mat = new THREE.SpriteMaterial({
    map: s0.texture,
    transparent: true,
    depthTest: true,
    depthWrite: false,
    toneMapped: false,
  });
  tagRobotDynamicCacheKey(mat, `robot-overhead-hp:${robotId}`);
  const sprite = new THREE.Sprite(mat);
  sprite.name = 'RobotOverheadHealthBar';
  sprite.userData.isOverheadHealthBar = true;
  sprite.userData.excludeFromIndustrialCamera = true;
  // Compact 5.0:1 low-profile broadcast bar matching backend/render/shaders/overhead.hlsl proportions
  sprite.scale.set(OVERHEAD_BAR_WIDTH_M, OVERHEAD_BAR_HEIGHT_M, 1);
  sprite.renderOrder = 20;

  return {
    sprite,
    canvases: [s0.canvas, s1.canvas],
    ctxs: [s0.ctx, s1.ctx],
    textures: [s0.texture, s1.texture],
    activeSlot: 0,
    texture: s0.texture,
    lastKey: '',
  };
}

function redrawOverheadBar(handle: OverheadBarHandle, robot: RenderRobotState): void {
  const isRespawning = robot.ledState === RobotLedState.Respawning;
  const offline =
    !isRespawning &&
    (!robot.isAlive ||
      robot.ledState === RobotLedState.CriticalOffline ||
      robot.ledState === RobotLedState.Off);
  const ratio = THREE.MathUtils.clamp(
    isRespawning ? robot.respawnProgress : robot.hpRatio,
    0,
    1,
  );
  const ratioBucket = Math.round(ratio * 100);
  const unit = robot.stickerNumber;
  const key = `${robot.team}|${unit}|${ratioBucket}|${offline ? 1 : 0}|${isRespawning ? 1 : 0}|${Math.round(robot.maxHp)}`;
  if (key === handle.lastKey) return;
  handle.lastKey = key;

  const nextSlot: 0 | 1 = handle.activeSlot === 0 ? 1 : 0;
  const ctx = handle.ctxs[nextSlot];
  if (!ctx) return;
  handle.activeSlot = nextSlot;
  const canvas = handle.canvases[nextSlot];
  const nextTex = handle.textures[nextSlot];
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);

  const isBlue = robot.team === 'blue';
  const primary = offline
    ? '#5b6472'
    : isRespawning
      ? OVERHEAD_BAR_GREEN_HEX
      : isBlue
        ? '#1898f6'
        : '#eb343d';
  const bright = offline
    ? '#768294'
    : isRespawning
      ? OVERHEAD_BAR_GREEN_BRIGHT_HEX
      : isBlue
        ? '#52c8ff'
        : '#ff5c62';
  const border = offline
    ? 'rgba(130, 144, 165, 0.65)'
    : isRespawning
      ? OVERHEAD_BAR_GREEN_BORDER
      : isBlue
        ? 'rgba(105, 194, 250, 0.85)'
        : 'rgba(245, 112, 118, 0.85)';

  const r = 8;
  ctx.fillStyle = 'rgba(10, 15, 24, 0.88)';
  ctx.strokeStyle = border;
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.roundRect(3, 3, w - 6, h - 6, r);
  ctx.fill();
  ctx.stroke();

  const badgeX = 9;
  const badgeY = 9;
  const badgeW = 56;
  const badgeH = h - 18;
  const gradBadge = ctx.createLinearGradient(badgeX, badgeY, badgeX, badgeY + badgeH);
  gradBadge.addColorStop(0, bright);
  gradBadge.addColorStop(1, primary);
  ctx.fillStyle = gradBadge;
  ctx.beginPath();
  ctx.roundRect(badgeX, badgeY, badgeW, badgeH, 5);
  ctx.fill();

  ctx.fillStyle = offline ? '#cbd5e1' : '#ffffff';
  ctx.font = 'bold 28px ui-sans-serif, system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const badgeText = unit === 7 ? 'AI' : String(unit);
  ctx.fillText(badgeText, badgeX + badgeW * 0.5, badgeY + badgeH * 0.54);

  const trackX = 74;
  const trackY = 13;
  const trackW = w - trackX - 11;
  const trackH = h - 26;

  ctx.fillStyle = 'rgba(24, 32, 46, 0.95)';
  ctx.beginPath();
  ctx.roundRect(trackX, trackY, trackW, trackH, 4);
  ctx.fill();

  const fillW = Math.max(0, Math.round(trackW * ratio));
  if (fillW > 0) {
    const gradFill = ctx.createLinearGradient(trackX, trackY, trackX, trackY + trackH);
    gradFill.addColorStop(0, bright);
    gradFill.addColorStop(1, primary);
    ctx.fillStyle = gradFill;
    ctx.beginPath();
    ctx.roundRect(trackX, trackY, fillW, trackH, 4);
    ctx.fill();
  }

  const segments = Math.max(4, Math.min(10, Math.round(Math.max(100, robot.maxHp) / 100)));
  ctx.strokeStyle = 'rgba(8, 12, 20, 0.78)';
  ctx.lineWidth = 2.5;
  for (let i = 1; i < segments; i++) {
    const sx = trackX + (trackW * i) / segments;
    ctx.beginPath();
    ctx.moveTo(sx, trackY + 1);
    ctx.lineTo(sx, trackY + trackH - 1);
    ctx.stroke();
  }

  nextTex.needsUpdate = true;
  handle.texture = nextTex;
  const mat = handle.sprite.material as THREE.SpriteMaterial;
  mat.map = nextTex;
  mat.needsUpdate = true;
}

function buildWireframePlaceholder(
  team: 'red' | 'blue',
  bodyHeightM: number,
): {
  group: THREE.Group;
  turret: THREE.Group;
  armorMats: THREE.MeshStandardMaterial[];
  wireMat: THREE.MeshBasicMaterial;
} {
  const group = new THREE.Group();
  const teamCol = team === 'red' ? COL_TEAM_RED : COL_TEAM_BLUE;

  const wireMat = new THREE.MeshBasicMaterial({
    color: team === 'red' ? 0xff4540 : 0x3088ff,
    wireframe: true,
    transparent: true,
    opacity: 0.75,
  });
  const coreMat = new THREE.MeshStandardMaterial({
    color: 0x161b24,
    roughness: 0.55,
    metalness: 0.3,
    transparent: true,
    opacity: 0.55,
  });
  const armorMat = new THREE.MeshStandardMaterial({
    color: COL_DIFFUSER_UNLIT.clone(),
    emissive: teamCol.clone(),
    emissiveIntensity: ROBOT_LED_EMISSIVE.gameplay.placeholderArmor,
    roughness: 0.25,
    metalness: 0.0,
  });

  const chassisH = Math.max(0.16, bodyHeightM * 0.38);
  const chassisGeo = new THREE.BoxGeometry(0.48, chassisH, 0.44);
  const chassisCore = new THREE.Mesh(chassisGeo, coreMat);
  chassisCore.position.y = chassisH * 0.5;
  group.add(chassisCore);

  const chassisWire = new THREE.Mesh(chassisGeo, wireMat);
  chassisWire.position.y = chassisH * 0.5;
  group.add(chassisWire);

  const armorBarGeo = new THREE.BoxGeometry(0.025, 0.075, 0.14);
  const barOffsets: Array<[number, number, number, number]> = [
    [0.25, chassisH * 0.5, 0, 0],
    [-0.25, chassisH * 0.5, 0, 0],
    [0, chassisH * 0.5, 0.23, Math.PI * 0.5],
    [0, chassisH * 0.5, -0.23, Math.PI * 0.5],
  ];
  for (const [x, y, z, ry] of barOffsets) {
    const bar = new THREE.Mesh(armorBarGeo, armorMat);
    bar.position.set(x, y, z);
    bar.rotation.y = ry;
    group.add(bar);
  }

  const turret = new THREE.Group();
  turret.position.y = chassisH + 0.08;
  const turretGeo = new THREE.BoxGeometry(0.24, 0.16, 0.22);
  turret.add(new THREE.Mesh(turretGeo, wireMat));

  const barrelGeo = new THREE.CylinderGeometry(0.016, 0.02, 0.34, 8);
  barrelGeo.rotateZ(-Math.PI * 0.5);
  const barrel = new THREE.Mesh(barrelGeo, armorMat);
  barrel.position.set(0.24, 0.01, 0);
  turret.add(barrel);

  group.add(turret);

  return { group, turret, armorMats: [armorMat], wireMat };
}

function disposeObjectTree(root: THREE.Object3D): void {
  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh) {
      obj.geometry?.dispose();
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const m of mats) {
        m?.dispose();
      }
    }
  });
}

/**
 * Purely data-driven robot visual manager.
 * Loads any robot package via `robots/<profileId>/robot.json` + `materials.json` + `robot.glb`,
 * synthesizes `TEXCOORD_0` UVs on UV-less `health_bar` / `plate` / `cnc` meshes, applies procedural
 * carbon-twill & brushed CNC finishes, renders instant tactical wireframe placeholders while streaming,
 * and seamlessly hot-swaps to full articulated GLB rigs with 2027 LI01 10-state LEDs and overhead HP bars.
 */
export class RobotVisualRigManager {
  private readonly loader: AssetModelLoader;
  private readonly container: THREE.Group;
  private readonly isWebGpu: boolean;
  private readonly maxAnisotropy: number;
  private finishTextures: ProceduralFinishTextures | null = null;
  private readonly contactShadowGeo: THREE.PlaneGeometry;
  private readonly contactShadowTex: THREE.CanvasTexture;

  private readonly profiles = new Map<string, LoadedRobotProfile>();
  private readonly loadingProfiles = new Map<string, Promise<LoadedRobotProfile | null>>();
  private readonly stickerTextures = new Map<number, THREE.Texture>();
  private readonly loadingStickers = new Set<number>();
  private readonly instances = new Map<number, RobotInstance>();
  private readonly seenRobotIds = new Set<number>();

  private envMap: THREE.Texture | null = null;
  private plateFinish: RobotPlateFinish = 'carbon';
  private cncFinish: RobotCncFinish = 'anodized';
  private overheadBarsSuppressed = false;
  private disposed = false;

  constructor(
    loader: AssetModelLoader,
    parentScene: THREE.Scene,
    isWebGpu = false,
    maxAnisotropy = 16,
  ) {
    this.loader = loader;
    this.isWebGpu = Boolean(isWebGpu);
    this.maxAnisotropy = Math.min(16, Math.max(1, maxAnisotropy));
    this.contactShadowGeo = new THREE.PlaneGeometry(1, 1);
    this.contactShadowGeo.rotateX(-Math.PI * 0.5);
    this.contactShadowTex = createContactShadowTexture();

    this.container = new THREE.Group();
    this.container.name = 'RobotsRoot';
    parentScene.add(this.container);
  }

  private getFinishTextures(): ProceduralFinishTextures {
    if (!this.finishTextures) {
      this.finishTextures = createProceduralFinishTextures(this.maxAnisotropy);
    }
    return this.finishTextures;
  }

  /**
   * Bind PMREM environment map explicitly on all robot PBR materials (including dark carbon,
   * anodized CNC, rubber, and unlit LED diffusers) so WebGPU (`three@0.175.0`) and WebGL2
   * honor per-material `envMapIntensity` identically.
   */
  setEnvironment(envMap: THREE.Texture | null): void {
    this.envMap = envMap;
    for (const inst of this.instances.values()) {
      for (const m of inst.envBoundMats) {
        bindMaterialEnvMap(m, envMap, this.isWebGpu);
      }
    }
  }

  /**
   * Explicitly suppress all overhead 3D HP bars (e.g., around offscreen industrial-camera
   * capture passes so aimbot sensor frames remain 100% uncontaminated, `MAD = 0.000`).
   */
  setOverheadBarsSuppressed(suppressed: boolean): void {
    this.overheadBarsSuppressed = suppressed;
    if (suppressed) {
      for (const inst of this.instances.values()) {
        inst.overheadBar.sprite.visible = false;
      }
    }
  }

  /** Dynamically update procedural robot plate / CNC surface finishes. */
  setSurfaceFinishes(plateFinish?: RobotPlateFinish, cncFinish?: RobotCncFinish): void {
    const nextPlate: RobotPlateFinish = plateFinish ?? 'carbon';
    const nextCnc: RobotCncFinish = cncFinish ?? 'anodized';
    const plateChanged = nextPlate !== this.plateFinish;
    const cncChanged = nextCnc !== this.cncFinish;
    if (!plateChanged && !cncChanged) return;

    this.plateFinish = nextPlate;
    this.cncFinish = nextCnc;

    for (const inst of this.instances.values()) {
      if (plateChanged && inst.plateMats.length > 0) {
        const finishTextures = this.getFinishTextures();
        for (const m of inst.plateMats) {
          applyPlateFinishStyle(m, this.plateFinish, finishTextures);
        }
      }
      if (cncChanged && inst.cncMats.length > 0) {
        const finishTextures = this.getFinishTextures();
        for (const m of inst.cncMats) {
          applyCncFinishStyle(m, this.cncFinish, finishTextures);
        }
      }
    }
  }

  /** Preload a robot profile (`robot.json`, `materials.json`, `physics/mujoco.xml`, `robot.glb`). */
  async ensureRobotModel(profileId: string, progress?: import('@/contracts').RobotModelProgress): Promise<void> {
    if (!profileId || this.profiles.has(profileId)) {
      progress?.('ready');
      return;
    }
    progress?.('loading');
    this.failedProfiles.delete(profileId);
    if (progress) this.observers.set(profileId, progress);
    try {
      const model = await this.loadProfileInternal(profileId);
      if (this.disposed) return;
      progress?.(model ? 'ready' : 'failed');
      if (!model) throw new Error(`Missing robot model: ${profileId}`);
    } finally {
      if (this.observers.get(profileId) === progress) this.observers.delete(profileId);
    }
  }

  private readonly observers = new Map<string, import('@/contracts').RobotModelProgress>();
  private readonly failedProfiles = new Set<string>();

  private loadProfileInternal(profileId: string): Promise<LoadedRobotProfile | null> {
    const existing = this.loadingProfiles.get(profileId);
    if (existing) return existing;
    const pending = this.readProfile(profileId).catch(async () => {
      await new Promise((done) => setTimeout(done, 250));
      return this.readProfile(profileId);
    }).catch((error) => {
      if (!this.disposed) {
        this.failedProfiles.add(profileId);
        console.warn(`[RobotVisualRig] Failed to load robot profile '${profileId}':`, error);
      }
      return null;
    }).finally(() => this.loadingProfiles.delete(profileId));
    this.loadingProfiles.set(profileId, pending);
    return pending;
  }

  private async readProfile(profileId: string): Promise<LoadedRobotProfile | null> {
    if (this.disposed) return null;
    const baseDir = `robots/${profileId}`;
    const manifest = await this.loader.loadJson<RobotManifestJson>(`${baseDir}/robot.json`);
    if (this.disposed) return null;
    const materialsRel = normalizeAssetPath(
      `${baseDir}/${manifest.materialsPath ?? 'model/materials.json'}`,
    );
    const visualRel = normalizeAssetPath(
      `${baseDir}/${manifest.visualPath ?? 'model/robot.glb'}`,
    );
    const physicsRel = normalizeAssetPath(
      `${baseDir}/${manifest.physicsPath ?? 'physics/mujoco.xml'}`,
    );

    const [materialsCfg, gltf, xmlText] = await Promise.all([
      this.loader.loadJson<RobotMaterialsJson>(materialsRel),
      this.loader.loadGlb(visualRel, () => this.observers.get(profileId)?.('decoding')),
      this.loader.loadText(physicsRel).catch(() => ''),
    ]);
    if (this.disposed) return null;

    const xmlPivotsThree = xmlText
      ? parseRobotXmlBodyPivots(xmlText)
      : new Map<string, THREE.Vector3>();
    const templateRoot = gltf.scene;
    templateRoot.updateMatrixWorld(true);
    const matMap = materialsCfg.materials ?? {};
    const ownedGeometries: THREE.BufferGeometry[] = [];
    const rearLedInverted = Boolean(manifest.mounts?.rearLed?.inverted);
    let detectedHealthUvReversed: boolean | null = null;

    // Synthesize missing/degenerate UVs once on template meshes (health_bar, plate, cnc)
    // using real-meter worldScale so quantized GLB links keep uniform weave density.
    templateRoot.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      obj.castShadow = true;
      obj.receiveShadow = true;

      const firstMat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
      if (!firstMat) return;
      const group = matMap[firstMat.name]?.materialGroup ?? inferMaterialGroupFromName(firstMat.name);
      if (group === 'health_bar') {
        synthesizeHealthBarUvs(obj, ownedGeometries);
        const detected = detectHealthBarUvReversed(obj);
        if (detected !== null) {
          detectedHealthUvReversed = detected;
        }
      } else if (group === 'plate') {
        synthesizeBoxProjectedUvs(obj, 39, ownedGeometries);
      } else if (group === 'cnc') {
        synthesizeBoxProjectedUvs(obj, 28, ownedGeometries);
      }
    });

    const bodyHeightM = manifest.standingPose?.bodyHeightM ?? 0.56;
    const baseHeightM =
      typeof manifest.standingPose?.baseHeightM === 'number' &&
      Number.isFinite(manifest.standingPose.baseHeightM)
        ? manifest.standingPose.baseHeightM
        : 0;
    const roofHeightM = Math.max(0.15, bodyHeightM - baseHeightM);
    const collisionRadiusM =
      typeof manifest.standingPose?.collisionRadiusM === 'number' &&
      Number.isFinite(manifest.standingPose.collisionRadiusM) &&
      manifest.standingPose.collisionRadiusM > 0.05
        ? manifest.standingPose.collisionRadiusM
        : 0.3;

    const loaded: LoadedRobotProfile = {
      profileId,
      manifest,
      materialsCfg,
      xmlPivotsThree,
      templateRoot,
      ownedGeometries,
      baseHeightM,
      bodyHeightM,
      roofHeightM,
      collisionRadiusM,
      rearLedInverted,
      healthBarUvReversed: detectedHealthUvReversed ?? rearLedInverted,
      gimbalYawJointName: manifest.joints?.gimbalYaw?.joint ?? null,
      gimbalPitchJointName: manifest.joints?.gimbalPitch?.joint ?? null,
      fpvMountLinkName: manifest.mounts?.fpv?.mountLink ?? null,
    };

    this.profiles.set(profileId, loaded);
    return loaded;
  }

  private ensureStickerTexture(stickerNum: number): THREE.Texture | null {
    const normalized = VALID_STICKER_NUMBERS.has(stickerNum) ? stickerNum : 3;
    const cached = this.stickerTextures.get(normalized);
    if (cached) return cached;
    if (!this.loadingStickers.has(normalized)) {
      this.loadingStickers.add(normalized);
      this.loader
        .loadTexture(`images/stickers/${normalized}.png`, {
          srgb: true,
          flipY: false,
          anisotropy: this.maxAnisotropy,
        })
        .then((tex) => {
          if (!this.disposed) {
            tex.wrapS = THREE.ClampToEdgeWrapping;
            tex.wrapT = THREE.ClampToEdgeWrapping;
            tex.anisotropy = this.maxAnisotropy;
            this.stickerTextures.set(normalized, tex);
          }
        })
        .catch(() => {
          // Keep embedded atlas slice fallback cleanly
        })
        .finally(() => {
          this.loadingStickers.delete(normalized);
        });
    }
    return null;
  }

  /**
   * Synchronize all active robots in the current frame:
   *  - Spawn/despawn instances by `robotId`
   *  - Seamless wireframe placeholder -> decoded GLB hot-swap
   *  - Update world pose, articulated links, 2027 LI01 10-state LEDs, stickers, and overhead HP bars
   */
  syncRobots(
    robots: readonly RenderRobotState[],
    timestampMs: number,
    showOverheadHealthBars: boolean,
    cameraMode: CameraMode,
    previewAimbotCamera: boolean,
  ): void {
    this.seenRobotIds.clear();
    const timeSec = timestampMs * 0.001;

    for (const r of robots) {
      this.seenRobotIds.add(r.robotId);
      const profile = this.profiles.get(r.profileId);

      if (!profile && r.profileId && !r.isPlaceholder && !this.failedProfiles.has(r.profileId)) {
        void this.loadProfileInternal(r.profileId);
      }

      const wantPlaceholder = Boolean(r.isPlaceholder) || !profile;
      let inst = this.instances.get(r.robotId);

      if (!inst) {
        inst = this.createInstance(r, wantPlaceholder ? null : profile ?? null);
        this.instances.set(r.robotId, inst);
        this.container.add(inst.root);
      } else if (
        inst.profileId !== r.profileId ||
        inst.isPlaceholderVisual !== wantPlaceholder
      ) {
        this.rebuildInstanceVisual(inst, r, wantPlaceholder ? null : profile ?? null);
      }

      inst.root.userData.robotId = r.robotId;
      inst.root.userData.isLocalPlayer = Boolean(r.isLocalPlayer);
      mujocoPosToThree(r.position, inst.root.position);
      mujocoQuatToThree(r.orientation, inst.root.quaternion);

      // Native CameraMode: 1 = FPV, 2 = TPV, 3 = Broadcast, 4 = TopDown, 5 = FreeFly
      const hideEntireSelf = r.isLocalPlayer && previewAimbotCamera;
      const hideFpvMount = r.isLocalPlayer && cameraMode === 1;
      inst.visualContainer.visible = !hideEntireSelf;

      if (inst.isPlaceholderVisual) {
        if (inst.placeholderTurret) {
          mujocoGimbalToThreeQuat(r.gimbalYawRad, r.gimbalPitchRad, inst.placeholderTurret.quaternion);
        }
        const teamCol = r.team === 'red' ? COL_TEAM_RED : COL_TEAM_BLUE;
        if (inst.placeholderWireMat) {
          inst.placeholderWireMat.color.set(r.team === 'red' ? 0xff4540 : 0x3088ff);
        }
        for (const mat of inst.placeholderArmorMats) {
          mat.emissive.copy(r.ledState === RobotLedState.Off ? COL_OFF : teamCol);
          mat.emissiveIntensity =
            r.ledState === RobotLedState.Off
              ? 0
              : previewAimbotCamera
                ? ROBOT_LED_EMISSIVE.aimbotPreview.placeholderArmor
                : ROBOT_LED_EMISSIVE.gameplay.placeholderArmor;
        }
      } else if (profile) {
        for (const link of inst.links) {
          let q = r.joints[link.joint];
          if (q === undefined) {
            if (profile.gimbalYawJointName && link.joint === profile.gimbalYawJointName) {
              q = r.gimbalYawRad;
            } else if (profile.gimbalPitchJointName && link.joint === profile.gimbalPitchJointName) {
              q = r.gimbalPitchRad;
            } else {
              q = link.rest;
            }
          }
          const scaled = q * link.scale;
          if (link.slide) {
            link.pivotNode.position.copy(link.restPos).addScaledVector(link.axis, scaled);
          } else {
            _tmpQuat.setFromAxisAngle(link.axis, scaled);
            link.pivotNode.quaternion.copy(link.restQuat).multiply(_tmpQuat);
          }
          if (link.isFpvMount) {
            link.pivotNode.visible = !hideFpvMount;
          }
        }

        this.applyStickerNumber(inst, r.stickerNumber);
        this.updateRobotLeds(inst, r, timeSec, previewAimbotCamera);
      }

      // Soft radial contact shadow decal anchored on the court floor under chassis;
      // fades smoothly over heightAboveFloor 0..0.35 m during jumps or elevated ramps.
      const heightAboveFloor = Math.max(0, inst.root.position.y - inst.baseHeightM);
      const shadowFade =
        1 - THREE.MathUtils.smoothstep(heightAboveFloor, 0.0, CONTACT_SHADOW_FADE_HEIGHT_M);
      const shadowOpacity = CONTACT_SHADOW_BASE_OPACITY * shadowFade;
      const showShadow = !hideEntireSelf && shadowOpacity > 0.005;
      inst.contactShadowMesh.visible = showShadow;
      if (showShadow) {
        inst.contactShadowMat.opacity = shadowOpacity;
        _tmpInvQuat.copy(inst.root.quaternion).invert();
        inst.contactShadowMesh.quaternion.copy(_tmpInvQuat);
        _tmpVec
          .set(0, CONTACT_SHADOW_FLOOR_Y_M - inst.root.position.y, 0)
          .applyQuaternion(_tmpInvQuat);
        inst.contactShadowMesh.position.copy(_tmpVec);
        const scaleD =
          inst.contactShadowDiameterM *
          (1 + Math.min(heightAboveFloor, CONTACT_SHADOW_FADE_HEIGHT_M) * 0.42);
        inst.contactShadowMesh.scale.set(scaleD, 1, scaleD);
      }

      // Low-hanging overhead 3D HP bar: hidden for local self robot and ALWAYS hidden on industrial camera (MAD = 0.000)
      const showBar =
        showOverheadHealthBars &&
        !this.overheadBarsSuppressed &&
        !previewAimbotCamera &&
        !hideEntireSelf &&
        !hideFpvMount &&
        !r.isLocalPlayer;
      inst.overheadBar.sprite.visible = showBar;
      if (showBar) {
        // Keep the bar vertically centered straight above the turret roof in world +Y even on slopes
        _tmpInvQuat.copy(inst.root.quaternion).invert();
        _tmpVec
          .set(0, inst.roofHeightM + OVERHEAD_BAR_ROOF_CLEARANCE_M, 0)
          .applyQuaternion(_tmpInvQuat);
        inst.overheadBar.sprite.position.copy(_tmpVec);
        redrawOverheadBar(inst.overheadBar, r);
      }
    }

    for (const [robotId, inst] of this.instances) {
      if (!this.seenRobotIds.has(robotId)) {
        this.disposeInstance(inst);
        this.instances.delete(robotId);
      }
    }
  }

  private createInstance(
    robot: RenderRobotState,
    profile: LoadedRobotProfile | null,
  ): RobotInstance {
    const root = new THREE.Group();
    root.name = `Robot_${robot.robotId}`;
    root.userData.robotId = robot.robotId;
    root.userData.isLocalPlayer = Boolean(robot.isLocalPlayer);
    const visualContainer = new THREE.Group();
    root.add(visualContainer);

    const overheadBar = createOverheadBar(robot.robotId);
    root.add(overheadBar.sprite);

    const contactShadowMat = new THREE.MeshBasicMaterial({
      map: this.contactShadowTex,
      transparent: true,
      opacity: CONTACT_SHADOW_BASE_OPACITY,
      blending: THREE.NormalBlending,
      depthTest: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
      toneMapped: false,
    });
    const contactShadowMesh = new THREE.Mesh(this.contactShadowGeo, contactShadowMat);
    contactShadowMesh.name = 'RobotContactShadow';
    contactShadowMesh.castShadow = false;
    contactShadowMesh.receiveShadow = false;
    contactShadowMesh.renderOrder = 3;
    contactShadowMesh.userData.isContactShadow = true;
    root.add(contactShadowMesh);

    const inst: RobotInstance = {
      robotId: robot.robotId,
      profileId: robot.profileId,
      root,
      visualContainer,
      isPlaceholderVisual: !profile,
      placeholderTurret: null,
      placeholderArmorMats: [],
      placeholderWireMat: null,
      links: [],
      plateMats: [],
      cncMats: [],
      envBoundMats: [],
      armorLedMats: [],
      healthBarMats: [],
      auxLedMats: [],
      stickerMats: [],
      stickerBaseMaps: new Map<THREE.MeshStandardMaterial, THREE.Texture | null>(),
      ownedAtlasSlices: new Set<THREE.Texture>(),
      appliedStickerNum: -1,
      baseHeightM: profile?.baseHeightM ?? 0,
      bodyHeightM: profile?.bodyHeightM ?? 0.56,
      roofHeightM: profile?.roofHeightM ?? 0.36,
      contactShadowDiameterM: Math.max(0.42, (profile?.collisionRadiusM ?? 0.3) * 2.6),
      contactShadowMesh,
      contactShadowMat,
      rearLedInverted: profile?.rearLedInverted ?? false,
      healthBarUvReversed: profile?.healthBarUvReversed ?? false,
      overheadBar,
      healthStrip: null,
    };

    this.populateInstanceVisual(inst, robot, profile);
    return inst;
  }

  private rebuildInstanceVisual(
    inst: RobotInstance,
    robot: RenderRobotState,
    profile: LoadedRobotProfile | null,
  ): void {
    this.disposeOwnedAtlasSlices(inst);
    while (inst.visualContainer.children.length > 0) {
      const child = inst.visualContainer.children[0];
      inst.visualContainer.remove(child);
      if (inst.isPlaceholderVisual) {
        disposeObjectTree(child);
      } else {
        child.traverse((obj) => {
          if (obj instanceof THREE.Mesh) {
            const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
            for (const m of mats) m?.dispose();
          }
        });
      }
    }

    inst.profileId = robot.profileId;
    inst.isPlaceholderVisual = !profile;
    inst.placeholderTurret = null;
    inst.placeholderArmorMats = [];
    inst.placeholderWireMat = null;
    inst.links = [];
    inst.plateMats = [];
    inst.cncMats = [];
    inst.envBoundMats = [];
    inst.armorLedMats = [];
    inst.healthBarMats = [];
    inst.auxLedMats = [];
    inst.stickerMats = [];
    inst.stickerBaseMaps.clear();
    inst.appliedStickerNum = -1;
    inst.baseHeightM = profile?.baseHeightM ?? 0;
    inst.bodyHeightM = profile?.bodyHeightM ?? 0.56;
    inst.roofHeightM = profile?.roofHeightM ?? 0.36;
    inst.contactShadowDiameterM = Math.max(0.42, (profile?.collisionRadiusM ?? 0.3) * 2.6);
    inst.rearLedInverted = profile?.rearLedInverted ?? false;
    inst.healthBarUvReversed = profile?.healthBarUvReversed ?? false;
    if (inst.healthStrip) {
      inst.healthStrip.lastKey = '';
    }

    this.populateInstanceVisual(inst, robot, profile);
  }

  private populateInstanceVisual(
    inst: RobotInstance,
    robot: RenderRobotState,
    profile: LoadedRobotProfile | null,
  ): void {
    if (!profile) {
      const ph = buildWireframePlaceholder(robot.team, inst.bodyHeightM);
      inst.visualContainer.add(ph.group);
      inst.placeholderTurret = ph.turret;
      inst.placeholderArmorMats = ph.armorMats;
      inst.placeholderWireMat = ph.wireMat;
      return;
    }

    const cloned = profile.templateRoot.clone(true);
    const matMap = profile.materialsCfg.materials ?? {};
    const finishTextures = this.getFinishTextures();
    const clonedMatCache = new Map<THREE.Material, THREE.Material>();

    cloned.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      obj.castShadow = true;
      obj.receiveShadow = true;

      const remap = (src: THREE.Material): THREE.Material => {
        const already = clonedMatCache.get(src);
        if (already) return already;
        const copy = src.clone();
        clonedMatCache.set(src, copy);

        if (copy instanceof THREE.MeshStandardMaterial) {
          const entry = matMap[copy.name];
          const group = entry?.materialGroup ?? inferMaterialGroupFromName(copy.name);
          tuneRobotMaterial(copy, group, this.plateFinish, this.cncFinish, finishTextures);
          if (group === 'health_bar') {
            // Clear any GLB dummy textures so Three.js r175 WebGPU TextureNode.getUniformHash()
            // never aliases emissiveMap to a shared 1x1 white map, and isolate each robot instance's
            // material cache key before bindMaterialEnvMap appends `|env:<id>`.
            copy.map = null;
            copy.roughnessMap = null;
            copy.metalnessMap = null;
            tagRobotDynamicCacheKey(copy, `robot-hp-strip:${inst.robotId}`);
          }
          if (copy.map) {
            copy.map.anisotropy = this.maxAnisotropy;
          }
          bindMaterialEnvMap(copy, this.envMap, this.isWebGpu);
          inst.envBoundMats.push(copy);
          if (group === 'plate') {
            inst.plateMats.push(copy);
          } else if (group === 'cnc') {
            inst.cncMats.push(copy);
          } else if (group === 'armor_led') {
            inst.armorLedMats.push(copy);
          } else if (group === 'health_bar') {
            inst.healthBarMats.push(copy);
          } else if (group === 'aux_led') {
            inst.auxLedMats.push(copy);
          } else if (group === 'sticker') {
            inst.stickerMats.push(copy);
            inst.stickerBaseMaps.set(copy, copy.map ?? null);
          }
        }
        return copy;
      };

      if (Array.isArray(obj.material)) {
        obj.material = obj.material.map(remap);
      } else if (obj.material) {
        obj.material = remap(obj.material);
      }
    });

    // Attach double-buffered DataTexture health strip to health_bar materials
    if (inst.healthBarMats.length > 0 && !inst.healthStrip) {
      inst.healthStrip = createRobotHealthStrip();
    }
    if (inst.healthStrip) {
      const activeTex = inst.healthStrip.textures[inst.healthStrip.activeSlot];
      for (const m of inst.healthBarMats) {
        m.emissiveMap = activeTex;
        m.needsUpdate = true;
      }
    }

    const linksCfg = profile.materialsCfg.links ?? {};
    const namedNodes = new Map<string, THREE.Object3D>();
    cloned.traverse((obj) => {
      if (obj.name) namedNodes.set(obj.name, obj);
    });

    for (const [linkName, cfg] of Object.entries(linksCfg)) {
      const node = namedNodes.get(linkName);
      if (!node) continue;

      const axis = new THREE.Vector3(cfg.axis[0], cfg.axis[1], cfg.axis[2]);
      if (axis.lengthSq() < 1e-12) continue;
      axis.normalize();

      let pivotNode: THREE.Object3D = node;
      const xmlPivot = profile.xmlPivotsThree.get(linkName);
      const hasNonUnitScale =
        Math.abs(node.scale.x - 1) > 1e-3 ||
        Math.abs(node.scale.y - 1) > 1e-3 ||
        Math.abs(node.scale.z - 1) > 1e-3;
      const pivotDiffers = xmlPivot ? node.position.distanceToSquared(xmlPivot) > 1e-7 : false;

      if (xmlPivot && (hasNonUnitScale || pivotDiffers) && node.parent) {
        const parent = node.parent;
        const pivotGroup = new THREE.Group();
        pivotGroup.name = `${linkName}__pivot`;
        pivotGroup.position.copy(xmlPivot);
        parent.add(pivotGroup);
        parent.remove(node);
        node.position.sub(xmlPivot);
        pivotGroup.add(node);
        pivotNode = pivotGroup;
      }

      inst.links.push({
        nodeName: linkName,
        pivotNode,
        restPos: pivotNode.position.clone(),
        restQuat: pivotNode.quaternion.clone(),
        joint: cfg.joint,
        axis,
        scale: Number.isFinite(cfg.scale) ? cfg.scale : 1,
        slide: Boolean(cfg.slide),
        rest: Number.isFinite(cfg.rest) ? cfg.rest : 0,
        isFpvMount: Boolean(profile.fpvMountLinkName && linkName === profile.fpvMountLinkName),
      });
    }

    inst.visualContainer.add(cloned);
  }

  private disposeOwnedAtlasSlices(inst: RobotInstance): void {
    for (const tex of inst.ownedAtlasSlices) {
      tex.dispose();
    }
    inst.ownedAtlasSlices.clear();
  }

  private applyStickerNumber(inst: RobotInstance, stickerNumber: number): void {
    if (inst.stickerMats.length === 0) return;
    const normalized = VALID_STICKER_NUMBERS.has(stickerNumber) ? stickerNumber : 3;
    const dedicatedTex = this.ensureStickerTexture(normalized);

    if (dedicatedTex && inst.appliedStickerNum !== normalized) {
      for (const mat of inst.stickerMats) {
        const prevMap = mat.map;
        mat.map = dedicatedTex;
        mat.needsUpdate = true;
        if (prevMap && inst.ownedAtlasSlices.has(prevMap)) {
          prevMap.dispose();
          inst.ownedAtlasSlices.delete(prevMap);
        }
      }
      this.disposeOwnedAtlasSlices(inst);
      inst.appliedStickerNum = normalized;
      return;
    }

    if (inst.appliedStickerNum !== -normalized && !dedicatedTex) {
      const col = normalized === 7 ? 5 : normalized - 1;
      const prevSlices = Array.from(inst.ownedAtlasSlices);
      inst.ownedAtlasSlices.clear();
      for (const mat of inst.stickerMats) {
        const sourceAtlas = inst.stickerBaseMaps.get(mat) ?? mat.map;
        if (sourceAtlas) {
          const atlasSlice = sourceAtlas.clone();
          atlasSlice.anisotropy = this.maxAnisotropy;
          atlasSlice.wrapS = THREE.ClampToEdgeWrapping;
          atlasSlice.wrapT = THREE.ClampToEdgeWrapping;
          atlasSlice.minFilter = THREE.LinearMipmapLinearFilter;
          atlasSlice.magFilter = THREE.LinearFilter;
          atlasSlice.needsUpdate = true;
          atlasSlice.repeat.set(0.984 / 6, 1);
          atlasSlice.offset.set((col + 0.008) / 6, 0);
          mat.map = atlasSlice;
          mat.needsUpdate = true;
          inst.ownedAtlasSlices.add(atlasSlice);
        }
      }
      for (const oldSlice of prevSlices) {
        oldSlice.dispose();
      }
      inst.appliedStickerNum = -normalized;
    }
  }

  /**
   * Drive official 2027 LI01 10-state mutually exclusive LED logic (`RobotLedState` 0..8,
   * with `Healing` distinguishing partial-HP forward sweep vs full-HP steady green) matching
   * `backend/render/shaders/props.hlsli:82-112` 1:1 — strictly ZERO yellow blinking.
   */
  private updateRobotLeds(
    inst: RobotInstance,
    robot: RenderRobotState,
    timeSec: number,
    previewAimbotCamera: boolean,
  ): void {
    const teamCol = robot.team === 'red' ? COL_TEAM_RED : COL_TEAM_BLUE;
    const state = robot.ledState;
    const palette = previewAimbotCamera
      ? ROBOT_LED_EMISSIVE.aimbotPreview
      : ROBOT_LED_EMISSIVE.gameplay;
    const baseArmor = palette.armor;
    const baseBar = palette.healthBar;
    const baseAux = palette.aux;

    // 1. Armor plate LEDs (`lightsOn` rail: off when dead, Off, CriticalOffline, or Respawning)
    const armorOn =
      robot.isAlive &&
      state !== RobotLedState.Off &&
      state !== RobotLedState.CriticalOffline &&
      state !== RobotLedState.Respawning;

    for (const mat of inst.armorLedMats) {
      if (armorOn) {
        mat.emissive.copy(teamCol);
        mat.emissiveIntensity = baseArmor;
        mat.color.copy(teamCol).multiplyScalar(0.16);
      } else {
        mat.emissive.copy(COL_OFF);
        mat.emissiveIntensity = 0;
        mat.color.copy(COL_DIFFUSER_UNLIT);
      }
    }

    // 2. LI01 rear continuous main HP strip & outer-ledge dual aux strips (exact 10 states, ZERO yellow blink)
    const teamRailOn = robot.isAlive && state !== RobotLedState.Off;
    let auxCol = teamCol;
    let auxIntensity = teamRailOn ? baseAux : 0;
    let barCol = teamCol;
    let barIntensity = teamRailOn ? baseBar : 0;
    let barFraction = THREE.MathUtils.clamp(robot.hpRatio, 0, 1);
    let wavePhase = -1;
    let unidirectional = false;

    switch (state) {
      case RobotLedState.Normal:
        // State 1: Normal symmetric team HP bar + steady team aux strips
        auxCol = teamCol;
        auxIntensity = teamRailOn ? baseAux : 0;
        barCol = teamCol;
        barIntensity = teamRailOn ? baseBar : 0;
        break;

      case RobotLedState.Buff: {
        // State 2: Attack/Defense/Cooling buff — symmetric team HP bar + 4 Hz WHITE aux flash
        const flashPhase = ((timeSec * 4) % 1 + 1) % 1;
        const flashOn = flashPhase < 0.55;
        auxCol = flashOn ? COL_WHITE : COL_OFF;
        auxIntensity = flashOn ? palette.auxWhite : 0;
        barCol = teamCol;
        barIntensity = teamRailOn ? baseBar : 0;
        break;
      }

      case RobotLedState.Invulnerable: {
        // State 3: Invulnerable — symmetric team HP bar + 8 Hz WHITE aux flash
        const flashPhase = ((timeSec * 8) % 1 + 1) % 1;
        const flashOn = flashPhase < 0.55;
        auxCol = flashOn ? COL_WHITE : COL_OFF;
        auxIntensity = flashOn ? palette.auxWhite : 0;
        barCol = teamCol;
        barIntensity = teamRailOn ? baseBar : 0;
        break;
      }

      case RobotLedState.CriticalOffline:
        // State 4: Critical offline / disconnected — FULL SOLID YELLOW main + aux (ZERO blinking, armor OFF)
        auxCol = COL_REAR_YELLOW;
        auxIntensity = baseAux;
        barCol = COL_REAR_YELLOW;
        barIntensity = baseBar;
        barFraction = 1.0;
        break;

      case RobotLedState.Off:
        // State 5: Dead without respawn timer / powered off — everything OFF
        auxCol = COL_OFF;
        auxIntensity = 0;
        barCol = COL_OFF;
        barIntensity = 0;
        barFraction = 0;
        break;

      case RobotLedState.Warning:
        // State 6: General fault (overheat / motor / warning) — normal team HP bar + SOLID YELLOW aux only (ZERO blinking)
        auxCol = COL_REAR_YELLOW;
        auxIntensity = baseAux;
        barCol = teamCol;
        barIntensity = teamRailOn ? baseBar : 0;
        break;

      case RobotLedState.Healing:
        // States 7 & 8: Alive healing — SOLID GREEN aux + green main bar
        //   - hpRatio >= 1.0 (full-HP supply): 100% solid full green (no sweep)
        //   - hpRatio < 1.0 (recovering HP): unidirectional periodic forward green sweep (1.1s period)
        auxCol = COL_REAR_GREEN;
        auxIntensity = baseAux;
        barCol = COL_REAR_GREEN;
        unidirectional = true;
        if (barFraction >= 0.999) {
          barFraction = 1.0;
          barIntensity = baseBar;
          wavePhase = -1;
        } else {
          barIntensity = palette.healingWavePeak;
          wavePhase = ((timeSec / 1.1) % 1 + 1) % 1;
        }
        break;

      case RobotLedState.Respawning:
        // State 9: Respawning — SOLID GREEN aux + unidirectional green progress bar (no sweep, armor OFF)
        auxCol = COL_REAR_GREEN;
        auxIntensity = baseAux;
        barCol = COL_REAR_GREEN;
        barIntensity = baseBar;
        barFraction = THREE.MathUtils.clamp(robot.respawnProgress, 0, 1);
        unidirectional = true;
        break;

      case RobotLedState.Penalty:
        // State 10: Referee penalty — FULL SOLID YELLOW main + aux (ZERO blinking)
        auxCol = COL_REAR_YELLOW;
        auxIntensity = baseAux;
        barCol = COL_REAR_YELLOW;
        barIntensity = baseBar;
        barFraction = 1.0;
        break;
    }

    for (const mat of inst.auxLedMats) {
      mat.emissive.copy(auxCol);
      mat.emissiveIntensity = auxIntensity;
      if (auxIntensity > 0) {
        mat.color.copy(auxCol).multiplyScalar(0.16);
      } else {
        mat.color.copy(COL_DIFFUSER_UNLIT);
      }
    }

    for (const mat of inst.healthBarMats) {
      mat.emissive.copy(barCol);
      mat.emissiveIntensity = barFraction > 0.001 ? barIntensity : 0;
      // Keep unlit strip sections dark smoked acrylic; lit regions glow via emissive * emissiveMap
      mat.color.copy(COL_DIFFUSER_UNLIT);
    }

    this.redrawHealthStrip(
      inst,
      barFraction,
      wavePhase,
      unidirectional,
      inst.healthBarUvReversed,
    );
  }

  private redrawHealthStrip(
    inst: RobotInstance,
    fraction: number,
    wavePhase: number,
    unidirectional: boolean,
    uvReversed: boolean,
  ): void {
    const strip = inst.healthStrip;
    if (!strip) return;

    const fracBucket = Math.round(THREE.MathUtils.clamp(fraction, 0, 1) * 100);
    const waveBucket = wavePhase >= 0 ? Math.round(wavePhase * 32) % 32 : -1;
    const key = `${fracBucket}|${waveBucket}|${unidirectional ? 1 : 0}|${uvReversed ? 1 : 0}`;
    if (key === strip.lastKey) return;
    strip.lastKey = key;

    const nextSlot: 0 | 1 = strip.activeSlot === 0 ? 1 : 0;
    strip.activeSlot = nextSlot;
    const data = strip.buffers[nextSlot];
    const w = strip.width;
    const h = strip.height;
    const quantFrac = fracBucket / 100;
    const quantWave = waveBucket >= 0 ? waveBucket / 32 : -1;

    for (let x = 0; x < w; x++) {
      const u = (x + 0.5) / w;
      const mask = evaluateHealthStripMask(u, quantFrac, quantWave, unidirectional, uvReversed);
      const byte = Math.round(THREE.MathUtils.clamp(mask, 0, 1) * 255);
      for (let y = 0; y < h; y++) {
        const idx = (y * w + x) * 4;
        data[idx] = byte;
        data[idx + 1] = byte;
        data[idx + 2] = byte;
        data[idx + 3] = 255;
      }
    }

    const nextTex = strip.textures[nextSlot];
    nextTex.needsUpdate = true;
    for (const mat of inst.healthBarMats) {
      mat.emissiveMap = nextTex;
      mat.needsUpdate = true;
    }
  }

  private disposeInstance(inst: RobotInstance): void {
    this.container.remove(inst.root);
    this.disposeOwnedAtlasSlices(inst);
    inst.stickerBaseMaps.clear();
    if (inst.isPlaceholderVisual) {
      disposeObjectTree(inst.visualContainer);
    } else {
      inst.visualContainer.traverse((obj) => {
        if (obj instanceof THREE.Mesh) {
          const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
          for (const m of mats) m?.dispose();
        }
      });
    }
    inst.overheadBar.textures[0].dispose();
    inst.overheadBar.textures[1].dispose();
    (inst.overheadBar.sprite.material as THREE.SpriteMaterial).dispose();
    inst.contactShadowMat.dispose();
    if (inst.healthStrip) {
      inst.healthStrip.textures[0].dispose();
      inst.healthStrip.textures[1].dispose();
      inst.healthStrip = null;
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const inst of this.instances.values()) {
      this.disposeInstance(inst);
    }
    this.instances.clear();
    this.seenRobotIds.clear();
    for (const prof of this.profiles.values()) {
      for (const geo of prof.ownedGeometries) {
        geo.dispose();
      }
    }
    this.profiles.clear();
    this.loadingProfiles.clear();
    this.failedProfiles.clear();
    this.observers.clear();
    this.stickerTextures.clear();
    this.loadingStickers.clear();

    this.contactShadowGeo.dispose();
    this.contactShadowTex.dispose();
    if (this.finishTextures) {
      this.finishTextures.carbonAlbedo?.dispose();
      this.finishTextures.carbonNormal.dispose();
      this.finishTextures.carbonRoughness.dispose();
      this.finishTextures.cncNormal.dispose();
      this.finishTextures.cncRoughness.dispose();
      this.finishTextures = null;
    }
  }
}

function inferMaterialGroupFromName(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot >= 0 && dot + 1 < name.length) {
    return name.slice(dot + 1);
  }
  return '';
}

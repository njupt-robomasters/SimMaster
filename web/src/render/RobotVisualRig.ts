import * as THREE from 'three';
import {
  RobotLedState,
  type CameraMode,
  type RenderRobotState,
  type RobotCncFinish,
  type RobotPlateFinish,
} from '@/contracts';
import { AssetModelLoader, normalizeAssetPath } from './AssetModelLoader';
import {
  mujocoGimbalToThreeQuat,
  mujocoPosToThree,
  mujocoQuatToThree,
} from './CoordinateTransform';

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
  bodyHeightM: number;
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
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D | null;
  texture: THREE.CanvasTexture;
  lastKey: string;
}

interface ProceduralFinishTextures {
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
  metallicMats: THREE.MeshStandardMaterial[];
  armorLedMats: THREE.MeshStandardMaterial[];
  healthBarMats: THREE.MeshStandardMaterial[];
  auxLedMats: THREE.MeshStandardMaterial[];
  stickerMats: THREE.MeshStandardMaterial[];
  appliedStickerNum: number;
  bodyHeightM: number;
  overheadBar: OverheadBarHandle;
  healthStripCanvas: HTMLCanvasElement | null;
  healthStripTex: THREE.CanvasTexture | null;
  lastHealthStripKey: string;
}

const VALID_STICKER_NUMBERS = new Set([1, 2, 3, 4, 5, 7]);

// Deep saturated team & LI01 indicator colors matching SimRender/shaders/props.hlsli:75-77
const COL_TEAM_RED = new THREE.Color(1.0, 0.005, 0.002);
const COL_TEAM_BLUE = new THREE.Color(0.006, 0.06, 1.0);
const COL_GOLD = new THREE.Color(1.0, 0.72, 0.04);
const COL_CYAN = new THREE.Color(0.02, 0.92, 1.0);
const COL_AMBER = new THREE.Color(1.0, 0.65, 0.01);
const COL_GREEN = new THREE.Color(0.02, 1.0, 0.08);
const COL_RED_ALERT = new THREE.Color(1.0, 0.05, 0.02);
const COL_OFF = new THREE.Color(0.0, 0.0, 0.0);
const COL_DIFFUSER_UNLIT = new THREE.Color(0.018, 0.020, 0.026);

const _tmpQuat = new THREE.Quaternion();
const _tmpEmissive = new THREE.Color();

function createCanvas2D(width: number, height: number): HTMLCanvasElement {
  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }
  return { width, height, getContext: () => null } as unknown as HTMLCanvasElement;
}

/**
 * Generate cached procedural tileable 2x2 carbon-twill and brushed anodized CNC
 * normal & roughness maps (matching SimRender/shaders/material.hlsli carbonTwill + surfaceGrain).
 */
function createProceduralFinishTextures(maxAnisotropy: number): ProceduralFinishTextures {
  const size = 256;

  // 1. Carbon 2x2 twill normal & roughness maps
  const cNormCanvas = createCanvas2D(size, size);
  const cRoughCanvas = createCanvas2D(size, size);
  const cNormCtx = typeof cNormCanvas.getContext === 'function' ? cNormCanvas.getContext('2d') : null;
  const cRoughCtx = typeof cRoughCanvas.getContext === 'function' ? cRoughCanvas.getContext('2d') : null;

  if (cNormCtx && cRoughCtx && typeof ImageData !== 'undefined') {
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
        const slope = Math.cos(u * Math.PI) * 0.42;
        const crossSlope = Math.cos(v * Math.PI) * 0.14;
        const nx = phase ? slope : crossSlope;
        const ny = phase ? crossSlope : slope;
        const nz = Math.sqrt(Math.max(0.1, 1 - nx * nx - ny * ny));
        const idx = (y * size + x) * 4;
        nImg.data[idx] = Math.round((nx * 0.5 + 0.5) * 255);
        nImg.data[idx + 1] = Math.round((ny * 0.5 + 0.5) * 255);
        nImg.data[idx + 2] = Math.round((nz * 0.5 + 0.5) * 255);
        nImg.data[idx + 3] = 255;

        // Roughness variation: alternating warp/weft sheen (0.78..1.0 multiplier -> 0.30..0.38 effective)
        const crown = Math.sin(u * Math.PI);
        const roughVal = phase ? 0.80 + 0.16 * (1 - crown) : 0.88 + 0.12 * (1 - crown);
        const rByte = Math.round(THREE.MathUtils.clamp(roughVal, 0, 1) * 255);
        rImg.data[idx] = rByte;
        rImg.data[idx + 1] = rByte;
        rImg.data[idx + 2] = rByte;
        rImg.data[idx + 3] = 255;
      }
    }
    cNormCtx.putImageData(nImg, 0, 0);
    cRoughCtx.putImageData(rImg, 0, 0);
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

        const rVal = THREE.MathUtils.clamp(0.86 + cur * 0.10 + fine * 0.5, 0.72, 1.0);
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

  const setup = (canvas: HTMLCanvasElement): THREE.CanvasTexture => {
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.NoColorSpace;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.anisotropy = maxAnisotropy;
    tex.needsUpdate = true;
    return tex;
  };

  return {
    carbonNormal: setup(cNormCanvas),
    carbonRoughness: setup(cRoughCanvas),
    cncNormal: setup(mNormCanvas),
    cncRoughness: setup(mRoughCanvas),
  };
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

/**
 * Synthesize `TEXCOORD_0` UVs on UV-less or zero-UV `health_bar` meshes from vertex local Z span
 * (`u = (z - minZ) / (maxZ - minZ)`, `v = 0.5`), matching `SimRender/assets/resident.cpp:222` & `props.hlsli:260`.
 */
function synthesizeHealthBarUvs(mesh: THREE.Mesh, ownedGeometries: THREE.BufferGeometry[]): void {
  const geo = mesh.geometry;
  if (!geo || hasUsableUvs(geo)) return;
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
    uvs[i * 2] = (posAttr.getZ(i) - minZ) / span;
    uvs[i * 2 + 1] = 0.5;
  }
  cloned.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  mesh.geometry = cloned;
  ownedGeometries.push(cloned);
}

/**
 * Synthesize object-space box-projected UVs for UV-less CAD `plate` and `cnc` meshes so procedural
 * carbon-twill and brushed-CNC normal/roughness maps render cleanly without stretching.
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

  const cloned = geo.clone();
  const uvs = new Float32Array(posAttr.count * 2);
  for (let i = 0; i < posAttr.count; i++) {
    const x = posAttr.getX(i);
    const y = posAttr.getY(i);
    const z = posAttr.getZ(i);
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
  // Calibrated dark matte carbon & optional plate finishes matching native 05-native contrast
  switch (finish) {
    case 'matte':
      mat.color.setRGB(0.020, 0.024, 0.030);
      mat.metalness = 0.04;
      mat.roughness = 0.72;
      mat.normalMap = null;
      mat.roughnessMap = null;
      mat.envMapIntensity = 0.30;
      break;
    case 'green':
      mat.color.setRGB(0.088, 0.349, 0.194);
      mat.metalness = 0.03;
      mat.roughness = 0.50;
      mat.normalMap = null;
      mat.roughnessMap = null;
      mat.envMapIntensity = 0.36;
      break;
    case 'amber':
      mat.color.setRGB(0.741, 0.394, 0.064);
      mat.metalness = 0.03;
      mat.roughness = 0.44;
      mat.normalMap = null;
      mat.roughnessMap = null;
      mat.envMapIntensity = 0.40;
      break;
    case 'carbon':
    default:
      mat.color.setRGB(0.028, 0.032, 0.038);
      mat.metalness = 0.10;
      mat.roughness = 0.48;
      mat.normalMap = textures.carbonNormal;
      mat.normalScale.set(0.32, 0.32);
      mat.roughnessMap = textures.carbonRoughness;
      mat.envMapIntensity = 0.35;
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
    mat.color.setRGB(0.68, 0.71, 0.75);
    mat.metalness = 0.86;
    mat.roughness = 0.32;
    mat.normalMap = textures.cncNormal;
    mat.normalScale.set(0.18, 0.18);
    mat.roughnessMap = textures.cncRoughness;
    mat.envMapIntensity = 0.62;
  } else {
    mat.color.setRGB(0.045, 0.052, 0.062);
    mat.metalness = 0.58;
    mat.roughness = 0.42;
    mat.normalMap = textures.cncNormal;
    mat.normalScale.set(0.14, 0.14);
    mat.roughnessMap = textures.cncRoughness;
    mat.envMapIntensity = 0.40;
  }
  mat.needsUpdate = true;
}

/**
 * Tune robot material finishes from `materials.json` `materialGroup` matching
 * `SimRender/shaders/props.hlsli:22-32` linear base colors and specular AA roughness floors.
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
      mat.color.setRGB(0.055, 0.060, 0.070);
      mat.metalness = 0.65;
      mat.roughness = 0.44;
      mat.envMapIntensity = 0.42;
      break;
    }
    case 'rubber': {
      mat.color.setRGB(0.018, 0.020, 0.025);
      mat.metalness = 0.02;
      mat.roughness = 0.82;
      mat.envMapIntensity = 0.22;
      break;
    }
    case 'armor_body': {
      mat.color.setRGB(0.021, 0.024, 0.030);
      mat.metalness = 0.08;
      mat.roughness = 0.56;
      mat.envMapIntensity = 0.30;
      break;
    }
    case 'sticker': {
      mat.color.setRGB(0.95, 0.95, 0.95);
      mat.metalness = 0.0;
      mat.roughness = 0.62;
      mat.envMapIntensity = 0.38;
      break;
    }
    case 'armor_led': {
      mat.color.copy(COL_DIFFUSER_UNLIT);
      mat.metalness = 0.0;
      mat.roughness = 0.22;
      mat.emissive.copy(COL_TEAM_RED);
      mat.emissiveIntensity = 11.0;
      mat.toneMapped = true;
      break;
    }
    case 'health_bar':
    case 'aux_led': {
      mat.color.copy(COL_DIFFUSER_UNLIT);
      mat.metalness = 0.0;
      mat.roughness = 0.28;
      mat.emissive.copy(COL_TEAM_RED);
      mat.emissiveIntensity = 7.2;
      mat.toneMapped = true;
      break;
    }
    default: {
      mat.roughness = Math.max(0.28, mat.roughness);
      break;
    }
  }
  mat.needsUpdate = true;
}

function createOverheadBar(): OverheadBarHandle {
  const canvas = createCanvas2D(256, 56);
  const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;

  const mat = new THREE.SpriteMaterial({
    map: texture,
    transparent: true,
    depthTest: true,
    depthWrite: false,
    toneMapped: false,
  });
  const sprite = new THREE.Sprite(mat);
  sprite.scale.set(0.46, 0.10, 1);
  sprite.renderOrder = 20;

  return { sprite, canvas, ctx, texture, lastKey: '' };
}

function redrawOverheadBar(handle: OverheadBarHandle, robot: RenderRobotState): void {
  const isRespawning = robot.ledState === RobotLedState.Respawning;
  const offline = !robot.isAlive && !isRespawning;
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

  const ctx = handle.ctx;
  if (!ctx) return;
  const w = handle.canvas.width;
  const h = handle.canvas.height;
  ctx.clearRect(0, 0, w, h);

  const isBlue = robot.team === 'blue';
  const primary = offline
    ? '#5b6472'
    : isRespawning
      ? '#16d660'
      : isBlue
        ? '#1898f6'
        : '#eb343d';
  const bright = offline
    ? '#768294'
    : isRespawning
      ? '#5ef58f'
      : isBlue
        ? '#52c8ff'
        : '#ff5c62';
  const border = offline
    ? 'rgba(130, 144, 165, 0.65)'
    : isRespawning
      ? 'rgba(72, 238, 128, 0.9)'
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
  const badgeW = 46;
  const badgeH = h - 18;
  const gradBadge = ctx.createLinearGradient(badgeX, badgeY, badgeX, badgeY + badgeH);
  gradBadge.addColorStop(0, bright);
  gradBadge.addColorStop(1, primary);
  ctx.fillStyle = gradBadge;
  ctx.beginPath();
  ctx.roundRect(badgeX, badgeY, badgeW, badgeH, 5);
  ctx.fill();

  ctx.fillStyle = offline ? '#cbd5e1' : '#ffffff';
  ctx.font = 'bold 24px ui-sans-serif, system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const badgeText = unit === 7 ? 'AI' : String(unit);
  ctx.fillText(badgeText, badgeX + badgeW * 0.5, badgeY + badgeH * 0.54);

  const trackX = 63;
  const trackY = 12;
  const trackW = w - trackX - 11;
  const trackH = h - 24;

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
  ctx.strokeStyle = 'rgba(8, 12, 20, 0.72)';
  ctx.lineWidth = 2;
  for (let i = 1; i < segments; i++) {
    const sx = trackX + (trackW * i) / segments;
    ctx.beginPath();
    ctx.moveTo(sx, trackY + 1);
    ctx.lineTo(sx, trackY + trackH - 1);
    ctx.stroke();
  }

  handle.texture.needsUpdate = true;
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
    emissiveIntensity: 20.0,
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
 * and seamlessly hot-swaps to full articulated GLB rigs with 2027 LI01 9-state LEDs and overhead HP bars.
 */
export class RobotVisualRigManager {
  private readonly loader: AssetModelLoader;
  private readonly container: THREE.Group;
  private readonly isWebGpu: boolean;
  private readonly maxAnisotropy: number;
  private readonly finishTextures: ProceduralFinishTextures;

  private readonly profiles = new Map<string, LoadedRobotProfile>();
  private readonly loadingProfiles = new Map<string, Promise<LoadedRobotProfile | null>>();
  private readonly stickerTextures = new Map<number, THREE.Texture>();
  private readonly loadingStickers = new Set<number>();
  private readonly instances = new Map<number, RobotInstance>();

  private envMap: THREE.Texture | null = null;
  private plateFinish: RobotPlateFinish = 'carbon';
  private cncFinish: RobotCncFinish = 'anodized';

  constructor(
    loader: AssetModelLoader,
    parentScene: THREE.Scene,
    isWebGpu = false,
    maxAnisotropy = 16,
  ) {
    this.loader = loader;
    this.isWebGpu = isWebGpu;
    this.maxAnisotropy = Math.min(16, Math.max(1, maxAnisotropy));
    this.finishTextures = createProceduralFinishTextures(this.maxAnisotropy);

    this.container = new THREE.Group();
    this.container.name = 'RobotsRoot';
    parentScene.add(this.container);
  }

  /**
   * Bind PMREM environment map explicitly on metallic robot materials so WebGPU
   * (`three@0.175.0`) honors per-material `envMapIntensity` independently of `scene.environmentIntensity`.
   */
  setEnvironment(envMap: THREE.Texture | null): void {
    this.envMap = envMap;
    if (!this.isWebGpu || !envMap) return;
    for (const inst of this.instances.values()) {
      for (const m of inst.metallicMats) {
        m.envMap = envMap;
        m.needsUpdate = true;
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
      if (plateChanged) {
        for (const m of inst.plateMats) {
          applyPlateFinishStyle(m, this.plateFinish, this.finishTextures);
        }
      }
      if (cncChanged) {
        for (const m of inst.cncMats) {
          applyCncFinishStyle(m, this.cncFinish, this.finishTextures);
        }
      }
    }
  }

  /** Preload a robot profile (`robot.json`, `materials.json`, `physics/robot.xml`, `robot.glb`). */
  async ensureRobotModel(profileId: string): Promise<void> {
    if (!profileId || this.profiles.has(profileId)) return;
    await this.loadProfileInternal(profileId);
  }

  private loadProfileInternal(profileId: string): Promise<LoadedRobotProfile | null> {
    const existing = this.loadingProfiles.get(profileId);
    if (existing) return existing;

    const promise = (async (): Promise<LoadedRobotProfile | null> => {
      try {
        const baseDir = `robots/${profileId}`;
        const manifest = await this.loader.loadJson<RobotManifestJson>(`${baseDir}/robot.json`);
        const materialsRel = normalizeAssetPath(
          `${baseDir}/${manifest.materialsPath ?? 'model/materials.json'}`,
        );
        const visualRel = normalizeAssetPath(
          `${baseDir}/${manifest.visualPath ?? 'model/robot.glb'}`,
        );
        const physicsRel = normalizeAssetPath(
          `${baseDir}/${manifest.physicsPath ?? 'physics/robot.xml'}`,
        );

        const [materialsCfg, gltf, xmlText] = await Promise.all([
          this.loader.loadJson<RobotMaterialsJson>(materialsRel),
          this.loader.loadGlb(visualRel),
          this.loader.loadText(physicsRel).catch(() => ''),
        ]);

        const xmlPivotsThree = xmlText
          ? parseRobotXmlBodyPivots(xmlText)
          : new Map<string, THREE.Vector3>();
        const templateRoot = gltf.scene;
        const matMap = materialsCfg.materials ?? {};
        const ownedGeometries: THREE.BufferGeometry[] = [];

        // Synthesize missing/degenerate UVs once on template meshes (health_bar, plate, cnc)
        templateRoot.traverse((obj) => {
          if (!(obj instanceof THREE.Mesh)) return;
          obj.castShadow = true;
          obj.receiveShadow = true;

          const firstMat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
          if (!firstMat) return;
          const group = matMap[firstMat.name]?.materialGroup ?? inferMaterialGroupFromName(firstMat.name);
          if (group === 'health_bar') {
            synthesizeHealthBarUvs(obj, ownedGeometries);
          } else if (group === 'plate') {
            synthesizeBoxProjectedUvs(obj, 42, ownedGeometries);
          } else if (group === 'cnc') {
            synthesizeBoxProjectedUvs(obj, 28, ownedGeometries);
          }
        });

        const loaded: LoadedRobotProfile = {
          profileId,
          manifest,
          materialsCfg,
          xmlPivotsThree,
          templateRoot,
          ownedGeometries,
          bodyHeightM: manifest.standingPose?.bodyHeightM ?? 0.56,
          gimbalYawJointName: manifest.joints?.gimbalYaw?.joint ?? null,
          gimbalPitchJointName: manifest.joints?.gimbalPitch?.joint ?? null,
          fpvMountLinkName: manifest.mounts?.fpv?.mountLink ?? null,
        };

        this.profiles.set(profileId, loaded);
        return loaded;
      } catch (err) {
        console.warn(`[RobotVisualRig] Failed to load robot profile '${profileId}':`, err);
        return null;
      } finally {
        this.loadingProfiles.delete(profileId);
      }
    })();

    this.loadingProfiles.set(profileId, promise);
    return promise;
  }

  private ensureStickerTexture(stickerNum: number): THREE.Texture | null {
    const normalized = VALID_STICKER_NUMBERS.has(stickerNum) ? stickerNum : 3;
    const cached = this.stickerTextures.get(normalized);
    if (cached) return cached;
    if (!this.loadingStickers.has(normalized)) {
      this.loadingStickers.add(normalized);
      this.loader
        .loadTexture(`robots/common/stickers/${normalized}.png`, {
          srgb: true,
          flipY: false,
          anisotropy: this.maxAnisotropy,
        })
        .then((tex) => {
          this.stickerTextures.set(normalized, tex);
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
   *  - Update world pose, articulated links, 2027 LI01 9-state LEDs, stickers, and overhead HP bars
   */
  syncRobots(
    robots: readonly RenderRobotState[],
    timestampMs: number,
    showOverheadHealthBars: boolean,
    cameraMode: CameraMode,
    previewAimbotCamera: boolean,
  ): void {
    const seenIds = new Set<number>();
    const timeSec = timestampMs * 0.001;

    for (const r of robots) {
      seenIds.add(r.robotId);
      const profile = this.profiles.get(r.profileId);

      if (!profile && r.profileId && !r.isPlaceholder) {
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
            r.ledState === RobotLedState.Off ? 0 : previewAimbotCamera ? 24.0 : 14.0;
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

      const showBar = showOverheadHealthBars && !hideEntireSelf && !hideFpvMount && !r.isLocalPlayer;
      inst.overheadBar.sprite.visible = showBar;
      if (showBar) {
        inst.overheadBar.sprite.position.set(0, inst.bodyHeightM + 0.24, 0);
        redrawOverheadBar(inst.overheadBar, r);
      }
    }

    for (const [robotId, inst] of this.instances) {
      if (!seenIds.has(robotId)) {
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
    const visualContainer = new THREE.Group();
    root.add(visualContainer);

    const overheadBar = createOverheadBar();
    root.add(overheadBar.sprite);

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
      metallicMats: [],
      armorLedMats: [],
      healthBarMats: [],
      auxLedMats: [],
      stickerMats: [],
      appliedStickerNum: -1,
      bodyHeightM: profile?.bodyHeightM ?? 0.56,
      overheadBar,
      healthStripCanvas: null,
      healthStripTex: null,
      lastHealthStripKey: '',
    };

    this.populateInstanceVisual(inst, robot, profile);
    return inst;
  }

  private rebuildInstanceVisual(
    inst: RobotInstance,
    robot: RenderRobotState,
    profile: LoadedRobotProfile | null,
  ): void {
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
    inst.metallicMats = [];
    inst.armorLedMats = [];
    inst.healthBarMats = [];
    inst.auxLedMats = [];
    inst.stickerMats = [];
    inst.appliedStickerNum = -1;
    inst.bodyHeightM = profile?.bodyHeightM ?? 0.56;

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
          tuneRobotMaterial(copy, group, this.plateFinish, this.cncFinish, this.finishTextures);
          if (copy.map) {
            copy.map.anisotropy = this.maxAnisotropy;
          }
          if (this.isWebGpu && this.envMap && (group === 'cnc' || group === 'motor' || group === 'plate')) {
            copy.envMap = this.envMap;
          }
          if (group === 'plate') {
            inst.plateMats.push(copy);
            inst.metallicMats.push(copy);
          } else if (group === 'cnc') {
            inst.cncMats.push(copy);
            inst.metallicMats.push(copy);
          } else if (group === 'motor') {
            inst.metallicMats.push(copy);
          } else if (group === 'armor_led') {
            inst.armorLedMats.push(copy);
          } else if (group === 'health_bar') {
            inst.healthBarMats.push(copy);
          } else if (group === 'aux_led') {
            inst.auxLedMats.push(copy);
          } else if (group === 'sticker') {
            inst.stickerMats.push(copy);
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

    // Attach dynamic health strip texture to health_bar materials (now guaranteed to have local-Z UVs)
    if (inst.healthBarMats.length > 0 && !inst.healthStripTex) {
      const stripCanvas = createCanvas2D(64, 4);
      const stripTex = new THREE.CanvasTexture(stripCanvas);
      stripTex.colorSpace = THREE.NoColorSpace;
      stripTex.minFilter = THREE.LinearFilter;
      stripTex.magFilter = THREE.LinearFilter;
      stripTex.wrapS = THREE.ClampToEdgeWrapping;
      stripTex.wrapT = THREE.ClampToEdgeWrapping;
      inst.healthStripCanvas = stripCanvas;
      inst.healthStripTex = stripTex;
    }
    if (inst.healthStripTex) {
      for (const m of inst.healthBarMats) {
        m.emissiveMap = inst.healthStripTex;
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

  private applyStickerNumber(inst: RobotInstance, stickerNumber: number): void {
    if (inst.stickerMats.length === 0) return;
    const normalized = VALID_STICKER_NUMBERS.has(stickerNumber) ? stickerNumber : 3;
    const dedicatedTex = this.ensureStickerTexture(normalized);

    if (dedicatedTex && inst.appliedStickerNum !== normalized) {
      for (const mat of inst.stickerMats) {
        mat.map = dedicatedTex;
        mat.needsUpdate = true;
      }
      inst.appliedStickerNum = normalized;
      return;
    }

    if (inst.appliedStickerNum !== -normalized && !dedicatedTex) {
      const col = normalized === 7 ? 5 : normalized - 1;
      for (const mat of inst.stickerMats) {
        if (mat.map) {
          const atlasSlice = mat.map.clone();
          atlasSlice.anisotropy = this.maxAnisotropy;
          atlasSlice.needsUpdate = true;
          atlasSlice.repeat.set(0.984 / 6, 1);
          atlasSlice.offset.set((col + 0.008) / 6, 0);
          mat.map = atlasSlice;
          mat.needsUpdate = true;
        }
      }
      inst.appliedStickerNum = -normalized;
    }
  }

  /**
   * Drive 2027 official LI01 9-state LED indicator (`RobotLedState` 0..8)
   * across `armor_led` (`14.0` gameplay / `26.0` Hikvision `-4 EV` aimbot preview),
   * `health_bar` (`9.5` / `18.0`), and `aux_led` (`9.5` / `18.0`).
   */
  private updateRobotLeds(
    inst: RobotInstance,
    robot: RenderRobotState,
    timeSec: number,
    previewAimbotCamera: boolean,
  ): void {
    const teamCol = robot.team === 'red' ? COL_TEAM_RED : COL_TEAM_BLUE;
    const state = robot.ledState;
    const baseArmor = previewAimbotCamera ? 26.0 : 11.0;
    const baseBar = previewAimbotCamera ? 18.0 : 7.2;
    const baseAux = previewAimbotCamera ? 18.0 : 7.2;

    // 1. Armor plate LEDs (deep crisp crimson/blue in gameplay, boosted in Hikvision -4 EV preview)
    let armorOn = robot.isAlive && state !== RobotLedState.Off;
    let armorIntensity = baseArmor;
    if (state === RobotLedState.CriticalOffline) {
      const blink = Math.floor(timeSec * 6) % 2 === 0;
      armorOn = blink;
      armorIntensity = previewAimbotCamera ? 12.0 : 6.0;
    } else if (state === RobotLedState.Respawning) {
      armorOn = false;
    }

    for (const mat of inst.armorLedMats) {
      if (armorOn) {
        mat.emissive.copy(teamCol);
        mat.emissiveIntensity = armorIntensity;
        mat.color.copy(teamCol).multiplyScalar(0.16);
      } else {
        mat.emissive.copy(COL_OFF);
        mat.emissiveIntensity = 0;
        mat.color.copy(COL_DIFFUSER_UNLIT);
      }
    }

    // 2. Auxiliary LEDs & tail health bar color/pattern per LI01 9 states
    let auxCol = teamCol;
    let auxIntensity = baseAux;
    let barCol = teamCol;
    let barIntensity = baseBar;
    let barFraction = THREE.MathUtils.clamp(robot.hpRatio, 0, 1);
    let wavePhase = -1;

    switch (state) {
      case RobotLedState.Normal:
        auxCol = teamCol;
        auxIntensity = robot.isAlive ? baseAux : 0;
        barCol = teamCol;
        barIntensity = robot.isAlive ? baseBar : 0;
        break;

      case RobotLedState.Buff: {
        const pulse = 0.45 + 0.55 * (0.5 + 0.5 * Math.sin(timeSec * Math.PI * 8));
        auxCol = COL_GOLD;
        auxIntensity = baseAux * 1.15 * pulse;
        barCol = teamCol;
        barIntensity = baseBar;
        break;
      }

      case RobotLedState.Invulnerable: {
        const on = (timeSec * 8) % 1 < 0.55;
        auxCol = COL_CYAN;
        auxIntensity = on ? baseAux * 1.25 : 2.0;
        barCol = COL_CYAN;
        barIntensity = on ? baseBar * 1.15 : 3.0;
        break;
      }

      case RobotLedState.CriticalOffline: {
        const on = (timeSec * 6) % 1 < 0.5;
        auxCol = COL_RED_ALERT;
        auxIntensity = on ? baseAux * 1.1 : 0.0;
        barCol = COL_RED_ALERT;
        barIntensity = on ? baseBar * 1.05 : 0.0;
        barFraction = 1.0;
        break;
      }

      case RobotLedState.Off:
        auxCol = COL_OFF;
        auxIntensity = 0;
        barCol = COL_OFF;
        barIntensity = 0;
        barFraction = 0;
        break;

      case RobotLedState.Warning: {
        const pulse = 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(timeSec * Math.PI * 6));
        auxCol = COL_AMBER;
        auxIntensity = baseAux * 1.05 * pulse;
        barCol = COL_AMBER;
        barIntensity = baseBar * 0.95;
        break;
      }

      case RobotLedState.Healing: {
        auxCol = COL_GREEN;
        auxIntensity = baseAux * 1.05;
        barCol = COL_GREEN;
        barIntensity = baseBar * 1.05;
        wavePhase = (timeSec / 1.1) % 1;
        break;
      }

      case RobotLedState.Respawning: {
        auxCol = COL_GREEN;
        auxIntensity = baseAux;
        barCol = COL_GREEN;
        barIntensity = baseBar;
        barFraction = THREE.MathUtils.clamp(robot.respawnProgress, 0, 1);
        break;
      }

      case RobotLedState.Penalty: {
        const phase = Math.floor(timeSec * 8) % 2 === 0;
        _tmpEmissive.copy(phase ? COL_AMBER : COL_RED_ALERT);
        auxCol = _tmpEmissive;
        auxIntensity = baseAux * 1.15;
        barCol = _tmpEmissive;
        barIntensity = baseBar * 1.05;
        barFraction = 1.0;
        break;
      }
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
      mat.emissiveIntensity = barIntensity;
      if (barIntensity > 0 && barFraction > 0.001) {
        mat.color.copy(barCol).multiplyScalar(0.16);
      } else {
        mat.color.copy(COL_DIFFUSER_UNLIT);
      }
    }

    this.redrawHealthStrip(inst, barFraction, wavePhase, state === RobotLedState.Respawning);
  }

  private redrawHealthStrip(
    inst: RobotInstance,
    fraction: number,
    wavePhase: number,
    leftToRight: boolean,
  ): void {
    const canvas = inst.healthStripCanvas;
    const tex = inst.healthStripTex;
    if (!canvas || !tex) return;
    const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
    if (!ctx) return;

    const fracBucket = Math.round(fraction * 32);
    const waveBucket = wavePhase >= 0 ? Math.round(wavePhase * 16) : -1;
    const key = `${fracBucket}|${waveBucket}|${leftToRight ? 1 : 0}`;
    if (key === inst.lastHealthStripKey) return;
    inst.lastHealthStripKey = key;

    const w = canvas.width;
    const h = canvas.height;
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, w, h);

    if (fraction <= 0.001) {
      tex.needsUpdate = true;
      return;
    }

    if (leftToRight || wavePhase >= 0) {
      const litW = Math.round(w * fraction);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, litW, h);
      if (wavePhase >= 0 && litW > 2) {
        const waveX = wavePhase * litW;
        const grad = ctx.createLinearGradient(waveX - 12, 0, waveX + 12, 0);
        grad.addColorStop(0, 'rgba(180,255,200,0.45)');
        grad.addColorStop(0.5, 'rgba(255,255,255,1.0)');
        grad.addColorStop(1, 'rgba(180,255,200,0.45)');
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, litW, h);
      }
    } else {
      // Symmetrical fill outward from center (official RoboMaster tail strip)
      const halfLit = Math.round(w * 0.5 * fraction);
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(Math.round(w * 0.5) - halfLit, 0, halfLit * 2, h);
    }

    tex.needsUpdate = true;
  }

  private disposeInstance(inst: RobotInstance): void {
    this.container.remove(inst.root);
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
    inst.overheadBar.texture.dispose();
    (inst.overheadBar.sprite.material as THREE.SpriteMaterial).dispose();
    inst.healthStripTex?.dispose();
  }

  dispose(): void {
    for (const inst of this.instances.values()) {
      this.disposeInstance(inst);
    }
    this.instances.clear();
    for (const prof of this.profiles.values()) {
      for (const geo of prof.ownedGeometries) {
        geo.dispose();
      }
    }
    this.profiles.clear();
    this.loadingProfiles.clear();
    this.stickerTextures.clear();
    this.loadingStickers.clear();

    this.finishTextures.carbonNormal.dispose();
    this.finishTextures.carbonRoughness.dispose();
    this.finishTextures.cncNormal.dispose();
    this.finishTextures.cncRoughness.dispose();
  }
}

function inferMaterialGroupFromName(name: string): string {
  const dot = name.lastIndexOf('.');
  if (dot >= 0 && dot + 1 < name.length) {
    return name.slice(dot + 1);
  }
  return '';
}

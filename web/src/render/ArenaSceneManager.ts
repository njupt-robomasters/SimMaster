import * as THREE from 'three';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { assetManager } from '@/assets';
import type {
  RenderProjectileState,
  RenderPropState,
  RenderQualityConfig,
} from '@/contracts';
import {
  ArenaEnvironmentAndLighting,
  type EnvMapBindableMaterial,
  type PmremGeneratorLike,
} from './ArenaEnvironmentAndLighting';
import { AssetModelLoader } from './AssetModelLoader';
import { ProjectileTrailRenderer } from './ProjectileTrailRenderer';
import {
  PROP_GROUP_CROWN_BLUE,
  PROP_GROUP_CROWN_RED,
  PROP_GROUP_OUTPOST_BLUE_FOOT,
  PROP_GROUP_OUTPOST_BLUE_ROTOR,
  PROP_GROUP_OUTPOST_RED_FOOT,
  PROP_GROUP_OUTPOST_RED_ROTOR,
  PROP_TRANSFORM_COUNT,
  PropAssembly,
} from './PropAssembly';
import {
  bakeInteractivePropMeshUvs,
  calibrateStructuralPropMaterial,
  createEnergyRunePatternTextures,
  createOpticalCrystalSleeveMaterial,
  prepareInteractivePropLightTarget,
  resolveEffectivePropLightRole,
  updateArenaPropEmissiveMaterials,
  type ArenaPropHpTracker,
  type ArenaPropLightTarget,
  type EnergyRunePatternTextures,
} from './ArenaPropMaterials';
import {
  createWebGpuFloorPrintMaterial,
  createWebGpuLabGridMaterial,
  createWebGpuLabSkyMaterial,
} from './WebGpuNodeMaterials';

interface ArenaManifestEntry {
  id: string;
  assetPath?: string;
  enabled?: boolean;
}

interface VenueManifestEntry {
  id: string;
  assetPath?: string;
  envPath?: string;
}

interface ArenasManifestFile {
  arenas?: ArenaManifestEntry[];
  venues?: VenueManifestEntry[];
}

interface AssetManifestLite {
  files?: Array<{ path: string }>;
}

export interface ArenaAssetSource {
  getManifest?(): AssetManifestLite | null;
  getBlob?(relPath: string): Promise<Blob | null>;
}

const PROP_GLB_NAMES = ['base', 'station', 'energy', 'core', 'outpost'] as const;
type PropGlbName = (typeof PROP_GLB_NAMES)[number];
type LoadedPropGlbs = Record<PropGlbName, GLTF | null>;

const STICKER_FILENAMES = [
  'base_armor_sticker.png',
  'base_dart_sticker.png',
  'outpost_armor_sticker.png',
  'outpost_dart_sticker.png',
] as const;

interface LoadedArenaStickers {
  baseArmor: THREE.Texture | null;
  baseDart: THREE.Texture | null;
  outpostArmor: THREE.Texture | null;
  outpostDart: THREE.Texture | null;
}

/**
 * Off-main-thread `createImageBitmap` options for `floor-print.png` (8192x4096 linear SDF atlas).
 * `floor-print.png` is authored in top-left raster UV layout (`tex.flipY = false`, matching
 * `buildFloorPrintGeometry` & native D3D12/Vulkan), and its alpha channel stores signed edge
 * distance `(a - 0.5) * 4.0` rather than opacity:
 * - `imageOrientation: 'from-image'` keeps row 0 at top (`v = 0`) matching `HTMLImageElement` + `tex.flipY = false`
 *   on both WebGL2 (`UNPACK_FLIP_Y_WEBGL` ignored for `ImageBitmap`) and WebGPU (`copyExternalImageToTexture` `flipY: false`).
 * - `premultiplyAlpha: 'none'` prevents RGB paint coverage channels from being multiplied by SDF distance alpha.
 * - `colorSpaceConversion: 'none'` preserves raw linear mask values (`THREE.NoColorSpace`).
 */
export const FLOOR_PRINT_BITMAP_OPTIONS: ImageBitmapOptions = {
  imageOrientation: 'from-image',
  premultiplyAlpha: 'none',
  colorSpaceConversion: 'none',
};

function disposeOwnedTexture(tex: THREE.Texture | null | undefined): void {
  if (!tex) return;
  const img = tex.image as { close?: () => void } | null;
  tex.dispose();
  if (img && typeof img.close === 'function') {
    img.close();
  }
}

function buildStructuralPropMaterialKey(src: THREE.Material): string {
  if (!(src instanceof THREE.MeshStandardMaterial)) {
    return `${src.uuid}:0`;
  }
  const hasActiveNormal = Boolean(src.normalMap && src.normalScale.x > 0.01);
  return [
    'struct',
    src.type,
    src.name,
    src.color.r.toFixed(4),
    src.color.g.toFixed(4),
    src.color.b.toFixed(4),
    src.roughness.toFixed(4),
    src.metalness.toFixed(4),
    src.emissive.r.toFixed(4),
    src.emissive.g.toFixed(4),
    src.emissive.b.toFixed(4),
    src.emissiveIntensity.toFixed(4),
    src.opacity.toFixed(4),
    src.transparent ? 1 : 0,
    src.alphaTest.toFixed(4),
    src.depthWrite ? 1 : 0,
    src.side,
    src.blending,
    src.polygonOffset ? 1 : 0,
    src.vertexColors ? 1 : 0,
    src.flatShading ? 1 : 0,
    src.map?.uuid ?? '',
    hasActiveNormal ? (src.normalMap?.uuid ?? '') : '',
    hasActiveNormal ? `${src.normalScale.x.toFixed(3)},${src.normalScale.y.toFixed(3)}` : '',
    src.roughnessMap?.uuid ?? '',
    src.metalnessMap?.uuid ?? '',
    src.emissiveMap?.uuid ?? '',
    src.aoMap?.uuid ?? '',
    src.alphaMap?.uuid ?? '',
  ].join('|');
}

export interface FloorPrintPatchJson {
  material: string;
  plane: [number, number, number];
  offset: [number, number];
  vertices: Array<[number, number]>;
}

export interface FloorPrintManifestJson {
  version: number;
  pixelsPerMetre: number;
  remove?: Record<string, Array<[number, number]>>;
  patches: FloorPrintPatchJson[];
}

interface PrepareArenaOptions {
  trackFloors?: boolean;
  castShadows?: boolean;
  receiveShadows?: boolean;
  isVenue?: boolean;
}

const FLOOR_PRINT_ATLAS_W = 8192;
const FLOOR_PRINT_ATLAS_H = 4096;

const LAB_SKY_VERT = /* glsl */ `
  varying vec3 vDir;
  void main() {
    vDir = position;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const LAB_SKY_FRAG = /* glsl */ `
  varying vec3 vDir;
  void main() {
    vec3 dir = normalize(vDir);
    float skyMix = smoothstep(-0.02, 0.24, dir.y);
    // ACES-calibrated linear RGB matching display sRGB #384557 (horizon) -> #142031 (zenith)
    vec3 horizonCol = vec3(0.0578, 0.0782, 0.1070);
    vec3 zenithCol = vec3(0.0232, 0.0356, 0.0578);
    vec3 col = mix(horizonCol, zenithCol, skyMix);
    gl_FragColor = vec4(col, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const LAB_GRID_VERT = /* glsl */ `
  varying vec3 vWorldPos;
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldPos = wp.xyz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const LAB_GRID_FRAG = /* glsl */ `
  varying vec3 vWorldPos;
  uniform vec3 uCameraPos;

  void main() {
    vec2 worldXZ = vWorldPos.xz;
    vec2 fw = max(fwidth(worldXZ), vec2(1e-5));

    // 1m minor grid (line width ~2.2 cm)
    vec2 uv1 = worldXZ + 0.5;
    vec2 w1 = clamp(vec2(0.022), fw, vec2(0.5));
    vec2 aa1 = fw * 1.5;
    vec2 g1 = 1.0 - abs(fract(uv1) * 2.0 - 1.0);
    vec2 l1 = smoothstep(w1 + aa1, w1 - aa1, g1) * clamp(vec2(0.022) / w1, 0.0, 1.0);
    float minorLine = mix(l1.x, 1.0, l1.y);

    // 5m major grid (line width ~4.2 cm)
    vec2 uv5 = worldXZ * 0.2 + 0.5;
    vec2 fw5 = fw * 0.2;
    vec2 w5 = clamp(vec2(0.0084), fw5, vec2(0.5));
    vec2 aa5 = fw5 * 1.5;
    vec2 g5 = 1.0 - abs(fract(uv5) * 2.0 - 1.0);
    vec2 l5 = smoothstep(w5 + aa5, w5 - aa5, g5) * clamp(vec2(0.0084) / w5, 0.0, 1.0);
    float majorLine = mix(l5.x, 1.0, l5.y);

    // Subtle 1m checker for speed perception
    vec2 tile = floor(worldXZ);
    float checker = mod(abs(tile.x + tile.y), 2.0);
    float dist = length(worldXZ - uCameraPos.xz);
    float checkerFade = 1.0 - smoothstep(14.0, 44.0, dist);
    float gridFade = 1.0 - smoothstep(28.0, 92.0, dist);

    vec3 col = vec3(0.048, 0.060, 0.078) + checker * checkerFade * vec3(0.008, 0.010, 0.014);
    col = mix(col, vec3(0.14, 0.175, 0.228), minorLine * 0.68 * gridFade);
    col = mix(col, vec3(0.27, 0.335, 0.435), majorLine * 0.92 * gridFade);

    // Origin X (+X red) / Z (-Z north blue) crosshairs
    float xAxisMask = (1.0 - smoothstep(0.025, 0.025 + fw.y * 1.5, abs(worldXZ.y))) * clamp(0.035 / max(fw.y, 0.035), 0.0, 1.0);
    float zAxisMask = (1.0 - smoothstep(0.025, 0.025 + fw.x * 1.5, abs(worldXZ.x))) * clamp(0.035 / max(fw.x, 0.035), 0.0, 1.0);
    float nearX = 1.0 - smoothstep(2.5, 5.0, abs(worldXZ.x));
    float nearZ = 1.0 - smoothstep(2.5, 5.0, abs(worldXZ.y));
    vec3 xCol = worldXZ.x >= 0.0 ? vec3(0.86, 0.20, 0.24) : vec3(0.45, 0.52, 0.62);
    vec3 zCol = worldXZ.y <= 0.0 ? vec3(0.18, 0.62, 0.92) : vec3(0.45, 0.52, 0.62);
    col = mix(col, xCol, xAxisMask * mix(0.28, 0.95, nearX) * gridFade);
    col = mix(col, zCol, zAxisMask * mix(0.28, 0.95, nearZ) * gridFade);

    float originDot = 1.0 - smoothstep(0.075, 0.075 + max(fw.x, fw.y) * 1.5, max(abs(worldXZ.x), abs(worldXZ.y)));
    col = mix(col, vec3(0.92, 0.95, 1.0), originDot * gridFade);

    // Seamless radial fog blend toward exact ACES-calibrated studio sky-dome horizon (#384557 display)
    vec3 horizon = vec3(0.0578, 0.0782, 0.1070);
    float fogT = smoothstep(36.0, 115.0, dist);
    col = mix(col, horizon, fogT);

    gl_FragColor = vec4(col, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

interface StickerPlacement {
  cx: number;
  cy: number;
  cz: number;
  nx: number;
  ny: number;
  nz: number;
}

const BASE_ARMOR_STICKERS: StickerPlacement[] = [
  { cx: 11.45524, cy: 1.07729, cz: 0.0002, nx: -0.46175, ny: 0.88701, nz: 0.0 },
  { cx: 11.65067, cy: 1.07729, cz: -0.11271, nx: 0.23087, ny: 0.88701, nz: -0.39989 },
  { cx: 11.65074, cy: 1.07729, cz: 0.11299, nx: 0.23087, ny: 0.88701, nz: 0.39989 },
  { cx: 11.45372, cy: 0.68251, cz: 0.0002, nx: -0.46175, ny: 0.88701, nz: 0.0 },
  { cx: 11.68947, cy: 0.68251, cz: -0.13631, nx: 0.23087, ny: 0.88701, nz: -0.39989 },
  { cx: 11.68981, cy: 0.68251, cz: 0.13611, nx: 0.23087, ny: 0.88701, nz: 0.39989 },
  { cx: -11.45683, cy: 1.07729, cz: 0.00012, nx: 0.46175, ny: 0.88701, nz: 0.0 },
  { cx: -11.65233, cy: 1.07729, cz: -0.11267, nx: -0.23087, ny: 0.88701, nz: -0.39989 },
  { cx: -11.65226, cy: 1.07729, cz: 0.11303, nx: -0.23087, ny: 0.88701, nz: 0.39989 },
  { cx: -11.45372, cy: 0.68251, cz: -0.0002, nx: 0.46175, ny: 0.88701, nz: 0.0 },
  { cx: -11.68981, cy: 0.68251, cz: -0.13611, nx: -0.23087, ny: 0.88701, nz: -0.39989 },
  { cx: -11.68947, cy: 0.68251, cz: 0.13631, nx: -0.23087, ny: 0.88701, nz: 0.39989 },
];

const OUTPOST_ARMOR_STICKERS: StickerPlacement[] = [
  { cx: -0.27431, cy: 1.00557, cz: 0.0, nx: -0.96593, ny: -0.25882, nz: 0.0 },
  { cx: 0.13778, cy: 1.10725, cz: -0.23719, nx: 0.48296, ny: -0.25882, nz: -0.83652 },
  { cx: 0.13781, cy: 1.2097, cz: 0.23724, nx: 0.48296, ny: -0.25882, nz: 0.83652 },
];

const HIDDEN_VENUE_MATERIALS = new Set(['Venue lamp housings', 'Broadcast ceiling panels']);
const DEVICE_PROP_JOINT_RE = /^joint_(\d+)$/;

export const STATION_CHAMBER_LAMP_MAX_INTENSITY = 0.95;
export const STATION_CHAMBER_LAMP_DISTANCE = 1.25;
export const STATION_CHAMBER_LAMP_DECAY = 2.0;

/**
 * Smoothly gate unshadowed dart-station chamber PointLights by door opening so closed doors
 * emit strictly 0 intensity (zero warm light bleed through solid doors/walls) while open
 * chambers receive tightly confined interior warmth (`distance <= 1.35 m`).
 */
export function computeStationChamberLampIntensity(doorOpen: number): number {
  const clamped = THREE.MathUtils.clamp(Number.isFinite(doorOpen) ? doorOpen : 0, 0, 1);
  return STATION_CHAMBER_LAMP_MAX_INTENSITY * THREE.MathUtils.smoothstep(clamped, 0.04, 0.45);
}

export interface DetachedDevicePropJoint {
  node: THREE.Object3D;
  wrapper: THREE.Group;
  group: number;
}

/**
 * Detach exact `joint_<N>` nodes from a Meshopt-quantized device prop GLTF scene into independent
 * `PropGroup_<N>` wrappers while keeping multi-primitive child meshes (`joint_0_1`, `joint_1_2`, ...)
 * attached to their quantized parent group and preserving each node's exact world transform relative
 * to `root` (critical for nested `core.glb` chains such as `joint_10 -> joint_11`).
 */
export function extractDevicePropJoints(root: THREE.Object3D): DetachedDevicePropJoint[] {
  root.updateMatrixWorld(true);
  const invRootWorld = root.parent ? root.matrixWorld.clone().invert() : null;

  const jointNodes: Array<{
    node: THREE.Object3D;
    group: number;
    worldMatrix: THREE.Matrix4;
  }> = [];

  root.traverse((obj) => {
    const match = DEVICE_PROP_JOINT_RE.exec(obj.name);
    if (!match) return;
    const group = Number.parseInt(match[1], 10);
    if (Number.isInteger(group) && group >= 0 && group < PROP_TRANSFORM_COUNT) {
      const worldMatrix = invRootWorld
        ? invRootWorld.clone().multiply(obj.matrixWorld)
        : obj.matrixWorld.clone();
      jointNodes.push({ node: obj, group, worldMatrix });
    }
  });

  const wrappers: DetachedDevicePropJoint[] = [];
  for (const { node, group, worldMatrix } of jointNodes) {
    const wrapper = new THREE.Group();
    wrapper.name = `PropGroup_${group}`;
    wrapper.matrixAutoUpdate = false;
    wrapper.matrix.identity();
    if (node.parent) {
      node.parent.remove(node);
    }
    node.matrix.copy(worldMatrix);
    node.matrix.decompose(node.position, node.quaternion, node.scale);
    node.matrixWorldNeedsUpdate = true;
    wrapper.add(node);
    wrappers.push({ node, wrapper, group });
  }

  return wrappers;
}

function createFallbackLabGridTexture(maxAnisotropy: number): THREE.CanvasTexture {
  const size = 1024;
  const canvas =
    typeof document !== 'undefined'
      ? document.createElement('canvas')
      : ({ width: size, height: size, getContext: () => null } as unknown as HTMLCanvasElement);
  canvas.width = size;
  canvas.height = size;
  const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;

  if (ctx) {
    const cell = size / 5;
    for (let iy = 0; iy < 5; iy++) {
      for (let ix = 0; ix < 5; ix++) {
        ctx.fillStyle = (ix + iy) % 2 === 0 ? '#18202c' : '#1c2533';
        ctx.fillRect(ix * cell, iy * cell, cell, cell);
      }
    }

    ctx.strokeStyle = 'rgba(116, 146, 186, 0.55)';
    ctx.lineWidth = 4;
    for (let i = 1; i < 5; i++) {
      const p = i * cell;
      ctx.beginPath();
      ctx.moveTo(p, 0);
      ctx.lineTo(p, size);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(0, p);
      ctx.lineTo(size, p);
      ctx.stroke();
    }

    ctx.strokeStyle = 'rgba(180, 212, 250, 0.88)';
    ctx.lineWidth = 9;
    ctx.strokeRect(0, 0, size, size);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(80, 80);
  tex.anisotropy = maxAnisotropy;
  tex.needsUpdate = true;
  return tex;
}

function applyMaxAnisotropy(mat: THREE.MeshStandardMaterial, maxAnisotropy: number): void {
  const textures = [
    mat.map,
    mat.normalMap,
    mat.roughnessMap,
    mat.metalnessMap,
    mat.emissiveMap,
    mat.aoMap,
  ];
  for (const t of textures) {
    if (!t) continue;
    let changed = false;
    if (t.anisotropy < maxAnisotropy) {
      t.anisotropy = maxAnisotropy;
      changed = true;
    }
    if (t.minFilter !== THREE.LinearMipmapLinearFilter) {
      t.minFilter = THREE.LinearMipmapLinearFilter;
      changed = true;
    }
    if (t.magFilter !== THREE.LinearFilter) {
      t.magFilter = THREE.LinearFilter;
      changed = true;
    }
    if (!t.generateMipmaps) {
      t.generateMipmaps = true;
      changed = true;
    }
    if (changed) {
      t.needsUpdate = true;
    }
  }
}

function buildStickerQuadMesh(
  tex: THREE.Texture,
  widthM: number,
  heightM: number,
  liftM: number,
  placements: readonly StickerPlacement[],
): THREE.Mesh {
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  let vertBase = 0;

  for (const pl of placements) {
    const nLen = Math.hypot(pl.nx, pl.ny, pl.nz);
    if (nLen < 1e-6) continue;
    const nx = pl.nx / nLen;
    const ny = pl.ny / nLen;
    const nz = pl.nz / nLen;

    let ux = -nx * ny;
    let uy = 1 - ny * ny;
    let uz = -nz * ny;
    const uLen = Math.hypot(ux, uy, uz);
    if (uLen < 1e-6) continue;
    ux /= uLen;
    uy /= uLen;
    uz /= uLen;

    let rx = uy * nz - uz * ny;
    let ry = uz * nx - ux * nz;
    let rz = ux * ny - uy * nx;
    const rLen = Math.hypot(rx, ry, rz);
    if (rLen < 1e-6) continue;
    rx /= rLen;
    ry /= rLen;
    rz /= rLen;

    const hw = widthM * 0.5;
    const hh = heightM * 0.5;
    const ox = pl.cx + nx * liftM;
    const oy = pl.cy + ny * liftM;
    const oz = pl.cz + nz * liftM;

    const corners: Array<[number, number, number, number]> = [
      [-hw, hh, 0, 0],
      [hw, hh, 1, 0],
      [hw, -hh, 1, 1],
      [-hw, -hh, 0, 1],
    ];
    for (const [cx, cy, u, v] of corners) {
      positions.push(
        ox + rx * cx + ux * cy,
        oy + ry * cx + uy * cy,
        oz + rz * cx + uz * cy,
      );
      normals.push(nx, ny, nz);
      uvs.push(u, v);
    }

    indices.push(vertBase, vertBase + 2, vertBase + 1);
    indices.push(vertBase, vertBase + 3, vertBase + 2);
    vertBase += 4;
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);

  const mat = new THREE.MeshStandardMaterial({
    map: tex,
    alphaTest: 0.45,
    roughness: 0.68,
    metalness: 0.0,
    envMapIntensity: 0.22,
    side: THREE.DoubleSide,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  mesh.castShadow = false;
  return mesh;
}

/**
 * Build single-draw BufferGeometry for all patches in `floor-print.json`
 * matching `backend/render/assets/floor_print.cpp:25-44`.
 */
function buildFloorPrintGeometry(
  manifest: FloorPrintManifestJson,
  atlasW: number,
  atlasH: number,
  liftM = 0.0018,
): THREE.BufferGeometry {
  const scale = manifest.pixelsPerMetre || 128;
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];

  for (const patch of manifest.patches) {
    if (!Array.isArray(patch.plane) || patch.plane.length !== 3) continue;
    if (!Array.isArray(patch.offset) || patch.offset.length !== 2) continue;
    if (!Array.isArray(patch.vertices) || patch.vertices.length < 3) continue;

    const [px, pz, pd] = patch.plane;
    const [ox, oy] = patch.offset;
    const len = Math.hypot(px, 1, pz);
    const nx = px / len;
    const ny = 1 / len;
    const nz = pz / len;

    const triVertCount = Math.floor(patch.vertices.length / 3) * 3;
    for (let i = 0; i < triVertCount; i++) {
      const pt = patch.vertices[i];
      const x = pt[0];
      const z = pt[1];
      const y = pd - px * x - pz * z;
      positions.push(x + nx * liftM, y + ny * liftM, z + nz * liftM);
      normals.push(nx, ny, nz);
      uvs.push((x * scale + ox) / atlasW, (z * scale + oy) / atlasH);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  return geo;
}

/**
 * Build WebGL2 SDF-antialiased `fieldPaint` decal material matching `backend/render/shaders/material.hlsli:57-71`
 * and `props.hlsli:80-83` (R -> red, G -> white, B -> blue, A -> signed edge distance), including
 * chart-gutter gradient clamping (`scale = 32 / max(32, span)` + `textureGrad`) and anti-noise thresholding.
 */
function createWebGlFloorPrintMaterial(
  floorPrintTex: THREE.Texture,
  atlasW: number,
  atlasH: number,
): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({
    map: floorPrintTex,
    transparent: true,
    depthWrite: false,
    roughness: 0.88,
    metalness: 0.0,
    envMapIntensity: 0.14,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });

  mat.customProgramCacheKey = () => `simmaster-floor-print-v2-${atlasW}x${atlasH}`;
  mat.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <map_fragment>',
      /* glsl */ `
      #ifdef USE_MAP
        vec2 fpSize = vec2( ${atlasW.toFixed(1)}, ${atlasH.toFixed(1)} );
        vec2 fpDx = dFdx( vMapUv );
        vec2 fpDy = dFdy( vMapUv );
        float fpSpan = length( fpDx * fpSize ) + length( fpDy * fpSize );
        float fpScale = 32.0 / max( 32.0, fpSpan );
        vec4 fpMask = textureGrad( map, vMapUv, fpDx * fpScale, fpDy * fpScale );
        float fpDist = ( fpMask.a - 0.5 ) * 4.0;
        float fpWidth = max( fwidth( fpDist ) * 0.85, 0.0025 );
        float fpEdge = clamp( fpDist / fpWidth + 0.5, 0.0, 1.0 );
        float fpRgbSum = fpMask.r + fpMask.g + fpMask.b;
        vec3 fpNorm = fpMask.rgb / max( fpRgbSum, 0.001 );
        float fpValid = smoothstep( 0.015, 0.06, fpRgbSum );
        vec2 fpFootprint = fwidth( vMapUv ) * fpSize;
        float fpFade = smoothstep( 0.55, 1.2, max( fpFootprint.x, fpFootprint.y ) );
        vec3 fpFinal = mix( fpNorm * fpEdge * fpValid, fpMask.rgb, fpFade ) * fpScale;
        float fpCoverage = clamp( fpFinal.r + fpFinal.g + fpFinal.b, 0.0, 1.0 );
        vec3 fpPaint = (
          fpFinal.r * vec3( 0.70, 0.016, 0.012 ) +
          fpFinal.g * vec3( 0.78, 0.80, 0.83 ) +
          fpFinal.b * vec3( 0.014, 0.12, 0.72 )
        ) / max( fpCoverage, 0.001 );
        diffuseColor.rgb = fpPaint;
        diffuseColor.a = fpCoverage;
      #endif
      `,
    );
  };
  return mat;
}

interface PreparedPatchBounds {
  px: number;
  pz: number;
  pd: number;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  vertices: ReadonlyArray<readonly [number, number]>;
}

function pointInTriangle2D(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  cx: number,
  cz: number,
): boolean {
  const v0x = cx - ax;
  const v0z = cz - az;
  const v1x = bx - ax;
  const v1z = bz - az;
  const v2x = px - ax;
  const v2z = pz - az;
  const d00 = v0x * v0x + v0z * v0z;
  const d01 = v0x * v1x + v0z * v1z;
  const d02 = v0x * v2x + v0z * v2z;
  const d11 = v1x * v1x + v1z * v1z;
  const d12 = v1x * v2x + v1z * v2z;
  const denom = d00 * d11 - d01 * d01;
  if (Math.abs(denom) < 1e-12) return false;
  const inv = 1 / denom;
  const u = (d11 * d02 - d01 * d12) * inv;
  const v = (d00 * d12 - d01 * d02) * inv;
  return u >= -0.02 && v >= -0.02 && u + v <= 1.02;
}

function triangleOverlapsFloorPrintPatches(
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number,
  patches: readonly PreparedPatchBounds[],
  planeEps = 0.0025,
): boolean {
  const mx = (ax + bx + cx) / 3;
  const mz = (az + bz + cz) / 3;

  for (let p = 0; p < patches.length; p++) {
    const patch = patches[p];
    if (mx < patch.minX || mx > patch.maxX || mz < patch.minZ || mz > patch.maxZ) continue;
    const { px, pz, pd } = patch;
    if (
      Math.abs(ay - (pd - px * ax - pz * az)) > planeEps ||
      Math.abs(by - (pd - px * bx - pz * bz)) > planeEps ||
      Math.abs(cy - (pd - px * cx - pz * cz)) > planeEps
    ) {
      continue;
    }
    const vs = patch.vertices;
    for (let k = 0; k + 2 < vs.length; k += 3) {
      if (pointInTriangle2D(mx, mz, vs[k][0], vs[k][1], vs[k + 1][0], vs[k + 1][1], vs[k + 2][0], vs[k + 2][1])) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Strip legacy `Floor markings *` triangles in `field.glb` that overlap the 23 `floor-print.json`
 * patches (including sloped ramps and thin vertical skirt walls of extruded floor decals),
 * matching `floor-print.json`'s `"remove"` set even after Meshopt triangle reordering & 14-bit
 * Int16 quantization, while preserving all elevated non-floor wall/barrier markings.
 */
export function suppressLegacyFloorMarkingsForPatches(
  fieldRoot: THREE.Object3D,
  manifest: FloorPrintManifestJson,
  disposableSink?: Array<{ dispose(): void }>,
): THREE.BufferGeometry[] {
  fieldRoot.updateMatrixWorld(true);
  const clonedGeometries: THREE.BufferGeometry[] = [];

  const preparedPatches: PreparedPatchBounds[] = [];
  for (const patch of manifest.patches) {
    if (!Array.isArray(patch.plane) || patch.plane.length !== 3 || !Array.isArray(patch.vertices) || patch.vertices.length < 3) {
      continue;
    }
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const [vx, vz] of patch.vertices) {
      if (vx < minX) minX = vx;
      if (vx > maxX) maxX = vx;
      if (vz < minZ) minZ = vz;
      if (vz > maxZ) maxZ = vz;
    }
    preparedPatches.push({
      px: patch.plane[0],
      pz: patch.plane[1],
      pd: patch.plane[2],
      minX: minX - 0.02,
      maxX: maxX + 0.02,
      minZ: minZ - 0.02,
      maxZ: maxZ + 0.02,
      vertices: patch.vertices,
    });
  }

  const vA = new THREE.Vector3();
  const vB = new THREE.Vector3();
  const vC = new THREE.Vector3();

  fieldRoot.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    const mat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
    const matName = mat?.name ?? '';
    if (!matName.startsWith('Floor markings ')) return;

    // 100% of `Floor markings white` faces (3676/3676) are replaced by floor-print.json
    if (matName === 'Floor markings white') {
      obj.visible = false;
      return;
    }

    const geo = obj.geometry;
    const posAttr = geo.getAttribute('position');
    if (!posAttr) return;

    const worldMat = obj.matrixWorld;
    const idxAttr = geo.getIndex();
    if (idxAttr) {
      const kept: number[] = [];
      for (let i = 0; i + 2 < idxAttr.count; i += 3) {
        const a = idxAttr.getX(i);
        const b = idxAttr.getX(i + 1);
        const c = idxAttr.getX(i + 2);
        // `fromBufferAttribute` cleanly denormalizes Meshopt 14-bit Int16 attributes before world transform
        vA.fromBufferAttribute(posAttr, a).applyMatrix4(worldMat);
        vB.fromBufferAttribute(posAttr, b).applyMatrix4(worldMat);
        vC.fromBufferAttribute(posAttr, c).applyMatrix4(worldMat);
        if (!triangleOverlapsFloorPrintPatches(vA.x, vA.y, vA.z, vB.x, vB.y, vB.z, vC.x, vC.y, vC.z, preparedPatches)) {
          kept.push(a, b, c);
        }
      }
      if (kept.length === 0) {
        obj.visible = false;
      } else if (kept.length < idxAttr.count) {
        const clonedGeo = geo.clone();
        clonedGeo.setIndex(kept);
        obj.geometry = clonedGeo;
        clonedGeometries.push(clonedGeo);
        disposableSink?.push(clonedGeo);
      }
    }
  });

  return clonedGeometries;
}

interface CachedFloorPrintEntry {
  texture: THREE.Texture;
  geometry: THREE.BufferGeometry;
}

interface AssembledArenaEntry {
  arenaId: string;
  arenaDir: string;
  arenaChildren: THREE.Object3D[];
  propsChildren: THREE.Object3D[];
  floorPrintMesh: THREE.Mesh | null;
  propAssembly: PropAssembly | null;
  propTransformGroups: Array<THREE.Group[]>;
  propLightTargets: ArenaPropLightTarget[];
  stationChamberLamps: { red: THREE.PointLight | null; blue: THREE.PointLight | null };
  propHpTracker: ArenaPropHpTracker;
  courtMaterials: EnvMapBindableMaterial[];
  propMaterials: EnvMapBindableMaterial[];
  disposableResources: Array<{ dispose(): void }>;
  arenaHalfW: number;
  arenaHalfD: number;
}

const MAX_VERTEX_SCAN_FOR_FALLBACK_BOUNDS = 4096;

/**
 * Compute arena world-space XZ half extents in O(meshes) directly from glTF accessor
 * `geometry.boundingBox` / `geometry.boundingSphere` metadata, eliminating the 1.42M-vertex
 * main-thread JS scan caused by `new THREE.Box3().setFromObject(fieldClone)`.
 * Falls back to `computeBoundingBox()` ONLY for tiny synthetic/procedural meshes (`<= 4096` verts).
 */
export function computeFieldHalfExtents(
  fieldRoot: THREE.Object3D,
): { halfW: number; halfD: number } | null {
  fieldRoot.updateMatrixWorld(true);
  const unionBox = new THREE.Box3();
  const scratchBox = new THREE.Box3();
  let hasAnyBounds = false;

  fieldRoot.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    const geo = obj.geometry as THREE.BufferGeometry | undefined;
    if (!geo) return;

    if (geo.boundingBox && !geo.boundingBox.isEmpty()) {
      scratchBox.copy(geo.boundingBox).applyMatrix4(obj.matrixWorld);
      unionBox.union(scratchBox);
      hasAnyBounds = true;
      return;
    }

    if (
      geo.boundingSphere &&
      Number.isFinite(geo.boundingSphere.radius) &&
      geo.boundingSphere.radius > 0
    ) {
      geo.boundingSphere.getBoundingBox(scratchBox);
      scratchBox.applyMatrix4(obj.matrixWorld);
      unionBox.union(scratchBox);
      hasAnyBounds = true;
      return;
    }

    const posAttr = geo.getAttribute('position');
    if (posAttr && posAttr.count > 0 && posAttr.count <= MAX_VERTEX_SCAN_FOR_FALLBACK_BOUNDS) {
      geo.computeBoundingBox();
      if (geo.boundingBox && !geo.boundingBox.isEmpty()) {
        scratchBox.copy(geo.boundingBox).applyMatrix4(obj.matrixWorld);
        unionBox.union(scratchBox);
        hasAnyBounds = true;
      }
    }
  });

  if (!hasAnyBounds || unionBox.isEmpty()) return null;
  return {
    halfW: Math.max(4, Math.abs(unionBox.max.x), Math.abs(unionBox.min.x)),
    halfD: Math.max(4, Math.abs(unionBox.max.z), Math.abs(unionBox.min.z)),
  };
}

/**
 * Manages arena loading (`lab_flat`, `rmul2027_1v1`, `rmul2027_3v3`, `rmuc2027_7v7`),
 * dark broadcast studio venue & PMREM lighting, `floor-print` SDF decals, 5 interactive MJCF props,
 * arena stickers, and instanced 17mm/42mm projectiles.
 */
export class ArenaSceneManager {
  private static readonly MAX_FLOOR_PRINT_CACHE_ENTRIES = 2;
  private static readonly MAX_ASSEMBLED_ARENA_CACHE_ENTRIES = 2;

  readonly scene: THREE.Scene;
  private readonly loader: AssetModelLoader;
  private readonly assets: ArenaAssetSource;
  private readonly isWebGpu: boolean;
  private readonly maxAnisotropy: number;

  private readonly arenaGroup = new THREE.Group();
  private readonly venueGroup = new THREE.Group();
  private readonly propsGroup = new THREE.Group();
  private readonly envAndLighting: ArenaEnvironmentAndLighting;

  private activeArenaId = '';
  private activeVenueId = '';
  private loadEpoch = 0;

  private labGridMesh: THREE.Mesh | null = null;
  private labGridShaderMat: THREE.ShaderMaterial | null = null;
  private labShadowPlane: THREE.Mesh | null = null;
  private labSkyDome: THREE.Mesh | null = null;
  private labGridTex: THREE.CanvasTexture | null = null;
  private lastLabSnapX = Number.NaN;
  private lastLabSnapZ = Number.NaN;

  private floorPrintMesh: THREE.Mesh | null = null;
  private readonly floorPrintCache = new Map<string, CachedFloorPrintEntry>();
  private readonly assembledArenaCache = new Map<string, AssembledArenaEntry>();
  private activeAssembledEntry: AssembledArenaEntry | null = null;
  private lastArenaLoadFromCache = false;

  private propAssembly: PropAssembly | null = null;
  private propTransformGroups: Array<THREE.Group[]> = Array.from(
    { length: PROP_TRANSFORM_COUNT },
    () => [],
  );
  private propMatrices: THREE.Matrix4[] = Array.from(
    { length: PROP_TRANSFORM_COUNT },
    () => new THREE.Matrix4(),
  );
  private propLightTargets: ArenaPropLightTarget[] = [];
  private stationChamberLamps: { red: THREE.PointLight | null; blue: THREE.PointLight | null } = {
    red: null,
    blue: null,
  };
  private propHpTracker: ArenaPropHpTracker = { baseMaxHp: 10000, outpostMaxHp: 1000 };
  private energyRunePatterns: EnergyRunePatternTextures | null = null;
  private disposableArenaResources: Array<{ dispose(): void }> = [];
  private disposableVenueResources: Array<{ dispose(): void }> = [];
  private awaitingCommitDisposals: Array<{ dispose(): void }> = [];
  private scheduledDeferredDisposals = new Set<{ dispose(): void }>();
  private pendingDeferredRafs = new Set<{ id1: number; id2: number; cancelled: boolean }>();
  private pendingDeferredTimers = new Set<ReturnType<typeof setTimeout>>();

  private courtMaterials: EnvMapBindableMaterial[] = [];
  private venueMaterials: EnvMapBindableMaterial[] = [];
  private propMaterials: EnvMapBindableMaterial[] = [];
  private venueGeneration = 0;
  private lastVenueReused = false;
  private disposed = false;

  private readonly projectileRenderer: ProjectileTrailRenderer;

  private arenaHalfW = 14;
  private arenaHalfD = 7.5;
  private manifestCache: ArenasManifestFile | null = null;
  private assetManifestPaths: Set<string> | null = null;
  private assetManifestLoaded = false;

  constructor(
    scene: THREE.Scene,
    loader: AssetModelLoader,
    isWebGpu: boolean,
    maxAnisotropy = 16,
    assets: ArenaAssetSource = assetManager,
  ) {
    this.scene = scene;
    this.loader = loader;
    this.assets = assets;
    this.isWebGpu = isWebGpu;
    this.maxAnisotropy = Math.min(16, Math.max(1, maxAnisotropy));

    this.arenaGroup.name = 'ArenaRoot';
    this.venueGroup.name = 'VenueRoot';
    this.propsGroup.name = 'PropsRoot';
    this.scene.add(this.arenaGroup, this.venueGroup, this.propsGroup);

    this.envAndLighting = new ArenaEnvironmentAndLighting(
      this.scene,
      this.loader,
      this.isWebGpu,
      () => ({
        venue: this.venueMaterials,
        court: this.courtMaterials,
        prop: this.propMaterials,
      }),
    );

    // Instanced UV-charged fluorescent 17mm & 42mm projectiles, velocity-aligned motion streaks & muzzle flashes
    this.projectileRenderer = new ProjectileTrailRenderer(this.scene);
  }

  setEnvironmentListener(cb: (envMap: THREE.Texture | null) => void): void {
    this.envAndLighting.setEnvironmentListener(cb);
  }

  getEnvironmentTexture(): THREE.Texture | null {
    return this.envAndLighting.getEnvironmentTexture();
  }

  getActiveArenaId(): string {
    return this.activeArenaId;
  }

  wasLastVenueReused(): boolean {
    return this.lastVenueReused;
  }

  wasLastArenaLoadFromCache(): boolean {
    return this.lastArenaLoadFromCache;
  }

  getVenueGeneration(): number {
    return this.venueGeneration;
  }

  /**
   * Called by `ThreeJsRenderBackend.render()` once a frame commits so retired WebGPU
   * arena resources parked during `loadArena()` are disposed 2 animation frames AFTER
   * the new arena's Frame 1 commits (zero switch-frame GPU stall, zero command-buffer hazard).
   */
  notifyFrameRendered(): void {
    if (this.disposed || this.awaitingCommitDisposals.length === 0) return;
    const batch = this.awaitingCommitDisposals.splice(0);
    this.scheduleDeferredBatchDispose(batch);
  }

  /**
   * Initialize instant procedural PMREM studio environment lighting and asynchronously
   * upgrade to `venues/<venueId>/env.hdr` if available.
   */
  initEnvironment(
    pmremGenerator: PmremGeneratorLike | null,
    envHdrPath = 'venues/default_studio/env.hdr',
  ): void {
    this.envAndLighting.initEnvironment(pmremGenerator, envHdrPath);
  }

  private syncExplicitEnvMaps(): void {
    this.envAndLighting.syncExplicitEnvMaps();
  }

  applyQuality(quality: RenderQualityConfig): void {
    this.lastLabSnapX = Number.NaN;
    this.lastLabSnapZ = Number.NaN;
    this.envAndLighting.applyQuality(
      quality,
      this.activeArenaId === 'lab_flat',
      this.arenaHalfW,
      this.arenaHalfD,
    );
  }

  private configureArenaLightingMode(isLabFlat: boolean): void {
    this.envAndLighting.configureLightingMode(isLabFlat);
  }

  private updateShadowFrustum(centerX = 0, centerZ = 0): void {
    this.envAndLighting.updateShadowFrustum(
      this.activeArenaId === 'lab_flat',
      this.arenaHalfW,
      this.arenaHalfD,
      centerX,
      centerZ,
    );
  }

  private hasAssetFile(relPath: string): boolean {
    if (!this.assetManifestPaths) return true;
    return this.assetManifestPaths.has(relPath);
  }

  private loadedVenueId = '';

  async loadArena(arenaId: string, venueId: string): Promise<void> {
    const targetVenue = venueId || 'default_studio';
    if (this.activeArenaId === arenaId && this.activeVenueId === targetVenue) {
      return;
    }

    // 0 ms Venue-Only Fast Path: toggling studio venue on/off NEVER clears field.glb,
    // props, or the 8192x4096 floor-print texture (zero black frames, zero GPU re-upload!).
    if (
      this.activeArenaId === arenaId &&
      arenaId !== 'lab_flat' &&
      this.arenaGroup.children.length > 0 &&
      this.arenaGroup.visible
    ) {
      this.activeVenueId = targetVenue;
      this.lastArenaLoadFromCache = true;
      if (targetVenue === 'none') {
        this.venueGroup.visible = false;
        this.lastVenueReused = true;
        return;
      }
      if (this.loadedVenueId === targetVenue && this.venueGroup.children.length > 0) {
        this.venueGroup.visible = true;
        this.lastVenueReused = true;
        return;
      }
      const venueEpoch = ++this.loadEpoch;
      const venueEntry = this.manifestCache?.venues?.find((v) => v.id === targetVenue);
      const venuePath = venueEntry?.assetPath ?? `venues/${targetVenue}/venue.glb`;
      const venueGltf = await this.loader.loadGlb(venuePath).catch(() => null);
      if (venueEpoch !== this.loadEpoch) return;
      this.clearVenueResources(this.isWebGpu);
      if (venueGltf) {
        const venueClone = venueGltf.scene.clone(true);
        this.prepareArenaObject(venueClone, {
          trackFloors: false,
          castShadows: false,
          receiveShadows: false,
          isVenue: true,
        });
        this.venueGroup.add(venueClone);
        this.loadedVenueId = targetVenue;
        this.venueGeneration += 1;
        this.lastVenueReused = false;
        this.syncExplicitEnvMaps();
      }
      this.venueGroup.visible = true;
      return;
    }

    const epoch = ++this.loadEpoch;
    this.activeArenaId = arenaId;
    this.activeVenueId = targetVenue;

    const wantVenue = arenaId !== 'lab_flat' && targetVenue !== 'none';
    const reuseLoadedVenue =
      wantVenue &&
      this.loadedVenueId === targetVenue &&
      this.venueGroup.children.length > 0;
    this.lastVenueReused = reuseLoadedVenue;

    // Park active assembled arena into the LRU-2 cache (detaching without disposal) so
    // switching 7V7 <-> 3V3 restores in <5 ms with zero material re-cloning or shader recompile.
    if (this.activeAssembledEntry) {
      this.parkActiveAssembledArena();
    } else {
      this.clearArenaAndProps(this.isWebGpu);
    }
    if (wantVenue && !reuseLoadedVenue && this.venueGroup.children.length > 0) {
      this.clearVenueResources(this.isWebGpu);
    }

    // LRU-2 Assembled Arena Fast Path: re-attach cached arena + props in <5 ms
    const cachedAssembled =
      arenaId !== 'lab_flat' ? this.assembledArenaCache.get(arenaId) : undefined;
    if (cachedAssembled) {
      if (wantVenue && !reuseLoadedVenue) {
        this.arenaGroup.visible = false;
        this.propsGroup.visible = false;
        this.venueGroup.visible = false;
        const venueEntry = this.manifestCache?.venues?.find((v) => v.id === targetVenue);
        const venuePath = venueEntry?.assetPath ?? `venues/${targetVenue}/venue.glb`;
        const venueGltf = await this.loader.loadGlb(venuePath).catch(() => null);
        if (epoch !== this.loadEpoch || this.disposed) return;
        if (venueGltf) {
          const venueClone = venueGltf.scene.clone(true);
          this.prepareArenaObject(venueClone, {
            trackFloors: false,
            castShadows: false,
            receiveShadows: false,
            isVenue: true,
          });
          this.venueGroup.add(venueClone);
          this.loadedVenueId = targetVenue;
          this.venueGeneration += 1;
        }
      }

      this.mountCachedAssembledArena(cachedAssembled);
      this.lastArenaLoadFromCache = true;
      this.configureArenaLightingMode(false);
      this.syncExplicitEnvMaps();
      this.updateShadowFrustum(0, 0);
      this.arenaGroup.visible = true;
      this.propsGroup.visible = true;
      this.venueGroup.visible = wantVenue;
      return;
    }

    this.lastArenaLoadFromCache = false;

    // Hide arena/props (and unmounted venue) until 100% of field, decals, props & stadium venue
    // finish parallel loading & assembly — then flip visible atomically in a single frame!
    this.arenaGroup.visible = false;
    this.propsGroup.visible = false;
    if (!reuseLoadedVenue) {
      this.venueGroup.visible = false;
    }

    if (arenaId === 'lab_flat') {
      this.arenaHalfW = 16;
      this.arenaHalfD = 16;
      this.configureArenaLightingMode(true);
      await this.buildLabFlatFloor(epoch);
      if (epoch !== this.loadEpoch) return;
      this.updateShadowFrustum(0, 0);
      this.lastLabSnapX = 0;
      this.lastLabSnapZ = 0;
      this.arenaGroup.visible = true;
      this.propsGroup.visible = true;
      this.venueGroup.visible = false;
      return;
    }

    // Reuse in-memory AssetManager manifest immediately when already populated (skips redundant HTTP manifest.json fetch).
    if (!this.assetManifestLoaded) {
      const liveManifest = this.assets.getManifest?.();
      if (liveManifest && Array.isArray(liveManifest.files) && liveManifest.files.length > 0) {
        this.assetManifestLoaded = true;
        this.assetManifestPaths = new Set(liveManifest.files.map((f) => f.path));
      }
    }

    const defaultFieldPath = `arenas/${arenaId}/field.glb`;
    const defaultVenuePath = wantVenue && !reuseLoadedVenue ? `venues/${targetVenue}/venue.glb` : '';
    const canStartWaveImmediately =
      this.assetManifestLoaded &&
      this.assetManifestPaths !== null &&
      this.assetManifestPaths.has(defaultFieldPath) &&
      (!defaultVenuePath || this.assetManifestPaths.has(defaultVenuePath));

    let arenasManifestPromise: Promise<ArenasManifestFile | null> | null = null;
    if (!this.manifestCache || !this.assetManifestLoaded) {
      if (canStartWaveImmediately) {
        // Populate arenas/manifest.json concurrently with the arena asset wave (zero serial Stage 1 stall).
        arenasManifestPromise = this.loader
          .loadJson<ArenasManifestFile>('arenas/manifest.json')
          .catch(() => ({ arenas: [], venues: [] }));
      } else {
        const [arenasManifest, assetManifest] = await Promise.all([
          this.manifestCache
            ? Promise.resolve(this.manifestCache)
            : this.loader
                .loadJson<ArenasManifestFile>('arenas/manifest.json')
                .catch(() => ({ arenas: [], venues: [] })),
          this.assetManifestLoaded
            ? Promise.resolve(null)
            : this.loader.loadJson<AssetManifestLite>('manifest.json').catch(() => null),
        ]);
        if (epoch !== this.loadEpoch) return;
        this.manifestCache = arenasManifest;
        if (!this.assetManifestLoaded) {
          this.assetManifestLoaded = true;
          if (assetManifest && Array.isArray(assetManifest.files) && assetManifest.files.length > 0) {
            this.assetManifestPaths = new Set(assetManifest.files.map((f) => f.path));
          }
        }
      }
    }
    if (epoch !== this.loadEpoch) return;

    this.configureArenaLightingMode(false);

    const arenaEntry = this.manifestCache?.arenas?.find((a) => a.id === arenaId);
    const fieldRelPath = arenaEntry?.assetPath ?? defaultFieldPath;
    const arenaDir = fieldRelPath.slice(0, fieldRelPath.lastIndexOf('/'));

    const perimPath = `${arenaDir}/perimeter.glb`;
    const propsXmlPath = `${arenaDir}/physics/props.xml`;
    const floorPrintJsonPath = `${arenaDir}/floor-print.json`;
    const floorPrintPngPath = `${arenaDir}/floor-print.png`;
    const floorPrintWebpPath = `${arenaDir}/floor-print.webp`;
    const venueEntry = this.manifestCache?.venues?.find((v) => v.id === targetVenue);
    const venuePath =
      wantVenue && !reuseLoadedVenue ? (venueEntry?.assetPath ?? defaultVenuePath) : '';

    const cachedFloorPrint = this.getCachedFloorPrint(arenaDir);
    const canPreloadFloorPrintTex =
      !cachedFloorPrint &&
      this.assetManifestPaths !== null &&
      this.hasAssetFile(floorPrintJsonPath) &&
      (this.hasAssetFile(floorPrintPngPath) || this.hasAssetFile(floorPrintWebpPath));
    const canPreloadProps =
      this.assetManifestPaths !== null && this.hasAssetFile(propsXmlPath);

    // Load field, perimeter, venue, props.xml, floor-print.json, off-thread floor-print.png
    // ImageBitmap, all present prop GLBs, and all present sticker PNGs in ONE parallel wave!
    const [
      fieldGltf,
      perimeterGltf,
      propsXml,
      floorPrintJson,
      venueGltf,
      preloadedFloorTex,
      preloadedPropGlbs,
      preloadedStickers,
      resolvedArenasManifest,
    ] = await Promise.all([
      this.loader.loadGlb(fieldRelPath).catch((err) => {
        console.warn(`[ArenaSceneManager] Failed to load arena field '${fieldRelPath}':`, err);
        return null;
      }),
      this.hasAssetFile(perimPath) ? this.loader.loadGlb(perimPath).catch(() => null) : Promise.resolve(null),
      this.hasAssetFile(propsXmlPath) ? this.loader.loadText(propsXmlPath).catch(() => '') : Promise.resolve(''),
      this.hasAssetFile(floorPrintJsonPath)
        ? this.loader.loadJson<FloorPrintManifestJson>(floorPrintJsonPath).catch(() => null)
        : Promise.resolve(null),
      venuePath ? this.loader.loadGlb(venuePath).catch(() => null) : Promise.resolve(null),
      canPreloadFloorPrintTex ? this.loadFloorPrintTexture(arenaDir) : Promise.resolve(null),
      canPreloadProps ? this.loadPropGlbs(arenaDir) : Promise.resolve(null),
      canPreloadProps ? this.loadArenaStickers(arenaDir) : Promise.resolve(null),
      arenasManifestPromise ?? Promise.resolve(null),
    ]);
    if (resolvedArenasManifest && !this.manifestCache) {
      this.manifestCache = resolvedArenasManifest;
    }
    if (epoch !== this.loadEpoch) {
      disposeOwnedTexture(preloadedFloorTex);
      return;
    }

    let fieldClone: THREE.Object3D | null = null;
    if (fieldGltf) {
      fieldClone = fieldGltf.scene.clone(true);
      this.prepareArenaObject(fieldClone, {
        trackFloors: true,
        castShadows: true,
        receiveShadows: true,
        isVenue: false,
      });
      this.arenaGroup.add(fieldClone);

      const extents = computeFieldHalfExtents(fieldClone);
      if (extents) {
        this.arenaHalfW = extents.halfW;
        this.arenaHalfD = extents.halfD;
      } else {
        this.arenaHalfW = 14;
        this.arenaHalfD = 7.5;
      }
    } else {
      await this.buildLabFlatFloor(epoch);
      if (epoch !== this.loadEpoch) {
        disposeOwnedTexture(preloadedFloorTex);
        return;
      }
    }

    if (perimeterGltf) {
      const perimClone = perimeterGltf.scene.clone(true);
      this.prepareArenaObject(perimClone, {
        trackFloors: false,
        castShadows: false,
        receiveShadows: false,
        isVenue: false,
      });
      this.arenaGroup.add(perimClone);
    }

    if (venueGltf) {
      const venueClone = venueGltf.scene.clone(true);
      this.prepareArenaObject(venueClone, {
        trackFloors: false,
        castShadows: false,
        receiveShadows: false,
        isVenue: true,
      });
      this.venueGroup.add(venueClone);
      this.loadedVenueId = targetVenue;
      this.venueGeneration += 1;
    }

    const hasFloorPrintPatches = Boolean(
      floorPrintJson && Array.isArray(floorPrintJson.patches) && floorPrintJson.patches.length > 0,
    );
    if (!hasFloorPrintPatches && preloadedFloorTex) {
      disposeOwnedTexture(preloadedFloorTex);
    }

    // Assemble preloaded floor-print decals, MJCF props & stickers while groups remain hidden
    await Promise.all([
      hasFloorPrintPatches && floorPrintJson
        ? this.mountFloorPrintDecals(arenaDir, floorPrintJson, fieldClone, epoch, preloadedFloorTex)
        : Promise.resolve(),
      propsXml
        ? this.loadAssembledProps(arenaDir, propsXml, epoch, preloadedPropGlbs, preloadedStickers)
        : Promise.resolve(),
    ]);
    if (epoch !== this.loadEpoch) return;

    this.syncExplicitEnvMaps();
    this.updateShadowFrustum(0, 0);

    // Register freshly assembled GLB arena in the LRU-2 cache (evicting the oldest inactive arena if > 2)
    if (fieldGltf) {
      const assembledEntry: AssembledArenaEntry = {
        arenaId,
        arenaDir,
        arenaChildren: [],
        propsChildren: [],
        floorPrintMesh: this.floorPrintMesh,
        propAssembly: this.propAssembly,
        propTransformGroups: this.propTransformGroups,
        propLightTargets: this.propLightTargets,
        stationChamberLamps: this.stationChamberLamps,
        propHpTracker: this.propHpTracker,
        courtMaterials: this.courtMaterials,
        propMaterials: this.propMaterials,
        disposableResources: this.disposableArenaResources,
        arenaHalfW: this.arenaHalfW,
        arenaHalfD: this.arenaHalfD,
      };
      this.setCachedAssembledArena(arenaId, assembledEntry);
      this.activeAssembledEntry = assembledEntry;
    }

    // Atomic single-frame reveal: field + floor-print + perimeter + props + stadium venue appear together
    this.arenaGroup.visible = true;
    this.propsGroup.visible = true;
    this.venueGroup.visible = wantVenue;
  }

  private configureRawLinearTexture(tex: THREE.Texture): THREE.Texture {
    tex.colorSpace = THREE.NoColorSpace;
    tex.flipY = false;
    tex.generateMipmaps = true;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.anisotropy = this.maxAnisotropy;
    tex.needsUpdate = true;
    return tex;
  }

  private async loadRawLinearTexture(relPath: string): Promise<THREE.Texture | null> {
    const loadViaTextureLoader = async (targetUrl: string): Promise<THREE.Texture> => {
      const tex = await new THREE.TextureLoader().loadAsync(targetUrl);
      return this.configureRawLinearTexture(tex);
    };

    const decodeBlobOffThread = async (blob: Blob): Promise<THREE.Texture> => {
      const bitmap = await createImageBitmap(blob, FLOOR_PRINT_BITMAP_OPTIONS);
      return this.configureRawLinearTexture(new THREE.Texture(bitmap));
    };

    const loadBitmapFromUrl = async (targetUrl: string, noStore = false): Promise<THREE.Texture> => {
      const resp = await fetch(targetUrl, noStore ? { cache: 'no-store' } : undefined);
      if (!resp.ok) {
        throw new Error(`Failed to fetch linear texture '${relPath}' (${resp.status})`);
      }
      const blob = await resp.blob();
      return decodeBlobOffThread(blob);
    };

    const canUseImageBitmap = typeof createImageBitmap === 'function';

    try {
      // Fast path: decode directly from AssetManager's IndexedDB Blob off the main thread
      // (zero blob: URL indirection and zero main-thread HTMLImageElement decode stall).
      if (
        canUseImageBitmap &&
        typeof this.assets.getBlob === 'function' &&
        this.assets.getManifest?.()
      ) {
        const cachedBlob = await this.assets.getBlob(relPath).catch(() => null);
        if (cachedBlob) {
          try {
            return await decodeBlobOffThread(cachedBlob);
          } catch (err) {
            if (typeof this.loader.recoverCorruptAssetUrl === 'function' && typeof fetch === 'function') {
              const originUrl = await this.loader.recoverCorruptAssetUrl(relPath, 'texture', err);
              return await loadBitmapFromUrl(originUrl, true);
            }
            throw err;
          }
        }
      }

      // Use resolveUrl() directly so lossless floor-print.png is never rewritten to lossy .webp
      const url = await this.loader.resolveUrl(relPath);
      if (canUseImageBitmap && typeof fetch === 'function') {
        try {
          return await loadBitmapFromUrl(url, false);
        } catch (err) {
          if (url.startsWith('blob:') && typeof this.loader.recoverCorruptAssetUrl === 'function') {
            const originUrl = await this.loader.recoverCorruptAssetUrl(relPath, 'texture', err);
            return await loadBitmapFromUrl(originUrl, true);
          }
          try {
            return await loadViaTextureLoader(url);
          } catch {
            throw err;
          }
        }
      }

      try {
        return await loadViaTextureLoader(url);
      } catch (err) {
        if (url.startsWith('blob:') && typeof this.loader.recoverCorruptAssetUrl === 'function') {
          const originUrl = await this.loader.recoverCorruptAssetUrl(relPath, 'texture', err);
          return await loadViaTextureLoader(originUrl);
        }
        throw err;
      }
    } catch {
      return null;
    }
  }

  private async loadFloorPrintTexture(arenaDir: string): Promise<THREE.Texture | null> {
    const pngPath = `${arenaDir}/floor-print.png`;
    const webpPath = `${arenaDir}/floor-print.webp`;
    let floorTex: THREE.Texture | null = null;

    if (this.hasAssetFile(pngPath)) {
      floorTex = await this.loadRawLinearTexture(pngPath);
    }
    if (!floorTex && this.hasAssetFile(webpPath)) {
      floorTex = await this.loadRawLinearTexture(webpPath);
    }
    return floorTex;
  }

  private getCachedFloorPrint(arenaDir: string): CachedFloorPrintEntry | null {
    const existing = this.floorPrintCache.get(arenaDir);
    if (!existing) return null;
    // Refresh LRU recency (Map preserves insertion order)
    this.floorPrintCache.delete(arenaDir);
    this.floorPrintCache.set(arenaDir, existing);
    return existing;
  }

  private disposeFloorPrintEntry(entry: CachedFloorPrintEntry, deferWebGpuDispose: boolean): void {
    const retired: Array<{ dispose(): void }> = [
      entry.geometry,
      { dispose: () => disposeOwnedTexture(entry.texture) },
    ];
    if (deferWebGpuDispose && !this.disposed) {
      this.parkResourcesForDeferredDispose(retired);
    } else {
      for (const res of retired) res.dispose();
    }
  }

  private setCachedFloorPrint(arenaDir: string, entry: CachedFloorPrintEntry): void {
    const prev = this.floorPrintCache.get(arenaDir);
    if (prev && prev !== entry) {
      this.floorPrintCache.delete(arenaDir);
      this.disposeFloorPrintEntry(prev, this.isWebGpu);
    }
    this.floorPrintCache.set(arenaDir, entry);

    while (this.floorPrintCache.size > ArenaSceneManager.MAX_FLOOR_PRINT_CACHE_ENTRIES) {
      const oldestKey = this.floorPrintCache.keys().next().value as string | undefined;
      if (!oldestKey) break;
      const evicted = this.floorPrintCache.get(oldestKey);
      this.floorPrintCache.delete(oldestKey);
      if (evicted) {
        this.disposeFloorPrintEntry(evicted, this.isWebGpu);
      }
    }
  }

  private async mountFloorPrintDecals(
    arenaDir: string,
    manifest: FloorPrintManifestJson,
    fieldClone: THREE.Object3D | null,
    epoch: number,
    preloadedTex?: THREE.Texture | null,
  ): Promise<void> {
    const cached = this.getCachedFloorPrint(arenaDir);
    let floorTex: THREE.Texture | null = null;
    let geo: THREE.BufferGeometry | null = null;
    let fromCache = false;

    if (cached) {
      floorTex = cached.texture;
      geo = cached.geometry;
      fromCache = true;
      if (preloadedTex && preloadedTex !== cached.texture) {
        disposeOwnedTexture(preloadedTex);
      }
    } else {
      floorTex = preloadedTex ?? (await this.loadFloorPrintTexture(arenaDir));
      if (epoch !== this.loadEpoch || this.disposed || !floorTex) {
        if (floorTex) disposeOwnedTexture(floorTex);
        return;
      }
      geo = buildFloorPrintGeometry(manifest, FLOOR_PRINT_ATLAS_W, FLOOR_PRINT_ATLAS_H, 0.0018);
    }

    let mat: THREE.Material;
    if (this.isWebGpu) {
      try {
        mat = await createWebGpuFloorPrintMaterial(
          floorTex,
          FLOOR_PRINT_ATLAS_W,
          FLOOR_PRINT_ATLAS_H,
        );
      } catch (err) {
        console.warn('[ArenaSceneManager] WebGPU floor-print TSL fallback:', err);
        mat = createWebGlFloorPrintMaterial(floorTex, FLOOR_PRINT_ATLAS_W, FLOOR_PRINT_ATLAS_H);
      }
    } else {
      mat = createWebGlFloorPrintMaterial(floorTex, FLOOR_PRINT_ATLAS_W, FLOOR_PRINT_ATLAS_H);
    }
    if (epoch !== this.loadEpoch || this.disposed) {
      mat.dispose();
      if (!fromCache) {
        geo.dispose();
        disposeOwnedTexture(floorTex);
      }
      return;
    }

    // Keep decoded 8K floor-print texture + geometry resident in LRU cache (max 2 arenas),
    // never inside `disposableArenaResources`, so switching 7V7 -> 3V3 -> 7V7 avoids re-decoding.
    if (!fromCache) {
      this.setCachedFloorPrint(arenaDir, { texture: floorTex, geometry: geo });
    }

    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'FloorPrintDecals';
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    mesh.renderOrder = 2;
    this.floorPrintMesh = mesh;
    this.arenaGroup.add(mesh);
    if ('envMap' in mat) {
      this.propMaterials.push(mat as EnvMapBindableMaterial);
    }
    this.disposableArenaResources.push(mat);

    if (fieldClone) {
      suppressLegacyFloorMarkingsForPatches(fieldClone, manifest, this.disposableArenaResources);
    }
  }

  private async loadPropGlbs(arenaDir: string): Promise<LoadedPropGlbs> {
    const loaded = await Promise.all(
      PROP_GLB_NAMES.map((name) => {
        const rel = `${arenaDir}/props/${name}.glb`;
        if (!this.hasAssetFile(rel)) return Promise.resolve(null);
        return this.loader.loadGlb(rel).catch((err) => {
          console.warn(`[ArenaSceneManager] Failed to load prop '${name}.glb':`, err);
          return null;
        });
      }),
    );
    return {
      base: loaded[0],
      station: loaded[1],
      energy: loaded[2],
      core: loaded[3],
      outpost: loaded[4],
    };
  }

  private async loadArenaStickers(arenaDir: string): Promise<LoadedArenaStickers> {
    const tryTex = (file: string) => {
      const rel = `${arenaDir}/stickers/${file}`;
      if (!this.hasAssetFile(rel)) return Promise.resolve(null);
      return this.loader
        .loadTexture(rel, {
          srgb: true,
          flipY: false,
          anisotropy: this.maxAnisotropy,
        })
        .catch(() => null);
    };

    const [baseArmor, baseDart, outpostArmor, outpostDart] = await Promise.all(
      STICKER_FILENAMES.map((file) => tryTex(file)),
    );
    return { baseArmor, baseDart, outpostArmor, outpostDart };
  }

  private async loadAssembledProps(
    arenaDir: string,
    propsXml: string,
    epoch: number,
    preloadedPropGlbs?: LoadedPropGlbs | null,
    preloadedStickers?: LoadedArenaStickers | null,
  ): Promise<void> {
    try {
      this.propAssembly = PropAssembly.parseMjcf(propsXml);
    } catch (err) {
      if (typeof this.loader.refetchTextFromOrigin === 'function') {
        try {
          const freshXml = await this.loader.refetchTextFromOrigin(`${arenaDir}/physics/props.xml`, err);
          if (epoch !== this.loadEpoch) return;
          this.propAssembly = PropAssembly.parseMjcf(freshXml);
        } catch (retryErr) {
          console.warn('[ArenaSceneManager] Failed to parse props.xml after origin retry:', retryErr);
          this.propAssembly = null;
          return;
        }
      } else {
        console.warn('[ArenaSceneManager] Failed to parse props.xml:', err);
        this.propAssembly = null;
        return;
      }
    }

    const [loadedProps, loadedStickers] = await Promise.all([
      preloadedPropGlbs ? Promise.resolve(preloadedPropGlbs) : this.loadPropGlbs(arenaDir),
      preloadedStickers ? Promise.resolve(preloadedStickers) : this.loadArenaStickers(arenaDir),
    ]);
    if (epoch !== this.loadEpoch) return;

    const { base: baseGltf, station: stationGltf, energy: energyGltf, core: coreGltf, outpost: outpostGltf } =
      loadedProps;

    for (const gltf of [baseGltf, stationGltf, energyGltf, coreGltf]) {
      if (!gltf) continue;
      const rootClone = gltf.scene.clone(true);
      this.attachDeviceProp(rootClone);
    }

    if (outpostGltf) {
      // Share calibrated structural (lightRole === 0) materials across Red & Blue Outposts
      // while keeping interactive LED materials (lightRole > 0) strictly independent per instance.
      const outpostStructuralCache = new Map<string, THREE.Material>();
      this.attachOutpostInstance(outpostGltf.scene.clone(true), 0, outpostStructuralCache);
      this.attachOutpostInstance(outpostGltf.scene.clone(true), 1, outpostStructuralCache);
    }

    // Keep EnergyRunePatternTextures (tiny 192 KB) resident for the lifetime of ArenaSceneManager
    // (disposed ONLY in `dispose()`, never per arena switch).
    if (energyGltf && !this.energyRunePatterns) {
      this.energyRunePatterns = createEnergyRunePatternTextures();
    }

    // Door-gated chamber interior warm lamp for supply / dart stations (Base core intentionally omits
    // an unshadowed PointLight so light never bleeds through solid housings onto lower armor plates,
    // white Base stickers, dart crown underside, or concrete plinth — matching backend/render/assets/asset.cpp:271
    // and real RMUC Base photography). Both chamber lamps start at intensity 0 and open smoothly with
    // `stationDoorOpenRed` / `stationDoorOpenBlue` inside a tight <= 1.35 m chamber cutoff so zero
    // warm light bleeds through closed dart doors or solid exterior walls.
    if (stationGltf) {
      const redLamp = new THREE.PointLight(
        0xfff0dd,
        0,
        STATION_CHAMBER_LAMP_DISTANCE,
        STATION_CHAMBER_LAMP_DECAY,
      );
      redLamp.name = 'StationChamberLamp_Red';
      redLamp.position.set(12.96, 0.94, 6.71);
      redLamp.castShadow = false;

      const blueLamp = new THREE.PointLight(
        0xfff0dd,
        0,
        STATION_CHAMBER_LAMP_DISTANCE,
        STATION_CHAMBER_LAMP_DECAY,
      );
      blueLamp.name = 'StationChamberLamp_Blue';
      blueLamp.position.set(-12.96, 0.94, -6.71);
      blueLamp.castShadow = false;

      this.stationChamberLamps.red = redLamp;
      this.stationChamberLamps.blue = blueLamp;
      this.propsGroup.add(redLamp, blueLamp);
      this.disposableArenaResources.push(redLamp, blueLamp);
    }

    this.mountArenaStickers(loadedStickers);
  }

  private attachDeviceProp(root: THREE.Object3D): void {
    const wrappers = extractDevicePropJoints(root);
    // Lift structural (lightRole === 0) material cache to prop-GLB scope across all joint wrappers
    // to prevent cloning identical PBR materials per joint and inflating WebGPU TSL NodeBuilder compiles.
    const structuralMatCache = new Map<string, THREE.Material>();

    for (const { node, wrapper, group } of wrappers) {
      wrapper.updateMatrixWorld(true);
      this.preparePropNodeMaterials(node, null, structuralMatCache);
      this.propsGroup.add(wrapper);
      this.propTransformGroups[group].push(wrapper);
    }
  }

  private attachOutpostInstance(
    root: THREE.Object3D,
    team: 0 | 1,
    structuralMatCache: Map<string, THREE.Material> = new Map(),
  ): void {
    root.updateMatrixWorld(true);
    const footGroup = team === 0 ? PROP_GROUP_OUTPOST_RED_FOOT : PROP_GROUP_OUTPOST_BLUE_FOOT;
    const rotorGroup = team === 0 ? PROP_GROUP_OUTPOST_RED_ROTOR : PROP_GROUP_OUTPOST_BLUE_ROTOR;

    const staticBase = root.getObjectByName('static_base');
    const rotorArmor = root.getObjectByName('rotor_armor');

    if (staticBase) {
      const wrapper = new THREE.Group();
      wrapper.name = `OutpostFoot_${team}`;
      wrapper.matrixAutoUpdate = false;
      wrapper.matrix.identity();
      staticBase.parent?.remove(staticBase);
      wrapper.add(staticBase);
      wrapper.updateMatrixWorld(true);
      this.preparePropNodeMaterials(staticBase, team, structuralMatCache);
      this.propsGroup.add(wrapper);
      this.propTransformGroups[footGroup].push(wrapper);
    }

    if (rotorArmor) {
      const wrapper = new THREE.Group();
      wrapper.name = `OutpostRotor_${team}`;
      wrapper.matrixAutoUpdate = false;
      wrapper.matrix.identity();
      rotorArmor.parent?.remove(rotorArmor);
      wrapper.add(rotorArmor);
      wrapper.updateMatrixWorld(true);
      this.preparePropNodeMaterials(rotorArmor, team, structuralMatCache);
      this.propsGroup.add(wrapper);
      this.propTransformGroups[rotorGroup].push(wrapper);
    }
  }

  private preparePropNodeMaterials(
    node: THREE.Object3D,
    overrideTeam: 0 | 1 | null,
    structuralMatCache: Map<string, THREE.Material> = new Map(),
  ): void {
    // Interactive (lightRole > 0) clones stay strictly scoped per joint wrapper / instance so
    // per-slot & per-team emissive updates (roles 1, 2, 3, 4, 5, 6, 7, 10, 14, 15, 16) remain
    // strictly independent while preserving `resolveEffectivePropLightRole` `${src.uuid}:${lightRole}` separation.
    const interactiveMatCache = new Map<string, THREE.Material>();
    node.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;

      let meshIsTranslucent = false;

      const process = (src: THREE.Material): THREE.Material => {
        const extras = (src.userData ?? {}) as {
          lightRole?: number;
          team?: number;
          slot?: number;
          joint?: number;
        };
        const rawLightRole = Number(extras.lightRole ?? 0);
        const lightRole = resolveEffectivePropLightRole(obj, rawLightRole);
        const cacheKey = `${src.uuid}:${lightRole}`;

        if (lightRole === 0) {
          const existingByUuid = structuralMatCache.get(cacheKey);
          if (existingByUuid) {
            if (existingByUuid.transparent) meshIsTranslucent = true;
            return existingByUuid;
          }
          const structSig = buildStructuralPropMaterialKey(src);
          const existingBySig = structuralMatCache.get(structSig);
          if (existingBySig) {
            structuralMatCache.set(cacheKey, existingBySig);
            if (existingBySig.transparent) meshIsTranslucent = true;
            return existingBySig;
          }

          const cloned = src.clone();
          structuralMatCache.set(cacheKey, cloned);
          structuralMatCache.set(structSig, cloned);
          this.disposableArenaResources.push(cloned);

          if (cloned instanceof THREE.MeshStandardMaterial) {
            applyMaxAnisotropy(cloned, this.maxAnisotropy);
            calibrateStructuralPropMaterial(cloned);
            this.propMaterials.push(cloned);
          }
          if (cloned.transparent) {
            meshIsTranslucent = true;
          }
          return cloned;
        }

        const existing = interactiveMatCache.get(cacheKey);
        if (existing) {
          bakeInteractivePropMeshUvs(obj, lightRole, Number(extras.slot ?? 0), this.disposableArenaResources);
          if (existing.transparent) meshIsTranslucent = true;
          return existing;
        }
        const team: 0 | 1 =
          overrideTeam !== null ? overrideTeam : Number(extras.team ?? 0) === 1 ? 1 : 0;

        // Upgrade Base crystal sleeve (lightRole === 10) to optical MeshPhysicalMaterial (clearcoat + IOR 1.49)
        const cloned =
          lightRole === 10 && src instanceof THREE.MeshStandardMaterial
            ? createOpticalCrystalSleeveMaterial(src, team)
            : src.clone();
        interactiveMatCache.set(cacheKey, cloned);
        this.disposableArenaResources.push(cloned);

        if (cloned instanceof THREE.MeshStandardMaterial) {
          applyMaxAnisotropy(cloned, this.maxAnisotropy);

          const target = prepareInteractivePropLightTarget(
            obj,
            cloned,
            lightRole,
            team,
            Number(extras.slot ?? 0),
            Number(extras.joint ?? 0),
            this.disposableArenaResources,
          );
          if (lightRole === 10 || cloned.transparent) {
            meshIsTranslucent = true;
          }
          // Bind explicit envMap on ALL prop light targets (including unlit Energy Rune / Tech Core diffusers & Crystal Sleeve)
          this.propMaterials.push(cloned);
          this.propLightTargets.push(target);
        }
        return cloned;
      };

      if (Array.isArray(obj.material)) {
        obj.material = obj.material.map(process);
      } else if (obj.material) {
        obj.material = process(obj.material);
      }

      obj.castShadow = !meshIsTranslucent;
      obj.receiveShadow = !meshIsTranslucent;
      if (meshIsTranslucent) {
        obj.renderOrder = 6;
      }
    });
  }

  private mountArenaStickers(stickers: LoadedArenaStickers): void {
    const { baseArmor, baseDart, outpostArmor, outpostDart } = stickers;

    const addStickerToGroup = (groupIdx: number, mesh: THREE.Mesh) => {
      const mat = mesh.material as THREE.Material;
      if (mat instanceof THREE.MeshStandardMaterial) {
        this.propMaterials.push(mat);
      }
      this.disposableArenaResources.push(mesh.geometry, mat);
      if (groupIdx === 0) {
        this.propsGroup.add(mesh);
      } else {
        const wrapper = new THREE.Group();
        wrapper.matrixAutoUpdate = false;
        wrapper.add(mesh);
        this.propsGroup.add(wrapper);
        this.propTransformGroups[groupIdx].push(wrapper);
      }
    };

    if (baseArmor) {
      addStickerToGroup(0, buildStickerQuadMesh(baseArmor, 0.122, 0.106, 0.0014, BASE_ARMOR_STICKERS));
    }
    if (baseDart) {
      addStickerToGroup(
        PROP_GROUP_CROWN_RED,
        buildStickerQuadMesh(baseDart, 0.124, 0.1144, 0.0014, [
          { cx: 11.58829, cy: 1.3203, cz: 0.00016, nx: -0.46175, ny: 0.88701, nz: 0.0 },
        ]),
      );
      addStickerToGroup(
        PROP_GROUP_CROWN_BLUE,
        buildStickerQuadMesh(baseDart, 0.124, 0.1144, 0.0014, [
          { cx: -11.58988, cy: 1.3203, cz: 0.00016, nx: 0.46175, ny: 0.88701, nz: 0.0 },
        ]),
      );
    }
    if (outpostDart) {
      for (const team of [0, 1] as const) {
        addStickerToGroup(
          team === 0 ? PROP_GROUP_OUTPOST_RED_FOOT : PROP_GROUP_OUTPOST_BLUE_FOOT,
          buildStickerQuadMesh(outpostDart, 0.124, 0.1144, 0.0014, [
            { cx: 0.0739, cy: 1.41612, cz: -0.00009, nx: 0.46175, ny: 0.88701, nz: 0.0 },
          ]),
        );
      }
    }
    if (outpostArmor) {
      for (const team of [0, 1] as const) {
        addStickerToGroup(
          team === 0 ? PROP_GROUP_OUTPOST_RED_ROTOR : PROP_GROUP_OUTPOST_BLUE_ROTOR,
          buildStickerQuadMesh(outpostArmor, 0.115, 0.1, 0.0014, OUTPOST_ARMOR_STICKERS),
        );
      }
    }
  }

  private prepareArenaObject(root: THREE.Object3D, options: PrepareArenaOptions): void {
    const trackFloors = Boolean(options.trackFloors);
    const castShadows = options.castShadows !== false;
    const receiveShadows = options.receiveShadows !== false;
    const isVenue = Boolean(options.isVenue);
    const clonedMatCache = new Map<THREE.Material, THREE.Material>();

    root.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      let isTransparent = false;
      let hideMesh = false;

      const processMat = (src: THREE.Material): THREE.Material => {
        const cached = clonedMatCache.get(src);
        if (cached) {
          if (cached.transparent) isTransparent = true;
          if (isVenue && HIDDEN_VENUE_MATERIALS.has(cached.name)) hideMesh = true;
          return cached;
        }
        const m = src.clone();
        clonedMatCache.set(src, m);
        if (isVenue) {
          this.disposableVenueResources.push(m);
        } else {
          this.disposableArenaResources.push(m);
        }

        if (m instanceof THREE.MeshStandardMaterial) {
          applyMaxAnisotropy(m, this.maxAnisotropy);
          if (m.transparent) isTransparent = true;

          if (isVenue) {
            if (HIDDEN_VENUE_MATERIALS.has(m.name)) {
              hideMesh = true;
            }
            const hasEmissive =
              m.emissive && (m.emissive.r > 0.02 || m.emissive.g > 0.02 || m.emissive.b > 0.02);
            if (hasEmissive) {
              if (m.name === 'Venue balcony edge') {
                // Signature cool-blue broadcast balcony ring
                m.emissiveIntensity = 0.72;
                m.color.multiplyScalar(0.10);
              } else {
                // Subtle warm amber stair aisle ticks matching native 04-native
                m.emissiveIntensity = 0.16;
                m.color.multiplyScalar(0.04);
              }
              m.roughness = 0.92;
              m.metalness = 0.0;
              m.envMapIntensity = 0.005;
            } else if (m.name === 'Grandstand tiers' || m.name === 'Stadium seats') {
              // Pitch-dark broadcast stands reproducing native render's outside-court spill rolloff (p95 <= 5 sRGB);
              // high metalness with near-zero albedo suppresses dielectric F0=0.04 directional specular stripes.
              m.color.multiplyScalar(0.010);
              m.roughness = 1.0;
              m.metalness = 0.94;
              m.envMapIntensity = 0.002;
            } else {
              // Outer hall shell, stage surround & roof truss
              m.color.multiplyScalar(0.025);
              m.roughness = 1.0;
              m.metalness = 0.90;
              m.envMapIntensity = 0.004;
            }
            this.venueMaterials.push(m);
          } else if (trackFloors) {
            const maxChan = Math.max(m.color.r, m.color.g, m.color.b);
            if (m.name === 'Matte PVC court') {
              // Authentic matte charcoal-slate pebbled PVC court (sRGB ~68..78 matching native 04, uniform L/R)
              m.color.setRGB(
                Math.min(1, m.color.r * 1.55),
                Math.min(1, m.color.g * 1.65),
                Math.min(1, m.color.b * 1.85),
              );
              m.roughness = this.envAndLighting.planarReflectionsEnabled ? 0.84 : 0.90;
              m.metalness = 0.0;
              m.envMapIntensity = this.envAndLighting.planarReflectionsEnabled ? 0.24 : 0.14;
              if (m.normalMap) m.normalScale.set(0.22, 0.22);
              this.courtMaterials.push(m);
            } else if (m.name === 'Printed platform deck' || m.name === 'Road deck') {
              // Crisp matte architectural concrete platform decks with de-noised surface micro-relief
              m.color.setRGB(m.color.r * 0.96, m.color.g * 0.97, m.color.b * 0.98);
              m.roughness = 0.94;
              m.metalness = 0.0;
              m.envMapIntensity = 0.14;
              if (m.normalMap) m.normalScale.set(0.28, 0.28);
              this.propMaterials.push(m);
            } else if (m.name === 'Industrial field concrete') {
              // Matte architectural concrete walls, ramps & plinths calibrated for near-vertical overhead lighting
              m.color.setRGB(
                Math.min(1, m.color.r * 1.44),
                Math.min(1, m.color.g * 1.46),
                Math.min(1, m.color.b * 1.50),
              );
              m.roughness = 0.94;
              m.metalness = 0.0;
              m.envMapIntensity = 0.24;
              if (m.normalMap) m.normalScale.set(0.38, 0.38);
              this.propMaterials.push(m);
            } else if (m.name === 'CAD (0.521, 0.521, 0.521)') {
              // Central Energy Rune / Tech Core architectural plinth: match native mid-dark steel-grey plinth
              m.color.multiplyScalar(0.52);
              m.roughness = 0.92;
              m.metalness = 0.0;
              m.envMapIntensity = 0.14;
              if (m.normalMap) m.normalScale.set(0.14, 0.14);
              this.propMaterials.push(m);
            } else if (m.name === 'Energy cell porcelain') {
              // Resource station curved white energy modules: clean matte-satin architectural porcelain sheen
              m.roughness = 0.36;
              m.metalness = 0.02;
              m.envMapIntensity = 0.36;
              this.propMaterials.push(m);
            } else if (m.name === 'Black powder coated grille' || m.name === 'Fan cast housing') {
              // Perforated blower grilles & cast housings: suppress sub-pixel grazing fireflies while keeping dark charcoal tone
              m.color.setRGB(
                Math.max(m.color.r * 1.15, 0.015),
                Math.max(m.color.g * 1.15, 0.018),
                Math.max(m.color.b * 1.15, 0.022),
              );
              m.roughness = 0.94;
              m.metalness = 0.18;
              if (m.normalMap) m.normalScale.set(0.10, 0.10);
              m.envMapIntensity = 0.18;
              this.propMaterials.push(m);
            } else if (m.normalMap && m.normalScale.x > 0.08 && maxChan < 0.05) {
              // Dark anodized energy cell separators (`metal-mr` yields eff r≈0.43)
              m.color.setRGB(
                Math.max(m.color.r * 1.15, 0.014),
                Math.max(m.color.g * 1.15, 0.017),
                Math.max(m.color.b * 1.15, 0.022),
              );
              m.roughness = 0.84;
              m.metalness = 0.20;
              m.normalScale.set(0.14, 0.14);
              m.envMapIntensity = 0.36;
              this.propMaterials.push(m);
            } else {
              m.roughness = Math.max(0.28, m.roughness);
              if (m.normalMap) m.normalScale.set(0.14, 0.14);
              m.envMapIntensity = 0.22;
              if (m.emissive && (m.emissive.r > 0.05 || m.emissive.g > 0.05 || m.emissive.b > 0.05)) {
                m.emissiveIntensity = Math.max(2.6, m.emissiveIntensity || 1.0);
              }
              this.propMaterials.push(m);
            }
          } else {
            if (m.name === 'Perimeter rails') {
              m.roughness = 0.58;
              m.metalness = 0.24;
              m.envMapIntensity = 0.36;
              this.propMaterials.push(m);
            } else if (m.name === 'Perimeter filtered net') {
              m.transparent = true;
              m.depthWrite = false;
              m.opacity = 0.74;
              m.roughness = 0.90;
              m.envMapIntensity = 0.10;
              this.propMaterials.push(m);
              isTransparent = true;
            } else {
              m.roughness = Math.max(0.28, m.roughness);
              m.envMapIntensity = 0.22;
              if (m.emissive && (m.emissive.r > 0.05 || m.emissive.g > 0.05 || m.emissive.b > 0.05)) {
                m.emissiveIntensity = Math.max(2.6, m.emissiveIntensity || 1.0);
              }
              this.propMaterials.push(m);
            }
          }
        }
        return m;
      };

      if (Array.isArray(obj.material)) {
        obj.material = obj.material.map(processMat);
      } else if (obj.material) {
        obj.material = processMat(obj.material);
      }

      if (hideMesh) {
        obj.visible = false;
      }
      obj.receiveShadow = receiveShadows && !isTransparent && !isVenue;
      obj.castShadow =
        castShadows &&
        !isVenue &&
        !isTransparent &&
        !obj.name.toLowerCase().includes('floor');
    });
  }

  private async buildLabFlatFloor(epoch: number): Promise<void> {
    const planeGeo = new THREE.PlaneGeometry(400, 400);
    planeGeo.rotateX(-Math.PI * 0.5);

    const skyGeo = new THREE.SphereGeometry(160, 32, 16);

    if (!this.isWebGpu) {
      // WebGL2: seamless studio sky-dome gradient + analytic fwidth() infinite grid + shadow receiver
      const skyMat = new THREE.ShaderMaterial({
        vertexShader: LAB_SKY_VERT,
        fragmentShader: LAB_SKY_FRAG,
        side: THREE.BackSide,
        depthWrite: false,
        fog: false,
      });
      this.labSkyDome = new THREE.Mesh(skyGeo, skyMat);
      this.labSkyDome.name = 'LabSkyDome';
      this.labSkyDome.frustumCulled = false;
      this.labSkyDome.renderOrder = -10;
      this.arenaGroup.add(this.labSkyDome);

      const shaderMat = new THREE.ShaderMaterial({
        vertexShader: LAB_GRID_VERT,
        fragmentShader: LAB_GRID_FRAG,
        uniforms: {
          uCameraPos: { value: new THREE.Vector3() },
        },
        extensions: {
          derivatives: true,
        } as THREE.ShaderMaterialParameters['extensions'],
      });
      this.labGridShaderMat = shaderMat;
      this.labGridMesh = new THREE.Mesh(planeGeo, shaderMat);
      this.labGridMesh.receiveShadow = false;
      this.arenaGroup.add(this.labGridMesh);

      const shadowMat = new THREE.ShadowMaterial({ opacity: 0.34 });
      this.labShadowPlane = new THREE.Mesh(planeGeo, shadowMat);
      this.labShadowPlane.position.y = 0.002;
      this.labShadowPlane.receiveShadow = true;
      this.arenaGroup.add(this.labShadowPlane);
      this.disposableArenaResources.push(planeGeo, skyGeo, skyMat, shaderMat, shadowMat);
      return;
    }

    // WebGPU: TSL sky-dome gradient + analytic fwidth() MeshStandardNodeMaterial (receives shadows & fog!)
    try {
      const [skyMat, gridMat] = await Promise.all([
        createWebGpuLabSkyMaterial(),
        createWebGpuLabGridMaterial(),
      ]);
      if (epoch !== this.loadEpoch) {
        planeGeo.dispose();
        skyGeo.dispose();
        skyMat.dispose();
        gridMat.dispose();
        return;
      }

      this.labSkyDome = new THREE.Mesh(skyGeo, skyMat);
      this.labSkyDome.name = 'LabSkyDome';
      this.labSkyDome.frustumCulled = false;
      this.labSkyDome.renderOrder = -10;
      this.arenaGroup.add(this.labSkyDome);

      this.labGridMesh = new THREE.Mesh(planeGeo, gridMat);
      this.labGridMesh.receiveShadow = true;
      this.arenaGroup.add(this.labGridMesh);
      this.disposableArenaResources.push(planeGeo, skyGeo, skyMat, gridMat);
    } catch (err) {
      console.warn('[ArenaSceneManager] WebGPU lab_flat TSL fallback:', err);
      skyGeo.dispose();
      const gridTex = createFallbackLabGridTexture(this.maxAnisotropy);
      this.labGridTex = gridTex;
      const mat = new THREE.MeshStandardMaterial({
        map: gridTex,
        roughness: 0.72,
        metalness: 0.04,
      });
      this.labGridMesh = new THREE.Mesh(planeGeo, mat);
      this.labGridMesh.receiveShadow = true;
      this.arenaGroup.add(this.labGridMesh);
      this.disposableArenaResources.push(planeGeo, mat);
    }
  }

  /** Update camera-snapped infinite lab floor/sky, arena prop kinematics/LEDs, and instanced projectiles. */
  updateFrame(
    cameraPosThree: THREE.Vector3,
    props: RenderPropState,
    projectiles: readonly RenderProjectileState[],
    timestampMs: number,
    cameraFar?: number,
  ): void {
    // 1. Snap infinite lab floor, sky-dome & shadow frustum around camera
    if (this.labSkyDome) {
      this.labSkyDome.position.copy(cameraPosThree);
      const scale =
        cameraFar && Number.isFinite(cameraFar) && cameraFar < 190
          ? Math.max(0.25, (cameraFar * 0.85) / 160)
          : 1.0;
      if (Math.abs(this.labSkyDome.scale.x - scale) > 1e-4) {
        this.labSkyDome.scale.setScalar(scale);
      }
    }
    if (this.labGridMesh) {
      const snapX = Math.floor(cameraPosThree.x * 0.1) * 10;
      const snapZ = Math.floor(cameraPosThree.z * 0.1) * 10;
      this.labGridMesh.position.set(snapX, 0, snapZ);
      if (this.labShadowPlane) {
        this.labShadowPlane.position.set(snapX, 0.002, snapZ);
      }
      if (this.labGridShaderMat) {
        (this.labGridShaderMat.uniforms.uCameraPos.value as THREE.Vector3).copy(cameraPosThree);
      }
      if (snapX !== this.lastLabSnapX || snapZ !== this.lastLabSnapZ) {
        this.lastLabSnapX = snapX;
        this.lastLabSnapZ = snapZ;
        this.updateShadowFrustum(snapX, snapZ);
      }
    }

    // 2. Evaluate MJCF props kinematics & emissive LEDs
    if (this.propAssembly) {
      this.propAssembly.evaluateTransforms(props, this.propMatrices);
      for (let g = 1; g < PROP_TRANSFORM_COUNT; g++) {
        const wrappers = this.propTransformGroups[g];
        if (wrappers.length === 0) continue;
        const mat = this.propMatrices[g];
        for (const w of wrappers) {
          w.matrix.copy(mat);
          w.matrixWorldNeedsUpdate = true;
        }
      }
    }
    if (this.propLightTargets.length > 0) {
      updateArenaPropEmissiveMaterials(
        this.propLightTargets,
        props,
        timestampMs * 0.001,
        this.propHpTracker,
        this.energyRunePatterns,
      );
    }
    if (this.stationChamberLamps.red) {
      this.stationChamberLamps.red.intensity = computeStationChamberLampIntensity(
        props.stationDoorOpenRed,
      );
    }
    if (this.stationChamberLamps.blue) {
      this.stationChamberLamps.blue.intensity = computeStationChamberLampIntensity(
        props.stationDoorOpenBlue,
      );
    }

    // 3. Update instanced 17mm/42mm fluorescent balls, velocity streaks & muzzle flashes
    this.projectileRenderer.update(projectiles, cameraPosThree, timestampMs);
  }

  getProjectileRenderer(): ProjectileTrailRenderer {
    return this.projectileRenderer;
  }

  private scheduleDeferredBatchDispose(resources: Array<{ dispose(): void }>): void {
    if (resources.length === 0) return;
    if (this.disposed) {
      for (const res of resources) res.dispose();
      return;
    }
    const disposeAll = () => {
      for (const res of resources) {
        if (this.scheduledDeferredDisposals.delete(res)) {
          res.dispose();
        }
      }
    };
    for (const res of resources) {
      this.scheduledDeferredDisposals.add(res);
    }

    if (typeof requestAnimationFrame === 'function') {
      const state = { id1: 0, id2: 0, cancelled: false };
      this.pendingDeferredRafs.add(state);
      state.id1 = requestAnimationFrame(() => {
        if (state.cancelled || this.disposed) return;
        state.id2 = requestAnimationFrame(() => {
          this.pendingDeferredRafs.delete(state);
          if (!state.cancelled && !this.disposed) {
            disposeAll();
          }
        });
      });
    } else {
      const timer = setTimeout(() => {
        this.pendingDeferredTimers.delete(timer);
        if (!this.disposed) disposeAll();
      }, 34);
      this.pendingDeferredTimers.add(timer);
    }
  }

  private parkResourcesForDeferredDispose(resources: Array<{ dispose(): void }>): void {
    if (resources.length === 0) return;
    if (this.disposed) {
      for (const res of resources) res.dispose();
      return;
    }
    this.awaitingCommitDisposals.push(...resources);
    // Safety fallback if the tab is backgrounded and `notifyFrameRendered()` is delayed
    const timer = setTimeout(() => {
      this.pendingDeferredTimers.delete(timer);
      if (this.disposed || this.awaitingCommitDisposals.length === 0) return;
      const remaining: Array<{ dispose(): void }> = [];
      const toFlush: Array<{ dispose(): void }> = [];
      const targetSet = new Set(resources);
      for (const item of this.awaitingCommitDisposals) {
        if (targetSet.has(item)) toFlush.push(item);
        else remaining.push(item);
      }
      this.awaitingCommitDisposals = remaining;
      for (const res of toFlush) res.dispose();
    }, 500);
    this.pendingDeferredTimers.add(timer);
  }

  private clearVenueResources(deferWebGpuDispose = false): void {
    while (this.venueGroup.children.length > 0) {
      this.venueGroup.remove(this.venueGroup.children[0]);
    }
    this.venueMaterials = [];
    this.loadedVenueId = '';
    const toDispose = this.disposableVenueResources.splice(0);
    if (deferWebGpuDispose && !this.disposed) {
      this.parkResourcesForDeferredDispose(toDispose);
    } else {
      for (const res of toDispose) res.dispose();
    }
  }

  private disposeAssembledArenaEntry(entry: AssembledArenaEntry, deferWebGpuDispose: boolean): void {
    const retired = entry.disposableResources.splice(0);
    entry.arenaChildren.length = 0;
    entry.propsChildren.length = 0;
    entry.courtMaterials.length = 0;
    entry.propMaterials.length = 0;
    entry.propLightTargets.length = 0;
    entry.floorPrintMesh = null;
    entry.propAssembly = null;
    entry.stationChamberLamps.red = null;
    entry.stationChamberLamps.blue = null;
    for (let i = 0; i < entry.propTransformGroups.length; i++) {
      entry.propTransformGroups[i].length = 0;
    }
    if (retired.length === 0) return;
    if (deferWebGpuDispose && !this.disposed) {
      this.parkResourcesForDeferredDispose(retired);
    } else {
      for (const res of retired) res.dispose();
    }
  }

  private setCachedAssembledArena(arenaId: string, entry: AssembledArenaEntry): void {
    const prev = this.assembledArenaCache.get(arenaId);
    if (prev && prev !== entry) {
      this.assembledArenaCache.delete(arenaId);
      this.disposeAssembledArenaEntry(prev, this.isWebGpu);
    }
    this.assembledArenaCache.set(arenaId, entry);

    while (this.assembledArenaCache.size > ArenaSceneManager.MAX_ASSEMBLED_ARENA_CACHE_ENTRIES) {
      let oldestKey: string | undefined;
      for (const candidateKey of this.assembledArenaCache.keys()) {
        if (candidateKey !== arenaId) {
          oldestKey = candidateKey;
          break;
        }
      }
      if (!oldestKey) break;
      const evicted = this.assembledArenaCache.get(oldestKey);
      this.assembledArenaCache.delete(oldestKey);
      if (evicted) {
        this.disposeAssembledArenaEntry(evicted, this.isWebGpu);
      }
    }
  }

  private parkActiveAssembledArena(): void {
    const entry = this.activeAssembledEntry;
    if (!entry) return;
    this.activeAssembledEntry = null;

    entry.arenaChildren = this.arenaGroup.children.slice();
    while (this.arenaGroup.children.length > 0) {
      this.arenaGroup.remove(this.arenaGroup.children[0]);
    }
    entry.propsChildren = this.propsGroup.children.slice();
    while (this.propsGroup.children.length > 0) {
      this.propsGroup.remove(this.propsGroup.children[0]);
    }

    entry.floorPrintMesh = this.floorPrintMesh;
    entry.propAssembly = this.propAssembly;
    entry.propTransformGroups = this.propTransformGroups;
    entry.propLightTargets = this.propLightTargets;
    entry.stationChamberLamps = this.stationChamberLamps;
    entry.propHpTracker = this.propHpTracker;
    entry.courtMaterials = this.courtMaterials;
    entry.propMaterials = this.propMaterials;
    entry.disposableResources = this.disposableArenaResources;
    entry.arenaHalfW = this.arenaHalfW;
    entry.arenaHalfD = this.arenaHalfD;

    // Refresh LRU recency so the outgoing arena stays hot
    this.assembledArenaCache.delete(entry.arenaId);
    this.assembledArenaCache.set(entry.arenaId, entry);

    // Reset active slots with fresh containers so subsequent arenas never alias parked arrays
    this.labGridMesh = null;
    this.labGridShaderMat = null;
    this.labShadowPlane = null;
    this.labSkyDome = null;
    this.lastLabSnapX = Number.NaN;
    this.lastLabSnapZ = Number.NaN;
    this.floorPrintMesh = null;
    this.propAssembly = null;
    this.propTransformGroups = Array.from({ length: PROP_TRANSFORM_COUNT }, () => []);
    this.propLightTargets = [];
    this.stationChamberLamps = { red: null, blue: null };
    this.propHpTracker = { baseMaxHp: 10000, outpostMaxHp: 1000 };
    this.courtMaterials = [];
    this.propMaterials = [];
    this.disposableArenaResources = [];
    this.projectileRenderer.reset();
  }

  private mountCachedAssembledArena(entry: AssembledArenaEntry): void {
    // Refresh LRU recency in both assembled arena cache and floor-print cache
    this.assembledArenaCache.delete(entry.arenaId);
    this.assembledArenaCache.set(entry.arenaId, entry);
    if (entry.arenaDir) {
      this.getCachedFloorPrint(entry.arenaDir);
    }

    for (const child of entry.arenaChildren) {
      this.arenaGroup.add(child);
    }
    entry.arenaChildren = [];

    for (const child of entry.propsChildren) {
      this.propsGroup.add(child);
    }
    entry.propsChildren = [];

    this.floorPrintMesh = entry.floorPrintMesh;
    this.propAssembly = entry.propAssembly;
    this.propTransformGroups = entry.propTransformGroups;
    this.propLightTargets = entry.propLightTargets;
    this.stationChamberLamps = entry.stationChamberLamps;
    this.propHpTracker = entry.propHpTracker;
    this.courtMaterials = entry.courtMaterials;
    this.propMaterials = entry.propMaterials;
    this.disposableArenaResources = entry.disposableResources;
    this.arenaHalfW = entry.arenaHalfW;
    this.arenaHalfD = entry.arenaHalfD;
    this.activeAssembledEntry = entry;
  }

  private clearArenaAndProps(deferWebGpuDispose = false): void {
    const emptyGroup = (group: THREE.Group) => {
      while (group.children.length > 0) {
        group.remove(group.children[0]);
      }
    };

    emptyGroup(this.arenaGroup);
    emptyGroup(this.propsGroup);

    const toDispose = this.disposableArenaResources.splice(0);
    if (this.labGridTex) {
      toDispose.push(this.labGridTex);
      this.labGridTex = null;
    }

    if (deferWebGpuDispose && !this.disposed) {
      this.parkResourcesForDeferredDispose(toDispose);
    } else {
      for (const res of toDispose) {
        res.dispose();
      }
    }

    this.labGridMesh = null;
    this.labGridShaderMat = null;
    this.labShadowPlane = null;
    this.labSkyDome = null;
    this.lastLabSnapX = Number.NaN;
    this.lastLabSnapZ = Number.NaN;
    this.floorPrintMesh = null;

    this.propAssembly = null;
    this.propLightTargets = [];
    this.stationChamberLamps.red = null;
    this.stationChamberLamps.blue = null;
    this.propHpTracker = { baseMaxHp: 10000, outpostMaxHp: 1000 };
    this.courtMaterials = [];
    this.propMaterials = [];
    for (let i = 0; i < PROP_TRANSFORM_COUNT; i++) {
      this.propTransformGroups[i].length = 0;
    }
    this.projectileRenderer.reset();
  }

  dispose(): void {
    this.disposed = true;
    this.loadEpoch++;

    for (const raf of this.pendingDeferredRafs) {
      raf.cancelled = true;
      if (typeof cancelAnimationFrame === 'function') {
        if (raf.id1) cancelAnimationFrame(raf.id1);
        if (raf.id2) cancelAnimationFrame(raf.id2);
      }
    }
    this.pendingDeferredRafs.clear();

    for (const timer of this.pendingDeferredTimers) clearTimeout(timer);
    this.pendingDeferredTimers.clear();

    for (const res of this.awaitingCommitDisposals.splice(0)) res.dispose();
    for (const res of this.scheduledDeferredDisposals) res.dispose();
    this.scheduledDeferredDisposals.clear();

    if (this.activeAssembledEntry) {
      // Detach active cached arena's resources from `disposableArenaResources` so the
      // `assembledArenaCache` sweep below disposes every cached entry exactly once.
      this.activeAssembledEntry = null;
      this.disposableArenaResources = [];
    }
    this.clearArenaAndProps(false);
    for (const entry of this.assembledArenaCache.values()) {
      this.disposeAssembledArenaEntry(entry, false);
    }
    this.assembledArenaCache.clear();
    this.clearVenueResources(false);

    if (this.energyRunePatterns) {
      this.energyRunePatterns.dispose();
      this.energyRunePatterns = null;
    }
    for (const entry of this.floorPrintCache.values()) {
      this.disposeFloorPrintEntry(entry, false);
    }
    this.floorPrintCache.clear();

    this.envAndLighting.dispose();
    this.projectileRenderer.dispose();
  }
}

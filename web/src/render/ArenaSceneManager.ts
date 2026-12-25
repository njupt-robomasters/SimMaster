import * as THREE from 'three';
import type {
  QualityPreset,
  RenderProjectileState,
  RenderPropState,
  RenderQualityConfig,
} from '@/contracts';
import { AssetModelLoader } from './AssetModelLoader';
import { mujocoDirToThree, mujocoPosToThree } from './CoordinateTransform';
import {
  BASE_CORE_Y_MIN,
  BASE_CORE_Y_SPAN,
  PROP_GROUP_CROWN_BLUE,
  PROP_GROUP_CROWN_RED,
  PROP_GROUP_OUTPOST_BLUE_FOOT,
  PROP_GROUP_OUTPOST_BLUE_ROTOR,
  PROP_GROUP_OUTPOST_RED_FOOT,
  PROP_GROUP_OUTPOST_RED_ROTOR,
  PROP_TRANSFORM_COUNT,
  PropAssembly,
  configurePropRoleMaterial,
  ensureBaseCoreVerticalUvs,
  updatePropEmissiveMaterials,
  type PropLightTarget,
} from './PropAssembly';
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

interface PmremGeneratorLike {
  fromScene(scene: THREE.Scene, sigma?: number): { texture: THREE.Texture; dispose(): void };
  fromEquirectangular(texture: THREE.Texture): { texture: THREE.Texture; dispose(): void };
  dispose(): void;
}

interface PrepareArenaOptions {
  trackFloors?: boolean;
  castShadows?: boolean;
  receiveShadows?: boolean;
  isVenue?: boolean;
}

const MAX_ACTIVE_PROJECTILES = 1024;
const MAX_RESTING_PROJECTILES = 2048;

const FLOOR_PRINT_ATLAS_W = 8192;
const FLOOR_PRINT_ATLAS_H = 4096;

const STUDIO_BG_HEX = 0x05080d;
// ACES-calibrated linear scene colors that display as exact sRGB #142031 (zenith) -> #384557 (horizon)
// matching native 06-native-arena-lab-flat.png across WebGPU PostProcessing & WebGL2 EffectComposer.
const LAB_ZENITH_HEX = 0x2a3544;
const LAB_HORIZON_HEX = 0x444f5c;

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

const _tmpPos = new THREE.Vector3();
const _tmpVel = new THREE.Vector3();
const _tmpQuat = new THREE.Quaternion();
const _tmpScale = new THREE.Vector3();
const _tmpMat = new THREE.Matrix4();
const _tmpUp = new THREE.Vector3(0, 1, 0);

function buildProceduralStudioEnvScene(): THREE.Scene {
  const envScene = new THREE.Scene();
  envScene.background = new THREE.Color(0x05080f);

  // 3x5 broadcast ceiling softbox lamp bank matching SimRender/shaders/lighting.hlsli overhead grid
  const panelGeo = new THREE.PlaneGeometry(3.8, 1.45);
  const centerLampMat = new THREE.MeshBasicMaterial({
    color: new THREE.Color(5.4, 5.8, 6.4),
    side: THREE.DoubleSide,
  });
  const outerLampMat = new THREE.MeshBasicMaterial({
    color: new THREE.Color(3.6, 3.9, 4.4),
    side: THREE.DoubleSide,
  });
  const coolRimBankMat = new THREE.MeshBasicMaterial({
    color: new THREE.Color(0.52, 0.78, 1.18),
    side: THREE.DoubleSide,
  });
  const warmSideBankMat = new THREE.MeshBasicMaterial({
    color: new THREE.Color(0.32, 0.40, 0.56),
    side: THREE.DoubleSide,
  });
  const floorBounceMat = new THREE.MeshBasicMaterial({
    color: new THREE.Color(0.08, 0.10, 0.14),
    side: THREE.DoubleSide,
  });

  for (const x of [-10, -5, 0, 5, 10]) {
    for (const z of [-4.8, 0, 4.8]) {
      const isCore = Math.abs(x) <= 5 && z === 0;
      const panel = new THREE.Mesh(panelGeo, isCore ? centerLampMat : outerLampMat);
      panel.position.set(x, 9.2, z);
      panel.rotation.x = Math.PI * 0.5;
      envScene.add(panel);
    }
  }

  // Broad cool broadcast softbox fill banks for crisp beveled rim sheen on PVC court & anodized metal
  const rimBankGeo = new THREE.PlaneGeometry(18, 3.2);
  const northRim = new THREE.Mesh(rimBankGeo, coolRimBankMat);
  northRim.position.set(6, 5.2, -13);
  northRim.lookAt(0, 0, 0);
  envScene.add(northRim);

  const southRim = new THREE.Mesh(rimBankGeo, warmSideBankMat);
  southRim.position.set(-8, 4.6, 13);
  southRim.lookAt(0, 0, 0);
  envScene.add(southRim);

  const floorBounce = new THREE.Mesh(new THREE.PlaneGeometry(34, 34), floorBounceMat);
  floorBounce.position.set(0, -4, 0);
  floorBounce.rotation.x = -Math.PI * 0.5;
  envScene.add(floorBounce);

  return envScene;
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
    side: THREE.DoubleSide,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.receiveShadow = true;
  mesh.castShadow = false;
  return mesh;
}

/**
 * Build single-draw BufferGeometry for all patches in `floor-print.json`
 * matching `SimRender/assets/floor_print.cpp:25-44`.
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
 * Build WebGL2 SDF-antialiased `fieldPaint` decal material matching `SimRender/shaders/material.hlsli:57-71`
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
    roughness: 0.86,
    metalness: 0.0,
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
): void {
  fieldRoot.updateMatrixWorld(true);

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
      }
    }
  });
}

function shadowMapSizeForPreset(preset: QualityPreset): number {
  switch (preset) {
    case 'low':
      return 1024;
    case 'medium':
      return 2048;
    case 'high':
      return 2048;
    case 'ultra':
      return 4096;
  }
}

/**
 * Manages arena loading (`lab_flat`, `rmul2027_1v1`, `rmul2027_3v3`, `rmuc2027_7v7`),
 * dark broadcast studio venue & PMREM lighting, `floor-print` SDF decals, 5 interactive MJCF props,
 * arena stickers, and instanced 17mm/42mm projectiles.
 */
export class ArenaSceneManager {
  readonly scene: THREE.Scene;
  private readonly loader: AssetModelLoader;
  private readonly isWebGpu: boolean;
  private readonly maxAnisotropy: number;

  private readonly arenaGroup = new THREE.Group();
  private readonly venueGroup = new THREE.Group();
  private readonly propsGroup = new THREE.Group();

  private readonly keyLight: THREE.DirectionalLight;
  private readonly fillLight: THREE.DirectionalLight;
  private readonly hemiLight: THREE.HemisphereLight;
  private readonly courtFixtures: THREE.PointLight[] = [];

  private pmremRenderTarget: { texture: THREE.Texture; dispose(): void } | null = null;
  private envSceneProcedural: THREE.Scene | null = null;
  private onEnvironmentChanged?: (envMap: THREE.Texture | null) => void;

  private activeArenaId = '';
  private activeVenueId = '';
  private loadEpoch = 0;

  private labGridMesh: THREE.Mesh | null = null;
  private labGridShaderMat: THREE.ShaderMaterial | null = null;
  private labShadowPlane: THREE.Mesh | null = null;
  private labSkyDome: THREE.Mesh | null = null;
  private labGridTex: THREE.CanvasTexture | null = null;

  private floorPrintMesh: THREE.Mesh | null = null;

  private propAssembly: PropAssembly | null = null;
  private propTransformGroups: Array<THREE.Group[]> = Array.from(
    { length: PROP_TRANSFORM_COUNT },
    () => [],
  );
  private propMatrices: THREE.Matrix4[] = Array.from(
    { length: PROP_TRANSFORM_COUNT },
    () => new THREE.Matrix4(),
  );
  private propLightTargets: PropLightTarget[] = [];
  private disposableArenaResources: Array<{ dispose(): void }> = [];

  private courtMaterials: THREE.MeshStandardMaterial[] = [];
  private venueMaterials: THREE.MeshStandardMaterial[] = [];
  private propMaterials: THREE.MeshStandardMaterial[] = [];
  private lastPlanarReflections = true;

  private activeProjectiles17Mesh: THREE.InstancedMesh;
  private activeProjectiles42Mesh: THREE.InstancedMesh;
  private restingProjectiles17Mesh: THREE.InstancedMesh;
  private restingProjectiles42Mesh: THREE.InstancedMesh;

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
  ) {
    this.scene = scene;
    this.loader = loader;
    this.isWebGpu = isWebGpu;
    this.maxAnisotropy = Math.min(16, Math.max(1, maxAnisotropy));

    this.scene.background = new THREE.Color(STUDIO_BG_HEX);

    this.arenaGroup.name = 'ArenaRoot';
    this.venueGroup.name = 'VenueRoot';
    this.propsGroup.name = 'PropsRoot';
    this.scene.add(this.arenaGroup, this.venueGroup, this.propsGroup);

    // Broadcast RMUC studio lighting calibrated against SimRender/shaders/lighting.hlsli & live broadcast refs:
    // Cool-tinted ambient bounce + angled shadow-casting key + crisp side-rear rim light + subtle overhead court pool
    this.hemiLight = new THREE.HemisphereLight(0xb8d2ff, 0x080c14, 0.13);
    this.scene.add(this.hemiLight);

    this.keyLight = new THREE.DirectionalLight(0xeef5ff, 3.25);
    this.keyLight.position.set(5.2, 15.8, 4.4);
    this.keyLight.castShadow = true;
    this.keyLight.shadow.bias = -0.00025;
    this.keyLight.shadow.normalBias = 0.018;
    this.keyLight.shadow.radius = 1.65;
    this.keyLight.shadow.camera.near = 1.0;
    this.keyLight.shadow.camera.far = 48.0;
    this.scene.add(this.keyLight);
    this.scene.add(this.keyLight.target);

    // Cool broadcast rim light sculpted from upper side-rear (avoids direct specular wash on PVC floor)
    this.fillLight = new THREE.DirectionalLight(0xa2ccff, 0.34);
    this.fillLight.position.set(14.0, 9.0, -8.0);
    this.fillLight.castShadow = false;
    this.scene.add(this.fillLight);

    // Subtle overhead court pool fixtures (kept restrained so keyLight shadows remain rich & dimensional)
    for (const x of [-8.5, 0.0, 8.5]) {
      const fixture = new THREE.PointLight(0xeaf2ff, 14, 12.5, 2.0);
      fixture.position.set(x, 7.8, 0);
      fixture.castShadow = false;
      this.scene.add(fixture);
      this.courtFixtures.push(fixture);
    }

    // Instanced glowing 17mm & 42mm projectiles (flying & resting)
    const geo17 = new THREE.SphereGeometry(0.0085, 10, 8);
    const geo42 = new THREE.SphereGeometry(0.021, 12, 10);

    const activeMat17 = new THREE.MeshStandardMaterial({
      color: 0xd9f76c,
      emissive: new THREE.Color(0.55, 1.0, 0.25),
      emissiveIntensity: 10.0,
      roughness: 0.35,
      metalness: 0.0,
    });
    const activeMat42 = new THREE.MeshStandardMaterial({
      color: 0xeaff78,
      emissive: new THREE.Color(0.68, 1.0, 0.28),
      emissiveIntensity: 11.0,
      roughness: 0.32,
      metalness: 0.0,
    });
    const restingMat = new THREE.MeshStandardMaterial({
      color: 0xb9c969,
      emissive: new THREE.Color(0.22, 0.42, 0.10),
      emissiveIntensity: 0.9,
      roughness: 0.55,
      metalness: 0.0,
    });

    this.activeProjectiles17Mesh = new THREE.InstancedMesh(geo17, activeMat17, MAX_ACTIVE_PROJECTILES);
    this.activeProjectiles42Mesh = new THREE.InstancedMesh(geo42, activeMat42, MAX_ACTIVE_PROJECTILES);
    this.restingProjectiles17Mesh = new THREE.InstancedMesh(geo17, restingMat, MAX_RESTING_PROJECTILES);
    this.restingProjectiles42Mesh = new THREE.InstancedMesh(geo42, restingMat.clone(), MAX_RESTING_PROJECTILES);

    for (const mesh of [
      this.activeProjectiles17Mesh,
      this.activeProjectiles42Mesh,
      this.restingProjectiles17Mesh,
      this.restingProjectiles42Mesh,
    ]) {
      mesh.count = 0;
      mesh.frustumCulled = false;
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      this.scene.add(mesh);
    }
  }

  setEnvironmentListener(cb: (envMap: THREE.Texture | null) => void): void {
    this.onEnvironmentChanged = cb;
    if (this.pmremRenderTarget) {
      cb(this.pmremRenderTarget.texture);
    }
  }

  getEnvironmentTexture(): THREE.Texture | null {
    return this.pmremRenderTarget?.texture ?? null;
  }

  getActiveArenaId(): string {
    return this.activeArenaId;
  }

  /**
   * Initialize instant procedural PMREM studio environment lighting and asynchronously
   * upgrade to `venues/<venueId>/env.hdr` if available.
   */
  initEnvironment(
    pmremGenerator: PmremGeneratorLike | null,
    envHdrPath = 'venues/default_studio/env.hdr',
  ): void {
    if (!pmremGenerator) return;

    // 1. Immediate crisp procedural studio environment so frame 1 always looks dimensional
    this.envSceneProcedural = buildProceduralStudioEnvScene();
    const proceduralRT = pmremGenerator.fromScene(this.envSceneProcedural, 0.04);
    this.replaceEnvironmentTarget(proceduralRT);

    // 2. Async upgrade from studio HDRI when available
    void this.loader.loadHdr(envHdrPath).then((hdr) => {
      if (!hdr || !this.envSceneProcedural) return;
      try {
        const hdrRT = pmremGenerator.fromEquirectangular(hdr);
        this.replaceEnvironmentTarget(hdrRT);
      } catch {
        // Keep procedural studio environment cleanly
      }
    });
  }

  private replaceEnvironmentTarget(rt: { texture: THREE.Texture; dispose(): void }): void {
    const prev = this.pmremRenderTarget;
    this.pmremRenderTarget = rt;
    this.scene.environment = rt.texture;
    if ('environmentIntensity' in this.scene) {
      (this.scene as THREE.Scene & { environmentIntensity: number }).environmentIntensity = 0.18;
    }
    this.syncExplicitEnvMaps();
    this.onEnvironmentChanged?.(rt.texture);
    prev?.dispose();
  }

  private syncExplicitEnvMaps(): void {
    const env = this.pmremRenderTarget?.texture ?? null;
    if (!env) return;

    // Under WebGPURenderer (three@0.175.0), per-material `envMapIntensity` is respected when
    // `material.envMap` is explicitly assigned; bind on venue, court & prop materials for exact contrast.
    for (const m of this.venueMaterials) {
      if (this.isWebGpu) m.envMap = env;
      m.envMapIntensity = 0.01;
      m.needsUpdate = true;
    }
    const courtEnvGain = this.lastPlanarReflections ? 0.34 : 0.18;
    for (const m of this.courtMaterials) {
      if (this.isWebGpu) m.envMap = env;
      m.envMapIntensity = courtEnvGain;
      m.needsUpdate = true;
    }
    for (const m of this.propMaterials) {
      if (this.isWebGpu) m.envMap = env;
      m.needsUpdate = true;
    }
  }

  applyQuality(quality: RenderQualityConfig): void {
    this.lastPlanarReflections = quality.planarReflections;
    this.keyLight.castShadow = quality.shadows;
    const mapSize = shadowMapSizeForPreset(quality.preset);
    if (this.keyLight.shadow.mapSize.x !== mapSize) {
      this.keyLight.shadow.mapSize.set(mapSize, mapSize);
      if (this.keyLight.shadow.map) {
        this.keyLight.shadow.map.dispose();
        this.keyLight.shadow.map = null;
      }
    }
    this.updateShadowFrustum();

    // Matte PVC court satin sheen toggle — NEVER overwrite Printed platform deck to glossy!
    const courtEnvGain = quality.planarReflections ? 0.34 : 0.18;
    const courtRoughness = quality.planarReflections ? 0.58 : 0.72;
    const env = this.pmremRenderTarget?.texture ?? null;
    for (const mat of this.courtMaterials) {
      if (this.isWebGpu && env) mat.envMap = env;
      mat.envMapIntensity = courtEnvGain;
      mat.roughness = courtRoughness;
      mat.needsUpdate = true;
    }
  }

  private configureArenaLightingMode(isLabFlat: boolean): void {
    if (isLabFlat) {
      this.scene.background = new THREE.Color(LAB_ZENITH_HEX);
      this.scene.fog = new THREE.Fog(LAB_HORIZON_HEX, 36, 115);
      this.hemiLight.intensity = 0.36;
      this.keyLight.intensity = 2.6;
      this.fillLight.intensity = 0.38;
      for (const f of this.courtFixtures) f.intensity = 0;
    } else {
      this.scene.background = new THREE.Color(STUDIO_BG_HEX);
      this.scene.fog = null;
      this.hemiLight.intensity = 0.13;
      this.keyLight.intensity = 3.25;
      this.fillLight.intensity = 0.34;
      for (const f of this.courtFixtures) f.intensity = 14;
    }
  }

  private updateShadowFrustum(centerX = 0, centerZ = 0): void {
    const cam = this.keyLight.shadow.camera;
    const isLab = this.activeArenaId === 'lab_flat';
    const padX = isLab ? 16 : Math.max(6, this.arenaHalfW + 3.2);
    const padZ = isLab ? 16 : Math.max(6, this.arenaHalfD + 3.2);
    cam.left = -padX;
    cam.right = padX;
    cam.top = padZ;
    cam.bottom = -padZ;
    cam.updateProjectionMatrix();

    if (isLab) {
      this.keyLight.position.set(centerX + 3.2, 16.0, centerZ + 2.6);
    } else {
      this.keyLight.position.set(centerX + 5.2, 15.8, centerZ + 4.4);
    }
    this.keyLight.target.position.set(centerX, 0, centerZ);
    this.keyLight.target.updateMatrixWorld();
  }

  private hasAssetFile(relPath: string): boolean {
    if (!this.assetManifestPaths) return true;
    return this.assetManifestPaths.has(relPath);
  }

  async loadArena(arenaId: string, venueId: string): Promise<void> {
    const targetVenue = venueId || 'default_studio';
    if (this.activeArenaId === arenaId && this.activeVenueId === targetVenue) {
      return;
    }

    const epoch = ++this.loadEpoch;
    this.activeArenaId = arenaId;
    this.activeVenueId = targetVenue;

    this.clearArenaAndProps();
    // Hide all arena/props/venue groups until 100% of field, decals, props & stadium venue
    // finish parallel loading & assembly — then flip visible atomically in a single frame!
    this.arenaGroup.visible = false;
    this.propsGroup.visible = false;
    this.venueGroup.visible = false;

    if (!this.manifestCache || !this.assetManifestLoaded) {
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
    if (epoch !== this.loadEpoch) return;

    if (arenaId === 'lab_flat') {
      this.arenaHalfW = 16;
      this.arenaHalfD = 16;
      this.configureArenaLightingMode(true);
      await this.buildLabFlatFloor(epoch);
      if (epoch !== this.loadEpoch) return;
      this.updateShadowFrustum(0, 0);
      this.arenaGroup.visible = true;
      this.propsGroup.visible = true;
      this.venueGroup.visible = true;
      return;
    }

    this.configureArenaLightingMode(false);

    const arenaEntry = this.manifestCache.arenas?.find((a) => a.id === arenaId);
    const fieldRelPath = arenaEntry?.assetPath ?? `arenas/${arenaId}/field.glb`;
    const arenaDir = fieldRelPath.slice(0, fieldRelPath.lastIndexOf('/'));

    const perimPath = `${arenaDir}/perimeter.glb`;
    const propsXmlPath = `${arenaDir}/physics/props.xml`;
    const floorPrintJsonPath = `${arenaDir}/floor-print.json`;
    const venueEntry = this.manifestCache.venues?.find((v) => v.id === targetVenue);
    const venuePath =
      targetVenue !== 'none' ? (venueEntry?.assetPath ?? `venues/${targetVenue}/venue.glb`) : '';

    // Load field, perimeter, props.xml, floor-print.json, and stadium venue IN PARALLEL
    // so venue never pops in late after the court appears!
    const [fieldGltf, perimeterGltf, propsXml, floorPrintJson, venueGltf] = await Promise.all([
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
    ]);
    if (epoch !== this.loadEpoch) return;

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

      const box = new THREE.Box3().setFromObject(fieldClone);
      if (!box.isEmpty()) {
        this.arenaHalfW = Math.max(4, Math.abs(box.max.x), Math.abs(box.min.x));
        this.arenaHalfD = Math.max(4, Math.abs(box.max.z), Math.abs(box.min.z));
      }
    } else {
      await this.buildLabFlatFloor(epoch);
      if (epoch !== this.loadEpoch) return;
    }

    if (perimeterGltf) {
      const perimClone = perimeterGltf.scene.clone(true);
      this.prepareArenaObject(perimClone, {
        trackFloors: false,
        castShadows: true,
        receiveShadows: true,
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
    }

    // Mount floor-print decals & all 5 interactive MJCF props in parallel while groups remain hidden
    await Promise.all([
      floorPrintJson && Array.isArray(floorPrintJson.patches) && floorPrintJson.patches.length > 0
        ? this.mountFloorPrintDecals(arenaDir, floorPrintJson, fieldClone, epoch)
        : Promise.resolve(),
      propsXml ? this.loadAssembledProps(arenaDir, propsXml, epoch) : Promise.resolve(),
    ]);
    if (epoch !== this.loadEpoch) return;

    this.syncExplicitEnvMaps();
    this.updateShadowFrustum(0, 0);

    // Atomic single-frame reveal: field + floor-print + perimeter + props + stadium venue appear together
    this.arenaGroup.visible = true;
    this.propsGroup.visible = true;
    this.venueGroup.visible = true;
  }

  private async loadRawLinearTexture(relPath: string): Promise<THREE.Texture | null> {
    const loadFromUrl = async (targetUrl: string): Promise<THREE.Texture> => {
      const tex = await new THREE.TextureLoader().loadAsync(targetUrl);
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
    };

    try {
      // Use resolveUrl() directly so lossless floor-print.png is never rewritten to lossy .webp
      const url = await this.loader.resolveUrl(relPath);
      try {
        return await loadFromUrl(url);
      } catch (err) {
        if (url.startsWith('blob:') && typeof this.loader.recoverCorruptAssetUrl === 'function') {
          const originUrl = await this.loader.recoverCorruptAssetUrl(relPath, 'texture', err);
          return await loadFromUrl(originUrl);
        }
        throw err;
      }
    } catch {
      return null;
    }
  }

  private async mountFloorPrintDecals(
    arenaDir: string,
    manifest: FloorPrintManifestJson,
    fieldClone: THREE.Object3D | null,
    epoch: number,
  ): Promise<void> {
    const pngPath = `${arenaDir}/floor-print.png`;
    const webpPath = `${arenaDir}/floor-print.webp`;
    let floorTex: THREE.Texture | null = null;
    let ownsFloorTex = false;

    if (this.hasAssetFile(pngPath)) {
      floorTex = await this.loadRawLinearTexture(pngPath);
      ownsFloorTex = Boolean(floorTex);
    }
    if (!floorTex && this.hasAssetFile(webpPath)) {
      floorTex = await this.loadRawLinearTexture(webpPath);
      ownsFloorTex = Boolean(floorTex);
    }
    if (epoch !== this.loadEpoch || !floorTex) {
      if (ownsFloorTex && floorTex) floorTex.dispose();
      return;
    }

    const geo = buildFloorPrintGeometry(manifest, FLOOR_PRINT_ATLAS_W, FLOOR_PRINT_ATLAS_H, 0.0018);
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
    if (epoch !== this.loadEpoch) {
      geo.dispose();
      mat.dispose();
      if (ownsFloorTex) floorTex.dispose();
      return;
    }

    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'FloorPrintDecals';
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    mesh.renderOrder = 2;
    this.floorPrintMesh = mesh;
    this.arenaGroup.add(mesh);
    this.disposableArenaResources.push(geo, mat);
    if (ownsFloorTex) {
      this.disposableArenaResources.push(floorTex);
    }

    if (fieldClone) {
      suppressLegacyFloorMarkingsForPatches(fieldClone, manifest);
    }
  }

  private async loadAssembledProps(
    arenaDir: string,
    propsXml: string,
    epoch: number,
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

    const propNames = ['base', 'station', 'energy', 'core', 'outpost'] as const;
    const loaded = await Promise.all(
      propNames.map((name) => {
        const rel = `${arenaDir}/props/${name}.glb`;
        if (!this.hasAssetFile(rel)) return Promise.resolve(null);
        return this.loader.loadGlb(rel).catch((err) => {
          console.warn(`[ArenaSceneManager] Failed to load prop '${name}.glb':`, err);
          return null;
        });
      }),
    );
    if (epoch !== this.loadEpoch) return;

    const [baseGltf, stationGltf, energyGltf, coreGltf, outpostGltf] = loaded;

    for (const gltf of [baseGltf, stationGltf, energyGltf, coreGltf]) {
      if (!gltf) continue;
      const rootClone = gltf.scene.clone(true);
      this.attachDeviceProp(rootClone);
    }

    if (outpostGltf) {
      this.attachOutpostInstance(outpostGltf.scene.clone(true), 0);
      this.attachOutpostInstance(outpostGltf.scene.clone(true), 1);
    }

    await this.mountArenaStickers(arenaDir, epoch);
  }

  private attachDeviceProp(root: THREE.Object3D): void {
    const wrappers = extractDevicePropJoints(root);

    for (const { node, wrapper, group } of wrappers) {
      wrapper.updateMatrixWorld(true);
      this.preparePropNodeMaterials(node, null);
      this.propsGroup.add(wrapper);
      this.propTransformGroups[group].push(wrapper);
    }
  }

  private attachOutpostInstance(root: THREE.Object3D, team: 0 | 1): void {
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
      this.preparePropNodeMaterials(staticBase, team);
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
      this.preparePropNodeMaterials(rotorArmor, team);
      this.propsGroup.add(wrapper);
      this.propTransformGroups[rotorGroup].push(wrapper);
    }
  }

  private preparePropNodeMaterials(node: THREE.Object3D, overrideTeam: 0 | 1 | null): void {
    const matCloneCache = new Map<THREE.Material, THREE.Material>();
    node.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;

      let meshIsTranslucent = false;

      const process = (src: THREE.Material): THREE.Material => {
        const existing = matCloneCache.get(src);
        if (existing) {
          if (existing.transparent) meshIsTranslucent = true;
          return existing;
        }
        const cloned = src.clone();
        matCloneCache.set(src, cloned);
        this.disposableArenaResources.push(cloned);

        if (cloned instanceof THREE.MeshStandardMaterial) {
          applyMaxAnisotropy(cloned, this.maxAnisotropy);

          const extras = (src.userData ?? {}) as {
            lightRole?: number;
            team?: number;
            slot?: number;
            joint?: number;
          };
          const lightRole = Number(extras.lightRole ?? 0);
          if (lightRole > 0) {
            cloned.roughness = Math.max(0.26, cloned.roughness);
            const team: 0 | 1 =
              overrideTeam !== null ? overrideTeam : Number(extras.team ?? 0) === 1 ? 1 : 0;
            let hpColumnStrip = undefined;
            if (lightRole === 3) {
              hpColumnStrip = ensureBaseCoreVerticalUvs(obj);
              if (hpColumnStrip) {
                // Recompute vertical UVs in world meters because base.glb's joint_0 carries
                // Meshopt quantize() scale (~12.225x) and Y translation (~0.761m).
                obj.updateWorldMatrix(true, false);
                const posAttr = obj.geometry.getAttribute('position');
                const uvAttr = obj.geometry.getAttribute('uv');
                if (posAttr && uvAttr) {
                  const m = obj.matrixWorld.elements;
                  for (let i = 0; i < posAttr.count; i++) {
                    const lx = posAttr.getX(i);
                    const ly = posAttr.getY(i);
                    const lz = posAttr.getZ(i);
                    const wy = m[1] * lx + m[5] * ly + m[9] * lz + m[13];
                    uvAttr.setY(
                      i,
                      THREE.MathUtils.clamp((wy - BASE_CORE_Y_MIN) / BASE_CORE_Y_SPAN, 0, 1),
                    );
                  }
                  uvAttr.needsUpdate = true;
                }
                this.disposableArenaResources.push(hpColumnStrip.texture, obj.geometry);
              }
            }
            configurePropRoleMaterial(cloned, lightRole, team, hpColumnStrip);
            if (lightRole === 11 || lightRole === 13) {
              // Supply/dart station white R (11) & natural warm chamber interior lamp (13, GLB emStr=1.8)
              cloned.emissiveIntensity = lightRole === 13 ? 2.4 : 3.4;
            }
            if (lightRole === 10 || cloned.transparent) {
              meshIsTranslucent = true;
            }
            this.propLightTargets.push({
              material: cloned,
              lightRole,
              team,
              slot: Number(extras.slot ?? 0),
              joint: Number(extras.joint ?? 0),
              baseColor: cloned.color.clone(),
              baseEmissive: cloned.emissive.clone(),
              baseEmissiveIntensity: cloned.emissiveIntensity || 1.0,
              hpColumnStrip,
            });
          } else {
            // Non-emissive prop structural finishes: sleek dark charcoal metallic-matte with crisp studio rim
            const maxChan = Math.max(cloned.color.r, cloned.color.g, cloned.color.b);
            if (maxChan < 0.025) {
              cloned.color.setRGB(
                Math.max(cloned.color.r, 0.024),
                Math.max(cloned.color.g, 0.028),
                Math.max(cloned.color.b, 0.036),
              );
              cloned.metalness = Math.max(cloned.metalness, 0.24);
              cloned.roughness = THREE.MathUtils.clamp(cloned.roughness, 0.42, 0.58);
              cloned.envMapIntensity = 0.78;
            } else {
              cloned.roughness = THREE.MathUtils.clamp(cloned.roughness, 0.45, 0.72);
              cloned.envMapIntensity = 0.45;
            }
            this.propMaterials.push(cloned);
            if (cloned.transparent) {
              meshIsTranslucent = true;
            }
          }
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

  private async mountArenaStickers(arenaDir: string, epoch: number): Promise<void> {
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

    const [baseArmor, baseDart, outpostArmor, outpostDart] = await Promise.all([
      tryTex('base_armor_sticker.png'),
      tryTex('base_dart_sticker.png'),
      tryTex('outpost_armor_sticker.png'),
      tryTex('outpost_dart_sticker.png'),
    ]);
    if (epoch !== this.loadEpoch) return;

    const addStickerToGroup = (groupIdx: number, mesh: THREE.Mesh) => {
      this.disposableArenaResources.push(mesh.geometry, mesh.material as THREE.Material);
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
        this.disposableArenaResources.push(m);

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
                // Keep signature cool-blue broadcast balcony ring understated & clean
                m.emissiveIntensity = 0.68;
                m.color.multiplyScalar(0.10);
              } else {
                // Suppress warm amber/brown stadium aisle stripes so grandstands stay moody charcoal
                m.emissiveIntensity = 0.08;
                m.color.multiplyScalar(0.03);
              }
              m.roughness = 0.92;
              m.metalness = 0.0;
            } else {
              // Pitch-dark broadcast charcoal grandstands matching native 01/04 & live RMUC arena
              m.color.multiplyScalar(0.018);
              m.roughness = 0.99;
              m.metalness = 0.0;
            }
            m.envMapIntensity = 0.005;
            this.venueMaterials.push(m);
          } else if (trackFloors) {
            if (m.name === 'Matte PVC court') {
              // Deep cool slate-blue matte PVC with restrained satin overhead sheen matching 04-native & live refs 02/03/12
              m.color.setRGB(m.color.r * 0.66, m.color.g * 0.72, m.color.b * 0.84);
              m.roughness = this.lastPlanarReflections ? 0.58 : 0.72;
              m.envMapIntensity = this.lastPlanarReflections ? 0.34 : 0.18;
              if (m.normalMap) m.normalScale.set(1.18, 1.18);
              this.courtMaterials.push(m);
            } else if (
              m.name === 'Printed platform deck' ||
              m.name === 'Road deck'
            ) {
              // Crisp matte elevated concrete platforms with tactile micro-contrast & sharp shadow separation
              m.color.setRGB(
                Math.min(1, m.color.r * 1.06),
                Math.min(1, m.color.g * 1.08),
                Math.min(1, m.color.b * 1.12),
              );
              m.roughness = Math.max(0.88, m.roughness);
              m.envMapIntensity = 0.20;
              if (m.normalMap) m.normalScale.set(1.28, 1.28);
            } else if (m.name === 'Industrial field concrete') {
              m.roughness = Math.max(0.88, m.roughness);
              m.envMapIntensity = 0.20;
              if (m.normalMap) m.normalScale.set(1.25, 1.25);
            } else {
              m.roughness = Math.max(0.28, m.roughness);
              if (m.emissive && (m.emissive.r > 0.05 || m.emissive.g > 0.05 || m.emissive.b > 0.05)) {
                m.emissiveIntensity = Math.max(2.6, m.emissiveIntensity || 1.0);
              }
            }
          } else {
            m.roughness = Math.max(0.28, m.roughness);
            if (m.emissive && (m.emissive.r > 0.05 || m.emissive.g > 0.05 || m.emissive.b > 0.05)) {
              m.emissiveIntensity = Math.max(2.6, m.emissiveIntensity || 1.0);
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
      this.updateShadowFrustum(snapX, snapZ);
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
      updatePropEmissiveMaterials(this.propLightTargets, props, timestampMs * 0.001);
    }

    // 3. Update instanced 17mm/42mm active & resting projectiles
    this.syncProjectiles(projectiles);
  }

  private syncProjectiles(projectiles: readonly RenderProjectileState[]): void {
    let active17 = 0;
    let active42 = 0;
    let rest17 = 0;
    let rest42 = 0;

    for (const p of projectiles) {
      mujocoPosToThree(p.position, _tmpPos);
      const is42 = p.ammoType === '42mm';

      if (p.isResting) {
        _tmpQuat.identity();
        _tmpScale.set(1, 1, 1);
        _tmpMat.compose(_tmpPos, _tmpQuat, _tmpScale);
        if (is42) {
          if (rest42 < MAX_RESTING_PROJECTILES) {
            this.restingProjectiles42Mesh.setMatrixAt(rest42++, _tmpMat);
          }
        } else {
          if (rest17 < MAX_RESTING_PROJECTILES) {
            this.restingProjectiles17Mesh.setMatrixAt(rest17++, _tmpMat);
          }
        }
      } else {
        mujocoDirToThree(p.velocity, _tmpVel);
        const speed = _tmpVel.length();
        if (speed > 0.5) {
          _tmpVel.multiplyScalar(1 / speed);
          _tmpQuat.setFromUnitVectors(_tmpUp, _tmpVel);
          const stretch = Math.min(7.0, 1.0 + speed * 0.14);
          _tmpScale.set(1.15, stretch, 1.15);
        } else {
          _tmpQuat.identity();
          _tmpScale.set(1.15, 1.15, 1.15);
        }
        _tmpMat.compose(_tmpPos, _tmpQuat, _tmpScale);
        if (is42) {
          if (active42 < MAX_ACTIVE_PROJECTILES) {
            this.activeProjectiles42Mesh.setMatrixAt(active42++, _tmpMat);
          }
        } else {
          if (active17 < MAX_ACTIVE_PROJECTILES) {
            this.activeProjectiles17Mesh.setMatrixAt(active17++, _tmpMat);
          }
        }
      }
    }

    this.activeProjectiles17Mesh.count = active17;
    this.activeProjectiles42Mesh.count = active42;
    this.restingProjectiles17Mesh.count = rest17;
    this.restingProjectiles42Mesh.count = rest42;

    if (active17 > 0) this.activeProjectiles17Mesh.instanceMatrix.needsUpdate = true;
    if (active42 > 0) this.activeProjectiles42Mesh.instanceMatrix.needsUpdate = true;
    if (rest17 > 0) this.restingProjectiles17Mesh.instanceMatrix.needsUpdate = true;
    if (rest42 > 0) this.restingProjectiles42Mesh.instanceMatrix.needsUpdate = true;
  }

  private clearArenaAndProps(): void {
    const emptyGroup = (group: THREE.Group) => {
      while (group.children.length > 0) {
        group.remove(group.children[0]);
      }
    };

    emptyGroup(this.arenaGroup);
    emptyGroup(this.venueGroup);
    emptyGroup(this.propsGroup);

    for (const res of this.disposableArenaResources) {
      res.dispose();
    }
    this.disposableArenaResources.length = 0;

    this.labGridMesh = null;
    this.labGridShaderMat = null;
    this.labShadowPlane = null;
    this.labSkyDome = null;
    this.floorPrintMesh = null;
    this.labGridTex?.dispose();
    this.labGridTex = null;

    this.propAssembly = null;
    this.propLightTargets = [];
    this.courtMaterials = [];
    this.venueMaterials = [];
    this.propMaterials = [];
    for (let i = 0; i < PROP_TRANSFORM_COUNT; i++) {
      this.propTransformGroups[i].length = 0;
    }
  }

  dispose(): void {
    this.loadEpoch++;
    this.clearArenaAndProps();
    this.pmremRenderTarget?.dispose();
    this.pmremRenderTarget = null;
    this.envSceneProcedural = null;
    this.scene.fog = null;

    for (const f of this.courtFixtures) {
      this.scene.remove(f);
    }
    this.courtFixtures.length = 0;

    for (const mesh of [
      this.activeProjectiles17Mesh,
      this.activeProjectiles42Mesh,
      this.restingProjectiles17Mesh,
      this.restingProjectiles42Mesh,
    ]) {
      this.scene.remove(mesh);
      mesh.geometry.dispose();
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) m.dispose();
    }
  }
}

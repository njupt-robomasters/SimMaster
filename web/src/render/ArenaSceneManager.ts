import * as THREE from 'three';
import type {
  QualityPreset,
  RenderProjectileState,
  RenderPropState,
  RenderQualityConfig,
} from '@/contracts';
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

function disposeSceneGeometriesAndMaterials(scene: THREE.Scene): void {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  scene.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    if (obj.geometry) geometries.add(obj.geometry);
    if (Array.isArray(obj.material)) {
      for (const m of obj.material) {
        if (m) materials.add(m);
      }
    } else if (obj.material) {
      materials.add(obj.material);
    }
  });
  for (const geo of geometries) geo.dispose();
  for (const mat of materials) mat.dispose();
  scene.clear();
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
  private readonly rimLightA: THREE.DirectionalLight;
  private readonly rimLightB: THREE.DirectionalLight;
  private readonly hemiLight: THREE.HemisphereLight;
  private readonly courtFixtures: THREE.PointLight[] = [];

  private pmremRenderTarget: { texture: THREE.Texture; dispose(): void } | null = null;
  private disposed = false;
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
  private propLightTargets: ArenaPropLightTarget[] = [];
  private propHpTracker: ArenaPropHpTracker = { baseMaxHp: 5000, outpostMaxHp: 1000 };
  private energyRunePatterns: EnergyRunePatternTextures | null = null;
  private redBaseCoreLight: THREE.PointLight | null = null;
  private blueBaseCoreLight: THREE.PointLight | null = null;
  private disposableArenaResources: Array<{ dispose(): void }> = [];

  private courtMaterials: THREE.MeshStandardMaterial[] = [];
  private venueMaterials: THREE.MeshStandardMaterial[] = [];
  private propMaterials: THREE.MeshStandardMaterial[] = [];
  private lastPlanarReflections = true;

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

    // Broadcast RMUC overhead studio truss rig calibrated against SimRender/shaders/lighting.hlsli & real venue photos:
    // Near-vertical shadow-casting overhead key (~1.5 deg tilt -> <9cm drop shadow) + subtle opposing softbox rims + ceiling pool
    this.hemiLight = new THREE.HemisphereLight(0xc4dcff, 0x161f2e, 0.24);
    this.scene.add(this.hemiLight);

    this.keyLight = new THREE.DirectionalLight(0xf0f6ff, 2.55);
    this.keyLight.position.set(0.45, 22.0, 0.35);
    this.keyLight.castShadow = true;
    this.keyLight.shadow.bias = -0.00035;
    this.keyLight.shadow.normalBias = 0.022;
    this.keyLight.shadow.radius = 3.2;
    this.keyLight.shadow.camera.near = 4.0;
    this.keyLight.shadow.camera.far = 28.0;
    this.scene.add(this.keyLight);
    this.scene.add(this.keyLight.target);

    // Subtle opposing broadcast softbox rims (non-shadow-casting) catch sleek bevel highlights on jet-black anodized props
    this.rimLightA = new THREE.DirectionalLight(0xe4f0ff, 0.62);
    this.rimLightA.position.set(-10.0, 9.5, 14.0);
    this.rimLightA.castShadow = false;
    this.scene.add(this.rimLightA);

    this.rimLightB = new THREE.DirectionalLight(0xbcd8ff, 0.56);
    this.rimLightB.position.set(12.0, 9.0, -11.0);
    this.rimLightB.castShadow = false;
    this.scene.add(this.rimLightB);

    // Overhead ceiling truss pool fixtures at native truss height (y = 8.83m), naturally rolling off over grandstands
    for (const x of [-9.0, 0.0, 9.0]) {
      const fixture = new THREE.PointLight(0xedf4ff, 34, 18.0, 2.0);
      fixture.position.set(x, 8.83, 0);
      fixture.castShadow = false;
      this.scene.add(fixture);
      this.courtFixtures.push(fixture);
    }

    // Instanced UV-charged fluorescent 17mm & 42mm projectiles, velocity-aligned motion streaks & muzzle flashes
    this.projectileRenderer = new ProjectileTrailRenderer(this.scene);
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
    if (!pmremGenerator || this.disposed) return;

    // 1. Immediate crisp procedural studio environment so frame 1 always looks dimensional;
    //    dispose temporary procedural scene geometries & materials immediately after PMREM bake.
    const envScene = buildProceduralStudioEnvScene();
    try {
      const proceduralRT = pmremGenerator.fromScene(envScene, 0.04);
      this.replaceEnvironmentTarget(proceduralRT);
    } finally {
      disposeSceneGeometriesAndMaterials(envScene);
    }

    // 2. Async upgrade from studio HDRI when available
    void this.loader.loadHdr(envHdrPath).then((hdr) => {
      if (!hdr || this.disposed) return;
      try {
        const hdrRT = pmremGenerator.fromEquirectangular(hdr);
        if (this.disposed) {
          hdrRT.dispose();
          return;
        }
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
      (this.scene as THREE.Scene & { environmentIntensity: number }).environmentIntensity = 0.22;
    }
    this.syncExplicitEnvMaps();
    this.onEnvironmentChanged?.(rt.texture);
    prev?.dispose();
  }

  private syncExplicitEnvMaps(): void {
    const env = this.pmremRenderTarget?.texture ?? null;
    if (!env) return;

    // Bind `m.envMap = env` explicitly on BOTH WebGPU and WebGL2 so per-material `envMapIntensity`
    // matches identically across backends (`three@0.175` WebGPU uses material.envMapIntensity only when envMap is bound).
    for (const m of this.venueMaterials) {
      m.envMap = env;
      m.needsUpdate = true;
    }
    const courtEnvGain = this.lastPlanarReflections ? 0.24 : 0.14;
    for (const m of this.courtMaterials) {
      m.envMap = env;
      m.envMapIntensity = courtEnvGain;
      m.needsUpdate = true;
    }
    for (const m of this.propMaterials) {
      m.envMap = env;
      m.needsUpdate = true;
    }
  }

  applyQuality(quality: RenderQualityConfig): void {
    const prevPlanar = this.lastPlanarReflections;
    this.lastPlanarReflections = quality.planarReflections;
    // Keep keyLight.castShadow = true constant so Three.js WebGPU/WebGL2 NEVER recompiles
    // 20+ shaders on shadow toggle (~1.1s stall). Toggle shadows in 0 ms via pure shadow.intensity uniform!
    this.keyLight.castShadow = true;
    const shadowWithIntensity = this.keyLight.shadow as THREE.DirectionalLightShadow & {
      intensity?: number;
      autoUpdate?: boolean;
      needsUpdate?: boolean;
    };
    shadowWithIntensity.intensity = quality.shadows ? 1.0 : 0.0;
    shadowWithIntensity.autoUpdate = quality.shadows;
    if (quality.shadows) {
      shadowWithIntensity.needsUpdate = true;
    }
    const mapSize = shadowMapSizeForPreset(quality.preset);
    if (this.keyLight.shadow.mapSize.x !== mapSize) {
      this.keyLight.shadow.mapSize.set(mapSize, mapSize);
      if (this.keyLight.shadow.map) {
        this.keyLight.shadow.map.dispose();
        this.keyLight.shadow.map = null;
      }
    }
    this.updateShadowFrustum();

    // Matte PVC court roughness & IBL sheen toggle — pure uniforms; only mark needsUpdate if envMap binding changed!
    const courtEnvGain = quality.planarReflections ? 0.24 : 0.14;
    const courtRoughness = quality.planarReflections ? 0.84 : 0.90;
    const env = this.pmremRenderTarget?.texture ?? null;
    for (const mat of this.courtMaterials) {
      let needsRecompile = false;
      if (env && mat.envMap !== env) {
        mat.envMap = env;
        needsRecompile = true;
      }
      mat.envMapIntensity = courtEnvGain;
      mat.roughness = courtRoughness;
      if (needsRecompile || (prevPlanar !== quality.planarReflections && !env)) {
        mat.needsUpdate = true;
      }
    }
  }

  private configureArenaLightingMode(isLabFlat: boolean): void {
    if (isLabFlat) {
      this.scene.background = new THREE.Color(LAB_ZENITH_HEX);
      this.scene.fog = new THREE.Fog(LAB_HORIZON_HEX, 36, 115);
      this.hemiLight.intensity = 0.36;
      this.keyLight.intensity = 2.45;
      this.rimLightA.intensity = 0.36;
      this.rimLightB.intensity = 0.24;
      for (const f of this.courtFixtures) f.intensity = 0;
    } else {
      this.scene.background = new THREE.Color(STUDIO_BG_HEX);
      this.scene.fog = null;
      this.hemiLight.intensity = 0.24;
      this.keyLight.intensity = 2.55;
      this.rimLightA.intensity = 0.62;
      this.rimLightB.intensity = 0.56;
      for (const f of this.courtFixtures) f.intensity = 34;
    }
  }

  private updateShadowFrustum(centerX = 0, centerZ = 0): void {
    const cam = this.keyLight.shadow.camera;
    const isLab = this.activeArenaId === 'lab_flat';
    const padX = isLab ? 16 : Math.max(6, this.arenaHalfW + 1.4);
    const padZ = isLab ? 16 : Math.max(6, this.arenaHalfD + 1.4);
    cam.left = -padX;
    cam.right = padX;
    cam.top = padZ;
    cam.bottom = -padZ;
    cam.near = 4.0;
    cam.far = 28.0;
    cam.updateProjectionMatrix();

    if (isLab) {
      this.keyLight.position.set(centerX + 0.60, 18.0, centerZ + 0.50);
    } else {
      this.keyLight.position.set(centerX + 0.45, 22.0, centerZ + 0.35);
    }
    this.keyLight.target.position.set(centerX, 0, centerZ);
    this.keyLight.target.updateMatrixWorld();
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
      if (targetVenue === 'none') {
        this.venueGroup.visible = false;
        return;
      }
      if (this.loadedVenueId === targetVenue && this.venueGroup.children.length > 0) {
        this.venueGroup.visible = true;
        return;
      }
      const venueEpoch = ++this.loadEpoch;
      const venueEntry = this.manifestCache?.venues?.find((v) => v.id === targetVenue);
      const venuePath = venueEntry?.assetPath ?? `venues/${targetVenue}/venue.glb`;
      const venueGltf = await this.loader.loadGlb(venuePath).catch(() => null);
      if (venueEpoch !== this.loadEpoch) return;
      this.venueGroup.clear();
      this.venueMaterials.length = 0;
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
      }
      this.venueGroup.visible = true;
      return;
    }

    const epoch = ++this.loadEpoch;
    this.activeArenaId = arenaId;
    this.activeVenueId = targetVenue;
    this.loadedVenueId = '';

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
      suppressLegacyFloorMarkingsForPatches(fieldClone, manifest, this.disposableArenaResources);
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

    if (energyGltf && !this.energyRunePatterns) {
      this.energyRunePatterns = createEnergyRunePatternTextures();
      if (this.energyRunePatterns) {
        this.disposableArenaResources.push(this.energyRunePatterns);
      }
    }

    // Mount subtle local non-shadow-casting LED bounce & chamber interior lights
    // matching SimRender/shaders/lighting.hlsli:289-292 & real venue Base crystal inner-petal illumination.
    if (baseGltf) {
      const redBounce = new THREE.PointLight(0xff2214, 0.4, 2.8, 2.0);
      redBounce.position.set(11.611, 0.88, 0);
      redBounce.castShadow = false;
      this.propsGroup.add(redBounce);
      this.redBaseCoreLight = redBounce;

      const blueBounce = new THREE.PointLight(0x1455ff, 0.4, 2.8, 2.0);
      blueBounce.position.set(-11.611, 0.88, 0);
      blueBounce.castShadow = false;
      this.propsGroup.add(blueBounce);
      this.blueBaseCoreLight = blueBounce;
    }

    if (stationGltf) {
      for (const sign of [1, -1] as const) {
        const chamberLamp = new THREE.PointLight(0xfff0dd, 1.65, 2.4, 2.0);
        chamberLamp.position.set(sign * 13.08, 0.86, sign * 6.71);
        chamberLamp.castShadow = false;
        this.propsGroup.add(chamberLamp);
      }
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
        const extras = (src.userData ?? {}) as {
          lightRole?: number;
          team?: number;
          slot?: number;
          joint?: number;
        };
        const lightRole = Number(extras.lightRole ?? 0);
        const existing = matCloneCache.get(src);
        if (existing) {
          if (lightRole > 0) {
            bakeInteractivePropMeshUvs(obj, lightRole, Number(extras.slot ?? 0), this.disposableArenaResources);
          }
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
        matCloneCache.set(src, cloned);
        this.disposableArenaResources.push(cloned);

        if (cloned instanceof THREE.MeshStandardMaterial) {
          applyMaxAnisotropy(cloned, this.maxAnisotropy);

          if (lightRole > 0) {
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
          } else {
            calibrateStructuralPropMaterial(cloned);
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
              // Pitch-dark broadcast stands reproducing SimRender's outside-court spill rolloff (p95 <= 5 sRGB);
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
              m.roughness = this.lastPlanarReflections ? 0.84 : 0.90;
              m.metalness = 0.0;
              m.envMapIntensity = this.lastPlanarReflections ? 0.24 : 0.14;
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
              isTransparent = true;
            } else {
              m.roughness = Math.max(0.28, m.roughness);
              if (m.emissive && (m.emissive.r > 0.05 || m.emissive.g > 0.05 || m.emissive.b > 0.05)) {
                m.emissiveIntensity = Math.max(2.6, m.emissiveIntensity || 1.0);
              }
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
      updateArenaPropEmissiveMaterials(
        this.propLightTargets,
        props,
        timestampMs * 0.001,
        this.propHpTracker,
        this.energyRunePatterns,
      );
    }
    const baseMaxHp = Math.max(1, this.propHpTracker.baseMaxHp);
    if (this.redBaseCoreLight) {
      const frac = THREE.MathUtils.clamp(props.redBaseHp / baseMaxHp, 0, 1);
      const open = THREE.MathUtils.clamp(props.redBaseOpening, 0, 1);
      this.redBaseCoreLight.intensity = frac > 0 ? (0.04 + 1.85 * open) * frac : 0;
    }
    if (this.blueBaseCoreLight) {
      const frac = THREE.MathUtils.clamp(props.blueBaseHp / baseMaxHp, 0, 1);
      const open = THREE.MathUtils.clamp(props.blueBaseOpening, 0, 1);
      this.blueBaseCoreLight.intensity = frac > 0 ? (0.04 + 1.85 * open) * frac : 0;
    }

    // 3. Update instanced 17mm/42mm fluorescent balls, velocity streaks & muzzle flashes
    this.projectileRenderer.update(projectiles, cameraPosThree, timestampMs);
  }

  getProjectileRenderer(): ProjectileTrailRenderer {
    return this.projectileRenderer;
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
    this.propHpTracker = { baseMaxHp: 5000, outpostMaxHp: 1000 };
    this.energyRunePatterns = null;
    this.redBaseCoreLight = null;
    this.blueBaseCoreLight = null;
    this.courtMaterials = [];
    this.venueMaterials = [];
    this.propMaterials = [];
    for (let i = 0; i < PROP_TRANSFORM_COUNT; i++) {
      this.propTransformGroups[i].length = 0;
    }
    this.projectileRenderer.reset();
  }

  dispose(): void {
    this.disposed = true;
    this.loadEpoch++;
    this.clearArenaAndProps();
    this.pmremRenderTarget?.dispose();
    this.pmremRenderTarget = null;
    this.scene.environment = null;
    this.scene.fog = null;

    for (const f of this.courtFixtures) {
      this.scene.remove(f);
    }
    this.courtFixtures.length = 0;

    this.projectileRenderer.dispose();
  }
}

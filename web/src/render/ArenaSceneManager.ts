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
  PROP_GROUP_CROWN_BLUE,
  PROP_GROUP_CROWN_RED,
  PROP_GROUP_OUTPOST_BLUE_FOOT,
  PROP_GROUP_OUTPOST_BLUE_ROTOR,
  PROP_GROUP_OUTPOST_RED_FOOT,
  PROP_GROUP_OUTPOST_RED_ROTOR,
  PROP_TRANSFORM_COUNT,
  PropAssembly,
  updatePropEmissiveMaterials,
  type PropLightTarget,
} from './PropAssembly';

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

interface PmremGeneratorLike {
  fromScene(scene: THREE.Scene, sigma?: number): { texture: THREE.Texture; dispose(): void };
  fromEquirectangular(texture: THREE.Texture): { texture: THREE.Texture; dispose(): void };
  dispose(): void;
}

const MAX_ACTIVE_PROJECTILES = 1024;
const MAX_RESTING_PROJECTILES = 2048;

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
    float gridFade = 1.0 - smoothstep(32.0, 110.0, dist);

    vec3 col = vec3(0.055, 0.068, 0.088) + checker * checkerFade * vec3(0.010, 0.013, 0.017);
    col = mix(col, vec3(0.16, 0.20, 0.26), minorLine * 0.68 * gridFade);
    col = mix(col, vec3(0.30, 0.37, 0.48), majorLine * 0.92 * gridFade);

    // Origin X (+X red) / Z (+Z blue, -Z north) crosshairs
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

    // Horizon fog blend toward studio backdrop
    vec3 horizon = vec3(0.045, 0.056, 0.074);
    float fogT = smoothstep(55.0, 165.0, dist);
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

const _tmpPos = new THREE.Vector3();
const _tmpVel = new THREE.Vector3();
const _tmpQuat = new THREE.Quaternion();
const _tmpScale = new THREE.Vector3();
const _tmpMat = new THREE.Matrix4();
const _tmpUp = new THREE.Vector3(0, 1, 0);

function buildProceduralStudioEnvScene(): THREE.Scene {
  const envScene = new THREE.Scene();
  envScene.background = new THREE.Color(0x161c28);

  // Overhead stadium ceiling light strips (balanced warm-white + cool-white softboxes)
  const panelGeo = new THREE.PlaneGeometry(10, 2.2);
  const brightMat = new THREE.MeshBasicMaterial({
    color: new THREE.Color(5.5, 5.7, 6.0),
    side: THREE.DoubleSide,
  });
  const warmMat = new THREE.MeshBasicMaterial({
    color: new THREE.Color(4.2, 3.9, 3.5),
    side: THREE.DoubleSide,
  });
  const coolSideMat = new THREE.MeshBasicMaterial({
    color: new THREE.Color(1.4, 1.8, 2.4),
    side: THREE.DoubleSide,
  });
  const floorBounceMat = new THREE.MeshBasicMaterial({
    color: new THREE.Color(0.32, 0.36, 0.42),
    side: THREE.DoubleSide,
  });

  for (const z of [-6, 0, 6]) {
    const strip = new THREE.Mesh(panelGeo, z === 0 ? brightMat : warmMat);
    strip.position.set(0, 9.5, z);
    strip.rotation.x = Math.PI * 0.5;
    envScene.add(strip);
  }

  const sideGeo = new THREE.PlaneGeometry(16, 4);
  const leftWall = new THREE.Mesh(sideGeo, coolSideMat);
  leftWall.position.set(-14, 4, 0);
  leftWall.rotation.y = Math.PI * 0.5;
  envScene.add(leftWall);

  const rightWall = new THREE.Mesh(sideGeo, coolSideMat);
  rightWall.position.set(14, 4, 0);
  rightWall.rotation.y = -Math.PI * 0.5;
  envScene.add(rightWall);

  const floorBounce = new THREE.Mesh(new THREE.PlaneGeometry(32, 32), floorBounceMat);
  floorBounce.position.set(0, -4, 0);
  floorBounce.rotation.x = -Math.PI * 0.5;
  envScene.add(floorBounce);

  return envScene;
}

function createProceduralLabGridTexture(): THREE.CanvasTexture {
  const size = 1024;
  const canvas =
    typeof document !== 'undefined'
      ? document.createElement('canvas')
      : ({ width: size, height: size, getContext: () => null } as unknown as HTMLCanvasElement);
  canvas.width = size;
  canvas.height = size;
  const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;

  if (ctx) {
    // 5m x 5m tile containing 5x5 1m cells
    const cell = size / 5;
    for (let iy = 0; iy < 5; iy++) {
      for (let ix = 0; ix < 5; ix++) {
        ctx.fillStyle = (ix + iy) % 2 === 0 ? '#121822' : '#161d29';
        ctx.fillRect(ix * cell, iy * cell, cell, cell);
      }
    }

    // 1m minor grid lines
    ctx.strokeStyle = 'rgba(110, 138, 178, 0.55)';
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

    // 5m major border lines
    ctx.strokeStyle = 'rgba(176, 208, 248, 0.88)';
    ctx.lineWidth = 9;
    ctx.strokeRect(0, 0, size, size);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(80, 80); // 400m x 400m coverage at 5m per tile
  tex.anisotropy = 16;
  tex.needsUpdate = true;
  return tex;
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
 * studio venue & PMREM HDR/procedural lighting, 5 interactive MJCF props, arena stickers,
 * and instanced 17mm/42mm projectiles.
 */
export class ArenaSceneManager {
  readonly scene: THREE.Scene;
  private readonly loader: AssetModelLoader;
  private readonly isWebGpu: boolean;

  private readonly arenaGroup = new THREE.Group();
  private readonly venueGroup = new THREE.Group();
  private readonly propsGroup = new THREE.Group();

  private readonly keyLight: THREE.DirectionalLight;
  private readonly fillLight: THREE.DirectionalLight;
  private readonly hemiLight: THREE.HemisphereLight;

  private pmremRenderTarget: { texture: THREE.Texture; dispose(): void } | null = null;
  private envSceneProcedural: THREE.Scene | null = null;

  private activeArenaId = '';
  private activeVenueId = '';
  private loadEpoch = 0;

  private labGridMesh: THREE.Mesh | null = null;
  private labGridShaderMat: THREE.ShaderMaterial | null = null;
  private labShadowPlane: THREE.Mesh | null = null;
  private labGridTex: THREE.CanvasTexture | null = null;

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
  private floorMaterials: THREE.MeshStandardMaterial[] = [];

  private activeProjectiles17Mesh: THREE.InstancedMesh;
  private activeProjectiles42Mesh: THREE.InstancedMesh;
  private restingProjectiles17Mesh: THREE.InstancedMesh;
  private restingProjectiles42Mesh: THREE.InstancedMesh;

  private arenaHalfW = 14;
  private arenaHalfD = 7.5;
  private manifestCache: ArenasManifestFile | null = null;

  constructor(
    scene: THREE.Scene,
    loader: AssetModelLoader,
    isWebGpu: boolean,
  ) {
    this.scene = scene;
    this.loader = loader;
    this.isWebGpu = isWebGpu;

    this.scene.background = new THREE.Color(0x0b1019);

    this.arenaGroup.name = 'ArenaRoot';
    this.venueGroup.name = 'VenueRoot';
    this.propsGroup.name = 'PropsRoot';
    this.scene.add(this.arenaGroup, this.venueGroup, this.propsGroup);

    // Deterministic stadium lighting rig (clean soft shadows, balanced fill)
    this.hemiLight = new THREE.HemisphereLight(0xeef4ff, 0x262f3e, 0.78);
    this.scene.add(this.hemiLight);

    this.keyLight = new THREE.DirectionalLight(0xfff9f2, 2.4);
    this.keyLight.position.set(8, 18, 7);
    this.keyLight.castShadow = true;
    this.keyLight.shadow.bias = -0.0004;
    this.keyLight.shadow.normalBias = 0.02;
    this.keyLight.shadow.camera.near = 1.0;
    this.keyLight.shadow.camera.far = 48.0;
    this.scene.add(this.keyLight);
    this.scene.add(this.keyLight.target);

    this.fillLight = new THREE.DirectionalLight(0xd9e8ff, 0.95);
    this.fillLight.position.set(-12, 12, -9);
    this.fillLight.castShadow = false;
    this.scene.add(this.fillLight);

    // Instanced glowing 17mm & 42mm projectiles (flying & resting)
    const geo17 = new THREE.SphereGeometry(0.0085, 10, 8);
    const geo42 = new THREE.SphereGeometry(0.021, 12, 10);

    const activeMat17 = new THREE.MeshStandardMaterial({
      color: 0xd9f76c,
      emissive: new THREE.Color(0.55, 1.0, 0.25),
      emissiveIntensity: 8.0,
      roughness: 0.35,
      metalness: 0.0,
    });
    const activeMat42 = new THREE.MeshStandardMaterial({
      color: 0xeaff78,
      emissive: new THREE.Color(0.68, 1.0, 0.28),
      emissiveIntensity: 9.0,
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

  getActiveArenaId(): string {
    return this.activeArenaId;
  }

  /**
   * Initialize instant procedural PMREM studio environment lighting and asynchronously
   * upgrade to `venues/<venueId>/env.hdr` if available.
   */
  initEnvironment(pmremGenerator: PmremGeneratorLike | null, envHdrPath = 'venues/default_studio/env.hdr'): void {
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
      (this.scene as THREE.Scene & { environmentIntensity: number }).environmentIntensity = 0.85;
    }
    prev?.dispose();
  }

  applyQuality(quality: RenderQualityConfig): void {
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

    // Subtle specular floor reflection sheen toggle
    const floorEnvGain = quality.planarReflections ? 1.35 : 0.72;
    const floorRoughness = quality.planarReflections ? 0.34 : 0.56;
    for (const mat of this.floorMaterials) {
      mat.envMapIntensity = floorEnvGain;
      mat.roughness = floorRoughness;
      mat.needsUpdate = true;
    }
  }

  private updateShadowFrustum(centerX = 0, centerZ = 0): void {
    const cam = this.keyLight.shadow.camera;
    const padX = this.activeArenaId === 'lab_flat' ? 16 : Math.max(6, this.arenaHalfW + 2.0);
    const padZ = this.activeArenaId === 'lab_flat' ? 16 : Math.max(6, this.arenaHalfD + 2.0);
    cam.left = -padX;
    cam.right = padX;
    cam.top = padZ;
    cam.bottom = -padZ;
    cam.updateProjectionMatrix();

    this.keyLight.position.set(centerX + 8, 18, centerZ + 7);
    this.keyLight.target.position.set(centerX, 0, centerZ);
    this.keyLight.target.updateMatrixWorld();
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

    if (!this.manifestCache) {
      this.manifestCache = await this.loader
        .loadJson<ArenasManifestFile>('arenas/manifest.json')
        .catch(() => ({ arenas: [], venues: [] }));
    }
    if (epoch !== this.loadEpoch) return;

    if (arenaId === 'lab_flat') {
      this.arenaHalfW = 16;
      this.arenaHalfD = 16;
      this.buildLabFlatFloor();
      this.updateShadowFrustum(0, 0);
      return;
    }

    const arenaEntry = this.manifestCache.arenas?.find((a) => a.id === arenaId);
    const fieldRelPath = arenaEntry?.assetPath ?? `arenas/${arenaId}/field.glb`;
    const arenaDir = fieldRelPath.slice(0, fieldRelPath.lastIndexOf('/'));

    // Load field + optional perimeter + optional props.xml in parallel
    const [fieldGltf, perimeterGltf, propsXml] = await Promise.all([
      this.loader.loadGlb(fieldRelPath).catch((err) => {
        console.warn(`[ArenaSceneManager] Failed to load arena field '${fieldRelPath}':`, err);
        return null;
      }),
      this.loader.loadGlb(`${arenaDir}/perimeter.glb`).catch(() => null),
      this.loader.loadText(`${arenaDir}/physics/props.xml`).catch(() => ''),
    ]);
    if (epoch !== this.loadEpoch) return;

    if (fieldGltf) {
      const fieldClone = fieldGltf.scene.clone(true);
      this.prepareArenaObject(fieldClone, true);
      this.arenaGroup.add(fieldClone);

      const box = new THREE.Box3().setFromObject(fieldClone);
      if (!box.isEmpty()) {
        this.arenaHalfW = Math.max(4, Math.abs(box.max.x), Math.abs(box.min.x));
        this.arenaHalfD = Math.max(4, Math.abs(box.max.z), Math.abs(box.min.z));
      }
    } else {
      // Safe ground fallback so simulation remains playable if offline
      this.buildLabFlatFloor();
    }

    if (perimeterGltf) {
      const perimClone = perimeterGltf.scene.clone(true);
      this.prepareArenaObject(perimClone, false);
      this.arenaGroup.add(perimClone);
    }

    // Load interactive props if arena provides `physics/props.xml`
    if (propsXml) {
      await this.loadAssembledProps(arenaDir, propsXml, epoch);
      if (epoch !== this.loadEpoch) return;
    }

    // Load studio venue enclosure when requested
    if (targetVenue !== 'none') {
      const venueEntry = this.manifestCache.venues?.find((v) => v.id === targetVenue);
      const venuePath = venueEntry?.assetPath ?? `venues/${targetVenue}/venue.glb`;
      const venueGltf = await this.loader.loadGlb(venuePath).catch(() => null);
      if (epoch !== this.loadEpoch) return;
      if (venueGltf) {
        const venueClone = venueGltf.scene.clone(true);
        this.prepareArenaObject(venueClone, false);
        this.venueGroup.add(venueClone);
      }
    }

    this.updateShadowFrustum(0, 0);
  }

  private async loadAssembledProps(
    arenaDir: string,
    propsXml: string,
    epoch: number,
  ): Promise<void> {
    try {
      this.propAssembly = PropAssembly.parseMjcf(propsXml);
    } catch (err) {
      console.warn('[ArenaSceneManager] Failed to parse props.xml:', err);
      this.propAssembly = null;
      return;
    }

    const propNames = ['base', 'station', 'energy', 'core', 'outpost'] as const;
    const loaded = await Promise.all(
      propNames.map((name) =>
        this.loader.loadGlb(`${arenaDir}/props/${name}.glb`).catch((err) => {
          console.warn(`[ArenaSceneManager] Failed to load prop '${name}.glb':`, err);
          return null;
        }),
      ),
    );
    if (epoch !== this.loadEpoch) return;

    const [baseGltf, stationGltf, energyGltf, coreGltf, outpostGltf] = loaded;

    // Device props (`base`, `station`, `energy`, `core`) use `joint_<group>` node names
    for (const gltf of [baseGltf, stationGltf, energyGltf, coreGltf]) {
      if (!gltf) continue;
      const rootClone = gltf.scene.clone(true);
      this.attachDeviceProp(rootClone);
    }

    // `outpost.glb` contains a single outpost (`static_base`, `rotor_armor`) instanced for Red and Blue
    if (outpostGltf) {
      this.attachOutpostInstance(outpostGltf.scene.clone(true), 0);
      this.attachOutpostInstance(outpostGltf.scene.clone(true), 1);
    }

    // Mount official 2027 base & outpost armor/dart stickers cleanly
    await this.mountArenaStickers(arenaDir, epoch);
  }

  private attachDeviceProp(root: THREE.Object3D): void {
    // Collect `joint_<N>` nodes first so reparenting doesn't mutate traversal order
    const jointNodes: Array<{ node: THREE.Object3D; group: number }> = [];
    root.traverse((obj) => {
      if (obj.name.startsWith('joint_')) {
        const group = Number.parseInt(obj.name.slice(6), 10);
        if (Number.isInteger(group) && group >= 0 && group < PROP_TRANSFORM_COUNT) {
          jointNodes.push({ node: obj, group });
        }
      }
    });

    // First detach every joint_<N> into its own world-space PropGroup_<N> wrapper
    // so nested joint hierarchies (e.g. core.glb) do not double-apply parent transforms
    // or register duplicate emissive material targets.
    const wrappers: Array<{ node: THREE.Object3D; wrapper: THREE.Group; group: number }> = [];
    for (const { node, group } of jointNodes) {
      node.updateMatrixWorld(true);
      const wrapper = new THREE.Group();
      wrapper.name = `PropGroup_${group}`;
      wrapper.matrixAutoUpdate = false;
      wrapper.matrix.identity();
      if (node.parent) {
        node.parent.remove(node);
      }
      wrapper.add(node);
      wrappers.push({ node, wrapper, group });
    }

    for (const { node, wrapper, group } of wrappers) {
      this.preparePropNodeMaterials(node, null);
      this.propsGroup.add(wrapper);
      this.propTransformGroups[group].push(wrapper);
    }
  }

  private attachOutpostInstance(root: THREE.Object3D, team: 0 | 1): void {
    const footGroup = team === 0 ? PROP_GROUP_OUTPOST_RED_FOOT : PROP_GROUP_OUTPOST_BLUE_FOOT;
    const rotorGroup = team === 0 ? PROP_GROUP_OUTPOST_RED_ROTOR : PROP_GROUP_OUTPOST_BLUE_ROTOR;

    const staticBase = root.getObjectByName('static_base');
    const rotorArmor = root.getObjectByName('rotor_armor');

    if (staticBase) {
      const wrapper = new THREE.Group();
      wrapper.name = `OutpostFoot_${team}`;
      wrapper.matrixAutoUpdate = false;
      staticBase.parent?.remove(staticBase);
      this.preparePropNodeMaterials(staticBase, team);
      wrapper.add(staticBase);
      this.propsGroup.add(wrapper);
      this.propTransformGroups[footGroup].push(wrapper);
    }

    if (rotorArmor) {
      const wrapper = new THREE.Group();
      wrapper.name = `OutpostRotor_${team}`;
      wrapper.matrixAutoUpdate = false;
      rotorArmor.parent?.remove(rotorArmor);
      this.preparePropNodeMaterials(rotorArmor, team);
      wrapper.add(rotorArmor);
      this.propsGroup.add(wrapper);
      this.propTransformGroups[rotorGroup].push(wrapper);
    }
  }

  private preparePropNodeMaterials(node: THREE.Object3D, overrideTeam: 0 | 1 | null): void {
    const matCloneCache = new Map<THREE.Material, THREE.Material>();
    node.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      obj.castShadow = true;
      obj.receiveShadow = true;

      const process = (src: THREE.Material): THREE.Material => {
        const existing = matCloneCache.get(src);
        if (existing) return existing;
        const cloned = src.clone();
        matCloneCache.set(src, cloned);

        if (cloned instanceof THREE.MeshStandardMaterial) {
          // Specular AA minimum roughness
          cloned.roughness = Math.max(0.26, cloned.roughness);
          const extras = (src.userData ?? {}) as {
            lightRole?: number;
            team?: number;
            slot?: number;
            joint?: number;
          };
          const lightRole = Number(extras.lightRole ?? 0);
          if (lightRole > 0) {
            const team: 0 | 1 =
              overrideTeam !== null ? overrideTeam : Number(extras.team ?? 0) === 1 ? 1 : 0;
            this.propLightTargets.push({
              material: cloned,
              lightRole,
              team,
              slot: Number(extras.slot ?? 0),
              joint: Number(extras.joint ?? 0),
              baseEmissive: cloned.emissive.clone(),
              baseEmissiveIntensity: cloned.emissiveIntensity || 1.0,
            });
          }
        }
        return cloned;
      };

      if (Array.isArray(obj.material)) {
        obj.material = obj.material.map(process);
      } else if (obj.material) {
        obj.material = process(obj.material);
      }
    });
  }

  private async mountArenaStickers(arenaDir: string, epoch: number): Promise<void> {
    const tryTex = (file: string) =>
      this.loader
        .loadTexture(`${arenaDir}/stickers/${file}`, { srgb: true, flipY: false, anisotropy: 8 })
        .catch(() => null);

    const [baseArmor, baseDart, outpostArmor, outpostDart] = await Promise.all([
      tryTex('base_armor_sticker.png'),
      tryTex('base_dart_sticker.png'),
      tryTex('outpost_armor_sticker.png'),
      tryTex('outpost_dart_sticker.png'),
    ]);
    if (epoch !== this.loadEpoch) return;

    const addStickerToGroup = (groupIdx: number, mesh: THREE.Mesh) => {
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

  private prepareArenaObject(root: THREE.Object3D, trackFloors: boolean): void {
    root.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      let isTransparent = false;
      for (const m of mats) {
        if (m instanceof THREE.MeshStandardMaterial) {
          // Specular AA clamp to avoid subpixel sparkle on metallic/PVC arena surfaces
          m.roughness = Math.max(0.28, m.roughness);
          if (m.transparent) isTransparent = true;
          if (
            trackFloors &&
            (m.name === 'Matte PVC court' || m.name === 'Printed platform deck')
          ) {
            this.floorMaterials.push(m);
          }
          // Make glowing arena court LEDs pop cleanly
          if (m.emissive && (m.emissive.r > 0.05 || m.emissive.g > 0.05 || m.emissive.b > 0.05)) {
            m.emissiveIntensity = Math.max(2.4, m.emissiveIntensity || 1.0);
          }
        }
      }
      obj.receiveShadow = !isTransparent;
      obj.castShadow = !isTransparent && !obj.name.toLowerCase().includes('floor');
    });
  }

  private buildLabFlatFloor(): void {
    const planeGeo = new THREE.PlaneGeometry(400, 400);
    planeGeo.rotateX(-Math.PI * 0.5);

    if (!this.isWebGpu) {
      // Analytic fwidth() infinite anti-aliased calibration grid shader (WebGL2)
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

      // Subtle shadow receiver right above grid so robots ground cleanly
      const shadowMat = new THREE.ShadowMaterial({ opacity: 0.34 });
      this.labShadowPlane = new THREE.Mesh(planeGeo, shadowMat);
      this.labShadowPlane.position.y = 0.002;
      this.labShadowPlane.receiveShadow = true;
      this.arenaGroup.add(this.labShadowPlane);
    } else {
      // WebGPU-compatible high-anisotropy tiled calibration grid + origin crosshairs
      const gridTex = createProceduralLabGridTexture();
      this.labGridTex = gridTex;
      const mat = new THREE.MeshStandardMaterial({
        map: gridTex,
        roughness: 0.62,
        metalness: 0.06,
      });
      this.labGridMesh = new THREE.Mesh(planeGeo, mat);
      this.labGridMesh.receiveShadow = true;
      this.arenaGroup.add(this.labGridMesh);

      // Origin axis guide strips (+X red, +Y_mj/-Z_three blue)
      const xStrip = new THREE.Mesh(
        new THREE.PlaneGeometry(5.0, 0.045).rotateX(-Math.PI * 0.5),
        new THREE.MeshBasicMaterial({ color: 0xe0343c }),
      );
      xStrip.position.set(2.5, 0.003, 0);
      this.arenaGroup.add(xStrip);

      const yStrip = new THREE.Mesh(
        new THREE.PlaneGeometry(0.045, 5.0).rotateX(-Math.PI * 0.5),
        new THREE.MeshBasicMaterial({ color: 0x2ca2f0 }),
      );
      yStrip.position.set(0, 0.003, -2.5);
      this.arenaGroup.add(yStrip);
    }
  }

  /** Update camera-snapped infinite lab floor, arena prop kinematics/LEDs, and instanced projectiles. */
  updateFrame(
    cameraPosThree: THREE.Vector3,
    props: RenderPropState,
    projectiles: readonly RenderProjectileState[],
    timestampMs: number,
  ): void {
    // 1. Snap infinite lab floor & shadow frustum around camera in 10m increments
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
          // Slight elongation along flight direction for glowing tracer visibility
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
    const clearGroup = (group: THREE.Group, disposeGeo: boolean) => {
      while (group.children.length > 0) {
        const child = group.children[0];
        group.remove(child);
        if (disposeGeo) {
          child.traverse((obj) => {
            if (obj instanceof THREE.Mesh) {
              obj.geometry?.dispose();
              const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
              for (const m of mats) m?.dispose();
            }
          });
        }
      }
    };

    clearGroup(this.arenaGroup, this.labGridMesh !== null);
    clearGroup(this.venueGroup, false);
    clearGroup(this.propsGroup, false);

    this.labGridMesh = null;
    this.labGridShaderMat = null;
    this.labShadowPlane = null;
    this.labGridTex?.dispose();
    this.labGridTex = null;

    this.propAssembly = null;
    this.propLightTargets = [];
    this.floorMaterials = [];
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

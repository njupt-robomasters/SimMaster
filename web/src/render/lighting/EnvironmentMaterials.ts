import * as THREE from 'three';

export const COURT_SURFACE_PROFILES = {
  off: { roughness: 0.90, envMapIntensity: 0.14 },
  planar: { roughness: 0.84, envMapIntensity: 0.24 },
} as const;

export type EnvMapBindableMaterial = THREE.Material & {
  envMap: THREE.Texture | null;
  envMapIntensity?: number;
  roughness?: number;
};

export interface ArenaEnvMaterialBuckets {
  venue: ReadonlyArray<EnvMapBindableMaterial>;
  court: ReadonlyArray<EnvMapBindableMaterial>;
  prop: ReadonlyArray<EnvMapBindableMaterial>;
}

const hookedMaterials = new WeakSet<THREE.Material>();

/**
 * Bind an explicit PMREM `envMap` safely across WebGPU (`three@0.175.0`) and WebGL2:
 *  - Ensures per-material `envMapIntensity` is honored identically on both backends
 *    (`three@0.175.0` WebGPU `materialEnvIntensity` uses `material.envMapIntensity` only when `envMap` is non-null).
 *  - On WebGPU, `EnvironmentNode.setup()` snapshots `material.envMap` by value into `_envNodeCache` (`PMREMNode`)
 *    while `RenderObject.getMaterialCacheKey()` hashes only `texture.mapping`. Appending the active `envMap.id` to
 *    `customProgramCacheKey()` forces `RenderObjects.get()` to rebuild whenever `envMap` swaps (procedural -> `env.hdr`).
 */
export function bindMaterialEnvMap(
  mat: EnvMapBindableMaterial,
  envMap: THREE.Texture | null,
  isWebGpu: boolean,
): boolean {
  const prevEnv = mat.envMap ?? null;
  const alreadyHooked = !isWebGpu || hookedMaterials.has(mat);
  if (prevEnv === envMap && alreadyHooked) return false;

  mat.envMap = envMap;

  if (isWebGpu && !hookedMaterials.has(mat)) {
    const baseFn = mat.customProgramCacheKey.bind(mat);
    hookedMaterials.add(mat);
    mat.customProgramCacheKey = () => {
      const base = baseFn();
      const envId = mat.envMap ? mat.envMap.id : 0;
      return base ? `${base}|env:${envId}` : `env:${envId}`;
    };
  }

  mat.needsUpdate = true;
  return true;
}

// Reapply court calibration even before an HDR map is available. A
// reflection mode change in that window invalidates the court material.
export function bindArenaSurfaces(
  buckets: ArenaEnvMaterialBuckets,
  env: THREE.Texture | null,
  isWebGpu: boolean,
  planar: boolean,
  reflectionModeChanged = false,
): void {
  const profile = planar ? COURT_SURFACE_PROFILES.planar : COURT_SURFACE_PROFILES.off;
  for (const material of buckets.court) {
    material.envMapIntensity = profile.envMapIntensity;
    material.roughness = profile.roughness;
    if (env) bindMaterialEnvMap(material, env, isWebGpu);
    else if (reflectionModeChanged) material.needsUpdate = true;
  }
  if (env) {
    for (const material of buckets.prop) bindMaterialEnvMap(material, env, isWebGpu);
  }
}

export function buildProceduralStudioEnvScene(): THREE.Scene {
  const envScene = new THREE.Scene();
  envScene.background = new THREE.Color(0x05080f);

  const mkPanelMat = (r: number, g: number, b: number) =>
    new THREE.MeshBasicMaterial({ color: new THREE.Color(r, g, b), side: THREE.DoubleSide });

  // 3x5 broadcast ceiling softbox lamp bank matching backend/render/shaders/lighting.hlsli overhead grid
  const panelGeo = new THREE.PlaneGeometry(3.8, 1.45);
  const centerLampMat = mkPanelMat(5.4, 5.8, 6.4);
  const outerLampMat = mkPanelMat(3.6, 3.9, 4.4);
  const coolRimBankMat = mkPanelMat(0.52, 0.78, 1.18);
  const warmSideBankMat = mkPanelMat(0.32, 0.40, 0.56);
  const floorBounceMat = mkPanelMat(0.08, 0.10, 0.14);

  for (const x of [-10, -5, 0, 5, 10]) {
    for (const z of [-4.8, 0, 4.8]) {
      const panel = new THREE.Mesh(panelGeo, Math.abs(x) <= 5 && z === 0 ? centerLampMat : outerLampMat);
      panel.position.set(x, 9.2, z);
      panel.rotation.x = Math.PI * 0.5;
      envScene.add(panel);
    }
  }
  const rimBankGeo = new THREE.PlaneGeometry(18, 3.2);
  for (const [x, y, z, mat] of [
    [6, 5.2, -13, coolRimBankMat],
    [-8, 4.6, 13, warmSideBankMat],
  ] as const) {
    const rim = new THREE.Mesh(rimBankGeo, mat);
    rim.position.set(x, y, z);
    rim.lookAt(0, 0, 0);
    envScene.add(rim);
  }
  const floorBounce = new THREE.Mesh(new THREE.PlaneGeometry(34, 34), floorBounceMat);
  floorBounce.position.set(0, -4, 0);
  floorBounce.rotation.x = -Math.PI * 0.5;
  envScene.add(floorBounce);
  return envScene;
}

export function disposeSceneGeometriesAndMaterials(scene: THREE.Scene): void {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  scene.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    if (obj.geometry) geometries.add(obj.geometry);
    if (Array.isArray(obj.material)) {
      for (const m of obj.material) if (m) materials.add(m);
    } else if (obj.material) {
      materials.add(obj.material);
    }
  });
  for (const geo of geometries) geo.dispose();
  for (const mat of materials) mat.dispose();
  scene.clear();
}

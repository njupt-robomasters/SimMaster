import * as THREE from 'three';
import type { QualityPreset, RenderQualityConfig } from '@/contracts';
import type { AssetModelLoader } from './AssetModelLoader';

export const STUDIO_BG_HEX = 0x05080d;
export const DEFAULT_STUDIO_HDR = 'environments/default_studio/env.hdr';
// ACES-calibrated linear scene colors displaying as sRGB #142031 (zenith) -> #384557 (horizon)
export const LAB_ZENITH_HEX = 0x2a3544;
export const LAB_HORIZON_HEX = 0x444f5c;
export const DEFAULT_SCENE_ENV_INTENSITY = 0.22;
export const SIMULATED_RT_SCENE_ENV_INTENSITY = 0.29;

export const COURT_SURFACE_PROFILES = {
  off: { roughness: 0.90, envMapIntensity: 0.14 },
  planar: { roughness: 0.84, envMapIntensity: 0.24 },
  sim: { roughness: 0.62, envMapIntensity: 0.46 },
} as const;

export interface PmremRenderTargetLike {
  texture: THREE.Texture;
  dispose(): void;
}

export interface PmremGeneratorLike {
  fromScene(scene: THREE.Scene, sigma?: number): PmremRenderTargetLike;
  fromEquirectangular(texture: THREE.Texture): PmremRenderTargetLike;
  fromEquirectangularAsync?(texture: THREE.Texture): Promise<PmremRenderTargetLike>;
  dispose(): void;
}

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

interface PendingRafDispose {
  id1: number;
  id2: number;
  cancelled: boolean;
}

const BASE_CACHE_KEY_FN = new WeakMap<THREE.Material, () => string>();
const SCENE_ENV_INSTANCES = new WeakMap<THREE.Scene, ArenaEnvironmentAndLighting>();

/**
 * Wait up to `timeoutMs` for the initial studio `env.hdr` PMREM upgrade attached to `scene`.
 * Resolves in ~0 ms when already decoded from IndexedDB; strictly bounded so cold networks
 * never stall boot. Avoids mid-boot `envMap.id` WebGPU NodeBuilder recompile churn after Frame 1.
 */
export function waitForSceneInitialHdrReady(
  scene: THREE.Scene | null | undefined,
  timeoutMs = 120,
): Promise<boolean> {
  if (!scene) return Promise.resolve(false);
  const env = SCENE_ENV_INSTANCES.get(scene);
  return env ? env.waitForInitialHdrReady(timeoutMs) : Promise.resolve(false);
}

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
  const alreadyHooked = !isWebGpu || BASE_CACHE_KEY_FN.has(mat);
  if (prevEnv === envMap && alreadyHooked) return false;

  mat.envMap = envMap;

  if (isWebGpu && !BASE_CACHE_KEY_FN.has(mat)) {
    const baseFn = mat.customProgramCacheKey.bind(mat);
    BASE_CACHE_KEY_FN.set(mat, baseFn);
    mat.customProgramCacheKey = () => {
      const base = baseFn();
      const envId = mat.envMap ? mat.envMap.id : 0;
      return base ? `${base}|env:${envId}` : `env:${envId}`;
    };
  }

  mat.needsUpdate = true;
  return true;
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

export function shadowMapSizeForPreset(
  preset: QualityPreset,
  simulatedRayTracing = false,
): number {
  if (simulatedRayTracing) {
    return preset === 'low' ? 2048 : 4096;
  }
  if (preset === 'low') return 1024;
  return preset === 'ultra' ? 4096 : 2048;
}

/**
 * Manages studio & `lab_flat` broadcast lighting rigs, shadow frustum / quality controls,
 * instant procedural PMREM baking, async HDRI upgrades with WebGPU-safe 2-rAF deferred disposal
 * of retired render targets, and explicit per-material `envMap` synchronization.
 */
export class ArenaEnvironmentAndLighting {
  private readonly scene: THREE.Scene;
  private readonly loader: AssetModelLoader;
  private readonly isWebGpu: boolean;
  private readonly getMaterialBuckets: () => ArenaEnvMaterialBuckets;

  private readonly keyLight: THREE.DirectionalLight;
  private readonly rimLightA: THREE.DirectionalLight;
  private readonly rimLightB: THREE.DirectionalLight;
  private readonly hemiLight: THREE.HemisphereLight;
  private readonly courtFixtures: THREE.PointLight[] = [];

  private pmremRenderTarget: PmremRenderTargetLike | null = null;
  private activePmremGenerator: PmremGeneratorLike | null = null;
  private readonly retiredTargets = new Set<{ dispose(): void }>();
  private readonly pendingRafs = new Set<PendingRafDispose>();
  private readonly pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly propBaselines = new WeakMap<
    EnvMapBindableMaterial,
    { envMapIntensity: number; roughness: number }
  >();

  private onEnvironmentChanged?: (envMap: THREE.Texture | null) => void;
  private lastPlanarReflections = true;
  private lastSimulatedRayTracing = false;
  private lastIsLabFlat = false;
  private envEpoch = 0;
  private disposed = false;
  private initialHdrReadyPromise: Promise<boolean> | null = null;
  private initialHdrSettled = false;
  private readonly pendingHdrWaiters = new Set<() => void>();

  constructor(
    scene: THREE.Scene,
    loader: AssetModelLoader,
    isWebGpu: boolean,
    getMaterialBuckets: () => ArenaEnvMaterialBuckets,
  ) {
    this.scene = scene;
    this.loader = loader;
    this.isWebGpu = isWebGpu;
    this.getMaterialBuckets = getMaterialBuckets;
    SCENE_ENV_INSTANCES.set(scene, this);
    this.scene.background = new THREE.Color(STUDIO_BG_HEX);

    // Near-vertical shadow-casting overhead key (~1.5 deg tilt -> <9cm drop shadow) + opposing softbox rims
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
    this.scene.add(this.keyLight, this.keyLight.target);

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
  }

  get planarReflectionsEnabled(): boolean {
    return this.lastPlanarReflections;
  }

  get simulatedRayTracingEnabled(): boolean {
    return this.lastSimulatedRayTracing;
  }

  setEnvironmentListener(cb: (envMap: THREE.Texture | null) => void): void {
    this.onEnvironmentChanged = cb;
    if (this.pmremRenderTarget) cb(this.pmremRenderTarget.texture);
  }

  getEnvironmentTexture(): THREE.Texture | null {
    return this.pmremRenderTarget?.texture ?? null;
  }

  private bakeProceduralFallback(pmremGenerator: PmremGeneratorLike): void {
    if (this.disposed || this.pmremRenderTarget) return;
    const envScene = buildProceduralStudioEnvScene();
    try {
      this.replaceEnvironmentTarget(pmremGenerator.fromScene(envScene, 0.04));
    } finally {
      disposeSceneGeometriesAndMaterials(envScene);
    }
  }

  initEnvironment(
    pmremGenerator: PmremGeneratorLike | null,
    envHdrPath = DEFAULT_STUDIO_HDR,
  ): void {
    if (!pmremGenerator || this.disposed) return;
    const epoch = ++this.envEpoch;
    this.activePmremGenerator = pmremGenerator;
    this.initialHdrSettled = false;

    if (!envHdrPath) {
      this.bakeProceduralFallback(pmremGenerator);
      this.initialHdrSettled = true;
      this.initialHdrReadyPromise = Promise.resolve(false);
      return;
    }

    const cachedHdr = this.loader.getCachedHdr?.(envHdrPath) ?? null;
    if (cachedHdr) {
      const img = cachedHdr.image as { width?: number; height?: number } | undefined;
      const validCached = !img || (img.width !== 0 && img.height !== 0);
      if (validCached && typeof pmremGenerator.fromEquirectangularAsync !== 'function') {
        try {
          this.replaceEnvironmentTarget(pmremGenerator.fromEquirectangular(cachedHdr));
          this.initialHdrSettled = true;
          this.initialHdrReadyPromise = Promise.resolve(true);
          return;
        } catch (err) {
          console.warn(
            '[ArenaEnvironmentAndLighting] Cached HDR PMREM bake failed, falling back to procedural studio IBL:',
            err,
          );
          this.bakeProceduralFallback(pmremGenerator);
          this.initialHdrSettled = true;
          this.initialHdrReadyPromise = Promise.resolve(false);
          return;
        }
      }
    }

    // Start HDR load first so `canSkipProceduralPmremFallback` sees in-flight/cached state cleanly.
    const hdrLoadPromise = cachedHdr ? Promise.resolve(cachedHdr) : this.loader.loadHdr(envHdrPath);
    const deferProcedural =
      Boolean(cachedHdr) ||
      Boolean(this.loader.canSkipProceduralPmremFallback?.(envHdrPath));

    // 1. Only run eager synchronous procedural PMREM when env.hdr is not already cached/manifest-backed
    //    (eliminates throwaway double PMREM bake replaced ~10-50 ms later by env.hdr).
    if (!deferProcedural) {
      this.bakeProceduralFallback(pmremGenerator);
    }

    // 2. Async upgrade from studio HDRI (falling back to procedural PMREM if env.hdr fails/is absent)
    const hdrUpgradePromise = (async (): Promise<boolean> => {
      try {
        const hdr = await hdrLoadPromise;
        if (this.disposed || epoch !== this.envEpoch) return false;
        const img = hdr?.image as { width?: number; height?: number } | undefined;
        if (!hdr || (img && (img.width === 0 || img.height === 0))) {
          if (!this.pmremRenderTarget) {
            this.bakeProceduralFallback(pmremGenerator);
          }
          return false;
        }
        const hdrRT =
          typeof pmremGenerator.fromEquirectangularAsync === 'function'
            ? await pmremGenerator.fromEquirectangularAsync(hdr)
            : pmremGenerator.fromEquirectangular(hdr);
        if (this.disposed || epoch !== this.envEpoch) {
          hdrRT.dispose();
          return false;
        }
        this.replaceEnvironmentTarget(hdrRT);
        return true;
      } catch (err) {
        console.warn('[ArenaEnvironmentAndLighting] HDR PMREM upgrade failed, keeping procedural studio IBL:', err);
        if (!this.disposed && epoch === this.envEpoch && !this.pmremRenderTarget) {
          this.bakeProceduralFallback(pmremGenerator);
        }
        return false;
      } finally {
        if (epoch === this.envEpoch) {
          this.initialHdrSettled = true;
        }
      }
    })();

    this.initialHdrReadyPromise = hdrUpgradePromise;
    void hdrUpgradePromise;
  }

  /**
   * Wait up to `timeoutMs` for the in-flight initial `env.hdr` PMREM upgrade to finish so
   * `prewarmSceneAsync()` compiles shaders once against the final `env.hdr` `envMap.id`.
   * Never blocks slow cold networks beyond `timeoutMs` (default 120 ms).
   */
  async waitForInitialHdrReady(timeoutMs = 120): Promise<boolean> {
    if (this.disposed || !this.initialHdrReadyPromise) return false;
    if (this.initialHdrSettled) {
      return this.initialHdrReadyPromise;
    }
    const capMs = Math.max(0, Number.isFinite(timeoutMs) ? timeoutMs : 120);
    if (capMs === 0) {
      if (!this.pmremRenderTarget && this.activePmremGenerator) {
        this.bakeProceduralFallback(this.activePmremGenerator);
      }
      return false;
    }

    const targetPromise = this.initialHdrReadyPromise;
    return new Promise<boolean>((resolve) => {
      let finished = false;
      const finish = (ready: boolean) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        this.pendingHdrWaiters.delete(cancelOnDispose);
        resolve(ready);
      };
      const cancelOnDispose = () => finish(false);
      this.pendingHdrWaiters.add(cancelOnDispose);
      const timer = setTimeout(() => {
        if (!this.disposed && !this.pmremRenderTarget && this.activePmremGenerator) {
          this.bakeProceduralFallback(this.activePmremGenerator);
        }
        finish(false);
      }, capMs);
      void targetPromise.then(
        (ok) => finish(ok),
        () => finish(false),
      );
    });
  }

  private replaceEnvironmentTarget(rt: PmremRenderTargetLike): void {
    const prev = this.pmremRenderTarget;
    this.pmremRenderTarget = rt;
    this.scene.environment = rt.texture;
    if ('environmentIntensity' in this.scene) {
      (this.scene as THREE.Scene & { environmentIntensity: number }).environmentIntensity =
        this.lastSimulatedRayTracing
          ? SIMULATED_RT_SCENE_ENV_INTENSITY
          : DEFAULT_SCENE_ENV_INTENSITY;
    }
    this.syncExplicitEnvMaps();
    this.onEnvironmentChanged?.(rt.texture);

    // Defer previous PMREM RenderTarget disposal by 2 animation frames so in-flight WebGPU
    // command buffers & cached bind groups never sample a destroyed GPUTexture.
    if (prev && prev !== rt) {
      this.scheduleDeferredDispose(prev);
    }
  }

  private scheduleDeferredDispose(target: { dispose(): void }): void {
    if (this.disposed) {
      target.dispose();
      return;
    }
    this.retiredTargets.add(target);

    if (typeof requestAnimationFrame === 'function') {
      const state: PendingRafDispose = { id1: 0, id2: 0, cancelled: false };
      this.pendingRafs.add(state);
      state.id1 = requestAnimationFrame(() => {
        if (state.cancelled || this.disposed) return;
        state.id2 = requestAnimationFrame(() => {
          this.pendingRafs.delete(state);
          if (!state.cancelled && !this.disposed && this.retiredTargets.delete(target)) {
            target.dispose();
          }
        });
      });
    } else {
      const timer = setTimeout(() => {
        this.pendingTimers.delete(timer);
        if (!this.disposed && this.retiredTargets.delete(target)) {
          target.dispose();
        }
      }, 34);
      this.pendingTimers.add(timer);
    }
  }

  private resolveCourtSurfaceProfile(): { roughness: number; envMapIntensity: number } {
    if (this.lastSimulatedRayTracing) return COURT_SURFACE_PROFILES.sim;
    if (this.lastPlanarReflections) return COURT_SURFACE_PROFILES.planar;
    return COURT_SURFACE_PROFILES.off;
  }

  private applyPropRayTracingProfile(mat: EnvMapBindableMaterial, simRt: boolean): void {
    let base = this.propBaselines.get(mat);
    if (!base) {
      base = {
        envMapIntensity: typeof mat.envMapIntensity === 'number' ? mat.envMapIntensity : 0.22,
        roughness: typeof mat.roughness === 'number' ? mat.roughness : 0.72,
      };
      this.propBaselines.set(mat, base);
    }

    if (!simRt) {
      mat.envMapIntensity = base.envMapIntensity;
      if (typeof mat.roughness === 'number') {
        mat.roughness = base.roughness;
      }
      return;
    }

    // Keep transparent matte safety nets untouched while boosting glossy/metallic & bounce IBL
    if (mat.transparent && base.roughness >= 0.85) {
      mat.envMapIntensity = base.envMapIntensity;
      if (typeof mat.roughness === 'number') mat.roughness = base.roughness;
      return;
    }

    if (base.roughness <= 0.65) {
      mat.envMapIntensity = Math.min(1.6, Number((base.envMapIntensity * 1.32).toFixed(4)));
      if (typeof mat.roughness === 'number') {
        mat.roughness = Math.max(0.08, Number((base.roughness * 0.90).toFixed(4)));
      }
    } else {
      mat.envMapIntensity = Math.min(0.65, Number((base.envMapIntensity * 1.18).toFixed(4)));
      if (typeof mat.roughness === 'number') {
        mat.roughness = base.roughness;
      }
    }
  }

  private applyLightingCalibration(isLabFlat: boolean, simRt: boolean): void {
    if (simRt) {
      this.hemiLight.color.setHex(0xd4e8ff);
      this.hemiLight.groundColor.setHex(0x283548);
      this.hemiLight.intensity = isLabFlat ? 0.44 : 0.34;
      this.keyLight.intensity = isLabFlat ? 2.56 : 2.68;
      this.rimLightA.intensity = isLabFlat ? 0.46 : 0.78;
      this.rimLightB.intensity = isLabFlat ? 0.34 : 0.72;
      const fixtureIntensity = isLabFlat ? 0 : 38;
      for (const f of this.courtFixtures) f.intensity = fixtureIntensity;
    } else {
      this.hemiLight.color.setHex(0xc4dcff);
      this.hemiLight.groundColor.setHex(0x161f2e);
      this.hemiLight.intensity = isLabFlat ? 0.36 : 0.24;
      this.keyLight.intensity = isLabFlat ? 2.45 : 2.55;
      this.rimLightA.intensity = isLabFlat ? 0.36 : 0.62;
      this.rimLightB.intensity = isLabFlat ? 0.24 : 0.56;
      const fixtureIntensity = isLabFlat ? 0 : 34;
      for (const f of this.courtFixtures) f.intensity = fixtureIntensity;
    }
  }

  private applyShadowCalibration(simRt: boolean, preset: QualityPreset): void {
    if (simRt) {
      this.keyLight.shadow.bias = -0.00020;
      this.keyLight.shadow.normalBias = 0.015;
      this.keyLight.shadow.radius = 4.4;
    } else if (preset === 'ultra') {
      // Ultra 4096 shadow map (~0.75 cm/texel): tighter bias & penumbra for crisp grounded contact shadows
      this.keyLight.shadow.bias = -0.00035;
      this.keyLight.shadow.normalBias = 0.014;
      this.keyLight.shadow.radius = 2.4;
    } else {
      this.keyLight.shadow.bias = -0.00035;
      this.keyLight.shadow.normalBias = 0.022;
      this.keyLight.shadow.radius = 3.2;
    }
  }

  syncExplicitEnvMaps(): void {
    const env = this.pmremRenderTarget?.texture ?? null;
    if (!env) return;

    const buckets = this.getMaterialBuckets();
    for (const m of buckets.venue) bindMaterialEnvMap(m, env, this.isWebGpu);
    const courtProfile = this.resolveCourtSurfaceProfile();
    for (const m of buckets.court) {
      m.envMapIntensity = courtProfile.envMapIntensity;
      m.roughness = courtProfile.roughness;
      bindMaterialEnvMap(m, env, this.isWebGpu);
    }
    for (const m of buckets.prop) {
      this.applyPropRayTracingProfile(m, this.lastSimulatedRayTracing);
      bindMaterialEnvMap(m, env, this.isWebGpu);
    }
  }

  /** Reserve a WebGL target before the swap. WebGPU's ShadowNode owns its target
   * and must resize it in place during the preceding warm frame. */
  prepareShadowSize(quality: RenderQualityConfig, renderer: THREE.WebGLRenderer | null) {
    const shadow = this.keyLight.shadow;
    const size = shadowMapSizeForPreset(quality.preset, quality.simulatedRayTracing);
    if (size === shadow.mapSize.x) return;
    const resize = (value: number) => {
      shadow.mapSize.set(value, value);
      shadow.needsUpdate = true;
    };
    if (this.isWebGpu) {
      const previous = shadow.mapSize.x;
      resize(size);
      return { cancel: () => resize(previous) };
    }
    if (!renderer || !shadow.map || size > renderer.capabilities.maxTextureSize) return;
    const target = shadow.map.clone();
    target.setSize(size, size);
    try {
      renderer.initRenderTarget(target);
    } catch (error) {
      target.dispose();
      throw error;
    }
    return {
      cancel: () => target.dispose(),
      commit: () => {
        shadow.map?.dispose();
        shadow.map = target;
        resize(size);
        shadow.camera.updateProjectionMatrix();
      },
    };
  }

  applyQuality(
    quality: RenderQualityConfig,
    isLabFlat: boolean,
    arenaHalfW: number,
    arenaHalfD: number,
  ): void {
    const prevPlanar = this.lastPlanarReflections;
    const prevSimRt = this.lastSimulatedRayTracing;
    const simRt = Boolean(quality.simulatedRayTracing);
    this.lastPlanarReflections = quality.planarReflections;
    this.lastSimulatedRayTracing = simRt;
    this.lastIsLabFlat = isLabFlat;

    // Keep keyLight.castShadow = true constant; toggle shadows in 0 ms via shadow.intensity uniform
    this.keyLight.castShadow = true;
    const shadowWithIntensity = this.keyLight.shadow as THREE.DirectionalLightShadow & {
      intensity?: number;
      autoUpdate?: boolean;
      needsUpdate?: boolean;
    };
    shadowWithIntensity.intensity = quality.shadows ? 1.0 : 0.0;
    shadowWithIntensity.autoUpdate = quality.shadows;
    if (quality.shadows) shadowWithIntensity.needsUpdate = true;

    this.applyShadowCalibration(simRt, quality.preset);

    const mapSize = shadowMapSizeForPreset(quality.preset, simRt);
    if (this.keyLight.shadow.mapSize.x !== mapSize) {
      this.keyLight.shadow.mapSize.set(mapSize, mapSize);
      // WebGLRenderer requires disposing & nulling shadow.map to resize it.
      // WebGPURenderer's ShadowNode holds `this.shadowMap` internally and calls
      // `shadowMap.setSize(shadow.mapSize.width, shadow.mapSize.height)` in-place;
      // disposing shadow.map on WebGPU destroys ShadowNode's live depth/color textures
      // and triggers `Bindings._update: binding should be available: false`.
      if (!this.isWebGpu && this.keyLight.shadow.map) {
        this.keyLight.shadow.map.dispose();
        this.keyLight.shadow.map = null;
      }
      shadowWithIntensity.needsUpdate = true;
    }
    this.updateShadowFrustum(isLabFlat, arenaHalfW, arenaHalfD);
    this.applyLightingCalibration(isLabFlat, simRt);

    if ('environmentIntensity' in this.scene) {
      (this.scene as THREE.Scene & { environmentIntensity: number }).environmentIntensity =
        simRt ? SIMULATED_RT_SCENE_ENV_INTENSITY : DEFAULT_SCENE_ENV_INTENSITY;
    }

    const courtProfile = this.resolveCourtSurfaceProfile();
    const env = this.pmremRenderTarget?.texture ?? null;
    const buckets = this.getMaterialBuckets();
    const reflectionModeChanged = prevPlanar !== quality.planarReflections || prevSimRt !== simRt;
    for (const mat of buckets.court) {
      mat.envMapIntensity = courtProfile.envMapIntensity;
      mat.roughness = courtProfile.roughness;
      const rebound = env ? bindMaterialEnvMap(mat, env, this.isWebGpu) : false;
      if (!rebound && reflectionModeChanged && !env) {
        mat.needsUpdate = true;
      }
    }
    for (const mat of buckets.prop) {
      if (!('emissiveMap' in mat && (mat as THREE.MeshStandardMaterial).emissiveMap)) {
        this.applyPropRayTracingProfile(mat, simRt);
      }
      if (env) {
        bindMaterialEnvMap(mat, env, this.isWebGpu);
      }
    }
  }

  configureLightingMode(isLabFlat: boolean): void {
    this.lastIsLabFlat = isLabFlat;
    this.scene.background = new THREE.Color(isLabFlat ? LAB_ZENITH_HEX : STUDIO_BG_HEX);
    this.scene.fog = isLabFlat ? new THREE.Fog(LAB_HORIZON_HEX, 36, 115) : null;
    this.applyLightingCalibration(isLabFlat, this.lastSimulatedRayTracing);
  }

  updateShadowFrustum(
    isLabFlat: boolean,
    arenaHalfW: number,
    arenaHalfD: number,
    centerX = 0,
    centerZ = 0,
  ): void {
    const cam = this.keyLight.shadow.camera;
    const simRt = this.lastSimulatedRayTracing;
    const padX = isLabFlat ? (simRt ? 13 : 16) : Math.max(6, arenaHalfW + (simRt ? 0.6 : 1.4));
    const padZ = isLabFlat ? (simRt ? 13 : 16) : Math.max(6, arenaHalfD + (simRt ? 0.6 : 1.4));
    cam.left = -padX;
    cam.right = padX;
    cam.top = padZ;
    cam.bottom = -padZ;
    cam.near = 4.0;
    cam.far = 28.0;
    cam.updateProjectionMatrix();

    this.keyLight.position.set(
      centerX + (isLabFlat ? 0.60 : 0.45),
      isLabFlat ? 18.0 : 22.0,
      centerZ + (isLabFlat ? 0.50 : 0.35),
    );
    this.keyLight.target.position.set(centerX, 0, centerZ);
    this.keyLight.target.updateMatrixWorld();
  }

  dispose(): void {
    this.disposed = true;
    this.envEpoch++;
    this.onEnvironmentChanged = undefined;

    if (SCENE_ENV_INSTANCES.get(this.scene) === this) {
      SCENE_ENV_INSTANCES.delete(this.scene);
    }
    this.initialHdrSettled = true;
    this.initialHdrReadyPromise = null;
    for (const cancel of Array.from(this.pendingHdrWaiters)) {
      cancel();
    }
    this.pendingHdrWaiters.clear();

    for (const raf of this.pendingRafs) {
      raf.cancelled = true;
      if (typeof cancelAnimationFrame === 'function') {
        if (raf.id1) cancelAnimationFrame(raf.id1);
        if (raf.id2) cancelAnimationFrame(raf.id2);
      }
    }
    this.pendingRafs.clear();

    for (const timer of this.pendingTimers) clearTimeout(timer);
    this.pendingTimers.clear();

    for (const retired of this.retiredTargets) retired.dispose();
    this.retiredTargets.clear();

    this.pmremRenderTarget?.dispose();
    this.pmremRenderTarget = null;
    this.activePmremGenerator = null;
    this.scene.environment = null;
    this.scene.fog = null;

    for (const f of this.courtFixtures) this.scene.remove(f);
    this.courtFixtures.length = 0;
  }
}

import { DEFAULT_VENUE_ID } from '@/contracts/ISimulationSession';
import type * as THREE from 'three';
import type { RenderQualityConfig } from '@/contracts';
import type { AssetModelLoader } from './AssetModelLoader';
import { ArenaLights } from './lighting/ArenaLights';
import {
  bindArenaSurfaces, bindMaterialEnvMap, buildProceduralStudioEnvScene,
  disposeSceneGeometriesAndMaterials, type ArenaEnvMaterialBuckets,
} from './lighting/EnvironmentMaterials';

export {
  LAB_HORIZON_HEX, LAB_ZENITH_HEX, STUDIO_BG_HEX, shadowMapSizeForPreset,
} from './lighting/ArenaLights';
export {
  bindMaterialEnvMap, buildProceduralStudioEnvScene, COURT_SURFACE_PROFILES,
  disposeSceneGeometriesAndMaterials, type ArenaEnvMaterialBuckets, type EnvMapBindableMaterial,
} from './lighting/EnvironmentMaterials';

export const DEFAULT_VENUE_HDR = `environments/${DEFAULT_VENUE_ID}/env.hdr`;
export const DEFAULT_SCENE_ENV_INTENSITY = 0.22;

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
 * Manages studio & `lab_flat` broadcast lighting rigs, shadow frustum / quality controls,
 * instant procedural PMREM baking, async HDRI upgrades with WebGPU-safe 2-rAF deferred disposal
 * of retired render targets, and explicit per-material `envMap` synchronization.
 */
export class ArenaEnvironmentAndLighting {
  private readonly lights: ArenaLights;
  private pmremRenderTarget: PmremRenderTargetLike | null = null;
  private activePmremGenerator: PmremGeneratorLike | null = null;
  private environmentKey: string | null = null;
  private readonly retiredTargets = new Map<PmremRenderTargetLike, () => void>();
  private onEnvironmentChanged?: (envMap: THREE.Texture | null) => void;
  private lastPlanarReflections = true;
  private envEpoch = 0;
  private disposed = false;
  private initialHdrReadyPromise: Promise<boolean> | null = null;
  private initialHdrSettled = false;
  private readonly pendingHdrWaiters = new Set<() => void>();

  constructor(
    private readonly scene: THREE.Scene,
    private readonly loader: AssetModelLoader,
    private readonly isWebGpu: boolean,
    private readonly getMaterialBuckets: () => ArenaEnvMaterialBuckets,
  ) {
    SCENE_ENV_INSTANCES.set(scene, this);
    this.lights = new ArenaLights(scene, isWebGpu);
  }

  get planarReflectionsEnabled(): boolean {
    return this.lastPlanarReflections;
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
    envHdrPath = DEFAULT_VENUE_HDR,
    key = envHdrPath,
  ): void {
    if (!pmremGenerator || this.disposed) return;
    // Identical probes in independent bundles share one bake. Replacing envMap.id recompiles WebGPU materials.
    if (pmremGenerator === this.activePmremGenerator && key === this.environmentKey) return;
    const epoch = ++this.envEpoch;
    this.activePmremGenerator = pmremGenerator;
    this.environmentKey = key;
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
          this.environmentKey = null;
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
          this.environmentKey = null;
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
        if (!this.disposed && epoch === this.envEpoch) {
          this.environmentKey = null;
          if (!this.pmremRenderTarget) this.bakeProceduralFallback(pmremGenerator);
        }
        return false;
      } finally {
        if (epoch === this.envEpoch) {
          this.initialHdrSettled = true;
        }
      }
    })();

    this.initialHdrReadyPromise = hdrUpgradePromise;
  }

  selectEnvironment({ path, key }: { path: string; key: string }): void {
    this.initEnvironment(this.activePmremGenerator, path, key);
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
    this.scene.environmentIntensity = DEFAULT_SCENE_ENV_INTENSITY;
    this.syncExplicitEnvMaps();
    this.onEnvironmentChanged?.(rt.texture);

    // Defer previous PMREM RenderTarget disposal by 2 animation frames so in-flight WebGPU
    // command buffers & cached bind groups never sample a destroyed GPUTexture.
    if (prev && prev !== rt) {
      this.scheduleDeferredDispose(prev);
    }
  }

  private scheduleDeferredDispose(target: PmremRenderTargetLike): void {
    if (this.disposed) {
      target.dispose();
      return;
    }
    const release = () => {
      if (this.retiredTargets.delete(target)) target.dispose();
    };
    if (typeof requestAnimationFrame === 'function') {
      let frame = requestAnimationFrame(() => {
        if (!this.disposed) frame = requestAnimationFrame(release);
      });
      this.retiredTargets.set(target, () => {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
      });
    } else {
      const timer = setTimeout(release, 34);
      this.retiredTargets.set(target, () => clearTimeout(timer));
    }
  }

  syncExplicitEnvMaps(): void {
    const env = this.pmremRenderTarget?.texture ?? null;
    if (!env) return;

    const buckets = this.getMaterialBuckets();
    for (const m of buckets.venue) bindMaterialEnvMap(m, env, this.isWebGpu);
    bindArenaSurfaces(buckets, env, this.isWebGpu, this.lastPlanarReflections);
  }

  prepareShadowSize(quality: RenderQualityConfig, renderer: THREE.WebGLRenderer | null) {
    return this.lights.prepareShadowSize(quality, renderer);
  }

  applyQuality(
    quality: RenderQualityConfig,
    isLabFlat: boolean,
    arenaHalfW: number,
    arenaHalfD: number,
    centerX = 0,
    centerZ = 0,
  ): void {
    const prevPlanar = this.lastPlanarReflections;
    this.lastPlanarReflections = quality.planarReflections;
    this.lights.applyQuality(quality, isLabFlat, arenaHalfW, arenaHalfD, centerX, centerZ);
    this.scene.environmentIntensity = DEFAULT_SCENE_ENV_INTENSITY;
    bindArenaSurfaces(
      this.getMaterialBuckets(), this.getEnvironmentTexture(), this.isWebGpu,
      this.lastPlanarReflections, prevPlanar !== quality.planarReflections,
    );
  }

  configureLightingMode(isLabFlat: boolean): void {
    this.lights.configureLightingMode(isLabFlat);
  }

  updateShadowFrustum(
    isLabFlat: boolean,
    arenaHalfW: number,
    arenaHalfD: number,
    centerX = 0,
    centerZ = 0,
  ): void {
    this.lights.updateShadowFrustum(isLabFlat, arenaHalfW, arenaHalfD, centerX, centerZ);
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

    for (const [target, cancel] of this.retiredTargets) {
      cancel();
      target.dispose();
    }
    this.retiredTargets.clear();

    this.pmremRenderTarget?.dispose();
    this.pmremRenderTarget = null;
    this.activePmremGenerator = null;
    this.scene.environment = null;
    this.lights.dispose();
  }
}

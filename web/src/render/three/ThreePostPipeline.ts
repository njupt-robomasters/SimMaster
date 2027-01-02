import * as THREE from 'three';
import type { CameraImagingPreset, RenderQualityConfig } from '@/contracts';
import type { ArenaSceneManager } from '../ArenaSceneManager';
import {
  DEFAULT_RCAS_SHARPNESS, LIVE_BLOOM_RADIUS, LIVE_BLOOM_REF_STRENGTH, LIVE_BLOOM_STRENGTH,
  LIVE_BLOOM_THRESHOLD, displayBloom, postOptions, shouldUsePostPipeline,
} from '../PostProcessingSettings';
import { createWebGlPost, type WebGlPost } from '../WebGlPostPipeline';
import { createWebGpuPostSharpPipeline, type WebGpuPostSharpPipelineHandle } from '../WebGpuNodeMaterials';
import { cameraGrading } from './CameraImaging';
import { compileScenePass, waitAnimationFrame } from './SceneCompilation';
import type { ThreeDevice, ThreeScene } from './ThreeDevice';
import type { ViewportSize } from './ViewportSettings';

export { shouldUsePostPipeline } from '../PostProcessingSettings';

export const DEFAULT_BLOOM_THRESHOLD = 1.85;
export const DEFAULT_BLOOM_STRENGTH = 0.17;
export const DEFAULT_BLOOM_RADIUS = 0.36;

/**
 * Pure reference evaluator matching the shared WebGPU TSL & WebGL2 GLSL peak-channel soft-knee
 * bloom excess extractor (port of `backend/render/shaders/post.hlsl:205-208`).
 */
export function computePeakBloomExcess(
  r: number,
  g: number,
  b: number,
  threshold = DEFAULT_BLOOM_THRESHOLD,
): [number, number, number] {
  const cr = Math.max(0, r);
  const cg = Math.max(0, g);
  const cb = Math.max(0, b);
  const peak = Math.max(cr, cg, cb);
  const knee = Math.max(0.001, 0.25 * threshold);
  const soft = THREE.MathUtils.clamp(peak - threshold + knee, 0, 2 * knee);
  const energy = Math.max((soft * soft) / (4 * knee), peak - threshold);
  const scale = Math.min(energy, 16.0) / Math.max(0.001, peak);
  return [cr * scale, cg * scale, cb * scale];
}

function postImaging(
  activeImaging: CameraImagingPreset, exposure: number, bloom: boolean, previewAimbot: boolean,
) {
  const isHikvision = activeImaging.ispProfile === 'hikvision-low-exp' || previewAimbot;
  const rawBloomStrength = Number.isFinite(activeImaging.bloomStrength)
    ? activeImaging.bloomStrength
    : LIVE_BLOOM_REF_STRENGTH;
  const bloomScale = THREE.MathUtils.clamp(rawBloomStrength / LIVE_BLOOM_REF_STRENGTH, 0, 6.0);
  const bloomStrength = bloom ? LIVE_BLOOM_STRENGTH * bloomScale : 0;
  const bloomThreshold = THREE.MathUtils.clamp(
    Number.isFinite(activeImaging.bloomThreshold)
      ? activeImaging.bloomThreshold!
      : LIVE_BLOOM_THRESHOLD,
    0.1,
    4.0,
  );
  return {
    ...cameraGrading(activeImaging, exposure),
    bloomStrength,
    bloomThreshold,
    rcasSharpness: isHikvision ? 0 : DEFAULT_RCAS_SHARPNESS,
  };
}

function postLayoutKey(msaa: boolean, smaa: boolean, bloom: boolean, rcas: boolean): string {
  return `${msaa ? 1 : 0}|${smaa ? 1 : 0}|${bloom ? 1 : 0}|${rcas ? 1 : 0}`;
}

/** Owns the active and staged post passes for one scene. Commit and the first live draw share a turn. */
export class ThreePostPipeline {
  private webglPost: WebGlPost | null = null;
  private webGpuBloom: WebGpuPostSharpPipelineHandle | null = null;
  private readonly pendingRetiredWebGpu = new Set<WebGpuPostSharpPipelineHandle>();
  private readonly scheduledRetiredWebGpu = new Set<WebGpuPostSharpPipelineHandle>();
  private readonly retirementFrames = new Set<{ id: number }>();
  private readonly retirementTimers = new Set<ReturnType<typeof setTimeout>>();
  private webGpuBloomInitPromise: Promise<void> | null = null;
  private webGpuBloomSwapSeq = 0;
  private postInitFailedKey = '';
  private lastDrawUsedPost = false;
  private staged?: { cancel(): void; commit(): void };
  private disposed = false;

  constructor(
    private readonly view: ThreeScene,
    private readonly device: ThreeDevice,
    private readonly size: ViewportSize,
    private readonly arena: ArenaSceneManager,
    private readonly currentQuality: () => RenderQualityConfig,
  ) {}

  get gpu(): WebGpuPostSharpPipelineHandle | null { return this.webGpuBloom; }
  get gl(): WebGlPost | null { return this.webglPost; }
  get pending(): Promise<void> | null { return this.webGpuBloomInitPromise; }

  initialize(): Promise<void> | void {
    if (!shouldUsePostPipeline(this.currentQuality())) return;
    if (this.device.isWebGpu) return this.tryInitWebGpuBloom();
    this.initWebGl2Bloom();
  }

  refresh(quality: RenderQualityConfig): void {
    this.postInitFailedKey = '';
    if (!shouldUsePostPipeline(quality)) {
      this.retirePostPipelines();
      return;
    }
    if (this.device.isWebGpu) void this.tryInitWebGpuBloom(postOptions(quality));
    else if (!this.webglPost || this.webglPost.msaaEnabled !== Boolean(quality.msaa)) this.initWebGl2Bloom(quality);
  }

  commit(): boolean {
    if (!this.staged) return false;
    this.staged.commit();
    return true;
  }

  /** Prepare allocation, shaders and shadow maps on separate turns. The current
   * canvas is resized exactly once, synchronously with its first new draw. */
  async prepareQuality(quality: RenderQualityConfig, signal: AbortSignal): Promise<void> {
    if (this.disposed || signal.aborted) return;
    this.staged?.cancel();
    this.postInitFailedKey = '';
    const wantPost = shouldUsePostPipeline(quality);
    let gl: WebGlPost | undefined;
    let gpu: WebGpuPostSharpPipelineHandle | undefined;
    let shadow: ReturnType<ArenaSceneManager['prepareShadowSize']>;
    const release = () => {
      this.staged = undefined;
      signal.removeEventListener('abort', cancel);
    };
    const cancel = () => {
      release();
      shadow?.cancel();
      gl?.dispose();
      gpu?.disposeResources();
    };
    const commit = () => {
      release();
      shadow?.commit?.();
      if (!wantPost) {
        this.retirePostPipelines();
        return;
      }
      if (gl) {
        const ratio = this.size.pixelRatio(quality);
        gl.resize(this.size.width * ratio, this.size.height * ratio);
        this.webglPost?.dispose();
        this.webglPost = gl;
      }
      if (gpu) this.activateWebGpuPost(gpu);
    };
    signal.addEventListener('abort', cancel, { once: true });
    this.staged = { commit, cancel };
    const stale = () => this.staged?.cancel !== cancel;
    try {
      await waitAnimationFrame();
      if (stale()) return;
      shadow = this.arena.prepareShadowSize(quality, this.device.webgl);
      if (shadow) {
        await waitAnimationFrame();
        if (stale()) return;
      }
      if (!wantPost) return;
      const params = postOptions(quality);
      // Resolution is mutable on both pipelines. Only entering post, a different sample layout,
      // Bloom node presence, or the optional SMAA pass requires new post-processing resources.
      const rebuildGpu = this.device.isWebGpu && (
        !this.webGpuBloom ||
        this.webGpuBloom.msaaEnabled !== params.msaaEnabled ||
        this.webGpuBloom.smaaEnabled !== params.smaaEnabled ||
        (this.webGpuBloom.bloomEnabled ?? true) !== Boolean(params.bloomEnabled) ||
        (this.webGpuBloom.rcasEnabled ?? true) !== Boolean(params.rcasEnabled)
      );
      const rebuildGl = Boolean(this.device.webgl) && (
        !this.webglPost || this.webglPost.msaaEnabled !== params.msaaEnabled
      );
      if (!rebuildGpu && !rebuildGl) return;
      if (rebuildGpu) {
        const post = await createWebGpuPostSharpPipeline(this.view.renderer, this.view.scene, this.view.mainCamera, params);
        if (stale()) {
          post.disposeResources();
          return;
        }
        gpu = post;
      } else {
        gl = this.createWebGlPost(quality);
      }
      await waitAnimationFrame();
      if (stale()) return;
      if (gpu) {
        const ratio = this.size.pixelRatio(quality);
        if (this.webGpuBloom?.msaaEnabled !== gpu.msaaEnabled) {
          await compileScenePass(this.view, this.size, gpu, ratio, stale);
          if (stale()) return;
        }
        gpu.warm(this.size.width * ratio, this.size.height * ratio, ratio / this.size.pixelRatio(this.currentQuality()));
        await this.device.queue?.onSubmittedWorkDone();
      } else gl?.warm();
      await waitAnimationFrame();
    } catch (error) {
      if (stale()) return;
      cancel();
      throw error;
    }
  }

  draw(q: RenderQualityConfig, imaging: CameraImagingPreset, exposure: number, previewAimbot: boolean): void {
    const wantPost = shouldUsePostPipeline(q, imaging, previewAimbot);
    const keepPost = wantPost || shouldUsePostPipeline(q, q.mainImaging, false);
    if (!keepPost) this.retirePostPipelines();

    if (!wantPost) {
      this.lastDrawUsedPost = false;
      this.redraw();
      this.flushRetiredWebGpuPost();
      return;
    }

    const wantBloom = displayBloom(q, imaging, previewAimbot);
    const params = postImaging(imaging, exposure, wantBloom, previewAimbot);
    const wantMsaa = Boolean(q.msaa);
    const wantSmaa = Boolean(q.msaa && q.preset === 'ultra');
    const wantRcas = params.rcasSharpness > 1e-4;
    const layoutKey = postLayoutKey(wantMsaa, wantSmaa, wantBloom, wantRcas);

    if (this.device.isWebGpu) {
      const needsGpuRebuild =
        !this.webGpuBloom ||
        this.webGpuBloom.msaaEnabled !== wantMsaa ||
        this.webGpuBloom.smaaEnabled !== wantSmaa ||
        (this.webGpuBloom.bloomEnabled ?? true) !== wantBloom ||
        (this.webGpuBloom.rcasEnabled ?? true) !== wantRcas;
      if (needsGpuRebuild && !this.webGpuBloomInitPromise && this.postInitFailedKey !== layoutKey) {
        void this.tryInitWebGpuBloom({
          ...postOptions(q),
          msaaEnabled: wantMsaa,
          smaaEnabled: wantSmaa,
          bloomEnabled: wantBloom,
          rcasEnabled: wantRcas,
          bloomStrength: params.bloomStrength,
          bloomThreshold: params.bloomThreshold,
          sharpness: params.rcasSharpness,
        });
      }
    } else if (this.device.webgl) {
      if ((!this.webglPost || this.webglPost.msaaEnabled !== wantMsaa) && this.postInitFailedKey !== layoutKey) {
        this.initWebGl2Bloom(q);
      }
    }

    const gpu = this.webGpuBloom;
    if (gpu) {
      gpu.bloomStrengthUniform.value = params.bloomStrength;
      gpu.bloomThresholdUniform.value = params.bloomThreshold;
      gpu.bloomRadiusUniform.value = LIVE_BLOOM_RADIUS;
      gpu.contrastUniform.value = params.contrast;
      gpu.saturationUniform.value = params.saturation;
      gpu.gammaUniform.value = params.gamma;
      gpu.temperatureUniform.value = params.temperature;
      gpu.tintUniform.value = params.tint;
      gpu.exposureUniform.value = params.exposure;
      gpu.sharpnessUniform.value = params.rcasSharpness;
    } else {
      this.webglPost?.setImaging(params);
    }
    this.lastDrawUsedPost = Boolean(this.webGpuBloom || this.webglPost);
    this.redraw();
    this.flushRetiredWebGpuPost();
  }

  /** A freeze-frame redraw reuses the last ISP values without committing new resources. */
  redraw(): void {
    if (this.lastDrawUsedPost) {
      if (this.webGpuBloom) {
        this.webGpuBloom.postProcessing.render();
        return;
      }
      if (this.webglPost) {
        this.webglPost.render();
        return;
      }
    }
    this.view.renderer.render(this.view.scene, this.view.mainCamera);
  }

  /** Retire old WebGPU post pipelines strictly 2 animation frames after the replacement draws. */
  private flushRetiredWebGpuPost(): void {
    if (!this.pendingRetiredWebGpu.size) return;
    const batch = Array.from(this.pendingRetiredWebGpu);
    this.pendingRetiredWebGpu.clear();
    for (const pipeline of batch) this.scheduledRetiredWebGpu.add(pipeline);

    const release = () => {
      for (const pipeline of batch) {
        if (!this.scheduledRetiredWebGpu.delete(pipeline)) continue;
        try {
          pipeline.disposeResources();
        } catch {
          // The device may already have been released.
        }
      }
    };

    if (typeof requestAnimationFrame !== 'function') {
      const timer = setTimeout(() => {
        this.retirementTimers.delete(timer);
        release();
      }, 34);
      this.retirementTimers.add(timer);
      return;
    }

    const frame = { id: 0 };
    this.retirementFrames.add(frame);
    frame.id = requestAnimationFrame(() => {
      if (this.disposed) return;
      frame.id = requestAnimationFrame(() => {
        this.retirementFrames.delete(frame);
        release();
      });
    });
  }

  private retirePostPipelines(): void {
    this.webGpuBloomSwapSeq++;
    this.postInitFailedKey = '';
    this.lastDrawUsedPost = false;
    if (this.webglPost) {
      this.webglPost.dispose();
      this.webglPost = null;
    }
    if (this.webGpuBloom) {
      this.pendingRetiredWebGpu.add(this.webGpuBloom);
      this.webGpuBloom = null;
    }
  }

  private activateWebGpuPost(pipeline: WebGpuPostSharpPipelineHandle): void {
    if (this.webGpuBloom) this.pendingRetiredWebGpu.add(this.webGpuBloom);
    this.webGpuBloom = pipeline;
    this.postInitFailedKey = '';
  }

  private async tryInitWebGpuBloom(params = postOptions(this.currentQuality())): Promise<void> {
    if (this.disposed || !this.device.isWebGpu) return;
    const { msaaEnabled, smaaEnabled } = params;
    const bloomEnabled = Boolean(params.bloomEnabled);
    const rcasEnabled = params.rcasEnabled !== false && params.sharpness > 1e-4;
    if (
      this.webGpuBloom &&
      this.webGpuBloom.msaaEnabled === msaaEnabled &&
      this.webGpuBloom.smaaEnabled === smaaEnabled &&
      (this.webGpuBloom.bloomEnabled ?? true) === bloomEnabled &&
      (this.webGpuBloom.rcasEnabled ?? true) === rcasEnabled &&
      !this.webGpuBloomInitPromise
    ) {
      return;
    }

    // Keep presenting the previous pipeline until the replacement can draw a graded frame.
    const swapSeq = ++this.webGpuBloomSwapSeq;
    const layoutKey = postLayoutKey(msaaEnabled, Boolean(smaaEnabled), bloomEnabled, rcasEnabled);
    let initTask: Promise<void> | null = null;
    initTask = (async () => {
      try {
        const pipeline = await createWebGpuPostSharpPipeline(
          this.view.renderer,
          this.view.scene,
          this.view.mainCamera,
          params,
        );
        if (this.disposed || swapSeq !== this.webGpuBloomSwapSeq) {
          pipeline.disposeResources();
          return;
        }
        this.activateWebGpuPost(pipeline);
      } catch (err) {
        if (swapSeq === this.webGpuBloomSwapSeq) this.postInitFailedKey = layoutKey;
        console.warn('[ThreeJsRenderBackend] WebGPU PostProcessing unavailable, using direct render:', err);
      } finally {
        if (this.webGpuBloomInitPromise === initTask) {
          this.webGpuBloomInitPromise = null;
        }
      }
    })();

    this.webGpuBloomInitPromise = initTask;
    await initTask;
  }

  private createWebGlPost(quality: RenderQualityConfig): WebGlPost {
    const ratio = this.size.pixelRatio(quality);
    return createWebGlPost(
      this.device.webgl!, this.view.scene, this.view.mainCamera, this.size.width * ratio, this.size.height * ratio,
      postOptions(quality),
    );
  }

  private initWebGl2Bloom(q = this.currentQuality()): void {
    if (this.disposed || !this.device.webgl) return;
    const opts = postOptions(q);
    const layoutKey = postLayoutKey(
      Boolean(opts.msaaEnabled), Boolean(opts.smaaEnabled), Boolean(opts.bloomEnabled), Boolean(opts.rcasEnabled),
    );
    try {
      const post = this.createWebGlPost(q);
      this.webglPost?.dispose();
      this.webglPost = post;
      this.postInitFailedKey = '';
    } catch (err) {
      this.postInitFailedKey = layoutKey;
      console.warn('[ThreeJsRenderBackend] WebGL2 EffectComposer unavailable:', err);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.staged?.cancel();
    if (typeof cancelAnimationFrame === 'function') {
      for (const frame of this.retirementFrames) cancelAnimationFrame(frame.id);
    }
    this.retirementFrames.clear();
    for (const timer of this.retirementTimers) clearTimeout(timer);
    this.retirementTimers.clear();
    this.webglPost?.dispose();
    this.webGpuBloom?.disposeResources();
    for (const retired of this.pendingRetiredWebGpu) retired.disposeResources();
    for (const retired of this.scheduledRetiredWebGpu) retired.disposeResources();
    this.pendingRetiredWebGpu.clear();
    this.scheduledRetiredWebGpu.clear();
    this.webglPost = null;
    this.webGpuBloom = null;
    this.webGpuBloomInitPromise = null;
    this.postInitFailedKey = '';
    this.lastDrawUsedPost = false;
    this.webGpuBloomSwapSeq++;
  }
}

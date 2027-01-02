import * as THREE from 'three';
import {
  DEFAULT_RENDER_QUALITY,
  type ArenaDecodeProgress,
  type CameraImagingPreset,
  type IIndustrialCameraSource,
  type IRenderBackend,
  type RenderBackendId,
  type RenderFrameState,
  type RenderQualityConfig,
  type RenderStats,
  type RobotModelProgress,
} from '@/contracts';
import { ArenaSceneManager, type ArenaAssetSource } from './ArenaSceneManager';
import { AssetModelLoader } from './AssetModelLoader';
import { FramePresentation } from './FramePresentation';
import { IndustrialCameraStreamer, type WebGpuOffscreenCaptureHandle } from './IndustrialCameraStreamer';
import { MonotonicFrameClock, normalizeRenderPropState } from './RenderFrameEncoder';
import type { RenderBackendFactoryOptions } from './RenderBackendRegistry';
import { RobotVisualRigManager } from './RobotVisualRig';
import { selectVenueLayers } from './scene/VenueLayers';
import { computeImagingExposure } from './three/CameraImaging';
import { FrameTelemetry } from './three/FrameTelemetry';
import { prewarmScene, type ScenePrewarmOptions } from './three/ScenePrewarm';
import { ScenePrewarmCache } from './three/ScenePrewarmCache';
import { ThreeDevice, type UnifiedRenderer } from './three/ThreeDevice';
import { shouldUsePostPipeline, ThreePostPipeline } from './three/ThreePostPipeline';
import { applyShadows, copyQuality, positionCamera, ViewportSize } from './three/ViewportSettings';

export { WEBGL_PEAK_BLOOM_HIGHPASS_FRAG, WEBGL_EMITTER_OUTPUT_FRAG } from './WebGlPostPipeline';
export { computeImagingExposure } from './three/CameraImaging';
export type { ScenePrewarmOptions } from './three/ScenePrewarm';
export { MAX_PROP_COMPILE_BATCH_NODES } from './three/ScenePrewarmCache';
export {
  DEFAULT_BLOOM_THRESHOLD, DEFAULT_BLOOM_STRENGTH, DEFAULT_BLOOM_RADIUS,
  computePeakBloomExcess, shouldUsePostPipeline,
} from './three/ThreePostPipeline';

export { normalizeRenderPropState } from './RenderFrameEncoder';

export interface ThreeJsRenderBackendOptions extends RenderBackendFactoryOptions {
  /** The viewport handles WebGPU fallback on a fresh canvas. */
  preferredBackend?: 'three-webgpu' | 'three-webgl2';
}

function arenaQualityKey(quality: RenderQualityConfig): string {
  return `${quality.preset}|${quality.planarReflections ? 1 : 0}`;
}

/** The only public entry to the Three.js viewport and its industrial camera. */
export class ThreeJsRenderBackend implements IRenderBackend {
  private readonly preferredBackend: 'three-webgpu' | 'three-webgl2';
  private readonly loader: AssetModelLoader;
  private readonly createRobotLoader: (profileId: string) => AssetModelLoader;
  private readonly arenaAssetSource?: ArenaAssetSource;
  private readonly bootAssetsReady?: Promise<void>;
  private readonly bootVenue?: () => string;
  private readonly device = new ThreeDevice(message => this.deviceLost(message));
  private readonly telemetry = new FrameTelemetry();
  private readonly presentation = new FramePresentation();
  private readonly size = new ViewportSize();
  private readonly prewarmCache = new ScenePrewarmCache();
  private readonly industrialStreamer = new IndustrialCameraStreamer();
  private readonly frameClock = new MonotonicFrameClock();
  private readonly mainCamera = new THREE.PerspectiveCamera(60, 16 / 9, 0.04, 240);

  private canvas: HTMLCanvasElement | null = null;
  private renderer: UnifiedRenderer | null = null;
  private scene: THREE.Scene | null = null;
  private arenaManager: ArenaSceneManager | null = null;
  private robotManager: RobotVisualRigManager | null = null;
  private post: ThreePostPipeline | null = null;
  private quality = copyQuality(DEFAULT_RENDER_QUALITY);
  private pendingArenaKey = '';
  private arenaLoadInFlight = false;
  private sceneEpoch = 0;
  private lastArenaQualityKey = '';
  private initialShadowMapBaked = false;
  private renderedInCurrentTick = false;
  private industrialOverwroteTrails = false;
  private lastMainImaging: CameraImagingPreset | null = null;
  private disposed = false;

  constructor(options: ThreeJsRenderBackendOptions = {}) {
    this.arenaAssetSource = options.arenaAssetSource;
    this.bootAssetsReady = options.bootAssetsReady;
    this.bootVenue = options.bootVenue;
    this.preferredBackend = options.preferredBackend ?? 'three-webgpu';
    this.loader = new AssetModelLoader(options);
    this.createRobotLoader = id => new AssetModelLoader({
      ...options, importedRobot: options.isImportedRobot?.(id),
    });
  }

  get id(): RenderBackendId { return this.preferredBackend; }
  private get webglRenderer(): THREE.WebGLRenderer | null { return this.device.webgl; }

  private readonly handleContextLost = (ev: Event) => {
    ev.preventDefault();
    this.deviceLost('WebGL2 context lost');
  };
  private readonly handleContextRestored = () => {
    // Do not reuse pre-loss postprocessing targets or report the old frame.
    this.deviceLost('WebGL2 context restored');
  };

  private deviceLost(message: string): void {
    if (!this.disposed) this.presentation.fail(new Error(message));
  }

  onDeviceLost(listener: (error: Error) => void): () => void {
    return this.presentation.watch(listener);
  }

  hasPresentedFrame(): boolean {
    if (this.disposed || !this.presentation.hasSubmission) return false;
    const ready = this.presentation.presented(this.webglRenderer?.getContext() as WebGL2RenderingContext | undefined);
    if (ready) this.device.ready();
    return ready;
  }

  private invalidateFrame(): void {
    if (!this.presentation.hasSubmission) return;
    this.presentation.reset(this.webglRenderer?.getContext() as WebGL2RenderingContext | undefined);
    this.renderedInCurrentTick = false;
  }

  async init(canvas: HTMLCanvasElement, quality: RenderQualityConfig): Promise<void> {
    if (this.disposed) return;
    this.canvas = canvas;
    this.quality = copyQuality(quality);
    this.size.measure(canvas);
    const renderer = this.preferredBackend === 'three-webgpu'
      ? await this.device.openWebGpu(canvas, () => this.quality)
      : this.device.openWebGl2(canvas, this.quality);
    if (this.disposed) return;
    if (!renderer) throw new Error('WebGPU unavailable');
    this.renderer = renderer;
    if (this.webglRenderer) this.telemetry.attach(this.webglRenderer);

    canvas.ownerDocument?.addEventListener('visibilitychange', this.telemetry.resetFrameClock);
    canvas.addEventListener('webglcontextlost', this.handleContextLost, false);
    canvas.addEventListener('webglcontextrestored', this.handleContextRestored, false);

    this.scene = new THREE.Scene();
    // The world origin is fixed. Re-composing it forces every descendant to
    // recompute its world matrix, including on the shadow and camera passes.
    this.scene.matrixAutoUpdate = false;
    this.arenaManager = new ArenaSceneManager(
      this.scene,
      this.loader,
      this.device.isWebGpu,
      this.device.anisotropy,
      this.arenaAssetSource,
    );
    this.robotManager = new RobotVisualRigManager(
      this.loader,
      this.scene,
      this.device.isWebGpu,
      this.device.anisotropy,
      this.createRobotLoader,
    );
    this.arenaManager.setEnvironmentListener((envMap) => {
      this.robotManager?.setEnvironment(envMap);
    });

    this.post = new ThreePostPipeline(
      { renderer, scene: this.scene, mainCamera: this.mainCamera },
      this.device, this.size, this.arenaManager, () => this.quality,
    );
    const pending = this.post.initialize();
    if (pending) await pending;
    if (this.disposed) return;

    this.applyQualityInternal();
    this.resize(this.size.width, this.size.height, this.size.dpr);
    // GPU initialization overlaps downloads. Bake the HDR once the boot bundle is complete.
    if (this.bootAssetsReady) await this.bootAssetsReady;
    if (!this.disposed) this.arenaManager.initEnvironment(this.device.pmrem, this.bootVenue?.());
  }

  async loadArena(arenaId: string, venueId: string, onDecode?: ArenaDecodeProgress): Promise<void> {
    if (this.disposed || !this.arenaManager) return;
    const epoch = ++this.sceneEpoch;
    this.invalidateFrame();
    this.pendingArenaKey = `${arenaId}|${venueId}`;
    this.arenaLoadInFlight = true;
    try {
      await this.arenaManager.loadArena(arenaId, venueId, onDecode);
      if (this.disposed || epoch !== this.sceneEpoch) return;
      this.lastArenaQualityKey = '';
      this.frameClock.reset();
      this.applyQualityInternal();
    } finally {
      if (epoch === this.sceneEpoch) this.arenaLoadInFlight = false;
    }
  }

  async prewarmSceneAsync(options: ScenePrewarmOptions = {}): Promise<void> {
    if (this.disposed || this.presentation.lost || this.arenaLoadInFlight || !this.renderer || !this.scene) return;
    const epoch = ++this.sceneEpoch;
    await prewarmScene({
      renderer: this.renderer, scene: this.scene, mainCamera: this.mainCamera,
      arena: this.arenaManager, robots: this.robotManager, isWebGpu: this.device.isWebGpu,
      post: this.post, size: this.size, quality: () => this.quality, cache: this.prewarmCache,
      stale: () => this.disposed || this.presentation.lost || epoch !== this.sceneEpoch,
    }, options);
  }

  async ensureRobotModel(profileId: string, onProgress?: RobotModelProgress): Promise<void> {
    if (this.disposed || !this.robotManager) return;
    await this.robotManager.ensureRobotModel(profileId, onProgress);
  }

  invalidateRobotModel(profileId: string): void {
    this.prewarmCache.invalidateRobots();
    this.robotManager?.invalidateRobotModel(profileId);
  }

  prepareQuality(quality: RenderQualityConfig, signal: AbortSignal): Promise<void> {
    return this.post?.prepareQuality(quality, signal) ?? Promise.resolve();
  }

  setQuality(quality: RenderQualityConfig): void {
    if (this.disposed) return;
    const postModeChanged = shouldUsePostPipeline(this.quality) !== shouldUsePostPipeline(quality);
    const bloomChanged = Boolean(this.quality.bloom) !== Boolean(quality.bloom);
    const flagsChanged =
      this.quality.msaa !== quality.msaa ||
      this.quality.preset !== quality.preset ||
      postModeChanged ||
      bloomChanged;
    const staged = this.post?.commit();
    this.quality = copyQuality(quality);
    if (postModeChanged) this.prewarmCache.reset();
    this.applyQualityInternal();
    if (!staged && flagsChanged) this.post?.refresh(quality);
    this.resize(this.size.width, this.size.height, this.size.dpr);
  }

  private applyQualityInternal(): void {
    if (!this.renderer) return;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    const q = this.quality;
    this.applyExposure(q, q.previewAimbotCamera ? q.aimbotImaging : q.mainImaging, Boolean(q.previewAimbotCamera));
    this.applyArenaQuality();
  }

  private applyExposure(q: RenderQualityConfig, imaging: CameraImagingPreset, preview: boolean): number {
    const exposure = computeImagingExposure(imaging);
    if (this.renderer) {
      this.renderer.toneMapping = shouldUsePostPipeline(q, imaging, preview)
        ? THREE.ACESFilmicToneMapping : THREE.CustomToneMapping;
      this.renderer.toneMappingExposure = exposure;
    }
    if (this.canvas?.style && this.canvas.style.filter !== 'none') this.canvas.style.filter = 'none';
    return exposure;
  }

  private applyArenaQuality(): void {
    const key = arenaQualityKey(this.quality);
    if (this.arenaManager && key !== this.lastArenaQualityKey) {
      this.lastArenaQualityKey = key;
      // Keep castShadow stable and adjust shadow intensity without recompiling material programs.
      this.arenaManager.applyQuality({ ...this.quality, shadows: true });
    }
    if (this.scene && this.renderer) {
      applyShadows(this.scene, this.renderer, !!this.webglRenderer, this.quality.shadows, this.initialShadowMapBaked);
    }
  }

  resize(width: number, height: number, dpr: number): void {
    const changed = this.size.resize(width, height, dpr, this.quality, this.renderer, this.mainCamera, this.post?.gl);
    if (changed) this.invalidateFrame();
  }

  render(frame: RenderFrameState): void {
    if (this.disposed || this.presentation.lost || !this.renderer || !this.scene || !this.post) return;
    if (this.arenaLoadInFlight) return;
    if (frame.arenaId && `${frame.arenaId}|${frame.venueId}` !== this.pendingArenaKey) {
      void this.loadArena(frame.arenaId, frame.venueId);
      return;
    }
    // A queue fence for an offscreen pass cannot confirm a visible image.
    if (this.renderer.getRenderTarget?.()) {
      this.invalidateFrame();
      return;
    }
    const dpr = this.size.changedDpr();
    if (dpr !== null) this.resize(this.size.width, this.size.height, dpr);

    const perfStart = this.telemetry.beginFrame(this.canvas);
    const q = frame.quality ?? this.quality;
    if (this.arenaManager && arenaQualityKey(q) !== this.lastArenaQualityKey) {
      this.quality = copyQuality(q);
      this.applyArenaQuality();
    } else if (this.quality.shadows !== q.shadows) {
      this.quality.shadows = q.shadows;
      this.applyArenaQuality();
    }
    const previewAimbot = Boolean(q.previewAimbotCamera && frame.industrialCamera);
    const activeImaging = previewAimbot ? q.aimbotImaging : q.mainImaging;
    const industrialView = previewAimbot || activeImaging.ispProfile === 'hikvision-low-exp';
    const exposure = this.applyExposure(q, activeImaging, previewAimbot);
    this.lastMainImaging = activeImaging;
    this.industrialOverwroteTrails = false;

    const activeCamPose = previewAimbot && frame.industrialCamera ? frame.industrialCamera : frame.mainCamera;
    const arenaCenter = this.arenaManager?.getArenaCenterXZ() ?? { x: 0, z: 0 };
    positionCamera(activeCamPose, this.mainCamera, previewAimbot ? undefined : frame.cameraMode, arenaCenter.x, arenaCenter.z);

    this.telemetry.beginWork();
    try {
      const effectiveProps = normalizeRenderPropState(frame);
      const safeTimestampMs = this.frameClock.normalize(frame.timestampMs);
      this.arenaManager?.updateFrame(
        this.mainCamera.position,
        effectiveProps,
        frame.projectiles,
        safeTimestampMs,
        this.mainCamera.far,
        activeImaging,
        this.mainCamera,
      );

      this.robotManager?.syncRobots(
        frame.robots,
        safeTimestampMs,
        q.showOverheadHealthBars,
        frame.cameraMode,
        previewAimbot,
        frame.viewedRobotId,
      );
      this.arenaManager?.setIndustrialView(industrialView);
      this.post.draw(q, activeImaging, exposure, previewAimbot);
    } finally {
      this.telemetry.endWork();
    }

    if (!this.presentation.hasSubmission) {
      this.presentation.submitted(
        this.webglRenderer?.getContext() as WebGL2RenderingContext | undefined,
        this.device.queue,
      );
    }
    this.initialShadowMapBaked = true;
    this.renderedInCurrentTick = true;
    this.arenaManager?.notifyFrameRendered();
    queueMicrotask(() => {
      this.renderedInCurrentTick = false;
    });
    this.telemetry.recordDraw(this.renderer);

    // Secondary offscreen industrial camera capture & compressed stream (MJPEG / WebCodecs H.264)
    if (frame.industrialCamera && this.industrialStreamer.getConfig().enabled) {
      const cameraRobotId = frame.viewedRobotId ?? frame.robots.find(r => r.isLocalPlayer)?.robotId ?? null;
      const effectiveAimbotImaging: CameraImagingPreset =
        Number.isFinite(q.aimbotImaging.exposureMs) || !Number.isFinite(q.aimbotExposureMs)
          ? q.aimbotImaging
          : { ...q.aimbotImaging, exposureMs: q.aimbotExposureMs };

      const webGpuHandle: WebGpuOffscreenCaptureHandle | null =
        this.device.isWebGpu && this.canvas && this.renderer
          ? {
              canvas: this.canvas,
              renderer: this.renderer,
              isPreviewingAimbot: previewAimbot,
              modules: this.device.webGpuModules,
            }
          : null;

      try {
        this.industrialOverwroteTrails = this.industrialStreamer.captureIfDue(
          this.scene,
          frame.industrialCamera,
          effectiveAimbotImaging,
          this.webglRenderer,
          perfStart,
          webGpuHandle,
          cameraRobotId,
          this.arenaManager?.getProjectileRenderer(),
          camera => {
            selectVenueLayers(camera, undefined, arenaCenter.x, arenaCenter.z);
            this.arenaManager?.setIndustrialView(true);
          },
          q.msaa ? 4 : 0,
        );
      } finally {
        this.arenaManager?.setIndustrialView(industrialView);
      }
    }
  }

  /** WebGL clears its drawing buffer after presentation. Redraw only when leaving the original draw tick. */
  private snapshotCanvas(): HTMLCanvasElement | null {
    if (!this.canvas || !this.post || this.renderer?.getRenderTarget?.()) return null;
    if (this.canvas.width <= 0 || this.canvas.height <= 0) return null;
    try {
      if (!this.hasPresentedFrame()) return null;
      if (!this.renderedInCurrentTick) {
        if (this.industrialOverwroteTrails && this.lastMainImaging) {
          this.arenaManager?.getProjectileRenderer().exposeTrails(
            this.mainCamera.position,
            this.lastMainImaging,
            this.mainCamera,
            this.lastMainImaging.ispProfile !== 'hikvision-low-exp',
          );
          this.industrialOverwroteTrails = false;
        }
        this.post.redraw();
      }
      return this.canvas;
    } catch {
      return null;
    }
  }

  drawLastFrameToCanvas(target: HTMLCanvasElement): boolean {
    const canvas = this.snapshotCanvas();
    if (!canvas) return false;
    try {
      if (target.width !== canvas.width || target.height !== canvas.height) {
        target.width = canvas.width;
        target.height = canvas.height;
      }
      const ctx = target.getContext('2d');
      if (!ctx) return false;
      ctx.drawImage(canvas, 0, 0, target.width, target.height);
      return true;
    } catch {
      return false;
    }
  }

  captureFreezeFrameDataUrl(
    mimeType: 'image/jpeg' | 'image/png' = 'image/jpeg',
    quality = 0.92,
  ): string | null {
    const canvas = this.snapshotCanvas();
    if (!canvas) return null;
    try {
      return canvas.toDataURL(mimeType, quality);
    } catch {
      return null;
    }
  }

  getIndustrialCameraSource(): IIndustrialCameraSource | null {
    return this.industrialStreamer;
  }

  getStats(): RenderStats {
    return this.telemetry.stats(this.id, this.device, this.arenaManager?.getActiveArenaId() ?? '');
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.presentation.reset(this.webglRenderer?.getContext() as WebGL2RenderingContext | undefined);
    if (this.canvas) {
      this.canvas.ownerDocument?.removeEventListener('visibilitychange', this.telemetry.resetFrameClock);
      this.canvas.removeEventListener('webglcontextlost', this.handleContextLost, false);
      this.canvas.removeEventListener('webglcontextrestored', this.handleContextRestored, false);
      if (this.canvas.style) {
        this.canvas.style.filter = 'none';
      }
      this.canvas = null;
    }
    this.telemetry.dispose();
    this.industrialStreamer.dispose();
    this.post?.dispose();
    this.robotManager?.dispose();
    this.arenaManager?.dispose();
    this.device.dispose();
    this.loader.dispose();
    this.prewarmCache.reset();
    this.frameClock.reset();
    this.renderedInCurrentTick = false;
    this.robotManager = null;
    this.arenaManager = null;
    this.post = null;
    this.renderer = null;
    this.scene = null;
  }
}

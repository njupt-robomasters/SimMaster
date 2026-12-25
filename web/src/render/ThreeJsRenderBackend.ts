import * as THREE from 'three';
import {
  DEFAULT_RENDER_QUALITY,
  type CameraImagingPreset,
  type GpuPreference,
  type IIndustrialCameraSource,
  type IRenderBackend,
  type RenderBackendId,
  type RenderFrameState,
  type RenderQualityConfig,
  type RenderStats,
} from '@/contracts';
import { ArenaSceneManager } from './ArenaSceneManager';
import { AssetModelLoader, type AssetUrlResolver } from './AssetModelLoader';
import { mujocoCameraToThree } from './CoordinateTransform';
import { IndustrialCameraStreamer } from './IndustrialCameraStreamer';
import { RobotVisualRigManager } from './RobotVisualRig';

export interface ThreeJsRenderBackendOptions {
  /** Preferred Three.js backend ('three-webgpu' attempts WebGPU first with automatic WebGL2 fallback). */
  preferredBackend?: 'three-webgpu' | 'three-webgl2';
  /** Base URL for standalone asset fetches when no assetUrlResolver is supplied (default: './assets'). */
  assetBaseUrl?: string;
  /** Optional CacheStorage AssetManager URL resolver hook. */
  assetUrlResolver?: AssetUrlResolver;
}

interface UnifiedRenderer {
  domElement: HTMLCanvasElement;
  toneMapping: THREE.ToneMapping;
  toneMappingExposure: number;
  outputColorSpace: string;
  shadowMap: { enabled: boolean; type: THREE.ShadowMapType | null };
  info?: { render?: { calls?: number; triangles?: number } };
  setPixelRatio(value: number): void;
  setSize(width: number, height: number, updateStyle?: boolean): void;
  render(scene: THREE.Scene, camera: THREE.Camera): unknown;
  dispose(): void;
}

interface GpuAdapterWithInfo {
  info?: {
    description?: string;
    device?: string;
    vendor?: string;
    architecture?: string;
  };
}

function mapGpuPreference(pref: GpuPreference): WebGLPowerPreference {
  if (pref === 'high-performance') return 'high-performance';
  if (pref === 'low-power') return 'low-power';
  return 'default';
}

function buildCanvasIspFilter(imaging: CameraImagingPreset): string {
  const parts: string[] = [];
  const contrast = Number.isFinite(imaging.contrast) ? imaging.contrast : 1.0;
  const saturation = Number.isFinite(imaging.saturation) ? imaging.saturation : 1.0;
  const gamma = Number.isFinite(imaging.gamma) ? imaging.gamma : 1.0;

  if (Math.abs(contrast - 1.0) > 0.01) {
    parts.push(`contrast(${contrast.toFixed(3)})`);
  }
  if (Math.abs(saturation - 1.0) > 0.01) {
    parts.push(`saturate(${saturation.toFixed(3)})`);
  }
  if (Math.abs(gamma - 1.0) > 0.01) {
    // Lightweight brightness compensation approximating display gamma tweak
    const brightness = Math.pow(0.5, gamma - 1.0);
    parts.push(`brightness(${THREE.MathUtils.clamp(brightness, 0.4, 2.2).toFixed(3)})`);
  }
  if (imaging.ispProfile === 'fpv-link') {
    parts.push('contrast(1.08)', 'saturate(0.92)');
  } else if (imaging.ispProfile === 'hikvision-low-exp') {
    parts.push('contrast(1.06)');
  }
  return parts.length > 0 ? parts.join(' ') : 'none';
}

function detectWebGlGpuName(renderer: THREE.WebGLRenderer): string {
  try {
    const gl = renderer.getContext();
    const debugExt = gl.getExtension('WEBGL_debug_renderer_info');
    if (debugExt) {
      const unmasked = gl.getParameter(debugExt.UNMASKED_RENDERER_WEBGL);
      if (typeof unmasked === 'string' && unmasked.trim().length > 0) {
        return unmasked.trim();
      }
    }
    const fallback = gl.getParameter(gl.RENDERER);
    if (typeof fallback === 'string' && fallback.trim().length > 0) {
      return fallback.trim();
    }
  } catch {
    // ignore WebGL parameter query failures
  }
  return 'WebGL2 GPU';
}

/**
 * Default deterministic PBR Three.js render backend (`IRenderBackend`).
 * Attempts `WebGPURenderer` when `navigator.gpu` is available and preferred,
 * transparently falling back to `THREE.WebGLRenderer` (WebGL2) otherwise.
 */
export class ThreeJsRenderBackend implements IRenderBackend {
  private _id: RenderBackendId;
  private readonly preferredBackend: 'three-webgpu' | 'three-webgl2';
  private readonly loader: AssetModelLoader;

  private canvas: HTMLCanvasElement | null = null;
  private renderer: UnifiedRenderer | null = null;
  private webglRenderer: THREE.WebGLRenderer | null = null;
  private pmremGenerator: {
    fromScene(scene: THREE.Scene, sigma?: number): { texture: THREE.Texture; dispose(): void };
    fromEquirectangular(tex: THREE.Texture): { texture: THREE.Texture; dispose(): void };
    dispose(): void;
  } | null = null;

  private scene: THREE.Scene | null = null;
  private mainCamera = new THREE.PerspectiveCamera(60, 16 / 9, 0.04, 240);
  private arenaManager: ArenaSceneManager | null = null;
  private robotManager: RobotVisualRigManager | null = null;
  private industrialStreamer = new IndustrialCameraStreamer();

  private quality: RenderQualityConfig = { ...DEFAULT_RENDER_QUALITY };
  private isWebGpuActive = false;
  private backendBadge = 'Three.js · WebGL2';
  private gpuName = 'Unknown GPU';
  private viewportWidth = 1280;
  private viewportHeight = 720;
  private viewportDpr = 1;
  private appliedCanvasFilter = '';

  private contextLost = false;
  private disposed = false;

  // Frame telemetry
  private lastRenderPerfMs = 0;
  private smoothedFrameMs = 16.67;
  private smoothedFps = 60;
  private lastDrawCalls = 0;
  private lastTriangles = 0;
  private pendingArenaKey = '';

  private readonly handleContextLost = (ev: Event) => {
    ev.preventDefault();
    this.contextLost = true;
  };
  private readonly handleContextRestored = () => {
    this.contextLost = false;
  };

  constructor(options: ThreeJsRenderBackendOptions = {}) {
    this.preferredBackend = options.preferredBackend ?? 'three-webgpu';
    this._id = this.preferredBackend;
    this.loader = new AssetModelLoader({
      assetBaseUrl: options.assetBaseUrl,
      assetUrlResolver: options.assetUrlResolver,
    });
  }

  get id(): RenderBackendId {
    return this._id;
  }

  async init(canvas: HTMLCanvasElement, quality: RenderQualityConfig): Promise<void> {
    this.canvas = canvas;
    this.quality = {
      ...quality,
      mainImaging: { ...quality.mainImaging },
      aimbotImaging: { ...quality.aimbotImaging },
    };

    const rect = typeof canvas.getBoundingClientRect === 'function' ? canvas.getBoundingClientRect() : null;
    this.viewportWidth = Math.max(1, Math.round(rect?.width || canvas.width || 1280));
    this.viewportHeight = Math.max(1, Math.round(rect?.height || canvas.height || 720));
    this.viewportDpr = typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1;

    const powerPref = mapGpuPreference(this.quality.gpuPreference);
    const initializedWebGpu =
      this.preferredBackend === 'three-webgpu'
        ? await this.tryInitWebGpu(canvas, powerPref)
        : false;

    if (!initializedWebGpu) {
      this.initWebGl2(canvas, powerPref);
    }

    canvas.addEventListener('webglcontextlost', this.handleContextLost, false);
    canvas.addEventListener('webglcontextrestored', this.handleContextRestored, false);

    this.scene = new THREE.Scene();
    this.arenaManager = new ArenaSceneManager(this.scene, this.loader, this.isWebGpuActive);
    this.robotManager = new RobotVisualRigManager(this.loader, this.scene);

    this.arenaManager.initEnvironment(this.pmremGenerator, 'venues/default_studio/env.hdr');
    this.applyQualityInternal();
    this.resize(this.viewportWidth, this.viewportHeight, this.viewportDpr);
  }

  private async tryInitWebGpu(
    canvas: HTMLCanvasElement,
    powerPref: WebGLPowerPreference,
  ): Promise<boolean> {
    if (typeof navigator === 'undefined' || !('gpu' in navigator) || !navigator.gpu) {
      return false;
    }

    try {
      const gpuPower: GPUPowerPreference | undefined =
        powerPref === 'default' ? undefined : powerPref;
      const adapter = (await navigator.gpu.requestAdapter(
        gpuPower ? { powerPreference: gpuPower } : undefined,
      )) as GpuAdapterWithInfo | null;
      if (!adapter) {
        return false;
      }

      const info = adapter.info;
      const detectedName =
        info?.description ||
        [info?.vendor, info?.architecture, info?.device].filter(Boolean).join(' ') ||
        'WebGPU Adapter';

      const webgpuMod = await import('three/webgpu');
      const webgpuRenderer = new webgpuMod.WebGPURenderer({
        canvas,
        antialias: this.quality.msaa,
        powerPreference: gpuPower,
      });

      await webgpuRenderer.init();

      webgpuRenderer.outputColorSpace = THREE.SRGBColorSpace;
      webgpuRenderer.toneMapping = THREE.AgXToneMapping;
      webgpuRenderer.toneMappingExposure = Math.pow(2, this.quality.mainImaging.exposureEv);
      webgpuRenderer.shadowMap.enabled = this.quality.shadows;
      webgpuRenderer.shadowMap.type = THREE.PCFSoftShadowMap;

      this.renderer = webgpuRenderer as unknown as UnifiedRenderer;
      this.webglRenderer = null;
      this.isWebGpuActive = true;
      this._id = 'three-webgpu';
      this.backendBadge = 'Three.js · WebGPU';
      this.gpuName = detectedName;

      // Instantiate WebGPU-compatible PMREMGenerator from three/webgpu module
      const WebGpuPmremCtor = (webgpuMod as unknown as {
        PMREMGenerator?: new (r: unknown) => {
          fromScene(scene: THREE.Scene, sigma?: number): { texture: THREE.Texture; dispose(): void };
          fromEquirectangular(tex: THREE.Texture): { texture: THREE.Texture; dispose(): void };
          dispose(): void;
        };
      }).PMREMGenerator;
      if (WebGpuPmremCtor) {
        this.pmremGenerator = new WebGpuPmremCtor(webgpuRenderer);
      }
      return true;
    } catch (err) {
      console.warn('[ThreeJsRenderBackend] WebGPU unavailable, falling back to WebGL2:', err);
      return false;
    }
  }

  private initWebGl2(canvas: HTMLCanvasElement, powerPref: WebGLPowerPreference): void {
    const glRenderer = new THREE.WebGLRenderer({
      canvas,
      antialias: this.quality.msaa,
      powerPreference: powerPref,
      alpha: false,
      stencil: false,
      preserveDrawingBuffer: false,
    });

    glRenderer.outputColorSpace = THREE.SRGBColorSpace;
    glRenderer.toneMapping = THREE.AgXToneMapping;
    glRenderer.toneMappingExposure = Math.pow(2, this.quality.mainImaging.exposureEv);
    glRenderer.shadowMap.enabled = this.quality.shadows;
    glRenderer.shadowMap.type = THREE.PCFSoftShadowMap;

    this.webglRenderer = glRenderer;
    this.renderer = glRenderer as unknown as UnifiedRenderer;
    this.isWebGpuActive = false;
    this._id = 'three-webgl2';
    this.backendBadge = 'Three.js · WebGL2';
    this.gpuName = detectWebGlGpuName(glRenderer);

    this.pmremGenerator = new THREE.PMREMGenerator(glRenderer);
  }

  async loadArena(arenaId: string, venueId: string): Promise<void> {
    if (!this.arenaManager) return;
    this.pendingArenaKey = `${arenaId}|${venueId}`;
    await this.arenaManager.loadArena(arenaId, venueId);
    this.arenaManager.applyQuality(this.quality);
  }

  async ensureRobotModel(profileId: string): Promise<void> {
    if (!this.robotManager) return;
    await this.robotManager.ensureRobotModel(profileId);
  }

  setQuality(quality: RenderQualityConfig): void {
    const prevScale = this.quality.renderScale;
    this.quality = {
      ...quality,
      mainImaging: { ...quality.mainImaging },
      aimbotImaging: { ...quality.aimbotImaging },
    };
    this.applyQualityInternal();
    if (Math.abs(prevScale - this.quality.renderScale) > 1e-3) {
      this.resize(this.viewportWidth, this.viewportHeight, this.viewportDpr);
    }
  }

  private applyQualityInternal(): void {
    if (this.renderer) {
      this.renderer.shadowMap.enabled = this.quality.shadows;
      this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
      const activeImaging = this.quality.previewAimbotCamera
        ? this.quality.aimbotImaging
        : this.quality.mainImaging;
      this.renderer.toneMappingExposure = Math.pow(2, activeImaging.exposureEv);
      this.applyCanvasFilter(activeImaging);
    }
    this.arenaManager?.applyQuality(this.quality);
  }

  private applyCanvasFilter(imaging: CameraImagingPreset): void {
    if (!this.canvas) return;
    const filter = buildCanvasIspFilter(imaging);
    if (filter !== this.appliedCanvasFilter) {
      this.canvas.style.filter = filter;
      this.appliedCanvasFilter = filter;
    }
  }

  resize(width: number, height: number, dpr: number): void {
    this.viewportWidth = Math.max(1, Math.round(width));
    this.viewportHeight = Math.max(1, Math.round(height));
    this.viewportDpr = Math.max(0.5, Math.min(3, dpr || 1));

    const effectiveScale = THREE.MathUtils.clamp(this.quality.renderScale || 1.0, 0.5, 1.5);
    const effectiveRatio = Math.min(2.5, this.viewportDpr * effectiveScale);

    this.mainCamera.aspect = this.viewportWidth / this.viewportHeight;
    this.mainCamera.updateProjectionMatrix();

    if (this.renderer) {
      this.renderer.setPixelRatio(effectiveRatio);
      this.renderer.setSize(this.viewportWidth, this.viewportHeight, false);
    }
  }

  render(frame: RenderFrameState): void {
    if (this.disposed || this.contextLost || !this.renderer || !this.scene) return;

    const perfStart = performance.now();
    if (this.lastRenderPerfMs > 0) {
      const dt = Math.max(0.1, perfStart - this.lastRenderPerfMs);
      this.smoothedFrameMs = this.smoothedFrameMs * 0.9 + dt * 0.1;
      const instFps = 1000 / Math.max(1, this.smoothedFrameMs);
      this.smoothedFps = this.smoothedFps * 0.85 + instFps * 0.15;
    }
    this.lastRenderPerfMs = perfStart;

    // Synchronize frame quality & independent main vs aimbot imaging presets
    const q = frame.quality ?? this.quality;
    const activeImaging = q.previewAimbotCamera ? q.aimbotImaging : q.mainImaging;
    this.renderer.toneMappingExposure = Math.pow(2, activeImaging.exposureEv);
    this.applyCanvasFilter(activeImaging);

    // Trigger lazy arena/venue switch if frame requests a new arena
    const desiredArenaKey = `${frame.arenaId}|${frame.venueId}`;
    if (frame.arenaId && desiredArenaKey !== this.pendingArenaKey) {
      this.pendingArenaKey = desiredArenaKey;
      void this.loadArena(frame.arenaId, frame.venueId);
    }

    // Choose active viewport camera (1-click preview switches seamlessly to industrial aimbot camera)
    const previewAimbot = Boolean(q.previewAimbotCamera && frame.industrialCamera);
    const activeCamPose = previewAimbot && frame.industrialCamera ? frame.industrialCamera : frame.mainCamera;
    mujocoCameraToThree(activeCamPose, this.mainCamera);

    // Update arena props, infinite lab grid, and instanced projectiles
    this.arenaManager?.updateFrame(
      this.mainCamera.position,
      frame.props,
      frame.projectiles,
      frame.timestampMs,
    );

    // Update robots (world poses, joints, LI01 9-state LEDs, stickers, overhead HP bars, hot-swap placeholders)
    this.robotManager?.syncRobots(
      frame.robots,
      frame.timestampMs,
      q.showOverheadHealthBars,
      frame.cameraMode,
      previewAimbot,
    );

    // Main viewport render
    this.renderer.render(this.scene, this.mainCamera);

    const renderInfo = this.renderer.info?.render;
    if (renderInfo) {
      this.lastDrawCalls = renderInfo.calls ?? this.lastDrawCalls;
      this.lastTriangles = renderInfo.triangles ?? this.lastTriangles;
    }

    // Secondary offscreen industrial camera capture & compressed stream (MJPEG / WebCodecs H.264)
    if (frame.industrialCamera) {
      this.industrialStreamer.captureIfDue(
        this.scene,
        frame.industrialCamera,
        q.aimbotImaging,
        this.webglRenderer,
        perfStart,
      );
    }
  }

  getIndustrialCameraSource(): IIndustrialCameraSource | null {
    return this.industrialStreamer;
  }

  getStats(): RenderStats {
    return {
      backendId: this._id,
      backendBadge: this.backendBadge,
      gpuName: this.gpuName,
      fps: Math.round(this.smoothedFps * 10) / 10,
      frameTimeMs: Math.round(this.smoothedFrameMs * 100) / 100,
      drawCalls: this.lastDrawCalls,
      triangles: this.lastTriangles,
      activeArenaId: this.arenaManager?.getActiveArenaId() ?? '',
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    if (this.canvas) {
      this.canvas.removeEventListener('webglcontextlost', this.handleContextLost, false);
      this.canvas.removeEventListener('webglcontextrestored', this.handleContextRestored, false);
      this.canvas.style.filter = 'none';
    }

    this.industrialStreamer.dispose();
    this.robotManager?.dispose();
    this.arenaManager?.dispose();
    this.pmremGenerator?.dispose();
    this.renderer?.dispose();
    this.loader.dispose();

    this.robotManager = null;
    this.arenaManager = null;
    this.pmremGenerator = null;
    this.renderer = null;
    this.webglRenderer = null;
    this.scene = null;
    this.canvas = null;
  }
}

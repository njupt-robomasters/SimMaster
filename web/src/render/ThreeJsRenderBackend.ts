import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import {
  DEFAULT_RENDER_QUALITY,
  type CameraImagingPreset,
  type GpuPreference,
  type IIndustrialCameraSource,
  type IRenderBackend,
  type RenderBackendId,
  type RenderFrameState,
  type RenderPropState,
  type RenderQualityConfig,
  type RenderStats,
} from '@/contracts';
import { ArenaSceneManager } from './ArenaSceneManager';
import { AssetModelLoader, type AssetUrlResolver } from './AssetModelLoader';
import { mujocoCameraToThree } from './CoordinateTransform';
import {
  IndustrialCameraStreamer,
  type WebGpuOffscreenCaptureHandle,
} from './IndustrialCameraStreamer';
import { RobotVisualRigManager } from './RobotVisualRig';
import {
  createWebGpuPostSharpPipeline,
  type WebGpuPostSharpPipelineHandle,
} from './WebGpuNodeMaterials';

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
  info?: { render?: { calls?: number; drawCalls?: number; triangles?: number } };
  getRenderTarget?: () => THREE.RenderTarget | null;
  setRenderTarget?: (target: THREE.RenderTarget | null) => void;
  readRenderTargetPixelsAsync?: (
    renderTarget: THREE.RenderTarget,
    x: number,
    y: number,
    width: number,
    height: number,
  ) => Promise<ArrayBufferView>;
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

const DEFAULT_BLOOM_THRESHOLD = 2.8;
const DEFAULT_BLOOM_STRENGTH = 0.08;
const DEFAULT_BLOOM_RADIUS = 0.16;
const DEFAULT_RCAS_SHARPNESS = 0.26;

/**
 * Normalize prop state for idle Main Menu OrbitMenu frames so the Energy Mechanism stays
 * completely dark & steady (zero spurious flashing blades) matching native `01-native-main-menu.png`
 * and real RMUC pre-match arenas, while leaving live arena & Props Console activations untouched.
 */
export function normalizeRenderPropState(frame: RenderFrameState): RenderPropState {
  const isMenuOrbitIdle =
    frame.robots.length === 0 &&
    frame.projectiles.length === 0 &&
    !frame.industrialCamera &&
    frame.cameraMode === 3 &&
    Math.abs((frame.mainCamera?.fovDeg ?? 0) - 68) < 0.01;
  if (!isMenuOrbitIdle) {
    return frame.props;
  }
  return {
    ...frame.props,
    powerRuneTeam: 'none',
    powerRuneLitMask: 0,
    powerRuneLockedMask: 0,
  };
}

const WEBGL_RCAS_SHADER = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uInvSize: { value: new THREE.Vector2(1 / 1280, 1 / 720) },
    uSharpness: { value: DEFAULT_RCAS_SHARPNESS },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform vec2 uInvSize;
    uniform float uSharpness;
    varying vec2 vUv;

    float rcasLuma(vec3 c) { return 0.5 * c.g + 0.25 * (c.r + c.b); }

    void main() {
      vec4 eSample = texture2D(tDiffuse, vUv);
      vec3 e = eSample.rgb;
      vec3 b = texture2D(tDiffuse, clamp(vUv - vec2(0.0, uInvSize.y), 0.0, 1.0)).rgb;
      vec3 d = texture2D(tDiffuse, clamp(vUv - vec2(uInvSize.x, 0.0), 0.0, 1.0)).rgb;
      vec3 f = texture2D(tDiffuse, clamp(vUv + vec2(uInvSize.x, 0.0), 0.0, 1.0)).rgb;
      vec3 h = texture2D(tDiffuse, clamp(vUv + vec2(0.0, uInvSize.y), 0.0, 1.0)).rgb;

      float bL = rcasLuma(b), dL = rcasLuma(d), eL = rcasLuma(e), fL = rcasLuma(f), hL = rcasLuma(h);
      float nz = 0.25 * (bL + dL + fL + hL) - eL;
      float rangeL = max(max(max(bL, dL), max(fL, hL)), eL) - min(min(min(bL, dL), min(fL, hL)), eL);
      nz = 1.0 - 0.5 * clamp(abs(nz) / max(rangeL, 1e-4), 0.0, 1.0);

      vec3 mn4 = min(min(b, d), min(f, h));
      vec3 mx4 = max(max(b, d), max(f, h));
      vec3 hitMin = min(mn4, e) / max(4.0 * mx4, vec3(1e-5));
      vec3 hitMax = (1.0 - max(mx4, e)) / min(4.0 * mn4 - 4.0, vec3(-1e-5));
      vec3 lobe3 = max(-hitMin, hitMax);
      float lobe = clamp(max(lobe3.r, max(lobe3.g, lobe3.b)), -0.1875, 0.0) * uSharpness * nz;
      vec3 outCol = clamp((lobe * (b + d + f + h) + e) / (4.0 * lobe + 1.0), 0.0, 1.0);
      gl_FragColor = vec4(outCol, eSample.a);
    }
  `,
};

function mapGpuPreference(pref: GpuPreference): WebGLPowerPreference {
  if (pref === 'high-performance') return 'high-performance';
  if (pref === 'low-power') return 'low-power';
  return 'default';
}

/**
 * Only apply tiny explicit user contrast/saturation tweaks when outside neutral range;
 * NEVER apply mismatched fake CSS exposure/ISP filters on top of Hikvision aimbot preview
 * (true exposure & ACES tone mapping run directly in HDR GPU shader space).
 */
function buildCanvasIspFilter(imaging: CameraImagingPreset, previewAimbot: boolean): string {
  const parts: string[] = [];
  const contrast = Number.isFinite(imaging.contrast) ? imaging.contrast : 1.0;
  const saturation = Number.isFinite(imaging.saturation) ? imaging.saturation : 1.0;
  const gamma = Number.isFinite(imaging.gamma) ? imaging.gamma : 1.0;

  if (Math.abs(contrast - 1.0) > 0.02) {
    parts.push(`contrast(${THREE.MathUtils.clamp(contrast, 0.5, 1.6).toFixed(3)})`);
  }
  if (!previewAimbot && Math.abs(saturation - 1.0) > 0.02) {
    parts.push(`saturate(${THREE.MathUtils.clamp(saturation, 0.0, 2.0).toFixed(3)})`);
  }
  if (!previewAimbot && Math.abs(gamma - 1.0) > 0.02) {
    const brightness = Math.pow(0.5, gamma - 1.0);
    parts.push(`brightness(${THREE.MathUtils.clamp(brightness, 0.5, 1.8).toFixed(3)})`);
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
 * Supports true HDR Bloom on both WebGPU (`PostProcessing` + `BloomNode`) and WebGL2 (`EffectComposer` + `UnrealBloomPass`),
 * ACES Filmic tone mapping for vivid saturated LEDs, and authentic low-exposure Hikvision industrial camera rendering.
 */
export class ThreeJsRenderBackend implements IRenderBackend {
  private _id: RenderBackendId;
  private readonly preferredBackend: 'three-webgpu' | 'three-webgl2';
  private readonly loader: AssetModelLoader;

  private canvas: HTMLCanvasElement | null = null;
  private renderer: UnifiedRenderer | null = null;
  private webglRenderer: THREE.WebGLRenderer | null = null;
  private webglComposer: EffectComposer | null = null;
  private webglComposerTarget: THREE.WebGLRenderTarget | null = null;
  private webglBloomPass: UnrealBloomPass | null = null;
  private webglRcasPass: ShaderPass | null = null;
  private webglComposerMsaa = false;
  private webGpuBloom: WebGpuPostSharpPipelineHandle | null = null;
  private webGpuBloomFailed = false;
  private webGpuBloomInitPromise: Promise<void> | null = null;
  private maxAnisotropy = 16;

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
    this.arenaManager = new ArenaSceneManager(
      this.scene,
      this.loader,
      this.isWebGpuActive,
      this.maxAnisotropy,
    );
    this.robotManager = new RobotVisualRigManager(
      this.loader,
      this.scene,
      this.isWebGpuActive,
      this.maxAnisotropy,
    );
    this.arenaManager.setEnvironmentListener((envMap) => {
      this.robotManager?.setEnvironment(envMap);
    });

    // Initialize HDR Bloom post-processing pipelines
    if (this.isWebGpuActive) {
      await this.tryInitWebGpuBloom();
    } else {
      this.initWebGl2Bloom();
    }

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
      webgpuRenderer.toneMapping = THREE.ACESFilmicToneMapping;
      webgpuRenderer.toneMappingExposure = Math.pow(2, this.quality.mainImaging.exposureEv);
      webgpuRenderer.shadowMap.enabled = this.quality.shadows;
      webgpuRenderer.shadowMap.type = THREE.PCFSoftShadowMap;

      this.renderer = webgpuRenderer as unknown as UnifiedRenderer;
      this.webglRenderer = null;
      this.isWebGpuActive = true;
      this.maxAnisotropy = 16;
      this._id = 'three-webgpu';
      this.backendBadge = 'Three.js · WebGPU';
      this.gpuName = detectedName;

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

  private async tryInitWebGpuBloom(): Promise<void> {
    if (!this.isWebGpuActive || !this.renderer || !this.scene) return;
    const msaaEnabled = Boolean(this.quality.msaa);
    const prev = this.webGpuBloom;
    this.webGpuBloom = null;
    prev?.disposeResources();

    let initTask: Promise<void> | null = null;
    initTask = (async () => {
      try {
        const pipeline = await createWebGpuPostSharpPipeline(
          this.renderer,
          this.scene!,
          this.mainCamera,
          {
            msaaEnabled,
            smaaEnabled: false,
            bloomStrength: DEFAULT_BLOOM_STRENGTH,
            bloomRadius: DEFAULT_BLOOM_RADIUS,
            bloomThreshold: DEFAULT_BLOOM_THRESHOLD,
            sharpness: DEFAULT_RCAS_SHARPNESS,
          },
        );
        if (this.disposed || !this.renderer || !this.scene) {
          pipeline.disposeResources();
          return;
        }
        this.webGpuBloom = pipeline;
        this.webGpuBloomFailed = false;
      } catch (err) {
        console.warn('[ThreeJsRenderBackend] WebGPU PostProcessing unavailable, using direct render:', err);
        this.webGpuBloom = null;
        this.webGpuBloomFailed = true;
      } finally {
        if (this.webGpuBloomInitPromise === initTask) {
          this.webGpuBloomInitPromise = null;
        }
      }
    })();

    this.webGpuBloomInitPromise = initTask;
    await initTask;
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
    glRenderer.toneMapping = THREE.ACESFilmicToneMapping;
    glRenderer.toneMappingExposure = Math.pow(2, this.quality.mainImaging.exposureEv);
    glRenderer.shadowMap.enabled = this.quality.shadows;
    glRenderer.shadowMap.type = THREE.PCFSoftShadowMap;

    this.webglRenderer = glRenderer;
    this.renderer = glRenderer as unknown as UnifiedRenderer;
    this.isWebGpuActive = false;
    this.maxAnisotropy = Math.min(16, Math.max(1, glRenderer.capabilities?.getMaxAnisotropy?.() ?? 16));
    this._id = 'three-webgl2';
    this.backendBadge = 'Three.js · WebGL2';
    this.gpuName = detectWebGlGpuName(glRenderer);

    this.pmremGenerator = new THREE.PMREMGenerator(glRenderer);
  }

  private initWebGl2Bloom(): void {
    if (!this.webglRenderer || !this.scene) return;
    this.webglComposer?.dispose();
    this.webglComposerTarget?.dispose();
    this.webglRcasPass?.dispose();
    this.webglComposer = null;
    this.webglComposerTarget = null;
    this.webglBloomPass = null;
    this.webglRcasPass = null;

    try {
      const msaaEnabled = Boolean(this.quality.msaa);
      const target = new THREE.WebGLRenderTarget(this.viewportWidth, this.viewportHeight, {
        type: THREE.HalfFloatType,
        samples: msaaEnabled ? 4 : 0,
      });
      const composer = new EffectComposer(this.webglRenderer, target);
      const renderPass = new RenderPass(this.scene, this.mainCamera);
      const bloomPass = new UnrealBloomPass(
        new THREE.Vector2(this.viewportWidth, this.viewportHeight),
        DEFAULT_BLOOM_STRENGTH,
        DEFAULT_BLOOM_RADIUS,
        DEFAULT_BLOOM_THRESHOLD,
      );
      const outputPass = new OutputPass();
      const rcasPass = new ShaderPass(WEBGL_RCAS_SHADER);

      composer.addPass(renderPass);
      composer.addPass(bloomPass);
      composer.addPass(outputPass);
      composer.addPass(rcasPass);

      this.webglComposerTarget = target;
      this.webglComposer = composer;
      this.webglBloomPass = bloomPass;
      this.webglRcasPass = rcasPass;
      this.webglComposerMsaa = msaaEnabled;
    } catch (err) {
      console.warn('[ThreeJsRenderBackend] WebGL2 EffectComposer unavailable, using direct render:', err);
      this.webglComposerTarget?.dispose();
      this.webglRcasPass?.dispose();
      this.webglComposerTarget = null;
      this.webglComposer = null;
      this.webglBloomPass = null;
      this.webglRcasPass = null;
    }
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
    const prevMsaa = Boolean(this.quality.msaa);
    this.quality = {
      ...quality,
      mainImaging: { ...quality.mainImaging },
      aimbotImaging: { ...quality.aimbotImaging },
    };
    this.applyQualityInternal();
    const nextMsaa = Boolean(this.quality.msaa);
    if (prevMsaa !== nextMsaa && this.renderer && this.scene) {
      if (this.isWebGpuActive) {
        void this.tryInitWebGpuBloom();
      } else if (this.webglRenderer) {
        this.initWebGl2Bloom();
        this.resize(this.viewportWidth, this.viewportHeight, this.viewportDpr);
      }
    }
    if (Math.abs(prevScale - this.quality.renderScale) > 1e-3) {
      this.resize(this.viewportWidth, this.viewportHeight, this.viewportDpr);
    }
  }

  private applyQualityInternal(): void {
    if (this.renderer) {
      this.renderer.shadowMap.enabled = this.quality.shadows;
      this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
      const previewAimbot = Boolean(this.quality.previewAimbotCamera);
      const activeImaging = previewAimbot ? this.quality.aimbotImaging : this.quality.mainImaging;
      this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
      this.renderer.toneMappingExposure = Math.pow(2, activeImaging.exposureEv);
      this.applyCanvasFilter(activeImaging, previewAimbot);
    }
    this.arenaManager?.applyQuality(this.quality);
    this.robotManager?.setSurfaceFinishes(this.quality.plateFinish, this.quality.cncFinish);
  }

  private applyCanvasFilter(
    imaging: CameraImagingPreset,
    previewAimbot: boolean,
    handledInGpuShader = false,
  ): void {
    if (!this.canvas) return;
    const filter = handledInGpuShader ? 'none' : buildCanvasIspFilter(imaging, previewAimbot);
    if (filter !== this.appliedCanvasFilter) {
      this.canvas.style.filter = filter;
      this.appliedCanvasFilter = filter;
    }
  }

  resize(width: number, height: number, dpr: number): void {
    this.viewportWidth = Math.max(1, Math.round(width));
    this.viewportHeight = Math.max(1, Math.round(height));
    // Support full HiDPI up to 2.0x (never locked to 1.0!) while capping extreme 3x ratios
    this.viewportDpr = Math.max(0.5, Math.min(2.0, dpr || 1));

    const effectiveScale = THREE.MathUtils.clamp(this.quality.renderScale || 1.0, 0.5, 1.5);
    const effectiveRatio = Math.min(2.25, this.viewportDpr * effectiveScale);

    this.mainCamera.aspect = this.viewportWidth / this.viewportHeight;
    this.mainCamera.updateProjectionMatrix();

    if (this.renderer) {
      this.renderer.setPixelRatio(effectiveRatio);
      this.renderer.setSize(this.viewportWidth, this.viewportHeight, false);
    }
    if (this.webglComposer) {
      this.webglComposer.setPixelRatio(effectiveRatio);
      this.webglComposer.setSize(this.viewportWidth, this.viewportHeight);
    }
    if (this.webglRcasPass) {
      const bufW = Math.max(1, Math.floor(this.viewportWidth * effectiveRatio));
      const bufH = Math.max(1, Math.floor(this.viewportHeight * effectiveRatio));
      (this.webglRcasPass.uniforms.uInvSize.value as THREE.Vector2).set(1 / bufW, 1 / bufH);
    }
  }

  render(frame: RenderFrameState): void {
    if (this.disposed || this.contextLost || !this.renderer || !this.scene) return;

    // Keep drawing buffer crisp if OS display scaling / browser zoom changes window.devicePixelRatio
    // (ResizeObserver only fires on CSS box changes, not pure DPR changes).
    if (typeof window !== 'undefined') {
      const liveDpr = Math.max(0.5, Math.min(2.0, window.devicePixelRatio || 1));
      if (Math.abs(liveDpr - this.viewportDpr) > 1e-3) {
        this.resize(this.viewportWidth, this.viewportHeight, liveDpr);
      }
    }

    const perfStart = performance.now();
    if (this.lastRenderPerfMs > 0) {
      const dt = Math.max(0.1, perfStart - this.lastRenderPerfMs);
      this.smoothedFrameMs = this.smoothedFrameMs * 0.9 + dt * 0.1;
      const instFps = 1000 / Math.max(1, this.smoothedFrameMs);
      this.smoothedFps = this.smoothedFps * 0.85 + instFps * 0.15;
    }
    this.lastRenderPerfMs = perfStart;

    const q = frame.quality ?? this.quality;
    const previewAimbot = Boolean(q.previewAimbotCamera && frame.industrialCamera);
    const activeImaging = previewAimbot ? q.aimbotImaging : q.mainImaging;

    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = Math.pow(2, activeImaging.exposureEv);
    this.robotManager?.setSurfaceFinishes(q.plateFinish, q.cncFinish);

    const desiredArenaKey = `${frame.arenaId}|${frame.venueId}`;
    if (frame.arenaId && desiredArenaKey !== this.pendingArenaKey) {
      this.pendingArenaKey = desiredArenaKey;
      void this.loadArena(frame.arenaId, frame.venueId);
    }

    const activeCamPose = previewAimbot && frame.industrialCamera ? frame.industrialCamera : frame.mainCamera;
    mujocoCameraToThree(activeCamPose, this.mainCamera);
    // Guarantee sky-dome (r=160) & lab_flat distant horizon (115..160m) never clip in FPV (farM=140) / TPV (farM=160)
    if (this.mainCamera.far < 240) {
      this.mainCamera.far = 240;
      this.mainCamera.updateProjectionMatrix();
    }

    const effectiveProps = normalizeRenderPropState(frame);
    this.arenaManager?.updateFrame(
      this.mainCamera.position,
      effectiveProps,
      frame.projectiles,
      frame.timestampMs,
      this.mainCamera.far,
    );

    this.robotManager?.syncRobots(
      frame.robots,
      frame.timestampMs,
      q.showOverheadHealthBars,
      frame.cameraMode,
      previewAimbot,
    );

    // Compute calibrated HDR bloom strength (disabled in raw Hikvision aimbot preview or when bloom off)
    const wantBloom = Boolean(q.bloom) && !previewAimbot;
    const wantMsaa = Boolean(q.msaa);
    const bloomScale = THREE.MathUtils.clamp((activeImaging.bloomStrength ?? 0.35) / 0.35, 0, 2.0);
    const bloomStrength = wantBloom ? DEFAULT_BLOOM_STRENGTH * bloomScale : 0;

    if (this.isWebGpuActive) {
      if (this.webGpuBloom && this.webGpuBloom.msaaEnabled !== wantMsaa && !this.webGpuBloomInitPromise) {
        this.quality.msaa = wantMsaa;
        void this.tryInitWebGpuBloom();
      }
      const useWebGpuPost = !previewAimbot && Boolean(this.webGpuBloom) && !this.webGpuBloomFailed;
      this.applyCanvasFilter(activeImaging, previewAimbot, useWebGpuPost);
      if (useWebGpuPost && this.webGpuBloom) {
        try {
          this.webGpuBloom.bloomStrengthUniform.value = bloomStrength;
          this.webGpuBloom.bloomThresholdUniform.value = DEFAULT_BLOOM_THRESHOLD;
          this.webGpuBloom.bloomRadiusUniform.value = DEFAULT_BLOOM_RADIUS;
          this.webGpuBloom.contrastUniform.value = THREE.MathUtils.clamp(
            Number.isFinite(activeImaging.contrast) ? activeImaging.contrast : 1.0,
            0.5,
            1.6,
          );
          this.webGpuBloom.saturationUniform.value = THREE.MathUtils.clamp(
            Number.isFinite(activeImaging.saturation) ? activeImaging.saturation : 1.0,
            0.0,
            2.0,
          );
          this.webGpuBloom.gammaUniform.value = THREE.MathUtils.clamp(
            Number.isFinite(activeImaging.gamma) ? activeImaging.gamma : 1.0,
            0.5,
            1.8,
          );
          this.webGpuBloom.sharpnessUniform.value = DEFAULT_RCAS_SHARPNESS;
          this.webGpuBloom.postProcessing.render();
        } catch (err) {
          console.warn('[ThreeJsRenderBackend] WebGPU post-processing render failed, falling back to direct render:', err);
          this.webGpuBloomFailed = true;
          this.applyCanvasFilter(activeImaging, previewAimbot, false);
          this.renderer.render(this.scene, this.mainCamera);
        }
      } else {
        this.renderer.render(this.scene, this.mainCamera);
      }
    } else {
      this.applyCanvasFilter(activeImaging, previewAimbot, false);
      if (this.webglComposer && this.webglComposerMsaa !== wantMsaa) {
        this.quality.msaa = wantMsaa;
        this.initWebGl2Bloom();
        this.resize(this.viewportWidth, this.viewportHeight, this.viewportDpr);
      }
      if (!previewAimbot && this.webglComposer && this.webglBloomPass) {
        this.webglBloomPass.strength = bloomStrength;
        this.webglBloomPass.threshold = DEFAULT_BLOOM_THRESHOLD;
        this.webglBloomPass.radius = DEFAULT_BLOOM_RADIUS;
        if (this.webglRcasPass) {
          this.webglRcasPass.uniforms.uSharpness.value = DEFAULT_RCAS_SHARPNESS;
        }
        this.webglComposer.render();
      } else {
        this.renderer.render(this.scene, this.mainCamera);
      }
    }

    const renderInfo = this.renderer.info?.render;
    if (renderInfo) {
      // WebGPURenderer reports per-frame draw calls in `render.drawCalls` (`render.calls` is cumulative);
      // WebGLRenderer reports per-frame draw calls in `render.calls`.
      this.lastDrawCalls = renderInfo.drawCalls ?? renderInfo.calls ?? this.lastDrawCalls;
      this.lastTriangles = renderInfo.triangles ?? this.lastTriangles;
    }

    // Secondary offscreen industrial camera capture & compressed stream (MJPEG / WebCodecs H.264)
    if (frame.industrialCamera) {
      const webGpuHandle: WebGpuOffscreenCaptureHandle | null =
        this.isWebGpuActive && this.canvas && this.renderer
          ? {
              canvas: this.canvas,
              renderer: this.renderer,
              isPreviewingAimbot: previewAimbot,
            }
          : null;

      this.industrialStreamer.captureIfDue(
        this.scene,
        frame.industrialCamera,
        q.aimbotImaging,
        this.webglRenderer,
        perfStart,
        webGpuHandle,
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
    this.webglComposer?.dispose();
    this.webglComposerTarget?.dispose();
    this.webglRcasPass?.dispose();
    this.webGpuBloom?.disposeResources();
    this.robotManager?.dispose();
    this.arenaManager?.dispose();
    this.pmremGenerator?.dispose();
    this.renderer?.dispose();
    this.loader.dispose();

    this.webglComposer = null;
    this.webglComposerTarget = null;
    this.webglBloomPass = null;
    this.webglRcasPass = null;
    this.webGpuBloom = null;
    this.webGpuBloomInitPromise = null;
    this.robotManager = null;
    this.arenaManager = null;
    this.pmremGenerator = null;
    this.renderer = null;
    this.webglRenderer = null;
    this.scene = null;
    this.canvas = null;
  }
}

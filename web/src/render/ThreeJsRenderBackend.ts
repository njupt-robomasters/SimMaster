import * as THREE from 'three';
import { beginWebGpuAttempt, contextPowerPreference, type WebGpuAttempt } from './WebGpuRecovery';
import {
  DEFAULT_RCAS_SHARPNESS, LIVE_BLOOM_RADIUS, LIVE_BLOOM_REF_STRENGTH, LIVE_BLOOM_STRENGTH,
  LIVE_BLOOM_THRESHOLD, LIVE_EXPOSURE_EV_REF, postOptions,
} from './PostProcessingSettings';
import { trackShadowBindings, type WebGpuShadowNodes } from './WebGpuShadowBindings';
import { FramePresentation } from './FramePresentation';
import { cancelWebGlRelease, releaseWebGlContext } from './WebGlContextRelease';
import { createWebGlPost, type WebGlPost } from './WebGlPostPipeline';
export { WEBGL_PEAK_BLOOM_HIGHPASS_FRAG, WEBGL_EMITTER_OUTPUT_FRAG } from './WebGlPostPipeline';
import {
  DEFAULT_RENDER_QUALITY,
  exposureEvToMs,
  type ArenaDecodeProgress,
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
import {
  waitForSceneInitialHdrReady,
  type PmremGeneratorLike,
} from './ArenaEnvironmentAndLighting';
import { AssetModelLoader } from './AssetModelLoader';
import type { RenderBackendFactoryOptions } from './RenderBackendRegistry';
import { mujocoCameraToThree } from './CoordinateTransform';
import {
  IndustrialCameraStreamer,
  type WebGpuOffscreenCaptureHandle,
} from './IndustrialCameraStreamer';
import { RobotVisualRigManager } from './RobotVisualRig';
import {
  SimulatedFloorReflector,
  type ReflectorRendererLike,
} from './SimulatedFloorReflector';
import {
  createWebGpuPostSharpPipeline,
  type WebGpuPostSharpPipelineHandle,
} from './WebGpuNodeMaterials';

export interface ThreeJsRenderBackendOptions extends RenderBackendFactoryOptions {
  /** Preferred Three.js backend ('three-webgpu' attempts WebGPU first with automatic WebGL2 fallback). */
  preferredBackend?: 'three-webgpu' | 'three-webgl2';
}

interface UnifiedRenderer {
  domElement: HTMLCanvasElement;
  toneMapping: THREE.ToneMapping;
  toneMappingExposure: number;
  outputColorSpace: string;
  shadowMap: {
    enabled: boolean;
    type: THREE.ShadowMapType | null;
    autoUpdate?: boolean;
    needsUpdate?: boolean;
  };
  info?: { render?: { calls?: number; drawCalls?: number; triangles?: number } };
  autoClear?: boolean;
  getRenderTarget?: () => THREE.RenderTarget | null;
  setRenderTarget?: (target: THREE.RenderTarget | null) => void;
  getMRT?: () => unknown;
  setMRT?: (mrt: unknown) => void;
  initTexture(texture: THREE.Texture): void;
  compileAsync?: (
    scene: THREE.Object3D,
    camera: THREE.Camera,
    targetScene?: THREE.Scene | null,
  ) => Promise<unknown>;
  readRenderTargetPixelsAsync?: (
    renderTarget: THREE.RenderTarget,
    x: number,
    y: number,
    width: number,
    height: number,
  ) => Promise<ArrayBufferView>;
  setDrawingBufferSize?(width: number, height: number, pixelRatio: number): void;
  setPixelRatio(value: number): void;
  setSize(width: number, height: number, updateStyle?: boolean): void;
  render(scene: THREE.Scene, camera: THREE.Camera): unknown;
  dispose(): void;
}

interface GpuAdapterInfoLike {
  description?: string;
  device?: string;
  vendor?: string;
  architecture?: string;
}

interface WebGpuRendererLike {
  init(): Promise<unknown>;
  dispose(): void;
  onDeviceLost?: (info: { message?: string }) => void;
  _getFallback?: unknown;
  _nodes?: WebGpuShadowNodes;
  outputColorSpace: string;
  toneMapping: THREE.ToneMapping;
  toneMappingExposure: number;
  shadowMap: { enabled: boolean; type: THREE.ShadowMapType };
  backend?: {
    isWebGPUBackend?: boolean;
    context?: { unconfigure?: () => void };
    device?: {
      adapterInfo?: GpuAdapterInfoLike;
      queue?: GPUQueue;
      lost?: Promise<GPUDeviceLostInfo>;
      addEventListener?: GPUDevice['addEventListener'];
      removeEventListener?: GPUDevice['removeEventListener'];
      destroy?: () => void;
    };
  };
}

function disposeWebGpuRendererCleanly(renderer: WebGpuRendererLike | null): void {
  if (!renderer) return;
  try {
    renderer.onDeviceLost = () => {};
  } catch {
    // ignore readonly callback
  }
  try {
    renderer.dispose();
  } catch {
    // ignore partial WebGPU dispose errors
  }
  try {
    renderer.backend?.context?.unconfigure?.();
  } catch {
    // ignore canvas context unconfigure errors
  }
  try {
    renderer.backend?.device?.destroy?.();
  } catch {
    // ignore GPUDevice destroy errors
  }
}

export interface ScenePrewarmOptions {
  coldBoot?: boolean;
  yieldForBudget?: () => Promise<void>;
  cameraPose?: RenderFrameState['mainCamera'];
  robots?: RenderFrameState['robots'];
  onStage?: (fraction01: number, stageLabel: string, currentFile?: string) => void;
}

interface PassNodeLike {
  renderTarget?: THREE.RenderTarget;
  setPixelRatio?: (pixelRatio: number) => void;
  setSize?: (width: number, height: number) => void;
  getMRT?: () => unknown;
  dispose?: () => void;
}

function formatGpuAdapterInfo(info?: GpuAdapterInfoLike | null): string | null {
  if (!info) return null;
  const label =
    info.description ||
    [info.vendor, info.architecture, info.device].filter(Boolean).join(' ');
  return label && label.trim().length > 0 ? label.trim() : null;
}

function waitAnimationFrame(): Promise<void> {
  if (typeof requestAnimationFrame !== 'function') return Promise.resolve();
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

function objectContainsMesh(root: THREE.Object3D): boolean {
  if ((root as THREE.Mesh).isMesh) return true;
  for (const child of root.children) {
    if (child.visible && objectContainsMesh(child)) return true;
  }
  return false;
}

function objectContainsLight(root: THREE.Object3D): boolean {
  if ((root as THREE.Light).isLight) return true;
  for (const child of root.children) {
    if (child.visible && objectContainsLight(child)) return true;
  }
  return false;
}

function describePrewarmRoot(rootName: string): { label: string; detail: string } {
  switch (rootName) {
    case 'ArenaRoot':
      return { label: '编译场地着色器', detail: '编译赛场几何与贴图' };
    case 'VenueRoot':
      return { label: '编译体育馆着色器', detail: '编译体育馆光照管线' };
    case 'PropsRoot':
      return { label: '编译赛场道具着色器', detail: '编译赛场道具材质' };
    case 'RobotsRoot':
      return { label: '编译战车着色器管线', detail: '编译战车材质管线' };
    case 'SimulatedFloorReflector':
      return { label: '编译地面反射管线', detail: '编译地面反射着色器' };
    case 'ProjectilesRoot':
      return { label: '编译弹丸特效管线', detail: '编译弹丸轨迹着色器' };
    default:
      return { label: '预热 3D 场景着色器', detail: '编译场景材质管线' };
  }
}

export const DEFAULT_BLOOM_THRESHOLD = 1.85;
export const DEFAULT_BLOOM_STRENGTH = 0.17;
export const DEFAULT_BLOOM_RADIUS = 0.36;
/** Maximum non-light child wrappers compiled per `PropsRoot` `compileAsync` sub-batch (coalesces 7V7 props into ~3–4 responsive batches). */
export const MAX_PROP_COMPILE_BATCH_NODES = 16;

/**
 * Compute linear tone-mapping exposure scalar for any ISP preset:
 * - Auto Exposure (`autoExposure !== false` & not `hikvision-low-exp`): `2^(exposureEv - 0.065)`
 *   so Native Broadcast (`+0.065 EV`) stays anchored at `1.0` baseline brightness.
 * - Manual / Hikvision (`autoExposure === false` or `hikvision-low-exp`):
 *   `(clamp(exposureMs, 0.1, 30.0) / 16.0) * 10^(clamp(gainDb, 0, 24) / 20.0)`
 *   so `2.0 ms, 0 dB` yields exact `0.125` (`-3.0 EV`).
 */
export function computeImagingExposure(imaging: CameraImagingPreset): number {
  const isManual =
    imaging.autoExposure === true
      ? false
      : imaging.autoExposure === false || imaging.ispProfile === 'hikvision-low-exp';
  if (!isManual) {
    const ev = Number.isFinite(imaging.exposureEv) ? imaging.exposureEv : LIVE_EXPOSURE_EV_REF;
    return Math.pow(2, ev - LIVE_EXPOSURE_EV_REF);
  }
  const fallbackMs = Number.isFinite(imaging.exposureEv)
    ? exposureEvToMs(imaging.exposureEv)
    : 2.0;
  const rawMs = Number.isFinite(imaging.exposureMs) ? imaging.exposureMs! : fallbackMs;
  const clampedMs = Math.max(0.01, Math.min(1000.0, rawMs));
  const gainDb = Number.isFinite(imaging.gainDb)
    ? Math.max(0.0, Math.min(48.0, imaging.gainDb!))
    : 0.0;
  return (clampedMs / 16.0) * Math.pow(10, gainDb / 20.0);
}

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
    redCoreStage: 0,
    blueCoreStage: 0,
  } as RenderPropState & { redCoreStage: number; blueCoreStage: number };
}

function mapGpuPreference(pref: GpuPreference): WebGLPowerPreference {
  if (pref === 'high-performance') return 'high-performance';
  if (pref === 'low-power') return 'low-power';
  return 'default';
}

function detectWebGlGpuName(renderer: THREE.WebGLRenderer): Pick<RenderStats, 'gpuName' | 'gpuSource'> {
  try {
    const gl = renderer.getContext();
    const debugExt = gl.getExtension('WEBGL_debug_renderer_info');
    if (debugExt) {
      const unmasked = gl.getParameter(debugExt.UNMASKED_RENDERER_WEBGL);
      if (typeof unmasked === 'string' && unmasked.trim().length > 0) {
        return { gpuName: unmasked.trim(), gpuSource: 'WEBGL_debug_renderer_info' };
      }
    }
    const fallback = gl.getParameter(gl.RENDERER);
    if (typeof fallback === 'string' && fallback.trim().length > 0) {
      return { gpuName: fallback.trim(), gpuSource: 'WebGL.RENDERER' };
    }
  } catch {
    // ignore WebGL parameter query failures
  }
  return { gpuName: 'WebGL2 GPU' };
}

interface WebGlDisjointTimerQueryExt {
  readonly TIME_ELAPSED_EXT: number;
  readonly GPU_DISJOINT_EXT: number;
}

/**
 * Default deterministic PBR Three.js render backend (`IRenderBackend`).
 * A device owns its canvas exclusively. The viewport retries on a fresh
 * WebGL2 surface if the preferred WebGPU device cannot be initialized.
 * Supports true HDR Bloom on both WebGPU (`PostProcessing` + `BloomNode`) and WebGL2 (`EffectComposer` + `UnrealBloomPass`),
 * ACES Filmic tone mapping for vivid saturated LEDs, and authentic low-exposure Hikvision industrial camera rendering.
 */
export class ThreeJsRenderBackend implements IRenderBackend {
  private _id: RenderBackendId;
  private readonly preferredBackend: 'three-webgpu' | 'three-webgl2';
  private readonly loader: AssetModelLoader;
  private readonly createRobotLoader: (profileId: string) => AssetModelLoader;

  private canvas: HTMLCanvasElement | null = null;
  private renderer: UnifiedRenderer | null = null;
  private webgpuRenderer: WebGpuRendererLike | null = null;
  private webglRenderer: THREE.WebGLRenderer | null = null;
  private webglPost: WebGlPost | null = null;
  private bufferSize = '';
  private staged?: { cancel(): void; commit(): void };
  private webGpuBloom: WebGpuPostSharpPipelineHandle | null = null;
  private retiredWebGpuBloom: WebGpuPostSharpPipelineHandle | null = null;
  private webGpuBloomInitPromise: Promise<void> | null = null;
  private webGpuBloomSwapSeq = 0;
  private maxAnisotropy = 16;
  private lastArenaQualityKey = '';
  private initialShadowMapBaked = false;
  private hasRenderedFrame = false;
  private renderedInCurrentTick = false;

  private pmremGenerator: PmremGeneratorLike | null = null;
  private readonly bootAssetsReady?: Promise<void>;

  private scene: THREE.Scene | null = null;
  private mainCamera = new THREE.PerspectiveCamera(60, 16 / 9, 0.04, 240);
  private arenaManager: ArenaSceneManager | null = null;
  private robotManager: RobotVisualRigManager | null = null;
  private floorReflector: SimulatedFloorReflector | null = null;
  private industrialStreamer = new IndustrialCameraStreamer();

  private quality: RenderQualityConfig = { ...DEFAULT_RENDER_QUALITY };
  private isWebGpuActive = false;
  private backendBadge = 'Three.js · WebGL2';
  private gpuName = 'Unknown GPU';
  private viewportWidth = 1280;
  private viewportHeight = 720;
  private viewportDpr = 1;

  private readonly presentation = new FramePresentation();
  private webGpuAttempt: WebGpuAttempt | null = null;
  private gpuSource?: string;
  private contextLost = false;
  private disposed = false;

  // Frame telemetry
  private lastRenderPerfMs?: number;
  private readonly resetFrameClock = () => { this.lastRenderPerfMs = undefined; };
  private smoothedFrameMs = 16.67;
  private smoothedFps = 60;
  private smoothedRenderWorkMs: number | null = null;
  private webglTimerExt: WebGlDisjointTimerQueryExt | null = null;
  private webglTimerQueries: WebGLQuery[] = [];
  private webglGpuTimeMs: number | null = null;
  private lastDrawCalls = 0;
  private lastTriangles = 0;
  private pendingArenaKey = '';
  private arenaLoadInFlight = 0;
  private lastPrewarmedPipelineSig = '';
  private lastPrewarmedVenueSignature = '';
  private lastPrewarmedRobotsSignature = '';

  private readonly handleContextLost = (ev: Event) => {
    ev.preventDefault();
    this.deviceLost('WebGL2 context lost');
  };
  private readonly handleContextRestored = () => {
    // Do not reuse pre-loss postprocessing targets or report the old frame.
    this.hasRenderedFrame = false;
    this.deviceLost('WebGL2 context restored');
  };

  private readonly handleWebGpuError = (event: GPUUncapturedErrorEvent) => {
    // WebGPU validation failures can reject a submission without throwing in render().
    this.deviceLost(event.error.message);
  };

  private deviceLost(message: string): void {
    if (this.disposed || this.contextLost) return;
    this.contextLost = true;
    this.hasRenderedFrame = false;
    this.presentation.fail(new Error(message));
  }

  onDeviceLost(listener: (error: Error) => void): () => void {
    return this.presentation.watch(listener);
  }

  hasPresentedFrame(): boolean {
    if (this.disposed || this.contextLost || !this.hasRenderedFrame) return false;
    const ready = this.presentation.presented(this.webglRenderer?.getContext() as WebGL2RenderingContext | undefined);
    if (ready) this.webGpuAttempt?.ready();
    return ready;
  }

  constructor(options: ThreeJsRenderBackendOptions = {}) {
    this.bootAssetsReady = options.bootAssetsReady;
    this.preferredBackend = options.preferredBackend ?? 'three-webgpu';
    this._id = this.preferredBackend;
    this.loader = new AssetModelLoader(options);
    this.createRobotLoader = id => new AssetModelLoader({
      ...options, importedRobot: options.isImportedRobot?.(id),
    });
  }

  get id(): RenderBackendId {
    return this._id;
  }

  async init(canvas: HTMLCanvasElement, quality: RenderQualityConfig): Promise<void> {
    if (this.disposed) return;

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

    const powerPref = mapGpuPreference(contextPowerPreference(this.quality.gpuPreference));
    const initializedWebGpu =
      this.preferredBackend === 'three-webgpu'
        ? await this.tryInitWebGpu(canvas, powerPref)
        : false;

    if (this.disposed) {
      this.teardownResources();
      return;
    }

    if (!initializedWebGpu) {
      if (this.preferredBackend === 'three-webgpu') {
        this.webGpuAttempt?.dispose();
        throw new Error('WebGPU unavailable');
      }
      this.initWebGl2(canvas, powerPref);
    }

    if (this.disposed) {
      this.teardownResources();
      return;
    }

    canvas.ownerDocument?.addEventListener('visibilitychange', this.resetFrameClock);
    canvas.addEventListener('webglcontextlost', this.handleContextLost, false);
    canvas.addEventListener('webglcontextrestored', this.handleContextRestored, false);

    this.scene = new THREE.Scene();
    // The world origin is fixed. Re-composing it forces every descendant to
    // recompute its world matrix, including on the shadow and camera passes.
    this.scene.matrixAutoUpdate = false;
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
      this.createRobotLoader,
    );
    this.setRobotAppearance(this.appearance);
    this.floorReflector = new SimulatedFloorReflector(this.scene, this.isWebGpuActive);
    this.arenaManager.setEnvironmentListener((envMap) => {
      this.robotManager?.setEnvironment(envMap);
    });

    // Initialize HDR Bloom post-processing pipelines
    if (this.isWebGpuActive) {
      await this.tryInitWebGpuBloom();
    } else {
      this.initWebGl2Bloom();
    }

    if (this.disposed) {
      this.teardownResources();
      return;
    }

    this.applyQualityInternal();
    this.resize(this.viewportWidth, this.viewportHeight, this.viewportDpr);
    // GPU initialization overlaps the download. Resolve the HDR from the completed
    // bundle exactly once, in parallel with arena decoding.
    if (this.bootAssetsReady) await this.bootAssetsReady;
    if (this.disposed) return;
    this.arenaManager.initEnvironment(this.pmremGenerator);
  }

  private async tryInitWebGpu(
    canvas: HTMLCanvasElement,
    powerPref: WebGLPowerPreference,
  ): Promise<boolean> {
    if (this.disposed) return false;
    if (typeof navigator === 'undefined' || !('gpu' in navigator) || !navigator.gpu) {
      return false;
    }

    this.webGpuAttempt = beginWebGpuAttempt();
    if (!this.webGpuAttempt) return false;
    let webgpuRenderer: WebGpuRendererLike | null = null;

    try {
      const gpuPower: GPUPowerPreference | undefined =
        powerPref === 'default' ? undefined : powerPref;

      // Parallelize WebGPU core + TSL + BloomNode (+ SMAANode on Ultra) dynamic imports up-front so
      // the 3-hop module waterfall collapses into 1 parallel fetch overlapping with requestAdapter/requestDevice.
      const webgpuModPromise = import('three/webgpu');
      const warmPostImports: Array<Promise<unknown>> = [
        import('three/tsl'),
        import('three/examples/jsm/tsl/display/BloomNode.js'),
      ];
      if (this.quality.msaa && this.quality.preset === 'ultra') {
        warmPostImports.push(import('three/examples/jsm/tsl/display/SMAANode.js'));
      }
      void Promise.allSettled(warmPostImports);
      const webgpuMod = await webgpuModPromise;
      if (this.disposed) return false;

      webgpuRenderer = new webgpuMod.WebGPURenderer({
        canvas,
        antialias: this.quality.msaa,
        powerPreference: gpuPower,
      }) as unknown as WebGpuRendererLike;

      // Three r175 otherwise tries WebGL on the very same canvas when Dawn
      // fails after getContext('webgpu'). Only the viewport owns fallback.
      webgpuRenderer._getFallback = null;
      webgpuRenderer.onDeviceLost = info => this.deviceLost(info.message || 'WebGPU device lost');
      await webgpuRenderer.init();
      if (this.disposed) {
        disposeWebGpuRendererCleanly(webgpuRenderer);
        return false;
      }

      const backend = webgpuRenderer.backend;
      if (!backend?.isWebGPUBackend) {
        disposeWebGpuRendererCleanly(webgpuRenderer);
        return false;
      }

      void backend.device?.lost?.then(info => {
        if (this.webgpuRenderer === webgpuRenderer) this.deviceLost(info.message || 'WebGPU device lost');
      });
      backend.device?.addEventListener?.('uncapturederror', this.handleWebGpuError);
      const syncAdapterName = formatGpuAdapterInfo(backend.device?.adapterInfo);
      this.gpuSource = syncAdapterName ? 'GPUDevice.adapterInfo' : undefined;

      // Keep shadowMap.enabled permanently true after init so toggling real-time shadows
      // modulates light.shadow.intensity + autoUpdate in 0 ms with 0 WGSL recompiles.
      webgpuRenderer.outputColorSpace = THREE.SRGBColorSpace;
      webgpuRenderer.toneMapping = THREE.ACESFilmicToneMapping;
      webgpuRenderer.toneMappingExposure = computeImagingExposure(this.quality.mainImaging);
      webgpuRenderer.shadowMap.enabled = true;
      webgpuRenderer.shadowMap.type = THREE.PCFSoftShadowMap;

      if (webgpuRenderer._nodes) trackShadowBindings(webgpuRenderer._nodes);
      this.webgpuRenderer = webgpuRenderer;
      this.renderer = webgpuRenderer as unknown as UnifiedRenderer;
      this.webglRenderer = null;
      this.isWebGpuActive = true;
      this.maxAnisotropy = 16;
      this._id = 'three-webgpu';
      this.backendBadge = 'Three.js · WebGPU';
      this.gpuName = syncAdapterName ?? 'WebGPU Adapter';

      const WebGpuPmremCtor = (webgpuMod as unknown as {
        PMREMGenerator?: new (r: unknown) => PmremGeneratorLike;
      }).PMREMGenerator;
      if (WebGpuPmremCtor) {
        this.pmremGenerator = new WebGpuPmremCtor(webgpuRenderer);
      }
      return true;
    } catch (err) {
      webgpuRenderer?.backend?.device?.removeEventListener?.('uncapturederror', this.handleWebGpuError);
      disposeWebGpuRendererCleanly(webgpuRenderer);
      this.webGpuAttempt?.dispose();
      if (!this.disposed) throw err;
      return false;
    }
  }

  private activateWebGpuPost(pipeline: WebGpuPostSharpPipelineHandle): void {
    this.retiredWebGpuBloom?.disposeResources();
    this.retiredWebGpuBloom = this.webGpuBloom;
    this.webGpuBloom = pipeline;
  }

  private async tryInitWebGpuBloom(): Promise<void> {
    if (this.disposed || !this.isWebGpuActive || !this.renderer || !this.scene) return;
    const msaaEnabled = Boolean(this.quality.msaa);
    const smaaEnabled = Boolean(this.quality.msaa && this.quality.preset === 'ultra');
    if (
      this.webGpuBloom &&
      this.webGpuBloom.msaaEnabled === msaaEnabled &&
      this.webGpuBloom.smaaEnabled === smaaEnabled &&
      !this.webGpuBloomInitPromise
    ) {
      return;
    }

    // Atomic double-buffered swap: NEVER null out or dispose `this.webGpuBloom` before
    // `createWebGpuPostSharpPipeline()` resolves — keep rendering seamlessly with `prev`
    // to eliminate ungraded direct-render fallback frames and CSS filter flicker.
    const swapSeq = ++this.webGpuBloomSwapSeq;
    let initTask: Promise<void> | null = null;
    initTask = (async () => {
      try {
        const pipeline = await createWebGpuPostSharpPipeline(
          this.renderer,
          this.scene!,
          this.mainCamera,
          postOptions(this.quality),
        );
        if (this.disposed || !this.renderer || !this.scene || swapSeq !== this.webGpuBloomSwapSeq) {
          pipeline.disposeResources();
          return;
        }
        this.activateWebGpuPost(pipeline);
      } catch (err) {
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

  private initWebGl2(canvas: HTMLCanvasElement, powerPref: WebGLPowerPreference): void {
    const glRenderer = new THREE.WebGLRenderer({
      canvas,
      antialias: this.quality.msaa,
      powerPreference: powerPref,
      alpha: false,
      stencil: false,
      preserveDrawingBuffer: false,
    });

    cancelWebGlRelease(canvas);
    glRenderer.outputColorSpace = THREE.SRGBColorSpace;
    glRenderer.toneMapping = THREE.ACESFilmicToneMapping;
    glRenderer.toneMappingExposure = computeImagingExposure(this.quality.mainImaging);
    // Keep shadowMap.enabled constant; modulate shadows via light.shadow.intensity + shadowMap.autoUpdate.
    glRenderer.shadowMap.enabled = true;
    glRenderer.shadowMap.type = THREE.PCFSoftShadowMap;

    this.webglRenderer = glRenderer;
    this.renderer = glRenderer as unknown as UnifiedRenderer;
    this.isWebGpuActive = false;
    try {
      const gl = glRenderer.getContext() as WebGL2RenderingContext | null;
      const ext =
        gl && typeof gl.createQuery === 'function'
          ? (gl.getExtension('EXT_disjoint_timer_query_webgl2') as WebGlDisjointTimerQueryExt | null)
          : null;
      this.webglTimerExt = ext && typeof ext.TIME_ELAPSED_EXT === 'number' ? ext : null;
    } catch {
      this.webglTimerExt = null;
    }
    this.maxAnisotropy = Math.min(16, Math.max(1, glRenderer.capabilities?.getMaxAnisotropy?.() ?? 16));
    this._id = 'three-webgl2';
    this.backendBadge = 'Three.js · WebGL2';
    ({ gpuName: this.gpuName, gpuSource: this.gpuSource } = detectWebGlGpuName(glRenderer));

    this.pmremGenerator = new THREE.PMREMGenerator(glRenderer);
  }

  private createWebGlPost(quality: RenderQualityConfig): WebGlPost {
    const ratio = this.pixelRatio(quality);
    return createWebGlPost(
      this.webglRenderer!, this.scene!, this.mainCamera, this.viewportWidth * ratio, this.viewportHeight * ratio,
      postOptions(quality),
    );
  }

  private initWebGl2Bloom(): void {
    if (this.disposed || !this.webglRenderer || !this.scene) return;
    try {
      const post = this.createWebGlPost(this.quality);
      this.webglPost?.dispose();
      this.webglPost = post;
    } catch (err) {
      console.warn('[ThreeJsRenderBackend] WebGL2 EffectComposer unavailable:', err);
    }
  }

  async loadArena(arenaId: string, venueId: string, onDecode?: ArenaDecodeProgress): Promise<void> {
    if (this.disposed || !this.arenaManager) return;
    this.pendingArenaKey = `${arenaId}|${venueId}`;
    this.arenaLoadInFlight += 1;
    try {
      await this.arenaManager.loadArena(arenaId, venueId, onDecode);
      if (this.disposed) return;
      this.floorReflector?.syncArenaBounds(arenaId);
      this.lastArenaQualityKey = '';
    this.lastPrewarmedPipelineSig = '';
    this.lastPrewarmedVenueSignature = '';
    this.lastPrewarmedRobotsSignature = '';
      this.applyQualityInternal();
    } finally {
      this.arenaLoadInFlight = Math.max(0, this.arenaLoadInFlight - 1);
    }
  }

  /**
   * Yielded incremental GPU shader & texture pre-warming (`compileAsync` + rAF yield per batch).
   * On WebGPU, binds `webGpuBloom.scenePass.renderTarget` (`rgba16float` HalfFloatType + `depth24plus` +
   * matching MSAA sampleCount) and matches `PostProcessing.render()`'s linear HDR output state while
   * compiling against `this.scene` directly (keeping all scene & prop lights visible so `RenderContext`,
   * `LightsNode`, and `RenderObjects` hit 100% cache on Frame 1 with zero synchronous stall).
   */
  async prewarmSceneAsync(options: ScenePrewarmOptions = {}): Promise<void> {
    if (this.disposed || this.contextLost || !this.renderer || !this.scene) return;
    const compileAsync = this.renderer.compileAsync;
    const nextBatch = options.yieldForBudget ?? waitAnimationFrame;
    // 1. Give cold PMREM generation time to settle before binding the environment
    // to every shader. Warm restores keep the short default wait.
    await waitForSceneInitialHdrReady(this.scene, options.coldBoot ? 800 : undefined);
    if (this.disposed || this.contextLost || !this.renderer || !this.scene) return;

    if (this.webGpuBloomInitPromise) {
      await this.webGpuBloomInitPromise;
      if (this.disposed || this.contextLost || !this.renderer || !this.scene) return;
    }

    // Prime each persistent blade map, including those with a dark emitter at boot.
    for (const texture of this.arenaManager?.runePatternTextures ?? []) {
      this.renderer.initTexture(texture);
    }

    // 2. If arena boot already decoded a robot profile & hydrated initial robot state, instantiate
    // it in `RobotsRoot` now so robot PBR/carbon/CNC/LED pipelines precompile before Frame 1.
    if (options.robots && options.robots.length > 0 && this.robotManager) {
      this.robotManager.syncRobots(
        options.robots,
        0,
        Boolean(this.quality.showOverheadHealthBars),
        2,
        false,
      );
    }

    if (options.cameraPose) {
      mujocoCameraToThree(options.cameraPose, this.mainCamera);
      if (this.mainCamera.far < 240) {
        this.mainCamera.far = 240;
        this.mainCamera.updateProjectionMatrix();
      }
    }
    this.scene.updateMatrixWorld(true);
    this.mainCamera.updateMatrixWorld(true);

    // 3. Collect balanced visible non-light mesh batches (`ArenaRoot`, `VenueRoot`, `PropsRoot`,
    // `RobotsRoot`, etc.). Groups containing lights (e.g. `PropsRoot` holding `StationChamberLamp_*`)
    // stay visible while only their non-light mesh children are isolated, guaranteeing identical
    // `LightsNode` keys across every batch and Frame 1.
    // On cached arena switches (`7V7 <-> 3V3 <-> 1V1`), skip `VenueRoot` and unchanged `RobotsRoot`
    // when their GPU pipelines were already compiled under the exact same `envMap.id` & MSAA mode.
    const envId = this.scene.environment?.id ?? 0;
    const msaaBit = this.isWebGpuActive && this.webGpuBloom?.msaaEnabled ? 1 : 0;
    const pipelineSig = `${this.isWebGpuActive ? 'gpu' : 'gl'}|${envId}|${msaaBit}`;
    const venueSig = `${pipelineSig}|v${this.arenaManager?.getVenueGeneration() ?? 0}`;
    const arenaFromCache = Boolean(this.arenaManager?.wasLastArenaLoadFromCache());
    const pipelineChanged =
      this.lastPrewarmedPipelineSig !== '' && this.lastPrewarmedPipelineSig !== pipelineSig;
    const skipCachedArenaRoots = arenaFromCache && !pipelineChanged;
    let compiledVenueInThisPass = false;
    let compiledRobotsSigInThisPass = '';

    const batches: Array<{ nodes: THREE.Object3D[]; label: string; file?: string }> = [];
    const skippedMeshRoots: THREE.Object3D[] = [];
    for (const child of this.scene.children) {
      if (!child.visible || (child as THREE.Light).isLight) continue;
      // Empty flight, streak and resting pools start hidden. Compile their actual
      // instanced meshes as one batch, then restore each pool's visibility below.
      if (child.name === 'ProjectilesRoot') {
        if (this.lastPrewarmedPipelineSig === pipelineSig) {
          skippedMeshRoots.push(child);
        } else {
          const nodes = child.children.filter((node) => (node as THREE.InstancedMesh).isInstancedMesh);
          const { label, detail } = describePrewarmRoot(child.name);
          if (nodes.length) batches.push({ nodes, label, file: detail });
        }
        continue;
      }
      if (!objectContainsMesh(child)) continue;

      if (child.name === 'ArenaRoot' && skipCachedArenaRoots) {
        skippedMeshRoots.push(child);
        continue;
      }

      if (child.name === 'VenueRoot') {
        if (this.arenaManager?.wasLastVenueReused() && this.lastPrewarmedVenueSignature === venueSig) {
          skippedMeshRoots.push(child);
          continue;
        }
        compiledVenueInThisPass = true;
      }

      if (objectContainsLight(child)) {
        const meshNodes = child.children.filter(
          (sub) =>
            sub.visible &&
            !(sub as THREE.Light).isLight &&
            !objectContainsLight(sub) &&
            objectContainsMesh(sub),
        );
        if (child.name === 'PropsRoot' && skipCachedArenaRoots) {
          // Keep PropsRoot & its StationChamberLamp_* lights visible while hiding already-compiled prop meshes
          skippedMeshRoots.push(...meshNodes);
          continue;
        }
        if (meshNodes.length > 0) {
          const desc = describePrewarmRoot(child.name);
          const chunkCount = Math.ceil(meshNodes.length / MAX_PROP_COMPILE_BATCH_NODES);
          for (let offset = 0; offset < meshNodes.length; offset += MAX_PROP_COMPILE_BATCH_NODES) {
            const slice = meshNodes.slice(offset, offset + MAX_PROP_COMPILE_BATCH_NODES);
            const chunkIdx = Math.floor(offset / MAX_PROP_COMPILE_BATCH_NODES) + 1;
            batches.push({
              nodes: slice,
              label: desc.label,
              file: chunkCount > 1 ? `${desc.detail} · ${chunkIdx} / ${chunkCount}` : desc.detail,
            });
          }
        }
        continue;
      }

      if (child.name === 'PropsRoot' && skipCachedArenaRoots) {
        skippedMeshRoots.push(child);
        continue;
      }

      if (child.name === 'RobotsRoot') {
        const robotsSig = `${pipelineSig}|${child.children.map((c) => c.uuid).join(',')}`;
        if (this.lastPrewarmedRobotsSignature === robotsSig && robotsSig.length > pipelineSig.length + 1) {
          skippedMeshRoots.push(child);
          continue;
        }
        compiledRobotsSigInThisPass = robotsSig;
        const desc = describePrewarmRoot('RobotsRoot');
        batches.push({
          nodes: [child],
          label: desc.label,
          file: desc.detail,
        });
        continue;
      }

      const meshSubChildren = child.children.filter((sub) => sub.visible && objectContainsMesh(sub));
      if (child.name === 'PropsRoot' && meshSubChildren.length > MAX_PROP_COMPILE_BATCH_NODES) {
        const desc = describePrewarmRoot('PropsRoot');
        const chunkCount = Math.ceil(meshSubChildren.length / MAX_PROP_COMPILE_BATCH_NODES);
        for (let offset = 0; offset < meshSubChildren.length; offset += MAX_PROP_COMPILE_BATCH_NODES) {
          const slice = meshSubChildren.slice(offset, offset + MAX_PROP_COMPILE_BATCH_NODES);
          const chunkIdx = Math.floor(offset / MAX_PROP_COMPILE_BATCH_NODES) + 1;
          batches.push({
            nodes: slice,
            label: desc.label,
            file: chunkCount > 1 ? `${desc.detail} · ${chunkIdx} / ${chunkCount}` : desc.detail,
          });
        }
      } else if (child.name === 'ArenaRoot' && meshSubChildren.length >= 2 && meshSubChildren.length <= 6) {
        for (let i = 0; i < meshSubChildren.length; i += 1) {
          const sub = meshSubChildren[i];
          const isFirst = i === 0;
          const isLast = i === meshSubChildren.length - 1;
          const label = isFirst
            ? '编译场地着色器'
            : isLast
              ? '上传地贴与贴花纹理'
              : '编译围栏与结构管线';
          const detail = isFirst
            ? '编译赛场几何与贴图'
            : isLast
              ? '上传赛场地贴与贴花'
              : '编译围栏与结构材质';
          batches.push({ nodes: [sub], label, file: detail });
        }
      } else {
        const desc = describePrewarmRoot(child.name);
        batches.push({
          nodes: [child],
          label: desc.label,
          file: desc.detail,
        });
      }
    }

    if (!compileAsync || batches.length === 0) {
      if (options.yieldForBudget) await nextBatch();
      if (!this.disposed && !this.contextLost) this.finishPrewarm(options);
      return;
    }

    // 4. Prepare the exact WebGPU `PassNode` offscreen `rgba16float` RenderTarget matching Frame 1
    const useWebGpuPassTarget =
      this.isWebGpuActive && Boolean(this.webGpuBloom);
    let passTargetRt: THREE.RenderTarget | null = null;
    let passMrt: unknown = null;
    let ownedFallbackRt: THREE.RenderTarget | null = null;

    if (useWebGpuPassTarget && this.webGpuBloom) {
      const passNode = this.webGpuBloom.scenePass as PassNodeLike;
      const effectiveScale = THREE.MathUtils.clamp(this.quality.renderScale || 1.0, 0.5, 1.5);
      const effectiveRatio = Math.min(2.25, this.viewportDpr * effectiveScale);
      passNode.setPixelRatio?.(effectiveRatio);
      passNode.setSize?.(this.viewportWidth, this.viewportHeight);
      passMrt = passNode.getMRT?.() ?? null;

      if (passNode.renderTarget) {
        passTargetRt = passNode.renderTarget;
      } else {
        const fallbackRt = new THREE.RenderTarget(16, 16, {
          type: THREE.HalfFloatType,
          samples: this.webGpuBloom.msaaEnabled ? 4 : 0,
          depthBuffer: true,
          stencilBuffer: false,
        });
        const depthTex = new THREE.DepthTexture(16, 16);
        (depthTex as THREE.DepthTexture & { isRenderTargetTexture?: boolean }).isRenderTargetTexture = true;
        fallbackRt.depthTexture = depthTex;
        passTargetRt = fallbackRt;
        ownedFallbackRt = fallbackRt;
      }
    }

    const allBatchNodes: THREE.Object3D[] = [];
    const savedVisibility = new Map<THREE.Object3D, boolean>();
    for (const node of skippedMeshRoots) {
      if (!savedVisibility.has(node)) {
        savedVisibility.set(node, node.visible);
        allBatchNodes.push(node);
      }
    }
    for (const batch of batches) {
      for (const node of batch.nodes) {
        if (!savedVisibility.has(node)) {
          savedVisibility.set(node, node.visible);
          allBatchNodes.push(node);
        }
      }
    }

    try {
      await nextBatch();
      for (let i = 0; i < batches.length; i += 1) {
        if (this.disposed || this.contextLost || !this.renderer || !this.scene) return;
        const batch = batches[i];

        // Isolate batch meshes while preserving all scene/prop lights, and disable frustumCulled
        // temporarily so three@0.175.0 `compileAsync()`'s un-refreshed `_frustum` never skips meshes.
        const savedFrustumCulled: Array<{ obj: THREE.Object3D; prev: boolean }> = [];
        const prevRt = this.renderer.getRenderTarget?.() ?? null;
        const prevMrt = this.renderer.getMRT?.() ?? null;
        const prevToneMapping = this.renderer.toneMapping;
        const prevColorSpace = this.renderer.outputColorSpace;

        try {
          for (const node of allBatchNodes) node.visible = false;
          for (const node of batch.nodes) {
            node.visible = true;
            node.traverse((obj) => {
              if ((obj as THREE.Mesh).isMesh || (obj as THREE.Sprite).isSprite) {
                if (obj.frustumCulled) {
                  savedFrustumCulled.push({ obj, prev: obj.frustumCulled });
                  obj.frustumCulled = false;
                }
              }
            });
          }

          if (useWebGpuPassTarget && passTargetRt) {
            this.renderer.setRenderTarget?.(passTargetRt);
            this.renderer.setMRT?.(passMrt);
            // Match PostProcessing.render() (`three.webgpu.js:70593-70594`) linear HDR scene-pass state
            this.renderer.toneMapping = THREE.NoToneMapping;
            this.renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
          }

          if (options.yieldForBudget && this.webGpuBloom && passTargetRt) {
            await this.compileScenePass(this.webGpuBloom, this.pixelRatio(this.quality),
              () => this.disposed || this.contextLost);
          } else if (options.yieldForBudget && this.webglRenderer) {
            // WebGLRenderer.compile traverses even invisible objects. Feed it
            // only the selected roots, using the full scene for lighting.
            const subset = new THREE.Group();
            subset.children = batch.nodes;
            await compileAsync.call(this.renderer, subset, this.mainCamera, this.scene);
          } else {
            await compileAsync.call(this.renderer, this.scene, this.mainCamera);
          }
        } catch {
          // Non-fatal driver quirk: fall back to lazy compilation during live render
        } finally {
          if (this.renderer && useWebGpuPassTarget && passTargetRt) {
            this.renderer.setRenderTarget?.(prevRt);
            this.renderer.setMRT?.(prevMrt);
            this.renderer.toneMapping = prevToneMapping;
            this.renderer.outputColorSpace = prevColorSpace;
          }
          for (const entry of savedFrustumCulled) {
            entry.obj.frustumCulled = entry.prev;
          }
          for (const node of allBatchNodes) {
            node.visible = savedVisibility.get(node) ?? true;
          }
        }

        if (this.disposed || this.contextLost) return;
        const fraction = (i + 1) / (batches.length + 2);
        options.onStage?.(fraction, batch.label, batch.file);
        await nextBatch();
      }
      if (!this.disposed && !this.contextLost) {
        this.lastPrewarmedPipelineSig = pipelineSig;
        if (compiledVenueInThisPass) {
          this.lastPrewarmedVenueSignature = venueSig;
        }
        if (compiledRobotsSigInThisPass) {
          this.lastPrewarmedRobotsSignature = compiledRobotsSigInThisPass;
        }
      }
    } catch {
      // ignore prewarm cancellation
    } finally {
      for (const node of allBatchNodes) {
        node.visible = savedVisibility.get(node) ?? true;
      }
      ownedFallbackRt?.dispose();
    }
    if (!this.disposed && !this.contextLost) this.finishPrewarm(options);
  }

  private finishPrewarm(options: ScenePrewarmOptions): void {
    // compileAsync covers the scene meshes but not the fullscreen post-processing passes.
    if (this.webGpuBloom) {
      options.onStage?.(0.96, '预热后处理管线', 'WebGPU');
      this.webGpuBloom.postProcessing.render();
    } else if (this.webglPost) {
      options.onStage?.(0.96, '预热后处理管线', 'WebGL2');
      this.webglPost.render();
    }
    options.onStage?.(1, '渲染管线预热完成', '渲染管线已就绪');
  }

  async ensureRobotModel(profileId: string, onProgress?: import('@/contracts').RobotModelProgress): Promise<void> {
    if (this.disposed || !this.robotManager) return;
    await this.robotManager.ensureRobotModel(profileId, onProgress);
  }

  invalidateRobotModel(profileId: string): void {
    this.lastPrewarmedRobotsSignature = '';
    this.robotManager?.invalidateRobotModel(profileId);
  }

  private appearance: import('@/contracts').RobotAppearanceConfig = {};

  setRobotAppearance(appearance: import('@/contracts').RobotAppearanceConfig): void {
    this.appearance = appearance;
    this.robotManager?.setSurfaceFinishes(appearance.plateFinish, appearance.cncFinish);
  }

  /** A new sample count needs new scene pipelines. In three r175 compileAsync
   * does most of its work synchronously and reuses the previous quad's frustum.
   * Keep all lights and child meshes reachable, limiting only which drawables
   * match the camera layers. Restore the live scene before every yield. */
  private async compileScenePass(gpu: WebGpuPostSharpPipelineHandle, ratio: number, stale: () => boolean): Promise<void> {
    const { renderer, scene, mainCamera } = this;
    const pass = gpu.scenePass as PassNodeLike;
    if (!scene || !renderer?.compileAsync || !pass.renderTarget) return;
    pass.renderTarget.samples = gpu.msaaEnabled ? 4 : 0;
    pass.setPixelRatio?.(ratio);
    pass.setSize?.(this.viewportWidth, this.viewportHeight);
    const nodes: THREE.Object3D[] = [];
    scene.traverseVisible(node => {
      if ((node as THREE.Mesh).isMesh || (node as THREE.Sprite).isSprite) nodes.push(node);
    });
    const masks = new Int32Array(nodes.length);
    const cull = new Uint8Array(nodes.length);
    // One mesh can cost an entire frame on a cold pipeline. Cached draws
    // continue in the same turn until the 8 ms CPU budget runs out.
    let sliceStart = performance.now();
    for (let start = 0; start < nodes.length; start++) {
      const target = renderer.getRenderTarget?.() ?? null;
      const mrt = renderer.getMRT?.() ?? null;
      const { toneMapping, outputColorSpace } = renderer;
      let compiling: Promise<unknown>;
      try {
        for (let i = 0; i < nodes.length; i++) {
          const node = nodes[i];
          masks[i] = node.layers.mask;
          cull[i] = Number(node.frustumCulled);
          if (i !== start) node.layers.disableAll();
          else node.frustumCulled = false;
        }
        renderer.setRenderTarget?.(pass.renderTarget);
        renderer.setMRT?.(pass.getMRT?.() ?? null);
        renderer.toneMapping = THREE.NoToneMapping;
        renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
        compiling = renderer.compileAsync(scene, mainCamera);
      } finally {
        for (let i = 0; i < nodes.length; i++) {
          nodes[i].layers.mask = masks[i];
          nodes[i].frustumCulled = Boolean(cull[i]);
        }
        renderer.setRenderTarget?.(target);
        renderer.setMRT?.(mrt);
        renderer.toneMapping = toneMapping;
        renderer.outputColorSpace = outputColorSpace;
      }
      await compiling;
      if (stale()) return;
      if (performance.now() - sliceStart >= 8) {
        await waitAnimationFrame();
        if (stale()) return;
        sliceStart = performance.now();
      }
    }
    await waitAnimationFrame();
  }

  /** Prepare allocation, shaders and shadow maps on separate turns. The current
   * canvas is resized exactly once, synchronously with its first new draw. */
  async prepareQuality(quality: RenderQualityConfig, signal: AbortSignal): Promise<void> {
    if (!this.scene || !this.renderer || this.disposed || signal.aborted) return;
    this.staged?.cancel();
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
      if (gl) {
        const ratio = this.pixelRatio(quality);
        gl.resize(this.viewportWidth * ratio, this.viewportHeight * ratio);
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
      shadow = this.arenaManager?.prepareShadowSize(quality, this.webglRenderer);
      const params = postOptions(quality);
      // Resolution is mutable on both pipelines. Only a different sample layout
      // or the optional SMAA pass requires new post-processing resources.
      const rebuildGpu = this.isWebGpuActive && (this.webGpuBloom?.msaaEnabled !== params.msaaEnabled
        || this.webGpuBloom?.smaaEnabled !== params.smaaEnabled);
      const rebuildGl = this.webglRenderer && this.webglPost?.msaaEnabled !== params.msaaEnabled;
      if (shadow) {
        await waitAnimationFrame();
        if (stale()) return;
      }
      if (!rebuildGpu && !rebuildGl) return;
      if (rebuildGpu) {
        const post = await createWebGpuPostSharpPipeline(this.renderer, this.scene, this.mainCamera, params);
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
        const ratio = this.pixelRatio(quality);
        if (this.webGpuBloom?.msaaEnabled !== gpu.msaaEnabled) {
          await this.compileScenePass(gpu, ratio, stale);
          if (stale()) return;
        }
        gpu.warm(this.viewportWidth * ratio, this.viewportHeight * ratio, ratio / this.pixelRatio(this.quality));
        await this.webgpuRenderer?.backend?.device?.queue?.onSubmittedWorkDone();
      } else gl?.warm();
      await waitAnimationFrame();
    } catch (error) {
      if (stale()) return;
      cancel();
      throw error;
    }
  }

  setQuality(quality: RenderQualityConfig): void {
    if (this.disposed) return;
    const flagsChanged = this.quality.msaa !== quality.msaa || this.quality.preset !== quality.preset;
    const staged = this.staged;
    staged?.commit();
    this.quality = {
      ...quality,
      mainImaging: { ...quality.mainImaging },
      aimbotImaging: { ...quality.aimbotImaging },
    };
    this.applyQualityInternal();
    if (!staged && flagsChanged && this.renderer && this.scene) {
      if (this.isWebGpuActive) void this.tryInitWebGpuBloom();
      else if (this.webglPost && this.webglPost.msaaEnabled !== Boolean(quality.msaa)) this.initWebGl2Bloom();
    }
    this.resize(this.viewportWidth, this.viewportHeight, this.viewportDpr);
  }

  private applyQualityInternal(): void {
    const shadowsEnabled = Boolean(this.quality.shadows);
    if (this.renderer) {
      // NEVER flip shadowMap.enabled after init (Three.js r175 invalidates all lit WGSL pipelines).
      this.renderer.shadowMap.enabled = true;
      this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
      const previewAimbot = Boolean(this.quality.previewAimbotCamera);
      const activeImaging = previewAimbot ? this.quality.aimbotImaging : this.quality.mainImaging;
      this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
      this.renderer.toneMappingExposure = computeImagingExposure(activeImaging);
      if (this.canvas?.style && this.canvas.style.filter !== 'none') {
        this.canvas.style.filter = 'none';
      }
    }

    const simRtEnabled = Boolean(this.quality.simulatedRayTracing);
    const arenaQualityKey = `${this.quality.preset}|${this.quality.planarReflections ? 1 : 0}|${simRtEnabled ? 1 : 0}`;
    if (this.arenaManager && arenaQualityKey !== this.lastArenaQualityKey) {
      this.lastArenaQualityKey = arenaQualityKey;
      // Pass `shadows: true` so ArenaSceneManager never toggles `keyLight.castShadow` (which would
      // invalidate AnalyticLightNode.customCacheKey and recompile all scene materials).
      this.arenaManager.applyQuality({ ...this.quality, shadows: true });
    }
    if (!simRtEnabled) {
      this.floorReflector?.setEnabled(false);
    }

    this.applyZeroLagShadowToggle(shadowsEnabled);
  }

  /**
   * 0ms real-time shadow toggle (0 shader recompiles on WebGPU & WebGL2):
   * modulates `light.shadow.intensity` uniform (1.0 / 0.0) and pauses depth-map updates via `autoUpdate`.
   */
  private applyZeroLagShadowToggle(enabled: boolean): void {
    if (this.scene) {
      for (const child of this.scene.children) {
        const light = child as THREE.Light & { shadow?: THREE.LightShadow };
        if (!light.isLight || !light.shadow || !light.castShadow) continue;
        light.shadow.intensity = enabled ? 1.0 : 0.0;
        light.shadow.autoUpdate = enabled;
        if (enabled || !this.initialShadowMapBaked || !light.shadow.map) {
          light.shadow.needsUpdate = true;
        }
      }
    }
    if (this.webglRenderer) {
      this.webglRenderer.shadowMap.enabled = true;
      this.webglRenderer.shadowMap.autoUpdate = enabled;
      if (enabled || !this.initialShadowMapBaked) {
        this.webglRenderer.shadowMap.needsUpdate = true;
      }
    } else if (this.renderer) {
      this.renderer.shadowMap.enabled = true;
      if ('autoUpdate' in this.renderer.shadowMap) {
        this.renderer.shadowMap.autoUpdate = enabled;
      }
    }
  }

  resize(width: number, height: number, dpr: number): void {
    this.viewportWidth = Math.max(1, Math.round(width));
    this.viewportHeight = Math.max(1, Math.round(height));
    this.viewportDpr = Math.max(0.5, Math.min(2.0, dpr || 1));
    const ratio = this.pixelRatio(this.quality);
    const key = [this.viewportWidth, this.viewportHeight, ratio].join('|');
    if (!this.renderer || key === this.bufferSize) return;
    this.mainCamera.aspect = this.viewportWidth / this.viewportHeight;
    this.mainCamera.updateProjectionMatrix();
    // setPixelRatio also invokes setSize; both Three r175 backends provide an atomic variant.
    if (this.renderer.setDrawingBufferSize) {
      this.renderer.setDrawingBufferSize(this.viewportWidth, this.viewportHeight, ratio);
    } else {
      this.renderer.setPixelRatio(ratio);
      this.renderer.setSize(this.viewportWidth, this.viewportHeight, false);
    }
    this.webglPost?.resize(this.viewportWidth * ratio, this.viewportHeight * ratio);
    this.bufferSize = key;
  }

  private pixelRatio(quality: RenderQualityConfig): number {
    return Math.min(2.25, this.viewportDpr * THREE.MathUtils.clamp(quality.renderScale || 1, 0.5, 1.5));
  }

  private pollWebGlTimerQueries(): void {
    if (!this.webglRenderer || !this.webglTimerExt || this.webglTimerQueries.length === 0) {
      return;
    }
    try {
      const gl = this.webglRenderer.getContext() as WebGL2RenderingContext;
      const disjoint = Boolean(gl.getParameter(this.webglTimerExt.GPU_DISJOINT_EXT));
      while (this.webglTimerQueries.length > 0) {
        const query = this.webglTimerQueries[0];
        const available = Boolean(gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE));
        if (!available) break;
        this.webglTimerQueries.shift();
        if (!disjoint) {
          const elapsedNs = Number(gl.getQueryParameter(query, gl.QUERY_RESULT));
          if (Number.isFinite(elapsedNs) && elapsedNs > 0) {
            const elapsedMs = elapsedNs / 1e6;
            this.webglGpuTimeMs =
              this.webglGpuTimeMs === null
                ? elapsedMs
                : this.webglGpuTimeMs * 0.85 + elapsedMs * 0.15;
          }
        }
        gl.deleteQuery(query);
      }
    } catch {
      // Ignore WebGL2 timer query readback quirks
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
    // A suspended tab did not render a slow frame. Preserve both moving averages.
    const dt = perfStart - (this.lastRenderPerfMs ?? perfStart);
    if (dt > 0 && dt <= 250) {
      this.smoothedFrameMs = this.smoothedFrameMs * 0.9 + dt * 0.1;
      const instFps = 1000 / Math.max(1, this.smoothedFrameMs);
      this.smoothedFps = this.smoothedFps * 0.85 + instFps * 0.15;
    }
    this.lastRenderPerfMs = this.canvas?.ownerDocument?.hidden ? undefined : perfStart;

    const q = frame.quality ?? this.quality;
    const simRtEnabled = Boolean(q.simulatedRayTracing);
    const liveArenaQualityKey = `${q.preset}|${q.planarReflections ? 1 : 0}|${simRtEnabled ? 1 : 0}`;
    if (this.arenaManager && liveArenaQualityKey !== this.lastArenaQualityKey) {
      this.quality = {
        ...q,
        mainImaging: { ...q.mainImaging },
        aimbotImaging: { ...q.aimbotImaging },
      };
      this.lastArenaQualityKey = liveArenaQualityKey;
      this.arenaManager.applyQuality({ ...this.quality, shadows: true });
      this.applyZeroLagShadowToggle(Boolean(this.quality.shadows));
    }
    if (this.quality.shadows !== q.shadows) {
      this.quality.shadows = q.shadows;
      this.applyZeroLagShadowToggle(q.shadows);
    }
    const previewAimbot = Boolean(q.previewAimbotCamera && frame.industrialCamera);
    const activeImaging = previewAimbot ? q.aimbotImaging : q.mainImaging;
    const isHikvision =
      activeImaging.ispProfile === 'hikvision-low-exp' || previewAimbot;
    const exposure = computeImagingExposure(activeImaging);

    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = exposure;
    if (this.canvas?.style && this.canvas.style.filter !== 'none') {
      this.canvas.style.filter = 'none';
    }

    const desiredArenaKey = `${frame.arenaId}|${frame.venueId}`;
    if (this.arenaLoadInFlight === 0 && frame.arenaId && desiredArenaKey !== this.pendingArenaKey) {
      this.pendingArenaKey = desiredArenaKey;
      void this.loadArena(frame.arenaId, frame.venueId);
    }

    const inspectOverride =
      typeof globalThis !== 'undefined'
        ? (globalThis as {
            __SIMMASTER_RENDER_OVERRIDE__?: {
              camera?: RenderFrameState['mainCamera'];
              props?: Partial<RenderPropState>;
            };
          }).__SIMMASTER_RENDER_OVERRIDE__
        : undefined;

    const activeCamPose =
      inspectOverride?.camera ??
      (previewAimbot && frame.industrialCamera ? frame.industrialCamera : frame.mainCamera);
    mujocoCameraToThree(activeCamPose, this.mainCamera);
    // Guarantee sky-dome (r=160) & lab_flat distant horizon (115..160m) never clip in FPV (farM=140) / TPV (farM=160)
    if (this.mainCamera.far < 240) {
      this.mainCamera.far = 240;
      this.mainCamera.updateProjectionMatrix();
    }

    this.pollWebGlTimerQueries();
    let activeGpuTimerQuery: WebGLQuery | null = null;
    if (
      !this.isWebGpuActive &&
      this.webglRenderer &&
      this.webglTimerExt &&
      this.webglTimerQueries.length < 6
    ) {
      try {
        const gl = this.webglRenderer.getContext() as WebGL2RenderingContext;
        const query = gl.createQuery();
        if (query) {
          gl.beginQuery(this.webglTimerExt.TIME_ELAPSED_EXT, query);
          activeGpuTimerQuery = query;
        }
      } catch {
        activeGpuTimerQuery = null;
      }
    }
    const renderWorkStartMs = performance.now();

    try {
      const baseProps = normalizeRenderPropState(frame);
      const effectiveProps = inspectOverride?.props
        ? { ...baseProps, ...inspectOverride.props }
        : baseProps;
      this.arenaManager?.updateFrame(
        this.mainCamera.position,
        effectiveProps,
        frame.projectiles,
        frame.timestampMs,
        this.mainCamera.far,
        activeImaging,
        this.mainCamera,
      );

      this.robotManager?.syncRobots(
        frame.robots,
        frame.timestampMs,
        q.showOverheadHealthBars,
        frame.cameraMode,
        previewAimbot,
        frame.viewedRobotId,
      );

      // Simulated ray-tracing soft planar floor reflection pass (0 cost when disabled / in planar mode)
      if (this.floorReflector) {
        if (simRtEnabled) {
          const activeArenaId = frame.arenaId || this.arenaManager?.getActiveArenaId() || '';
          this.floorReflector.updateAndRender(
            this.renderer as ReflectorRendererLike,
            this.mainCamera,
            {
              isLabFlat: activeArenaId === 'lab_flat',
              isWebGpu: this.isWebGpuActive,
              viewportWidth: this.viewportWidth,
              viewportHeight: this.viewportHeight,
              preset: q.preset,
            },
          );
        } else {
          this.floorReflector.setEnabled(false);
        }
      }

      const wantBloom = Boolean(q.bloom && !previewAimbot);
      const wantMsaa = Boolean(q.msaa);
      const rawBloomStrength = Number.isFinite(activeImaging.bloomStrength)
        ? activeImaging.bloomStrength
        : LIVE_BLOOM_REF_STRENGTH;
      const bloomScale = THREE.MathUtils.clamp(rawBloomStrength / LIVE_BLOOM_REF_STRENGTH, 0, 6.0);
      const bloomStrength = wantBloom ? LIVE_BLOOM_STRENGTH * bloomScale : 0;
      const bloomThreshold = THREE.MathUtils.clamp(
        Number.isFinite(activeImaging.bloomThreshold)
          ? activeImaging.bloomThreshold!
          : LIVE_BLOOM_THRESHOLD,
        0.1,
        4.0,
      );
      const contrast = THREE.MathUtils.clamp(
        Number.isFinite(activeImaging.contrast) ? activeImaging.contrast : 1.0,
        0.5,
        1.6,
      );
      const saturation = THREE.MathUtils.clamp(
        Number.isFinite(activeImaging.saturation) ? activeImaging.saturation : 1.0,
        0.0,
        2.0,
      );
      const gamma = THREE.MathUtils.clamp(
        Number.isFinite(activeImaging.gamma) ? activeImaging.gamma : 1.0,
        0.5,
        1.8,
      );
      const temperature = THREE.MathUtils.clamp(
        Number.isFinite(activeImaging.temperature) ? activeImaging.temperature! : 0.0,
        -0.3,
        0.3,
      );
      const tint = THREE.MathUtils.clamp(
        Number.isFinite(activeImaging.tint) ? activeImaging.tint! : 0.0,
        -0.2,
        0.2,
      );
      const rcasSharpness = isHikvision ? 0.0 : DEFAULT_RCAS_SHARPNESS;

      const wantSmaa = Boolean(q.msaa && q.preset === 'ultra');
      if (this.isWebGpuActive) {
        if (
          this.webGpuBloom &&
          (this.webGpuBloom.msaaEnabled !== wantMsaa || this.webGpuBloom.smaaEnabled !== wantSmaa) &&
          !this.webGpuBloomInitPromise
        ) {
          this.quality.msaa = wantMsaa;
          this.quality.preset = q.preset;
          void this.tryInitWebGpuBloom();
        }
        if (this.webGpuBloom) {
          this.webGpuBloom.bloomStrengthUniform.value = bloomStrength;
          this.webGpuBloom.bloomThresholdUniform.value = bloomThreshold;
          this.webGpuBloom.bloomRadiusUniform.value = LIVE_BLOOM_RADIUS;
          this.webGpuBloom.contrastUniform.value = contrast;
          this.webGpuBloom.saturationUniform.value = saturation;
          this.webGpuBloom.gammaUniform.value = gamma;
          this.webGpuBloom.temperatureUniform.value = temperature;
          this.webGpuBloom.tintUniform.value = tint;
          this.webGpuBloom.exposureUniform.value = exposure;
          this.webGpuBloom.sharpnessUniform.value = rcasSharpness;
          this.webGpuBloom.postProcessing.render();
          if (this.retiredWebGpuBloom) {
            const retired = this.retiredWebGpuBloom;
            this.retiredWebGpuBloom = null;
            queueMicrotask(() => {
              try {
                retired.disposeResources();
              } catch {
                // ignore already-disposed resources
              }
            });
          }
        } else {
          this.renderer.render(this.scene, this.mainCamera);
        }
      } else {
        if (this.webglPost && this.webglPost.msaaEnabled !== wantMsaa) {
          this.quality.msaa = wantMsaa;
          this.initWebGl2Bloom();
        }
        if (this.webglPost) {
          this.webglPost.setImaging({
            bloomStrength, bloomThreshold, gamma, saturation, contrast, temperature, tint, exposure, rcasSharpness,
          });
          this.webglPost.render();
        } else {
          this.renderer.render(this.scene, this.mainCamera);
        }
      }
    } finally {
      if (activeGpuTimerQuery && this.webglRenderer && this.webglTimerExt) {
        try {
          const gl = this.webglRenderer.getContext() as WebGL2RenderingContext;
          gl.endQuery(this.webglTimerExt.TIME_ELAPSED_EXT);
          this.webglTimerQueries.push(activeGpuTimerQuery);
        } catch {
          // Ignore timer query finalization failures
        }
      }
      const renderWorkElapsedMs = performance.now() - renderWorkStartMs;
      if (Number.isFinite(renderWorkElapsedMs) && renderWorkElapsedMs > 0) {
        this.smoothedRenderWorkMs =
          this.smoothedRenderWorkMs === null
            ? renderWorkElapsedMs
            : this.smoothedRenderWorkMs * 0.85 + renderWorkElapsedMs * 0.15;
      }
    }

    if (!this.hasRenderedFrame) {
      this.presentation.submitted(
        this.webglRenderer?.getContext() as WebGL2RenderingContext | undefined,
        this.webgpuRenderer?.backend?.device?.queue,
      );
    }
    this.initialShadowMapBaked = true;
    this.hasRenderedFrame = true;
    this.renderedInCurrentTick = true;
    this.arenaManager?.notifyFrameRendered();
    queueMicrotask(() => {
      this.renderedInCurrentTick = false;
    });

    const renderInfo = this.renderer.info?.render;
    if (renderInfo) {
      // WebGPURenderer reports per-frame draw calls in `render.drawCalls` (`render.calls` is cumulative);
      // WebGLRenderer reports per-frame draw calls in `render.calls`.
      this.lastDrawCalls = renderInfo.drawCalls ?? renderInfo.calls ?? this.lastDrawCalls;
      this.lastTriangles = renderInfo.triangles ?? this.lastTriangles;
    }

    // Secondary offscreen industrial camera capture & compressed stream (MJPEG / WebCodecs H.264)
    if (frame.industrialCamera && this.industrialStreamer.getConfig().enabled) {
      const cameraRobotId = frame.viewedRobotId ?? frame.robots.find(r => r.isLocalPlayer)?.robotId ?? null;
      const effectiveAimbotImaging: CameraImagingPreset =
        Number.isFinite(q.aimbotImaging.exposureMs) || !Number.isFinite(q.aimbotExposureMs)
          ? q.aimbotImaging
          : { ...q.aimbotImaging, exposureMs: q.aimbotExposureMs };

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
        effectiveAimbotImaging,
        this.webglRenderer,
        perfStart,
        webGpuHandle,
        cameraRobotId,
        this.arenaManager?.getProjectileRenderer(),
        simRtEnabled ? camera => {
          const { width, height } = this.industrialStreamer.getConfig();
          this.floorReflector?.updateAndRender(this.renderer as ReflectorRendererLike, camera, {
            isLabFlat: frame.arenaId === 'lab_flat', isWebGpu: this.isWebGpuActive,
            viewportWidth: width, viewportHeight: height, preset: q.preset,
          });
        } : undefined,
        q.msaa ? 4 : 0,
      );
    }
  }

  private presentCurrentSceneForSnapshot(): boolean {
    if (this.disposed || this.contextLost || !this.renderer || !this.scene || !this.canvas) {
      return false;
    }
    if (this.renderedInCurrentTick) return true;
    try {
      if (this.isWebGpuActive) {
        if (this.webGpuBloom) {
          this.webGpuBloom.postProcessing.render();
        } else {
          this.renderer.render(this.scene, this.mainCamera);
        }
      } else if (this.webglPost) {
        this.webglPost.render();
      } else {
        this.renderer.render(this.scene, this.mainCamera);
      }
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Synchronously copies the last rendered 3D frame into a 2D overlay canvas so arena/backend
   * transitions can pin the outgoing visual seamlessly until 2 new frames render (zero black flash).
   */
  drawLastFrameToCanvas(target: HTMLCanvasElement): boolean {
    if (!this.hasRenderedFrame || !this.canvas || this.disposed || this.contextLost) return false;
    if (this.canvas.width <= 0 || this.canvas.height <= 0) return false;
    if (!this.presentCurrentSceneForSnapshot()) return false;
    try {
      if (target.width !== this.canvas.width || target.height !== this.canvas.height) {
        target.width = this.canvas.width;
        target.height = this.canvas.height;
      }
      const ctx = target.getContext('2d');
      if (!ctx) return false;
      ctx.drawImage(this.canvas, 0, 0, target.width, target.height);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Captures the last rendered 3D frame as a data URL for freeze-frame cross-fade overlays.
   */
  captureFreezeFrameDataUrl(
    mimeType: 'image/jpeg' | 'image/png' = 'image/jpeg',
    quality = 0.92,
  ): string | null {
    if (!this.hasRenderedFrame || !this.canvas || this.disposed || this.contextLost) return null;
    if (this.canvas.width <= 0 || this.canvas.height <= 0) return null;
    if (!this.presentCurrentSceneForSnapshot()) return null;
    try {
      return this.canvas.toDataURL(mimeType, quality);
    } catch {
      return null;
    }
  }

  getIndustrialCameraSource(): IIndustrialCameraSource | null {
    return this.industrialStreamer;
  }

  getStats(): RenderStats {
    const measuredRenderWorkMs =
      this.webglGpuTimeMs !== null && this.webglGpuTimeMs > 0
        ? this.webglGpuTimeMs
        : this.smoothedRenderWorkMs !== null && this.smoothedRenderWorkMs > 0
          ? this.smoothedRenderWorkMs
          : null;
    return {
      backendId: this._id,
      backendBadge: this.backendBadge,
      gpuName: this.gpuName,
      gpuSource: this.gpuSource,
      fps: Math.round(this.smoothedFps * 10) / 10,
      frameTimeMs: Math.round(this.smoothedFrameMs * 100) / 100,
      gpuUtilizationPct: null,
      renderWorkMs:
        measuredRenderWorkMs !== null ? Math.round(measuredRenderWorkMs * 100) / 100 : null,
      drawCalls: this.lastDrawCalls,
      triangles: this.lastTriangles,
      activeArenaId: this.arenaManager?.getActiveArenaId() ?? '',
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.webGpuAttempt?.dispose();
    this.presentation.reset(this.webglRenderer?.getContext() as WebGL2RenderingContext | undefined);
    this.teardownResources();
  }

  private teardownResources(): void {
    if (this.canvas) {
      this.canvas.ownerDocument?.removeEventListener('visibilitychange', this.resetFrameClock);
      this.canvas.removeEventListener('webglcontextlost', this.handleContextLost, false);
      this.canvas.removeEventListener('webglcontextrestored', this.handleContextRestored, false);
      if (this.canvas.style) {
        this.canvas.style.filter = 'none';
      }
      this.canvas = null;
    }

    if (this.webglRenderer && this.webglTimerQueries.length > 0) {
      try {
        const gl = this.webglRenderer.getContext() as WebGL2RenderingContext;
        for (const q of this.webglTimerQueries) {
          gl.deleteQuery(q);
        }
      } catch {
        // ignore timer query cleanup errors
      }
    }
    this.webglTimerQueries = [];
    this.webglTimerExt = null;
    this.webglGpuTimeMs = null;
    this.smoothedRenderWorkMs = null;

    this.industrialStreamer.dispose();
    this.staged?.cancel();
    this.webglPost?.dispose();
    this.webGpuBloom?.disposeResources();
    this.retiredWebGpuBloom?.disposeResources();
    this.floorReflector?.dispose();
    this.robotManager?.dispose();
    this.arenaManager?.dispose();
    this.pmremGenerator?.dispose();

    if (this.webgpuRenderer) {
      this.webgpuRenderer.backend?.device?.removeEventListener?.('uncapturederror', this.handleWebGpuError);
      disposeWebGpuRendererCleanly(this.webgpuRenderer);
    } else if (this.webglRenderer) {
      const glRenderer = this.webglRenderer;
      try {
        glRenderer.dispose();
      } catch {
        // ignore partial WebGL dispose errors
      }
      releaseWebGlContext(glRenderer.domElement, () => {
        try {
          if (!glRenderer.getContext().isContextLost?.()) glRenderer.forceContextLoss?.();
        } catch {
          // ignore environments without WEBGL_lose_context
        }
      });
    } else if (this.renderer) {
      try {
        this.renderer.dispose();
      } catch {
        // ignore partial renderer dispose errors
      }
    }

    this.loader.dispose();

    this.webglPost = null;
    this.webGpuBloom = null;
    this.retiredWebGpuBloom = null;
    this.webGpuBloomInitPromise = null;
    this.webGpuBloomSwapSeq += 1;
    this.hasRenderedFrame = false;
    this.renderedInCurrentTick = false;
    this.lastArenaQualityKey = '';
    this.lastPrewarmedPipelineSig = '';
    this.lastPrewarmedVenueSignature = '';
    this.lastPrewarmedRobotsSignature = '';
    this.isWebGpuActive = false;
    this.floorReflector = null;
    this.robotManager = null;
    this.arenaManager = null;
    this.pmremGenerator = null;
    this.webgpuRenderer = null;
    this.renderer = null;
    this.webglRenderer = null;
    this.scene = null;
  }
}

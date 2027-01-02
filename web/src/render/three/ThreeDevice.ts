import * as THREE from 'three';
import { registerEmitterMapping, registerWebGlEmitterMapping } from './EmitterToneMapping';
import { beginWebGpuAttempt, type WebGpuAttempt } from '../WebGpuRecovery';
import type { RenderQualityConfig } from '@/contracts';
import type { PmremGeneratorLike } from '../ArenaEnvironmentAndLighting';
import type { WebGpuTslModules } from '../industrial/WebGpuCameraPost';
import { trackShadowBindings, type WebGpuShadowNodes } from '../WebGpuShadowBindings';
import { cancelWebGlRelease, releaseWebGlContext } from '../WebGlContextRelease';
import { computeImagingExposure } from './CameraImaging';

export interface UnifiedRenderer {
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

export interface ThreeScene {
  renderer: UnifiedRenderer;
  scene: THREE.Scene;
  mainCamera: THREE.PerspectiveCamera;
}

interface GpuAdapterInfoLike {
  description?: string;
  device?: string;
  vendor?: string;
  architecture?: string;
}

interface WebGpuRendererLike extends UnifiedRenderer {
  library: import('three/webgpu').WebGPURenderer['library'];
  init(): Promise<unknown>;
  onDeviceLost?: (info: { message?: string }) => void;
  _getFallback?: unknown;
  _nodes?: WebGpuShadowNodes;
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
  } catch { /* intentionally ignored: readonly callback */ }
  try {
    renderer.dispose();
  } catch { /* intentionally ignored: partial WebGPU dispose errors */ }
  try {
    renderer.backend?.context?.unconfigure?.();
  } catch { /* intentionally ignored: canvas context unconfigure errors */ }
  try {
    renderer.backend?.device?.destroy?.();
  } catch { /* intentionally ignored: gPUDevice destroy errors */ }
}

function formatGpuAdapterInfo(info?: GpuAdapterInfoLike | null): string | null {
  if (!info) return null;
  const label =
    info.description ||
    [info.vendor, info.architecture, info.device].filter(Boolean).join(' ');
  return label && label.trim().length > 0 ? label.trim() : null;
}

const GL_BYTE = 0x1400;
const GL_UNSIGNED_BYTE = 0x1401;
const GL_SHORT = 0x1402;
const GL_UNSIGNED_SHORT = 0x1403;
const patchedWebGlContexts = new WeakSet<object>();

/**
 * Many GPU architectures and graphics backends lack native 3-component 8-bit and
 * 16-bit integer vertex formats (`*x3`), forcing drivers to perform per-draw CPU
 * vertex translation on quantized geometry. Three.js WebGPU already promotes
 * `itemSize === 3` integer buffers to `*x4`, whereas WebGL2 passes `size = 3`.
 * Whenever a 4-component fetch fits strictly within the vertex stride
 * (`offset + 4 * elemBytes <= stride`), promote `size = 3` to `size = 4` so
 * WebGL2 fetches 4-lane hardware formats directly with zero extra VRAM; per the
 * WebGL2/GLES3 spec, `vec3` vertex inputs ignore the 4th lane.
 */
export function patchWebGl2PackedVec3VertexFormat(
  gl: Pick<WebGL2RenderingContext, 'vertexAttribPointer'> | null | undefined,
): void {
  if (!gl || typeof gl.vertexAttribPointer !== 'function' || patchedWebGlContexts.has(gl)) return;
  const original = gl.vertexAttribPointer;
  patchedWebGlContexts.add(gl);
  gl.vertexAttribPointer = function patchedVertexAttribPointer(
    index: number,
    size: number,
    type: number,
    normalized: boolean,
    stride: number,
    offset: number,
  ): void {
    let effectiveSize = size;
    if (size === 3 && stride > 0 && offset >= 0) {
      const elemBytes =
        type === GL_SHORT || type === GL_UNSIGNED_SHORT
          ? 2
          : type === GL_BYTE || type === GL_UNSIGNED_BYTE
            ? 1
            : 0;
      if (elemBytes > 0 && offset + 4 * elemBytes <= stride) {
        effectiveSize = 4;
      }
    }
    original.call(this, index, effectiveSize, type, normalized, stride, offset);
  };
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
  } catch { /* intentionally ignored: webGL parameter query failures */ }
  return 'WebGL2 GPU';
}

/** One device per canvas. The viewport alone owns retries on a different surface. */
export class ThreeDevice {
  private webGpuAttempt: WebGpuAttempt | null = null;
  private webgpuRenderer: WebGpuRendererLike | null = null;
  private webglRenderer: THREE.WebGLRenderer | null = null;
  private pendingDisposeWebgl: THREE.WebGLRenderer | null = null;
  private readonly inFlightWebGlCompiles = new Set<Promise<unknown>>();
  private webGpuTslModules: WebGpuTslModules | null = null;
  private pmremGenerator: PmremGeneratorLike | null = null;
  private maxAnisotropy = 16;
  private adapter = 'Unknown GPU';
  private badge = 'Three.js · WebGL2';
  private disposed = false;

  constructor(private readonly deviceLost: (message: string) => void) {}

  get webgl(): THREE.WebGLRenderer | null { return this.webglRenderer; }
  get isWebGpu(): boolean { return this.webgpuRenderer !== null; }
  get webGpuModules(): WebGpuTslModules | null { return this.webGpuTslModules; }
  get queue(): GPUQueue | undefined { return this.webgpuRenderer?.backend?.device?.queue; }
  get pmrem(): PmremGeneratorLike | null { return this.pmremGenerator; }
  get anisotropy(): number { return this.maxAnisotropy; }
  get gpuName(): string { return this.adapter; }
  get backendBadge(): string { return this.badge; }

  private readonly handleWebGpuError = (event: GPUUncapturedErrorEvent) => {
    // WebGPU validation failures can reject a submission without throwing in render().
    this.deviceLost(event.error.message);
  };

  ready(): void { this.webGpuAttempt?.ready(); }

  async openWebGpu(canvas: HTMLCanvasElement, quality: () => RenderQualityConfig): Promise<UnifiedRenderer | null> {
    if (this.disposed) return null;
    if (typeof navigator === 'undefined' || !('gpu' in navigator) || !navigator.gpu) {
      return null;
    }

    this.webGpuAttempt = beginWebGpuAttempt();
    if (!this.webGpuAttempt) return null;
    let webgpuRenderer: WebGpuRendererLike | null = null;

    try {
      // Parallelize WebGPU core + TSL + BloomNode (+ SMAANode on Ultra) dynamic imports up-front so
      // the 3-hop module waterfall collapses into 1 parallel fetch overlapping with requestAdapter/requestDevice.
      const webgpuModPromise = import('three/webgpu');
      const tslModPromise = import('three/tsl');
      const warmPostImports: Array<Promise<unknown>> = [
        tslModPromise,
        import('three/examples/jsm/tsl/display/BloomNode.js'),
      ];
      if (quality().msaa && quality().preset === 'ultra') {
        warmPostImports.push(import('three/examples/jsm/tsl/display/SMAANode.js'));
      }
      void Promise.allSettled(warmPostImports);
      const [webgpuMod, tslMod] = await Promise.all([webgpuModPromise, tslModPromise]);
      if (this.disposed) return null;
      this.webGpuTslModules = { webgpu: webgpuMod, tsl: tslMod };

      webgpuRenderer = new webgpuMod.WebGPURenderer({
        canvas,
        antialias: quality().msaa,
        powerPreference: 'high-performance',
      }) as unknown as WebGpuRendererLike;

      // Three r175 otherwise tries WebGL on the very same canvas when Dawn
      // fails after getContext('webgpu'). Only the viewport owns fallback.
      registerEmitterMapping(webgpuRenderer.library, tslMod);
      webgpuRenderer._getFallback = null;
      webgpuRenderer.onDeviceLost = info => this.deviceLost(info.message || 'WebGPU device lost');
      await webgpuRenderer.init();
      if (this.disposed) {
        disposeWebGpuRendererCleanly(webgpuRenderer);
        return null;
      }

      const backend = webgpuRenderer.backend;
      if (!backend?.isWebGPUBackend) {
        disposeWebGpuRendererCleanly(webgpuRenderer);
        this.webGpuAttempt.dispose();
        return null;
      }

      void backend.device?.lost?.then(info => {
        if (this.webgpuRenderer === webgpuRenderer) this.deviceLost(info.message || 'WebGPU device lost');
      });
      backend.device?.addEventListener?.('uncapturederror', this.handleWebGpuError);
      const syncAdapterName = formatGpuAdapterInfo(backend.device?.adapterInfo);

      // Keep shadowMap.enabled permanently true after init so toggling real-time shadows
      // modulates light.shadow.intensity + autoUpdate in 0 ms with 0 WGSL recompiles.
      webgpuRenderer.outputColorSpace = THREE.SRGBColorSpace;
      webgpuRenderer.toneMapping = THREE.ACESFilmicToneMapping;
      webgpuRenderer.toneMappingExposure = computeImagingExposure(quality().mainImaging);
      webgpuRenderer.shadowMap.enabled = true;
      webgpuRenderer.shadowMap.type = THREE.PCFSoftShadowMap;

      if (webgpuRenderer._nodes) trackShadowBindings(webgpuRenderer._nodes);
      this.badge = 'Three.js · WebGPU';
      this.adapter = syncAdapterName ?? 'WebGPU Adapter';

      const WebGpuPmremCtor = (webgpuMod as unknown as {
        PMREMGenerator?: new (r: unknown) => PmremGeneratorLike;
      }).PMREMGenerator;
      if (WebGpuPmremCtor) {
        this.pmremGenerator = new WebGpuPmremCtor(webgpuRenderer);
      }
      this.webgpuRenderer = webgpuRenderer;
      return webgpuRenderer;
    } catch (err) {
      webgpuRenderer?.backend?.device?.removeEventListener?.('uncapturederror', this.handleWebGpuError);
      disposeWebGpuRendererCleanly(webgpuRenderer);
      this.webGpuAttempt?.dispose();
      if (!this.disposed) throw err;
      return null;
    }
  }

  openWebGl2(canvas: HTMLCanvasElement, quality: RenderQualityConfig): UnifiedRenderer {
    const glRenderer = new THREE.WebGLRenderer({
      canvas,
      antialias: quality.msaa,
      powerPreference: 'high-performance',
      alpha: false,
      stencil: false,
      preserveDrawingBuffer: false,
    });

    registerWebGlEmitterMapping();
    cancelWebGlRelease(canvas);
    patchWebGl2PackedVec3VertexFormat(glRenderer.getContext?.() as WebGL2RenderingContext | undefined);
    // Three.js WebGLRenderer.compileAsync polls materials with an uncancellable setTimeout(10ms)
    // that reads `properties.get(mat).currentProgram.isReady()`. Disposing glRenderer while
    // compileAsync is still in flight resets `properties` to an empty WeakMap and triggers an
    // uncaught TypeError from the orphan timer. Track in-flight compiles and defer teardown until
    // they drain.
    if (typeof glRenderer.compileAsync === 'function') {
      const rawCompileAsync = glRenderer.compileAsync.bind(glRenderer);
      glRenderer.compileAsync = (scene, camera, targetScene) => {
        if (this.disposed) return Promise.resolve(scene);
        const pending = Promise.resolve(rawCompileAsync(scene, camera, targetScene));
        this.inFlightWebGlCompiles.add(pending);
        void pending.finally(() => {
          this.inFlightWebGlCompiles.delete(pending);
          if (this.disposed && this.inFlightWebGlCompiles.size === 0) {
            this.finalizeWebGlDispose();
          }
        });
        return pending;
      };
    }
    glRenderer.outputColorSpace = THREE.SRGBColorSpace;
    glRenderer.toneMapping = THREE.ACESFilmicToneMapping;
    glRenderer.toneMappingExposure = computeImagingExposure(quality.mainImaging);
    // Keep shadowMap.enabled constant; modulate shadows via light.shadow.intensity + shadowMap.autoUpdate.
    glRenderer.shadowMap.enabled = true;
    glRenderer.shadowMap.type = THREE.PCFSoftShadowMap;

    this.webglRenderer = glRenderer;
    this.maxAnisotropy = Math.min(16, Math.max(1, glRenderer.capabilities?.getMaxAnisotropy?.() ?? 16));
    this.adapter = detectWebGlGpuName(glRenderer);
    this.pmremGenerator = new THREE.PMREMGenerator(glRenderer);
    return glRenderer as unknown as UnifiedRenderer;
  }

  private finalizeWebGlDispose(): void {
    const glRenderer = this.pendingDisposeWebgl;
    if (!glRenderer) return;
    this.pendingDisposeWebgl = null;
    try {
      glRenderer.dispose();
    } catch { /* intentionally ignored: partial WebGL dispose errors */ }
    releaseWebGlContext(glRenderer.domElement, () => {
      try {
        if (!glRenderer.getContext().isContextLost?.()) glRenderer.forceContextLoss?.();
      } catch { /* intentionally ignored: environments without WEBGL_lose_context */ }
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.webGpuAttempt?.dispose();
    this.pmremGenerator?.dispose();

    if (this.webgpuRenderer) {
      this.webgpuRenderer.backend?.device?.removeEventListener?.('uncapturederror', this.handleWebGpuError);
      disposeWebGpuRendererCleanly(this.webgpuRenderer);
    } else if (this.webglRenderer) {
      this.pendingDisposeWebgl = this.webglRenderer;
      if (this.inFlightWebGlCompiles.size === 0) {
        this.finalizeWebGlDispose();
      }
    }
    this.pmremGenerator = null;
    this.webgpuRenderer = null;
    this.webglRenderer = null;
    this.webGpuTslModules = null;
  }
}

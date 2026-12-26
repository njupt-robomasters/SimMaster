import {
  DEFAULT_RENDER_QUALITY,
  type EngineStatePushPayload,
  type IIndustrialCameraSource,
  type IRenderBackend,
  type RenderBackendId,
  type RenderFrameState,
  type RenderQualityConfig,
  type RenderStats,
  type RenderStatus,
} from '@/contracts';
import { offlineLogger } from '@/logging';
import { localEngineClient } from '@/net';

export interface RenderRayFallbackEvent {
  reason: string;
  hwRtCapable: boolean;
  rayTracing: string;
}

export interface RenderStatusWithFallback extends RenderStatus {
  event?: string;
  rayFallback?: RenderRayFallbackEvent;
}

export interface RenderShmFrame {
  width: number;
  height: number;
  stride?: number;
  frameSeq?: string;
  timestampNs?: string;
  /** Raw tightly packed pixel buffer (length === width * height * 4) */
  data?: Uint8Array | ArrayBuffer;
  /** Alias emitted by Electron preload (`desktop/src/preload.cjs`) */
  pixels?: Uint8Array | ArrayBuffer;
  /** Default 'bgra' (native render DXGI/Vulkan swapchain format) */
  pixelFormat?: 'bgra' | 'rgba' | 'bgra8' | 'rgba8';
  /** Alias emitted by Electron preload (`desktop/src/preload.cjs`) */
  format?: 'bgra' | 'rgba' | 'bgra8' | 'rgba8';
  /** Optional native API label, e.g. "Render · D3D12" or "Render · Vulkan" */
  backendName?: string;
  gpuName?: string;
  frameTimeMs?: number;
  /** Optional real per-frame render work duration in ms reported by native render. */
  renderWorkMs?: number;
  /** Optional real GPU utilization percentage (0..100) reported by native render. */
  gpuUtilizationPct?: number;
  drawCalls?: number;
  triangles?: number;
}

export interface RenderConfigureRequest {
  width: number;
  height: number;
  quality: RenderQualityConfig;
  arenaId?: string;
  venueId?: string;
}

export interface RenderEngineTransport {
  isConnected(): boolean;
  sendRequest<TReq, TResp>(type: string, payload: TReq, timeoutMs?: number): Promise<TResp>;
  sendEnvelope?<T>(envelope: { type: string; payload: T }): boolean;
  onStatePush(listener: (push: EngineStatePushPayload) => void): () => void;
}

let defaultRenderEngineTransport: RenderEngineTransport | null = null;

/**
 * Registers the active runtime's connected `LocalEngineClient` so `RenderShmBackend`
 * instances constructed through `RenderBackendRegistry` forward camera/robot/prop frames
 * over the live engine WebSocket rather than an unconnected module singleton.
 */
export function setDefaultRenderEngineTransport(
  transport: RenderEngineTransport | null,
): void {
  defaultRenderEngineTransport = transport;
}

export interface RenderShmBackendOptions {
  engineClient?: RenderEngineTransport;
  onRayFallback?: (event: RenderRayFallbackEvent) => void;
}

import type { DesktopClearCacheResult } from '@/identity/webCacheCleaner';

export interface SimMasterDesktopBridge {
  readonly isElectron?: boolean;
  readonly platform?: string;
  readonly versions?: { electron: string; chrome: string; node: string };
  getGpuList?: () => Promise<{
    adapters: import('@/contracts').GpuAdapterInfo[];
    currentPreference: import('@/contracts').GpuPreference;
    selectedAdapterId: string | null;
  }>;
  saveGpuPreference?: (
    preference: import('@/contracts').GpuPreference,
    adapterId?: string | null
  ) => Promise<{ ok: boolean; relaunching?: boolean }>;
  setGpuPreferenceAndRestart?: (
    preference: import('@/contracts').GpuPreference,
    adapterId?: string | null
  ) => Promise<{ ok: boolean; relaunching?: boolean }>;
  readonly hasDirectRenderShm?: boolean;
  isDirectRenderShmOpen?: () => boolean;
  openDirectRenderShm?: (
    shmName: string,
    width: number,
    height: number,
    slotBytes: number,
    options?: { convertToRgba?: boolean }
  ) =>
    | { ok: boolean; direct?: boolean; reused?: boolean; error?: string | null }
    | Promise<{ ok: boolean; direct?: boolean; reused?: boolean; error?: string | null }>;
  closeDirectRenderShm?: () => { ok: boolean } | Promise<{ ok: boolean }>;
  pollRenderFrame?: (options?: { replayIfNoNew?: boolean }) => RenderShmFrame | null;
  openRenderShm?: (
    shmName: string,
    width: number,
    height: number,
    slotBytes: number,
    options?: { convertToRgba?: boolean; targetFps?: number }
  ) => Promise<{ ok: boolean; error?: string }>;
  closeRenderShm?: () => Promise<{ ok: boolean }>;
  onRenderFrame?: (cb: (frame: RenderShmFrame) => void) => (() => void) | void;
  ackRenderFrame?: () => void;
  requestRenderFrameReplay?: () => void;
  sendRenderFrameState?: (frame: RenderFrameState) => void;
  configureRender?: (opts: RenderConfigureRequest) => Promise<unknown> | void;
  onRenderRayFallback?: (cb: (event: RenderRayFallbackEvent) => void) => (() => void) | void;
  notifyRenderRayFallback?: (event: RenderRayFallbackEvent) => void;
  toggleFullscreen?: () => Promise<{ fullscreen: boolean }>;
  registerProtocolStatus?: () => Promise<{ scheme: string; registered: boolean }>;
  onDeepLink?: (
    cb: (payload: { url: string; action: string; params: Record<string, string> }) => void
  ) => () => void;
  getEngineEndpoint?: () => Promise<{ host: string; port: number; wsUrl: string; healthUrl: string }>;
  clearCache?: () => Promise<DesktopClearCacheResult>;
}

declare global {
  interface Window {
    simmasterDesktop?: SimMasterDesktopBridge;
  }
}

const VERT_SRC = `#version 300 es
precision highp float;
out vec2 vUv;
void main() {
  vec2 pos = vec2(
    (gl_VertexID == 1) ? 3.0 : -1.0,
    (gl_VertexID == 2) ? 3.0 : -1.0
  );
  vUv = vec2(pos.x * 0.5 + 0.5, 0.5 - pos.y * 0.5);
  gl_Position = vec4(pos, 0.0, 1.0);
}
`;

const FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uFrameTex;
uniform float uSwapBR;
out vec4 fragColor;
void main() {
  vec4 c = texture(uFrameTex, vUv);
  fragColor = uSwapBR > 0.5 ? vec4(c.b, c.g, c.r, 1.0) : vec4(c.r, c.g, c.b, 1.0);
}
`;

function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader);
    return null;
  }
  return shader;
}

const RENDER_PIXEL_BUDGET = 1920 * 1080;

/**
 * Matches `RenderSettings.ComputeInternalRenderSize` (1080p budget = 2,073,600 px).
 * Viewports within budget render 1:1; higher-DPI displays cap the SHM surface to aspect-exact
 * 1080p budget while WebGL2's `GL_LINEAR` full-screen quad upscales cleanly to physical canvas pixels.
 */
export function computeRenderSurfaceSize(
  outputWidth: number,
  outputHeight: number,
): { width: number; height: number } {
  const width = Math.min(7680, Math.max(64, Math.round(outputWidth || 1280)));
  const height = Math.min(4320, Math.max(64, Math.round(outputHeight || 720)));
  const pixels = width * height;
  if (pixels <= RENDER_PIXEL_BUDGET) {
    return { width, height };
  }
  const scale = Math.sqrt(RENDER_PIXEL_BUDGET / pixels);
  const rw = Math.min(width, Math.max(64, Math.round(width * scale) & ~1));
  const rh = Math.min(height, Math.max(64, Math.round(height * scale) & ~1));
  return { width: rw, height: rh };
}

function sanitizeNativeBackendBadge(name: string): string {
  return name.replace(/\bRender\b/gi, '光追渲染器');
}

function cloneQuality(quality: RenderQualityConfig): RenderQualityConfig {
  return {
    ...quality,
    mainImaging: { ...quality.mainImaging },
    aimbotImaging: { ...quality.aimbotImaging },
  };
}

/**
 * Native render shared-memory client backend (`IRenderBackend`).
 * Zero Three.js dependency: draws incoming BGRA/RGBA frames pushed from the Electron
 * `window.simmasterDesktop.onRenderFrame` bridge directly onto the target `<canvas>`
 * via GPU-swizzled WebGL2 blit (with Canvas 2D fallback), and forwards live scene state
 * & physical-pixel viewport/imaging settings to `SimMaster.Engine` -> `render`.
 */
export class RenderShmBackend implements IRenderBackend {
  readonly id: RenderBackendId = 'render-shm';

  private readonly engineClient: RenderEngineTransport;
  private readonly rayFallbackListeners = new Set<(event: RenderRayFallbackEvent) => void>();

  private canvas: HTMLCanvasElement | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private glProgram: WebGLProgram | null = null;
  private glVao: WebGLVertexArrayObject | null = null;
  private glTexture: WebGLTexture | null = null;
  private glSwapLoc: WebGLUniformLocation | null = null;
  private glTexWidth = 0;
  private glTexHeight = 0;

  private ctx2d: CanvasRenderingContext2D | null = null;
  private rgbaScratch: Uint8ClampedArray | null = null;
  private imageData2d: ImageData | null = null;
  private lastPresentedBytes: Uint8Array | null = null;
  private lastPresentedWidth = 0;
  private lastPresentedHeight = 0;
  private lastPresentedIsBgra = true;

  private unsubscribeBridge: (() => void) | null = null;
  private unsubscribeRayFallbackBridge: (() => void) | null = null;
  private unsubscribeEnginePush: (() => void) | null = null;
  private quality: RenderQualityConfig = cloneQuality(DEFAULT_RENDER_QUALITY);
  private activeArenaId = '';
  private activeVenueId = '';
  private physicalCanvasWidth = 1280;
  private physicalCanvasHeight = 720;
  private viewportWidth = 1280;
  private viewportHeight = 720;

  private backendBadge = '光追渲染器 · D3D12/Vulkan';
  private gpuName = '光追渲染器 GPU';
  private smoothedFps = 0;
  private smoothedFrameMs = 0;
  private nativeGpuUtilizationPct: number | null = null;
  private smoothedRenderWorkMs: number | null = null;
  private lastDrawCalls = 0;
  private lastTriangles = 0;
  private lastFrameArrivalMs = 0;
  private receivedFrameCount = 0;
  private lastRayFallback: RenderRayFallbackEvent | null = null;
  private lastRayFallbackKey = '';

  private frameSyncInFlight = false;
  private queuedFrameState: RenderFrameState | null = null;
  private lastFrameEnvelopeMs = 0;
  private lastDesktopFrameIpcMs = -Infinity;
  private lastSentEngineConfigSig = '';
  private disposed = false;

  constructor(options: RenderShmBackendOptions = {}) {
    this.engineClient = options.engineClient ?? defaultRenderEngineTransport ?? localEngineClient;
    if (options.onRayFallback) {
      this.rayFallbackListeners.add(options.onRayFallback);
    }
  }

  async init(canvas: HTMLCanvasElement, quality: RenderQualityConfig): Promise<void> {
    this.canvas = canvas;
    this.quality = cloneQuality(quality);

    const dpr =
      typeof window !== 'undefined' &&
      Number.isFinite(window.devicePixelRatio) &&
      window.devicePixelRatio > 0
        ? window.devicePixelRatio
        : 1;
    const rect =
      typeof canvas.getBoundingClientRect === 'function' ? canvas.getBoundingClientRect() : null;
    if (rect && rect.width > 0 && rect.height > 0) {
      this.physicalCanvasWidth = Math.max(1, Math.round(rect.width * dpr));
      this.physicalCanvasHeight = Math.max(1, Math.round(rect.height * dpr));
    } else {
      this.physicalCanvasWidth = Math.max(1, Math.round(canvas.width || 1280));
      this.physicalCanvasHeight = Math.max(1, Math.round(canvas.height || 720));
    }
    const capped = computeRenderSurfaceSize(this.physicalCanvasWidth, this.physicalCanvasHeight);
    this.viewportWidth = capped.width;
    this.viewportHeight = capped.height;

    if (!this.tryInitWebGl2Blit(canvas)) {
      this.ctx2d = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
    }

    const bridge = typeof window !== 'undefined' ? window.simmasterDesktop : undefined;
    const directPollOpen = Boolean(
      bridge &&
        typeof bridge.pollRenderFrame === 'function' &&
        (typeof bridge.isDirectRenderShmOpen === 'function'
          ? bridge.isDirectRenderShmOpen()
          : bridge.hasDirectRenderShm !== false),
    );
    if (directPollOpen && bridge?.pollRenderFrame) {
      const initialFrame = bridge.pollRenderFrame({ replayIfNoNew: true });
      if (initialFrame) {
        this.pushFrame(initialFrame, false);
      }
    } else if (bridge?.onRenderFrame) {
      const unsub = bridge.onRenderFrame((shmFrame) => {
        this.pushFrame(shmFrame, true);
      });
      if (typeof unsub === 'function') {
        this.unsubscribeBridge = unsub;
      }
      bridge.requestRenderFrameReplay?.();
    }

    if (bridge?.onRenderRayFallback) {
      const unsubRf = bridge.onRenderRayFallback((ev) => {
        this.handleRayFallback(ev, /* fromDesktopIpc */ true);
      });
      if (typeof unsubRf === 'function') {
        this.unsubscribeRayFallbackBridge = unsubRf;
      }
    }

    if (typeof this.engineClient.onStatePush === 'function') {
      this.unsubscribeEnginePush = this.engineClient.onStatePush((push) => {
        const sr = push?.render as RenderStatusWithFallback | undefined;
        if (!sr) return;
        if (sr.backendName) this.backendBadge = sanitizeNativeBackendBadge(sr.backendName);
        if (sr.activeGpu) this.gpuName = sr.activeGpu;
        if (
          typeof sr.gpuUtilizationPct === 'number' &&
          Number.isFinite(sr.gpuUtilizationPct) &&
          sr.gpuUtilizationPct >= 0
        ) {
          this.nativeGpuUtilizationPct = Math.min(100, Math.max(0, sr.gpuUtilizationPct));
        }
        if (
          typeof sr.renderWorkMs === 'number' &&
          Number.isFinite(sr.renderWorkMs) &&
          sr.renderWorkMs > 0
        ) {
          this.smoothedRenderWorkMs =
            this.smoothedRenderWorkMs === null
              ? sr.renderWorkMs
              : this.smoothedRenderWorkMs * 0.85 + sr.renderWorkMs * 0.15;
        }
        if (sr.rayFallback) {
          this.handleRayFallback(sr.rayFallback, /* fromDesktopIpc */ false);
        }
      });
    }

    this.notifyDesktopConfigure();
  }

  private tryInitWebGl2Blit(canvas: HTMLCanvasElement): boolean {
    try {
      const gl =
        typeof canvas.getContext === 'function'
          ? (canvas.getContext('webgl2', {
              alpha: false,
              antialias: false,
              depth: false,
              stencil: false,
              preserveDrawingBuffer: false,
              powerPreference: 'high-performance',
            }) as WebGL2RenderingContext | null)
          : null;
      if (!gl) return false;

      const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
      const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
      if (!vs || !fs) {
        if (vs) gl.deleteShader(vs);
        if (fs) gl.deleteShader(fs);
        return false;
      }

      const program = gl.createProgram();
      if (!program) return false;
      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.linkProgram(program);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        gl.deleteProgram(program);
        return false;
      }

      const vao = gl.createVertexArray();
      const tex = gl.createTexture();
      if (!vao || !tex) {
        gl.deleteProgram(program);
        return false;
      }

      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);

      this.gl = gl;
      this.glProgram = program;
      this.glVao = vao;
      this.glTexture = tex;
      this.glSwapLoc = gl.getUniformLocation(program, 'uSwapBR');
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Present an incoming BGRA or RGBA frame directly to the canvas.
   * Called automatically by direct zero-IPC SHM polling, Electron `onRenderFrame`, or unit tests.
   */
  pushFrame(frame: RenderShmFrame, fromIpc = true): void {
    const bridge = typeof window !== 'undefined' ? window.simmasterDesktop : undefined;
    try {
      if (this.disposed || !frame) return;

      const rawBuf = frame.data ?? frame.pixels;
      if (!rawBuf) return;
      const bytes =
        rawBuf instanceof Uint8Array
          ? rawBuf
          : ArrayBuffer.isView(rawBuf)
            ? new Uint8Array(rawBuf.buffer, rawBuf.byteOffset, rawBuf.byteLength)
            : new Uint8Array(rawBuf);
      const expectedLen = frame.width * frame.height * 4;
      if (frame.width <= 0 || frame.height <= 0 || bytes.byteLength < expectedLen) {
        return;
      }

      const now = performance.now();
      if (this.lastFrameArrivalMs > 0) {
        const dt = Math.max(0.1, now - this.lastFrameArrivalMs);
        this.smoothedFrameMs =
          this.receivedFrameCount <= 1 ? dt : this.smoothedFrameMs * 0.85 + dt * 0.15;
        this.smoothedFps = 1000 / Math.max(1, this.smoothedFrameMs);
      }
      this.lastFrameArrivalMs = now;
      this.receivedFrameCount++;

      if (frame.backendName) this.backendBadge = sanitizeNativeBackendBadge(frame.backendName);
      if (frame.gpuName) this.gpuName = frame.gpuName;
      if (typeof frame.frameTimeMs === 'number' && Number.isFinite(frame.frameTimeMs)) {
        this.smoothedFrameMs = frame.frameTimeMs;
      }
      if (
        typeof frame.gpuUtilizationPct === 'number' &&
        Number.isFinite(frame.gpuUtilizationPct) &&
        frame.gpuUtilizationPct >= 0
      ) {
        this.nativeGpuUtilizationPct = Math.min(100, Math.max(0, frame.gpuUtilizationPct));
      }
      if (
        typeof frame.renderWorkMs === 'number' &&
        Number.isFinite(frame.renderWorkMs) &&
        frame.renderWorkMs > 0
      ) {
        this.smoothedRenderWorkMs =
          this.smoothedRenderWorkMs === null
            ? frame.renderWorkMs
            : this.smoothedRenderWorkMs * 0.85 + frame.renderWorkMs * 0.15;
      }
      if (typeof frame.drawCalls === 'number') this.lastDrawCalls = frame.drawCalls;
      if (typeof frame.triangles === 'number') this.lastTriangles = frame.triangles;

      const fmt = frame.pixelFormat ?? frame.format ?? 'bgra';
      const isBgra = fmt === 'bgra' || fmt === 'bgra8';

      this.lastPresentedBytes = bytes;
      this.lastPresentedWidth = frame.width;
      this.lastPresentedHeight = frame.height;
      this.lastPresentedIsBgra = isBgra;

      if (this.gl && this.glProgram && this.glVao && this.glTexture) {
        this.presentWebGl2(bytes, frame.width, frame.height, isBgra);
      } else if (this.ctx2d) {
        this.presentCanvas2d(bytes, frame.width, frame.height, isBgra);
      }
    } finally {
      if (fromIpc) {
        bridge?.ackRenderFrame?.();
      }
    }
  }

  /**
   * Copies the latest render frame directly into a transition overlay `<canvas>` so
   * backend switches stay smooth even with `preserveDrawingBuffer: false`.
   */
  drawLastFrameToCanvas(target: HTMLCanvasElement): boolean {
    if (this.gl && this.glProgram && this.glVao && this.glTexture && this.canvas) {
      if (this.lastPresentedBytes && this.lastPresentedWidth > 0 && this.lastPresentedHeight > 0) {
        try {
          // Re-draw cached texture into WebGL2 backbuffer right before synchronous canvas readback.
          this.presentWebGl2(
            this.lastPresentedBytes,
            this.lastPresentedWidth,
            this.lastPresentedHeight,
            this.lastPresentedIsBgra,
          );
          if (target.width !== this.canvas.width || target.height !== this.canvas.height) {
            target.width = this.canvas.width;
            target.height = this.canvas.height;
          }
          const ctx = target.getContext('2d');
          if (ctx) {
            ctx.drawImage(this.canvas, 0, 0, target.width, target.height);
            return true;
          }
        } catch {
          return false;
        }
      }
    }
    return false;
  }

  private presentWebGl2(
    bytes: Uint8Array,
    width: number,
    height: number,
    isBgra: boolean,
  ): void {
    const gl = this.gl!;
    const canvasW = this.physicalCanvasWidth > 0 ? this.physicalCanvasWidth : width;
    const canvasH = this.physicalCanvasHeight > 0 ? this.physicalCanvasHeight : height;
    if (this.canvas && (this.canvas.width !== canvasW || this.canvas.height !== canvasH)) {
      this.canvas.width = canvasW;
      this.canvas.height = canvasH;
    }

    gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.glTexture);

    if (width !== this.glTexWidth || height !== this.glTexHeight) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
      this.glTexWidth = width;
      this.glTexHeight = height;
    } else {
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
    }

    gl.useProgram(this.glProgram);
    if (this.glSwapLoc) {
      gl.uniform1f(this.glSwapLoc, isBgra ? 1.0 : 0.0);
    }
    gl.bindVertexArray(this.glVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private presentCanvas2d(
    bytes: Uint8Array,
    width: number,
    height: number,
    isBgra: boolean,
  ): void {
    const ctx = this.ctx2d!;
    if (this.canvas && (this.canvas.width !== width || this.canvas.height !== height)) {
      this.canvas.width = width;
      this.canvas.height = height;
    }

    const len = width * height * 4;
    if (!this.rgbaScratch || this.rgbaScratch.length !== len) {
      this.rgbaScratch = new Uint8ClampedArray(len);
      this.imageData2d =
        typeof ImageData !== 'undefined'
          ? new ImageData(this.rgbaScratch as Uint8ClampedArray<ArrayBuffer>, width, height)
          : null;
    }

    const dst = this.rgbaScratch;
    if (isBgra) {
      for (let i = 0; i < len; i += 4) {
        dst[i] = bytes[i + 2];
        dst[i + 1] = bytes[i + 1];
        dst[i + 2] = bytes[i];
        dst[i + 3] = 255;
      }
    } else {
      dst.set(bytes.subarray(0, len));
    }

    if (this.imageData2d) {
      ctx.putImageData(this.imageData2d, 0, 0);
    }
  }

  async loadArena(arenaId: string, venueId: string): Promise<void> {
    this.activeArenaId = arenaId;
    this.activeVenueId = venueId;
    this.notifyDesktopConfigure();
  }

  async ensureRobotModel(_profileId: string): Promise<void> {
    // Native render manages resident robot packages directly in C++
  }

  setQuality(quality: RenderQualityConfig): void {
    this.quality = cloneQuality(quality);
    if (this.lastRayFallback && !this.lastRayFallback.hwRtCapable) {
      this.quality.rayTracing = false;
    }
    this.notifyDesktopConfigure();
  }

  /**
   * Tracks exact physical canvas pixels (`Math.round(width * dpr)`) for GPU presentation
   * while capping the native render SHM surface to aspect-exact 1080p pixel budget (`<= 2,073,600 px`).
   */
  resize(width: number, height: number, dpr: number): void {
    const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
    this.physicalCanvasWidth = Math.max(1, Math.round(width * safeDpr));
    this.physicalCanvasHeight = Math.max(1, Math.round(height * safeDpr));
    const capped = computeRenderSurfaceSize(this.physicalCanvasWidth, this.physicalCanvasHeight);
    const changed = capped.width !== this.viewportWidth || capped.height !== this.viewportHeight;
    this.viewportWidth = capped.width;
    this.viewportHeight = capped.height;
    if (this.canvas && this.receivedFrameCount === 0) {
      this.canvas.width = this.physicalCanvasWidth;
      this.canvas.height = this.physicalCanvasHeight;
    }
    if (changed) {
      this.notifyDesktopConfigure();
    }
  }

  render(frame: RenderFrameState): void {
    if (this.disposed) return;
    if (frame.arenaId) this.activeArenaId = frame.arenaId;
    if (frame.venueId) this.activeVenueId = frame.venueId;

    const bridge = typeof window !== 'undefined' ? window.simmasterDesktop : undefined;
    if (bridge?.pollRenderFrame) {
      const polledFrame = bridge.pollRenderFrame();
      if (polledFrame) {
        this.pushFrame(polledFrame, false);
      }
    }
    if (bridge?.sendRenderFrameState) {
      // Avoid 60-120 Hz structured-clone IPC contention with 7.7 MB SHM video frames:
      // send immediately on first frame and throttle diagnostic IPC sync to 4 Hz.
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (now - this.lastDesktopFrameIpcMs >= 250) {
        this.lastDesktopFrameIpcMs = now;
        bridge.sendRenderFrameState(frame);
      }
    }

    if (this.engineClient.isConnected()) {
      this.enqueueEngineFrameSync(frame);
    }
  }

  onRayFallback(listener: (event: RenderRayFallbackEvent) => void): () => void {
    this.rayFallbackListeners.add(listener);
    return () => {
      this.rayFallbackListeners.delete(listener);
    };
  }

  getLastRayFallback(): RenderRayFallbackEvent | null {
    return this.lastRayFallback ? { ...this.lastRayFallback } : null;
  }

  handleRayFallback(event: RenderRayFallbackEvent, fromDesktopIpc = false): void {
    if (this.disposed || !event) return;
    const normalized: RenderRayFallbackEvent = {
      reason: event.reason || 'Hardware ray tracing fallback triggered.',
      hwRtCapable: Boolean(event.hwRtCapable),
      rayTracing: event.rayTracing || 'off',
    };
    const key = `${normalized.reason}|${normalized.hwRtCapable}|${normalized.rayTracing}`;
    if (key === this.lastRayFallbackKey) {
      return;
    }
    this.lastRayFallbackKey = key;
    this.lastRayFallback = normalized;
    if (!normalized.hwRtCapable || normalized.rayTracing === 'off') {
      this.quality = { ...this.quality, rayTracing: false };
    }

    if (!fromDesktopIpc) {
      const bridge = typeof window !== 'undefined' ? window.simmasterDesktop : undefined;
      bridge?.notifyRenderRayFallback?.(normalized);
    }

    for (const listener of this.rayFallbackListeners) {
      try {
        listener(normalized);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  /**
   * Native render streams industrial camera frames directly via zero-copy shared memory
   * to SimMaster.Sensors, so no secondary JS industrial camera source is needed.
   */
  getIndustrialCameraSource(): IIndustrialCameraSource | null {
    return null;
  }

  getStats(): RenderStats {
    return {
      backendId: this.id,
      backendBadge: this.backendBadge,
      gpuName: this.gpuName,
      fps: Math.round(this.smoothedFps * 10) / 10,
      frameTimeMs: Math.round(this.smoothedFrameMs * 100) / 100,
      gpuUtilizationPct:
        this.nativeGpuUtilizationPct !== null
          ? Math.round(this.nativeGpuUtilizationPct * 10) / 10
          : null,
      renderWorkMs:
        this.smoothedRenderWorkMs !== null
          ? Math.round(this.smoothedRenderWorkMs * 100) / 100
          : null,
      drawCalls: this.lastDrawCalls,
      triangles: this.lastTriangles,
      activeArenaId: this.activeArenaId,
    };
  }

  getViewportPhysicalSize(): { width: number; height: number } {
    return { width: this.viewportWidth, height: this.viewportHeight };
  }

  getReceivedFrameCount(): number {
    return this.receivedFrameCount;
  }

  private enqueueEngineFrameSync(frame: RenderFrameState): void {
    // Prefer fire-and-forget sendEnvelope (no reqId -> no 60Hz render.status reply storm).
    if (typeof this.engineClient.sendEnvelope === 'function') {
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (now - this.lastFrameEnvelopeMs < 15) return;
      this.lastFrameEnvelopeMs = now;
      this.engineClient.sendEnvelope({
        type: 'render.configure',
        payload: {
          enabled: true,
          width: this.viewportWidth,
          height: this.viewportHeight,
          arenaId: frame.arenaId || this.activeArenaId || undefined,
          venueId: frame.venueId || this.activeVenueId || undefined,
          frame,
        },
      });
      return;
    }

    this.queuedFrameState = frame;
    if (this.frameSyncInFlight) return;
    this.flushQueuedFrameSync();
  }

  private flushQueuedFrameSync(): void {
    if (this.disposed || !this.queuedFrameState || !this.engineClient.isConnected()) {
      this.frameSyncInFlight = false;
      this.queuedFrameState = null;
      return;
    }

    const next = this.queuedFrameState;
    this.queuedFrameState = null;
    this.frameSyncInFlight = true;

    const payload = {
      enabled: true,
      width: this.viewportWidth,
      height: this.viewportHeight,
      arenaId: next.arenaId || this.activeArenaId || undefined,
      venueId: next.venueId || this.activeVenueId || undefined,
      frame: next,
    };

    void this.engineClient
      .sendRequest('render.configure', payload, 1500)
      .catch(() => {
        // Ignore transient disconnect/timeout during rapid switching; latest frame wins next tick.
      })
      .finally(() => {
        this.frameSyncInFlight = false;
        if (!this.disposed && this.queuedFrameState) {
          this.flushQueuedFrameSync();
        }
      });
  }

  private notifyDesktopConfigure(): void {
    const cfg: RenderConfigureRequest = {
      width: this.viewportWidth,
      height: this.viewportHeight,
      quality: cloneQuality(this.quality),
      arenaId: this.activeArenaId || undefined,
      venueId: this.activeVenueId || undefined,
    };

    const bridge = typeof window !== 'undefined' ? window.simmasterDesktop : undefined;
    try {
      void bridge?.configureRender?.(cfg);
    } catch {
      // Ignore desktop IPC errors when bridge is torn down.
    }

    if (this.engineClient.isConnected()) {
      const enginePayload = {
        enabled: true,
        width: this.viewportWidth,
        height: this.viewportHeight,
        adapterId: this.quality.selectedAdapterId,
        arenaId: this.activeArenaId || undefined,
        venueId: this.activeVenueId || undefined,
        quality: cfg.quality,
      };
      const sig = JSON.stringify(enginePayload);
      if (sig === this.lastSentEngineConfigSig) {
        return;
      }
      this.lastSentEngineConfigSig = sig;
      void this.engineClient
        .sendRequest('render.configure', enginePayload, 15000)
        .catch((err) => {
          if (this.lastSentEngineConfigSig === sig) {
            this.lastSentEngineConfigSig = '';
          }
          offlineLogger.warn(
            'RENDER',
            `render.configure failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.queuedFrameState = null;
    this.frameSyncInFlight = false;

    this.unsubscribeBridge?.();
    this.unsubscribeBridge = null;
    this.unsubscribeRayFallbackBridge?.();
    this.unsubscribeRayFallbackBridge = null;
    this.unsubscribeEnginePush?.();
    this.unsubscribeEnginePush = null;
    this.rayFallbackListeners.clear();

    if (this.gl) {
      if (this.glTexture) this.gl.deleteTexture(this.glTexture);
      if (this.glVao) this.gl.deleteVertexArray(this.glVao);
      if (this.glProgram) this.gl.deleteProgram(this.glProgram);
      this.gl.getExtension?.('WEBGL_lose_context')?.loseContext();
    }

    this.gl = null;
    this.glTexture = null;
    this.glVao = null;
    this.glProgram = null;
    this.ctx2d = null;
    this.rgbaScratch = null;
    this.imageData2d = null;
    this.lastPresentedBytes = null;
    this.lastPresentedWidth = 0;
    this.lastPresentedHeight = 0;
    this.canvas = null;
  }
}

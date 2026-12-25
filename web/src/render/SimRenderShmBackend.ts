import {
  DEFAULT_RENDER_QUALITY,
  type IIndustrialCameraSource,
  type IRenderBackend,
  type RenderBackendId,
  type RenderFrameState,
  type RenderQualityConfig,
  type RenderStats,
} from '@/contracts';

export interface SimRenderShmFrame {
  width: number;
  height: number;
  stride?: number;
  frameSeq?: string;
  timestampNs?: string;
  /** Raw tightly packed pixel buffer (length === width * height * 4) */
  data?: Uint8Array | ArrayBuffer;
  /** Alias emitted by Electron preload (`desktop/src/preload.cjs`) */
  pixels?: Uint8Array | ArrayBuffer;
  /** Default 'bgra' (SimRender DXGI/Vulkan swapchain format) */
  pixelFormat?: 'bgra' | 'rgba' | 'bgra8' | 'rgba8';
  /** Alias emitted by Electron preload (`desktop/src/preload.cjs`) */
  format?: 'bgra' | 'rgba' | 'bgra8' | 'rgba8';
  /** Optional native API label, e.g. "SimRender · D3D12" or "SimRender · Vulkan" */
  backendName?: string;
  gpuName?: string;
  frameTimeMs?: number;
  drawCalls?: number;
  triangles?: number;
}

export interface SimMasterDesktopBridge {
  readonly isElectron?: boolean;
  readonly platform?: string;
  readonly versions?: { electron: string; chrome: string; node: string };
  getGpuList?: () => Promise<{
    adapters: import('@/contracts').GpuAdapterInfo[];
    currentPreference: import('@/contracts').GpuPreference;
    selectedAdapterId: string | null;
  }>;
  setGpuPreferenceAndRestart?: (
    preference: import('@/contracts').GpuPreference,
    adapterId?: string | null
  ) => Promise<{ ok: boolean; relaunching?: boolean }>;
  openSimRenderShm?: (
    shmName: string,
    width: number,
    height: number,
    slotBytes: number
  ) => Promise<{ ok: boolean; error?: string }>;
  closeSimRenderShm?: () => Promise<{ ok: boolean }>;
  onSimRenderFrame?: (cb: (frame: SimRenderShmFrame) => void) => (() => void) | void;
  sendSimRenderFrameState?: (frame: RenderFrameState) => void;
  configureSimRender?: (opts: {
    width: number;
    height: number;
    quality: RenderQualityConfig;
    arenaId?: string;
    venueId?: string;
  }) => void;
  toggleFullscreen?: () => Promise<{ fullscreen: boolean }>;
  registerProtocolStatus?: () => Promise<{ scheme: string; registered: boolean }>;
  onDeepLink?: (
    cb: (payload: { url: string; action: string; params: Record<string, string> }) => void
  ) => () => void;
  getEngineEndpoint?: () => Promise<{ host: string; port: number; wsUrl: string; healthUrl: string }>;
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

/**
 * Native SimRender shared-memory client backend (`IRenderBackend`).
 * Zero Three.js dependency: draws incoming BGRA/RGBA frames pushed from the Electron
 * `window.simmasterDesktop.onSimRenderFrame` bridge directly onto the target `<canvas>`
 * via GPU-swizzled WebGL2 blit (with Canvas 2D fallback).
 */
export class SimRenderShmBackend implements IRenderBackend {
  readonly id: RenderBackendId = 'simrender-shm';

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

  private unsubscribeBridge: (() => void) | null = null;
  private quality: RenderQualityConfig = { ...DEFAULT_RENDER_QUALITY };
  private activeArenaId = '';
  private activeVenueId = '';
  private viewportWidth = 1280;
  private viewportHeight = 720;

  private backendBadge = 'SimRender · D3D12/Vulkan';
  private gpuName = 'Native SimRender GPU';
  private smoothedFps = 0;
  private smoothedFrameMs = 0;
  private lastDrawCalls = 0;
  private lastTriangles = 0;
  private lastFrameArrivalMs = 0;
  private receivedFrameCount = 0;
  private disposed = false;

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

    if (!this.tryInitWebGl2Blit(canvas)) {
      this.ctx2d = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
    }

    // Subscribe to Electron N-API shared-memory frame pushes when running in desktop shell
    const bridge = typeof window !== 'undefined' ? window.simmasterDesktop : undefined;
    if (bridge?.onSimRenderFrame) {
      const unsub = bridge.onSimRenderFrame((shmFrame) => {
        this.pushFrame(shmFrame);
      });
      if (typeof unsub === 'function') {
        this.unsubscribeBridge = unsub;
      }
    }

    this.notifyDesktopConfigure();
  }

  private tryInitWebGl2Blit(canvas: HTMLCanvasElement): boolean {
    try {
      const gl = typeof canvas.getContext === 'function'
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
   * Called automatically by the Electron `onSimRenderFrame` subscription or directly in tests.
   */
  pushFrame(frame: SimRenderShmFrame): void {
    if (this.disposed) return;

    const rawBuf = frame.data ?? frame.pixels;
    if (!rawBuf) return;
    const bytes = rawBuf instanceof Uint8Array ? rawBuf : new Uint8Array(rawBuf);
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

    if (frame.backendName) this.backendBadge = frame.backendName;
    if (frame.gpuName) this.gpuName = frame.gpuName;
    if (typeof frame.frameTimeMs === 'number' && Number.isFinite(frame.frameTimeMs)) {
      this.smoothedFrameMs = frame.frameTimeMs;
    }
    if (typeof frame.drawCalls === 'number') this.lastDrawCalls = frame.drawCalls;
    if (typeof frame.triangles === 'number') this.lastTriangles = frame.triangles;

    const fmt = frame.pixelFormat ?? frame.format ?? 'bgra';
    const isBgra = fmt === 'bgra' || fmt === 'bgra8';

    if (this.gl && this.glProgram && this.glVao && this.glTexture) {
      this.presentWebGl2(bytes, frame.width, frame.height, isBgra);
    } else if (this.ctx2d) {
      this.presentCanvas2d(bytes, frame.width, frame.height, isBgra);
    }
  }

  private presentWebGl2(
    bytes: Uint8Array,
    width: number,
    height: number,
    isBgra: boolean,
  ): void {
    const gl = this.gl!;
    if (this.canvas && (this.canvas.width !== width || this.canvas.height !== height)) {
      this.canvas.width = width;
      this.canvas.height = height;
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
    // Native SimRender manages resident robot packages directly in C++
  }

  setQuality(quality: RenderQualityConfig): void {
    this.quality = {
      ...quality,
      mainImaging: { ...quality.mainImaging },
      aimbotImaging: { ...quality.aimbotImaging },
    };
    this.notifyDesktopConfigure();
  }

  resize(width: number, height: number, dpr: number): void {
    const scale = Math.max(0.5, Math.min(1.5, this.quality.renderScale || 1.0));
    this.viewportWidth = Math.max(1, Math.round(width * Math.min(2, dpr || 1) * scale));
    this.viewportHeight = Math.max(1, Math.round(height * Math.min(2, dpr || 1) * scale));
    if (this.canvas && this.receivedFrameCount === 0) {
      this.canvas.width = this.viewportWidth;
      this.canvas.height = this.viewportHeight;
    }
    this.notifyDesktopConfigure();
  }

  render(frame: RenderFrameState): void {
    if (this.disposed) return;
    if (frame.arenaId) this.activeArenaId = frame.arenaId;
    if (frame.venueId) this.activeVenueId = frame.venueId;

    const bridge = typeof window !== 'undefined' ? window.simmasterDesktop : undefined;
    bridge?.sendSimRenderFrameState?.(frame);
  }

  /**
   * SimRender streams industrial camera frames natively via zero-copy shared memory
   * directly to SimMaster.Sensors, so no secondary JS industrial camera source is needed.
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
      drawCalls: this.lastDrawCalls,
      triangles: this.lastTriangles,
      activeArenaId: this.activeArenaId,
    };
  }

  getReceivedFrameCount(): number {
    return this.receivedFrameCount;
  }

  private notifyDesktopConfigure(): void {
    const bridge = typeof window !== 'undefined' ? window.simmasterDesktop : undefined;
    bridge?.configureSimRender?.({
      width: this.viewportWidth,
      height: this.viewportHeight,
      quality: this.quality,
      arenaId: this.activeArenaId || undefined,
      venueId: this.activeVenueId || undefined,
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    this.unsubscribeBridge?.();
    this.unsubscribeBridge = null;

    if (this.gl) {
      if (this.glTexture) this.gl.deleteTexture(this.glTexture);
      if (this.glVao) this.gl.deleteVertexArray(this.glVao);
      if (this.glProgram) this.gl.deleteProgram(this.glProgram);
    }

    this.gl = null;
    this.glTexture = null;
    this.glVao = null;
    this.glProgram = null;
    this.ctx2d = null;
    this.rgbaScratch = null;
    this.imageData2d = null;
    this.canvas = null;
  }
}

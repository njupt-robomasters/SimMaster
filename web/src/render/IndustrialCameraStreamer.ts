import * as THREE from 'three';
import type {
  CameraImagingPreset,
  IIndustrialCameraSource,
  IndustrialCameraConfig,
  IndustrialFramePacket,
  RenderCameraPose,
} from '@/contracts';
import { mujocoCameraToThree } from './CoordinateTransform';

const DEFAULT_INDUSTRIAL_CONFIG: IndustrialCameraConfig = {
  enabled: false,
  width: 640,
  height: 480,
  targetFps: 30,
  codec: 'mjpeg',
  jpegQuality: 0.82,
  exposureEv: -4.0,
};

interface BandwidthSample {
  timeMs: number;
  bytes: number;
}

type FrameListener = (packet: IndustrialFramePacket) => void;

export interface WebGpuOffscreenCaptureHandle {
  canvas: HTMLCanvasElement;
  renderer: {
    toneMapping: THREE.ToneMapping;
    toneMappingExposure: number;
    getRenderTarget?: () => THREE.RenderTarget | null;
    setRenderTarget?: (target: THREE.RenderTarget | null) => void;
    render: (scene: THREE.Scene, camera: THREE.Camera) => unknown;
    readRenderTargetPixelsAsync?: (
      renderTarget: THREE.RenderTarget,
      x: number,
      y: number,
      width: number,
      height: number,
    ) => Promise<ArrayBufferView>;
  };
  isPreviewingAimbot: boolean;
}

/**
 * Secondary offscreen industrial aimbot camera streamer (`IIndustrialCameraSource`).
 * Shares the live Three.js scene and lighting base while applying the independent
 * aimbot low-exposure preset (`aimbotImaging`, ACESFilmicToneMapping) and encoding compressed MJPEG,
 * WebCodecs H.264 Annex-B (when available in SecureContext), or raw RGBA8 packets.
 *
 * Under WebGPU, captures cleanly via WebGPU offscreen RenderTarget async readback or direct
 * active-canvas copy — NEVER creating a second incompatible WebGLRenderer on the WebGPU scene.
 */
export class IndustrialCameraStreamer implements IIndustrialCameraSource {
  private config: IndustrialCameraConfig = { ...DEFAULT_INDUSTRIAL_CONFIG };
  private readonly listeners = new Set<FrameListener>();
  private readonly camera = new THREE.PerspectiveCamera(60, 4 / 3, 0.04, 150);

  private renderTarget: THREE.WebGLRenderTarget | null = null;
  private webGpuRenderTarget: THREE.RenderTarget | null = null;
  private webGpuOffscreenFailed = false;
  private pixelBuf: Uint8Array | null = null;
  private flippedBuf: Uint8ClampedArray | null = null;
  private captureCanvas: OffscreenCanvas | HTMLCanvasElement | null = null;
  private captureCtx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null = null;

  private h264Encoder: VideoEncoder | null = null;
  private h264ConfiguredKey = '';
  private h264Unavailable = false;
  private h264FrameCount = 0;

  private seq = 0;
  private lastCaptureTimeMs = 0;
  private encodingInFlight = false;
  private readonly bandwidthWindow: BandwidthSample[] = [];
  private disposed = false;

  configure(config: IndustrialCameraConfig): void {
    const clampedW = Math.max(160, Math.min(1920, Math.round(config.width || 640)));
    const clampedH = Math.max(120, Math.min(1200, Math.round(config.height || 480)));
    const sizeChanged = clampedW !== this.config.width || clampedH !== this.config.height;

    this.config = {
      enabled: Boolean(config.enabled),
      width: clampedW,
      height: clampedH,
      targetFps: Math.max(1, Math.min(120, config.targetFps || 30)),
      codec: config.codec,
      jpegQuality: Math.max(0.5, Math.min(0.95, config.jpegQuality || 0.82)),
      exposureEv: Number.isFinite(config.exposureEv) ? config.exposureEv : -4.0,
    };

    this.camera.aspect = clampedW / clampedH;
    this.camera.updateProjectionMatrix();

    if (sizeChanged) {
      this.disposeCaptureBuffers();
      this.closeH264Encoder();
    }
    if (!this.config.enabled) {
      this.closeH264Encoder();
    }
  }

  getConfig(): Readonly<IndustrialCameraConfig> {
    return this.config;
  }

  subscribe(listener: FrameListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getBandwidthMbps(): number {
    const now = performance.now();
    this.pruneBandwidthWindow(now);
    if (this.bandwidthWindow.length === 0) return 0;
    let totalBytes = 0;
    for (const s of this.bandwidthWindow) {
      totalBytes += s.bytes;
    }
    return (totalBytes * 8) / 1_000_000;
  }

  /**
   * Capture & encode an industrial camera frame when enabled, subscribed, and due per `targetFps`.
   * Never stalls the main viewport render loop: overlapping async encodes skip cleanly.
   */
  captureIfDue(
    scene: THREE.Scene,
    pose: RenderCameraPose,
    aimbotImaging: CameraImagingPreset,
    sharedWebGlRenderer: THREE.WebGLRenderer | null,
    nowMs: number,
    webGpuCapture: WebGpuOffscreenCaptureHandle | null = null,
  ): void {
    if (this.disposed || !this.config.enabled || this.listeners.size === 0) return;
    if (this.encodingInFlight) return;

    const minIntervalMs = 1000 / this.config.targetFps;
    if (nowMs - this.lastCaptureTimeMs < minIntervalMs) return;
    this.lastCaptureTimeMs = nowMs;

    const w = this.config.width;
    const h = this.config.height;

    mujocoCameraToThree(pose, this.camera);
    if (Math.abs(this.camera.aspect - w / h) > 1e-4) {
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
    }

    const exposureEv = Number.isFinite(aimbotImaging.exposureEv)
      ? aimbotImaging.exposureEv
      : this.config.exposureEv;
    const targetExposure = Math.pow(2, exposureEv);
    const timestampNs = BigInt(Math.round(nowMs * 1_000_000));

    // WebGL2 path: synchronous shared-context offscreen render target readback
    if (sharedWebGlRenderer) {
      this.captureWebGl2(
        scene,
        sharedWebGlRenderer,
        aimbotImaging,
        targetExposure,
        w,
        h,
        nowMs,
        timestampNs,
      );
      return;
    }

    // WebGPU path: NEVER create a secondary WebGLRenderer on a WebGPU scene!
    if (webGpuCapture) {
      this.captureWebGpu(
        scene,
        webGpuCapture,
        aimbotImaging,
        targetExposure,
        w,
        h,
        nowMs,
        timestampNs,
      );
    }
  }

  private captureWebGl2(
    scene: THREE.Scene,
    renderer: THREE.WebGLRenderer,
    aimbotImaging: CameraImagingPreset,
    targetExposure: number,
    w: number,
    h: number,
    nowMs: number,
    timestampNs: bigint,
  ): void {
    this.ensureCaptureBuffers(w, h, false);
    if (!this.renderTarget || !this.pixelBuf || !this.flippedBuf) return;

    const prevTarget = renderer.getRenderTarget();
    const prevExposure = renderer.toneMappingExposure;
    const prevToneMapping = renderer.toneMapping;

    try {
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = targetExposure;
      renderer.setRenderTarget(this.renderTarget);
      renderer.clear();
      renderer.render(scene, this.camera);
      renderer.readRenderTargetPixels(this.renderTarget, 0, 0, w, h, this.pixelBuf);
    } finally {
      renderer.setRenderTarget(prevTarget);
      renderer.toneMapping = prevToneMapping;
      renderer.toneMappingExposure = prevExposure;
    }

    this.processPixelRowsAndEmit(this.pixelBuf, true, aimbotImaging.contrast || 1.0, w, h, nowMs, timestampNs);
  }

  private captureWebGpu(
    scene: THREE.Scene,
    handle: WebGpuOffscreenCaptureHandle,
    aimbotImaging: CameraImagingPreset,
    targetExposure: number,
    w: number,
    h: number,
    nowMs: number,
    timestampNs: bigint,
  ): void {
    this.ensureCaptureBuffers(w, h, true);
    const r = handle.renderer;

    // Prefer native WebGPU offscreen RenderTarget + async GPU readback when supported
    if (
      !this.webGpuOffscreenFailed &&
      this.webGpuRenderTarget &&
      typeof r.setRenderTarget === 'function' &&
      typeof r.readRenderTargetPixelsAsync === 'function'
    ) {
      const prevTarget = typeof r.getRenderTarget === 'function' ? r.getRenderTarget() : null;
      const prevExposure = r.toneMappingExposure;
      const prevToneMapping = r.toneMapping;

      try {
        r.toneMapping = THREE.ACESFilmicToneMapping;
        r.toneMappingExposure = targetExposure;
        r.setRenderTarget(this.webGpuRenderTarget);
        r.render(scene, this.camera);
      } catch {
        this.webGpuOffscreenFailed = true;
      } finally {
        r.setRenderTarget(prevTarget);
        r.toneMapping = prevToneMapping;
        r.toneMappingExposure = prevExposure;
      }

      if (!this.webGpuOffscreenFailed) {
        this.encodingInFlight = true;
        void r
          .readRenderTargetPixelsAsync(this.webGpuRenderTarget, 0, 0, w, h)
          .then((view) => {
            if (this.disposed) {
              this.encodingInFlight = false;
              return;
            }
            const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
            // WebGPU RenderTarget readback is top-down (no vertical flip)
            const handedOffAsync = this.processPixelRowsAndEmit(
              bytes,
              false,
              aimbotImaging.contrast || 1.0,
              w,
              h,
              nowMs,
              timestampNs,
            );
            if (!handedOffAsync) {
              this.encodingInFlight = false;
            }
          })
          .catch(() => {
            this.webGpuOffscreenFailed = true;
            this.encodingInFlight = false;
          });
        return;
      }
    }

    // Safe fallback: blit directly from active WebGPU canvas into 2D capture canvas
    if (!this.captureCtx || !this.captureCanvas) return;
    try {
      this.captureCtx.drawImage(handle.canvas, 0, 0, w, h);
    } catch {
      return;
    }

    if (this.config.codec === 'rgba') {
      try {
        const img = this.captureCtx.getImageData(0, 0, w, h);
        this.emitPacket({
          seq: ++this.seq,
          timestampNs,
          width: w,
          height: h,
          codec: 'rgba',
          payload: new Uint8Array(img.data.buffer.slice(0)),
        });
      } catch {
        // ignore readback failure
      }
      return;
    }

    if (this.config.codec === 'h264' && this.tryEncodeH264(w, h, nowMs, timestampNs)) {
      return;
    }
    this.encodeMjpegAsync(w, h, timestampNs);
  }

  /**
   * Copy RGBA pixel rows (optionally flipping Y and applying contrast curve) and emit/encode.
   * Returns `true` when an async MJPEG encode owns resetting `encodingInFlight`.
   */
  private processPixelRowsAndEmit(
    src: Uint8Array,
    flipY: boolean,
    contrast: number,
    w: number,
    h: number,
    nowMs: number,
    timestampNs: bigint,
  ): boolean {
    if (!this.flippedBuf || src.byteLength < w * h * 4) return false;
    const rowBytes = w * 4;
    const dst = this.flippedBuf;
    const applyContrast = Math.abs(contrast - 1.0) > 0.02;

    for (let y = 0; y < h; y++) {
      const srcOffset = (flipY ? h - 1 - y : y) * rowBytes;
      const dstOffset = y * rowBytes;
      if (!applyContrast) {
        dst.set(src.subarray(srcOffset, srcOffset + rowBytes), dstOffset);
      } else {
        for (let i = 0; i < rowBytes; i += 4) {
          dst[dstOffset + i] = clampByte((src[srcOffset + i] - 128) * contrast + 128);
          dst[dstOffset + i + 1] = clampByte((src[srcOffset + i + 1] - 128) * contrast + 128);
          dst[dstOffset + i + 2] = clampByte((src[srcOffset + i + 2] - 128) * contrast + 128);
          dst[dstOffset + i + 3] = 255;
        }
      }
    }

    if (this.config.codec === 'rgba') {
      const payload = new Uint8Array(dst.buffer.slice(0));
      this.emitPacket({
        seq: ++this.seq,
        timestampNs,
        width: w,
        height: h,
        codec: 'rgba',
        payload,
      });
      return false;
    }

    if (this.captureCtx && typeof ImageData !== 'undefined') {
      const imgData = new ImageData(
        new Uint8ClampedArray(dst.buffer, dst.byteOffset, dst.byteLength) as Uint8ClampedArray<ArrayBuffer>,
        w,
        h,
      );
      this.captureCtx.putImageData(imgData, 0, 0);
    }

    if (this.config.codec === 'h264' && this.tryEncodeH264(w, h, nowMs, timestampNs)) {
      return false;
    }

    this.encodeMjpegAsync(w, h, timestampNs);
    return true;
  }

  private tryEncodeH264(
    w: number,
    h: number,
    nowMs: number,
    timestampNs: bigint,
  ): boolean {
    if (this.h264Unavailable || !this.captureCanvas) return false;
    const isSecure = typeof window === 'undefined' ? true : window.isSecureContext;
    if (!isSecure || typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') {
      this.h264Unavailable = true;
      return false;
    }

    if ((w & 1) !== 0 || (h & 1) !== 0) return false;

    const cfgKey = `${w}x${h}@${this.config.targetFps}`;
    if (!this.h264Encoder || this.h264ConfiguredKey !== cfgKey) {
      this.closeH264Encoder();
      try {
        const encoder = new VideoEncoder({
          output: (chunk: EncodedVideoChunk) => {
            if (this.disposed) return;
            const out = new Uint8Array(chunk.byteLength);
            chunk.copyTo(out);
            const tsNs = BigInt(Math.max(0, Math.round(chunk.timestamp))) * 1000n;
            this.emitPacket({
              seq: ++this.seq,
              timestampNs: tsNs > 0n ? tsNs : timestampNs,
              width: w,
              height: h,
              codec: 'h264',
              payload: out,
            });
          },
          error: () => {
            this.h264Unavailable = true;
            this.closeH264Encoder();
          },
        });
        encoder.configure({
          codec: 'avc1.42001f',
          width: w,
          height: h,
          framerate: this.config.targetFps,
          bitrate: Math.min(8_000_000, Math.max(1_200_000, w * h * 4)),
          latencyMode: 'realtime',
          hardwareAcceleration: 'prefer-hardware',
          avc: { format: 'annexb' },
        } as VideoEncoderConfig);
        this.h264Encoder = encoder;
        this.h264ConfiguredKey = cfgKey;
        this.h264FrameCount = 0;
      } catch {
        this.h264Unavailable = true;
        this.closeH264Encoder();
        return false;
      }
    }

    if (!this.h264Encoder || this.h264Encoder.state !== 'configured') {
      return false;
    }

    try {
      const frame = new VideoFrame(this.captureCanvas as CanvasImageSource, {
        timestamp: Math.round(nowMs * 1000),
      });
      const keyFrame = this.h264FrameCount % Math.max(15, this.config.targetFps) === 0;
      this.h264FrameCount++;
      this.h264Encoder.encode(frame, { keyFrame });
      frame.close();
      return true;
    } catch {
      this.h264Unavailable = true;
      this.closeH264Encoder();
      return false;
    }
  }

  private encodeMjpegAsync(w: number, h: number, timestampNs: bigint): void {
    const canvas = this.captureCanvas;
    if (!canvas) {
      this.encodingInFlight = false;
      return;
    }
    this.encodingInFlight = true;

    const quality = this.config.jpegQuality;
    const toBlobPromise: Promise<Blob | null> =
      typeof OffscreenCanvas !== 'undefined' && canvas instanceof OffscreenCanvas
        ? canvas.convertToBlob({ type: 'image/jpeg', quality })
        : new Promise<Blob | null>((resolve) => {
            if ('toBlob' in canvas && typeof canvas.toBlob === 'function') {
              canvas.toBlob((blob) => resolve(blob), 'image/jpeg', quality);
            } else {
              resolve(null);
            }
          });

    void toBlobPromise
      .then((blob) => (blob ? blob.arrayBuffer() : null))
      .then((buf) => {
        if (!buf || this.disposed) return;
        this.emitPacket({
          seq: ++this.seq,
          timestampNs,
          width: w,
          height: h,
          codec: 'mjpeg',
          payload: new Uint8Array(buf),
        });
      })
      .catch(() => {
        // Ignore transient encode cancellation on resize/dispose
      })
      .finally(() => {
        this.encodingInFlight = false;
      });
  }

  private emitPacket(packet: IndustrialFramePacket): void {
    const now = performance.now();
    this.bandwidthWindow.push({ timeMs: now, bytes: packet.payload.byteLength + 32 });
    this.pruneBandwidthWindow(now);

    for (const listener of this.listeners) {
      try {
        listener(packet);
      } catch (err) {
        console.warn('[IndustrialCameraStreamer] Listener error:', err);
      }
    }
  }

  private pruneBandwidthWindow(nowMs: number): void {
    const cutoff = nowMs - 1000;
    while (this.bandwidthWindow.length > 0 && this.bandwidthWindow[0].timeMs < cutoff) {
      this.bandwidthWindow.shift();
    }
  }

  private ensureCaptureBuffers(w: number, h: number, forWebGpu: boolean): void {
    const existingTarget = forWebGpu ? this.webGpuRenderTarget : this.renderTarget;
    if (
      existingTarget &&
      existingTarget.width === w &&
      existingTarget.height === h &&
      this.captureCanvas
    ) {
      return;
    }
    this.disposeCaptureBuffers();

    if (forWebGpu) {
      this.webGpuRenderTarget = new THREE.RenderTarget(w, h, {
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        format: THREE.RGBAFormat,
        type: THREE.UnsignedByteType,
        colorSpace: THREE.SRGBColorSpace,
        depthBuffer: true,
        stencilBuffer: false,
      });
    } else {
      this.renderTarget = new THREE.WebGLRenderTarget(w, h, {
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        format: THREE.RGBAFormat,
        type: THREE.UnsignedByteType,
        colorSpace: THREE.SRGBColorSpace,
        depthBuffer: true,
        stencilBuffer: false,
      });
    }

    this.pixelBuf = new Uint8Array(w * h * 4);
    this.flippedBuf = new Uint8ClampedArray(w * h * 4);

    if (typeof OffscreenCanvas !== 'undefined') {
      this.captureCanvas = new OffscreenCanvas(w, h);
      this.captureCtx = this.captureCanvas.getContext('2d', { willReadFrequently: false });
    } else if (typeof document !== 'undefined') {
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      this.captureCanvas = c;
      this.captureCtx = c.getContext('2d', { willReadFrequently: false });
    }
  }

  private closeH264Encoder(): void {
    if (this.h264Encoder) {
      try {
        if (this.h264Encoder.state !== 'closed') {
          this.h264Encoder.close();
        }
      } catch {
        // ignore
      }
      this.h264Encoder = null;
      this.h264ConfiguredKey = '';
    }
  }

  private disposeCaptureBuffers(): void {
    this.renderTarget?.dispose();
    this.renderTarget = null;
    this.webGpuRenderTarget?.dispose();
    this.webGpuRenderTarget = null;
    this.pixelBuf = null;
    this.flippedBuf = null;
    this.captureCanvas = null;
    this.captureCtx = null;
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    this.closeH264Encoder();
    this.disposeCaptureBuffers();
    this.bandwidthWindow.length = 0;
  }
}

function clampByte(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v | 0;
}

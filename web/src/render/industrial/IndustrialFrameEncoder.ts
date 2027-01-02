import type { IndustrialCameraConfig, IndustrialFramePacket } from '@/contracts';
import type { CameraTargets, CaptureTime } from './CameraTargets';
import { packRgbaToBayerRg8 } from './CameraGrading';
import type { WebGpuOffscreenCaptureHandle } from './WebGpuFormat';

/** Shared packet sequence and encoding backpressure for both camera devices. */
export class IndustrialFrameEncoder {
  private captureCanvas: OffscreenCanvas | HTMLCanvasElement | null = null;
  private captureCtx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null = null;

  private h264Encoder: VideoEncoder | null = null;
  private h264ConfiguredKey = '';
  private h264Unavailable = false;
  private h264FrameCount = 0;

  private seq = 0;
  private captureEpoch = 0;
  private encodingInFlight = false;
  private disposed = false;

  constructor(
    private readonly currentConfig: () => Readonly<IndustrialCameraConfig>,
    private readonly emitPacket: (packet: IndustrialFramePacket) => void,
  ) {}

  private get config(): Readonly<IndustrialCameraConfig> { return this.currentConfig(); }
  get codec(): IndustrialCameraConfig['codec'] { return this.config.codec; }
  get busy(): boolean { return this.encodingInFlight; }

  createCanvas(w: number, h: number): void {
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

  releaseCanvas(): void {
    this.captureEpoch++;
    this.encodingInFlight = false;
    this.captureCanvas = null;
    this.captureCtx = null;
  }

  private ensureCanvas(w: number, h: number): void {
    if (this.captureCanvas && this.captureCanvas.width === w && this.captureCanvas.height === h) return;
    this.createCanvas(w, h);
  }

  emitBayer(
    { width: w, height: h, bayer }: CameraTargets,
    { timestampNs }: CaptureTime,
    bayerOverride?: Uint8Array<ArrayBuffer>,
  ): void {
    const src = bayerOverride ?? bayer;
    const payload = this.config.reusePayloadBuffer
      ? new Uint8Array(src.buffer, src.byteOffset, w * h)
      : src.slice();
    this.emitPacket({ seq: ++this.seq, timestampNs, width: w, height: h, codec: 'bayer_rg8', payload });
  }

  emitRgba(
    targets: CameraTargets,
    time: CaptureTime,
    rgbaOverride?: Uint8ClampedArray<ArrayBuffer>,
  ): void {
    const { width: w, height: h } = targets;
    const rgba = rgbaOverride ?? targets.rgba;
    if (this.config.codec === 'bayer_rg8') {
      packRgbaToBayerRg8(rgba, targets.bayer, w, h);
      this.emitBayer(targets, time);
      return;
    }
    if (this.config.codec === 'rgba') {
      const payload = this.config.reusePayloadBuffer
        ? new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength)
        : new Uint8Array(rgba.buffer.slice(0));
      this.emitPacket({ seq: ++this.seq, timestampNs: time.timestampNs, width: w, height: h, codec: 'rgba', payload });
      return;
    }
    this.ensureCanvas(w, h);
    if (this.captureCtx && typeof ImageData !== 'undefined') {
      const pixels = new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength);
      this.captureCtx.putImageData(new ImageData(pixels, w, h), 0, 0);
    }
    this.encodeCanvas(w, h, time);
  }

  /** Fallback may copy the main canvas only while it displays the industrial view. */
  emitPreview(handle: WebGpuOffscreenCaptureHandle, targets: CameraTargets, time: CaptureTime): void {
    const { width: w, height: h } = targets;
    const { timestampNs } = time;
    if (!handle.isPreviewingAimbot) return;
    this.ensureCanvas(w, h);
    if (!this.captureCtx || !this.captureCanvas) return;
    try {
      this.captureCtx.drawImage(handle.canvas, 0, 0, w, h);
    } catch {
      return;
    }

    if (this.config.codec === 'rgba' || this.config.codec === 'bayer_rg8') {
      try {
        const img = this.captureCtx.getImageData(0, 0, w, h);
        if (this.config.codec === 'bayer_rg8') {
          packRgbaToBayerRg8(img.data, targets.bayer, w, h);
          this.emitBayer(targets, time);
        } else {
          this.emitPacket({
            seq: ++this.seq,
            timestampNs,
            width: w,
            height: h,
            codec: 'rgba',
            payload: new Uint8Array(img.data.buffer.slice(0)),
          });
        }
      } catch { /* intentionally ignored: transient canvas readback failure drops single frame */ }
      return;
    }

    this.encodeCanvas(w, h, time);
  }

  private encodeCanvas(w: number, h: number, { nowMs, timestampNs }: CaptureTime): void {
    if (this.config.codec === 'h264' && this.tryEncodeH264(w, h, nowMs, timestampNs)) {
      return;
    }
    this.encodeMjpegAsync(w, h, timestampNs);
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

    // Drop stale frames instead of letting hardware VideoEncoder accumulate a backlog queue.
    if (typeof this.h264Encoder.encodeQueueSize === 'number' && this.h264Encoder.encodeQueueSize >= 2) {
      return true;
    }

    let frame: VideoFrame | null = null;
    try {
      frame = new VideoFrame(this.captureCanvas as CanvasImageSource, {
        timestamp: Math.round(nowMs * 1000),
      });
      const keyFrame = this.h264FrameCount % Math.max(15, this.config.targetFps) === 0;
      this.h264FrameCount++;
      this.h264Encoder.encode(frame, { keyFrame });
      return true;
    } catch {
      this.h264Unavailable = true;
      this.closeH264Encoder();
      return false;
    } finally {
      frame?.close();
    }
  }

  private encodeMjpegAsync(w: number, h: number, timestampNs: bigint): void {
    const canvas = this.captureCanvas;
    if (!canvas) {
      this.encodingInFlight = false;
      return;
    }
    const epoch = this.captureEpoch;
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
        if (!buf || this.disposed || epoch !== this.captureEpoch) return;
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
        if (epoch === this.captureEpoch) {
          this.encodingInFlight = false;
        }
      });
  }

  closeH264Encoder(): void {
    if (this.h264Encoder) {
      try {
        if (this.h264Encoder.state !== 'closed') {
          this.h264Encoder.close();
        }
      } catch { /* intentionally ignored: VideoEncoder may already be closed */ }
      this.h264Encoder = null;
      this.h264ConfiguredKey = '';
    }
  }

  dispose(): void {
    this.disposed = true;
    this.closeH264Encoder();
    this.releaseCanvas();
  }
}

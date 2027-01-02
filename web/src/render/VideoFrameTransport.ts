import type { RenderShmPollOptions } from '@/contracts/DesktopBridge';
import type { RenderSize, RenderSurface } from '@/contracts/RenderProtocol';
import type { FrameImage, IFrameTransport } from './RenderFrameTransport';

const MAGIC = 0x534d5643;
const HEADER = 32;
type VideoSurface = Extract<RenderSurface, { format: 'annex-b' }>;

function configuration(codec: string, size: RenderSize): VideoDecoderConfig {
  return {
    codec, codedWidth: size.width, codedHeight: size.height,
    hardwareAcceleration: 'prefer-hardware', optimizeForLatency: true,
  };
}

export async function supportedVideoCodecs(size: RenderSize): Promise<string[]> {
  if (typeof VideoDecoder === 'undefined' || typeof EncodedVideoChunk === 'undefined') return [];
  const codecs = ['avc1.640034', 'hev1.1.6.L153.B0'];
  const results = await Promise.allSettled(codecs.map(async codec =>
    (await VideoDecoder.isConfigSupported(configuration(codec, size))).supported));
  return codecs.filter((_, i) => results[i].status === 'fulfilled' && results[i].value);
}

/** Release superseded GPU surfaces immediately. Never skip a compressed reference picture. */
export class VideoFrameTransport implements IFrameTransport {
  readonly kind = 'ws';
  private decoder?: VideoDecoder;
  private surface?: VideoSurface;
  private sequence = 0;
  private latest?: VideoFrame;
  private held?: VideoFrame;
  private timeout?: ReturnType<typeof setTimeout>;
  private pending = 0;

  constructor(private readonly fallback: (reason: string) => void) {}

  open(surface: RenderSurface): void {
    if (surface.format !== 'annex-b') throw new Error('Expected a video stream');
    this.close();
    this.surface = surface;
    const decoder = new VideoDecoder({
      output: frame => {
        if (this.decoder !== decoder || frame.displayWidth !== surface.width || frame.displayHeight !== surface.height) {
          frame.close();
          if (this.decoder === decoder) this.fallback('Unexpected decoded size');
          return;
        }
        this.pending = Math.max(0, this.pending - 1);
        clearTimeout(this.timeout);
        this.timeout = undefined;
        this.watchDecoder();
        this.latest?.close();
        this.latest = frame;
      },
      error: error => {
        if (this.decoder === decoder) this.fallback(error.message);
      },
    });
    this.decoder = decoder;
    decoder.configure(configuration(surface.codec, surface));
  }

  receive(bytes: ArrayBuffer, bounds: RenderShmPollOptions): void {
    if (!this.decoder || !this.surface) return;
    const view = new DataView(bytes);
    if (bytes.byteLength <= HEADER || view.getUint32(0, true) !== MAGIC || view.getUint32(4, true) !== 2 ||
        view.getUint32(28, true) !== bytes.byteLength - HEADER) throw new Error('Invalid SMVC v2 frame');
    if (view.getUint32(20, true) !== bounds.switchEpoch || view.getUint32(8, true) !== this.surface.surfaceSeq) return;
    const cameraSeq = view.getUint32(16, true);
    const key = view.getUint32(12, true) === 1;
    if (!cameraSeq || cameraSeq > bounds.maxCameraSeq || (!this.sequence && !key) ||
        view.getUint32(24, true) !== ++this.sequence) return this.fallback('Video sequence interrupted');
    try {
      ++this.pending;
      this.decoder.decode(new EncodedVideoChunk({
        type: key ? 'key' : 'delta', timestamp: cameraSeq, data: new Uint8Array(bytes, HEADER),
      }));
      this.watchDecoder();
    } catch (error) {
      this.fallback(String(error));
    }
  }

  private watchDecoder(): void {
    // A decoder that buffers the initial picture would otherwise deadlock first-frame acknowledgement.
    if (this.pending) this.timeout ??= setTimeout(() => this.fallback('Video decoder timeout'), 1500);
  }

  read(bounds: RenderShmPollOptions): FrameImage | null {
    if (this.latest) {
      this.held?.close();
      this.held = this.latest;
      this.latest = undefined;
      const video = this.held;
      if (video.timestamp < bounds.minCameraSeq || video.timestamp > bounds.maxCameraSeq) return null;
      return { width: video.displayWidth, height: video.displayHeight, cameraSeq: video.timestamp, pixels: null, bgra: false, video };
    }
    if (
      bounds.replayIfNoNew &&
      this.held &&
      this.held.timestamp >= bounds.minCameraSeq &&
      this.held.timestamp <= bounds.maxCameraSeq
    ) {
      const video = this.held;
      return { width: video.displayWidth, height: video.displayHeight, cameraSeq: video.timestamp, pixels: null, bgra: false, video };
    }
    return null;
  }

  close(): void {
    clearTimeout(this.timeout);
    this.timeout = undefined;
    this.held?.close();
    this.latest?.close();
    this.latest = this.held = this.surface = undefined;
    if (this.decoder && this.decoder.state !== 'closed') this.decoder.close();
    this.decoder = undefined;
    this.sequence = 0;
    this.pending = 0;
  }
}

import type { RenderShmPollOptions, SimMasterDesktopBridge } from '@/contracts/DesktopBridge';
import type { RenderSize, RenderSurface, RenderTransportKind } from '@/contracts/RenderProtocol';

export const SMFB_MAGIC = 0x534d4642;
const SMFB_STREAM_HEADER = 32;

export interface FrameImage extends RenderSize {
  cameraSeq: number;
  pixels: Uint8Array | null;
  video?: VideoFrame; // Borrowed until the next read or surface retirement.
  bgra: boolean;
}

export interface IFrameTransport {
  readonly kind: RenderTransportKind;
  open(surface: RenderSurface): void;
  receive?(bytes: ArrayBuffer, bounds: RenderShmPollOptions): void;
  read(bounds: RenderShmPollOptions, canvas?: HTMLCanvasElement): FrameImage | null;
  close(): void;
}

function matches(bounds: RenderShmPollOptions, epoch: number, seq: number): boolean {
  return bounds.switchEpoch === epoch && seq >= bounds.minCameraSeq && seq <= bounds.maxCameraSeq;
}

/** Keep one frame between display ticks, even when several WS messages arrive together. */
export class StreamFrameTransport implements IFrameTransport {
  readonly kind = 'ws';
  private surface?: RenderSurface;
  private latest?: FrameImage;
  private lastRead?: FrameImage;

  open(surface: RenderSurface): void {
    this.surface = surface;
    this.latest = this.lastRead = undefined;
  }

  receive(bytes: ArrayBuffer, bounds: RenderShmPollOptions): void {
    if (!this.surface) return;
    const view = new DataView(bytes);
    if (view.byteLength < SMFB_STREAM_HEADER || view.getUint32(0, true) !== SMFB_MAGIC ||
        view.getUint32(4, true) !== 2) throw new Error('Invalid SMFB v2 header');
    const cameraSeq = view.getUint32(16, true);
    if (!matches(bounds, view.getUint32(20, true), cameraSeq)) return;
    const width = view.getUint32(8, true);
    const height = view.getUint32(12, true);
    const length = view.getUint32(28, true);
    if (width !== this.surface.width || height !== this.surface.height ||
        length !== width * height * 4 || bytes.byteLength !== SMFB_STREAM_HEADER + length) {
      throw new Error('Invalid SMFB frame dimensions');
    }
    if (this.latest && cameraSeq <= this.latest.cameraSeq) return;
    this.latest = { width, height, cameraSeq, bgra: true, pixels: new Uint8Array(bytes, SMFB_STREAM_HEADER) };
  }

  read(bounds: RenderShmPollOptions): FrameImage | null {
    const image = this.latest;
    this.latest = undefined;
    if (image) {
      if (image.cameraSeq >= bounds.minCameraSeq && image.cameraSeq <= bounds.maxCameraSeq) {
        this.lastRead = image;
        return image;
      }
      return null;
    }
    if (
      bounds.replayIfNoNew &&
      this.lastRead &&
      this.lastRead.cameraSeq >= bounds.minCameraSeq &&
      this.lastRead.cameraSeq <= bounds.maxCameraSeq
    ) {
      return this.lastRead;
    }
    return null;
  }

  close(): void {
    this.surface = this.latest = this.lastRead = undefined;
  }
}

type ShmBridge = Required<Pick<SimMasterDesktopBridge, 'openDirectRenderShm' | 'closeDirectRenderShm' | 'pollRenderFrame'>>;

class SharedFrameTransport implements IFrameTransport {
  readonly kind = 'shm';
  private surface?: Extract<RenderSurface, { kind: 'shm' }>;

  constructor(private readonly bridge: ShmBridge) {}

  open(surface: RenderSurface): void {
    if (surface.kind !== 'shm') throw new Error('Expected a shared surface');
    const { name, width, height, slotBytes, stride } = surface;
    if (!name || stride < width * 4 || slotBytes < stride * height) throw new Error('Invalid SMFB descriptor');
    const result = this.bridge.openDirectRenderShm(name, width, height, slotBytes);
    if (!result.ok) throw new Error(result.error || 'Cannot map SMFB');
    this.surface = surface;
  }

  read(bounds: RenderShmPollOptions, canvas?: HTMLCanvasElement): FrameImage | null {
    if (!this.surface) return null;
    const { name, width, height } = this.surface;
    const frame = this.bridge.pollRenderFrame(name, bounds, canvas);
    if (!frame) return null;
    const stamp = BigInt(frame.timestampNs);
    const cameraSeq = Number(stamp & 0xffffffffn);
    if (!matches(bounds, Number(stamp >> 32n), cameraSeq)) return null;
    const direct = canvas && frame.textureUploaded;
    if (width !== frame.width || height !== frame.height ||
        (!direct && frame.pixels?.byteLength !== width * height * 4)) throw new Error('Invalid SMFB readback');
    return { width, height, cameraSeq, bgra: frame.format === 'bgra8', pixels: direct ? null : frame.pixels! };
  }

  close(): void {
    if (this.surface) this.bridge.closeDirectRenderShm(this.surface.name);
    this.surface = undefined;
  }
}

export function createFrameTransport(bridge?: SimMasterDesktopBridge): IFrameTransport {
  if (bridge?.hasDirectRenderShm && bridge.openDirectRenderShm && bridge.closeDirectRenderShm && bridge.pollRenderFrame) {
    return new SharedFrameTransport(bridge as ShmBridge);
  }
  return new StreamFrameTransport();
}

import type {
  IIndustrialCameraSource, IRenderBackend, RenderFrameState, RenderQualityConfig,
  RenderStats, RobotAppearanceConfig,
} from '@/contracts';
import type { RenderSize } from '@/contracts/RenderProtocol';
import { createNativeRenderHost, type NativeRenderHostFactory } from './NativeRenderHost';
import { RenderProtocolClient } from './RenderProtocolClient';
import type { FrameImage } from './RenderFrameTransport';
import { ShmWebGlBlitter } from './ShmWebGlBlitter';

const PIXEL_BUDGET = 1920 * 1080;

/** Retain the display's aspect ratio, with a 1080p readback budget on high-DPI screens. */
export function computeRenderSurfaceSize(outputWidth: number, outputHeight: number): RenderSize {
  const width = Math.max(64, Math.round(outputWidth));
  const height = Math.max(64, Math.round(outputHeight));
  const scale = Math.min(1, 7680 / width, 4320 / height, Math.sqrt(PIXEL_BUDGET / (width * height)));
  if (scale === 1) return { width, height };
  return {
    width: Math.max(64, Math.floor(width * scale) & ~1),
    height: Math.max(64, Math.floor(height * scale) & ~1),
  };
}

/** The render-shm registry slot presents both SMFB transports. It never advances the simulation. */
export class RenderShmBackend implements IRenderBackend {
  readonly id = 'render-shm';
  private readonly lifetime = new AbortController();
  private readonly listeners = new Set<(error: Error) => void>();
  private protocol?: RenderProtocolClient;
  private canvas?: HTMLCanvasElement;
  private blitter: ShmWebGlBlitter | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private image?: ImageData;
  private size = { width: 1280, height: 720 };
  private physical = this.size;
  private appearance: RobotAppearanceConfig = {};
  private arena = '';
  private venue = '';
  private waitingFor?: { arenaId: string; venueId: string };
  private lastFrameMs?: number;
  private readonly resetFrameClock = () => { this.lastFrameMs = undefined; };
  private intervalMs = 0;
  private failure?: Error;
  private lostTimer?: ReturnType<typeof setTimeout>;
  private replay = false;

  constructor(private readonly hostFactory: NativeRenderHostFactory = createNativeRenderHost) {}

  async init(canvas: HTMLCanvasElement, quality: RenderQualityConfig): Promise<void> {
    this.lifetime.signal.throwIfAborted();
    this.canvas = canvas;
    canvas.ownerDocument?.addEventListener('visibilitychange', this.resetFrameClock);
    const rect = canvas.getBoundingClientRect?.();
    if (rect?.width && rect.height) this.resize(rect.width, rect.height, globalThis.devicePixelRatio || 1);
    else this.resize(canvas.width || 1280, canvas.height || 720, 1);
    try {
      this.blitter = ShmWebGlBlitter.create(canvas, this.onRestored);
      if (this.blitter) {
        canvas.addEventListener?.('webglcontextlost', this.onLost);
      } else {
        this.ctx = canvas.getContext('2d', { alpha: false });
        if (!this.ctx) throw new Error('No available native presentation context');
      }
      const host = this.hostFactory(this.lifetime);
      this.protocol = new RenderProtocolClient(host, this.lifetime, this.size, quality, this.fail);
      this.protocol.setAppearance(this.appearance);
      await this.protocol.connect();
    } catch (error) {
      this.dispose();
      throw error;
    }
  }

  async loadArena(arenaId: string, venueId: string): Promise<void> {
    // Keep the outgoing pixels until the requested scene and its camera have been read back together.
    this.waitingFor = this.arena === arenaId && this.venue === venueId ? undefined : { arenaId, venueId };
  }

  async ensureRobotModel(profileId: string): Promise<void> {
    this.protocol?.requestRobot(profileId);
  }

  setRobotAppearance(appearance: RobotAppearanceConfig): void {
    this.appearance = appearance;
    this.protocol?.setAppearance(appearance);
  }

  setQuality(quality: RenderQualityConfig): void {
    this.protocol?.setQuality(quality);
  }

  resize(width: number, height: number, dpr: number): void {
    const scale = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
    this.physical = {
      width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)),
    };
    this.size = computeRenderSurfaceSize(this.physical.width, this.physical.height);
    // Changing the drawing buffer here would blank the old image before surface.ready.
  }

  hasPresentedFrame(): boolean {
    return !this.failure && this.hasCurrentImage();
  }

  private hasCurrentImage(): boolean {
    return !this.waitingFor && !this.lifetime.signal.aborted && this.protocol?.hasCurrentView === true &&
      !this.isPresentationLost();
  }

  isSuperseded(): boolean {
    return this.protocol?.superseded ?? false;
  }

  isPresentationLost(): boolean {
    return !!this.blitter && (this.replay || !this.blitter.ready);
  }

  onDeviceLost(listener: (error: Error) => void): () => void {
    this.listeners.add(listener);
    if (this.failure) listener(this.failure);
    return () => this.listeners.delete(listener);
  }

  private readonly fail = (error: Error): void => {
    if (this.failure || this.lifetime.signal.aborted) return;
    this.failure = error;
    for (const listener of this.listeners) listener(error);
  };

  private readonly onLost = (): void => {
    this.replay = true;
    clearTimeout(this.lostTimer);
    this.lostTimer = setTimeout(() => this.fail(new Error('Native presentation context lost')), 1500);
  };

  private readonly onRestored = (): void => {
    clearTimeout(this.lostTimer);
    this.replay = true;
  };

  render(frame: RenderFrameState): void {
    if (this.lifetime.signal.aborted || !this.protocol) return;
    if (this.failure) throw this.failure;
    if (this.waitingFor && (frame.arenaId !== this.waitingFor.arenaId || frame.venueId !== this.waitingFor.venueId)) return;
    const upload = this.blitter ? this.blitter.beginUpload(this.replay) : { replayIfNoNew: false };
    if (!upload) return;
    const image = this.protocol.tick(frame, this.size, upload, this.blitter ? this.canvas : undefined);
    if (!image) return;
    const { width, height, bgra, pixels } = image;
    if (this.blitter) {
      this.blitter.present(image.video ?? pixels, width, height, bgra, this.physical.width, this.physical.height);
      if (!this.blitter.ready) return;
    } else {
      this.draw2d(image);
    }
    this.replay = false;
    this.arena = frame.arenaId;
    this.venue = frame.venueId;
    this.waitingFor = undefined;
    const now = performance.now();
    // Measure consecutive foreground presentations, excluding suspended tabs.
    const dt = now - (this.lastFrameMs ?? now);
    if (dt > 0 && dt <= 250) {
      this.intervalMs = this.intervalMs > 0 ? this.intervalMs * .85 + dt * .15 : dt;
    }
    this.lastFrameMs = this.canvas?.ownerDocument?.hidden ? undefined : now;
    this.protocol.confirmPresentation();
  }

  private draw2d({ width, height, bgra, pixels, video }: FrameImage): void {
    if (!this.canvas || !this.ctx) throw new Error('Missing native canvas');
    if (video) {
      if (this.canvas.width !== width) this.canvas.width = width;
      if (this.canvas.height !== height) this.canvas.height = height;
      this.ctx.drawImage(video, 0, 0, width, height);
      return;
    }
    if (!pixels) throw new Error('Missing native image');
    if (!this.image || this.image.width !== width || this.image.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
      this.image = this.ctx.createImageData(width, height);
    }
    const dst = this.image.data;
    if (bgra) {
      for (let i = 0; i < pixels.length; i += 4) {
        dst[i] = pixels[i + 2];
        dst[i + 1] = pixels[i + 1];
        dst[i + 2] = pixels[i];
        dst[i + 3] = 255;
      }
    } else {
      dst.set(pixels);
    }
    this.ctx.putImageData(this.image, 0, 0);
  }

  drawLastFrameToCanvas(target: HTMLCanvasElement): boolean {
    // A closed stream can leave a valid last texture until the viewport disposes it.
    if (!this.hasCurrentImage()) return false;
    const { width, height } = this.physical;
    if (this.blitter) return this.blitter.freeze(target, width, height);
    if (!this.canvas) return false;
    const ctx = target.getContext('2d');
    if (!ctx) return false;
    target.width = width;
    target.height = height;
    ctx.drawImage(this.canvas, 0, 0, width, height);
    return true;
  }

  getIndustrialCameraSource(): IIndustrialCameraSource | null {
    return null; // Engine reads camera slots directly from its render child.
  }

  getStats(): RenderStats {
    const status = this.protocol?.snapshot;
    return {
      backendId: this.id, backendBadge: status?.backendName || '光追渲染器', gpuName: status?.activeGpu || '',
      fps: this.intervalMs > 0 ? Math.round(10000 / this.intervalMs) / 10 : this.protocol?.fps || 0,
      frameTimeMs: Math.round(this.intervalMs * 100) / 100,
      gpuUtilizationPct: status?.gpuUtilizationPct ?? null,
      renderWorkMs: status?.renderWorkMs ?? null,
      drawCalls: 0, triangles: 0, activeArenaId: this.arena,
    };
  }

  dispose(): void {
    if (this.lifetime.signal.aborted && !this.canvas) return;
    this.lifetime.abort();
    this.listeners.clear();
    clearTimeout(this.lostTimer);
    this.canvas?.ownerDocument?.removeEventListener('visibilitychange', this.resetFrameClock);
    this.canvas?.removeEventListener?.('webglcontextlost', this.onLost);
    this.blitter?.dispose();
    this.blitter = null;
    this.ctx = null;
    this.image = this.canvas = this.protocol = undefined;
  }
}

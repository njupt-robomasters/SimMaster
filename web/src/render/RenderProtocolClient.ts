import type { RenderFrameState, RenderQualityConfig, RenderStatus } from '@/contracts';
import { venueForArena } from '@/contracts/ISimulationSession';
import type { RenderShmPollOptions } from '@/contracts/DesktopBridge';
import {
  resolveNativeLighting, type NativeRenderSettings, type RenderControl, type RenderNotification,
  type RenderSize, type RenderSurface,
} from '@/contracts/RenderProtocol';
import type { NativeRenderHost } from './NativeRenderHost';
import { RenderFrameEncoder } from './RenderFrameEncoder';
import { createFrameTransport, type FrameImage, type IFrameTransport, StreamFrameTransport } from './RenderFrameTransport';
import { supportedVideoCodecs, VideoFrameTransport } from './VideoFrameTransport';

let lastEpoch = 0;
const MAX_OUTSTANDING = 3;
const MAX_BUFFERED_BYTES = 256 * 1024;
const READBACK_TIMEOUT_MS = 10_000;

type Upload = Pick<RenderShmPollOptions, 'textureWidth' | 'textureHeight' | 'replayIfNoNew'>;

function cameraKey(frame: RenderFrameState, preview: boolean): string {
  return JSON.stringify([frame.cameraMode, preview ? frame.industrialCamera ?? frame.mainCamera : frame.mainCamera]);
}

/** One v2 socket per viewport. No control or scene messages pass through the engine command socket. */
export class RenderProtocolClient {
  readonly epoch = lastEpoch = (lastEpoch % 0x7fffffff) + 1;
  private readonly encoder = new RenderFrameEncoder();
  private readonly models = new Set<string>();
  private transport: IFrameTransport;
  private codecs: string[] = [];
  private socket?: WebSocket;
  private surfaceSeq = 1;
  private cameraSeq = 0;
  private acknowledged = 0;
  private arena = '';
  private venue = '';
  private dirty = true;
  private settingsKey = '';
  private initialCamera = '';
  private viewMode = 0;
  private viewedRobotId?: number;
  private preview = false;
  private skipThrough = 0;
  private submittedAt = 0;
  private lastTick = 0;
  private lastProgress = 0;
  private sessionReady = false;
  private presented = 0;
  private negotiatingWsFallback = false;
  private stopped = false;
  private error?: Error;
  private status: RenderStatus;
  fps = 0;

  constructor(
    private readonly host: NativeRenderHost,
    private readonly lifetime: AbortController,
    private size: RenderSize,
    private quality: RenderQualityConfig,
    private readonly onFailure: (error: Error) => void,
  ) {
    this.transport = createFrameTransport(host.bridge);
    this.status = {
      available: true, running: false, ...size, backendName: '光追渲染器', shmName: '', activeGpu: '',
      startupStage: 'init', startupProgress: 0,
    };
    this.lifetime.signal.addEventListener('abort', () => this.shutdown(), { once: true });
  }

  get snapshot(): RenderStatus {
    return this.status;
  }

  async connect(): Promise<void> {
    this.host.publish(this.status);
    if (this.transport.kind === 'ws') this.codecs = await supportedVideoCodecs(this.size);
    this.size = this.surfaceSize(this.size);
    this.lifetime.signal.throwIfAborted();
    const socket = await this.host.launch({
      enabled: true, ...this.size, adapterId: this.quality.selectedAdapterId ?? 'auto',
    });
    if (this.stopped) {
      socket.close();
      this.lifetime.signal.throwIfAborted();
    }
    this.socket = socket;
    socket.binaryType = 'arraybuffer';
    await new Promise<void>((resolve, reject) => {
      let connected = false;
      const aborted = () => reject(this.lifetime.signal.reason);
      const opened = () => {
        this.lifetime.signal.removeEventListener('abort', aborted);
        connected = true;
        resolve();
      };
      const fail = (error: Error) => {
        if (this.stopped || this.error) return;
        this.error = error;
        if (connected) this.onFailure(error);
        else reject(error);
      };
      this.lifetime.signal.addEventListener('abort', aborted, { once: true });
      socket.onopen = opened;
      socket.onclose = () => fail(new Error('Native render stream disconnected'));
      socket.onerror = () => fail(new Error('Native render connection failed'));
      socket.onmessage = event => {
        if (this.stopped || this.error) return;
        try {
          this.receive(event.data);
        } catch (err) {
          fail(err instanceof Error ? err : new Error(String(err)));
        }
      };
      if (socket.readyState === WebSocket.OPEN) opened();
      else if (socket.readyState !== WebSocket.CONNECTING) fail(new Error('Native render socket closed'));
    });
  }

  setQuality(quality: RenderQualityConfig): void {
    this.quality = quality;
    this.dirty = true;
  }

  requestRobot(profileId: string): void {
    this.models.add(profileId);
  }

  private settings(): NativeRenderSettings {
    const { preset, msaa, maxFps, mainImaging, aimbotImaging, previewAimbotCamera } = this.quality;
    const settings: NativeRenderSettings = {
      quality: { preset, msaa, maxFps, ...resolveNativeLighting(this.quality, this.status).settings },
      mainImaging, aimbotImaging, previewAimbotCamera,
      venueId: this.venue,
    };
    this.dirty = false;
    return settings;
  }

  private send<K extends keyof RenderControl>(method: K, params: RenderControl[K]): void {
    this.socket!.send(JSON.stringify({ jsonrpc: '2.0', method, params }));
  }

  private bounds(): RenderShmPollOptions {
    return { switchEpoch: this.epoch, minCameraSeq: this.acknowledged + 1, maxCameraSeq: this.cameraSeq };
  }

  private publish(patch: Partial<RenderStatus>): void {
    this.status = { ...this.status, ...patch };
    this.host.publish(this.status);
  }

  private receive(data: string | ArrayBuffer): void {
    if (typeof data !== 'string') {
      if (!(data instanceof ArrayBuffer) || data.byteLength < 4) throw new Error('Invalid render data');
      if (this.transport.receive) this.transport.receive(data, this.bounds());
      else throw new Error('Unexpected render data');
      return;
    }
    const event: RenderNotification = JSON.parse(data);
    if (event.jsonrpc !== '2.0') throw new Error('Expected render JSON-RPC 2.0');
    switch (event.method) {
      case 'session.ready': {
        const { protocolVersion, backend, activeAdapterIndex, adapterDetails, adapterFallback } = event.params;
        const { supportsPlanarReflections } = event.params;
        const gpu = adapterDetails[activeAdapterIndex];
        if (protocolVersion !== 2 || !gpu || !backend || this.sessionReady || typeof gpu.hwRtCapable !== 'boolean' ||
            typeof supportsPlanarReflections !== 'boolean') {
          throw new Error('Invalid render session');
        }
        this.sessionReady = true;
        this.publish({
          running: true, backendName: '光追渲染器 · ' + backend.replace(/^render\s*·\s*/i, ''),
          activeAdapterIndex, adapterDetails, adapterFallback, supportsPlanarReflections,
          activeGpu: gpu.name, activeAdapterId: gpu.id, hwRtCapable: gpu.hwRtCapable,
        });
        if (adapterFallback) this.host.warn('adapter', 'Using available adapter ' + gpu.id);
        break;
      }
      case 'surface.ready':
        this.openSurface(event.params);
        break;
      case 'render.videoFallback':
        if (event.params.surfaceSeq === this.surfaceSeq) this.rawSurface('Hardware encoder stopped');
        break;
      case 'load.progress': {
        if (this.presented) break;
        const { stage, progress, current, total, coldCompile, label } = event.params;
        this.publish({
          // Loading is complete only when our own canvas has consumed the matching readback.
          startupStage: stage === 'ready' ? 'first_frame' : stage,
          startupProgress: progress, startupCurrent: current ?? null,
          startupTotal: total ?? null, startupColdCompile: coldCompile ?? null, startupMessage: label ?? null,
        });
        break;
      }
      case 'frame.stats': {
        const { fps, gpuUtilizationPct, renderWorkMs } = event.params;
        this.fps = fps;
        this.publish({ gpuUtilizationPct: gpuUtilizationPct ?? null, renderWorkMs });
        break;
      }
      case 'render.rayFallback': {
        const { reason, hwRtCapable, rayTracing } = event.params;
        if (typeof hwRtCapable !== 'boolean' || rayTracing !== 'off') {
          throw new Error('Invalid render fallback');
        }
        if (!this.status.rayFallback) this.host.warn('ray', reason);
        this.dirty = true;
        // Quality/feature restrictions do not disable the adapter on subsequent preset changes.
        this.publish({ hwRtCapable, rayFallback: hwRtCapable ? undefined : rayTracing });
        break;
      }
      case 'session.error':
        throw new Error(event.params.message);
      default:
        throw new Error('Unknown render notification');
    }
  }

  private openSurface(surface: RenderSurface): void {
    if (surface.switchEpoch !== this.epoch || surface.surfaceSeq !== this.surfaceSeq) return;
    if (!this.sessionReady || surface.kind !== this.transport.kind ||
        !(surface.format === 'BGRA8' || (surface.format === 'annex-b' && this.codecs.includes(surface.codec))) ||
        surface.width !== this.size.width || surface.height !== this.size.height) {
      throw new Error('Mismatched render surface');
    }
    if (surface.kind === 'ws') {
      this.transport.close();
      this.transport = surface.format === 'annex-b'
        ? new VideoFrameTransport(reason => this.rawSurface(reason))
        : new StreamFrameTransport();
    }
    try {
      this.transport.open(surface);
    } catch (error) {
      if (surface.format === 'annex-b') return this.rawSurface(String(error));
      if (surface.kind !== 'shm') throw error;
      this.host.warn('shm', String(error));
      this.transport.close();
      this.transport = new StreamFrameTransport();
      if (typeof VideoDecoder !== 'undefined' && typeof EncodedVideoChunk !== 'undefined') {
        this.negotiatingWsFallback = true;
        const targetSize = this.size;
        void supportedVideoCodecs(targetSize).then(codecs => {
          this.negotiatingWsFallback = false;
          if (this.stopped || this.error || this.transport.kind !== 'ws') return;
          this.codecs = codecs;
          this.selectSurface(this.surfaceSize(this.size));
        }, () => {
          this.negotiatingWsFallback = false;
          if (this.stopped || this.error || this.transport.kind !== 'ws') return;
          this.codecs = [];
          this.selectSurface(this.size);
        });
      } else {
        this.selectSurface(this.size);
      }
      return;
    }
    this.publish({ ...this.size, shmName: surface.kind === 'shm' ? surface.name : '' });
  }

  private rawSurface(reason: string): void {
    if (this.stopped || !(this.transport instanceof VideoFrameTransport)) return;
    this.host.warn('video', reason);
    this.codecs = [];
    this.transport.close();
    this.transport = new StreamFrameTransport();
    this.selectSurface(this.size);
  }

  private transportRequest(): Pick<RenderControl['transport.select'], 'transport' | 'codecs'> {
    return this.codecs.length ? { transport: 'ws', codecs: this.codecs } : { transport: this.transport.kind };
  }

  private surfaceSize(size: RenderSize): RenderSize {
    // NV12 requires even dimensions. SHM and uncompressed WS retain their exact pixel grid.
    if (!this.codecs.length || !((size.width | size.height) & 1)) return size;
    return { width: size.width & ~1, height: size.height & ~1 };
  }

  private selectSurface(size: RenderSize): void {
    this.transport.close();
    this.size = size;
    this.send('transport.select', { ...size, ...this.transportRequest(), surfaceSeq: ++this.surfaceSeq });
    // The producer invalidates all in-flight copies for the old surface.
    this.acknowledged = this.cameraSeq;
    this.lastProgress = performance.now();
  }

  /** Called once per display tick. Dropped submissions never advance the SRF2 delta baseline. */
  tick(frame: RenderFrameState, size: RenderSize, upload: Upload, canvas?: HTMLCanvasElement): FrameImage | null {
    if (!this.host.assetsCurrent) return null;
    if (this.error) throw this.error;
    const socket = this.socket;
    if (!socket || this.stopped || socket.readyState !== WebSocket.OPEN) return null;
    const now = performance.now();
    size = this.surfaceSize(size);
    if (now - this.lastTick > 1000) this.lastProgress = now; // e.g. a suspended background tab
    this.lastTick = now;
    const bounds = { ...this.bounds(), ...upload };
    if (upload.replayIfNoNew) bounds.minCameraSeq = Math.max(1, this.acknowledged);
    let image = this.transport.read(bounds, canvas);
    if (image) {
      this.acknowledged = image.cameraSeq;
      this.lastProgress = now;
    }
    const congested = socket.bufferedAmount > MAX_BUFFERED_BYTES;
    if (this.presented && (congested || this.cameraSeq > this.acknowledged) && now - this.lastProgress > READBACK_TIMEOUT_MS) {
      throw new Error('Native render readback timeout');
    }
    // The promised first SRF2 must be acknowledged before a newer pose may replace it.
    if (!this.presented && this.acknowledged < this.cameraSeq) return null;
    if (this.cameraSeq && !this.negotiatingWsFallback && (size.width !== this.size.width || size.height !== this.size.height)) {
      this.selectSurface(size);
      image = null;
    }
    if (this.cameraSeq && this.arena !== frame.arenaId) {
      this.send('arena.load', { arenaId: frame.arenaId });
      this.encoder.reset();
      this.acknowledged = this.cameraSeq;
      image = null;
    }
    const viewedRobotId = frame.viewedRobotId ?? frame.robots.find(robot => robot.isLocalPlayer)?.robotId;
    const venue = venueForArena(frame.arenaId, frame.venueId);
    if (this.arena !== frame.arenaId || this.venue !== venue || this.viewedRobotId !== viewedRobotId ||
        this.viewMode !== frame.cameraMode || this.preview !== this.quality.previewAimbotCamera) {
      // Still count old views towards flow control, but never reveal one for the incoming view.
      this.skipThrough = this.cameraSeq;
      this.viewMode = frame.cameraMode;
      this.viewedRobotId = viewedRobotId;
      this.preview = this.quality.previewAimbotCamera;
    }
    if (image && image.cameraSeq <= this.skipThrough) image = null;
    if (!this.presented && image && this.cameraSeq === 1 && now - this.submittedAt > 100 &&
        this.initialCamera !== cameraKey(frame, this.preview)) {
      // First load can take seconds. Catch up once to the live orbit/vehicle before revealing.
      image = null;
    }
    this.arena = frame.arenaId;
    if (this.venue !== venue) {
      this.venue = venue;
      this.dirty = true;
    }
    if (this.cameraSeq - this.acknowledged >= MAX_OUTSTANDING || congested) {
      return image;
    }
    if (!this.cameraSeq) {
      this.size = size;
      const settings = this.settings();
      this.settingsKey = JSON.stringify(settings);
      this.send('session.init', {
        protocolVersion: 2, switchEpoch: this.epoch, cameraSeq: 1,
        ...size, ...this.transportRequest(), surfaceSeq: this.surfaceSeq,
        adapterId: this.quality.selectedAdapterId ?? 'auto', arenaId: this.arena, settings,
      });
      this.initialCamera = cameraKey(frame, this.quality.previewAimbotCamera);
    } else if (this.dirty) {
      const settings = this.settings();
      const key = JSON.stringify(settings);
      if (this.settingsKey !== key) this.send('settings.apply', settings);
      this.settingsKey = key;
    }
    if (!this.presented) {
      this.submittedAt = now;
    }
    if (this.cameraSeq === this.acknowledged) this.lastProgress = now;
    socket.send(this.encoder.encode(frame, this.epoch, ++this.cameraSeq) as Uint8Array<ArrayBuffer>);
    for (const profileId of this.models) this.send('robot.load', { profileId });
    this.models.clear();
    return image;
  }

  get superseded(): boolean {
    return !this.host.assetsCurrent;
  }

  get hasCurrentView(): boolean {
    return this.host.assetsCurrent && this.presented > this.skipThrough;
  }

  confirmPresentation(): void {
    const first = !this.presented;
    this.presented = this.acknowledged;
    if (!first) return;
    this.publish({ startupStage: 'ready', startupProgress: 1, startupCurrent: null, startupTotal: null });
  }

  private shutdown(): void {
    this.stopped = true;
    const socket = this.socket;
    if (socket) {
      socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
      try {
        if (socket.readyState === WebSocket.OPEN) this.send('session.shutdown', {});
      } finally {
        socket.close();
      }
    }
    this.transport.close();
  }
}

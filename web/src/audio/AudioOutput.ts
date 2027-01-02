import { AssetIntegrityError } from '@/contracts';
import { AUDIO_TRACKS, type AudioTrackDescriptor, type CueTrackId, type SfxTrackId } from './audioTracks';

export interface AudioAssets {
  getObjectUrl(relPath: string): Promise<string | null>;
  getArrayBuffer(relPath: string): Promise<ArrayBuffer | null>;
  getAssetUrl(relPath: string): string;
}
type SfxClipTrackId = CueTrackId | SfxTrackId;

export interface PersistedAudioSettings {
  bgmVolume: number;
  sfxVolume: number;
  muted: boolean;
}

interface AudioGraph {
  ctx: AudioContext;
  master: GainNode;
  bgm: GainNode;
  sfx: GainNode;
}

function getAudioContextCtor(): (new () => AudioContext) | null {
  if (typeof globalThis === 'undefined') return null;
  const g = globalThis as typeof globalThis & {
    webkitAudioContext?: new () => AudioContext;
  };
  if (typeof g.AudioContext === 'function') return g.AudioContext;
  if (typeof g.webkitAudioContext === 'function') return g.webkitAudioContext;
  return null;
}

/** One lazily opened WebAudio graph and its decoded clips, shared by all three players. */
export class AudioOutput {
  private graph: AudioGraph | null = null;
  private unlocked = false;
  private readonly decodedBuffers = new Map<SfxClipTrackId, AudioBuffer>();
  private readonly decodingPromises = new Map<SfxClipTrackId, Promise<AudioBuffer | null>>();

  constructor(
    readonly settings: Readonly<PersistedAudioSettings>,
    private readonly applyMediaVolume: () => void,
    private assets?: AudioAssets,
  ) {}

  setAssets(assets: AudioAssets): void {
    this.assets = assets;
  }

  get fallbackAssets(): Pick<AudioAssets, 'getObjectUrl'> | undefined {
    return this.assets;
  }

  get current(): AudioContext | null {
    return this.graph?.ctx ?? null;
  }

  get isUnlocked(): boolean {
    return this.unlocked;
  }

  ensureGraph(): Pick<AudioGraph, 'ctx' | 'bgm' | 'sfx'> | null {
    if (this.graph) return this.graph;
    const Ctor = getAudioContextCtor();
    if (!Ctor) return null;
    try {
      const ctx = new Ctor();
      const master = ctx.createGain();
      const bgm = ctx.createGain();
      const sfx = ctx.createGain();

      // Initialize exact gain values BEFORE connecting to ctx.destination so a muted
      // AudioContext NEVER leaks a 1.0 -> 0.0 exponential ramp burst on frame 1.
      const effectiveMaster = this.settings.muted ? 0 : 1;
      master.gain.value = effectiveMaster;
      bgm.gain.value = this.settings.bgmVolume;
      sfx.gain.value = this.settings.sfxVolume;
      try {
        const now = ctx.currentTime;
        master.gain.setValueAtTime?.(effectiveMaster, now);
        bgm.gain.setValueAtTime?.(this.settings.bgmVolume, now);
        sfx.gain.setValueAtTime?.(this.settings.sfxVolume, now);
      } catch { /* intentionally ignored: minimal test mocks without setValueAtTime */ }

      bgm.connect(master);
      sfx.connect(master);
      master.connect(ctx.destination);

      this.graph = { ctx, master, bgm, sfx };
      this.syncContext(ctx);
      return this.graph;
    } catch {
      return null;
    }
  }

  syncContext(ctx: AudioContext): void {
    this.unlocked = ctx.state === 'running';
    this.applyGains();
  }

  applyGains(): void {
    if (this.graph) {
      const { ctx, master, bgm, sfx } = this.graph;
      const now = ctx.currentTime;
      try {
        master.gain.cancelScheduledValues?.(now);
        if (this.settings.muted) {
          // Immediate hard zero on mute — zero decay tail or startup burst.
          master.gain.setValueAtTime?.(0, now);
          master.gain.value = 0;
        } else {
          master.gain.setTargetAtTime(1, now, 0.015);
        }
        bgm.gain.setTargetAtTime(this.settings.bgmVolume, now, 0.02);
        sfx.gain.setTargetAtTime(this.settings.sfxVolume, now, 0.015);
      } catch {
        master.gain.value = this.settings.muted ? 0 : 1;
        bgm.gain.value = this.settings.bgmVolume;
        sfx.gain.value = this.settings.sfxVolume;
      }
    }
    this.applyMediaVolume();
  }

  async resolveBgmUrl(track: AudioTrackDescriptor): Promise<string | null> {
    if (this.assets) {
      try {
        const objUrl = await this.assets.getObjectUrl(track.path);
        if (objUrl) return objUrl;
      } catch (error) {
        if (error instanceof AssetIntegrityError) return null;
      }
      return this.assets.getAssetUrl(track.path);
    }
    return `./assets/${track.path}`;
  }

  async decode(ctx: AudioContext, trackId: SfxClipTrackId): Promise<AudioBuffer | null> {
    const track = AUDIO_TRACKS[trackId];
    const cached = this.decodedBuffers.get(trackId);
    if (cached) return cached;

    const pending = this.decodingPromises.get(trackId);
    if (pending) return pending;

    let promise: Promise<AudioBuffer | null> | null = null;
    promise = (async (): Promise<AudioBuffer | null> => {
      try {
        let bytes: ArrayBuffer | null = null;
        if (this.assets) {
          bytes = await this.assets.getArrayBuffer(track.path);
        } else if (typeof globalThis.fetch === 'function') {
          const res = await globalThis.fetch(`./assets/${track.path}`);
          if (res.ok) {
            bytes = await res.arrayBuffer();
          }
        }
        if (!bytes || bytes.byteLength === 0) return null;
        const decoded = await ctx.decodeAudioData(bytes.slice(0));
        if (this.current === ctx) this.decodedBuffers.set(trackId, decoded);
        return decoded;
      } catch {
        return null;
      } finally {
        if (this.decodingPromises.get(trackId) === promise) {
          this.decodingPromises.delete(trackId);
        }
      }
    })();

    this.decodingPromises.set(trackId, promise);
    return promise;
  }

  dispose(): void {
    this.unlocked = false;
    this.decodedBuffers.clear();
    this.decodingPromises.clear();
    if (this.graph) {
      try {
        void this.graph.ctx.close();
      } catch { /* intentionally ignored: the browser may have already closed the context */ }
      this.graph = null;
    }
  }
}

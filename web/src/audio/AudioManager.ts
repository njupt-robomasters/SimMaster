import type { AssetManager } from '@/assets/AssetManager';
import { AssetIntegrityError } from '@/assets/assetIntegrity';
import type { RoomAudioAnchor } from '@/net/sync/RoomAudioClock';
import { alignBgmElement, stageTrack, RoomAudioPlayback, type CueCursor } from './RoomAudioPlayback';

export type BgmTrackId = 'prep_3min' | 'match_loop' | 'robot_heart';
export type CueTrackId = 'countdown_5s' | 'match_end';
export type SfxTrackId =
  | 'fire_17mm'
  | 'fire_42mm'
  | 'hit_17mm'
  | 'hit_42mm'
  | 'rune_activate'
  | 'base_alarm'
  | 'base_destroyed'
  | 'base_unfold'
  | 'level_up'
  | 'robot_death'
  | 'firstblood'
  | 'doublekill'
  | 'triplekill'
  | 'quadrakill'
  | 'pentakill'
  | 'ace'
  | 'enemy_killed'
  | 'ally_killed'
  | 'self_killed'
  | 'dart_hit'
  | 'missile';
export type AudioTrackId = BgmTrackId | CueTrackId | SfxTrackId;

export interface AudioState {
  bgmVolume: number; // 0..1
  sfxVolume: number; // 0..1
  muted: boolean;
  unlocked: boolean;
  activeBgm: BgmTrackId | null;
}

export interface AudioTrackDescriptor {
  id: AudioTrackId;
  path: string;
  channel: 'bgm' | 'sfx';
  defaultLoop: boolean;
}

export const AUDIO_TRACKS: Record<AudioTrackId, AudioTrackDescriptor> = {
  prep_3min: {
    id: 'prep_3min',
    path: 'audio/bgm/prep_3min.mp3',
    channel: 'bgm',
    defaultLoop: true,
  },
  match_loop: {
    id: 'match_loop',
    path: 'audio/bgm/match_loop.mp3',
    channel: 'bgm',
    defaultLoop: true,
  },
  robot_heart: {
    id: 'robot_heart',
    path: 'audio/bgm/robot_heart.mp3',
    channel: 'bgm',
    defaultLoop: true,
  },
  countdown_5s: {
    id: 'countdown_5s',
    path: 'audio/bgm/countdown_5s.mp3',
    channel: 'sfx',
    defaultLoop: false,
  },
  match_end: {
    id: 'match_end',
    path: 'audio/bgm/match_end.mp3',
    channel: 'sfx',
    defaultLoop: false,
  },
  fire_17mm: {
    id: 'fire_17mm',
    path: 'audio/sfx/fire_17mm.mp3',
    channel: 'sfx',
    defaultLoop: false,
  },
  fire_42mm: {
    id: 'fire_42mm',
    path: 'audio/sfx/fire_42mm.mp3',
    channel: 'sfx',
    defaultLoop: false,
  },
  hit_17mm: {
    id: 'hit_17mm',
    path: 'audio/sfx/hit_17mm.mp3',
    channel: 'sfx',
    defaultLoop: false,
  },
  hit_42mm: {
    id: 'hit_42mm',
    path: 'audio/sfx/hit_42mm.mp3',
    channel: 'sfx',
    defaultLoop: false,
  },
  rune_activate: {
    id: 'rune_activate',
    path: 'audio/sfx/rune_activate.mp3',
    channel: 'sfx',
    defaultLoop: false,
  },
  base_alarm: {
    id: 'base_alarm',
    path: 'audio/sfx/base_alarm.mp3',
    channel: 'sfx',
    defaultLoop: false,
  },
  base_destroyed: {
    id: 'base_destroyed',
    path: 'audio/sfx/base_destroyed.mp3',
    channel: 'sfx',
    defaultLoop: false,
  },
  base_unfold: {
    id: 'base_unfold',
    path: 'audio/sfx/base_unfold.mp3',
    channel: 'sfx',
    defaultLoop: false,
  },
  level_up: {
    id: 'level_up',
    path: 'audio/sfx/level_up.mp3',
    channel: 'sfx',
    defaultLoop: false,
  },
  robot_death: {
    id: 'robot_death',
    path: 'audio/sfx/robot_death.mp3',
    channel: 'sfx',
    defaultLoop: false,
  },
  firstblood: {
    id: 'firstblood',
    path: 'audio/sfx/firstblood.mp3',
    channel: 'sfx',
    defaultLoop: false,
  },
  doublekill: {
    id: 'doublekill',
    path: 'audio/sfx/doublekill.mp3',
    channel: 'sfx',
    defaultLoop: false,
  },
  triplekill: {
    id: 'triplekill',
    path: 'audio/sfx/triplekill.mp3',
    channel: 'sfx',
    defaultLoop: false,
  },
  quadrakill: {
    id: 'quadrakill',
    path: 'audio/sfx/quadrakill.mp3',
    channel: 'sfx',
    defaultLoop: false,
  },
  pentakill: {
    id: 'pentakill',
    path: 'audio/sfx/pentakill.mp3',
    channel: 'sfx',
    defaultLoop: false,
  },
  ace: {
    id: 'ace',
    path: 'audio/sfx/ace.mp3',
    channel: 'sfx',
    defaultLoop: false,
  },
  enemy_killed: {
    id: 'enemy_killed',
    path: 'audio/sfx/enemy_killed.mp3',
    channel: 'sfx',
    defaultLoop: false,
  },
  ally_killed: {
    id: 'ally_killed',
    path: 'audio/sfx/ally_killed.mp3',
    channel: 'sfx',
    defaultLoop: false,
  },
  self_killed: {
    id: 'self_killed',
    path: 'audio/sfx/self_killed.mp3',
    channel: 'sfx',
    defaultLoop: false,
  },
  dart_hit: {
    id: 'dart_hit',
    path: 'audio/sfx/dart_hit.mp3',
    channel: 'sfx',
    defaultLoop: false,
  },
  missile: {
    id: 'missile',
    path: 'audio/sfx/missile.mp3',
    channel: 'sfx',
    defaultLoop: false,
  },
};

export interface AudioManagerOptions {
  assetManager?: Pick<AssetManager, 'getObjectUrl' | 'getArrayBuffer' | 'getAssetUrl'>;
  storageKey?: string;
  defaultBgmVolume?: number;
  defaultSfxVolume?: number;
  defaultMuted?: boolean;
}

export interface PersistedAudioSettings {
  bgmVolume: number;
  sfxVolume: number;
  muted: boolean;
}

export interface AudioMutationOptions {
  /** Whether to write the updated setting to `localStorage` (default: `true`). Pass `false` for ephemeral silences such as Desktop handoff park. */
  persist?: boolean;
}

type AudioStateListener = (state: AudioState) => void;
type SfxClipTrackId = CueTrackId | SfxTrackId;

export const AUDIO_STORAGE_KEY = 'simmaster.audio.v1';
const DEFAULT_STORAGE_KEY = AUDIO_STORAGE_KEY;
const DEFAULT_BGM_VOLUME = 0.35;
const DEFAULT_SFX_VOLUME = 0.75;

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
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

/**
 * Synchronously reads and validates persisted audio preferences from `localStorage`.
 * Safe in SSR/headless/restricted privacy contexts (returns `{}` on failure).
 */
export function readPersistedAudioSettings(
  storageKey = DEFAULT_STORAGE_KEY,
): Partial<PersistedAudioSettings> {
  try {
    if (typeof globalThis.localStorage === 'undefined') return {};
    const raw = globalThis.localStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Partial<PersistedAudioSettings> | null;
    if (!parsed || typeof parsed !== 'object') return {};
    return {
      bgmVolume:
        typeof parsed.bgmVolume === 'number' && Number.isFinite(parsed.bgmVolume)
          ? clampUnit(parsed.bgmVolume)
          : undefined,
      sfxVolume:
        typeof parsed.sfxVolume === 'number' && Number.isFinite(parsed.sfxVolume)
          ? clampUnit(parsed.sfxVolume)
          : undefined,
      muted: typeof parsed.muted === 'boolean' ? parsed.muted : undefined,
    };
  } catch {
    return {};
  }
}

function saveSettings(storageKey: string, settings: PersistedAudioSettings): void {
  try {
    if (typeof globalThis.localStorage === 'undefined') return;
    globalThis.localStorage.setItem(storageKey, JSON.stringify(settings));
  } catch {
    // Ignore storage quota/privacy restrictions.
  }
}

/**
 * Dual-channel WebAudio engine (BGM + official gameplay SFX) with independent volumes,
 * mute persistence, first-gesture AudioContext unlock, and AssetManager-backed playback.
 */
export class AudioManager {
  private readonly storageKey: string;
  private assetManager?: Pick<AssetManager, 'getObjectUrl' | 'getArrayBuffer' | 'getAssetUrl'>;

  private bgmVolume: number;
  private sfxVolume: number;
  private muted: boolean;
  private unlocked = false;
  private activeBgm: BgmTrackId | null = null;
  private activeBgmLoop = true;

  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private bgmGain: GainNode | null = null;
  private sfxGain: GainNode | null = null;

  private bgmElement: HTMLAudioElement | null = null;
  private readonly roomAudio = new RoomAudioPlayback(this);
  private bgmSourceNode: MediaElementAudioSourceNode | null = null;
  private bgmFadeTimer: ReturnType<typeof setInterval> | null = null;
  private bgmFadeResolve: (() => void) | null = null;
  private bgmRequestToken = 0;
  private bgmLoadingToken = 0;
  private bgmLoadingTrack: BgmTrackId | null = null;
  private bgmPausedForMatchPause = false;

  private cueRequestToken = 0;
  private pendingCueSequenceToken = 0;
  private activeCueId: CueTrackId | null = null;
  private activeCuePromise: Promise<boolean> | null = null;
  private activeCueCancel: (() => void) | null = null;

  private readonly activeFallbackSfxElements = new Set<HTMLAudioElement>();
  private fallbackSfxGeneration = 0;
  private readonly decodedBuffers = new Map<SfxClipTrackId, AudioBuffer>();
  private readonly decodingPromises = new Map<SfxClipTrackId, Promise<AudioBuffer | null>>();
  private readonly listeners = new Set<AudioStateListener>();
  private uninstallUnlock: (() => void) | null = null;

  constructor(options: AudioManagerOptions = {}) {
    this.storageKey = options.storageKey ?? DEFAULT_STORAGE_KEY;
    this.assetManager = options.assetManager;

    const saved = readPersistedAudioSettings(this.storageKey);
    this.bgmVolume = clampUnit(saved.bgmVolume ?? options.defaultBgmVolume ?? DEFAULT_BGM_VOLUME);
    this.sfxVolume = clampUnit(saved.sfxVolume ?? options.defaultSfxVolume ?? DEFAULT_SFX_VOLUME);
    this.muted = saved.muted ?? options.defaultMuted ?? false;
  }

  /** Synchronously re-hydrates state from `localStorage` without overwriting disk. */
  reloadFromStorage(): AudioState {
    const saved = readPersistedAudioSettings(this.storageKey);
    if (typeof saved.bgmVolume === 'number') {
      this.bgmVolume = clampUnit(saved.bgmVolume);
    }
    if (typeof saved.sfxVolume === 'number') {
      this.sfxVolume = clampUnit(saved.sfxVolume);
    }
    if (typeof saved.muted === 'boolean') {
      const wasMuted = this.muted;
      this.muted = saved.muted;
      if (this.muted) {
        this.cancelForMute();
      } else if (wasMuted) {
        this.applyGains();
        this.roomAudio.refresh();
        void this.unlock();
        if (this.activeBgm) {
          this.resumeActiveBgmAfterUnmute();
        }
        this.emitState();
        return this.getState();
      }
    }
    this.applyGains();
    this.roomAudio.refresh();
    this.emitState();
    return this.getState();
  }

  setAssetManager(
    manager: Pick<AssetManager, 'getObjectUrl' | 'getArrayBuffer' | 'getAssetUrl'>,
  ): void {
    this.assetManager = manager;
  }

  getState(): AudioState {
    return {
      bgmVolume: this.bgmVolume,
      sfxVolume: this.sfxVolume,
      muted: this.muted,
      unlocked: this.unlocked,
      activeBgm: this.activeBgm,
    };
  }

  cursorForStage(stage: import('@/contracts').MatchStage): number | null {
    if (!this.bgmElement || !this.activeBgm || stageTrack(stage) !== this.activeBgm) return null;
    return this.bgmElement.currentTime * 1000;
  }

  setRoomAudioAnchor(anchor: RoomAudioAnchor | null): void {
    this.roomAudio.setAnchor(anchor);
  }

  alignBgm(positionMs: number | null): void {
    if (this.bgmElement) alignBgmElement(this.bgmElement, positionMs);
  }

  selectRoomBgm(track: BgmTrackId): void {
    if (this.bgmPausedForMatchPause && this.activeBgm === track) {
      this.resumeBgm();
    } else if (!this.isBgmLoadInFlight(track)) {
      void this.playBgm(track, { fadeMs: 0 });
    }
  }

  onStateChange(listener: AudioStateListener): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => {
      this.listeners.delete(listener);
    };
  }

  setBgmVolume(volume: number, options?: AudioMutationOptions): void {
    this.bgmVolume = clampUnit(volume);
    this.persistAndApply(options?.persist ?? true);
  }

  setSfxVolume(volume: number, options?: AudioMutationOptions): void {
    this.sfxVolume = clampUnit(volume);
    this.persistAndApply(options?.persist ?? true);
  }

  setMuted(muted: boolean, options?: AudioMutationOptions): void {
    const nextMuted = Boolean(muted);
    const wasMuted = this.muted;
    this.muted = nextMuted;
    if (nextMuted) this.cancelForMute();
    this.persistAndApply(options?.persist ?? true);
    if (wasMuted !== nextMuted) this.roomAudio.refresh();
    if (!nextMuted) {
      void this.unlock();
      if (wasMuted && this.activeBgm) {
        this.resumeActiveBgmAfterUnmute();
      }
    }
  }

  private cancelForMute(): void {
    // Remember the newest request here. An older URL promise can still resolve after a stage change.
    if (this.bgmLoadingTrack && this.bgmLoadingToken === this.bgmRequestToken) {
      this.activeBgm = this.bgmLoadingTrack;
      this.teardownBgmElement();
    }
    this.bgmRequestToken += 1;
    this.bgmLoadingToken = 0;
    this.bgmLoadingTrack = null;
    this.stopActiveCueOnly();
    this.stopAllFallbackSfxElements();
  }

  toggleMute(options?: AudioMutationOptions): boolean {
    this.setMuted(!this.muted, options);
    return this.muted;
  }

  private isBgmLoadInFlight(trackId: BgmTrackId): boolean {
    return this.bgmLoadingToken === this.bgmRequestToken && this.bgmLoadingTrack === trackId;
  }

  private resumeActiveBgmAfterUnmute(): void {
    if (this.muted || !this.activeBgm || this.bgmPausedForMatchPause) return;
    if (this.bgmElement) {
      this.bgmElement.muted = false;
      this.applyGains();
      if (this.ctx?.state === 'suspended') {
        void this.unlock();
      }
      if (this.bgmElement.paused) {
        try {
          void Promise.resolve(this.bgmElement.play()).catch(() => {});
        } catch {
          // Autoplay blocked until next user gesture.
        }
      }
    } else if (!this.isBgmLoadInFlight(this.activeBgm)) {
      void this.playBgmInternal(this.activeBgm, { loop: this.activeBgmLoop, fadeMs: 0 });
    }
  }

  /** Automatically resumes WebAudio on first user pointer/key/touch gesture. */
  installUnlockHooks(): () => void {
    if (this.uninstallUnlock) {
      return this.uninstallUnlock;
    }
    if (typeof globalThis.addEventListener !== 'function') {
      return () => {};
    }

    const events = ['pointerdown', 'keydown', 'touchstart'] as const;
    const onGesture = () => {
      void this.unlock().then((ok) => {
        if (ok) {
          this.uninstallUnlock?.();
        }
      });
    };

    for (const evt of events) {
      globalThis.addEventListener(evt, onGesture, { capture: true, passive: true });
    }

    const cleanup = () => {
      for (const evt of events) {
        globalThis.removeEventListener(evt, onGesture, true);
      }
      if (this.uninstallUnlock === cleanup) {
        this.uninstallUnlock = null;
      }
    };
    this.uninstallUnlock = cleanup;
    return cleanup;
  }

  async unlock(): Promise<boolean> {
    // Hard mute gate: never create/resume AudioContext or start BGM while muted.
    if (this.muted) {
      this.applyGains();
      return false;
    }

    const ctx = this.ensureContext();
    if (!ctx) return false;

    try {
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }
      // Re-check mute after async resume in case user muted mid-flight.
      if (this.muted) {
        this.applyGains();
        this.emitState();
        return false;
      }
      this.unlocked = ctx.state === 'running';
      this.applyGains();
      if (this.unlocked) this.roomAudio.refresh();
      if (this.unlocked && !this.muted && this.activeBgm && !this.bgmPausedForMatchPause) {
        if (this.bgmElement) {
          this.bgmElement.muted = false;
          if (this.bgmElement.paused) {
            void Promise.resolve(this.bgmElement.play()).catch(() => {});
          }
        } else if (!this.isBgmLoadInFlight(this.activeBgm)) {
          void this.playBgmInternal(this.activeBgm, { loop: this.activeBgmLoop, fadeMs: 0 });
        }
      }
      this.emitState();
      return this.unlocked;
    } catch {
      return false;
    }
  }

  private ensureContext(): AudioContext | null {
    if (this.ctx) return this.ctx;
    const Ctor = getAudioContextCtor();
    if (!Ctor) return null;
    try {
      const ctx = new Ctor();
      const master = ctx.createGain();
      const bgm = ctx.createGain();
      const sfx = ctx.createGain();

      // Initialize exact gain values BEFORE connecting to ctx.destination so a muted
      // AudioContext NEVER leaks a 1.0 -> 0.0 exponential ramp burst on frame 1.
      const effectiveMaster = this.muted ? 0 : 1;
      master.gain.value = effectiveMaster;
      bgm.gain.value = this.bgmVolume;
      sfx.gain.value = this.sfxVolume;
      try {
        const now = ctx.currentTime;
        master.gain.setValueAtTime?.(effectiveMaster, now);
        bgm.gain.setValueAtTime?.(this.bgmVolume, now);
        sfx.gain.setValueAtTime?.(this.sfxVolume, now);
      } catch {
        // Ignore minimal test mocks without setValueAtTime.
      }

      bgm.connect(master);
      sfx.connect(master);
      master.connect(ctx.destination);

      this.ctx = ctx;
      this.masterGain = master;
      this.bgmGain = bgm;
      this.sfxGain = sfx;
      this.unlocked = ctx.state === 'running';
      this.applyGains();
      return ctx;
    } catch {
      return null;
    }
  }

  private applyGains(): void {
    const effectiveMaster = this.muted ? 0 : 1;
    if (this.ctx && this.masterGain && this.bgmGain && this.sfxGain) {
      const now = this.ctx.currentTime;
      try {
        this.masterGain.gain.cancelScheduledValues?.(now);
        if (this.muted) {
          // Immediate hard zero on mute — zero decay tail or startup burst.
          this.masterGain.gain.setValueAtTime?.(0, now);
          this.masterGain.gain.value = 0;
        } else {
          this.masterGain.gain.setTargetAtTime(1, now, 0.015);
        }
        this.bgmGain.gain.setTargetAtTime(this.bgmVolume, now, 0.02);
        this.sfxGain.gain.setTargetAtTime(this.sfxVolume, now, 0.015);
      } catch {
        this.masterGain.gain.value = effectiveMaster;
        this.bgmGain.gain.value = this.bgmVolume;
        this.sfxGain.gain.value = this.sfxVolume;
      }
    }

    if (this.bgmElement) {
      this.alignBgm(null);
      this.bgmElement.muted = this.muted;
      // If routed through WebAudio MediaElementSourceNode, gain is controlled by bgmGain/masterGain.
      this.bgmElement.volume = this.muted
        ? 0
        : this.bgmSourceNode
          ? 1
          : this.bgmVolume;
      if (this.muted && !this.bgmElement.paused) {
        try {
          this.bgmElement.pause();
        } catch {
          // Ignore pause errors on disposed elements.
        }
      }
    }
  }

  private persistAndApply(persist = true): void {
    if (persist) {
      saveSettings(this.storageKey, {
        bgmVolume: this.bgmVolume,
        sfxVolume: this.sfxVolume,
        muted: this.muted,
      });
    }
    this.applyGains();
    this.emitState();
  }

  private emitState(): void {
    const snapshot = this.getState();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // Ignore subscriber errors.
      }
    }
  }

  private async resolveUrl(track: AudioTrackDescriptor): Promise<string | null> {
    if (this.assetManager) {
      try {
        const objUrl = await this.assetManager.getObjectUrl(track.path);
        if (objUrl) return objUrl;
      } catch (error) {
        if (error instanceof AssetIntegrityError) return null;
      }
      return this.assetManager.getAssetUrl(track.path);
    }
    return `./assets/${track.path}`;
  }

  async playBgm(
    trackId: BgmTrackId,
    options: { loop?: boolean; fadeMs?: number } = {},
  ): Promise<boolean> {
    // Switching BGM explicitly cancels any pending cue->BGM continuation and active one-shot cue.
    this.pendingCueSequenceToken += 1;
    this.stopActiveCueOnly();
    this.bgmPausedForMatchPause = false;
    return this.playBgmInternal(trackId, options);
  }

  private async playBgmInternal(
    trackId: BgmTrackId,
    options: { loop?: boolean; fadeMs?: number } = {},
  ): Promise<boolean> {
    const track = AUDIO_TRACKS[trackId];
    const loop = options.loop ?? track.defaultLoop;

    // Hard mute gate: record intended BGM track so unmuting later starts the right track,
    // but NEVER instantiate HTMLAudioElement, wake AudioContext, or call el.play() while muted!
    if (this.muted) {
      this.bgmRequestToken += 1;
      // Muting already paused the element. A same-track page or room change
      // still needs its cursor for resume and for the host's initial anchor.
      if (this.activeBgm !== trackId) this.teardownBgmElement();
      else if (this.bgmElement) this.bgmElement.loop = loop;
      this.activeBgm = trackId;
      this.activeBgmLoop = loop;
      this.emitState();
      return false;
    }

    if (this.activeBgm === trackId && this.bgmElement && !this.bgmElement.paused && this.bgmFadeTimer === null) {
      this.bgmElement.muted = false;
      this.activeBgmLoop = loop;
      return true;
    }

    const token = ++this.bgmRequestToken;
    this.bgmLoadingToken = token;
    this.bgmLoadingTrack = trackId;
    this.activeBgmLoop = loop;
    const fadeMs = Math.max(0, options.fadeMs ?? 450);

    try {
      if (this.bgmElement && fadeMs > 0) {
        await this.fadeOutBgmElement(this.bgmElement, Math.min(fadeMs, 350));
      } else {
        this.teardownBgmElement();
      }

      if (token !== this.bgmRequestToken) return false;
      if (typeof Audio === 'undefined') {
        this.activeBgm = trackId;
        this.activeBgmLoop = loop;
        this.emitState();
        return false;
      }

      const url = await this.resolveUrl(track);
      if (!url || token !== this.bgmRequestToken) return false;

      const el = new Audio(url);
      el.loop = loop;
      el.preservesPitch = true;
      el.preload = 'auto';
      el.muted = false;

      const ctx = this.ensureContext();
      if (ctx && ctx.state === 'suspended') {
        void ctx
          .resume()
          .then(() => {
            if (this.ctx === ctx && !this.muted) {
              this.unlocked = ctx.state === 'running';
              this.applyGains();
              this.emitState();
            }
          })
          .catch(() => {});
      }
      if (ctx && this.bgmGain && typeof ctx.createMediaElementSource === 'function') {
        try {
          const src = ctx.createMediaElementSource(el);
          src.connect(this.bgmGain);
          this.bgmSourceNode = src;
          el.volume = 1;
        } catch {
          this.bgmSourceNode = null;
          el.volume = this.muted ? 0 : this.bgmVolume;
        }
      } else {
        this.bgmSourceNode = null;
        el.volume = this.muted ? 0 : this.bgmVolume;
      }

      this.bgmElement = el;
      this.activeBgm = trackId;
      this.activeBgmLoop = loop;
      this.roomAudio.refresh();
      el.addEventListener?.('loadedmetadata', () => {
        if (this.bgmElement === el) this.roomAudio.refresh();
      }, { once: true });
      this.emitState();

      if (this.muted || token !== this.bgmRequestToken) {
        this.teardownBgmElement();
        return false;
      }

      try {
        await el.play();
        if (this.muted) {
          el.muted = true;
          el.volume = 0;
          el.pause();
          return false;
        }
        return true;
      } catch {
        // Autoplay blocked until first gesture; keep track selected silently without error.
        return false;
      }
    } finally {
      if (this.bgmLoadingToken === token) {
        this.bgmLoadingToken = 0;
        this.bgmLoadingTrack = null;
      }
    }
  }

  stopBgm(fadeMs = 250): void {
    this.pendingCueSequenceToken += 1;
    this.stopActiveCueOnly();
    this.bgmPausedForMatchPause = false;
    this.stopBgmInternal(fadeMs);
  }

  private stopBgmInternal(fadeMs = 250): void {
    this.bgmRequestToken += 1;
    this.bgmLoadingToken = 0;
    this.bgmLoadingTrack = null;
    const el = this.bgmElement;
    this.activeBgm = null;
    this.emitState();
    if (!el) return;

    if (fadeMs > 0) {
      void this.fadeOutBgmElement(el, fadeMs);
    } else {
      this.teardownBgmElement();
    }
  }

  /** Pauses active BGM in place (for MatchStage.Paused) without switching tracks. */
  pauseBgm(positionMs?: number): void {
    this.pendingCueSequenceToken += 1;
    this.stopActiveCueOnly();
    this.bgmRequestToken += 1;
    this.bgmLoadingToken = 0;
    this.bgmLoadingTrack = null;
    this.bgmPausedForMatchPause = true;
    this.clearBgmFadeTimer();
    if (this.bgmElement && !this.bgmElement.paused) {
      try {
        this.bgmElement.pause();
      } catch {
        // Ignore.
      }
    }
    const duration = this.bgmElement?.duration;
    if (this.bgmElement && duration && Number.isFinite(duration) && positionMs !== undefined) {
      this.bgmElement.currentTime = (positionMs / 1000) % duration;
    }
  }

  /** Resumes BGM paused by `pauseBgm()` when exiting MatchStage.Paused. */
  resumeBgm(): void {
    if (!this.bgmPausedForMatchPause) return;
    this.bgmPausedForMatchPause = false;
    if (this.muted || !this.activeBgm) return;
    if (this.ctx?.state === 'suspended') {
      void this.unlock();
    }
    if (this.bgmElement) {
      this.bgmElement.muted = false;
      this.applyGains();
      if (this.bgmElement.paused) {
        try {
          void Promise.resolve(this.bgmElement.play()).catch(() => {});
        } catch {
          // Ignore autoplay restrictions.
        }
      }
    } else if (!this.isBgmLoadInFlight(this.activeBgm)) {
      void this.playBgmInternal(this.activeBgm, { loop: this.activeBgmLoop, fadeMs: 0 });
    }
  }

  /** Cancels any active cue playback and any pending cue-then-BGM continuation. */
  stopCue(): void {
    this.pendingCueSequenceToken += 1;
    this.stopActiveCueOnly();
  }

  private stopActiveCueOnly(): void {
    this.cueRequestToken += 1;
    const cancel = this.activeCueCancel;
    this.activeCueCancel = null;
    this.activeCueId = null;
    this.activeCuePromise = null;
    if (cancel) {
      try {
        cancel();
      } catch {
        // Ignore cleanup errors.
      }
    }
  }

  isCuePlaying(cueId?: CueTrackId): boolean {
    if (!this.activeCueId) return false;
    return cueId === undefined ? true : this.activeCueId === cueId;
  }

  private clearBgmFadeTimer(): void {
    if (this.bgmFadeTimer !== null) {
      clearInterval(this.bgmFadeTimer);
      this.bgmFadeTimer = null;
    }
    if (this.bgmFadeResolve !== null) {
      const resolve = this.bgmFadeResolve;
      this.bgmFadeResolve = null;
      resolve();
    }
  }

  private fadeOutBgmElement(el: HTMLAudioElement, durationMs: number): Promise<void> {
    this.clearBgmFadeTimer();
    return new Promise<void>((resolve) => {
      const startVol = el.volume;
      const steps = 8;
      const stepMs = Math.max(15, Math.floor(durationMs / steps));
      let current = 0;
      let settled = false;

      const finish = () => {
        if (settled) return;
        settled = true;
        if (this.bgmFadeResolve === finish) {
          this.bgmFadeResolve = null;
        }
        resolve();
      };
      this.bgmFadeResolve = finish;

      this.bgmFadeTimer = setInterval(() => {
        current += 1;
        const ratio = this.muted ? 0 : Math.max(0, 1 - current / steps);
        try {
          if (this.muted) {
            el.muted = true;
          }
          el.volume = startVol * ratio;
        } catch {
          // Ignore.
        }
        if (this.muted || current >= steps) {
          if (this.bgmFadeTimer !== null) {
            clearInterval(this.bgmFadeTimer);
            this.bgmFadeTimer = null;
          }
          if (this.bgmElement === el) {
            this.teardownBgmElement();
          } else {
            try {
              el.pause();
            } catch {
              // Ignore.
            }
          }
          finish();
        }
      }, stepMs);
    });
  }

  private teardownBgmElement(): void {
    this.alignBgm(null);
    this.clearBgmFadeTimer();
    if (this.bgmSourceNode) {
      try {
        this.bgmSourceNode.disconnect();
      } catch {
        // Ignore.
      }
      this.bgmSourceNode = null;
    }
    if (this.bgmElement) {
      try {
        this.bgmElement.pause();
        this.bgmElement.src = '';
      } catch {
        // Ignore.
      }
      this.bgmElement = null;
    }
  }

  private trackFallbackSfxElement(el: HTMLAudioElement): void {
    this.activeFallbackSfxElements.add(el);
    const cleanup = () => {
      this.activeFallbackSfxElements.delete(el);
      if (typeof el.removeEventListener === 'function') {
        el.removeEventListener('ended', cleanup);
        el.removeEventListener('error', cleanup);
      }
    };
    if (typeof el.addEventListener === 'function') {
      el.addEventListener('ended', cleanup, { once: true });
      el.addEventListener('error', cleanup, { once: true });
    } else {
      el.onended = cleanup;
      el.onerror = cleanup;
    }
  }

  private stopFallbackSfxElement(el: HTMLAudioElement): void {
    this.activeFallbackSfxElements.delete(el);
    try {
      el.muted = true;
      el.volume = 0;
      el.pause();
      el.src = '';
    } catch {
      // Ignore cleanup errors on mock/disposed elements.
    }
  }

  private stopAllFallbackSfxElements(): void {
    this.fallbackSfxGeneration += 1;
    if (this.activeFallbackSfxElements.size === 0) return;
    for (const el of Array.from(this.activeFallbackSfxElements)) {
      this.stopFallbackSfxElement(el);
    }
  }

  private async loadDecodedBuffer(
    ctx: AudioContext,
    trackId: SfxClipTrackId,
    track: AudioTrackDescriptor,
  ): Promise<AudioBuffer | null> {
    const cached = this.decodedBuffers.get(trackId);
    if (cached) return cached;

    const pending = this.decodingPromises.get(trackId);
    if (pending) return pending;

    let promise: Promise<AudioBuffer | null> | null = null;
    promise = (async (): Promise<AudioBuffer | null> => {
      try {
        let bytes: ArrayBuffer | null = null;
        if (this.assetManager) {
          bytes = await this.assetManager.getArrayBuffer(track.path);
        } else if (typeof globalThis.fetch === 'function') {
          const res = await globalThis.fetch(`./assets/${track.path}`);
          if (res.ok) {
            bytes = await res.arrayBuffer();
          }
        }
        if (!bytes || bytes.byteLength === 0) return null;
        const decoded = await ctx.decodeAudioData(bytes.slice(0));
        if (this.ctx === ctx) this.decodedBuffers.set(trackId, decoded);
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

  private async playAudioClip(trackId: SfxClipTrackId): Promise<boolean> {
    if (this.muted || this.sfxVolume <= 0) return false;
    const track = AUDIO_TRACKS[trackId];
    if (!track || track.channel !== 'sfx') return false;

    const ctx = this.ensureContext();
    if (ctx && this.sfxGain) {
      if (ctx.state === 'suspended') {
        void ctx.resume().catch(() => {});
      }
      const buffer = await this.loadDecodedBuffer(ctx, trackId, track);
      if (this.muted || this.sfxVolume <= 0) return false;

      if (buffer) {
        if (ctx.state !== 'running' || this.ctx !== ctx) {
          return false;
        }
        try {
          const source = ctx.createBufferSource();
          source.buffer = buffer;
          source.connect(this.sfxGain);
          source.start(0);
          return true;
        } catch {
          // Fall through to HTMLAudioElement playback of the official MP3 asset.
        }
      }
    }

    if (typeof Audio !== 'undefined' && this.assetManager) {
      const gen = this.fallbackSfxGeneration;
      let el: HTMLAudioElement | null = null;
      try {
        const url = await this.assetManager.getObjectUrl(track.path);
        if (gen !== this.fallbackSfxGeneration || this.muted || this.sfxVolume <= 0) return false;
        if (url) {
          el = new Audio(url);
          el.muted = false;
          el.volume = this.sfxVolume;
          this.trackFallbackSfxElement(el);
          await el.play();
          if (gen !== this.fallbackSfxGeneration || this.muted || this.sfxVolume <= 0) {
            this.stopFallbackSfxElement(el);
            return false;
          }
          return true;
        }
      } catch {
        if (el) {
          this.stopFallbackSfxElement(el);
        }
        return false;
      }
    }

    return false;
  }

  /**
   * Plays an official SFX cue (`countdown_5s`, `match_end`) from AssetManager and resolves
   * ONLY AFTER playback finishes (or is cancelled/muted). Zero synthesized fallback.
   */
  playCue(cueId: CueTrackId, cursor?: CueCursor): Promise<boolean> {
    this.stopActiveCueOnly();
    const promise = this.playCueInternal(cueId, cursor);
    if (this.activeCueId === cueId) {
      this.activeCuePromise = promise;
    }
    return promise;
  }

  /**
   * Immediately silences active BGM, plays `cueId` to FULL completion (`onended` / `ended`),
   * and ONLY THEN starts `nextBgm` (if non-null and not superseded/cancelled).
   * Matches native `WavLoopPlayer.StreamTrackSequence` 1:1.
   */
  async playCueThenBgm(
    cueId: CueTrackId,
    nextBgm: BgmTrackId | null,
    options: { loop?: boolean; fadeMs?: number } = {},
  ): Promise<boolean> {
    const seqToken = ++this.pendingCueSequenceToken;
    this.bgmPausedForMatchPause = false;
    this.stopActiveCueOnly();
    this.stopBgmInternal(0);

    if (this.muted) {
      if (nextBgm) {
        this.activeBgm = nextBgm;
        this.activeBgmLoop = options.loop ?? AUDIO_TRACKS[nextBgm].defaultLoop;
        this.emitState();
      }
      return false;
    }

    if (this.sfxVolume > 0) {
      const cuePromise = this.playCueInternal(cueId);
      if (this.activeCueId === cueId) {
        this.activeCuePromise = cuePromise;
      }
      await cuePromise;
    }

    if (seqToken !== this.pendingCueSequenceToken) return false;

    if (this.muted) {
      if (nextBgm) {
        this.activeBgm = nextBgm;
        this.activeBgmLoop = options.loop ?? AUDIO_TRACKS[nextBgm].defaultLoop;
        this.emitState();
      }
      return false;
    }

    if (!nextBgm) return true;
    return this.playBgmInternal(nextBgm, options);
  }

  /**
   * Starts `nextBgm` only after any currently playing `cueId` finishes; if `cueId` has
   * already finished (or is not playing), starts `nextBgm` immediately.
   */
  async playBgmAfterActiveCue(
    cueId: CueTrackId,
    nextBgm: BgmTrackId,
    options: { loop?: boolean; fadeMs?: number } = {},
  ): Promise<boolean> {
    const seqToken = ++this.pendingCueSequenceToken;
    this.bgmPausedForMatchPause = false;

    if (!this.muted && this.activeCueId === cueId && this.activeCuePromise) {
      await this.activeCuePromise;
      if (seqToken !== this.pendingCueSequenceToken) return false;
    } else {
      this.stopActiveCueOnly();
    }

    return this.playBgmInternal(nextBgm, options);
  }

  private async playCueInternal(cueId: CueTrackId, cursor?: CueCursor): Promise<boolean> {
    const token = ++this.cueRequestToken;
    if (this.muted || (!cursor && this.sfxVolume <= 0)) return false;

    this.activeCueId = cueId;
    const clearCueRef = () => {
      if (this.cueRequestToken === token) {
        this.activeCueId = null;
        this.activeCuePromise = null;
        this.activeCueCancel = null;
      }
    };

    const track = AUDIO_TRACKS[cueId];
    const ctx = this.ensureContext();

    if (ctx && this.sfxGain) {
      if (ctx.state === 'suspended') {
        void ctx.resume().catch(() => {});
      }
      const buffer = await this.loadDecodedBuffer(ctx, cueId, track);
      if (this.muted || token !== this.cueRequestToken) {
        clearCueRef();
        return false;
      }

      if (buffer) {
        const offset = cursor?.(buffer.duration) ?? 0;
        if (offset >= buffer.duration || this.sfxVolume <= 0) {
          clearCueRef();
          return true;
        }
        if (ctx.state !== 'running' || this.ctx !== ctx) {
          clearCueRef();
          return false;
        }
        try {
          const source = ctx.createBufferSource();
          source.buffer = buffer;
          source.connect(this.sfxGain);

          return await new Promise<boolean>((resolve) => {
            let settled = false;
            const durationSec =
              typeof buffer.duration === 'number' && Number.isFinite(buffer.duration) && buffer.duration > 0
                ? buffer.duration
                : 0.5;
            const fallbackMs = Math.max(50, Math.ceil((durationSec - offset) * 1000) + 120);
            let timer: ReturnType<typeof setTimeout> | null = null;

            const stopAndDisconnect = () => {
              try {
                source.stop();
              } catch {
                // Ignore already-stopped source errors.
              }
              try {
                source.disconnect?.();
              } catch {
                // Ignore.
              }
            };

            const finish = (completed: boolean) => {
              if (settled) return;
              settled = true;
              if (timer !== null) {
                clearTimeout(timer);
                timer = null;
              }
              try {
                source.onended = null;
              } catch {
                // Ignore read-only mock properties.
              }
              clearCueRef();
              resolve(completed);
            };

            this.activeCueCancel = () => {
              stopAndDisconnect();
              finish(false);
            };

            source.onended = () => finish(true);
            timer = setTimeout(() => {
              stopAndDisconnect();
              finish(true);
            }, fallbackMs);
            source.start(0, offset);
          });
        } catch {
          // Fall through to HTMLAudioElement playback of the official MP3 asset.
        }
      }
    }

    if (typeof Audio !== 'undefined' && this.assetManager) {
      try {
        const url = await this.assetManager.getObjectUrl(track.path);
        if (this.muted || (!cursor && this.sfxVolume <= 0) || token !== this.cueRequestToken) {
          clearCueRef();
          return false;
        }
        if (url) {
          const el = new Audio(url);
          el.muted = false;
          el.volume = this.sfxVolume;

          return await new Promise<boolean>((resolve) => {
            let settled = false;
            let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

            const onEnded = () => finish(true);
            const onError = () => finish(false);

            const detach = () => {
              if (typeof el.removeEventListener === 'function') {
                el.removeEventListener('ended', onEnded);
                el.removeEventListener('error', onError);
                el.removeEventListener('loadedmetadata', play);
              }
              try {
                el.onended = null;
                el.onerror = null;
              } catch {
                // Ignore.
              }
            };

            const finish = (completed: boolean) => {
              if (settled) return;
              settled = true;
              if (fallbackTimer !== null) {
                clearTimeout(fallbackTimer);
                fallbackTimer = null;
              }
              detach();
              clearCueRef();
              resolve(completed);
            };

            this.activeCueCancel = () => {
              try {
                el.pause();
                el.src = '';
              } catch {
                // Ignore.
              }
              finish(false);
            };

            if (typeof el.addEventListener === 'function') {
              el.addEventListener('ended', onEnded, { once: true });
              el.addEventListener('error', onError, { once: true });
            } else {
              el.onended = onEnded;
              el.onerror = onError;
            }

            const play = () => {
              if (settled) return;
              const offset = cursor?.(el.duration) ?? 0;
              if (offset >= el.duration || this.sfxVolume <= 0) {
                finish(true);
                return;
              }
              if (offset > 0) el.currentTime = offset;
              void Promise.resolve(el.play()).then(() => {
                if (settled) return;
                if (this.muted || this.sfxVolume <= 0 || token !== this.cueRequestToken) {
                  this.activeCueCancel?.();
                  return;
                }
                const durSec =
                  typeof el.duration === 'number' && Number.isFinite(el.duration) && el.duration > 0
                    ? el.duration
                    : 0;
                const onFallbackTimeout = () => {
                  try {
                    el.pause();
                    el.src = '';
                  } catch {
                    // Ignore.
                  }
                  finish(true);
                };
                if (durSec > 0) {
                  fallbackTimer = setTimeout(onFallbackTimeout, Math.ceil((durSec - offset) * 1000) + 250);
                } else if (typeof el.addEventListener !== 'function') {
                  fallbackTimer = setTimeout(onFallbackTimeout, 120);
                }
              }).catch(() => {
                finish(false);
              });
            };
            if (cursor && !Number.isFinite(el.duration) && typeof el.addEventListener === 'function') {
              el.addEventListener('loadedmetadata', play, { once: true });
            } else {
              play();
            }
          });
        }
      } catch {
        clearCueRef();
        return false;
      }
    }

    clearCueRef();
    return false;
  }

  /** Decode on the existing unlocked context, without creating a source or starting playback. */
  async preloadSfx(sfxId: SfxTrackId): Promise<boolean> {
    if (this.muted || this.sfxVolume <= 0 || this.ctx?.state !== 'running') return false;
    return Boolean(await this.loadDecodedBuffer(this.ctx, sfxId, AUDIO_TRACKS[sfxId]));
  }

  /**
   * Plays an official RoboMaster gameplay SFX clip (`assets/audio/sfx/*.mp3`).
   * Respects SFX volume and mute state; unknown IDs are ignored silently.
   */
  async playSfx(sfxId: SfxTrackId): Promise<boolean> {
    return this.playAudioClip(sfxId);
  }

  dispose(): void {
    this.roomAudio.setAnchor(null);
    this.uninstallUnlock?.();
    this.stopCue();
    this.stopAllFallbackSfxElements();
    this.bgmRequestToken += 1;
    this.bgmLoadingToken = 0;
    this.bgmLoadingTrack = null;
    this.bgmPausedForMatchPause = false;
    this.teardownBgmElement();
    this.activeBgm = null;
    this.unlocked = false;
    this.decodedBuffers.clear();
    this.decodingPromises.clear();
    this.listeners.clear();
    if (this.ctx) {
      try {
        void this.ctx.close();
      } catch {
        // Ignore.
      }
      this.ctx = null;
      this.masterGain = null;
      this.bgmGain = null;
      this.sfxGain = null;
    }
  }
}

export const audioManager = new AudioManager();

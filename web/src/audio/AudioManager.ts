import type { AssetManager } from '@/assets/AssetManager';

export type BgmTrackId = 'prep_3min' | 'match_loop' | 'robot_heart';
export type CueTrackId = 'countdown_5s' | 'match_end';
export type AudioTrackId = BgmTrackId | CueTrackId;

export type SynthSfxKind =
  | 'ui-click'
  | 'ui-confirm'
  | 'ui-cancel'
  | 'hitmarker'
  | 'launch-17mm'
  | 'launch-42mm'
  | 'countdown-tick'
  | 'match-end';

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
    path: 'audio/prep_3min.mp3',
    channel: 'bgm',
    defaultLoop: true,
  },
  match_loop: {
    id: 'match_loop',
    path: 'audio/match_loop.mp3',
    channel: 'bgm',
    defaultLoop: true,
  },
  robot_heart: {
    id: 'robot_heart',
    path: 'audio/robot_heart.mp3',
    channel: 'bgm',
    defaultLoop: true,
  },
  countdown_5s: {
    id: 'countdown_5s',
    path: 'audio/countdown_5s.mp3',
    channel: 'sfx',
    defaultLoop: false,
  },
  match_end: {
    id: 'match_end',
    path: 'audio/match_end.mp3',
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

interface PersistedAudioSettings {
  bgmVolume: number;
  sfxVolume: number;
  muted: boolean;
}

type AudioStateListener = (state: AudioState) => void;

const DEFAULT_STORAGE_KEY = 'simmaster.audio.v1';
const DEFAULT_BGM_VOLUME = 0.45;
const DEFAULT_SFX_VOLUME = 0.7;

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

function loadSettings(storageKey: string): Partial<PersistedAudioSettings> {
  try {
    if (typeof globalThis.localStorage === 'undefined') return {};
    const raw = globalThis.localStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Partial<PersistedAudioSettings>;
    return {
      bgmVolume: typeof parsed.bgmVolume === 'number' ? clampUnit(parsed.bgmVolume) : undefined,
      sfxVolume: typeof parsed.sfxVolume === 'number' ? clampUnit(parsed.sfxVolume) : undefined,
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
 * Dual-channel WebAudio engine (BGM + SFX) with independent volumes, mute persistence,
 * first-gesture AudioContext unlock, AssetManager-backed playback, and procedural SFX fallback.
 */
export class AudioManager {
  private readonly storageKey: string;
  private assetManager?: Pick<AssetManager, 'getObjectUrl' | 'getArrayBuffer' | 'getAssetUrl'>;

  private bgmVolume: number;
  private sfxVolume: number;
  private muted: boolean;
  private unlocked = false;
  private activeBgm: BgmTrackId | null = null;

  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private bgmGain: GainNode | null = null;
  private sfxGain: GainNode | null = null;

  private bgmElement: HTMLAudioElement | null = null;
  private bgmSourceNode: MediaElementAudioSourceNode | null = null;
  private bgmFadeTimer: ReturnType<typeof setInterval> | null = null;
  private bgmRequestToken = 0;

  private readonly decodedBuffers = new Map<CueTrackId, AudioBuffer>();
  private readonly listeners = new Set<AudioStateListener>();
  private uninstallUnlock: (() => void) | null = null;

  constructor(options: AudioManagerOptions = {}) {
    this.storageKey = options.storageKey ?? DEFAULT_STORAGE_KEY;
    this.assetManager = options.assetManager;

    const saved = loadSettings(this.storageKey);
    this.bgmVolume = clampUnit(saved.bgmVolume ?? options.defaultBgmVolume ?? DEFAULT_BGM_VOLUME);
    this.sfxVolume = clampUnit(saved.sfxVolume ?? options.defaultSfxVolume ?? DEFAULT_SFX_VOLUME);
    this.muted = saved.muted ?? options.defaultMuted ?? false;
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

  onStateChange(listener: AudioStateListener): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => {
      this.listeners.delete(listener);
    };
  }

  setBgmVolume(volume: number): void {
    this.bgmVolume = clampUnit(volume);
    this.persistAndApply();
  }

  setSfxVolume(volume: number): void {
    this.sfxVolume = clampUnit(volume);
    this.persistAndApply();
  }

  setMuted(muted: boolean): void {
    this.muted = Boolean(muted);
    this.persistAndApply();
  }

  toggleMute(): boolean {
    this.setMuted(!this.muted);
    return this.muted;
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
    const ctx = this.ensureContext();
    if (!ctx) return false;

    try {
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }
      this.unlocked = ctx.state === 'running';
      this.applyGains();
      if (this.unlocked && this.activeBgm && this.bgmElement && this.bgmElement.paused) {
        void this.bgmElement.play().catch(() => {});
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
        this.masterGain.gain.setTargetAtTime(effectiveMaster, now, 0.015);
        this.bgmGain.gain.setTargetAtTime(this.bgmVolume, now, 0.02);
        this.sfxGain.gain.setTargetAtTime(this.sfxVolume, now, 0.015);
      } catch {
        this.masterGain.gain.value = effectiveMaster;
        this.bgmGain.gain.value = this.bgmVolume;
        this.sfxGain.gain.value = this.sfxVolume;
      }
    }

    if (this.bgmElement) {
      // If routed through WebAudio MediaElementSourceNode, gain is controlled by bgmGain/masterGain.
      this.bgmElement.volume = this.bgmSourceNode
        ? 1
        : this.muted
          ? 0
          : this.bgmVolume;
    }
  }

  private persistAndApply(): void {
    saveSettings(this.storageKey, {
      bgmVolume: this.bgmVolume,
      sfxVolume: this.sfxVolume,
      muted: this.muted,
    });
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

  private async resolveUrl(track: AudioTrackDescriptor): Promise<string> {
    if (this.assetManager) {
      const objUrl = await this.assetManager.getObjectUrl(track.path).catch(() => null);
      if (objUrl) return objUrl;
      return this.assetManager.getAssetUrl(track.path);
    }
    return `./assets/${track.path}`;
  }

  async playBgm(
    trackId: BgmTrackId,
    options: { loop?: boolean; fadeMs?: number } = {},
  ): Promise<boolean> {
    if (this.activeBgm === trackId && this.bgmElement && !this.bgmElement.paused) {
      return true;
    }

    const token = ++this.bgmRequestToken;
    const track = AUDIO_TRACKS[trackId];
    const loop = options.loop ?? track.defaultLoop;
    const fadeMs = Math.max(0, options.fadeMs ?? 450);

    if (this.bgmElement && fadeMs > 0) {
      await this.fadeOutBgmElement(this.bgmElement, Math.min(fadeMs, 350));
    } else {
      this.teardownBgmElement();
    }

    if (token !== this.bgmRequestToken) return false;
    if (typeof Audio === 'undefined') {
      this.activeBgm = trackId;
      this.emitState();
      return false;
    }

    const url = await this.resolveUrl(track);
    if (token !== this.bgmRequestToken) return false;

    const el = new Audio(url);
    el.loop = loop;
    el.preload = 'auto';

    const ctx = this.ensureContext();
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
    this.emitState();

    try {
      await el.play();
      return true;
    } catch {
      // Autoplay blocked until first gesture; keep track selected silently without error.
      return false;
    }
  }

  stopBgm(fadeMs = 250): void {
    this.bgmRequestToken += 1;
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

  private fadeOutBgmElement(el: HTMLAudioElement, durationMs: number): Promise<void> {
    if (this.bgmFadeTimer !== null) {
      clearInterval(this.bgmFadeTimer);
      this.bgmFadeTimer = null;
    }
    return new Promise<void>((resolve) => {
      const startVol = el.volume;
      const steps = 8;
      const stepMs = Math.max(15, Math.floor(durationMs / steps));
      let current = 0;

      this.bgmFadeTimer = setInterval(() => {
        current += 1;
        const ratio = Math.max(0, 1 - current / steps);
        try {
          el.volume = startVol * ratio;
        } catch {
          // Ignore.
        }
        if (current >= steps) {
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
          resolve();
        }
      }, stepMs);
    });
  }

  private teardownBgmElement(): void {
    if (this.bgmFadeTimer !== null) {
      clearInterval(this.bgmFadeTimer);
      this.bgmFadeTimer = null;
    }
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

  /**
   * Plays an official SFX cue (`countdown_5s`, `match_end`) from AssetManager.
   * Automatically falls back to procedural WebAudio synthesis if not yet loaded or unavailable.
   */
  async playCue(cueId: CueTrackId): Promise<void> {
    if (this.muted || this.sfxVolume <= 0) return;
    const track = AUDIO_TRACKS[cueId];
    const ctx = this.ensureContext();

    if (ctx && this.sfxGain) {
      let buffer = this.decodedBuffers.get(cueId) ?? null;
      if (!buffer && this.assetManager) {
        try {
          const bytes = await this.assetManager.getArrayBuffer(track.path);
          if (bytes) {
            buffer = await ctx.decodeAudioData(bytes.slice(0));
            this.decodedBuffers.set(cueId, buffer);
          }
        } catch {
          buffer = null;
        }
      }

      if (buffer) {
        try {
          const source = ctx.createBufferSource();
          source.buffer = buffer;
          source.connect(this.sfxGain);
          source.start(0);
          return;
        } catch {
          // Fall through to synthesized cue.
        }
      }
    }

    // Fallback to HTMLAudioElement if available and URL resolves.
    if (typeof Audio !== 'undefined' && this.assetManager) {
      try {
        const url = await this.assetManager.getObjectUrl(track.path);
        if (url) {
          const el = new Audio(url);
          el.volume = this.muted ? 0 : this.sfxVolume;
          await el.play();
          return;
        }
      } catch {
        // Fall through to procedural synthesis.
      }
    }

    this.playSfx(cueId === 'countdown_5s' ? 'countdown-tick' : 'match-end');
  }

  /**
   * Plays a brief melodic preview routed strictly through the BGM channel (`bgmGain` / `bgmVolume` / `muted`)
   * so BGM volume and mute settings accurately govern BGM auditioning without using SFX.
   */
  previewBgm(): boolean {
    if (this.muted || this.bgmVolume <= 0) return false;
    const ctx = this.ensureContext();
    if (!ctx || !this.bgmGain) return false;
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }

    const t = ctx.currentTime;
    this.playTone(ctx, this.bgmGain, 'triangle', 220.0, 220.0, t, 0.22, 0.14);
    this.playTone(ctx, this.bgmGain, 'triangle', 277.18, 277.18, t + 0.085, 0.24, 0.14);
    this.playTone(ctx, this.bgmGain, 'triangle', 329.63, 329.63, t + 0.17, 0.26, 0.15);
    this.playTone(ctx, this.bgmGain, 'sine', 440.0, 440.0, t + 0.255, 0.34, 0.16);
    return true;
  }

  /**
   * Procedural WebAudio synthesized SFX. Works immediately without waiting for Stage 3 downloads.
   */
  playSfx(kind: SynthSfxKind): void {
    if (this.muted || this.sfxVolume <= 0) return;
    const ctx = this.ensureContext();
    if (!ctx || !this.sfxGain) return;

    const t = ctx.currentTime;
    switch (kind) {
      case 'ui-click':
        this.playTone(ctx, this.sfxGain, 'triangle', 980, 520, t, 0.045, 0.16);
        break;
      case 'ui-confirm':
        this.playTone(ctx, this.sfxGain, 'sine', 660, 880, t, 0.08, 0.18);
        this.playTone(ctx, this.sfxGain, 'sine', 990, 1180, t + 0.055, 0.11, 0.15);
        break;
      case 'ui-cancel':
        this.playTone(ctx, this.sfxGain, 'triangle', 460, 290, t, 0.09, 0.15);
        break;
      case 'hitmarker':
        this.playTone(ctx, this.sfxGain, 'square', 2200, 1480, t, 0.032, 0.12);
        this.playTone(ctx, this.sfxGain, 'sine', 3100, 1950, t + 0.004, 0.04, 0.1);
        break;
      case 'launch-17mm':
        this.playTone(ctx, this.sfxGain, 'sawtooth', 320, 95, t, 0.075, 0.18);
        this.playNoiseBurst(ctx, this.sfxGain, t, 0.05, 1800, 0.22);
        break;
      case 'launch-42mm':
        this.playTone(ctx, this.sfxGain, 'sine', 165, 42, t, 0.22, 0.34);
        this.playNoiseBurst(ctx, this.sfxGain, t, 0.12, 650, 0.3);
        break;
      case 'countdown-tick':
        this.playTone(ctx, this.sfxGain, 'sine', 880, 880, t, 0.11, 0.22);
        break;
      case 'match-end':
        this.playTone(ctx, this.sfxGain, 'triangle', 523.25, 523.25, t, 0.28, 0.16);
        this.playTone(ctx, this.sfxGain, 'triangle', 659.25, 659.25, t + 0.08, 0.32, 0.15);
        this.playTone(ctx, this.sfxGain, 'triangle', 783.99, 783.99, t + 0.16, 0.48, 0.18);
        break;
    }
  }

  private playTone(
    ctx: AudioContext,
    dest: AudioNode,
    type: OscillatorType,
    startFreq: number,
    endFreq: number,
    startTime: number,
    durationSec: number,
    peakGain: number,
  ): void {
    try {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      osc.frequency.setValueAtTime(startFreq, startTime);
      if (endFreq !== startFreq) {
        osc.frequency.exponentialRampToValueAtTime(Math.max(20, endFreq), startTime + durationSec);
      }
      gain.gain.setValueAtTime(0.0001, startTime);
      gain.gain.linearRampToValueAtTime(peakGain, startTime + Math.min(0.006, durationSec * 0.25));
      gain.gain.exponentialRampToValueAtTime(0.0001, startTime + durationSec);
      osc.connect(gain);
      gain.connect(dest);
      osc.start(startTime);
      osc.stop(startTime + durationSec + 0.01);
    } catch {
      // Never throw on audio synthesis issues.
    }
  }

  private playNoiseBurst(
    ctx: AudioContext,
    dest: AudioNode,
    startTime: number,
    durationSec: number,
    filterHz: number,
    peakGain: number,
  ): void {
    try {
      const sampleCount = Math.max(1, Math.floor(ctx.sampleRate * durationSec));
      const buffer = ctx.createBuffer(1, sampleCount, ctx.sampleRate);
      const data = buffer.getChannelData(0);
      for (let i = 0; i < sampleCount; i += 1) {
        data[i] = (Math.random() * 2 - 1) * (1 - i / sampleCount);
      }
      const src = ctx.createBufferSource();
      src.buffer = buffer;

      const filter = ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.setValueAtTime(filterHz, startTime);
      filter.Q.setValueAtTime(0.9, startTime);

      const gain = ctx.createGain();
      gain.gain.setValueAtTime(peakGain, startTime);
      gain.gain.exponentialRampToValueAtTime(0.0001, startTime + durationSec);

      src.connect(filter);
      filter.connect(gain);
      gain.connect(dest);
      src.start(startTime);
      src.stop(startTime + durationSec + 0.01);
    } catch {
      // Ignore synthesis issues.
    }
  }

  dispose(): void {
    this.uninstallUnlock?.();
    this.teardownBgmElement();
    this.decodedBuffers.clear();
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

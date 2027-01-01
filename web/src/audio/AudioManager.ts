import type { MatchStage } from '@/contracts';
import type { RoomAudioAnchor } from '@/net/sync/RoomAudioClock';
import { AudioOutput, type AudioAssets, type PersistedAudioSettings } from './AudioOutput';
import type { BgmTrackId, CueTrackId, SfxTrackId } from './audioTracks';
import { BgmPlayer, type BgmOptions } from './BgmPlayer';
import { CuePlayer } from './CuePlayer';
import { RoomAudioPlayback, type CueCursor } from './RoomAudioPlayback';
import { SfxPlayer } from './SfxPlayer';

export { AUDIO_TRACKS } from './audioTracks';
export type { AudioTrackDescriptor, AudioTrackId, BgmTrackId, CueTrackId, SfxTrackId } from './audioTracks';
export type { PersistedAudioSettings } from './AudioOutput';

export interface AudioState extends PersistedAudioSettings {
  unlocked: boolean;
  activeBgm: BgmTrackId | null;
}

export interface AudioManagerOptions {
  assetManager?: AudioAssets;
  storageKey?: string;
  defaultBgmVolume?: number;
  defaultSfxVolume?: number;
  defaultMuted?: boolean;
}

export interface AudioMutationOptions {
  /** Whether to write the updated setting to `localStorage` (default: `true`). Pass `false` for ephemeral silences such as Desktop handoff park. */
  persist?: boolean;
}

type AudioStateListener = (state: AudioState) => void;

export const AUDIO_STORAGE_KEY = 'simmaster.audio.v1';
const DEFAULT_BGM_VOLUME = 0.35;
const DEFAULT_SFX_VOLUME = 0.75;

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

/**
 * Synchronously reads and validates persisted audio preferences from `localStorage`.
 * Safe in SSR/headless/restricted privacy contexts (returns `{}` on failure).
 */
export function readPersistedAudioSettings(
  storageKey = AUDIO_STORAGE_KEY,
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
  private readonly settings: PersistedAudioSettings;
  private readonly output: AudioOutput;
  private readonly bgm: BgmPlayer;
  private readonly cues: CuePlayer;
  private readonly effects: SfxPlayer;
  private readonly roomAudio = new RoomAudioPlayback(this);
  private pendingCueSequenceToken = 0;
  private readonly listeners = new Set<AudioStateListener>();
  private uninstallUnlock: (() => void) | null = null;

  constructor(options: AudioManagerOptions = {}) {
    this.storageKey = options.storageKey ?? AUDIO_STORAGE_KEY;
    const saved = readPersistedAudioSettings(this.storageKey);
    this.settings = {
      bgmVolume: clampUnit(saved.bgmVolume ?? options.defaultBgmVolume ?? DEFAULT_BGM_VOLUME),
      sfxVolume: clampUnit(saved.sfxVolume ?? options.defaultSfxVolume ?? DEFAULT_SFX_VOLUME),
      muted: saved.muted ?? options.defaultMuted ?? false,
    };
    this.output = new AudioOutput(this.settings, () => this.bgm.applyVolume(), options.assetManager);
    this.bgm = new BgmPlayer(this.output, {
      emitState: () => this.emitState(),
      refreshRoom: () => this.roomAudio.refresh(),
      unlock: () => this.unlock(),
    });
    this.cues = new CuePlayer(this.output);
    this.effects = new SfxPlayer(this.output);
  }

  /** Synchronously re-hydrates state from `localStorage` without overwriting disk. */
  reloadFromStorage(): AudioState {
    const saved = readPersistedAudioSettings(this.storageKey);
    if (typeof saved.bgmVolume === 'number') {
      this.settings.bgmVolume = clampUnit(saved.bgmVolume);
    }
    if (typeof saved.sfxVolume === 'number') {
      this.settings.sfxVolume = clampUnit(saved.sfxVolume);
    }
    if (typeof saved.muted === 'boolean') {
      const wasMuted = this.settings.muted;
      this.settings.muted = saved.muted;
      if (this.settings.muted) {
        this.cancelForMute();
      } else if (wasMuted) {
        this.output.applyGains();
        this.roomAudio.refresh();
        void this.unlock();
        if (this.bgm.active) {
          this.bgm.resumeAfterUnmute();
        }
        this.emitState();
        return this.getState();
      }
    }
    this.output.applyGains();
    this.roomAudio.refresh();
    this.emitState();
    return this.getState();
  }

  setAssetManager(manager: AudioAssets): void {
    this.output.setAssets(manager);
  }

  getState(): AudioState {
    return { ...this.settings, unlocked: this.output.isUnlocked, activeBgm: this.bgm.active };
  }

  cursorForStage(stage: MatchStage): number | null {
    return this.bgm.cursorForStage(stage);
  }

  setRoomAudioAnchor(anchor: RoomAudioAnchor | null): void {
    this.roomAudio.setAnchor(anchor);
  }

  alignBgm(positionMs: number | null): void {
    this.bgm.alignBgm(positionMs);
  }

  selectRoomBgm(track: BgmTrackId): void {
    if (this.bgm.paused && this.bgm.active === track) {
      this.resumeBgm();
    } else if (!this.bgm.isLoading(track)) {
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
    this.settings.bgmVolume = clampUnit(volume);
    this.persistAndApply(options?.persist ?? true);
  }

  setSfxVolume(volume: number, options?: AudioMutationOptions): void {
    this.settings.sfxVolume = clampUnit(volume);
    this.persistAndApply(options?.persist ?? true);
  }

  setMuted(muted: boolean, options?: AudioMutationOptions): void {
    const nextMuted = Boolean(muted);
    const wasMuted = this.settings.muted;
    this.settings.muted = nextMuted;
    if (nextMuted) this.cancelForMute();
    this.persistAndApply(options?.persist ?? true);
    if (wasMuted !== nextMuted) this.roomAudio.refresh();
    if (!nextMuted) {
      void this.unlock();
      if (wasMuted && this.bgm.active) {
        this.bgm.resumeAfterUnmute();
      }
    }
  }

  private cancelForMute(): void {
    this.bgm.cancelForMute();
    this.cues.stop();
    this.effects.stopFallbacks();
  }

  toggleMute(options?: AudioMutationOptions): boolean {
    this.setMuted(!this.settings.muted, options);
    return this.settings.muted;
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
    if (this.settings.muted) {
      this.output.applyGains();
      return false;
    }

    const ctx = this.output.ensureGraph()?.ctx;
    if (!ctx) return false;

    try {
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }
      // Re-check mute after async resume in case user muted mid-flight.
      if (this.settings.muted) {
        this.output.applyGains();
        this.emitState();
        return false;
      }
      this.output.syncContext(ctx);
      if (this.output.isUnlocked) {
        this.roomAudio.refresh();
        this.bgm.resumeAfterUnlock();
      }
      this.emitState();
      return this.output.isUnlocked;
    } catch {
      return false;
    }
  }

  private persistAndApply(persist = true): void {
    if (persist) saveSettings(this.storageKey, this.settings);
    this.output.applyGains();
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

  async playBgm(trackId: BgmTrackId, options: BgmOptions = {}): Promise<boolean> {
    this.cancelSequence();
    this.bgm.clearPause();
    return this.bgm.play(trackId, options);
  }

  stopBgm(fadeMs = 250): void {
    this.cancelSequence();
    this.bgm.clearPause();
    this.bgm.stop(fadeMs);
  }

  pauseBgm(positionMs?: number): void {
    this.cancelSequence();
    this.bgm.pauseBgm(positionMs);
  }

  resumeBgm(): void {
    this.bgm.resumeBgm();
  }

  /** Cancels any active cue playback and any pending cue-then-BGM continuation. */
  stopCue(): void {
    this.cancelSequence();
  }

  private cancelSequence(): void {
    this.pendingCueSequenceToken += 1;
    this.cues.stop();
  }

  isCuePlaying(cueId?: CueTrackId): boolean {
    return this.cues.isPlaying(cueId);
  }

  playCue(cueId: CueTrackId, cursor?: CueCursor): Promise<boolean> {
    this.cues.stop();
    return this.cues.play(cueId, cursor);
  }

  /**
   * Immediately silences active BGM, plays `cueId` to FULL completion (`onended` / `ended`),
   * and ONLY THEN starts `nextBgm` (if non-null and not superseded/cancelled).
   * Matches native `WavLoopPlayer.StreamTrackSequence` 1:1.
   */
  async playCueThenBgm(
    cueId: CueTrackId,
    nextBgm: BgmTrackId | null,
    options: BgmOptions = {},
  ): Promise<boolean> {
    const seqToken = ++this.pendingCueSequenceToken;
    this.bgm.clearPause();
    this.cues.stop();
    this.bgm.stop(0);

    if (!this.settings.muted) {
      if (this.settings.sfxVolume > 0) await this.cues.play(cueId);
      // Stopping the previous track may synchronously select a different one, even at zero SFX volume.
      if (seqToken !== this.pendingCueSequenceToken) return false;
    }

    if (this.settings.muted) {
      if (nextBgm) this.bgm.remember(nextBgm, options.loop);
      return false;
    }
    return nextBgm ? this.bgm.play(nextBgm, options) : true;
  }

  /**
   * Starts `nextBgm` only after any currently playing `cueId` finishes; if `cueId` has
   * already finished (or is not playing), starts `nextBgm` immediately.
   */
  async playBgmAfterActiveCue(
    cueId: CueTrackId,
    nextBgm: BgmTrackId,
    options: BgmOptions = {},
  ): Promise<boolean> {
    const seqToken = ++this.pendingCueSequenceToken;
    this.bgm.clearPause();

    const pending = !this.settings.muted && this.cues.pending(cueId);
    if (pending) {
      await pending;
      if (seqToken !== this.pendingCueSequenceToken) return false;
    } else {
      this.cues.stop();
    }
    return this.bgm.play(nextBgm, options);
  }

  preloadSfx(sfxId: SfxTrackId): Promise<boolean> {
    return this.effects.preload(sfxId);
  }

  async playSfx(sfxId: SfxTrackId): Promise<boolean> {
    return this.effects.play(sfxId);
  }

  dispose(): void {
    this.roomAudio.setAnchor(null);
    this.uninstallUnlock?.();
    this.stopCue();
    this.effects.stopFallbacks();
    this.bgm.dispose();
    this.listeners.clear();
    this.output.dispose();
  }
}

export const audioManager = new AudioManager();

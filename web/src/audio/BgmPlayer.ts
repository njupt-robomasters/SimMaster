import type { MatchStage } from '@/contracts';
import type { AudioOutput } from './AudioOutput';
import { AUDIO_TRACKS, type BgmTrackId } from './audioTracks';
import { alignBgmElement, stageTrack } from './RoomAudioPlayback';

export interface BgmOptions {
  loop?: boolean;
  fadeMs?: number;
}

interface BgmEvents {
  emitState(): void;
  refreshRoom(): void;
  unlock(): Promise<boolean>;
}

/** Owns the current media element, fades, and the request that may replace it. */
export class BgmPlayer {
  private trackId: BgmTrackId | null = null;
  private loop = true;
  private element: HTMLAudioElement | null = null;
  private sourceNode: MediaElementAudioSourceNode | null = null;
  private fadeGain: GainNode | null = null;
  private fadeTimer: ReturnType<typeof setInterval> | null = null;
  private fadeTimeout: ReturnType<typeof setTimeout> | null = null;
  private fadeResolve: (() => void) | null = null;
  private requestToken = 0;
  private loadingToken = 0;
  private loadingTrack: BgmTrackId | null = null;
  private matchPaused = false;

  constructor(private readonly output: AudioOutput, private readonly events: BgmEvents) {}

  get active(): BgmTrackId | null {
    return this.trackId;
  }

  get paused(): boolean {
    return this.matchPaused;
  }

  clearPause(): void {
    this.matchPaused = false;
  }

  cursorForStage(stage: MatchStage): number | null {
    if (!this.element || !this.trackId || stageTrack(stage) !== this.trackId) return null;
    return this.element.currentTime * 1000;
  }

  private isFading(): boolean {
    return this.fadeTimer !== null || this.fadeTimeout !== null;
  }

  alignBgm(positionMs: number | null): void {
    if (!this.element) return;
    const ctx = this.output.current;
    const webAudioFade =
      this.fadeGain && ctx && typeof this.fadeGain.gain.linearRampToValueAtTime === 'function'
        ? { ctx, gain: this.fadeGain }
        : undefined;
    alignBgmElement(this.element, positionMs, {
      webAudioFade,
      getTargetVolume: () => (this.output.settings.muted ? 0 : this.sourceNode ? 1 : this.output.settings.bgmVolume),
    });
  }

  applyVolume(): void {
    if (!this.element) return;
    this.alignBgm(null);
    const { muted, bgmVolume } = this.output.settings;
    this.element.muted = muted;
    // When connected to WebAudio the BGM gain node already applies the user's volume.
    this.element.volume = muted ? 0 : this.sourceNode ? 1 : bgmVolume;
    if (muted && !this.element.paused) {
      try {
        this.element.pause();
      } catch { /* intentionally ignored: pause errors on disposed elements */ }
    }
  }

  cancelForMute(): void {
    // Remember the newest request here. An older URL promise can still resolve after a stage change.
    if (this.loadingTrack && this.loadingToken === this.requestToken) {
      this.trackId = this.loadingTrack;
      this.teardown();
    }
    this.cancelRequest();
  }

  private cancelRequest(): void {
    this.requestToken += 1;
    this.loadingToken = 0;
    this.loadingTrack = null;
  }

  isLoading(trackId: BgmTrackId): boolean {
    return this.loadingToken === this.requestToken && this.loadingTrack === trackId;
  }

  private tryResume(element: HTMLAudioElement): void {
    if (!element.paused) return;
    try {
      void Promise.resolve(element.play()).catch(() => {});
    } catch { /* intentionally ignored: autoplay may be blocked until the next user gesture */ }
  }

  resumeAfterUnmute(): void {
    if (this.output.settings.muted || !this.trackId || this.matchPaused) return;
    if (this.element) {
      this.element.muted = false;
      this.output.applyGains();
      if (this.output.current?.state === 'suspended') {
        void this.events.unlock();
      }
      this.tryResume(this.element);
    } else if (!this.isLoading(this.trackId)) {
      void this.play(this.trackId, { loop: this.loop, fadeMs: 0 });
    }
  }

  resumeAfterUnlock(): void {
    if (this.output.settings.muted || !this.trackId || this.matchPaused) return;
    if (this.element) {
      this.element.muted = false;
      if (this.element.paused) {
        void Promise.resolve(this.element.play()).catch(() => {});
      }
    } else if (!this.isLoading(this.trackId)) {
      void this.play(this.trackId, { loop: this.loop, fadeMs: 0 });
    }
  }

  remember(track: BgmTrackId, loop?: boolean): void {
    this.trackId = track;
    this.loop = loop ?? AUDIO_TRACKS[track].defaultLoop;
    this.events.emitState();
  }

  async play(trackId: BgmTrackId, options: BgmOptions = {}): Promise<boolean> {
    const track = AUDIO_TRACKS[trackId];
    const loop = options.loop ?? track.defaultLoop;

    // Hard mute gate: record intended BGM track so unmuting later starts the right track,
    // but NEVER instantiate HTMLAudioElement, wake AudioContext, or call el.play() while muted!
    if (this.output.settings.muted) {
      this.requestToken += 1;
      // Muting already paused the element. A same-track page or room change
      // still needs its cursor for resume and for the host's initial anchor.
      if (this.trackId !== trackId) this.teardown();
      else if (this.element) this.element.loop = loop;
      this.remember(trackId, loop);
      return false;
    }

    if (this.trackId === trackId && this.element && !this.isFading()) {
      this.element.muted = false;
      this.element.loop = loop;
      this.loop = loop;
      if (!this.element.paused) {
        return true;
      }
      // Reuse the existing paused element (e.g. after autoplay policy rejection) instead of
      // tearing down and recreating a fresh HTMLAudioElement + MediaElementAudioSourceNode.
      if (!this.matchPaused) {
        try {
          await this.element.play();
          if (this.output.settings.muted) {
            this.element.muted = true;
            this.element.volume = 0;
            this.element.pause();
            return false;
          }
          return true;
        } catch {
          return false;
        }
      }
    }

    const token = ++this.requestToken;
    this.loadingToken = token;
    this.loadingTrack = trackId;
    this.loop = loop;
    const fadeMs = Math.max(0, options.fadeMs ?? 450);

    try {
      if (this.element && fadeMs > 0) {
        await this.fadeOut(this.element, Math.min(fadeMs, 350));
      } else {
        this.teardown();
      }

      if (token !== this.requestToken) return false;
      if (typeof Audio === 'undefined') {
        this.remember(trackId, loop);
        return false;
      }

      const url = await this.output.resolveBgmUrl(track);
      if (!url || token !== this.requestToken) return false;

      const el = new Audio(url);
      el.loop = loop;
      el.preservesPitch = true;
      el.preload = 'auto';
      el.muted = false;

      this.connectElement(el);
      this.element = el;
      this.trackId = trackId;
      this.loop = loop;
      this.events.refreshRoom();
      el.addEventListener?.('loadedmetadata', () => {
        if (this.element === el) this.events.refreshRoom();
      }, { once: true });
      this.events.emitState();

      if (this.output.settings.muted || token !== this.requestToken) {
        this.teardown();
        return false;
      }

      try {
        await el.play();
        if (this.output.settings.muted) {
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
      if (this.loadingToken === token) {
        this.loadingToken = 0;
        this.loadingTrack = null;
      }
    }
  }

  private connectElement(el: HTMLAudioElement): void {
    const graph = this.output.ensureGraph();
    const ctx = graph?.ctx;
    if (ctx && ctx.state === 'suspended') {
      void ctx
        .resume()
        .then(() => {
          if (this.output.current === ctx && !this.output.settings.muted) {
            this.output.syncContext(ctx);
            this.events.emitState();
          }
        })
        .catch(() => {});
    }
    if (graph && typeof graph.ctx.createMediaElementSource === 'function') {
      try {
        const src = graph.ctx.createMediaElementSource(el);
        const fadeGain = graph.ctx.createGain();
        fadeGain.gain.value = 1;
        try {
          fadeGain.gain.setValueAtTime?.(1, graph.ctx.currentTime);
        } catch { /* intentionally ignored: minimal test mocks without setValueAtTime */ }
        src.connect(fadeGain);
        fadeGain.connect(graph.bgm);
        this.sourceNode = src;
        this.fadeGain = fadeGain;
        el.volume = 1;
        return;
      } catch { /* intentionally ignored: the media element can still play the same source directly */ }
    }
    this.sourceNode = null;
    this.fadeGain = null;
    el.volume = this.output.settings.muted ? 0 : this.output.settings.bgmVolume;
  }

  stop(fadeMs: number): void {
    this.cancelRequest();
    const el = this.element;
    this.trackId = null;
    this.events.emitState();
    if (!el) return;

    if (fadeMs > 0) {
      void this.fadeOut(el, fadeMs);
    } else {
      this.teardown();
    }
  }

  /** Pauses active BGM in place (for MatchStage.Paused) without switching tracks. */
  pauseBgm(positionMs?: number): void {
    this.cancelRequest();
    this.matchPaused = true;
    this.clearFadeTimer();
    if (this.element && !this.element.paused) {
      try {
        this.element.pause();
      } catch { /* intentionally ignored: element may already be disposed */ }
    }
    const duration = this.element?.duration;
    if (this.element && duration && Number.isFinite(duration) && positionMs !== undefined) {
      this.element.currentTime = (positionMs / 1000) % duration;
    }
  }

  /** Resumes BGM paused by `pauseBgm()` when exiting MatchStage.Paused. */
  resumeBgm(): void {
    if (!this.matchPaused) return;
    this.matchPaused = false;
    if (this.output.settings.muted || !this.trackId) return;
    if (this.output.current?.state === 'suspended') {
      void this.events.unlock();
    }
    if (this.element) {
      this.element.muted = false;
      this.output.applyGains();
      this.tryResume(this.element);
    } else if (!this.isLoading(this.trackId)) {
      void this.play(this.trackId, { loop: this.loop, fadeMs: 0 });
    }
  }

  private clearFadeTimer(): void {
    if (this.fadeTimer !== null) {
      clearInterval(this.fadeTimer);
      this.fadeTimer = null;
    }
    if (this.fadeTimeout !== null) {
      clearTimeout(this.fadeTimeout);
      this.fadeTimeout = null;
    }
    if (this.fadeGain && this.output.current) {
      try {
        const now = this.output.current.currentTime;
        this.fadeGain.gain.cancelScheduledValues?.(now);
        this.fadeGain.gain.setValueAtTime?.(1, now);
        this.fadeGain.gain.value = 1;
      } catch {
        this.fadeGain.gain.value = 1;
      }
    }
    if (this.fadeResolve !== null) {
      const resolve = this.fadeResolve;
      this.fadeResolve = null;
      resolve();
    }
  }

  private fadeOut(el: HTMLAudioElement, durationMs: number): Promise<void> {
    this.clearFadeTimer();
    const completeElement = () => {
      if (this.element === el) {
        this.teardown();
      } else {
        try {
          el.pause();
        } catch { /* intentionally ignored: fading audio element may already be disposed */ }
      }
    };

    // Preferred WebAudio path: sample-accurate linear gain ramp with zero setInterval stepping.
    const ctx = this.output.current;
    const gainNode = this.fadeGain;
    if (
      this.element === el &&
      this.sourceNode &&
      gainNode &&
      ctx &&
      typeof gainNode.gain.linearRampToValueAtTime === 'function'
    ) {
      return new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (this.fadeResolve === finish) this.fadeResolve = null;
          resolve();
        };
        this.fadeResolve = finish;
        try {
          const now = ctx.currentTime;
          const currentGain = Number.isFinite(gainNode.gain.value) ? gainNode.gain.value : 1;
          gainNode.gain.cancelScheduledValues?.(now);
          gainNode.gain.setValueAtTime?.(currentGain, now);
          gainNode.gain.linearRampToValueAtTime(0, now + Math.max(0.01, durationMs / 1000));
        } catch {
          gainNode.gain.value = 0;
        }
        this.fadeTimeout = setTimeout(() => {
          this.fadeTimeout = null;
          completeElement();
          finish();
        }, Math.max(15, durationMs));
      });
    }

    // Direct HTMLAudioElement fallback (no WebAudio MediaElementAudioSourceNode):
    return new Promise<void>((resolve) => {
      const startVol = el.volume;
      const steps = 8;
      const stepMs = Math.max(15, Math.floor(durationMs / steps));
      let current = 0;
      let settled = false;

      const finish = () => {
        if (settled) return;
        settled = true;
        if (this.fadeResolve === finish) {
          this.fadeResolve = null;
        }
        resolve();
      };
      this.fadeResolve = finish;

      this.fadeTimer = setInterval(() => {
        current += 1;
        const ratio = this.output.settings.muted ? 0 : Math.max(0, 1 - current / steps);
        try {
          if (this.output.settings.muted) {
            el.muted = true;
          }
          el.volume = startVol * ratio;
        } catch { /* intentionally ignored: mock or detached audio element may reject volume updates */ }
        if (this.output.settings.muted || current >= steps) {
          if (this.fadeTimer !== null) {
            clearInterval(this.fadeTimer);
            this.fadeTimer = null;
          }
          completeElement();
          finish();
        }
      }, stepMs);
    });
  }

  private teardown(): void {
    this.alignBgm(null);
    this.clearFadeTimer();
    if (this.sourceNode) {
      try {
        this.sourceNode.disconnect();
      } catch { /* intentionally ignored: audio node may already be disconnected */ }
      this.sourceNode = null;
    }
    if (this.fadeGain) {
      try {
        this.fadeGain.disconnect();
      } catch { /* intentionally ignored: gain node may already be disconnected */ }
      this.fadeGain = null;
    }
    if (this.element) {
      try {
        this.element.pause();
        this.element.src = '';
      } catch { /* intentionally ignored: media element teardown on disposed handle */ }
      this.element = null;
    }
  }

  dispose(): void {
    this.cancelRequest();
    this.matchPaused = false;
    this.teardown();
    this.trackId = null;
  }
}

import type { AudioOutput } from './AudioOutput';
import type { CueCursor } from './RoomAudioPlayback';
import { AUDIO_TRACKS, type CueTrackId } from './audioTracks';

/** Bounded safety timeout when HTMLAudioElement reports NaN/unknown duration so cues never hang forever. */
const UNKNOWN_ELEMENT_DURATION_FALLBACK_MS = 15_000;

/** A single cancellable stage cue. Its completion gates the next BGM in a sequence. */
export class CuePlayer {
  private requestToken = 0;
  private activeId: CueTrackId | null = null;
  private activePromise: Promise<boolean> | null = null;
  private cancelPlayback: (() => void) | null = null;

  constructor(private readonly output: AudioOutput) {}

  stop(): void {
    this.requestToken += 1;
    const cancel = this.cancelPlayback;
    this.cancelPlayback = null;
    this.activeId = null;
    this.activePromise = null;
    if (cancel) {
      try {
        cancel();
      } catch { /* intentionally ignored: cleanup errors */ }
    }
  }

  isPlaying(cueId?: CueTrackId): boolean {
    if (!this.activeId) return false;
    return cueId === undefined ? true : this.activeId === cueId;
  }

  pending(cueId: CueTrackId): Promise<boolean> | null {
    return this.activeId === cueId ? this.activePromise : null;
  }

  play(cueId: CueTrackId, cursor?: CueCursor): Promise<boolean> {
    const promise = this.start(cueId, cursor);
    if (this.activeId === cueId) {
      this.activePromise = promise;
    }
    return promise;
  }

  private async start(cueId: CueTrackId, cursor?: CueCursor): Promise<boolean> {
    const token = ++this.requestToken;
    if (this.output.settings.muted || (!cursor && this.output.settings.sfxVolume <= 0)) return false;

    this.activeId = cueId;
    const clearActive = () => {
      if (this.requestToken === token) {
        this.activeId = null;
        this.activePromise = null;
        this.cancelPlayback = null;
      }
    };

    const track = AUDIO_TRACKS[cueId];
    const graph = this.output.ensureGraph();
    if (graph) {
      const { ctx, sfx } = graph;
      if (ctx.state === 'suspended') {
        void ctx.resume().catch(() => {});
      }
      const buffer = await this.output.decode(ctx, cueId);
      if (this.output.settings.muted || token !== this.requestToken) {
        clearActive();
        return false;
      }

      if (buffer) {
        const offset = Math.max(0, cursor?.(buffer.duration) ?? 0);
        if (offset >= buffer.duration || this.output.settings.sfxVolume <= 0) {
          clearActive();
          return true;
        }
        if (ctx.state !== 'running' || this.output.current !== ctx) {
          clearActive();
          return false;
        }
        try {
          return await this.playBuffer(ctx, sfx, buffer, offset, clearActive);
        } catch { /* intentionally ignored: fall through to HTMLAudioElement playback of the official MP3 asset */ }
      }
    }

    if (typeof Audio !== 'undefined' && this.output.fallbackAssets) {
      try {
        const url = await this.output.fallbackAssets.getObjectUrl(track.path);
        if (this.output.settings.muted || (!cursor && this.output.settings.sfxVolume <= 0) || token !== this.requestToken) {
          clearActive();
          return false;
        }
        if (url) {
          return await this.playElement(url, cursor, token, clearActive);
        }
      } catch {
        clearActive();
        return false;
      }
    }

    clearActive();
    return false;
  }

  private playBuffer(
    ctx: AudioContext,
    sfx: GainNode,
    buffer: AudioBuffer,
    offset: number,
    clearActive: () => void,
  ): Promise<boolean> {
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(sfx);

    return new Promise<boolean>((resolve) => {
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
        } catch { /* intentionally ignored: already-stopped source errors */ }
        try {
          source.disconnect?.();
        } catch { /* intentionally ignored: buffer source may already be disconnected */ }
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
        } catch { /* intentionally ignored: read-only mock properties */ }
        clearActive();
        resolve(completed);
      };

      this.cancelPlayback = () => {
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
  }

  private playElement(
    url: string,
    cursor: CueCursor | undefined,
    token: number,
    clearActive: () => void,
  ): Promise<boolean> {
    const el = new Audio(url);
    el.muted = false;
    el.volume = this.output.settings.sfxVolume;

    return new Promise<boolean>((resolve) => {
      let settled = false;
      let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

      const onEnded = () => finish(true);
      const onError = () => finish(false);

      const onFallbackTimeout = () => {
        try {
          el.pause();
          el.src = '';
        } catch { /* intentionally ignored: cue element may already be disposed */ }
        finish(true);
      };

      const scheduleFallback = (delayMs: number) => {
        if (fallbackTimer !== null) {
          clearTimeout(fallbackTimer);
        }
        fallbackTimer = setTimeout(onFallbackTimeout, delayMs);
      };

      const onDurationReady = () => {
        if (settled) return;
        const durSec =
          typeof el.duration === 'number' && Number.isFinite(el.duration) && el.duration > 0
            ? el.duration
            : 0;
        if (durSec > 0) {
          const cur = Number.isFinite(el.currentTime) ? Math.max(0, el.currentTime) : 0;
          scheduleFallback(Math.max(100, Math.ceil((durSec - cur) * 1000) + 250));
        }
      };

      const detach = () => {
        if (typeof el.removeEventListener === 'function') {
          el.removeEventListener('ended', onEnded);
          el.removeEventListener('error', onError);
          el.removeEventListener('loadedmetadata', play);
          el.removeEventListener('loadedmetadata', onDurationReady);
        }
        try {
          el.onended = null;
          el.onerror = null;
        } catch { /* intentionally ignored: read-only handler properties on audio mocks */ }
      };

      const finish = (completed: boolean) => {
        if (settled) return;
        settled = true;
        if (fallbackTimer !== null) {
          clearTimeout(fallbackTimer);
          fallbackTimer = null;
        }
        detach();
        clearActive();
        resolve(completed);
      };

      this.cancelPlayback = () => {
        try {
          el.pause();
          el.src = '';
        } catch { /* intentionally ignored: cue element teardown during cancel */ }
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
        const rawOffset = cursor?.(el.duration) ?? 0;
        const offset = Number.isFinite(rawOffset) ? Math.max(0, rawOffset) : 0;
        if (Number.isFinite(el.duration) && el.duration > 0 && offset >= el.duration) {
          finish(true);
          return;
        }
        if (this.output.settings.sfxVolume <= 0) {
          finish(true);
          return;
        }
        if (offset > 0) el.currentTime = offset;
        void Promise.resolve(el.play()).then(() => {
          if (settled) return;
          if (this.output.settings.muted || this.output.settings.sfxVolume <= 0 || token !== this.requestToken) {
            this.cancelPlayback?.();
            return;
          }
          const durSec =
            typeof el.duration === 'number' && Number.isFinite(el.duration) && el.duration > 0
              ? el.duration
              : 0;
          if (durSec > 0) {
            scheduleFallback(Math.max(100, Math.ceil((durSec - offset) * 1000) + 250));
          } else if (typeof el.addEventListener !== 'function') {
            scheduleFallback(120);
          } else {
            // Unknown duration in real browser: arm a bounded safety cap and tighten once metadata loads.
            scheduleFallback(UNKNOWN_ELEMENT_DURATION_FALLBACK_MS);
            el.addEventListener('loadedmetadata', onDurationReady, { once: true });
          }
        }).catch(() => {
          finish(false);
        });
      };
      if (cursor && !Number.isFinite(el.duration) && typeof el.addEventListener === 'function') {
        scheduleFallback(UNKNOWN_ELEMENT_DURATION_FALLBACK_MS);
        el.addEventListener('loadedmetadata', play, { once: true });
      } else {
        play();
      }
    });
  }
}

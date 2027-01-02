import type { AudioOutput } from './AudioOutput';
import { AUDIO_TRACKS, type SfxTrackId } from './audioTracks';

export const MAX_CONCURRENT_SFX_VOICES = 16;

/** Short, overlapping gameplay clips. Caps concurrent voices and disconnects finished nodes. */
export class SfxPlayer {
  private readonly activeBufferSources = new Set<AudioBufferSourceNode>();
  private readonly fallbackElements = new Set<HTMLAudioElement>();
  private generation = 0;

  constructor(private readonly output: AudioOutput) {}

  private releaseBufferSource(source: AudioBufferSourceNode, stop = false): void {
    this.activeBufferSources.delete(source);
    try {
      source.onended = null;
    } catch { /* intentionally ignored: read-only mock properties */ }
    if (stop) {
      try {
        source.stop();
      } catch { /* intentionally ignored: already-stopped source errors */ }
    }
    try {
      source.disconnect?.();
    } catch { /* intentionally ignored: disconnect errors */ }
  }

  private trackElement(el: HTMLAudioElement): void {
    while (this.fallbackElements.size >= MAX_CONCURRENT_SFX_VOICES) {
      const oldest = this.fallbackElements.values().next().value;
      if (!oldest) break;
      this.stopElement(oldest);
    }
    this.fallbackElements.add(el);
    const cleanup = () => {
      this.fallbackElements.delete(el);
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

  private stopElement(el: HTMLAudioElement): void {
    this.fallbackElements.delete(el);
    try {
      el.muted = true;
      el.volume = 0;
      el.pause();
      el.src = '';
    } catch { /* intentionally ignored: cleanup errors on mock/disposed elements */ }
  }

  stopFallbacks(): void {
    this.generation += 1;
    if (this.activeBufferSources.size > 0) {
      for (const source of Array.from(this.activeBufferSources)) {
        this.releaseBufferSource(source, true);
      }
    }
    if (this.fallbackElements.size === 0) return;
    for (const el of Array.from(this.fallbackElements)) {
      this.stopElement(el);
    }
  }

  /** Decode on the existing unlocked context, without opening a context or starting playback. */
  async preload(sfxId: SfxTrackId): Promise<boolean> {
    const ctx = this.output.current;
    if (this.output.settings.muted || this.output.settings.sfxVolume <= 0 || ctx?.state !== 'running') return false;
    return Boolean(await this.output.decode(ctx, sfxId));
  }

  async play(trackId: SfxTrackId): Promise<boolean> {
    if (this.output.settings.muted || this.output.settings.sfxVolume <= 0) return false;
    const track = AUDIO_TRACKS[trackId];
    if (!track || track.channel !== 'sfx') return false;

    const graph = this.output.ensureGraph();
    if (graph) {
      const { ctx, sfx } = graph;
      if (ctx.state === 'suspended') {
        void ctx.resume().catch(() => {});
      }
      const buffer = await this.output.decode(ctx, trackId);
      if (this.output.settings.muted || this.output.settings.sfxVolume <= 0) return false;

      if (buffer) {
        if (ctx.state !== 'running' || this.output.current !== ctx) {
          return false;
        }
        try {
          while (this.activeBufferSources.size >= MAX_CONCURRENT_SFX_VOICES) {
            const oldest = this.activeBufferSources.values().next().value;
            if (!oldest) break;
            this.releaseBufferSource(oldest, true);
          }
          const source = ctx.createBufferSource();
          source.buffer = buffer;
          source.connect(sfx);
          this.activeBufferSources.add(source);
          try {
            source.onended = () => {
              this.releaseBufferSource(source, false);
            };
          } catch { /* intentionally ignored: read-only mock properties */ }
          source.start(0);
          return true;
        } catch { /* intentionally ignored: fall through to HTMLAudioElement playback of the official MP3 asset */ }
      }
    }

    if (typeof Audio !== 'undefined' && this.output.fallbackAssets) {
      const gen = this.generation;
      let el: HTMLAudioElement | null = null;
      try {
        const url = await this.output.fallbackAssets.getObjectUrl(track.path);
        if (gen !== this.generation || this.output.settings.muted || this.output.settings.sfxVolume <= 0) return false;
        if (url) {
          el = new Audio(url);
          el.muted = false;
          el.volume = this.output.settings.sfxVolume;
          this.trackElement(el);
          await el.play();
          if (gen !== this.generation || this.output.settings.muted || this.output.settings.sfxVolume <= 0) {
            this.stopElement(el);
            return false;
          }
          return true;
        }
      } catch {
        if (el) {
          this.stopElement(el);
        }
        return false;
      }
    }

    return false;
  }
}

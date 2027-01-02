import { MatchStage } from '@/contracts';
import type { RoomAudioAnchor } from '@/net/sync/RoomAudioClock';
import type { AudioManager, BgmTrackId, CueTrackId } from './AudioManager';

/** Re-evaluate the cursor after asynchronous decoding, not at the time playCue was requested. */
export type CueCursor = (durationSec: number) => number;

export function stageTrack(stage: MatchStage): BgmTrackId | null {
  switch (stage) {
    case MatchStage.Countdown5s:
    case MatchStage.Settlement: return null;
    case MatchStage.InProgress: return 'match_loop';
    case MatchStage.SelfCheck:
    case MatchStage.Preparation: return 'prep_3min';
    default: return 'robot_heart';
  }
}

export interface AlignBgmOptions {
  webAudioFade?: { ctx: AudioContext; gain: GainNode };
  getTargetVolume?: () => number;
}

const seeks = new WeakMap<HTMLAudioElement, () => void>();

// Keep the live target gain and cancel stale seeks when the source, mute or phase changes.
function seekQuietly(element: HTMLAudioElement, target: number, options?: AlignBgmOptions): void {
  const resolveVolume = () => {
    const live = options?.getTargetVolume?.();
    return typeof live === 'number' && Number.isFinite(live) ? live : element.volume;
  };
  const initialVolume = resolveVolume();
  if (element.paused || element.muted || !initialVolume) {
    element.currentTime = target;
    return;
  }
  if (seeks.has(element)) return;

  // WebAudio gain-node ramp path: smooth click-free seek without setInterval or touching el.volume.
  const webAudio = options?.webAudioFade;
  if (webAudio && typeof webAudio.gain.gain.linearRampToValueAtTime === 'function') {
    const { ctx, gain } = webAudio;
    let t1: ReturnType<typeof setTimeout> | null = null;
    let t2: ReturnType<typeof setTimeout> | null = null;
    const finish = () => {
      if (t1 !== null) {
        clearTimeout(t1);
        t1 = null;
      }
      if (t2 !== null) {
        clearTimeout(t2);
        t2 = null;
      }
      seeks.delete(element);
      try {
        const now = ctx.currentTime;
        gain.gain.cancelScheduledValues?.(now);
        gain.gain.setValueAtTime?.(1, now);
        gain.gain.value = 1;
      } catch {
        gain.gain.value = 1;
      }
    };
    try {
      const now = ctx.currentTime;
      gain.gain.cancelScheduledValues?.(now);
      gain.gain.setValueAtTime?.(Number.isFinite(gain.gain.value) ? gain.gain.value : 1, now);
      gain.gain.linearRampToValueAtTime(0, now + 0.05);
    } catch {
      gain.gain.value = 0;
    }
    t1 = setTimeout(() => {
      t1 = null;
      if (Number.isFinite(element.duration) && element.duration > 0) {
        element.currentTime = (target + 0.05) % element.duration;
      } else {
        element.currentTime = target;
      }
      try {
        const now = ctx.currentTime;
        gain.gain.cancelScheduledValues?.(now);
        gain.gain.setValueAtTime?.(0, now);
        gain.gain.linearRampToValueAtTime(1, now + 0.05);
      } catch {
        gain.gain.value = 1;
      }
      t2 = setTimeout(() => {
        t2 = null;
        finish();
      }, 50);
    }, 50);
    seeks.set(element, finish);
    return;
  }

  let step = 0;
  const finish = () => {
    clearInterval(timer);
    seeks.delete(element);
    // Restore live volume rather than stale pre-seek snapshot if caller provided getTargetVolume.
    element.volume = options?.getTargetVolume ? resolveVolume() : initialVolume;
  };
  const timer = setInterval(() => {
    ++step;
    const baseVolume = options?.getTargetVolume ? resolveVolume() : initialVolume;
    element.volume = baseVolume * Math.abs(step - 5) / 5;
    if (step === 5) element.currentTime = (target + 0.05) % element.duration;
    if (step === 10) finish();
  }, 10);
  seeks.set(element, finish);
}

export function alignBgmElement(
  element: HTMLAudioElement,
  positionMs: number | null,
  options?: AlignBgmOptions,
): void {
  const duration = element.duration * 1000;
  if (positionMs === null) seeks.get(element)?.();
  let rate = 1;
  if (positionMs !== null && Number.isFinite(positionMs) && Number.isFinite(duration) && duration > 0) {
    const target = Math.max(0, positionMs) % duration;
    let error = target - (element.currentTime * 1000) % duration;
    if (error > duration / 2) error -= duration;
    if (error < -duration / 2) error += duration;
    if (Math.abs(error) > 800) {
      if (!element.seeking) seekQuietly(element, target / 1000, options);
    } else if (Math.abs(error) >= 40) {
      const targetRate = 1 + Math.max(-0.03, Math.min(0.03, error / 5000));
      rate = Math.max(0.97, Math.min(1.03, element.playbackRate + (targetRate - element.playbackRate) * 0.5));
    }
  }
  if (element.playbackRate !== rate) element.playbackRate = rate;
}

/** Only the local player owns audio resources. A silent host still advances the shared clock. */
export class RoomAudioPlayback {
  private anchor: RoomAudioAnchor | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private track: BgmTrackId | null = null;
  private cueDurationMs = 0;
  private cueStarted = false;

  constructor(private readonly audio: AudioManager) {}

  setAnchor(next: RoomAudioAnchor | null): void {
    if (next === this.anchor) return;
    this.stopTimer();
    this.audio.stopCue();
    this.audio.alignBgm(null);
    this.anchor = next;
    this.track = null;
    this.cueDurationMs = 0;
    this.cueStarted = false;
    if (!next) return;
    if (next.paused) {
      this.audio.pauseBgm(next.positionMs());
      return;
    }
    const track = stageTrack(next.stage);
    if (track) this.startTrack(track);
    else this.audio.stopBgm(0);
    this.refresh();
  }

  private startTrack(track: BgmTrackId): void {
    this.track = track;
    this.audio.selectRoomBgm(track);
  }

  private stopTimer(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  /** Called for unlock, unmute and media readiness, even if the referee stage did not change. */
  refresh(): void {
    if (!this.anchor || this.anchor.paused) return;
    if (this.audio.getState().muted) {
      this.stopTimer();
      this.cueStarted = false;
      this.audio.alignBgm(null);
      return;
    }
    if (this.timer === null) this.timer = setInterval(() => this.tick(), 300);
    this.tick();
  }

  private tick(): void {
    const anchor = this.anchor;
    if (!anchor || anchor.paused) return;
    const position = anchor.positionMs();
    if (!this.track) {
      const countdown = anchor.stage === MatchStage.Countdown5s;
      if (countdown && position >= 5000) {
        this.audio.stopCue();
        this.stopTimer();
        return;
      }
      if (!countdown && this.cueStarted && !this.audio.isCuePlaying() && position >= this.cueDurationMs) {
        this.startTrack('robot_heart');
      } else if (!this.cueStarted) {
        this.startCue(countdown ? 'countdown_5s' : 'match_end', anchor);
        return;
      } else {
        return;
      }
    }
    if (this.audio.getState().activeBgm === this.track) this.audio.alignBgm(position - this.cueDurationMs);
  }

  private startCue(id: CueTrackId, anchor: RoomAudioAnchor): void {
    this.cueStarted = true;
    const cursor: CueCursor = (durationSec) => {
      const elapsed = Math.max(0, anchor.positionMs());
      if (id === 'countdown_5s') return elapsed >= 5000 ? durationSec : Math.max(0, elapsed / 1000);
      this.cueDurationMs = durationSec * 1000;
      return Math.max(0, elapsed / 1000);
    };
    void this.audio.playCue(id, cursor).then((completed) => {
      if (anchor !== this.anchor || this.audio.getState().muted) return;
      if (!completed && !this.audio.getState().unlocked) {
        this.cueStarted = false;
        this.stopTimer();
        return;
      }
      if (id === 'match_end') this.tick();
    });
  }
}

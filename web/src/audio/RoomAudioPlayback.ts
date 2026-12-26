import { MatchStage } from '@/contracts';
import type { RoomAudioAnchor } from '@/net/sync/RoomAudioClock';
import type { AudioManager, BgmTrackId, CueTrackId } from './AudioManager';

/** Re-evaluate the cursor after asynchronous decoding, not at the time playCue was requested. */
export type CueCursor = (durationSec: number) => number;

export function alignBgmElement(element: HTMLAudioElement, positionMs: number | null): void {
  const duration = element.duration * 1000;
  let rate = 1;
  if (positionMs !== null && Number.isFinite(positionMs) && Number.isFinite(duration) && duration > 0) {
    const target = Math.max(0, positionMs) % duration;
    let error = target - (element.currentTime * 1000) % duration;
    if (error > duration / 2) error -= duration;
    if (error < -duration / 2) error += duration;
    if (Math.abs(error) > 800) {
      if (!element.seeking) element.currentTime = target / 1000;
    } else if (Math.abs(error) >= 40) {
      rate += Math.max(-0.04, Math.min(0.04, error / 5000));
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
      this.audio.pauseBgm();
      return;
    }
    if (next.stage === MatchStage.Countdown5s || next.stage === MatchStage.Settlement) {
      this.audio.stopBgm(0);
    } else if (next.stage === MatchStage.InProgress) {
      this.startTrack('match_loop');
    } else if (next.stage === MatchStage.Preparation) {
      this.startTrack('prep_3min');
    } else {
      this.startTrack('robot_heart');
    }
    this.refresh();
  }

  private startTrack(track: BgmTrackId): void {
    this.track = track;
    if (this.audio.getState().activeBgm === track) this.audio.resumeBgm();
    else void this.audio.playBgm(track, { fadeMs: 0 });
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
      const elapsed = anchor.positionMs();
      if (id === 'countdown_5s') return elapsed >= 5000 ? durationSec : elapsed / 1000;
      this.cueDurationMs = durationSec * 1000;
      return elapsed / 1000;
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

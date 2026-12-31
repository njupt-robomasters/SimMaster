import { HOST_LOST_MS } from '../netConstants';
import { MatchStage } from '@/contracts';
import type { MatchTickMsg, RoomMetaMsg } from '../ProtoCodec';

/** Stable for one logical playback segment. The cursor advances without the render loop. */
export interface RoomAudioAnchor {
  stage: MatchStage;
  paused: boolean;
  positionMs(): number;
}

function phaseOf(tick: MatchTickMsg): MatchStage {
  const phase = tick.stage === MatchStage.Paused ? tick.pausedFromPhase : tick.stage;
  return phase === MatchStage.SelfCheck ? MatchStage.Preparation : phase ?? MatchStage.NotStarted;
}

/** Convert a host Unix time to the local monotonic time base. Ignore delayed, reordered packets. */
class HostClock {
  private offsetMs: number | null = null;
  private lastSentMs = 0;
  private lastLocalMs = 0;
  private authority = '';

  sample(authority: string, sentMs: number, receivedMs: number, rttMs: number): void {
    if (!Number.isSafeInteger(sentMs) || sentMs <= 0) return;
    const delay = Number.isFinite(rttMs) && rttMs > 0 ? Math.min(rttMs, HOST_LOST_MS / 2) / 2 : 0;
    const next = sentMs + delay - receivedMs;
    if (this.offsetMs === null || this.authority !== authority || receivedMs - this.lastLocalMs > HOST_LOST_MS) {
      this.offsetMs = next;
    } else {
      if (sentMs <= this.lastSentMs) return;
      const delta = next - this.offsetMs;
      // A newer sample that brings the clock forward can replace an initially queued sample.
      if (delta < -180) return;
      this.offsetMs += delta > 180 ? delta : delta * 0.15;
    }
    this.authority = authority;
    this.lastSentMs = sentMs;
    this.lastLocalMs = receivedMs;
  }

  at(authority: string, localMs: number): number | null {
    return this.authority === authority && this.offsetMs !== null ? localMs + this.offsetMs : null;
  }
}

/** RoomMeta.bgmEpochUnixMs is the virtual start of the current track, excluding pauses. */
export class RoomAudioClock {
  private host = new HostClock();
  private segment: RoomAudioAnchor | null = null;
  private round = '';
  private authority = '';
  private lastRemaining = 0;
  private lastStage: MatchStage | undefined;
  private startMs = 0;
  private frozenMs = 0;
  private epoch = 0;
  private wasHost = false;

  constructor(private readonly monotonicMs = () => performance.now()) {}

  get current(): RoomAudioAnchor | null { return this.segment; }
  /** Also send an accurate frozen position to peers arriving halfway through a pause. */
  epochFor(tick: MatchTickMsg | null): number {
    return this.segment?.paused && tick?.stage === MatchStage.Paused && tick.serverUnixMs
      ? Math.round(tick.serverUnixMs - this.frozenMs) : this.epoch;
  }

  reset(): void {
    this.host = new HostClock();
    this.segment = null;
    this.epoch = 0;
    this.wasHost = false;
  }

  sampleHost(authority: string, sentMs: number, rttMs: number): void {
    this.host.sample(authority, sentMs, this.monotonicMs(), rttMs);
  }

  private anchor(tick: MatchTickMsg, positionMs: number, epochMs: number): void {
    const paused = tick.stage === MatchStage.Paused;
    this.startMs = this.monotonicMs() - positionMs;
    this.frozenMs = positionMs;
    this.epoch = epochMs;
    this.segment = {
      stage: phaseOf(tick), paused,
      positionMs: () => paused ? this.frozenMs : Math.max(0, this.monotonicMs() - this.startMs),
    };
  }

  /** Called for local host ticks, including the first frame after a transfer or reconnect. */
  publish(tick: MatchTickMsg, authorityEpoch: number, cursor?: (stage: MatchStage) => number | null, reset = false): boolean {
    const sent = tick.serverUnixMs;
    if (!sent || !Number.isSafeInteger(sent) || sent < 0) return false;
    const prev = this.segment;
    const stage = phaseOf(tick);
    const paused = tick.stage === MatchStage.Paused;
    const round = String(tick.currentRound ?? 0);
    const remaining = tick.phaseRemainingSeconds ?? 0;
    // Map/seat changes also increment resetSequence. Only a real match restart
    // or a restarted countdown changes the audio segment.
    const restarted = reset || (stage === MatchStage.Countdown5s && this.lastStage === tick.stage &&
      remaining > this.lastRemaining + 0.1 && !paused && this.wasHost);
    this.lastRemaining = remaining;
    this.lastStage = tick.stage;
    const transferred = !this.wasHost || this.authority !== String(authorityEpoch);
    const sameTrack = prev?.stage === stage && !restarted && round === this.round;
    if (!transferred && sameTrack && prev.paused === paused) return false;

    let position = sameTrack ? prev.positionMs() : 0;
    if (stage === MatchStage.Countdown5s) position = Math.max(0, 5000 - remaining * 1000);
    if (!sameTrack && stage === MatchStage.InProgress) position = Math.max(0, (tick.elapsed ?? 0) * 1000);
    if (!prev && !reset) {
      const local = cursor?.(stage);
      if (local != null && Number.isFinite(local) && local >= 0) position = local;
    }
    this.anchor(tick, position, Math.round(sent - position));
    this.round = round;
    this.authority = String(authorityEpoch);
    this.wasHost = true;
    return true;
  }

  /** Only accepted authority ticks enter here. WELCOME supplies position, never a clock sample. */
  receive(tick: MatchTickMsg, meta: RoomMetaMsg | null, authority: string, paired = false): void {
    const epoch = meta?.bgmEpochUnixMs;
    const sent = tick.serverUnixMs;
    if (!epoch || !sent || epoch <= 0 || sent <= 0 || !Number.isSafeInteger(epoch) || !Number.isSafeInteger(sent)) {
      this.segment = null;
      this.epoch = 0;
      this.wasHost = false;
      return;
    }
    // Ch1 can outrun the ordered RoomMeta update. Wait for the matching epoch instead of
    // pairing a new stage with a previous track's start time.
    if (tick.metaRevision && meta?.revision && tick.metaRevision > meta.revision) return;
    const now = this.monotonicMs();
    const hostNow = this.host.at(authority, now);
    const stage = phaseOf(tick);
    const paused = tick.stage === MatchStage.Paused;
    const round = String(tick.currentRound ?? 0);
    const correctedPause = paused && paired && Math.abs(this.frozenMs - (sent - epoch)) >= 1;
    const changed = correctedPause || this.wasHost || this.authority !== authority || this.round !== round || this.epoch !== epoch ||
      stage !== this.segment?.stage || paused !== this.segment?.paused;
    if (changed) {
      // While paused the point is fully defined by the host stamp and the virtual epoch.
      // Local arrival time would add one-way latency to every freeze.
      const position = Math.max(0, (paused ? sent : hostNow ?? sent) - epoch);
      this.anchor(tick, position, epoch);
    } else if (!paused && hostNow !== null) {
      this.startMs = now - (hostNow - epoch);
    }
    this.authority = authority;
    this.round = round;
    this.wasHost = false;
  }
}

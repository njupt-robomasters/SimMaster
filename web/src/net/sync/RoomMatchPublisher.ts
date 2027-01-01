import { MatchStage } from '@/contracts';
import type { WebLocalSession, WebMatchSnapshot } from '@/sim/WebLocalSession';
import type { MultiplayerSnapshot, UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import { buildMatchTickFromSnapshot } from './buildMatchTick';

// Wall-time buckets avoid drift at 60 FPS and skip missed samples after a long frame.
export function frameDue(last: number, now: number, hz: number): boolean {
  return Math.floor(now * hz / 1000) > Math.floor(last * hz / 1000);
}

/** Keeps Ch1 monotonic across authority changes and coalesces combat notifications between frames. */
export class RoomMatchPublisher {
  private sequence = 0;
  private lastSentMs = 0;
  private pendingCombat = false;

  constructor(
    private readonly mp: UnifiedMultiplayerManager,
    private readonly session: WebLocalSession,
    private readonly nowFn: () => number,
    private readonly onMatchSnapshotUpdated?: (snap: WebMatchSnapshot) => void,
  ) {}

  beginRoom(): void {
    this.sequence = Math.max(1, this.session.getLatestMatchSnapshot().sequence);
    this.lastSentMs = 0;
  }

  observeSequence(sequence: number): void {
    this.sequence = Math.max(this.sequence, sequence);
  }

  discardCombat(): void {
    this.pendingCombat = false;
  }

  publishSnapshot(): void {
    this.pendingCombat = false;
    this.onMatchSnapshotUpdated?.(this.session.getLatestMatchSnapshot());
  }

  publishNow(resetAudio = false): void {
    this.publishSnapshot();
    this.publishTick(this.nowFn(), resetAudio);
  }

  queueCombat(previousStage: MatchStage, isHost: boolean): void {
    this.pendingCombat = true;
    // Settlement must not wait for the next periodic tick.
    if (isHost && previousStage !== this.session.getRefereeEngine().currentStage) this.publishNow();
  }

  pump(snap: MultiplayerSnapshot, nowMs: number, force: boolean): void {
    if (snap.isHost && (force || frameDue(this.lastSentMs, nowMs, 10))) {
      const referee = this.session.getRefereeEngine();
      const active = referee.currentStage !== MatchStage.NotStarted || this.pendingCombat ||
        snap.members.some(({ robotId }) => {
          const r = robotId > 0 && referee.getRobotInternal(robotId);
          return r && (r.heat > 0 || r.heatLockActive || r.fireLockRemaining > 0 || r.respawnRemaining > 0);
        });
      if (force || active || frameDue(this.lastSentMs, nowMs, 2)) {
        this.publishTick(nowMs);
      }
    }
    if (this.pendingCombat) this.publishSnapshot();
  }

  publishTick(nowMs: number, resetAudio = false): void {
    if (this.mp.isMutationFrozen() ||
        this.mp.getSnapshot().arenaId !== this.session.getArenaId()) return;
    this.lastSentMs = nowMs;
    const matchSnap = this.session.getLatestMatchSnapshot();
    const fence = this.mp.getAuthorityFence();
    const effectiveArenaEpoch = Math.max(fence.arenaEpoch, matchSnap.resetSequence, this.session.getMonotonicResetSequence());
    if (effectiveArenaEpoch > fence.arenaEpoch) {
      this.mp.syncArenaEpoch(effectiveArenaEpoch);
    }
    this.sequence = Math.max(this.sequence + 1, matchSnap.sequence + 1);
    const tick = buildMatchTickFromSnapshot(matchSnap, this.sequence, nowMs, {
      metaRevision: fence.metaRevision,
      arenaEpoch: effectiveArenaEpoch,
      referee: this.session.getRefereeEngine(),
    });
    this.mp.publishAuthoritativeMatchTick(tick, resetAudio);
  }
}

import { MatchStage, type MatchStartingFormations } from '@/contracts';
import type { WebLocalSession } from '@/sim/WebLocalSession';
import type { MatchTickMsg, PropPoseStateMsg } from '../ProtoCodec';
import type { MultiplayerSnapshot, UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import { wireFormatToArenaId } from './ArenaMapCodec';
import type { RoomCombatSync } from './RoomCombatSync';
import type { RoomMatchPublisher } from './RoomMatchPublisher';
import type { RoomRobotSync } from './RoomRobotSync';

function sameFormations(a: MatchStartingFormations | null, b: MatchStartingFormations): boolean {
  if (a === b) return true;
  if (!a) return false;
  return (
    a.red.frontLeft === b.red.frontLeft &&
    a.red.frontRight === b.red.frontRight &&
    a.red.rearLeft === b.red.rearLeft &&
    a.red.rearRight === b.red.rearRight &&
    a.blue.frontLeft === b.blue.frontLeft &&
    a.blue.frontRight === b.blue.frontRight &&
    a.blue.rearLeft === b.blue.rearLeft &&
    a.blue.rearRight === b.blue.rearRight &&
    a.red3v3?.left === b.red3v3?.left &&
    a.red3v3?.center === b.red3v3?.center &&
    a.red3v3?.right === b.red3v3?.right &&
    a.blue3v3?.left === b.blue3v3?.left &&
    a.blue3v3?.center === b.blue3v3?.center &&
    a.blue3v3?.right === b.blue3v3?.right
  );
}

/** Reconciles WELCOME, Ch1, and Ch3 metadata against the same authority and arena epochs. */
export class RoomMatchSync {
  private hasReceivedAuthoritativeMeta = false;
  private lastHandledResetEpoch = 0;
  private lastSyncedArenaId: string | null = null;
  private lastSyncedArenaEpoch = -1;
  private lastGuestTick: { authority: number; reset: number; sequence: number } | null = null;
  private lastAppliedFormations: MatchStartingFormations | null = null;
  private lastAppliedPropStates: readonly PropPoseStateMsg[] | null = null;
  private hasHydratedProps = false;

  constructor(
    private readonly mp: UnifiedMultiplayerManager,
    private readonly session: WebLocalSession,
    private readonly robots: RoomRobotSync,
    private readonly combat: RoomCombatSync,
    private readonly publisher: RoomMatchPublisher,
    private readonly nowFn: () => number,
  ) {}

  clearRoom(): void {
    this.robots.clearRoom();
    this.combat.clearRoom();
    this.hasReceivedAuthoritativeMeta = false;
    this.lastHandledResetEpoch = 0;
    this.lastSyncedArenaId = null;
    this.lastSyncedArenaEpoch = -1;
    this.lastGuestTick = null;
    this.lastAppliedFormations = null;
    this.lastAppliedPropStates = null;
    this.hasHydratedProps = false;
  }

  private hydrateHostMatchTick(snap: MultiplayerSnapshot, tick: MatchTickMsg): void {
    // The winning partition can predate our return. Its match data is authoritative,
    // but the merged roster decides whether we still pilot this local physics body.
    const uid = this.mp.getSelfPeerId();
    const self = snap.members.find((member) => member.uid === uid);
    const preserveOnlineRobotId =
      self?.isOnline && self.role === 0 && self.robotId > 0 &&
      !this.session.isSpectatorMode() && self.robotId === this.session.getLocalRobotId()
        ? self.robotId
        : undefined;
    this.robots.recordParticipants(tick);
    this.session.getRefereeEngine().hydrateFromMatchTick(tick, { preserveOnlineRobotId });
    if (typeof tick.resetSequence === 'number') this.session.syncResetSequence(tick.resetSequence);
    this.publisher.observeSequence(tick.sequence ?? 0);
  }

  // Replay the latest accepted Ch1 or WELCOME before a new arena or authority sends state.
  restoreRoomMatch(snap: MultiplayerSnapshot): boolean {
    if (snap.arenaId !== this.session.getArenaId()) return false;
    const tick = this.mp.getAcceptedMatchTick();
    const epoch = this.mp.getAuthorityFence().authorityEpoch;
    if (snap.isHost) {
      if (tick) this.hydrateHostMatchTick(snap, tick);
      this.session.applyAuthoritativeMatchTick(null);
    } else if (tick) {
      this.lastGuestTick = null;
      if (!this.acceptGuestTick(tick, epoch)) return false;
      this.robots.recordParticipants(tick);
      this.session.applyAuthoritativeMatchTick(tick);
    }
    if (tick) this.publisher.publishSnapshot();
    return Boolean(tick);
  }

  /** Ch1 samples and the WELCOME tick share one sequence space per authority and reset. */
  private acceptGuestTick(tick: MatchTickMsg, authority: number): boolean {
    const { sequence, resetSequence: reset = 0 } = tick;
    if (sequence === undefined || !Number.isSafeInteger(sequence) || sequence < 0 ||
        !Number.isSafeInteger(reset) || reset < this.mp.getArenaEpoch()) return false;
    const last = this.lastGuestTick;
    if (last && (authority < last.authority || (authority === last.authority &&
        (reset < last.reset || (reset === last.reset && sequence <= last.sequence))))) return false;
    this.lastGuestTick = { authority, reset, sequence };
    this.publisher.observeSequence(sequence);
    return true;
  }

  hostMatchReset(resetSeq: number): void {
    const nowMs = this.nowFn();
    const snap = this.mp.getSnapshot();
    this.combat.clearRound();
    this.robots.resetParticipants();
    this.robots.reconcile(snap, { forceResetToOnlineOnly: true, suppressHostTick: true });
    this.robots.resetTracksToSessionPoses(nowMs);
    const effectiveEpoch =
      this.mp.getArenaEpoch() < resetSeq
        ? this.mp.bumpArenaEpoch(resetSeq)
        : this.mp.getArenaEpoch();
    this.lastHandledResetEpoch = Math.max(this.lastHandledResetEpoch, effectiveEpoch);
    this.lastSyncedArenaEpoch = Math.max(this.lastSyncedArenaEpoch, effectiveEpoch);
    this.publisher.publishSnapshot();
    this.robots.publishPose(snap);
    this.publisher.publishTick(nowMs);
  }

  private applyGuestMatchReset(nextResetSeq: number): void {
    const snap = this.mp.getSnapshot();
    this.lastHandledResetEpoch = Math.max(this.lastHandledResetEpoch, nextResetSeq);
    this.lastSyncedArenaEpoch = Math.max(this.lastSyncedArenaEpoch, nextResetSeq);
    this.combat.clearRound();
    this.robots.resetParticipants();
    this.mp.remoteSync.clear();
    this.robots.reconcile(snap, { forceResetToOnlineOnly: true, suppressHostTick: true });
    this.session.applyRemoteMatchReset(nextResetSeq);
    this.robots.publishPose(snap);
    this.publisher.publishSnapshot();
  }

  syncRoomMeta(snap: MultiplayerSnapshot): void {
    const hadAuthoritativeMeta = this.hasReceivedAuthoritativeMeta;
    const sameArena = this.lastSyncedArenaId === snap.arenaId;
    if (!this.hasReceivedAuthoritativeMeta && (snap.isHost || snap.metaRevision > 0)) {
      this.hasReceivedAuthoritativeMeta = true;
      this.lastHandledResetEpoch = Math.max(
        typeof snap.arenaEpoch === 'number' ? snap.arenaEpoch : 0,
        this.session.getMonotonicResetSequence(),
      );
    }

    // 1. Keep session monotonic resetSequence aligned with authoritative arenaEpoch.
    if (typeof snap.arenaEpoch === 'number' && snap.arenaEpoch > 0) {
      this.session.syncResetSequence(snap.arenaEpoch);
    }

    // 2. Clear combat dedup caches whenever authoritative arena or arenaEpoch advances.
    if (this.lastSyncedArenaId !== snap.arenaId || this.lastSyncedArenaEpoch !== snap.arenaEpoch) {
      if (this.lastSyncedArenaId !== null) {
        this.combat.clearRound();
      }
      if (!sameArena && typeof snap.arenaEpoch === 'number') {
        this.lastHandledResetEpoch = Math.max(this.lastHandledResetEpoch, snap.arenaEpoch);
      }
      this.lastSyncedArenaId = snap.arenaId;
      this.lastSyncedArenaEpoch = snap.arenaEpoch;
    }

    // 3. Synchronize authoritative startingFormations onto session BEFORE any reset snap (O(1) ref/field check, no JSON.stringify).
    if (snap.startingFormations && !sameFormations(this.lastAppliedFormations, snap.startingFormations)) {
      this.lastAppliedFormations = snap.startingFormations;
      this.session.setStartingFormations(snap.startingFormations);
      if (this.session.getRefereeEngine().currentStage === MatchStage.NotStarted) {
        if (snap.isHost) {
          this.robots.resetTracksToSessionPoses(this.nowFn());
        }
        this.robots.publishPose(snap);
      }
    }

    // 4. If Guest observes a same-arena epoch advance via RoomMeta before MatchTick,
    //    snap local & remote runtime cleanly to their configured starting formations.
    if (
      hadAuthoritativeMeta &&
      sameArena &&
      !snap.isHost &&
      typeof snap.arenaEpoch === 'number' &&
      snap.arenaEpoch > this.lastHandledResetEpoch
    ) {
      this.applyGuestMatchReset(snap.arenaEpoch);
    }

    // 5. Hydrate authoritative props onto Guest session (including WELCOME { props: [] } resets).
    if (!snap.isHost && Array.isArray(snap.propStates) && snap.propStates !== this.lastAppliedPropStates) {
      if (snap.propStates.length > 0 || this.hasHydratedProps || snap.metaRevision > 0) {
        this.lastAppliedPropStates = snap.propStates;
        this.hasHydratedProps = true;
        this.session.hydrateFromPropStates(snap.propStates);
      }
    }
  }

  receiveMatchTick(tick: MatchTickMsg, welcome = false): void {
    if (this.mp.isMutationFrozen()) return;
    const fence = this.mp.getAuthorityFence();
    const localArenaId = this.session.getArenaId();

    // Wait for the current arena. Ask Ch3 for metadata that has not arrived yet.
    if (typeof tick.resetSequence === 'number' && tick.resetSequence < fence.arenaEpoch) {
      return;
    }
    if (!welcome && typeof tick.metaRevision === 'number' && tick.metaRevision > 0 && fence.metaRevision > 0) {
      if (tick.metaRevision < fence.metaRevision) return;
      if (tick.metaRevision > fence.metaRevision) {
        this.mp.requestStateSync();
      }
    }
    if (typeof tick.format === 'number') {
      const tickArena = wireFormatToArenaId(tick.format);
      if (tickArena && tickArena !== localArenaId) {
        this.mp.requestStateSync();
        return;
      }
    }

    if (!this.acceptGuestTick(tick, fence.authorityEpoch)) return;
    const tickResetSeq = typeof tick.resetSequence === 'number' ? tick.resetSequence : 0;
    const isRemoteMatchReset = !welcome &&
      tickResetSeq > this.lastHandledResetEpoch &&
      (this.hasReceivedAuthoritativeMeta || tick.stage === MatchStage.NotStarted);
    this.hasReceivedAuthoritativeMeta = true;
    this.robots.recordParticipants(tick);
    this.session.applyAuthoritativeMatchTick(tick);
    if (isRemoteMatchReset) {
      this.applyGuestMatchReset(tickResetSeq);
      return;
    }
    if (tickResetSeq > this.lastHandledResetEpoch) {
      this.lastHandledResetEpoch = tickResetSeq;
    }
    // Prune offline seats immediately after applying the guest overlay.
    this.robots.reconcile(this.mp.getSnapshot(), { suppressHostTick: true });
    this.publisher.publishSnapshot();
  }
}

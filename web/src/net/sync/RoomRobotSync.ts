import { MatchStage } from '@/contracts';
import type { RemoteRobotMotionTarget } from '@/sim/physics/KinematicFallbackWorld';
import { defaultSeatProfile } from '@/sim/seatVehicles';
import type { WebLocalSession } from '@/sim/WebLocalSession';
import type { MatchTickMsg, WorldFrameMsg } from '../ProtoCodec';
import type { NormalizedRemoteRobotPose } from '../RemoteRobotSyncAdapter';
import type { MultiplayerSnapshot, UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import { arenaIdToWireMapId, isValidRobotSeatForArena } from './ArenaMapCodec';
import { collectRosterSeatSets, hasAuthoritativeMemberRoster, isActiveMatch, profileName } from './roomSeats';
import type { RoomMatchPublisher } from './RoomMatchPublisher';

/** Bridges the authoritative seat roster to physics, referee participation and Ch0 pose tracks. */
export class RoomRobotSync {
  private readonly profiles = new Map<number, string>();
  private readonly participants = new Set<number>();
  private lastObservedStage = MatchStage.NotStarted;
  private clientTickSeq = 0;

  constructor(
    private readonly mp: UnifiedMultiplayerManager,
    private readonly session: WebLocalSession,
    private readonly publisher: RoomMatchPublisher,
    private readonly nowFn: () => number,
    private readonly roomRole: () => 'host' | 'guest' | null,
  ) {}

  private localRobotId(): number {
    return this.session.isSpectatorMode() ? 0 : this.session.getLocalRobotId();
  }

  clearRoom(): void {
    this.clientTickSeq = 0;
    this.profiles.clear();
    this.resetParticipants();
  }

  arenaStarted(): void {
    this.profiles.clear();
    this.participants.clear();
    this.lastObservedStage = this.session.getRefereeEngine().currentStage;
  }

  resetParticipants(): void {
    this.participants.clear();
    this.lastObservedStage = MatchStage.NotStarted;
  }

  disconnectRemotes(): void {
    const localRobotId = this.localRobotId();
    for (const robotId of this.profiles.keys()) {
      if (robotId !== localRobotId) {
        this.session.setRemotePlayerOnline(robotId, false);
      }
    }
  }

  recordParticipants(tick: MatchTickMsg): void {
    if (!Array.isArray(tick.robots) || !isActiveMatch(tick.stage, tick.pausedFromPhase)) return;
    const localArenaId = this.session.getArenaId();
    for (const tr of tick.robots) {
      const rid = tr?.robotId ?? 0;
      if (rid > 0 && isValidRobotSeatForArena(localArenaId, rid) && (tr.hasEverJoined || tr.online)) {
        this.participants.add(rid);
      }
    }
  }

  resetTracksToSessionPoses(nowMs = this.nowFn()): void {
    const localRobotId = this.localRobotId();
    const refSnap = this.session.getRefereeEngine().getSnapshot();
    const onlineIds = new Set<number>();
    for (const r of refSnap.robots) {
      if (r.isOnline) onlineIds.add(r.robotId);
    }
    for (const rid of Array.from(this.profiles.keys())) {
      if (!onlineIds.has(rid)) {
        this.profiles.delete(rid);
        this.mp.remoteSync.removeRobot(rid);
      }
    }
    for (const r of refSnap.robots) {
      if (!r.isOnline) {
        if (r.robotId !== localRobotId) this.mp.remoteSync.removeRobot(r.robotId);
        continue;
      }
      if (r.robotId === localRobotId) continue;
      const phys = this.session.getPhysicsBridge().getRobotState(r.robotId);
      if (phys) this.mp.remoteSync.resetTrackToPose(r.robotId, phys, nowMs);
    }
  }

  onlineSeatsForReset(): ReadonlySet<number> | null {
    if (!this.roomRole()) return null;
    const snap = this.mp.getSnapshot();
    if (!snap.roomCode || snap.status === 'idle') return null;
    if (!hasAuthoritativeMemberRoster(snap)) return null;
    return collectRosterSeatSets(snap, this.session.getArenaId()).onlineSeatIds;
  }

  private resolveDesiredRemoteProfileId(
    robotId: number,
    frameProfileId: string | undefined,
    snap: MultiplayerSnapshot,
  ): string | undefined {
    const fromFrame = profileName(frameProfileId);
    const seatedMember = snap.members.find(
      (m) => m.isOnline && m.role === 0 && m.robotId === robotId,
    );
    const fromMeta = profileName(seatedMember?.profileId);
    // Unordered pose frames may predate a vehicle change on the control channel.
    return fromMeta ?? this.mp.getSeatProfile(robotId) ?? fromFrame;
  }

  private trackProfile(robotId: number, fallback: string | undefined): void {
    const actual = this.session.getPhysicsBridge().getRobotState(robotId)?.profileId;
    this.profiles.set(robotId, actual || fallback || defaultSeatProfile(robotId));
  }

  private ensureRemoteRobotSynced(robotId: number, desiredProfileId: string | undefined): void {
    const localRobotId = this.localRobotId();
    if (robotId <= 0 || robotId === localRobotId) return;

    const physState = this.session.getPhysicsBridge().getRobotState(robotId);
    const isRefereeOnline = Boolean(this.session.getRefereeEngine().getRobotInternal(robotId)?.isOnline);
    const trackedProfile = this.profiles.get(robotId);

    if (!physState || !isRefereeOnline) {
      const initialProfile = desiredProfileId || trackedProfile || physState?.profileId;
      this.session.setRemotePlayerOnline(robotId, true, initialProfile);
      this.trackProfile(robotId, initialProfile);
      return;
    }

    if (
      desiredProfileId &&
      (desiredProfileId !== trackedProfile || desiredProfileId !== physState.profileId)
    ) {
      this.session.syncRemoteRobotProfile(robotId, desiredProfileId);
      this.trackProfile(robotId, desiredProfileId);
    } else if (trackedProfile === undefined) {
      this.profiles.set(robotId, physState.profileId);
    }
  }

  reconcile(
    snap: MultiplayerSnapshot,
    options?: { forceResetToOnlineOnly?: boolean; suppressHostTick?: boolean },
  ): void {
    if (!this.roomRole()) return;
    const localArenaId = this.session.getArenaId();
    if (localArenaId !== snap.arenaId) return;
    if (!hasAuthoritativeMemberRoster(snap)) return;

    const localRobotId = this.localRobotId();
    const ref = this.session.getRefereeEngine();
    const stage = ref.currentStage;
    const isMatchActive = isActiveMatch(stage, ref.pausedFromStage);
    const transitionedToNotStarted =
      this.lastObservedStage !== MatchStage.NotStarted && stage === MatchStage.NotStarted;
    this.lastObservedStage = stage;

    if (!isMatchActive || options?.forceResetToOnlineOnly || transitionedToNotStarted) {
      this.participants.clear();
    }

    const { onlineSeatIds, offlineSeatIds, profileByRobotId } = collectRosterSeatSets(snap, localArenaId);

    if (isMatchActive && !options?.forceResetToOnlineOnly) {
      for (const rid of onlineSeatIds) {
        this.participants.add(rid);
      }
    }

    const prunedTracks = this.mp.remoteSync.pruneRobotsNotIn(onlineSeatIds);

    const reconcileRes = this.session.reconcileMultiplayerRobots({
      onlineSeatIds,
      offlineSeatIds,
      knownMatchParticipantSeatIds: this.participants,
      profileByRobotId,
      vacantSeatProfile: (robotId) => this.mp.getSeatProfile(robotId),
      preserveForcedLogin:
        this.roomRole() === 'host' && !options?.forceResetToOnlineOnly && !transitionedToNotStarted,
      forceResetToOnlineOnly: Boolean(options?.forceResetToOnlineOnly || transitionedToNotStarted),
    });

    for (const rid of Array.from(this.profiles.keys())) {
      if (rid === localRobotId || !onlineSeatIds.has(rid)) {
        this.profiles.delete(rid);
      }
    }
    for (const rid of onlineSeatIds) {
      if (rid === localRobotId) continue;
      this.trackProfile(rid, profileByRobotId.get(rid));
    }

    if (reconcileRes.changed || prunedTracks.length > 0) {
      this.publisher.publishSnapshot();
      if (this.roomRole() === 'host' && reconcileRes.changed && !options?.suppressHostTick) {
        this.publisher.publishTick(this.nowFn());
      }
    }
  }

  sampleMotionTargets(): readonly RemoteRobotMotionTarget[] {
    const nowMs = this.nowFn();
    const snap = this.mp.getSnapshot();
    // Prune stale tracks before sampling motion targets.
    this.reconcile(snap);

    const localRobotId = this.localRobotId();
    const targets = this.mp.remoteSync.toRemoteRobotMotionTargets(
      nowMs,
      localRobotId > 0 ? localRobotId : undefined,
    );
    const hasRoster = hasAuthoritativeMemberRoster(snap);
    const onlineSeatIds = hasRoster
      ? collectRosterSeatSets(snap, this.session.getArenaId()).onlineSeatIds
      : null;

    const validTargets: RemoteRobotMotionTarget[] = [];
    for (const t of targets) {
      if (t.robotId <= 0 || t.robotId === localRobotId) continue;
      if (onlineSeatIds && !onlineSeatIds.has(t.robotId)) {
        this.mp.remoteSync.removeRobot(t.robotId);
        continue;
      }
      const latest = this.mp.remoteSync.getLatestRobotPose(t.robotId, nowMs);
      const desiredProfileId = this.resolveDesiredRemoteProfileId(
        t.robotId,
        t.profileId ?? latest?.profileId,
        snap,
      );
      this.ensureRemoteRobotSynced(t.robotId, desiredProfileId);
      validTargets.push(t);
    }
    return validTargets;
  }

  publishPose(snap: MultiplayerSnapshot): void {
    const localRobotId = this.localRobotId();
    const localState = localRobotId > 0 ? this.session.getPhysicsBridge().getRobotState(localRobotId) : null;
    const self = this.mp.getSelfPeerId();
    const selfMember = snap.members.find((member) => member.uid === self);
    const ownsLocalRobot =
      localRobotId > 0 &&
      (!selfMember || (selfMember.isOnline && selfMember.role === 0 && selfMember.robotId === localRobotId));

    if ((!localState || !ownsLocalRobot) && !snap.isHost) return;
    this.clientTickSeq++;
    if (localState && ownsLocalRobot) {
      this.mp.sendLocalRobotPose({
        robotId: localRobotId,
        clientTick: this.clientTickSeq,
        profileId: localState.profileId,
        position: localState.position,
        orientation: localState.orientation,
        linearVelocity: localState.linearVelocity,
        angularVelocityZ: localState.angularVelocity.z,
        gimbalWorldYawRad: localState.gimbalWorldYawRad,
        gimbalPitchRad: localState.gimbalPitchRad,
        joints: localState.joints,
        includeJoints: true,
      });
    } else if (snap.isHost) {
      // Host in spectator mode (or mid-seat-transition) still broadcasts WorldFrame for all online players!
      this.mp.broadcastWorldFrame(true);
    }
  }

  receiveWorldFrame(frame: WorldFrameMsg, robots: NormalizedRemoteRobotPose[]): void {
    if (this.roomRole() !== 'guest') return;
    const snap = this.mp.getSnapshot();
    const localArenaId = this.session.getArenaId();
    if (localArenaId !== snap.arenaId) return;
    if ((frame.mapId ?? 0) !== arenaIdToWireMapId(localArenaId)) return;

    const localRobotId = this.localRobotId();
    const hasRoster = hasAuthoritativeMemberRoster(snap);
    const onlineSeatIds = hasRoster ? collectRosterSeatSets(snap, localArenaId).onlineSeatIds : null;
    for (const r of robots) {
      if (r.robotId <= 0 || r.robotId === localRobotId) continue;
      if (!isValidRobotSeatForArena(localArenaId, r.robotId)) continue;
      if (onlineSeatIds && !onlineSeatIds.has(r.robotId)) {
        this.mp.remoteSync.removeRobot(r.robotId);
        continue;
      }
      const desiredProfileId = this.resolveDesiredRemoteProfileId(r.robotId, r.profileId, snap);
      this.ensureRemoteRobotSynced(r.robotId, desiredProfileId);
    }
  }
}

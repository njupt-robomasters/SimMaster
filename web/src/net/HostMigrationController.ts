import type { DataChannelIndex, HostMigrationEvent, HostMigrationSnapshot, MatchStartingFormations } from '@/contracts';
import type { IdentityService } from '@/identity/IdentityService';
import {
  DEFAULT_CHECKPOINT_INTERVAL_MS, DEFAULT_ELECTION_CLAIM_GRACE_MS,
  DEFAULT_GOSSIP_INTERVAL_MS, DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_HOST_TIMEOUT_MS, DEFAULT_OWNER_CHALLENGE_TTL_MS,
  buildCheckpointSnapshot, cloneCheckpoint, createInitialMigrationState,
  encodeMigrationFrame, recordKnownVerifiedMembers, recordKnownVerifiedPeer,
  rewriteMembersForAuthority, snapshotFromState,
  type AuthoritativeRoomCheckpoint, type FormationUpdateMessage, type HostCheckpointMessage,
  type HostMigrationControllerCallbacks, type HostMigrationControllerOptions,
  type MeshReachabilityMessage, type MigrationControlMessage, type MigrationRuntimeState,
  type StateSyncRequestMessage,
} from './migration/migrationFrames';
import {
  applyInboundHeartbeat, applyInboundHostStepDown, assumeActingHostAuthority,
  buildElectionCandidates, electNextHost, ingestMeshReachability,
  type AuthorityOps, type HostElectionResult, type StoredGossipRecord,
} from './migration/hostElection';
import { OwnerReturnVerifier, applyInboundHostClaim, isValidCheckpointShape } from './migration/ownerReturnVerifier';

export {
  CH3_CHUNK_HEADER_BYTES, CH3_CHUNK_MAX_PAYLOAD_BYTES, CH3_CHUNK_MAX_WIRE_BYTES,
  CH3_MAX_CHUNK_COUNT, Ch3ChunkReassembler,
  DEFAULT_CHECKPOINT_INTERVAL_MS, DEFAULT_ELECTION_CLAIM_GRACE_MS,
  DEFAULT_GOSSIP_INTERVAL_MS, DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_HOST_TIMEOUT_MS, DEFAULT_OWNER_CHALLENGE_TTL_MS,
  encodeCh3Chunks, encodeMigrationFrame, isChunkedControlFrame, isMigrationFrame,
  tryDecodeCh3Chunk, tryDecodeMigrationFrame,
  type AuthoritativeRoomCheckpoint, type ControlRemainderSnapshot,
  type DecodedCh3ChunkFrame, type FormationUpdateMessage,
  type HostCheckpointMessage, type HostClaimMessage, type HostHandoverSnapshotMessage,
  type HostHeartbeatMessage, type HostMigrationControllerCallbacks,
  type HostMigrationControllerOptions, type MeshReachabilityMessage,
  type MigrationControlMessage, type OwnerReturnChallengeMessage,
  type OwnerReturnHelloMessage, type OwnerReturnProofMessage, type OwnerReturnRejectedMessage,
  type StateSyncRequestMessage,
} from './migration/migrationFrames';

export {
  electNextHost,
  type CandidateScoreSummary, type ElectionCandidateInput,
  type HostElectionInput, type HostElectionResult,
} from './migration/hostElection';

export class HostMigrationController {
  private readonly identityService: IdentityService;
  private readonly callbacks: HostMigrationControllerCallbacks;
  private readonly gossipIntervalMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly hostTimeoutMs: number;
  private readonly checkpointIntervalMs: number;
  private readonly electionClaimGraceMs: number;
  private readonly enableTimers: boolean;
  private readonly nowFn: () => number;
  private readonly ownerReturn: OwnerReturnVerifier;
  private readonly gossipByPeerId = new Map<string, StoredGossipRecord>();

  private state: MigrationRuntimeState = createInitialMigrationState();
  private timers: Array<ReturnType<typeof setInterval>> = [];

  constructor(options: HostMigrationControllerOptions) {
    this.identityService = options.identityService;
    this.callbacks = options.callbacks;
    this.gossipIntervalMs = Math.max(200, options.gossipIntervalMs ?? DEFAULT_GOSSIP_INTERVAL_MS);
    this.heartbeatIntervalMs = Math.max(200, options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS);
    this.hostTimeoutMs = Math.max(500, options.hostTimeoutMs ?? DEFAULT_HOST_TIMEOUT_MS);
    this.checkpointIntervalMs = Math.max(300, options.checkpointIntervalMs ?? DEFAULT_CHECKPOINT_INTERVAL_MS);
    this.electionClaimGraceMs = Math.max(300, options.electionClaimGraceMs ?? DEFAULT_ELECTION_CLAIM_GRACE_MS);
    this.enableTimers = options.enableTimers ?? true;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.ownerReturn = new OwnerReturnVerifier(
      this.identityService,
      Math.max(1000, options.ownerChallengeTtlMs ?? DEFAULT_OWNER_CHALLENGE_TTL_MS),
      this.nowFn,
    );
  }

  startAsOriginalHost(params: {
    roomId: string;
    roomCode: string;
    selfPeerId: string;
    selfPublicId: string;
  }): void {
    this.stop();
    const now = this.nowFn();
    Object.assign(this.state, {
      active: true,
      roomId: params.roomId,
      roomCode: params.roomCode,
      selfPeerId: params.selfPeerId,
      selfPublicId: params.selfPublicId,
      originalHostPublicId: params.selfPublicId,
      originalHostPeerId: params.selfPeerId,
      actingHostPeerId: params.selfPeerId,
      actingHostPublicId: params.selfPublicId,
      authorityEpoch: 1,
      lastTransitionAtMs: now,
      lastHostHeartbeatMs: now,
      checkpointSeq: 1,
    });
    this.state.latestCheckpoint = buildCheckpointSnapshot(
      this.state,
      1,
      now,
      this.callbacks.captureCheckpointState(),
    );
    this.startTimers();
    this.callbacks.onAuthorityChanged?.(this.getSnapshot(), true);
  }

  startAsMember(params: {
    roomId: string;
    roomCode: string;
    selfPeerId: string;
    selfPublicId: string;
    originalHostPublicId?: string | null;
    actingHostPeerId?: string | null;
    actingHostPublicId?: string | null;
    authorityEpoch?: number;
  }): void {
    this.stop();
    const now = this.nowFn();
    Object.assign(this.state, {
      active: true,
      roomId: params.roomId,
      roomCode: params.roomCode,
      selfPeerId: params.selfPeerId,
      selfPublicId: params.selfPublicId,
      originalHostPublicId: params.originalHostPublicId ?? null,
      actingHostPeerId: params.actingHostPeerId ?? null,
      actingHostPublicId: params.actingHostPublicId ?? null,
      authorityEpoch: params.authorityEpoch ?? 0,
      lastTransitionAtMs: now,
      lastHostHeartbeatMs: now,
    });
    this.startTimers();
    this.callbacks.onAuthorityChanged?.(this.getSnapshot(), false);
  }

  stop(): void {
    this.state.active = false;
    this.clearTimers();
    this.ownerReturn.clear();
    this.gossipByPeerId.clear();
    this.state = createInitialMigrationState();
  }

  isLocalActingHost(): boolean {
    return this.state.active && this.state.actingHostPeerId !== null && this.state.actingHostPeerId === this.state.selfPeerId;
  }

  isLocalOriginalOwner(): boolean {
    return this.state.active && this.state.originalHostPublicId !== null && this.state.originalHostPublicId === this.state.selfPublicId;
  }

  isMutationFrozen(): boolean {
    return this.state.mutationFrozen;
  }

  getLatestCheckpoint(): AuthoritativeRoomCheckpoint | null {
    return this.state.latestCheckpoint ? cloneCheckpoint(this.state.latestCheckpoint) : null;
  }

  getSnapshot(): HostMigrationSnapshot {
    return snapshotFromState(this.state);
  }

  /**
   * Returns the top deterministic acting-host candidate peerId for the current mesh state,
   * or `null` when migration is inactive or no eligible candidate exists.
   */
  selectNextActingHostCandidate(): string | null {
    if (!this.state.active) return null;
    return this.evaluateElection(this.nowFn()).winner?.peerId ?? null;
  }

  recordWorldSequence(seq: number): void {
    if (seq > this.state.lastWorldSeq) this.state.lastWorldSeq = seq;
  }

  recordVerifiedMember(peerId: string, publicPlayerId: string): void {
    if (!this.state.active) return;
    recordKnownVerifiedPeer(this.state, peerId, publicPlayerId);
  }

  forgetVerifiedMember(peerId: string): void {
    this.state.knownVerifiedPeers?.delete(peerId);
  }

  /**
   * Updates `selfPeerId` (and matching host peer references if locally acting host) once the
   * underlying transport assigns its final peer identifier prior to any `onPeerJoin` delivery.
   */
  updateSelfPeerId(nextSelfPeerId: string): void {
    const s = this.state;
    if (!s.active || !nextSelfPeerId || s.selfPeerId === nextSelfPeerId) return;
    const prevSelfPeerId = s.selfPeerId;
    s.selfPeerId = nextSelfPeerId;
    if (s.actingHostPeerId === prevSelfPeerId) s.actingHostPeerId = nextSelfPeerId;
    if (s.originalHostPeerId === prevSelfPeerId) s.originalHostPeerId = nextSelfPeerId;
    if (s.latestCheckpoint) {
      s.latestCheckpoint.members = s.latestCheckpoint.members.map((m) =>
        m.peerId === prevSelfPeerId ? { ...m, peerId: nextSelfPeerId } : m,
      );
    }
  }

  /**
   * Immediately binds the responding host peer as the initial acting host upon Ch3 `HelloResp`
   * acceptance so ordered Ch3 `host_checkpoint` and `roomMeta` packets are never dropped if Ch1
   * `host_heartbeat` is delayed or lost. Strictly a no-op once an acting host or epoch is established.
   */
  bindInitialActingHostFromHandshake(
    hostPeerId: string,
    options?: { authorityEpoch?: number; hostPublicId?: string | null; originalHostPublicId?: string | null },
  ): boolean {
    const s = this.state;
    if (!s.active || this.isLocalActingHost() || !hostPeerId) return false;
    if (s.actingHostPeerId !== null || s.authorityEpoch > 0) return false;

    const now = this.nowFn();
    s.actingHostPeerId = hostPeerId;
    s.authorityEpoch = Math.max(1, options?.authorityEpoch ?? 1);
    if (options?.hostPublicId) s.actingHostPublicId = options.hostPublicId;
    if (!s.originalHostPublicId && options?.originalHostPublicId) {
      s.originalHostPublicId = options.originalHostPublicId;
    }
    s.lastHostHeartbeatMs = now;
    s.lastTransitionAtMs = now;
    this.callbacks.onAuthorityChanged?.(this.getSnapshot(), false);
    return true;
  }

  /**
   * Voluntarily transfers authoritative room ownership from the current acting host to a verified
   * online peer using an ordered Ch3 `host_handover_snapshot` with monotonic epoch increment.
   */
  transferAuthorityToPeer(
    targetPeerId: string,
    targetPublicId: string,
    targetDisplayName?: string,
  ): boolean {
    const s = this.state;
    if (!s.active || !this.isLocalActingHost() || s.mutationFrozen) return false;
    if (!targetPeerId || targetPeerId === s.selfPeerId || !targetPublicId) return false;

    const now = this.nowFn();
    const nextEpoch = s.authorityEpoch + 1;
    s.checkpointSeq += 1;
    const handoverCheckpoint = buildCheckpointSnapshot(
      s,
      nextEpoch,
      now,
      this.callbacks.captureCheckpointState(),
    );
    handoverCheckpoint.originalHostPublicId = targetPublicId;
    handoverCheckpoint.members = rewriteMembersForAuthority({
      members: handoverCheckpoint.members,
      originalHostPublicId: targetPublicId,
      selfPeerId: s.selfPeerId,
      localHasEngine: this.callbacks.getLocalHasEngine(),
      newActingHostPeerId: targetPeerId,
      newActingHostPublicId: targetPublicId,
      newActingHostDisplayName: targetDisplayName,
    });
    s.latestCheckpoint = cloneCheckpoint(handoverCheckpoint);

    Object.assign(s, {
      authorityEpoch: nextEpoch,
      originalHostPublicId: targetPublicId,
      originalHostPeerId: targetPeerId,
      actingHostPeerId: targetPeerId,
      actingHostPublicId: targetPublicId,
      status: 'normal',
      unreachablePeerIds: [],
      lastHostHeartbeatMs: now,
      lastTransitionAtMs: now,
    });

    this.sendControl(
      3,
      {
        type: 'host_handover_snapshot',
        authorityEpoch: nextEpoch,
        targetOwnerPeerId: targetPeerId,
        targetOwnerPublicId: targetPublicId,
        fromActingHostPeerId: s.selfPeerId,
        checkpoint: handoverCheckpoint,
      },
      targetPeerId,
    );
    this.callbacks.applyCheckpointState(cloneCheckpoint(handoverCheckpoint));
    this.emitEvent(
      'host-migrated',
      `Host authority transferred to ${targetDisplayName || targetPublicId} (epoch ${nextEpoch}).`,
    );
    this.callbacks.onAuthorityChanged?.(this.getSnapshot(), false);
    return true;
  }

  broadcastCheckpoint(targetPeerId?: string): AuthoritativeRoomCheckpoint | null {
    const s = this.state;
    if (!s.active || !this.isLocalActingHost() || s.mutationFrozen) return null;
    s.checkpointSeq += 1;
    const cp = buildCheckpointSnapshot(s, s.authorityEpoch, this.nowFn(), this.callbacks.captureCheckpointState());
    recordKnownVerifiedMembers(s, cp.members);
    s.latestCheckpoint = cp;
    this.sendControl(3, { type: 'host_checkpoint', checkpoint: cp }, targetPeerId);
    return cloneCheckpoint(cp);
  }

  broadcastHostHeartbeat(targetPeerId?: string, channel: DataChannelIndex = 1): void {
    const s = this.state;
    if (!s.active || !this.isLocalActingHost()) return;
    const memberCount =
      this.callbacks.getMemberCount?.() ??
      s.latestCheckpoint?.members?.filter((m) => m.isOnline).length ??
      1;
    const metaRevision =
      this.callbacks.getMetaRevision?.() ??
      s.latestCheckpoint?.metaRevision ??
      s.latestCheckpoint?.roomMeta?.revision ??
      0;
    this.sendControl(
      channel,
      {
        type: 'host_heartbeat',
        hostPeerId: s.selfPeerId,
        hostPublicId: s.selfPublicId,
        originalHostPublicId: s.originalHostPublicId ?? s.selfPublicId,
        authorityEpoch: s.authorityEpoch,
        seq: s.checkpointSeq,
        status: s.status,
        unreachableCount: s.unreachablePeerIds.length,
        memberCount,
        metaRevision,
        sentAtMs: this.nowFn(),
      },
      targetPeerId,
    );
  }

  /**
   * Emits an immediate ordered Ch3 + Ch1 pre-transition heartbeat before heavy map loads
   * so peers never mistake asset/physics loading stalls for Host disconnects.
   */
  broadcastPreTransitionHeartbeat(): void {
    if (!this.state.active || !this.isLocalActingHost()) return;
    this.broadcastHostHeartbeat(undefined, 3);
    this.broadcastHostHeartbeat(undefined, 1);
  }

  sendStateSyncRequest(localMetaRevision: number, localArenaEpoch: number, targetPeerId?: string): boolean {
    const s = this.state;
    if (!s.active || this.isLocalActingHost()) return false;
    const target = targetPeerId ?? s.actingHostPeerId ?? undefined;
    const msg: StateSyncRequestMessage = {
      type: 'state_sync_request',
      fromPeerId: s.selfPeerId,
      localMetaRevision,
      localArenaEpoch,
      requestedAtMs: this.nowFn(),
    };
    this.sendControl(3, msg, target);
    return true;
  }

  sendFormationUpdate(
    formations: MatchStartingFormations,
    team?: 'red' | 'blue',
    targetPeerId?: string,
  ): boolean {
    const s = this.state;
    if (!s.active || this.isLocalActingHost()) return false;
    const target = targetPeerId ?? s.actingHostPeerId ?? undefined;
    const msg: FormationUpdateMessage = {
      type: 'formation_update',
      fromPeerId: s.selfPeerId,
      ...(team ? { team } : {}),
      formations: { red: { ...formations.red }, blue: { ...formations.blue } },
      sentAtMs: this.nowFn(),
    };
    this.sendControl(3, msg, target);
    return true;
  }

  broadcastReachabilityGossip(): MeshReachabilityMessage | null {
    const s = this.state;
    if (!s.active) return null;
    const knownMembers = s.latestCheckpoint?.members ?? this.callbacks.captureCheckpointState().members ?? [];
    const selfMember = knownMembers.find((m) => m.peerId === s.selfPeerId);
    const msg: MeshReachabilityMessage = {
      type: 'mesh_reachability',
      peerId: s.selfPeerId,
      publicPlayerId: s.selfPublicId,
      hasLocalEngine: this.callbacks.getLocalHasEngine(),
      ...(selfMember ? { role: selfMember.role } : {}),
      reachablePeers: { ...this.callbacks.getDirectReachablePeers() },
      lastWorldSeq: s.lastWorldSeq,
      authorityEpoch: s.authorityEpoch,
      sentAtMs: this.nowFn(),
    };
    this.sendControl(1, msg);
    return msg;
  }

  handlePeerJoin(peerId: string): void {
    const s = this.state;
    if (!s.active) return;
    s.excludedElectionPeerIds.delete(peerId);
    s.departedPeerIds.delete(peerId);
    if (this.isLocalActingHost()) {
      if (s.status === 'degraded-partial-mesh' && s.unreachablePeerIds.includes(peerId)) {
        s.unreachablePeerIds = s.unreachablePeerIds.filter((id) => id !== peerId);
        if (s.unreachablePeerIds.length === 0) {
          s.status = this.isLocalOriginalOwner() ? 'normal' : 'migrated';
          s.lastTransitionAtMs = this.nowFn();
          this.callbacks.onAuthorityChanged?.(this.getSnapshot(), true);
        }
      }
      // Send initial attach heartbeat on ordered Ch3 BEFORE checkpoint to eliminate Ch1 vs Ch3 race.
      this.broadcastHostHeartbeat(peerId, 3);
      this.broadcastCheckpoint(peerId);
    } else if (s.originalHostPublicId && s.originalHostPublicId === s.selfPublicId && s.actingHostPeerId === peerId) {
      this.requestOriginalHostReturn(peerId);
    }
    this.broadcastReachabilityGossip();
  }

  handlePeerLeave(peerId: string): void {
    const s = this.state;
    if (!s.active) return;
    this.gossipByPeerId.delete(peerId);
    this.ownerReturn.deletePeer(peerId);
    for (const rec of this.gossipByPeerId.values()) delete rec.msg.reachablePeers[peerId];
    if (s.ownerReturnRequestedToPeerId === peerId) s.ownerReturnRequestedToPeerId = null;
    if (s.originalHostPeerId === peerId && peerId !== s.selfPeerId) s.originalHostPeerId = null;

    if (peerId !== s.selfPeerId) {
      s.excludedElectionPeerIds.add(peerId);
      s.departedPeerIds.add(peerId);
    }

    if (peerId === s.actingHostPeerId && !this.isLocalActingHost()) {
      this.triggerElection('Acting host disconnected (peer-left)');
    } else if (s.status === 'electing' && !this.isLocalActingHost()) {
      const wasExpectedWinner = s.pendingElectionExpectedWinner === peerId;
      if (wasExpectedWinner) s.pendingElectionExpectedWinner = null;
      this.triggerElection(
        wasExpectedWinner
          ? 'Expected election winner disconnected (peer-left)'
          : 'Mesh topology changed during election (peer-left)',
      );
    }
  }

  requestOriginalHostReturn(actingHostPeerId?: string): boolean {
    if (this.callbacks.canAssumeAuthority?.() === false) return false;
    return this.ownerReturn.requestReturn(this.state, this.authorityOps(), actingHostPeerId);
  }

  checkWatchdog(): void {
    const s = this.state;
    if (!s.active || this.isLocalActingHost()) return;
    const now = this.nowFn();

    if (s.status === 'electing' && s.pendingElectionExpectedWinner) {
      if (now >= s.pendingElectionDeadlineMs) {
        s.excludedElectionPeerIds.add(s.pendingElectionExpectedWinner);
        s.pendingElectionExpectedWinner = null;
        this.triggerElection('Expected host candidate timed out before claiming authority');
      }
      return;
    }

    if (s.actingHostPeerId && now - s.lastHostHeartbeatMs >= this.hostTimeoutMs) {
      s.excludedElectionPeerIds.add(s.actingHostPeerId);
      s.departedPeerIds.add(s.actingHostPeerId);
      this.triggerElection(`Host heartbeat timeout (>= ${this.hostTimeoutMs}ms)`);
    }
  }

  triggerElection(reason: string): HostElectionResult {
    const s = this.state;
    // A joining guest that has NEVER completed an authoritative Host handshake/checkpoint
    // (`authorityEpoch === 0 && actingHostPeerId === null`) MUST NEVER self-elect as Acting Host.
    if (!s.active || this.callbacks.canAssumeAuthority?.() === false || (s.authorityEpoch === 0 && s.actingHostPeerId === null)) {
      return {
        winner: null,
        status: 'degraded-partial-mesh',
        unreachablePeerIds: [],
        rankings: [],
      };
    }
    const now = this.nowFn();
    s.status = 'electing';
    s.lastTransitionAtMs = now;
    // Broadcast our fresh post-disconnect adjacency immediately so surviving peers
    // never stall in a symmetric deadlock over stale pre-partition gossip!
    this.broadcastReachabilityGossip();

    const result = this.evaluateElection(now);

    if (!result.winner) {
      s.status = 'degraded-partial-mesh';
      s.unreachablePeerIds = [];
      s.lastTransitionAtMs = now;
      this.emitEvent('degraded-partial-mesh', 'No eligible host candidates remain in room.');
      this.callbacks.onAuthorityChanged?.(this.getSnapshot(), false);
      return result;
    }

    if (result.winner.peerId === s.selfPeerId) {
      // Local peer is already the top deterministic candidate — assume authority directly
      // without emitting an intermediate `election-started` notice.
      assumeActingHostAuthority(s, result, reason, this.authorityOps());
    } else {
      this.emitEvent('election-started', `Host election started: ${reason}`);
      s.pendingElectionExpectedWinner = result.winner.peerId;
      s.pendingElectionDeadlineMs = now + this.electionClaimGraceMs;
      this.callbacks.onAuthorityChanged?.(this.getSnapshot(), false);
    }
    return result;
  }

  private evaluateElection(now: number): HostElectionResult {
    const s = this.state;
    const knownMembers = s.latestCheckpoint?.members ?? this.callbacks.captureCheckpointState().members ?? [];
    const { candidates, gossipReportedPeerIds } = buildElectionCandidates({
      state: s,
      localHasEngine: this.callbacks.getLocalHasEngine(),
      directReachablePeers: this.callbacks.getDirectReachablePeers(),
      gossipByPeerId: this.gossipByPeerId,
      knownMembers,
      nowMs: now,
      gossipMaxAgeMs: Math.max(this.hostTimeoutMs * 4, this.gossipIntervalMs * 8),
    });
    const requireLocalEngine = !(
      s.latestCheckpoint?.lobbyRules.allowDirectControl ??
      this.callbacks.captureCheckpointState().lobbyRules.allowDirectControl ??
      true
    );
    return electNextHost({ candidates, requireLocalEngine, gossipReportedPeerIds });
  }

  async handleControlMessage(fromPeerId: string, msg: MigrationControlMessage): Promise<void> {
    const s = this.state;
    if (!s.active) return;

    switch (msg.type) {
      case 'mesh_reachability': {
        const relays = ingestMeshReachability({
          fromPeerId,
          msg,
          selfPeerId: s.selfPeerId,
          actingHostPeerId: s.actingHostPeerId,
          isLocalActingHost: this.isLocalActingHost(),
          nowMs: this.nowFn(),
          gossipByPeerId: this.gossipByPeerId,
          directReachablePeers: this.callbacks.getDirectReachablePeers(),
        });
        for (const r of relays) this.sendControl(1, r.message, r.targetPeerId);
        // If we are actively waiting in an election and fresh post-partition gossip arrives,
        // re-evaluate immediately so symmetric waits break in 1 RTT without waiting for grace timeout!
        if (s.status === 'electing' && !this.isLocalActingHost()) {
          const now = this.nowFn();
          const reeval = this.evaluateElection(now);
          if (reeval.winner?.peerId === s.selfPeerId) {
            assumeActingHostAuthority(s, reeval, 'Fresh post-partition reachability gossip converged election', this.authorityOps());
          } else if (reeval.winner) {
            s.pendingElectionExpectedWinner = reeval.winner.peerId;
          }
        }
        return;
      }
      case 'host_heartbeat':
        return applyInboundHeartbeat(s, fromPeerId, msg, this.authorityOps());
      case 'host_checkpoint':
        return this.handleHostCheckpoint(fromPeerId, msg);
      case 'host_claim':
        return applyInboundHostClaim(this.identityService, s, fromPeerId, msg, this.authorityOps(), this.ownerReturn);
      case 'owner_return_hello':
        return this.ownerReturn.handleHello(s, fromPeerId, msg, this.authorityOps());
      case 'owner_return_challenge':
        return this.ownerReturn.handleChallenge(s, fromPeerId, msg, this.authorityOps());
      case 'owner_return_proof':
        return this.ownerReturn.handleProofAndHandover(s, fromPeerId, msg, this.authorityOps());
      case 'owner_return_rejected':
        s.ownerReturnRequestedToPeerId = null;
        return this.emitEvent('owner-return-rejected', `Original host return rejected by acting host: ${msg.reason}`);
      case 'host_handover_snapshot':
        return this.ownerReturn.handleHandoverSnapshot(s, fromPeerId, msg, this.authorityOps());
      case 'host_step_down':
        return applyInboundHostStepDown(s, fromPeerId, msg, this.authorityOps());
      case 'state_sync_request':
        if (this.isLocalActingHost()) {
          this.callbacks.onStateSyncRequested?.(fromPeerId, msg);
        }
        return;
      case 'formation_update':
        if (this.isLocalActingHost()) {
          this.callbacks.onFormationUpdateRequested?.(fromPeerId, msg);
        }
        return;
    }
  }

  private handleHostCheckpoint(fromPeerId: string, msg: HostCheckpointMessage): void {
    const s = this.state;
    const cp = msg.checkpoint;
    if (!fromPeerId || this.isLocalActingHost()) return;
    if (s.actingHostPeerId === null || fromPeerId !== s.actingHostPeerId) return;
    if (!isValidCheckpointShape(cp)) return;
    if (cp.authorityEpoch !== s.authorityEpoch || cp.seq <= s.checkpointSeq) return;

    if (!s.originalHostPublicId && cp.originalHostPublicId) s.originalHostPublicId = cp.originalHostPublicId;
    if (
      typeof cp.roomId === 'string' &&
      cp.roomId.trim().length > 0 &&
      (!s.roomId || s.roomId === `room_${s.roomCode}`) &&
      (!s.roomCode || cp.roomCode === s.roomCode)
    ) {
      s.roomId = cp.roomId.trim();
    }
    s.lastHostHeartbeatMs = this.nowFn();
    s.checkpointSeq = cp.seq;
    recordKnownVerifiedMembers(s, cp.members);
    s.latestCheckpoint = cloneCheckpoint(cp);
    this.callbacks.applyCheckpointState(cloneCheckpoint(cp));
  }

  private authorityOps(): AuthorityOps {
    return {
      callbacks: this.callbacks,
      nowFn: this.nowFn,
      hostTimeoutMs: this.hostTimeoutMs,
      sendControl: (ch, msg, target) => this.sendControl(ch, msg, target),
      emitEvent: (kind, message) => this.emitEvent(kind, message),
      broadcastHeartbeat: (target) => this.broadcastHostHeartbeat(target),
      requestOwnerReturn: (peer) => this.requestOriginalHostReturn(peer),
    };
  }

  private sendControl(channel: DataChannelIndex, msg: MigrationControlMessage, targetPeerId?: string): void {
    this.callbacks.sendControlFrame(channel, encodeMigrationFrame(msg), targetPeerId);
  }

  private emitEvent(kind: HostMigrationEvent['kind'], message: string): void {
    const s = this.state;
    s.lastEventMessage = message;
    this.callbacks.onMigrationEvent?.({
      kind,
      authorityEpoch: s.authorityEpoch,
      actingHostPeerId: s.actingHostPeerId,
      actingHostPublicId: s.actingHostPublicId,
      originalHostPublicId: s.originalHostPublicId,
      unreachablePeerIds: [...s.unreachablePeerIds],
      status: s.status,
      message,
      timestampMs: this.nowFn(),
    });
  }

  private startTimers(): void {
    this.clearTimers();
    if (!this.enableTimers) return;
    this.timers = [
      setInterval(() => this.broadcastReachabilityGossip(), this.gossipIntervalMs),
      setInterval(() => { if (this.isLocalActingHost()) this.broadcastHostHeartbeat(); }, this.heartbeatIntervalMs),
      setInterval(() => { if (this.isLocalActingHost()) this.broadcastCheckpoint(); }, this.checkpointIntervalMs),
      setInterval(() => this.checkWatchdog(), Math.min(500, Math.floor(this.hostTimeoutMs / 4))),
    ];
  }

  private clearTimers(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }
}

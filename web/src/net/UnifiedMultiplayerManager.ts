import { ParticipantPresence, type ParticipantNotice } from './multiplayer/ParticipantPresence';
import { RoomConnection, type AuthoritySignal } from './migration/RoomConnection';
import { RoomDeparture, type DepartureMessage } from './migration/RoomDeparture';
import { defaultSeatProfile } from '@/sim/seatVehicles';
import {
  canReceiveHostTransfer, DEFAULT_LOBBY_RULES,
  getDefaultLobbyRulesForMode,
  type ArenaId, type DataChannelIndex, type EngineCapabilities, type HostMigrationEvent,
  type HostMigrationSnapshot, type LobbyRules,
  type MatchStartingFormations, type RoomDirectoryEntry,
  type RoomMemberView, type VenueId,
} from '@/contracts';
import type { NatType } from '@/contracts/NatTypes';
import { natTypeDetector } from './NatTypeDetector';
import type { RoomAudioAnchor } from './sync/RoomAudioClock';
import { encodeRestingShotBatches } from './multiplayer/CombatRelay';
import { RoomPassword } from './multiplayer/RoomPassword';
import type { JoinAttempt } from './multiplayer/SessionTakeover';
import { RoomPasswordVault, type RoomBinding } from './multiplayer/RoomPasswordVault';
import { IdentityService, identityService as defaultIdentityService, type LocalIdentityRecord } from '@/identity/IdentityService';
import {
  APP_VERSION, HelloRejectCode, JoinIntent, type JoinIntentValue, MembershipEndCode, RoomCommandKind, SeatRejectCode,
  encodeEnvelope, getChannelForEnvelope, getEnvelopePayloadKind,
  type DecodedNetEnvelope, type FireShotMsg, type HitReportMsg, type MatchTickMsg, type NetEnvelopePayload,
  type RestingShotsMsg,
  type PlayerActionReqMsg, type PropPoseStateMsg, type RobotParametersStateMsg,
  type RoomCommandMsg, type UpdateConfigMsg, type WorldFrameMsg,
} from './ProtoCodec';
import {
  RemoteRobotSyncAdapter,
  type LocalRobotPoseInput, type NormalizedRemoteRobotPose, type RemoteSyncSource,
} from './RemoteRobotSyncAdapter';
import {
  CH3_CHUNK_MAX_WIRE_BYTES,
  Ch3ChunkReassembler,
  HostMigrationController,
  DEFAULT_HOST_TIMEOUT_MS,
  encodeCh3Chunks,
  encodeMigrationFrame,
  isChunkedControlFrame,
  type AuthoritativeRoomCheckpoint,
} from './HostMigrationController';
import { TurnCredentialResolver, turnCredentialResolver as defaultTurnResolver, type ResolvedIceConfig } from './TurnCredentialResolver';
import { RoomTurnCredentials } from './migration/roomTurnCredentials';
import type { RoomTurnMessage } from './migration/migrationFrames';
import { ICE_ATTEMPT_MS } from './transport/DirectMqttSignalingTransport';
import { RelayPool, relayPool as defaultRelayPool } from './RelayPool';
import {
  WebRtcLobbyDirectory, WebRtcRoomTransport, generateRoomCode,
  type DirectMqttSignalingDiagnostics, type MqttLobbyWebSocketConstructorLike,
  type PeerPathDiagnosis, type WebRtcRoomTransportOptions,
} from './WebRtcRoomTransport';
import {
  BroadcastChannelLobbyDirectory, BroadcastChannelRoomTransport, isBroadcastChannelAvailable,
  type BroadcastChannelConstructorLike,
} from './BroadcastChannelRoomTransport';
import { LocalEngineClient, localEngineClient as defaultLocalEngineClient } from './LocalEngineClient';
import { diagnoseMemberConnectionPath, type MemberPathBadgeSummary } from './WebRtcPathDiagnosis';
import {
  OverlayRelayPlane,
  mapPeerPathToOverlayTransport,
  type MeshNodeRole,
  type RouterForwardStats,
  type TopologyGraphSnapshot,
} from './mesh';
import {
  arenaIdToFormat, arenaIdToMaxMembers, arenaIdToWireMapId,
  decodeWireMapIdDefaultZero, encodeRefereeCommandAction, isRobotSeatAvailableInArena,
} from './sync/ArenaMapCodec';
import {
  cloneStartingFormations, sanitizeStartingFormations, type RoomAuthorityFence,
} from './sync/AuthoritativeRoomStore';
import {
  cloneMultiplayerSnapshot, createHostMember,
  createInitialMultiplayerSnapshot, evaluateSeatEligibility,
  hasSeatEligibilityChanged, mergeRoomDirectories, parseRoomShareCode, resolveCombinedRelays,
  safeNotifyListeners, updateMemberDiagnosisList,
  type CustomRelayHints, type HostRoomOptions, type JoinRoomOptions,
  type MultiplayerSnapshot, type SeatEligibility, type UnifiedMultiplayerOptions,
} from './multiplayer/roomShareAndDirectory';
import {
  PeerAuthProtocol, buildHelloReqPayload, createPendingPeerMember,
  openWebRtcRoomTransport, type PeerAuthContext,
} from './multiplayer/peerAuthProtocol';
import {
  MultiplayerStateSync, applyDirectControlRuleToMembers, buildHostedLobbyEntry,
  buildHostedSnapshotPatch, buildIdleSnapshotPatch, buildJoinWebRtcSnapshotPatch,
  createMigrationControllerCallbacks, sanitizeLobbyRules,
} from './multiplayer/multiplayerStateSync';

export {
  PEER_CONNECTION_PATH_LABELS, diagnoseMemberConnectionPath, formatMemberPathBadge,
  getPeerConnectionPathLabel, type MemberPathBadgeSummary,
} from './WebRtcPathDiagnosis';

export {
  ROOM_SHARE_CODE_PREFIX, encodeRoomShareCode, evaluateSeatEligibility,
  mergeRoomDirectories, parseRoomShareCode,
  type CustomRelayHints, type HostRoomOptions, type JoinRoomOptions,
  type MergeDirectoryOptions, type MultiplayerSnapshot, type MultiplayerStatus,
  type ParsedRoomShareCode, type SeatEligibility, type UnifiedMultiplayerOptions,
} from './multiplayer/roomShareAndDirectory';

export class UnifiedMultiplayerManager {
  readonly remoteSync: RemoteRobotSyncAdapter;

  private readonly identity: IdentityService;
  private readonly relays: RelayPool;
  private readonly turn: TurnCredentialResolver;
  private readonly engine: LocalEngineClient;
  private readonly webrtcStrategyLoader?: WebRtcRoomTransportOptions['strategyLoader'];
  private readonly enableBroadcastChannel: boolean;
  private readonly broadcastChannelName?: string;
  private readonly broadcastChannelImpl?: BroadcastChannelConstructorLike;
  private readonly mqttWebSocketImpl?: MqttLobbyWebSocketConstructorLike;
  private readonly rtcPeerConnectionCtor?: typeof RTCPeerConnection;
  private readonly enableTimers: boolean;
  private readonly nowFn: () => number;
  private readonly memberTimeoutMs: number;
  private readonly joinTimeoutMs: number;
  private readonly iceJoinBudgetMs: number;
  private nextTurnRefreshMs = 0;
  private nextQuorumIceRestartMs = 0;
  private turnRefreshEpoch = 0;
  private readonly roomTurn = new RoomTurnCredentials();
  private readonly hostMigration: HostMigrationController;
  private readonly departures: RoomDeparture;
  private readonly connection: RoomConnection;
  private connectionTimer?: ReturnType<typeof setInterval>;
  private signalingUnavailable = false;
  private leaving?: Promise<void>;
  private readonly peerAuth: PeerAuthProtocol;
  private readonly stateSync: MultiplayerStateSync;
  private readonly passwordVault = new RoomPasswordVault();
  private password?: RoomPassword;
  private resumeBinding?: RoomBinding;
  private pendingPassword?: { publicKeyB64: string; value: string };

  private webrtcTransport: WebRtcRoomTransport | null = null;
  private bcTransport: BroadcastChannelRoomTransport | null = null;
  private overlayRelay: OverlayRelayPlane | null = null;
  private roomOpEpoch = 0;
  private lobbyDirectory: WebRtcLobbyDirectory | null = null;
  private bcLobbyDirectory: BroadcastChannelLobbyDirectory | null = null;
  private lobbyDiscoveryActive = false;
  private readonly natDetector: NonNullable<UnifiedMultiplayerOptions['natDetector']>;
  private unsubscribeRoomNat?: () => void;
  private lastNatReport?: { hostPeerId: string; natType: NatType };
  private joinConfirmedByHost = false;
  private joinStartedAtMs = 0;
  private joinWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private localPeerId = '';
  private pendingSeatRelay?: { host: string; nextHop: string; target: number; expires: number };
  // One hint per vacant seat, scoped to this host and arena. It never reserves a seat.
  private readonly interruptedSeats = new Map<number, Pick<RoomMemberView, 'publicPlayerId'>>();
  private activePeerIds = new Set<string>();
  private readonly lastPeerActivityMs = new Map<string, number>();
  private resumeRoomId?: string;
  private joinAttempt?: JoinAttempt;
  private replacedRoom?: { code: string; publicId: string; options: JoinRoomOptions };
  private reclaiming?: Promise<void>;
  private resumeSawPeer = false;
  private resumeSignalReady = false;
  private readonly ch3ChunkReassembler = new Ch3ChunkReassembler();
  private nextCh3TransferId = 1;
  private readonly pendingDisconnectTimers = new Set<ReturnType<typeof setTimeout>>();
  private antiEntropyTimer: ReturnType<typeof setInterval> | null = null;
  private lastStateSyncReqMs = 0;
  private lastHandshakeRetryMs = 0;
  private relayUrlSignature = '';
  private roomRelayHints?: CustomRelayHints;
  private webrtcRooms: RoomDirectoryEntry[] = [];
  private bcRooms: RoomDirectoryEntry[] = [];
  private snapshot: MultiplayerSnapshot;

  private readonly stateListeners = new Set<(snap: MultiplayerSnapshot) => void>();
  private readonly envelopeListeners = new Set<(peerId: string, channel: DataChannelIndex, envelope: DecodedNetEnvelope) => void>();
  private readonly worldFrameListeners = new Set<(frame: WorldFrameMsg, robots: NormalizedRemoteRobotPose[], source: RemoteSyncSource, peerId: string) => void>();
  private readonly matchTickListeners = new Set<(tick: MatchTickMsg, peerId: string) => void>();
  private readonly checkpointListeners = new Set<(checkpoint: AuthoritativeRoomCheckpoint, appliedMatchTick?: MatchTickMsg) => void>();
  private readonly presence = new ParticipantPresence();
  private readonly presenceListeners = new Set<(event: ParticipantNotice) => void>();
  private readonly migrationEventListeners = new Set<(event: HostMigrationEvent) => void>();
  private readonly diagnosticListeners = new Set<(event: { kind: string; detail: Record<string, unknown> }) => void>();
  private readonly unsubscribers: Array<() => void> = [];

  private readonly audioCursorMs: UnifiedMultiplayerOptions['audioCursorMs'];

  constructor(options: UnifiedMultiplayerOptions = {}) {
    this.audioCursorMs = options.audioCursorMs;
    this.identity = options.identityService ?? defaultIdentityService;
    this.natDetector = options.natDetector ?? natTypeDetector;
    this.relays = options.relayPool ?? defaultRelayPool;
    this.turn = options.turnResolver ?? defaultTurnResolver;
    this.engine = options.localEngineClient ?? defaultLocalEngineClient;
    this.webrtcStrategyLoader = options.webrtcStrategyLoader;
    this.enableBroadcastChannel = options.enableBroadcastChannel ?? (options.webrtcStrategyLoader === undefined);
    this.broadcastChannelName = options.broadcastChannelName;
    this.broadcastChannelImpl = options.BroadcastChannelImpl;
    this.mqttWebSocketImpl = options.mqttWebSocketImpl;
    this.rtcPeerConnectionCtor = options.rtcPeerConnectionCtor;
    this.enableTimers = options.hostMigrationConfig?.enableTimers !== false;
    this.nowFn = options.hostMigrationConfig?.nowFn ?? (() => Date.now());
    this.remoteSync = new RemoteRobotSyncAdapter({ nowFn: this.nowFn });
    this.stateSync = new MultiplayerStateSync(this.nowFn);
    this.memberTimeoutMs = Math.max(1500, options.hostMigrationConfig?.hostTimeoutMs ?? DEFAULT_HOST_TIMEOUT_MS);
    this.joinTimeoutMs = Math.max(500, options.joinTimeoutMs ?? 12_000);
    this.iceJoinBudgetMs = options.joinTimeoutMs === undefined ? 3 * ICE_ATTEMPT_MS + 2000 : 0;
    this.peerAuth = new PeerAuthProtocol(this.identity);
    this.relayUrlSignature = this.computeRelaySignature();

    this.hostMigration = new HostMigrationController({
      identityService: this.identity,
      ...options.hostMigrationConfig,
      callbacks: createMigrationControllerCallbacks({
        stateSync: this.stateSync,
        remoteSync: this.remoteSync,
        getSnapshot: () => this.snapshot,
        getCapabilities: () => this.engine.getCapabilities(),
        getLocalIdentity: () => this.identity.getIdentity(),
        getDirectReachablePeers: () => this.getCombinedConnectedPeerRtts(),
        getConnectedPeerIds: () => this.getConnectedPeerIds(),
        canVoteOnRejoin: (peer, roomId) => this.peerAuth.answeredChallenge(peer, roomId),
        canAssumeAuthority: () => this.joinConfirmedByHost && this.hasVerifiedLocalMember(),
        shouldApplyCheckpoint: (cp) => this.acceptJoinCheckpoint(cp),
        onHostInterrupted: member => this.interruptedSeats.set(member.robotId, { publicPlayerId: member.publicPlayerId }),
        restoreInterruptedSeats: members => this.restoreInterruptedSeats(members),
        // Keep ordered Ch3 control and Ch2 lease/vote frames on their direct/overlay path without free-relay detouring.
        sendControlFrame: (ch, bytes, target) => this.sendRawChannelBytes(ch, bytes, target, ch === 1),
        requestIceRestart: ids => this.recoverPeerLinks(ids),
        recordWorldSequence: (seq) => this.hostMigration.recordWorldSequence(seq),
        getMigrationSnapshot: () => this.hostMigration.getSnapshot(),
        updateSnapshot: (patch) => this.updateSnapshot(patch),
        notifyMigrationEvent: (ev) => safeNotifyListeners(this.migrationEventListeners, (l) => l(ev)),
        onAuthorityTransition: (migSnap, isLocalActingHost, prevActingHostPeerId) => {
          this.handleAuthorityTransition(migSnap, isLocalActingHost, prevActingHostPeerId);
        },
        onHostCheckpointApplied: (cp, appliedMatchTick) => {
          this.stateSync.syncCheckpointAudio(cp, this.audioAuthority());
          if (!this.snapshot.isHost && cp.authorityEpoch > 0) {
            this.rememberVerifiedPassword(cp);
            this.resumeRoomId = undefined;
            this.markGuestJoinedByHost();
            this.syncLocalNatType();
          }
          safeNotifyListeners(this.checkpointListeners, (l) => l(cp, appliedMatchTick));
        },
        onStateDriftDetected: () => {
          this.requestStateSync();
        },
        onStateSyncRequested: (fromPeerId) => this.handleInboundStateSyncRequest(fromPeerId),
        onFormationUpdateRequested: (fromPeerId, msg) => this.handleInboundFormationUpdate(fromPeerId, msg),
        onDiagnostic: (kind, detail) => this.emitDiagnostic(kind, detail),
      }),
    });

    const engineSnap = this.engine.getSnapshot();
    this.snapshot = createInitialMultiplayerSnapshot(engineSnap.capabilities, this.hostMigration.getSnapshot());
    this.connection = new RoomConnection({
      identity: this.identity,
      now: this.nowFn,
      roomId: () => this.snapshot.roomId,
      authority: () => this.hostMigration.getSnapshot(),
      verified: (uid, peer) => this.hostMigration.knowsVoter(uid, peer),
      getCheckpoint: () => this.hostMigration.getLatestCheckpoint(),
      writable: () => this.snapshot.isHost && !this.hostMigration.isMutationFrozen(),
      block: reason => this.hostMigration.setBlocked(reason),
      publish: message => this.webrtcTransport?.sendRoomControl(JSON.stringify(message)),
    });
    this.departures = new RoomDeparture({
      identity: this.identity,
      now: this.nowFn,
      room: () => {
        const roomId = this.snapshot.roomId;
        const { actingHostPeerId, actingHostPublicId, authorityEpoch } = this.hostMigration.getSnapshot();
        if (!roomId || !actingHostPeerId || !actingHostPublicId || !this.joinConfirmedByHost) return null;
        return {
          roomId, authorityEpoch, hostPeerId: actingHostPeerId, hostPublicId: actingHostPublicId,
          selfPeerId: this.getSelfPeerId(), members: this.snapshot.members,
        };
      },
      send: (target, message, fallback) => {
        if (fallback && message.type === 'member_departure') this.hostMigration.retryDepartureTransfer();
        this.sendRawChannelBytes(3, encodeMigrationFrame(message), target);
        if (fallback || (message.type === 'departure_ack' && !this.isDirectConnectedPeer(target))) {
          this.webrtcTransport?.sendRoomControl(JSON.stringify(message), target);
        }
      },
      onDeparture: member => {
        const current = this.hostMigration.knowsVoter(member.publicPlayerId, member.peerId);
        if (!this.hostMigration.forgetVerifiedMember(member.peerId, member.publicPlayerId)) return;
        if (current) this.presence.cancel(member.publicPlayerId);
        if (!current) {
          this.commitAndBroadcastHostState();
          return;
        }
        if (this.interruptedSeats.get(member.robotId)?.publicPlayerId === member.publicPlayerId) {
          this.interruptedSeats.delete(member.robotId);
        }
        this.evictStalePeerInternal(member.peerId, true, 'departure');
      },
    });

    this.unsubscribers.push(
      this.identity.subscribe((id) => {
        const ownerKey = this.resumeBinding?.publicKeyB64 ?? this.pendingPassword?.publicKeyB64;
        if (ownerKey && ownerKey !== id?.publicKeyB64) void this.leaveRoom();
      }),
      this.engine.subscribe((snap) => {
        this.recomputeSeatEligibility(snap.capabilities);
      }),
      this.relays.subscribe(() => {
        const nextSig = this.computeRelaySignature();
        if (nextSig !== this.relayUrlSignature) {
          this.relayUrlSignature = nextSig;
          this.webrtcTransport?.setNostrRelays(resolveCombinedRelays(this.roomRelayHints, this.relays).nostrRelayUrls);
          void this.restartWebRtcLobbyDirectoryIfActive();
        }
      }),
    );
  }

  getSnapshot(): MultiplayerSnapshot {
    const view = cloneMultiplayerSnapshot(this.snapshot);
    // Keep the internal role for recovery handshakes, but never advertise a frozen host as writable.
    if (view.isHost && (!this.hostMigration.isLocalActingHost() || this.hostMigration.isMutationFrozen())) view.isHost = false;
    return view;
  }
  getRemoteRobotSyncAdapter(): RemoteRobotSyncAdapter { return this.remoteSync; }
  getHostMigrationController(): HostMigrationController { return this.hostMigration; }
  getHostMigrationSnapshot(): HostMigrationSnapshot { return this.hostMigration.getSnapshot(); }
  getRoomAudioAnchor(): RoomAudioAnchor | null { return this.stateSync.audioClock.current; }

  private audioAuthority(): string {
    const host = this.hostMigration.getSnapshot();
    return host.authorityEpoch + '/' + host.actingHostPeerId;
  }

  private sampleHostClock(peerId: string, sentMs: number): void {
    const direct = this.webrtcTransport?.getPeerDiagnosis?.(peerId)?.rttMs;
    const rtt = direct !== undefined && direct >= 0 ? direct
      : this.snapshot.members.find((m) => m.peerId === peerId)?.rttMs ?? 0;
    this.stateSync.audioClock.sampleHost(this.audioAuthority(), sentMs, rtt);
  }
  getMemberPathBadges(): MemberPathBadgeSummary[] { return this.snapshot.members.map((m) => diagnoseMemberConnectionPath(m)); }
  getActiveIdentity(): LocalIdentityRecord | null { return this.identity.getIdentity(); }
  getOwnerResumeSnapshot(roomId: string, playerId: string) {
    const room = this.snapshot;
    if (room.roomId !== roomId || room.status !== 'connected' || !room.isHost ||
        room.hostMigration.originalHostPublicId !== playerId || !this.hasVerifiedLocalMember()) return null;
    return {
      ...this.getAuthorityFence(),
      wasSoloOwner: this.hostMigration.isSoloOwner(),
      allowJoin: room.allowJoin, publicVisible: room.publicVisible, rules: { ...room.rules },
      startingFormations: this.stateSync.getStartingFormationsCopy(),
      slotVehicles: this.stateSync.getSeatVehicles(),
    };
  }

  /** A peer observed even briefly rules out recreation, including a still-negotiating ICE session. */
  pollOwnerResumeProbe(): 'waiting' | 'empty' | 'answered' {
    const diag = this.getSignalingDiagnostics();
    if (this.resumeSawPeer || this.activePeerIds.size || diag?.discoveredPeers || diag?.failedIcePeers || diag?.peers.length) {
      this.resumeSawPeer = true;
      return 'answered';
    }
    if (this.signalingUnavailable || (diag && !diag.readyBrokers && !diag.connectedNostrRelays)) return 'waiting';
    if (!this.resumeSignalReady) {
      // A slow broker may have consumed much of the join watchdog. Give the owner
      // one full probe window without repeatedly extending the watchdog on retries.
      this.resumeSignalReady = true;
      this.joinStartedAtMs = this.nowFn();
      // A speculative announcement before SUBACK can lose a fast peer's reply.
      // Send one probe while subscribed, even if the regular presence interval is longer.
      this.webrtcTransport?.reannouncePresence();
    }
    return 'empty';
  }
  getOverlayTopologySnapshot(): TopologyGraphSnapshot | null { return this.overlayRelay?.getTopologySnapshot() ?? null; }
  getOverlayForwardStats(): Readonly<RouterForwardStats> | null { return this.overlayRelay?.getForwardStats() ?? null; }
  getSignalingDiagnostics(): DirectMqttSignalingDiagnostics | null { return this.webrtcTransport?.getSignalingDiagnostics() ?? null; }

  getPeerDiagnosticMeta(peerId: string): { degraded: boolean; silenceMs: number | null } {
    const last = this.lastPeerActivityMs.get(peerId);
    return {
      degraded: this.overlayRelay?.isDegradedDirectPeer(peerId) ?? false,
      silenceMs: last !== undefined ? Math.max(0, Math.round(this.nowFn() - last)) : null,
    };
  }

  getSelfPeerId(): string {
    return this.localPeerId || this.webrtcTransport?.selfId || this.bcTransport?.selfId || this.identity.getIdentity()?.publicPlayerId || 'local';
  }

  getConnectedPeerIds(): string[] {
    if (this.password) {
      return this.snapshot.members.filter((m) => m.isVerifiedIdentity && m.isOnline && this.activePeerIds.has(m.peerId))
        .map((m) => m.peerId);
    }
    return Array.from(this.activePeerIds);
  }

  /**
   * Triggers transport-level ICE restart / online recovery hooks for self-healing after network blips.
   */
  triggerTransportSelfHeal(): string[] {
    const restarted = this.webrtcTransport?.triggerSelfHeal() ?? [];
    if (this.isInActiveRoom() && !this.snapshot.isHost) {
      this.requestStateSync();
    }
    return restarted;
  }

  /** A manual action is the only way for a replaced session to reclaim the seat. */
  async retryRoomConnection(): Promise<void> {
    if (this.reclaiming) return this.reclaiming;
    const retry = this.replacedRoom;
    if (!retry || this.snapshot.status === 'joining') {
      this.triggerTransportSelfHeal();
      return;
    }
    if (this.identity.getIdentity()?.publicPlayerId !== retry.publicId) {
      await this.leaveRoom();
      throw new Error('PLAYER_IDENTITY_REQUIRED');
    }
    const op = this.joinRoomByCode(retry.code, retry.options).then(() => undefined).finally(() => {
      if (this.reclaiming === op) this.reclaiming = undefined;
    });
    this.reclaiming = op;
    return op;
  }

  /**
   * Host-only zombie member watchdog: evicts peers silent for `>= memberTimeoutMs`,
   * frees their robot seats so other players can claim them, and allows the same `publicPlayerId`
   * to rejoin cleanly without false `DUPLICATE_IDENTITY` lockout.
   */
  sweepStalePeers(nowMs = this.nowFn()): string[] {
    if (!this.snapshot.isHost || !this.isInActiveRoom()) return [];
    const frozen = this.hostMigration.isMutationFrozen();
    const selfId = this.getSelfPeerId();
    const stalePeerIds: string[] = [];
    for (const m of this.snapshot.members) {
      if (!m.peerId || m.peerId === selfId || m.isOwner) continue;
      // A frozen host cannot commit or broadcast evictions; keep verified voters intact so
      // an open channel waking up after a brief stall can immediately renew the lease.
      if (frozen && m.isVerifiedIdentity) continue;
      const lastSeen = this.lastPeerActivityMs.get(m.peerId);
      if (lastSeen !== undefined && nowMs - lastSeen >= this.memberTimeoutMs) {
        stalePeerIds.push(m.peerId);
      }
    }
    if (stalePeerIds.length === 0) return [];
    for (const pid of stalePeerIds) {
      this.evictStalePeerInternal(pid, false);
    }
    this.commitAndBroadcastHostState();
    this.syncHostedLobbyBeacon();
    return stalePeerIds;
  }

  /**
   * Deterministic self-healing tick (also driven automatically by interval timers when enabled):
   * - Advances overlay LSA maintenance & dead-neighbor sweep
   * - Host: evicts stale zombie peers & emits anti-entropy `RoomMeta` + `host_checkpoint` + `host_heartbeat`
   * - Guest: runs host watchdog, broadcasts liveness gossip, retries dropped handshakes, and syncs drifted state.
   */
  tickSelfHealing(nowMs = this.nowFn()): void {
    if (!this.isInActiveRoom() || !this.hasActiveRoomTransport()) return;
    this.refreshTurnIfDue(nowMs);
    this.overlayRelay?.tickMaintenance(nowMs, true);
    this.tickConnection();
    this.hostMigration.checkWatchdog();
    this.syncConnectionNotice();

    if (this.snapshot.isHost) {
      this.sweepStalePeers(nowMs);
      if (!this.hostMigration.isMutationFrozen()) {
        this.hostMigration.broadcastHostHeartbeat();
        const meta = this.stateSync.buildCurrentRoomMeta(this.snapshot);
        this.sendEnvelope({ roomMeta: meta });
        this.hostMigration.broadcastCheckpoint();
      }
      return;
    }

    this.hostMigration.broadcastReachabilityGossip();
    this.retrySeatOnRouteChange(nowMs);
    this.retryIncompleteHandshakeIfNeeded(nowMs);
    this.checkJoinWatchdog(nowMs);
  }

  /**
   * Evaluates whether a joining guest has timed out waiting for Host handshake and
   * surfaces an exact actionable diagnostic code without kicking the user out of the room.
   */
  checkJoinWatchdog(nowMs = this.nowFn()): string | null {
    if (
      this.snapshot.isHost ||
      this.joinConfirmedByHost ||
      !this.isInActiveRoom() ||
      this.snapshot.transportKind !== 'webrtc' ||
      this.joinStartedAtMs <= 0 ||
      this.isPermanentJoinRejectionError(this.snapshot.lastError)
    ) {
      return null;
    }
    if (this.snapshot.status !== 'joining') return null;
    if (nowMs - this.joinStartedAtMs < this.joinTimeoutMs) return null;

    // Keep an empty room lookup short, but leave time for direct + relay + recovery
    // once a peer was discovered. Late arrivals cannot indefinitely extend this join.
    const peers = this.getSignalingDiagnostics()?.peers ?? [];
    if (this.iceJoinBudgetMs && peers.length > 0) {
      const firstPeerMs = Math.max(this.joinStartedAtMs, Math.min(...peers.map((p) => p.createdAtMs)));
      const startedMs = Math.min(firstPeerMs, this.joinStartedAtMs + this.joinTimeoutMs);
      if (nowMs - startedMs < this.iceJoinBudgetMs) return null;
    }

    const reason = this.diagnoseJoinTimeoutReason();
    this.clearJoinWatchdog();
    this.updateSnapshot({ status: 'error', lastError: reason });
    return reason;
  }

  /**
   * Retries an incomplete or timed-out guest join without leaving the room:
   * clears join timeout error, re-arms the join watchdog, recycles signaling brokers,
   * re-announces presence, and re-sends HelloReq to any connected peer.
   */
  retryJoinConnection(): boolean {
    if (this.snapshot.isHost || !this.isInActiveRoom() || this.snapshot.transportKind !== 'webrtc') {
      return false;
    }
    this.joinConfirmedByHost = false;
    this.joinStartedAtMs = this.nowFn();
    this.lastHandshakeRetryMs = 0;
    this.updateSnapshot({ status: 'joining', lastError: null });
    this.armJoinWatchdog();
    this.webrtcTransport?.reannouncePresence();
    this.webrtcTransport?.triggerSelfHeal();
    this.retryIncompleteHandshakeIfNeeded(this.nowFn());
    return true;
  }

  getAuthorityFence(): RoomAuthorityFence {
    return this.stateSync.getAuthorityFence();
  }

  getAcceptedMatchTick(): MatchTickMsg | null {
    return this.stateSync.getAcceptedMatchTick();
  }

  lastShotSequence(joinSeq: number): number {
    return this.stateSync.membership.lastShotSequence(joinSeq);
  }

  recordRoomShot(joinSeq: number | undefined, shotId: number): void {
    this.stateSync.membership.recordShot(joinSeq, shotId);
  }

  getArenaEpoch(): number {
    return this.stateSync.getAuthorityFence().arenaEpoch;
  }

  syncArenaEpoch(minEpoch: number): number {
    if (this.hostMigration.isMutationFrozen()) return this.getArenaEpoch();
    const next = this.stateSync.syncArenaEpoch(minEpoch);
    if (next !== this.snapshot.arenaEpoch) {
      this.updateSnapshot({ arenaEpoch: next });
    }
    return next;
  }

  bumpArenaEpoch(minEpoch?: number): number {
    if (this.hostMigration.isMutationFrozen()) return this.getArenaEpoch();
    const next = this.stateSync.bumpArenaEpoch(minEpoch);
    if (next !== this.snapshot.arenaEpoch) {
      this.updateSnapshot({ arenaEpoch: next });
    }
    return next;
  }

  requestStateSync(): boolean {
    if (!this.isInActiveRoom() || this.snapshot.isHost) return false;
    const now = this.nowFn();
    if (now - this.lastStateSyncReqMs < 200) return false;
    this.lastStateSyncReqMs = now;
    const fence = this.stateSync.getAuthorityFence();
    return this.hostMigration.sendStateSyncRequest(fence.metaRevision, fence.arenaEpoch);
  }

  subscribe(l: (snap: MultiplayerSnapshot) => void): () => void { this.stateListeners.add(l); return () => this.stateListeners.delete(l); }
  onEnvelope(l: (peerId: string, channel: DataChannelIndex, envelope: DecodedNetEnvelope) => void): () => void { this.envelopeListeners.add(l); return () => this.envelopeListeners.delete(l); }
  onWorldFrame(l: (frame: WorldFrameMsg, robots: NormalizedRemoteRobotPose[], source: RemoteSyncSource, peerId: string) => void): () => void { this.worldFrameListeners.add(l); return () => this.worldFrameListeners.delete(l); }
  onMatchTick(l: (tick: MatchTickMsg, peerId: string) => void): () => void { this.matchTickListeners.add(l); return () => this.matchTickListeners.delete(l); }
  onAuthoritativeCheckpoint(l: (checkpoint: AuthoritativeRoomCheckpoint, appliedMatchTick?: MatchTickMsg) => void): () => void { this.checkpointListeners.add(l); return () => this.checkpointListeners.delete(l); }
  onParticipantPresence(listener: (event: ParticipantNotice) => void): () => void {
    this.presenceListeners.add(listener);
    return () => this.presenceListeners.delete(listener);
  }

  onHostMigrationEvent(l: (event: HostMigrationEvent) => void): () => void { this.migrationEventListeners.add(l); return () => this.migrationEventListeners.delete(l); }

  onDiagnosticEvent(l: (event: { kind: string; detail: Record<string, unknown> }) => void): () => void {
    this.diagnosticListeners.add(l);
    return () => this.diagnosticListeners.delete(l);
  }

  private emitDiagnostic(kind: string, detail: Record<string, unknown>): void {
    if (this.diagnosticListeners.size === 0) return;
    let enriched = detail;
    if (kind === 'quorum.lost' || kind === 'quorum.recovered') {
      const now = this.nowFn();
      let maxSilenceMs = -1;
      for (const peerId of this.activePeerIds) {
        const last = this.lastPeerActivityMs.get(peerId);
        if (last !== undefined) maxSilenceMs = Math.max(maxSilenceMs, Math.round(now - last));
      }
      const sig = this.getSignalingDiagnostics();
      enriched = {
        ...detail,
        localNat: this.localNatType(),
        activePeers: this.activePeerIds.size,
        ...(maxSilenceMs >= 0 ? { maxSilenceMs } : {}),
        ...(sig ? {
          readyBrokers: sig.readyBrokers,
          nostrRelays: sig.connectedNostrRelays ?? 0,
          peerStates: sig.peers.map((p) => ({
            peerId: p.peerId,
            chOpen: p.channels.filter((c) => c === 'open').length,
            remoteNat: p.remoteNatType,
            relayOnly: p.relayOnly,
            ice: p.iceConnectionState,
            conn: p.connectionState,
            degraded: this.overlayRelay?.isDegradedDirectPeer(p.peerId) ?? false,
          })),
        } : {}),
      };
    }
    safeNotifyListeners(this.diagnosticListeners, (l) => l({ kind, detail: enriched }));
  }

  async refreshDiscovery(): Promise<void> {
    await this.startLobbyDiscovery();
    if (!this.snapshot.directory.length) await this.lobbyDirectory?.waitForInitialScan();
  }

  async startLobbyDiscovery(): Promise<void> {
    this.lobbyDiscoveryActive = true;
    this.rebuildDirectory();
    await Promise.all([this.ensureBcLobbyDirectory(), this.ensureWebRtcLobbyDirectory()]);
  }

  async stopLobbyDiscovery(): Promise<void> {
    this.lobbyDiscoveryActive = false;
    const mqtt = this.lobbyDirectory;
    const bc = this.bcLobbyDirectory;
    this.lobbyDirectory = null;
    this.bcLobbyDirectory = null;
    await Promise.all([mqtt?.stop(), bc?.stop()]);
    this.webrtcRooms = [];
    this.bcRooms = [];
    this.rebuildDirectory();
  }

  async hostRoom(options: HostRoomOptions): Promise<MultiplayerSnapshot> {
    const id = this.requireIdentity();
    const roomCode = options.roomCode ?? generateRoomCode();
    const roomId = options.roomId ?? `room_${roomCode}_${Date.now().toString(36)}`;
    // Promote the live probe in place. This preserves the signaling subscriptions, peer ID,
    // and the exact password binding while eliminating a second TURN lookup and discovery gap.
    const probe = this.resumeRoomId === roomId && this.snapshot.roomCode === roomCode &&
      this.snapshot.status === 'joining' ? this.snapshot.activeIceConfig : null;
    const opEpoch = probe ? this.roomOpEpoch : ++this.roomOpEpoch;
    if (probe) {
      if (this.pollOwnerResumeProbe() !== 'empty') throw new Error('ROOM_PROBE_NOT_EMPTY');
      if (this.snapshot.hasPassword && (!this.password || this.pendingPassword?.publicKeyB64 !== id.publicKeyB64)) {
        throw new Error('JOIN_REJECTED_WRONG_PASSWORD');
      }
      options = { ...options, password: this.pendingPassword?.value };
      this.pendingPassword = undefined;
      this.resumeRoomId = undefined;
      this.clearJoinWatchdog();
    } else {
      await this.leaveRoomInternal(opEpoch);
      if (opEpoch !== this.roomOpEpoch) return this.getSnapshot();
    }
    const rules: LobbyRules = { ...getDefaultLobbyRulesForMode(options.arenaId, true), ...options.rules };
    const format = options.format ?? arenaIdToFormat(options.arenaId);
    const maxMembers = options.maxMembers ?? arenaIdToMaxMembers(options.arenaId);
    const allowJoin = options.allowJoin !== false;
    const publicVisible = allowJoin && options.broadcastInLobby !== false;
    const [iceConfig, password] = probe ? [probe, this.password] as const : await Promise.all([
      this.turn.resolve({ peerId: id.publicPlayerId }),
      options.password ? RoomPassword.create(roomCode, options.password) : undefined,
    ]);
    if (opEpoch !== this.roomOpEpoch) return this.getSnapshot();

    if (this.identity.getIdentity()?.publicKeyB64 !== id.publicKeyB64) throw new Error('PLAYER_IDENTITY_REQUIRED');
    this.password = password;
    this.joinConfirmedByHost = true;
    const caps = this.engine.getCapabilities();
    const seatEligibility = evaluateSeatEligibility(rules, caps);
    const hostMember = createHostMember(id, seatEligibility, caps.localEngineConnected, {
      role: options.role,
      robotId: options.robotId === undefined || isRobotSeatAvailableInArena(options.arenaId, options.robotId, rules)
        ? options.robotId : 0,
      profileId: options.profileId,
    });
    hostMember.natType = this.localNatType();

    const hostedRobotParameters = this.stateSync.initForHostedRoom(options.robotParameters, {
      arenaId: options.arenaId,
      slotVehicles: options.slotVehicles,
      venueId: options.venueId,
      format,
      startingFormations: options.startingFormations,
      authorityEpoch: options.authorityEpoch, metaRevision: options.metaRevision, arenaEpoch: options.arenaEpoch,
    });
    this.updateSnapshot(
      buildHostedSnapshotPatch({
        fence: this.getAuthorityFence(),
        roomId, roomCode, format, maxMembers, allowJoin, publicVisible, rules, seatEligibility, hostMember, iceConfig,
        robotParameters: hostedRobotParameters,
        startingFormations: this.stateSync.getStartingFormationsCopy(),
        options,
      }),
    );
    this.stateSync.setLatestRoomMetaFromSnapshot(this.snapshot);
    this.hostMigration.startAsOriginalHost({
      roomId, roomCode, selfPeerId: 'host', selfPublicId: id.publicPlayerId,
      authorityEpoch: this.getAuthorityFence().authorityEpoch,
    });

    const realSelfPeerId = probe ? this.getSelfPeerId() :
      await this.connectRoomTransports(roomCode, options.password, iceConfig.iceServers, options.customRelays, id, opEpoch);
    if (opEpoch !== this.roomOpEpoch) return this.getSnapshot();
    this.applySelfPeerId(realSelfPeerId);
    this.stateSync.setLatestRoomMetaFromSnapshot(this.snapshot);
    if (options.password && this.identity.getIdentity()?.publicKeyB64 === id.publicKeyB64) {
      this.resumeBinding = { roomCode, roomId, publicKeyB64: id.publicKeyB64 };
      await this.passwordVault.save(this.resumeBinding, options.password);
      if (opEpoch !== this.roomOpEpoch) return this.getSnapshot();
    }

    if (publicVisible) {
      await this.ensureBcLobbyDirectory();
      if (opEpoch !== this.roomOpEpoch) return this.getSnapshot();
      const hostedEntry = this.buildCurrentHostedLobbyEntry();
      this.bcLobbyDirectory?.setHostedRoom(hostedEntry);
      await this.ensureWebRtcLobbyDirectory();
      if (opEpoch !== this.roomOpEpoch) return this.getSnapshot();
      this.lobbyDirectory?.setHostedRoom(hostedEntry);
    }

    this.startAntiEntropyLoop();

    this.updateSnapshot({ status: 'connected', hostMigration: this.hostMigration.getSnapshot() });
    return this.getSnapshot();
  }

  async joinRoomByCode(codeOrShareCode: string, options: JoinRoomOptions = {}): Promise<MultiplayerSnapshot> {
    const id = this.requireIdentity();
    const parsed = parseRoomShareCode(codeOrShareCode);
    if (!parsed) throw new Error(`Invalid room code or share code: "${codeOrShareCode}"`);
    const binding = options.resumeRoomId && options.initialRoomMeta?.hasPassword
      ? { roomId: options.resumeRoomId, roomCode: parsed.roomCode, publicKeyB64: id.publicKeyB64 } : undefined;
    const opEpoch = ++this.roomOpEpoch;
    await this.leaveRoomInternal(opEpoch, undefined, binding, options.explicitReclaim);
    if (opEpoch !== this.roomOpEpoch) return this.getSnapshot();

    const supplied = options.password || (binding ? await this.passwordVault.read(binding) : undefined);
    if (opEpoch !== this.roomOpEpoch) return this.getSnapshot();
    if (!supplied && options.initialRoomMeta?.hasPassword) throw new Error('JOIN_REJECTED_WRONG_PASSWORD');
    const [iceConfig, password] = await Promise.all([
      this.turn.resolve({ peerId: id.publicPlayerId }),
      supplied ? RoomPassword.create(parsed.roomCode, supplied) : undefined,
    ]);
    if (opEpoch !== this.roomOpEpoch) return this.getSnapshot();
    if (this.identity.getIdentity()?.publicKeyB64 !== id.publicKeyB64) throw new Error('PLAYER_IDENTITY_REQUIRED');
    this.password = password;
    this.resumeBinding = binding;
    this.pendingPassword = supplied ? { publicKeyB64: id.publicKeyB64, value: supplied } : undefined;
    const initialRules = options.initialRoomMeta?.rules;
    this.resumeRoomId = options.resumeRoomId;
    this.joinAttempt = !options.resumeRoomId || options.explicitReclaim
      ? { joinIntent: JoinIntent.EXPLICIT }
      : options.previousPeerId ? { joinIntent: JoinIntent.RELOAD, previousPeerId: options.previousPeerId } : undefined;
    const initialEligibility = initialRules ? evaluateSeatEligibility(initialRules, this.engine.getCapabilities()) : undefined;
    this.stateSync.initForMemberRoom({
      arenaId: options.initialRoomMeta?.arenaId,
      venueId: options.initialRoomMeta?.venueId,
      format: options.initialRoomMeta?.format,
    });
    this.updateSnapshot(
      buildJoinWebRtcSnapshotPatch(parsed, iceConfig, {
        ...options.initialRoomMeta,
        hasPassword: Boolean(supplied),
        seatEligibility: initialEligibility,
      }),
    );
    this.startMemberMigration(parsed.roomCode, id.publicPlayerId);

    this.joinConfirmedByHost = false;
    this.joinStartedAtMs = this.nowFn();
    const realSelfPeerId = await this.connectRoomTransports(
      parsed.roomCode, supplied ?? undefined, iceConfig.iceServers,
      { mqtt: parsed.customMqttRelays, nostr: parsed.customNostrRelays }, id, opEpoch,
    );
    if (opEpoch !== this.roomOpEpoch) return this.getSnapshot();
    this.applySelfPeerId(realSelfPeerId);
    this.startAntiEntropyLoop();

    const nextStatus =
      this.snapshot.status === 'error'
        ? 'error'
        : this.joinConfirmedByHost
          ? 'connected'
          : 'joining';
    this.updateSnapshot({
      status: nextStatus,
      hostMigration: this.hostMigration.getSnapshot(),
    });
    if (nextStatus === 'joining') {
      this.armJoinWatchdog();
    }
    return this.getSnapshot();
  }

  async joinDirectoryRoom(entry: RoomDirectoryEntry, options: JoinRoomOptions = {}): Promise<MultiplayerSnapshot> {
    this.requireIdentity();
    const nextRules: LobbyRules = { ...this.snapshot.rules, allowDirectControl: entry.allowDirectControl };

    return this.joinRoomByCode(entry.roomCode, {
      ...options,
      initialRoomMeta: {
        roomName: entry.roomName,
        arenaId: entry.arenaId,
        venueId: entry.venueId,
        format: entry.format,
        hasPassword: entry.hasPassword,
        rules: nextRules,
      },
    });
  }

  applyLobbyRules(rules: Partial<LobbyRules>): SeatEligibility {
    if (this.hostMigration.isMutationFrozen()) return this.snapshot.seatEligibility;
    const merged: LobbyRules = { ...this.snapshot.rules, ...rules };
    if (this.isInActiveRoom() && !this.snapshot.isHost) {
      // STRICT HOST-ONLY MUTATION: non-host Admins dispatch UpdateConfig over Ch3 without local mutation!
      if (this.isSelfAdmin()) {
        this.sendUpdateConfigToHost({ rules: merged });
      }
      return this.snapshot.seatEligibility;
    }

    const eligibility = evaluateSeatEligibility(merged, this.engine.getCapabilities());
    let members = applyDirectControlRuleToMembers(
      this.snapshot.members, merged.allowDirectControl, this.identity.getIdentity()?.publicPlayerId, this.snapshot.isHost,
    );
    if (merged.allowManualSentryControl === false) {
      members = members.map((m) => {
        if (m.role === 0 && m.robotId > 0 && !isRobotSeatAvailableInArena(this.snapshot.arenaId, m.robotId, merged)) {
          this.remoteSync.removeRobot(m.robotId);
          return { ...m, role: 1, robotId: 0, isReady: false };
        }
        return m;
      });
    }
    const robotParameters = this.stateSync.resolveEffectiveRobotParameters(this.snapshot.isHost, merged.followHostRobotParams);
    this.updateSnapshot({ rules: merged, seatEligibility: eligibility, members, robotParameters });
    if (this.snapshot.isHost && this.isInActiveRoom()) {
      this.commitAndBroadcastHostState();
      this.syncHostedLobbyBeacon();
    }
    return eligibility;
  }

  setRoomAccess(patch: { allowJoin?: boolean; publicVisible?: boolean }): { allowJoin: boolean; publicVisible: boolean } {
    if (this.hostMigration.isMutationFrozen()) return { allowJoin: this.snapshot.allowJoin, publicVisible: this.snapshot.publicVisible };
    if (this.isInActiveRoom() && !this.snapshot.isHost) {
      return { allowJoin: this.snapshot.allowJoin, publicVisible: this.snapshot.publicVisible };
    }
    const nextAllowJoin = patch.allowJoin ?? this.snapshot.allowJoin;
    // Toggling `allowJoin` off cascades `publicVisible` off and preserves all existing online members.
    const nextPublicVisible = nextAllowJoin ? (patch.publicVisible ?? this.snapshot.publicVisible) : false;
    const allowJoinChanged = patch.allowJoin !== undefined && nextAllowJoin !== this.snapshot.allowJoin;
    if (this.snapshot.isHost && this.isInActiveRoom()) {
      this.applyAuthoritativeHostConfigUpdate({
        allowJoin: nextAllowJoin,
        publicVisible: nextPublicVisible,
        ...(allowJoinChanged ? { rules: getDefaultLobbyRulesForMode(this.snapshot.arenaId, true) } : {}),
      });
    } else {
      const nextRules = allowJoinChanged
        ? getDefaultLobbyRulesForMode(this.snapshot.arenaId, false)
        : this.snapshot.rules;
      this.updateSnapshot({
        allowJoin: nextAllowJoin,
        publicVisible: nextPublicVisible,
        ...(allowJoinChanged
          ? {
              rules: nextRules,
              seatEligibility: evaluateSeatEligibility(nextRules, this.engine.getCapabilities()),
            }
          : {}),
      });
    }
    return { allowJoin: nextAllowJoin, publicVisible: nextPublicVisible };
  }

  updateArena(arenaId: ArenaId, venueId?: VenueId, rulesOverride?: Partial<LobbyRules>): boolean {
    if (this.hostMigration.isMutationFrozen()) return false;
    const arenaChanged = arenaId !== this.snapshot.arenaId;

    if (this.isInActiveRoom() && !this.snapshot.isHost) {
      // STRICT HOST-ONLY MUTATION: non-host Admins send UpdateConfig over Ch3 to Acting Host!
      if (!this.isSelfAdmin()) return false;
      const baseRules = arenaChanged ? getDefaultLobbyRulesForMode(arenaId, true) : this.snapshot.rules;
      const mergedRules = rulesOverride
        ? { ...baseRules, ...rulesOverride }
        : arenaChanged
          ? baseRules
          : undefined;
      return this.sendUpdateConfigToHost({
        mapId: arenaIdToWireMapId(arenaId),
        ...(mergedRules ? { rules: mergedRules } : {}),
      });
    }

    if (!this.isInActiveRoom()) {
      const format = arenaIdToFormat(arenaId);
      const maxMembers = arenaIdToMaxMembers(arenaId);
      const baseRules = arenaChanged ? getDefaultLobbyRulesForMode(arenaId, false) : this.snapshot.rules;
      const nextRules = rulesOverride ? { ...baseRules, ...rulesOverride } : baseRules;
      this.updateSnapshot({
        arenaId,
        ...(venueId ? { venueId } : {}),
        format,
        maxMembers,
        rules: nextRules,
        seatEligibility: evaluateSeatEligibility(nextRules, this.engine.getCapabilities()),
      });
      return false;
    }

    const baseRules = arenaChanged ? getDefaultLobbyRulesForMode(arenaId, true) : this.snapshot.rules;
    const nextRules = rulesOverride
      ? { ...baseRules, ...rulesOverride }
      : arenaChanged
        ? baseRules
        : undefined;
    return this.applyAuthoritativeHostConfigUpdate({
      arenaId,
      venueId,
      rules: nextRules,
    });
  }

  updateStartingFormations(
    formations: MatchStartingFormations,
    team?: 'red' | 'blue',
  ): boolean {
    if (this.hostMigration.isMutationFrozen()) return false;
    const sanitized = sanitizeStartingFormations(formations, this.snapshot.startingFormations);
    if (!this.isInActiveRoom()) {
      this.stateSync.roomStore.commitInboundState({ startingFormations: sanitized });
      this.updateSnapshot({ startingFormations: cloneStartingFormations(sanitized) });
      return true;
    }

    if (!this.snapshot.isHost) {
      // STRICT HOST-ONLY MUTATION: dispatch formation intent to Acting Host over Ch3!
      const self = this.findSelfMember();
      if (!self) return false;
      const canEditBoth = Boolean(self.isAdmin || self.isOwner || self.isActingHost);
      const selfTeam = self.role === 0 && self.robotId > 0 ? (self.robotId >= 100 ? 'blue' : 'red') : null;
      if (!canEditBoth) {
        if (!selfTeam) return false;
        if (team && team !== selfTeam) return false;
        return this.hostMigration.sendFormationUpdate(sanitized, selfTeam);
      }
      return this.hostMigration.sendFormationUpdate(sanitized, team);
    }

    const nextFormations = mergeTeamStartingFormations(
      this.snapshot.startingFormations,
      sanitized,
      team,
    );
    this.commitAndBroadcastHostState({ startingFormations: nextFormations });
    return true;
  }

  sendRefereeCommandIntent(action: string, targetId?: number, value?: number): boolean {
    if (this.hostMigration.isMutationFrozen()) return false;
    if (!this.isInActiveRoom() || this.snapshot.isHost) return false;
    if (!this.isSelfAdmin()) return false;
    const encoded = encodeRefereeCommandAction(action, targetId, value);
    if (!encoded) return false;
    const target = this.getActingHostTargetPeerId();
    return this.sendEnvelope({ refereeCmd: encoded }, target);
  }

  sendPlayerActionIntent(req: PlayerActionReqMsg): boolean {
    if (this.hostMigration.isMutationFrozen()) return false;
    if (!this.isInActiveRoom() || this.snapshot.isHost) return false;
    const target = this.getActingHostTargetPeerId();
    return this.sendEnvelope({ playerAction: req }, target);
  }

  sendPropOverrideIntent(prop: PropPoseStateMsg): boolean {
    if (this.hostMigration.isMutationFrozen()) return false;
    if (!this.isInActiveRoom()) return false;
    if (this.snapshot.isHost) {
      return this.publishAuthoritativePropOverride(prop);
    }
    if (!this.isSelfAdmin()) return false;
    const target = this.getActingHostTargetPeerId();
    return this.sendEnvelope({ propOverride: { state: prop, arenaEpoch: this.getArenaEpoch() } }, target);
  }

  setReady(ready: boolean): boolean {
    if (this.hostMigration.isMutationFrozen()) return false;
    if (!this.snapshot.roomId || this.snapshot.status === 'idle') return false;
    this.updateSnapshot({
      members: this.snapshot.members.map((m) => (this.isSelfMember(m) ? { ...m, isReady: ready } : m)),
    });
    if (this.snapshot.isHost) {
      this.broadcastHostRoomMetaAndCheckpoint();
      return true;
    }
    return this.sendRoomCommandToHost({ kind: RoomCommandKind.SET_READY, flag: ready });
  }

  getSeatProfile(robotId: number): string | undefined {
    if (!this.snapshot.roomId || !robotId) return undefined;
    const seated = this.snapshot.members.find((m) => m.isOnline && m.role === 0 && m.robotId === robotId);
    return seated?.profileId || this.stateSync.getSeatProfile(robotId);
  }

  selectSeat(robotId: number, role: number, _profileId?: string): { ok: boolean; reason?: string } {
    if (this.hostMigration.isMutationFrozen()) return { ok: false, reason: 'ROOM_QUORUM_LOST' };
    const isSpec = role !== 0 || robotId <= 0;
    const targetRole: 0 | 1 = isSpec ? 1 : 0;
    const targetRobotId = isSpec ? 0 : Math.floor(robotId);
    if (!isSpec && !isRobotSeatAvailableInArena(this.snapshot.arenaId, targetRobotId, this.snapshot.rules)) {
      return { ok: false, reason: '该席位暂未开放' };
    }
    const targetProfile = this.getSeatProfile(targetRobotId) ?? defaultSeatProfile(targetRobotId);

    if (targetRole === 0 && !this.snapshot.seatEligibility.canJoinCombatSeat) {
      return {
        ok: false,
        reason: this.snapshot.seatEligibility.guidanceMessage ?? 'DIRECT_CONTROL_DISABLED',
      };
    }

    if (!this.snapshot.roomId || this.snapshot.status === 'idle') {
      return { ok: true };
    }

    const selfMember = this.snapshot.members.find((m) => this.isSelfMember(m));
    const prevRobotId = selfMember?.robotId ?? 0;

    if (targetRole === 0) {
      const occupiedByOther = this.snapshot.members.some(
        (m) => !this.isSelfMember(m) && m.isOnline && m.role === 0 && m.robotId === targetRobotId,
      );
      if (occupiedByOther) {
        return { ok: false, reason: `席位 #${targetRobotId} 已被其他选手占用` };
      }
    }

    if (prevRobotId > 0 && prevRobotId !== targetRobotId) {
      this.remoteSync.removeRobot(prevRobotId);
    }

    const updatedMembers = this.snapshot.members.map((m) => {
      if (this.isSelfMember(m)) {
        return {
          ...m,
          role: targetRole,
          robotId: targetRobotId,
          profileId: targetRole === 0 ? targetProfile : m.profileId,
        };
      }
      // If an offline member still held this seat, clear its stale robotId assignment so no duplicate seat ownership exists.
      if (targetRole === 0 && targetRobotId > 0 && !m.isOnline && m.robotId === targetRobotId) {
        return { ...m, role: 1 as const, robotId: 0 };
      }
      return m;
    });
    this.updateSnapshot({ members: updatedMembers });

    if (this.snapshot.isHost) {
      this.remoteSync.pruneRobotsNotIn(this.collectOnlineSeatedRobotIds(updatedMembers));
      this.broadcastHostRoomMetaAndCheckpoint();
      return { ok: true };
    }

    const host = this.getActingHostTargetPeerId();
    const route = host && this.overlayRelay?.getTopologySnapshot().routes.get(host);
    this.pendingSeatRelay = host && route && route.hops > 1
      ? { host, nextHop: route.nextHopId, target: targetRobotId, expires: this.nowFn() + 3_000 }
      : undefined;
    this.sendRoomCommandToHost({
      kind: RoomCommandKind.SEAT_UPDATE,
      value: targetRobotId,
      flag: targetRole === 1,
    });
    return { ok: true };
  }

  selectVehicle(profileId: string, robotId?: number): boolean {
    if (this.hostMigration.isMutationFrozen()) return false;
    const cleanProfileId = typeof profileId === 'string' ? profileId.trim().slice(0, 64) : '';
    if (!cleanProfileId || !this.snapshot.roomId || this.snapshot.status === 'idle') return false;

    const selfMember = this.snapshot.members.find((m) => this.isSelfMember(m));
    const targetRobotId =
      typeof robotId === 'number' && Number.isInteger(robotId) && robotId > 0
        ? robotId
        : (selfMember?.robotId ?? 0);

    if (!selfMember?.isOnline || selfMember.role !== 0 || !targetRobotId || selfMember.robotId !== targetRobotId) return false;
    if (!this.snapshot.isHost && !this.sendRoomCommandToHost({
      kind: RoomCommandKind.SELECT_VEHICLE,
      value: targetRobotId,
      text: cleanProfileId,
    })) return false;
    this.updateSnapshot({
      members: this.snapshot.members.map((m) =>
        this.isSelfMember(m) ? { ...m, profileId: cleanProfileId } : m,
      ),
    });

    if (this.snapshot.isHost) this.broadcastHostRoomMetaAndCheckpoint();
    return true;
  }

  renameSelf(displayName: string): boolean {
    if (this.hostMigration.isMutationFrozen()) return false;
    const clean = displayName.trim().slice(0, 32);
    if (!clean || !this.snapshot.roomId || this.snapshot.status === 'idle') return false;
    this.updateSnapshot({
      members: this.snapshot.members.map((m) => (this.isSelfMember(m) ? { ...m, displayName: clean } : m)),
    });
    if (this.snapshot.isHost) {
      this.broadcastHostRoomMetaAndCheckpoint();
      this.syncHostedLobbyBeacon();
      return true;
    }
    return this.sendRoomCommandToHost({ kind: RoomCommandKind.RENAME_MEMBER, text: clean });
  }

  setMemberAdmin(peerId: string, isAdmin: boolean): boolean {
    if (this.hostMigration.isMutationFrozen()) return false;
    if (!peerId || !this.snapshot.roomId) return false;
    const selfId = this.getSelfPeerId();
    const target = this.snapshot.members.find((m) => m.peerId === peerId);
    if (!target || target.isOwner || target.peerId === selfId) return false;

    if (this.snapshot.isHost) {
      this.updateSnapshot({
        members: this.snapshot.members.map((m) => (m.peerId === peerId ? { ...m, isAdmin } : m)),
      });
      this.broadcastHostRoomMetaAndCheckpoint();
      return true;
    }
    return false;
  }

  revokeAllAdmins(): boolean {
    if (this.hostMigration.isMutationFrozen()) return false;
    if (!this.snapshot.isHost || !this.snapshot.roomId) return false;
    this.stateSync.membership.revokeAdmins();
    const selfId = this.getSelfPeerId();
    const actingPeerId = this.hostMigration.getSnapshot().actingHostPeerId;
    this.updateSnapshot({
      members: this.snapshot.members.map((m) =>
        m.isOwner || m.peerId === selfId || m.peerId === actingPeerId ? m : { ...m, isAdmin: false },
      ),
    });
    this.broadcastHostRoomMetaAndCheckpoint();
    return true;
  }

  transferHost(targetPeerId: string): boolean {
    if (this.hostMigration.isMutationFrozen()) return false;
    if (!this.snapshot.isHost || !targetPeerId || !this.snapshot.roomId) return false;
    const target = this.snapshot.members.find((m) => m.peerId === targetPeerId);
    if (!target || !this.activePeerIds.has(targetPeerId)) return false;
    return this.hostMigration.transferAuthorityToPeer(targetPeerId, target.publicPlayerId, target.displayName);
  }

  kickMember(peerId: string): boolean {
    if (this.hostMigration.isMutationFrozen()) return false;
    if (!peerId || !this.snapshot.roomId) return false;
    const selfId = this.getSelfPeerId();
    const selfPub = this.identity.getIdentity()?.publicPlayerId;
    if (peerId === selfId) return false;
    if (this.snapshot.isHost) {
      return this.kickPeer(peerId);
    }
    const selfMember = this.snapshot.members.find(
      (m) => m.peerId === selfId || (selfPub && m.publicPlayerId === selfPub),
    );
    const target = this.snapshot.members.find((m) => m.peerId === peerId);
    if (
      !selfMember?.isAdmin ||
      !target ||
      target.isOwner ||
      target.isOriginalOwner ||
      target.isActingHost ||
      target.isAdmin ||
      target.peerId === selfId ||
      (selfPub && target.publicPlayerId === selfPub)
    ) {
      return false;
    }
    return this.sendRoomCommandToHost({ kind: RoomCommandKind.KICK_MEMBER, targetPeerId: peerId });
  }

  kickPeer(peerId: string): boolean {
    if (this.hostMigration.isMutationFrozen()) return false;
    if (!this.snapshot.isHost || !peerId) return false;
    const selfId = this.getSelfPeerId();
    const selfPub = this.identity.getIdentity()?.publicPlayerId;
    const target = this.snapshot.members.find((m) => m.peerId === peerId);
    if (
      !target ||
      target.isOwner ||
      target.isOriginalOwner ||
      target.isActingHost ||
      target.peerId === selfId ||
      (selfPub && target.publicPlayerId === selfPub)
    ) {
      return false;
    }
    const code = target.role !== 0 ? MembershipEndCode.KICKED_SPECTATOR : MembershipEndCode.KICKED;
    if (target.publicPlayerId && target.isVerifiedIdentity) {
      this.stateSync.membership.kick(target.publicPlayerId);
    }
    this.presence.cancel(target.publicPlayerId);
    this.departures.remember(target);
    this.sendEnvelope({ membershipEnded: { code } }, peerId);
    this.peerAuth.handlePeerLeave(peerId);
    this.hostMigration.forgetVerifiedMember(peerId);
    this.roomTurn.forget(peerId);
    this.activePeerIds.delete(peerId);
    this.lastPeerActivityMs.delete(peerId);
    this.ch3ChunkReassembler.deletePeer(peerId);
    this.overlayRelay?.onDirectPeerLeave(peerId);
    if (target.robotId > 0) {
      this.remoteSync.removeRobot(target.robotId);
    }
    const remainingMembers = this.snapshot.members.filter((m) => m.peerId !== peerId);
    this.remoteSync.pruneRobotsNotIn(this.collectOnlineSeatedRobotIds(remainingMembers));
    this.updateSnapshot({ members: remainingMembers });
    if (this.isInActiveRoom()) {
      this.commitAndBroadcastHostState();
      this.syncHostedLobbyBeacon();
    }
    const webrtc = this.webrtcTransport as { disconnectPeer?: (id: string) => void } | null;
    if (webrtc?.disconnectPeer) {
      if (this.enableTimers) {
        const timer = setTimeout(() => {
          this.pendingDisconnectTimers.delete(timer);
          webrtc.disconnectPeer?.(peerId);
        }, 50);
        this.pendingDisconnectTimers.add(timer);
      } else {
        queueMicrotask(() => {
          webrtc.disconnectPeer?.(peerId);
        });
      }
    }
    return true;
  }

  updateRobotParameters(params: RobotParametersStateMsg): boolean {
    if (this.hostMigration.isMutationFrozen()) return false;
    if (this.isInActiveRoom() && !this.snapshot.isHost) {
      // STRICT HOST-ONLY MUTATION: non-host Admins dispatch UpdateConfig over Ch3!
      if (!this.snapshot.rules.followHostRobotParams) {
        this.stateSync.updateLocalRobotParameters(params, false);
        const effective = this.stateSync.resolveEffectiveRobotParameters(false, false);
        this.updateSnapshot({ robotParameters: effective });
      }
      if (this.isSelfAdmin()) {
        return this.sendUpdateConfigToHost({ robotParameters: params });
      }
      return false;
    }

    this.stateSync.updateLocalRobotParameters(params, this.snapshot.isHost || !this.isInActiveRoom());
    const effective = this.stateSync.resolveEffectiveRobotParameters(
      this.snapshot.isHost || !this.isInActiveRoom(),
      this.snapshot.rules.followHostRobotParams,
    );
    this.updateSnapshot({ robotParameters: effective });
    if (this.snapshot.isHost && this.isInActiveRoom()) {
      this.commitAndBroadcastHostState();
      return true;
    }
    return false;
  }

  sendLocalRobotPose(input: LocalRobotPoseInput): boolean {
    if (this.hostMigration.isMutationFrozen()) return false;
    if (this.isInActiveRoom()) {
      const self = this.findSelfMember();
      // A reclaiming tab still renders its old vehicle. Until admission, that
      // pose must not enter the live track or supersede the host's checkpoint.
      if (!this.joinConfirmedByHost || !self?.isVerifiedIdentity) return false;
      if (!self.isOnline || self.role !== 0 || self.robotId !== input.robotId) {
        // Local session seat is transitioning asynchronously (selectSeat already updated room.members):
        // never re-inject the vacated robotId into remoteSync or emit a stale ClientFrame for it.
        if (this.snapshot.isHost && this.hasActiveRoomTransport()) {
          return this.broadcastWorldFrame(input.includeJoints ?? true);
        }
        return false;
      }
    }
    const clientFrame = this.remoteSync.encodeLocalClientFrame(input);
    this.remoteSync.ingestClientFrame(clientFrame, this.nowFn(), 'webrtc', this.getSelfPeerId());
    if (this.hasActiveRoomTransport()) {
      if (this.snapshot.isHost) return this.broadcastWorldFrame(input.includeJoints ?? true);
      return this.sendEnvelope({ clientFrame }, this.hostMigration.getSnapshot().actingHostPeerId ?? undefined);
    }
    return false;
  }

  broadcastWorldFrame(includeJoints = true): boolean {
    if (this.hostMigration.isMutationFrozen()) return false;
    if (!this.snapshot.isHost || !this.hasActiveRoomTransport()) return false;
    if (this.snapshot.members.length > 0) {
      this.remoteSync.pruneRobotsNotIn(this.collectOnlineSeatedRobotIds());
    }
    return this.sendEnvelope({
      worldFrame: this.remoteSync.buildWorldFrameFromTracks({
        includeJoints,
        mapId: arenaIdToWireMapId(this.snapshot.arenaId),
      }),
    });
  }

  publishAuthoritativeMatchTick(tick: MatchTickMsg, resetAudio = false): boolean {
    if (this.hostMigration.isMutationFrozen()) return false;
    const fence = this.stateSync.getAuthorityFence();
    const stampedTick: MatchTickMsg = {
      ...tick,
      metaRevision: tick.metaRevision ?? (fence.metaRevision > 0 ? fence.metaRevision : undefined),
      resetSequence: Math.max(
        typeof tick.resetSequence === 'number' && Number.isSafeInteger(tick.resetSequence) ? tick.resetSequence : 0,
        fence.arenaEpoch,
      ),
    };
    if (this.snapshot.isHost && stampedTick.sequence !== undefined) {
      stampedTick.sequence = this.stateSync.nextHostTickSequence(stampedTick.sequence, stampedTick.resetSequence!);
    }
    const changedTrack = this.snapshot.isHost && this.stateSync.audioClock.publish(stampedTick, fence.authorityEpoch, this.audioCursorMs, resetAudio);
    // Increment the shared revision once per track change, never on clock samples.
    const change = changedTrack ? this.stateSync.commitHostMutation(this.snapshot) : null;
    if (change) stampedTick.metaRevision = change.fence.metaRevision;
    this.stateSync.recordMatchTickState(stampedTick, (seq) => this.hostMigration.recordWorldSequence(seq));
    if (change) {
      this.updateSnapshot({ metaRevision: change.fence.metaRevision });
      if (this.hasActiveRoomTransport()) {
        this.sendEnvelope({ roomMeta: change.meta });
        // Bundle the exact pause tick with its epoch on the reliable channel. A delayed or
        // missing Ch1 sample must not add a full tick to the frozen cursor.
        if (this.stateSync.audioClock.current?.paused) this.hostMigration.broadcastCheckpoint();
      }
    }
    if (stampedTick.resetSequence !== undefined && stampedTick.resetSequence > this.snapshot.arenaEpoch) {
      this.updateSnapshot({ arenaEpoch: stampedTick.resetSequence });
    }
    if (this.snapshot.isHost && this.hasActiveRoomTransport() && !this.hostMigration.isMutationFrozen()) {
      return this.sendEnvelope({ matchTick: stampedTick });
    }
    return false;
  }

  publishAuthoritativePropOverride(prop: PropPoseStateMsg): boolean {
    if (this.hostMigration.isMutationFrozen()) return false;
    this.stateSync.mergePropState(prop);
    this.updateSnapshot({ propStates: this.stateSync.getPropStatesCopy() });
    if (this.snapshot.isHost && this.hasActiveRoomTransport() && !this.hostMigration.isMutationFrozen()) {
      const ok = this.sendEnvelope({ propOverride: { state: prop, arenaEpoch: this.getArenaEpoch() } });
      this.hostMigration.broadcastCheckpoint();
      return ok;
    }
    return false;
  }

  syncAuthoritativePropStates(states: readonly PropPoseStateMsg[]): void {
    if (!this.snapshot.isHost || this.hostMigration.isMutationFrozen()) return;
    this.stateSync.setPropStates(states);
    this.updateSnapshot({ propStates: this.stateSync.getPropStatesCopy() });
  }

  requestOriginalHostReturn(): boolean { return this.hostMigration.requestOriginalHostReturn(); }

  private combatRecipients(senderPeerId: string): string[] {
    return this.getConnectedPeerIds().filter(id => id !== senderPeerId && this.isVerifiedOnline(id));
  }

  /** The immutable wire bytes can be reused across direct and overlay routes. */
  sendCombatRelay(senderPeerId: string, payload: { fireShot: FireShotMsg } | { hitReport: HitReportMsg }): void {
    if (this.hostMigration.isMutationFrozen() || !this.snapshot.isHost || !this.hasActiveRoomTransport()) return;
    const peers = this.combatRecipients(senderPeerId);
    if (!peers.length) return;
    const bytes = encodeEnvelope(payload);
    const channel = getChannelForEnvelope(getEnvelopePayloadKind(payload));
    for (const peer of peers) this.sendRawChannelBytes(channel, bytes, peer);
  }

  sendRestingBatch(batch: RestingShotsMsg, route?: { only: string } | { except: string }): boolean {
    if (this.hostMigration.isMutationFrozen() || !this.hasActiveRoomTransport()) return false;
    if (route && 'only' in route && !this.getConnectedPeerIds().includes(route.only)) return false;
    const peers = route && 'except' in route ? this.combatRecipients(route.except) : null;
    if (peers && (!this.snapshot.isHost || !peers.length)) return false;
    const channel = getChannelForEnvelope('restingShots');
    for (const bytes of encodeRestingShotBatches(batch)) {
      if (peers) {
        for (const peer of peers) this.sendRawChannelBytes(channel, bytes, peer);
      } else {
        this.sendRawChannelBytes(channel, bytes, route && 'only' in route ? route.only : undefined);
      }
    }
    return true;
  }

  sendEnvelope(payload: NetEnvelopePayload, targetPeerId?: string): boolean {
    if (this.hostMigration.isMutationFrozen()) return false;
    if (payload.restingShots) {
      return this.sendRestingBatch(payload.restingShots, targetPeerId ? { only: targetPeerId } : undefined);
    }
    const bytes = encodeEnvelope(payload);
    const channel = getChannelForEnvelope(getEnvelopePayloadKind(payload));
    if (this.hasActiveRoomTransport()) {
      this.sendRawChannelBytes(channel, bytes, targetPeerId);
      return true;
    }
    return false;
  }

  async closeRoom(): Promise<void> {
    if (!this.snapshot.isHost) return this.leaveRoom();
    if (this.hostMigration.isMutationFrozen()) return;
    this.sendEnvelope({ membershipEnded: { code: MembershipEndCode.HOST_CLOSED } });
    await this.leaveRoomInternal(++this.roomOpEpoch);
  }

  leaveRoom(): Promise<void> {
    if (this.leaving) return this.leaving;
    const op = this.departAndClose(this.roomOpEpoch).finally(() => {
      if (this.leaving === op) this.leaving = undefined;
    });
    this.leaving = op;
    return op;
  }

  private async departAndClose(epoch: number): Promise<void> {
    if (this.joinConfirmedByHost && this.hasActiveRoomTransport()) {
      if (this.snapshot.isHost && !this.hostMigration.isMutationFrozen()) {
        const self = this.getSelfPeerId();
        const candidates = this.snapshot.members.filter(m => canReceiveHostTransfer(m, self) &&
          (this.snapshot.rules.allowDirectControl || m.hasLocalEngine));
        candidates.sort((a, b) => Number(a.role !== 0) - Number(b.role !== 0) ||
          Number(b.isAdmin) - Number(a.isAdmin) || a.rttMs - b.rttMs || a.peerId.localeCompare(b.peerId));
        if (!candidates.length || !this.hostMigration.transferOnDeparture(candidates[0])) {
          this.sendEnvelope({ membershipEnded: { code: MembershipEndCode.HOST_CLOSED } });
        }
      }
      if (!this.snapshot.isHost && this.hostMigration.retireVote()) await this.departures.depart();
    }
    if (epoch === this.roomOpEpoch) await this.leaveRoomInternal(++this.roomOpEpoch);
  }

  private sessionReplaced(): void {
    const room = this.snapshot;
    const publicId = this.identity.getIdentity()?.publicPlayerId;
    if (!room.roomId || !room.roomCode || !publicId) return;
    this.replacedRoom = {
      publicId, code: room.shareCode || room.roomCode,
      options: {
        resumeRoomId: room.roomId, explicitReclaim: true,
        initialRoomMeta: {
          roomName: room.roomName, arenaId: room.arenaId, venueId: room.venueId,
          format: room.format, hasPassword: room.hasPassword, rules: room.rules,
        },
      },
    };
    const epoch = ++this.roomOpEpoch;
    const close = () => {
      if (this.roomOpEpoch === epoch) {
        void this.leaveRoomInternal(epoch, 'MEMBERSHIP_ENDED_SESSION_REPLACED', this.resumeBinding, true);
      }
    };
    if (!room.isHost && this.hostMigration.retireVote()) void this.departures.depart(true).finally(close);
    else close();
  }

  private async leaveRoomInternal(opEpoch: number, reason?: string, rejoining?: RoomBinding, reclaim = false): Promise<void> {
    const previous = this.resumeBinding;
    if (!reclaim) this.replacedRoom = undefined;
    this.joinAttempt = undefined;
    this.departures.clear();
    this.presence.clear();
    this.connection.clear();
    this.signalingUnavailable = false;
    this.password = undefined;
    this.pendingPassword = undefined;
    // Once replaced, this tab no longer owns the shared vault record.
    this.resumeBinding = reclaim && !reason ? rejoining : undefined;
    const sameRoom = previous && rejoining && previous.roomId === rejoining.roomId &&
      previous.roomCode === rejoining.roomCode && previous.publicKeyB64 === rejoining.publicKeyB64;
    const revoke = previous && !sameRoom ? this.passwordVault.remove(previous) : undefined;
    this.turnRefreshEpoch++;
    this.roomTurn.clear();
    this.nextTurnRefreshMs = 0;
    this.nextQuorumIceRestartMs = 0;
    const wasHost = this.snapshot.isHost;
    this.stopAntiEntropyLoop();
    this.clearJoinWatchdog();
    for (const timer of this.pendingDisconnectTimers) clearTimeout(timer);
    this.pendingDisconnectTimers.clear();
    this.overlayRelay?.stop();
    this.overlayRelay = null;
    this.peerAuth.clear();
    this.hostMigration.stop();
    this.remoteSync.clear();
    this.stateSync.clear();
    this.resumeRoomId = undefined;
    this.resumeSawPeer = false;
    this.resumeSignalReady = false;
    this.ch3ChunkReassembler.clear();
    this.unsubscribeRoomNat?.();
    this.unsubscribeRoomNat = undefined;
    this.roomRelayHints = undefined;
    this.lastNatReport = undefined;
    this.joinConfirmedByHost = false;
    this.joinStartedAtMs = 0;
    this.localPeerId = '';
    this.interruptedSeats.clear();
    this.pendingSeatRelay = undefined;
    this.activePeerIds.clear();
    this.lastPeerActivityMs.clear();
    this.lastStateSyncReqMs = 0;
    this.lastHandshakeRetryMs = 0;

    if (wasHost) {
      this.lobbyDirectory?.setHostedRoom(null);
      this.bcLobbyDirectory?.setHostedRoom(null);
    }
    const prevWebrtc = this.webrtcTransport;
    const prevBc = this.bcTransport;
    this.webrtcTransport = null;
    this.bcTransport = null;
    await Promise.all([prevWebrtc?.close(), prevBc?.close(), revoke]);
    if (opEpoch !== this.roomOpEpoch) return;
    this.updateSnapshot({
      ...buildIdleSnapshotPatch(
        this.hostMigration.getSnapshot(),
        this.engine.getCapabilities(),
        this.stateSync.getLocalRobotParametersCopy(),
        this.snapshot.arenaId,
      ),
      ...(reason && !reason.startsWith('MEMBERSHIP_ENDED') ? { status: 'error' as const } : {}),
      connectionNotice: reclaim && this.replacedRoom ? { reason: 'replaced', blocking: true }
        : reason?.startsWith('MEMBERSHIP_ENDED_') ? {
        reason: reason === 'MEMBERSHIP_ENDED_HOST_CLOSED' ? 'closed' : 'kicked', blocking: true,
      } : null,
      lastError: reason ?? null,
    });
  }

  async dispose(): Promise<void> {
    await this.leaveRoom();
    await this.stopLobbyDiscovery();
    for (const unsub of this.unsubscribers) unsub();
    this.unsubscribers.length = 0;
    this.stateListeners.clear(); this.envelopeListeners.clear();
    this.worldFrameListeners.clear(); this.matchTickListeners.clear(); this.checkpointListeners.clear(); this.migrationEventListeners.clear(); this.presenceListeners.clear(); this.diagnosticListeners.clear();
  }

  private isInActiveRoom(): boolean {
    return Boolean(this.snapshot.roomId && this.snapshot.status !== 'idle');
  }

  private findSelfMember(): RoomMemberView | undefined {
    return this.snapshot.members.find((m) => this.isSelfMember(m));
  }

  private isSelfAdmin(): boolean {
    if (this.snapshot.isHost) return true;
    const self = this.findSelfMember();
    return Boolean(self && (self.isAdmin || self.isOwner || self.isActingHost));
  }

  private getActingHostTargetPeerId(): string | undefined {
    return this.hostMigration.getSnapshot().actingHostPeerId ?? undefined;
  }

  private isSelfMember(m: RoomMemberView): boolean {
    return m.peerId === this.getSelfPeerId();
  }

  private collectOnlineSeatedRobotIds(members: readonly RoomMemberView[] = this.snapshot.members): Set<number> {
    const ids = new Set<number>();
    for (const m of members) {
      if (m.isOnline && m.role === 0 && m.robotId > 0) {
        ids.add(m.robotId);
      }
    }
    return ids;
  }

  private hasActiveRoomTransport(): boolean {
    return Boolean(this.webrtcTransport || this.bcTransport?.isActive);
  }

  /** A relay can become a spectator while the seat command is still in flight.
   * Repeat only that idempotent intent, once on a changed path, until acknowledged. */
  private retrySeatOnRouteChange(now: number): void {
    const pending = this.pendingSeatRelay;
    if (!pending) return;
    if (pending.expires < now || this.hostMigration.isMutationFrozen() ||
        this.getActingHostTargetPeerId() !== pending.host) {
      this.pendingSeatRelay = undefined;
      return;
    }
    const route = this.overlayRelay?.getTopologySnapshot().routes.get(pending.host);
    if (!route || route.nextHopId === pending.nextHop) return;
    this.pendingSeatRelay = undefined;
    this.sendRoomCommandToHost({
      kind: RoomCommandKind.SEAT_UPDATE, value: pending.target, flag: !pending.target,
    });
  }

  private sendRoomCommandToHost(cmd: RoomCommandMsg): boolean {
    return this.sendEnvelope({ roomCommand: cmd }, this.getActingHostTargetPeerId());
  }

  private sendUpdateConfigToHost(cfg: UpdateConfigMsg): boolean {
    // Rules-only updates are scoped to this arena so stale requests cannot alter a new map.
    const updateConfig = {
      ...cfg,
      mapId: cfg.mapId ?? arenaIdToWireMapId(this.snapshot.arenaId),
      changeMap: cfg.mapId !== undefined,
    };
    return this.sendEnvelope({ updateConfig }, this.getActingHostTargetPeerId());
  }

  private commitAndBroadcastHostState(options?: {
    arenaId?: ArenaId;
    venueId?: VenueId;
    startingFormations?: MatchStartingFormations;
    bumpArenaEpoch?: boolean;
  }): void {
    if (!this.snapshot.isHost || this.hostMigration.isMutationFrozen()) return;
    const committed = this.stateSync.commitHostMutation(this.snapshot, {
      authorityEpoch: this.hostMigration.getSnapshot().authorityEpoch,
      ...options,
    });
    const st = this.stateSync.roomStore.getState();
    this.updateSnapshot({
      metaRevision: committed.fence.metaRevision,
      arenaEpoch: committed.fence.arenaEpoch,
      startingFormations: cloneStartingFormations(st.startingFormations),
      propStates: this.stateSync.getPropStatesCopy(),
    });
    if (!this.hasActiveRoomTransport()) return;
    // Emit ONE atomic RoomMeta + unified SMM1 checkpoint sharing exact (authorityEpoch, metaRevision, arenaEpoch)!
    this.sendEnvelope({ roomMeta: committed.meta });
    this.hostMigration.broadcastCheckpoint();
  }

  private broadcastHostRoomMetaAndCheckpoint(): void {
    this.commitAndBroadcastHostState();
  }

  private applyAuthoritativeHostConfigUpdate(params: {
    arenaId?: ArenaId;
    venueId?: VenueId;
    rules?: LobbyRules;
    robotParameters?: RobotParametersStateMsg;
    roomName?: string;
    allowJoin?: boolean;
    publicVisible?: boolean;
  }): boolean {
    if (this.hostMigration.isMutationFrozen()) return false;
    if (!this.snapshot.isHost || !this.isInActiveRoom()) return false;

    const targetArenaId = params.arenaId ?? this.snapshot.arenaId;
    const arenaChanged = targetArenaId !== this.snapshot.arenaId;
    const allowJoinChanged = params.allowJoin !== undefined && params.allowJoin !== this.snapshot.allowJoin;
    if (arenaChanged) {
      // Emit immediate pre-transition heartbeat before heavy map switches to prevent false timeouts!
      this.hostMigration.broadcastPreTransitionHeartbeat();
    }

    const defaultRulesForTarget = getDefaultLobbyRulesForMode(targetArenaId, true);
    const shouldResetDefaults = arenaChanged || allowJoinChanged;
    const nextRules = params.rules
      ? sanitizeLobbyRules(params.rules, shouldResetDefaults ? defaultRulesForTarget : this.snapshot.rules)
      : shouldResetDefaults
        ? defaultRulesForTarget
        : this.snapshot.rules;
    const nextFormat = arenaIdToFormat(targetArenaId);
    const nextMaxMembers = arenaIdToMaxMembers(targetArenaId);
    const eligibility = evaluateSeatEligibility(nextRules, this.engine.getCapabilities());

    let nextMembers = applyDirectControlRuleToMembers(
      this.snapshot.members,
      nextRules.allowDirectControl,
      this.identity.getIdentity()?.publicPlayerId,
      true,
    );

    if (arenaChanged || nextRules.allowManualSentryControl === false) {
      // Preserve every valid member seat across arena switches; evict ONLY seats absent in
      // `targetArenaId` (or sentry seats when manual sentry control is disabled in `nextRules`).
      nextMembers = nextMembers.map((m) => {
        if (
          m.role === 0 &&
          m.robotId > 0 &&
          !isRobotSeatAvailableInArena(targetArenaId, m.robotId, nextRules)
        ) {
          if (!arenaChanged) {
            this.remoteSync.removeRobot(m.robotId);
          }
          return { ...m, role: 1, robotId: 0, isReady: false };
        }
        return m;
      });
      if (arenaChanged) {
        this.remoteSync.clear();
      }
    }

    if (params.robotParameters) {
      this.stateSync.setAuthoritativeRobotParameters(params.robotParameters);
    }
    const effectiveParams = this.stateSync.resolveEffectiveRobotParameters(true, nextRules.followHostRobotParams);

    const nextAllowJoin = params.allowJoin ?? this.snapshot.allowJoin;
    const nextPublicVisible = nextAllowJoin ? (params.publicVisible ?? this.snapshot.publicVisible) : false;

    const nextSnapshotPatch: Partial<MultiplayerSnapshot> = {
      arenaId: targetArenaId,
      ...(params.venueId ? { venueId: params.venueId } : {}),
      ...(params.roomName ? { roomName: params.roomName } : {}),
      format: nextFormat,
      maxMembers: nextMaxMembers,
      allowJoin: nextAllowJoin,
      publicVisible: nextPublicVisible,
      rules: nextRules,
      seatEligibility: eligibility,
      members: nextMembers,
      robotParameters: effectiveParams,
    };

    const committed = this.stateSync.commitHostMutation(
      { ...this.snapshot, ...nextSnapshotPatch },
      {
        authorityEpoch: this.hostMigration.getSnapshot().authorityEpoch,
        arenaId: targetArenaId,
        venueId: params.venueId,
      },
    );
    const storeState = this.stateSync.roomStore.getState();

    this.updateSnapshot({
      ...nextSnapshotPatch,
      metaRevision: committed.fence.metaRevision,
      arenaEpoch: committed.fence.arenaEpoch,
      startingFormations: cloneStartingFormations(storeState.startingFormations),
      propStates: this.stateSync.getPropStatesCopy(),
    });

    if (this.hasActiveRoomTransport()) {
      this.sendEnvelope({ roomMeta: committed.meta });
      this.hostMigration.broadcastCheckpoint();
    }
    this.syncHostedLobbyBeacon();
    return true;
  }

  private recoverPeerLinks(ids: readonly string[]): void {
    const transport = this.webrtcTransport;
    if (!transport) return;
    const now = this.nowFn();
    const silenceMs = 4_000;
    const needsIceRestart = (id: string): boolean => {
      if (!Object.hasOwn(transport.getConnectedPeerRtts(), id)) return true;
      const last = this.lastPeerActivityMs.get(id);
      return last !== undefined && now - last >= silenceMs;
    };
    if (!this.hostMigration.isMutationFrozen()) {
      const targets = ids.filter(needsIceRestart);
      if (targets.length) transport.requestIceRestart(targets);
      return;
    }
    // An election grace period is shorter than one ICE attempt. Keep discovery alive
    // without resetting an in-flight negotiation or restarting the same session twice.
    if (now < this.nextQuorumIceRestartMs) {
      transport.reannouncePresence();
      return;
    }
    this.nextQuorumIceRestartMs = now + ICE_ATTEMPT_MS;
    const restarted = transport.triggerSelfHeal(false);
    const remaining = ids.filter(id => !restarted.includes(id) && needsIceRestart(id));
    if (remaining.length) transport.requestIceRestart(remaining);
  }

  private isVerifiedOnline(peerId: string): boolean {
    return this.snapshot.members.some(m => m.peerId === peerId && m.isOnline && m.isVerifiedIdentity);
  }

  private sendRoomTurnLease(peerId: string, lease: RoomTurnMessage['lease']): void {
    const { isHost, roomId } = this.snapshot;
    if (!isHost || !roomId || this.hostMigration.isMutationFrozen() ||
        !this.isVerifiedOnline(peerId) || !this.isDirectConnectedPeer(peerId)) {
      this.roomTurn.forget(peerId);
      return;
    }
    this.sendDirectChannelBytes(3, encodeMigrationFrame({
      type: 'room_turn_credentials', targetPeerId: peerId, roomId,
      authorityEpoch: this.hostMigration.getSnapshot().authorityEpoch, lease,
    }), peerId);
  }

  private applyRoomIce(config: ResolvedIceConfig): void {
    this.webrtcTransport?.updateIceServers(config.iceServers);
    this.updateSnapshot({ activeIceConfig: config });
  }

  private syncRoomTurn(nowMs: number): void {
    const restored = this.roomTurn.expire(nowMs);
    if (restored) this.applyRoomIce(restored);
    const { isHost, members, activeIceConfig } = this.snapshot;
    if (!isHost || this.hostMigration.isMutationFrozen() ||
        activeIceConfig?.mode !== 'host-local-secret' || !activeIceConfig.turnActive) return;
    const config = this.turn.getConfig();
    for (const member of members) {
      if (member.peerId === this.getSelfPeerId() || !member.isOnline || !member.isVerifiedIdentity ||
          !this.isDirectConnectedPeer(member.peerId)) continue;
      this.roomTurn.issueDue(config, member.peerId, nowMs, (id, lease) => this.sendRoomTurnLease(id, lease));
    }
  }

  private receiveRoomTurn(sender: string, msg: RoomTurnMessage): void {
    const { roomId, activeIceConfig, isHost } = this.snapshot;
    const authority = this.hostMigration.getSnapshot();
    if (isHost || !roomId || !activeIceConfig || !this.joinConfirmedByHost || this.hostMigration.isMutationFrozen() ||
        !this.hasVerifiedLocalMember() || msg.roomId !== roomId || msg.targetPeerId !== this.getSelfPeerId() ||
        msg.authorityEpoch !== authority.authorityEpoch || sender !== authority.actingHostPeerId ||
        !this.isVerifiedOnline(sender) || !this.isDirectConnectedPeer(sender)) return;
    const next = this.roomTurn.receive(msg, activeIceConfig, this.nowFn());
    if (next) this.applyRoomIce(next);
  }

  private scheduleTurnRefresh(expiresAtUnixSec: number | null, nowMs: number): void {
    if (!expiresAtUnixSec) {
      this.nextTurnRefreshMs = nowMs + 60_000;
      return;
    }
    const remainingMs = expiresAtUnixSec * 1000 - nowMs;
    const leadMs = Math.min(60_000, remainingMs / 3);
    this.nextTurnRefreshMs = nowMs + Math.max(5000, remainingMs - leadMs);
  }

  refreshRoomIceConfig(): void {
    if (!this.isInActiveRoom()) return;
    this.nextTurnRefreshMs = 0;
    this.roomTurn.revoke((peerId, lease) => this.sendRoomTurnLease(peerId, lease));
    this.refreshTurnIfDue(this.nowFn(), true);
  }

  private refreshTurnIfDue(nowMs: number, configChanged = false): void {
    if (!configChanged) this.syncRoomTurn(nowMs);
    const config = this.roomTurn.localConfig ?? this.snapshot.activeIceConfig;
    if (!config || (!configChanged && config.mode === 'none') || !this.webrtcTransport || nowMs < this.nextTurnRefreshMs) return;
    const epoch = ++this.turnRefreshEpoch;
    const peerId = this.identity.getIdentity()?.publicPlayerId;
    const transport = this.webrtcTransport;
    this.nextTurnRefreshMs = Infinity;
    void this.turn.resolve({ peerId, forceRefresh: true, nowMs }).then((next) => {
      if (epoch !== this.turnRefreshEpoch || transport !== this.webrtcTransport) return;
      if (!next.turnActive && next.mode !== 'none') {
        // Keep the previous allocation usable during a temporary issuer outage.
        this.nextTurnRefreshMs = this.nowFn() + (config.turnActive ? 15_000 : 60_000);
        if (!configChanged && config.turnActive && (config.expiresAtUnixSec ?? 0) * 1000 > this.nowFn()) return;
      } else {
        this.scheduleTurnRefresh(next.expiresAtUnixSec, this.nowFn());
      }
      const effective = this.roomTurn.withLocalConfig(next);
      if (configChanged || config.turnActive || next.turnActive) this.applyRoomIce(effective);
      else this.updateSnapshot({ activeIceConfig: effective });
      this.syncRoomTurn(this.nowFn());
    }).catch(() => {
      if (epoch === this.turnRefreshEpoch) this.nextTurnRefreshMs = this.nowFn() + 15_000;
    });
  }

  private tickConnection(): void {
    if (!this.isInActiveRoom() || !this.joinConfirmedByHost) return;
    this.connection.tick(this.getSignalingDiagnostics(), this.signalingUnavailable);
    this.publishPresence();
    this.syncConnectionNotice();
  }

  private publishPresence(): void {
    const { isHost, roomId, members } = this.snapshot;
    if (!isHost || !roomId || this.hostMigration.isMutationFrozen()) return;
    this.presence.flush(this.nowFn(), roomId, this.hostMigration.getSnapshot().authorityEpoch, event => {
      const bytes = encodeMigrationFrame(event);
      for (const member of members) {
        if (member.isOnline && member.isVerifiedIdentity && member.peerId !== this.getSelfPeerId() &&
            member.publicPlayerId !== event.publicPlayerId) this.sendRawChannelBytes(3, bytes, member.peerId, false);
      }
      safeNotifyListeners(this.presenceListeners, l => l(event));
    });
  }

  private syncConnectionNotice(): void {
    if (!this.isInActiveRoom() || !this.joinConfirmedByHost) return;
    const isLocalHost = this.hostMigration.isLocalActingHost() ||
      (this.hostMigration.isLocalOriginalOwner() && this.hostMigration.getSnapshot().actingHostPeerId === null);
    const notice = this.connection.notice(
      this.hostMigration.isMutationFrozen(),
      this.hostMigration.heartbeatAgeMs,
      this.activePeerIds.size > 0,
      isLocalHost,
    );
    const old = this.snapshot.connectionNotice;
    if (old?.reason !== notice?.reason || old?.blocking !== notice?.blocking) {
      this.updateSnapshot({ connectionNotice: notice });
    }
  }

  private startAntiEntropyLoop(): void {
    this.stopAntiEntropyLoop();
    if (!this.enableTimers) return;
    this.connectionTimer = setInterval(() => this.tickConnection(), 200);
    this.antiEntropyTimer = setInterval(() => {
      if (!this.isInActiveRoom() || !this.hasActiveRoomTransport()) return;
      const now = this.nowFn();
      this.refreshTurnIfDue(now);
      if (this.snapshot.isHost) {
        // Steady-state Ch3 sync relies on 1s lightweight host_heartbeat drift detection +
        // 5s periodic HostMigrationController checkpoints (eliminates redundant 1s full floods).
        this.sweepStalePeers(now);
      } else {
        this.retrySeatOnRouteChange(now);
        this.retryIncompleteHandshakeIfNeeded(now);
        this.checkJoinWatchdog(now);
      }
    }, 1000);
  }

  private stopAntiEntropyLoop(): void {
    clearInterval(this.connectionTimer);
    this.connectionTimer = undefined;
    if (this.antiEntropyTimer !== null) {
      clearInterval(this.antiEntropyTimer);
      this.antiEntropyTimer = null;
    }
  }

  private armJoinWatchdog(): void {
    this.clearJoinWatchdog();
    if (!this.enableTimers || this.snapshot.isHost || this.joinConfirmedByHost) return;
    this.joinWatchdogTimer = setTimeout(() => {
      this.joinWatchdogTimer = null;
      this.checkJoinWatchdog(this.nowFn());
    }, this.joinTimeoutMs);
  }

  private clearJoinWatchdog(): void {
    if (this.joinWatchdogTimer !== null) {
      clearTimeout(this.joinWatchdogTimer);
      this.joinWatchdogTimer = null;
    }
  }

  private diagnoseJoinTimeoutReason(): string {
    const diag = this.webrtcTransport?.getSignalingDiagnostics();
    if (diag) {
      if (diag.failedIcePeers > 0 || (diag.discoveredPeers > 0 && this.activePeerIds.size === 0)) {
        return 'JOIN_TIMEOUT_ICE_FAILED';
      }
      if (!diag.connectedBrokers && !diag.connectedNostrRelays && this.activePeerIds.size === 0) {
        return 'JOIN_TIMEOUT_NO_SIGNALING';
      }
      return 'JOIN_TIMEOUT_HOST_NOT_FOUND';
    }
    return 'JOIN_TIMEOUT_HOST_NOT_FOUND';
  }

  private startMemberMigration(roomCode: string, selfPublicId: string): void {
    this.hostMigration.startAsMember({
      roomId: this.resumeRoomId ?? `room_${roomCode}`, roomCode,
      selfPeerId: this.getSelfPeerId(), selfPublicId,
    });
  }

  private rememberVerifiedPassword(cp: AuthoritativeRoomCheckpoint): void {
    const pending = this.pendingPassword;
    if (!pending || !cp.roomMeta?.hasPassword || !cp.roomId || cp.roomCode !== this.snapshot.roomCode) return;
    if (this.identity.getIdentity()?.publicKeyB64 !== pending.publicKeyB64) return;
    this.pendingPassword = undefined;
    this.resumeBinding = { roomCode: cp.roomCode, roomId: cp.roomId, publicKeyB64: pending.publicKeyB64 };
    void this.passwordVault.save(this.resumeBinding, pending.value);
  }

  private hasVerifiedLocalMember(members: readonly RoomMemberView[] = this.snapshot.members): boolean {
    // An earlier tab may still appear in the roster with the same public ID.
    const peerId = this.getSelfPeerId();
    const publicId = this.identity.getIdentity()?.publicPlayerId;
    return Boolean(publicId && members.some((member) => member?.peerId === peerId &&
      member.publicPlayerId === publicId && member.isVerifiedIdentity && member.isOnline));
  }

  private acceptJoinCheckpoint(cp: AuthoritativeRoomCheckpoint): boolean {
    if (!this.resumeRoomId && !this.pendingPassword) return true;
    if ((this.resumeRoomId && cp.roomId !== this.resumeRoomId) || cp.roomCode !== this.snapshot.roomCode) {
      this.handleHandshakeError('JOIN_REJECTED_ROOM_CHANGED');
      return false;
    }
    // A same-identity transfer verifies the old host and its challenge before switching peers.
    if (this.pendingPassword && !this.hostMigration.isLocalActingHost() &&
        !this.peerAuth.answeredChallenge(this.getActingHostTargetPeerId() ?? null, cp.roomId)) return false;
    return this.hasVerifiedLocalMember(cp.members);
  }

  private handleHandshakeError(reason: string, code?: number): void {
    if (code === HelloRejectCode.APP_VERSION_MISMATCH || reason.startsWith('VERSION_LOCAL_OUTDATED') ||
        reason.startsWith('VERSION_REMOTE_OUTDATED') || reason.startsWith('APP_VERSION_MISMATCH')) {
      void this.leaveRoomInternal(++this.roomOpEpoch, reason);
      return;
    }
    if (this.resumeRoomId || this.pendingPassword) {
      // A refresh can arrive before the host observes the old peer's departure. Use the
      // existing 1s retry loop until one stale-peer sweep has had time to finish.
      if (this.resumeRoomId && code === HelloRejectCode.DUPLICATE_IDENTITY &&
          this.nowFn() - this.joinStartedAtMs < this.memberTimeoutMs + 1000) return;
      void this.leaveRoomInternal(++this.roomOpEpoch, reason);
      return;
    }
    this.clearJoinWatchdog();
    this.updateSnapshot({ status: 'error', lastError: reason });
  }

  private markGuestJoinedByHost(): void {
    if (this.joinConfirmedByHost || this.resumeRoomId || this.pendingPassword || this.snapshot.isHost ||
        !this.isInActiveRoom() || !this.hasVerifiedLocalMember()) return;
    this.joinConfirmedByHost = true;
    this.joinAttempt = undefined;
    this.replacedRoom = undefined;
    this.clearJoinWatchdog();
    const isJoinTimeoutError = Boolean(this.snapshot.lastError?.startsWith('JOIN_TIMEOUT_'));
    if (
      this.snapshot.status === 'joining' ||
      (this.snapshot.status === 'error' && isJoinTimeoutError)
    ) {
      this.updateSnapshot({
        status: 'connected',
        ...(isJoinTimeoutError ? { lastError: null } : {}),
        ...(this.snapshot.connectionNotice?.reason === 'replaced' ? { connectionNotice: null } : {}),
      });
    }
    // The first heartbeat may have arrived before identity verification.
    if (this.hostMigration.isLocalOriginalOwner()) this.requestOriginalHostReturn();
    this.emitDiagnostic('peer.verified', {
      ...this.hostMigration.getQuorumDiagnostics(),
      role: 'guest',
      peerId: this.hostMigration.getSnapshot().actingHostPeerId ?? undefined,
    });
  }

  private requireIdentity(): LocalIdentityRecord {
    const existing = this.identity.getIdentity();
    if (!existing) throw new Error('PLAYER_IDENTITY_REQUIRED');
    return existing;
  }

  private applySelfPeerId(realSelfPeerId: string): void {
    if (!realSelfPeerId) return;
    const prevSelfId = this.localPeerId || 'host';
    this.localPeerId = realSelfPeerId;
    this.hostMigration.updateSelfPeerId(realSelfPeerId);
    this.overlayRelay?.updateSelfPeerId(realSelfPeerId);
    if (this.snapshot.isHost && this.snapshot.members.some((m) => m.peerId === 'host' || m.peerId === prevSelfId)) {
      this.updateSnapshot({
        members: this.snapshot.members.map((m) =>
          m.peerId === 'host' || m.peerId === prevSelfId ? { ...m, peerId: realSelfPeerId } : m,
        ),
      });
    }
  }

  private resolveLocalOverlayRole(): MeshNodeRole {
    if (this.snapshot.isHost) return 'host';
    const self = this.findSelfMember();
    if (self) {
      if (self.isOwner || self.isActingHost) return 'host';
      if (self.isAdmin) return 'admin';
      return self.role === 0 ? 'player' : 'spectator';
    }
    return this.snapshot.seatEligibility.forcedRole === 1 ? 'spectator' : 'player';
  }

  private syncOverlayLocalRole(): void {
    this.overlayRelay?.setLocalRole(this.resolveLocalOverlayRole());
  }

  private isDirectConnectedPeer(peerId: string): boolean {
    if (this.bcTransport?.hasPeer(peerId)) return true;
    return this.webrtcTransport?.getPeerIds().includes(peerId) ?? false;
  }

  private recordPeerActivity(peerId: string): void {
    if (!peerId || peerId === this.getSelfPeerId()) return;
    if (this.resumeRoomId) this.resumeSawPeer = true;
    this.lastPeerActivityMs.set(peerId, this.nowFn());
  }

  private isPeerStale(peerId: string): boolean {
    if (!peerId || peerId === this.getSelfPeerId()) return false;
    if (!this.activePeerIds.has(peerId)) return true;
    const lastSeen = this.lastPeerActivityMs.get(peerId);
    if (lastSeen !== undefined && this.nowFn() - lastSeen >= this.memberTimeoutMs) {
      return true;
    }
    return false;
  }

  private evictStalePeerInternal(peerId: string, broadcastImmediately: boolean, reason: 'loss' | 'departure' = 'loss'): void {
    this.emitDiagnostic('peer.left', { peerId, reason, activePeers: Math.max(0, this.activePeerIds.size - 1) });
    this.roomTurn.forget(peerId);
    this.activePeerIds.delete(peerId);
    this.lastPeerActivityMs.delete(peerId);
    this.ch3ChunkReassembler.deletePeer(peerId);
    this.peerAuth.handlePeerLeave(peerId);
    this.overlayRelay?.onDirectPeerLeave(peerId);
    const departed = this.snapshot.members.find((m) => m.peerId === peerId);
    this.stateSync.membership.remember(departed);
    if (this.snapshot.isHost && reason === 'loss') this.departures.remember(departed);
    if (reason === 'loss' && this.snapshot.isHost && departed?.isVerifiedIdentity && departed.role === 0 && departed.robotId > 0) {
      this.presence.interrupt(departed, this.nowFn());
      this.interruptedSeats.set(departed.robotId, { publicPlayerId: departed.publicPlayerId });
    }
    if (departed && departed.robotId > 0) {
      this.remoteSync.removeRobot(departed.robotId);
    }
    const nextMembers = this.snapshot.members.filter((m) => m.peerId !== peerId);
    if (this.snapshot.isHost) {
      this.remoteSync.pruneRobotsNotIn(this.collectOnlineSeatedRobotIds(nextMembers));
    }
    if (nextMembers.length !== this.snapshot.members.length) {
      this.updateSnapshot({ members: nextMembers });
    }
    this.hostMigration.handlePeerLeave(peerId);
    if (broadcastImmediately && this.snapshot.isHost && this.isInActiveRoom()) {
      this.commitAndBroadcastHostState();
      this.syncHostedLobbyBeacon();
    }
  }

  private isPermanentJoinRejectionError(lastError: string | null): boolean {
    if (!lastError) return false;
    return (
      lastError.startsWith('JOIN_REJECTED_') ||
      lastError.startsWith('Handshake rejected') ||
      lastError.startsWith('MEMBERSHIP_ENDED_') ||
      lastError.includes('APP_VERSION_MISMATCH') ||
      lastError.includes('ROOM_CODE_MISMATCH') ||
      lastError.includes('DUPLICATE_IDENTITY')
    );
  }

  private retryIncompleteHandshakeIfNeeded(nowMs: number): void {
    if (this.snapshot.isHost || !this.isInActiveRoom() || this.snapshot.transportKind !== 'webrtc') return;
    if (this.isPermanentJoinRejectionError(this.snapshot.lastError)) return;
    if (this.joinConfirmedByHost && this.hostMigration.isLocalOriginalOwner() &&
        this.hostMigration.getSnapshot().actingHostPeerId === null) return;
    if (nowMs - this.lastHandshakeRetryMs < 1000) return;

    const identity = this.identity.getIdentity();
    const roomCode = this.snapshot.roomCode;
    if (!identity || !roomCode) return;

    let actingHost = this.hostMigration.getSnapshot().actingHostPeerId;
    if (!this.joinConfirmedByHost && actingHost && this.isPeerStale(actingHost)) {
      // The first host can disappear mid-handshake. Find its successor without
      // entering an election until our own membership is confirmed.
      this.startMemberMigration(roomCode, identity.publicPlayerId);
      actingHost = null;
    }
    if (this.hostMigration.isMutationFrozen()) actingHost = null;
    if (this.joinConfirmedByHost && this.hasVerifiedLocalMember() && actingHost && this.snapshot.metaRevision > 0) {
      return;
    }

    const targets = actingHost
      ? [actingHost]
      : Array.from(this.activePeerIds);
    if (targets.length === 0) return;

    this.lastHandshakeRetryMs = nowMs;
    const helloBytes = encodeEnvelope(this.buildLocalHello(identity, roomCode));
    for (const targetId of targets) {
      this.sendRawChannelBytes(3, helloBytes, targetId, false);
    }
    if (actingHost) {
      this.requestStateSync();
    }
  }

  private handleAuthorityTransition(
    migSnap: HostMigrationSnapshot,
    isLocalActingHost: boolean,
    prevActingHostPeerId: string | null,
  ): void {
    this.syncOverlayLocalRole();
    this.lastNatReport = undefined;
    this.syncConnectionNotice();
    const localIce = this.roomTurn.changeAuthority(migSnap.authorityEpoch, migSnap.actingHostPeerId);
    if (localIce) this.applyRoomIce(localIce);
    if (this.hostMigration.isMutationFrozen()) {
      this.lobbyDirectory?.setHostedRoom(null);
      this.bcLobbyDirectory?.setHostedRoom(null);
      this.updateSnapshot({
        status: 'error', lastError: 'ROOM_QUORUM_LOST', localConnectionPath: 'connecting',
        ...(!isLocalActingHost && prevActingHostPeerId === this.getSelfPeerId()
          ? { members: this.snapshot.members.map(m => this.isSelfMember(m) ? { ...m, isOwner: false, isActingHost: false } : m) }
          : {}),
      });
      return;
    }
    if (this.snapshot.lastError === 'ROOM_QUORUM_LOST') {
      this.nextQuorumIceRestartMs = 0;
      const host = migSnap.actingHostPeerId;
      const path = !host || isLocalActingHost ? this.snapshot.localConnectionPath
        : this.bcTransport?.hasPeer(host) ? 'lan-direct'
        : this.webrtcTransport?.getPeerDiagnosis(host)?.path ?? 'connecting';
      this.updateSnapshot({ status: 'connected', lastError: null, localConnectionPath: path });
      if (!isLocalActingHost) this.requestStateSync();
      else this.commitAndBroadcastHostState();
    }
    if (isLocalActingHost) {
      if (this.isInActiveRoom()) {
        this.syncLocalNatType();
        this.syncRoomTurn(this.nowFn());
        this.syncHostedLobbyBeacon();
      }
      return;
    }

    this.lobbyDirectory?.setHostedRoom(null);
    this.bcLobbyDirectory?.setHostedRoom(null);
    if (!this.isInActiveRoom()) return;

    const nextHost = migSnap.actingHostPeerId;
    if (!nextHost) return;
    // A protected join already sent its signed response. Wait for the verified roster
    // instead of initiating a second challenge from the initial HelloResp callback.
    if (this.pendingPassword && !prevActingHostPeerId) return;
    this.markGuestJoinedByHost();
    if (nextHost === prevActingHostPeerId) return;

    // Clear transient disconnect errors once we re-anchor onto a live acting host.
    if (this.joinConfirmedByHost && this.snapshot.status === 'error' && !this.isPermanentJoinRejectionError(this.snapshot.lastError)) {
      this.updateSnapshot({ status: 'connected', lastError: null });
    }

    // Re-authenticate with the new acting host if we aren't yet verified in its member view
    // (e.g., stepping down from a healed split-brain host or switching hosts after a partition).
    const identity = this.identity.getIdentity();
    const roomCode = this.snapshot.roomCode;
    const selfMember = this.findSelfMember();
    if (identity && roomCode && (!selfMember || !selfMember.isVerifiedIdentity || prevActingHostPeerId === this.getSelfPeerId())) {
      const helloBytes = encodeEnvelope(this.buildLocalHello(identity, roomCode));
      this.sendRawChannelBytes(3, helloBytes, nextHost, false);
    }
    this.syncLocalNatType();
    this.requestStateSync();
  }

  private localNatType(): NatType {
    return this.natDetector.getSnapshot()?.natType ?? 'unknown';
  }

  private buildLocalHello(identity: LocalIdentityRecord, roomCode: string): NetEnvelopePayload {
    return buildHelloReqPayload(
      identity, roomCode, this.engine.getCapabilities().localEngineConnected, this.engine.clientId, this.localNatType(),
      this.resumeRoomId ?? (this.joinConfirmedByHost ? this.snapshot.roomId ?? undefined : undefined),
      this.joinAttempt,
    );
  }

  /** A probe can finish between HelloReq and verification, or during a handover. */
  private syncLocalNatType(): void {
    const selfId = this.getSelfPeerId();
    const member = this.snapshot.members.find((m) => m.peerId === selfId);
    if (!member?.isVerifiedIdentity || !member.isOnline) return;
    const natType = this.natDetector.getSnapshot()?.natType;
    if (!natType) return;
    if (member.natType === natType) {
      this.lastNatReport = undefined;
      return;
    }
    if (this.snapshot.isHost) {
      this.applyMemberNatType(selfId, natType);
      return;
    }
    const hostPeerId = this.getActingHostTargetPeerId();
    if (!hostPeerId || hostPeerId === selfId) return;
    if (this.lastNatReport?.hostPeerId === hostPeerId && this.lastNatReport.natType === natType) return;
    if (this.sendEnvelope({ memberNetworkUpdate: { natType } }, hostPeerId)) {
      this.lastNatReport = { hostPeerId, natType };
    }
  }

  private applyMemberNatType(peerId: string, natType: NatType): void {
    const member = this.snapshot.members.find((m) => m.peerId === peerId);
    if (!member?.isVerifiedIdentity || !member.isOnline || member.natType === natType) return;
    this.updateSnapshot({ members: this.snapshot.members.map((m) => m === member ? { ...m, natType } : m) });
    this.commitAndBroadcastHostState();
    this.syncHostedLobbyBeacon();
  }

  private async connectRoomTransports(
    roomCode: string, password: string | undefined, iceServers: RTCIceServer[],
    customRelays: CustomRelayHints | undefined, identity: LocalIdentityRecord,
    opEpoch: number,
  ): Promise<string> {
    const { mqttRelayUrls, nostrRelayUrls } = resolveCombinedRelays(customRelays, this.relays);
    this.roomRelayHints = customRelays;
    this.unsubscribeRoomNat = this.natDetector.subscribe(({ natType }) => {
      if (opEpoch !== this.roomOpEpoch) return;
      this.webrtcTransport?.setLocalNatType(natType);
      this.syncLocalNatType();
    });
    void this.natDetector.detect(iceServers);

    this.overlayRelay?.stop();
    const localOverlay = new OverlayRelayPlane({
      selfPeerId: this.getSelfPeerId(),
      role: this.resolveLocalOverlayRole(),
      deviceClass: this.engine.getCapabilities().localEngineConnected ? 'desktop' : 'browser-pc',
      enableTimers: this.enableTimers,
      nowFn: this.nowFn,
      callbacks: {
        sendDirectBytes: (ch, bytes, directPeerId) => this.sendDirectChannelBytes(ch, bytes, directPeerId),
        deliverInnerBytes: (originPeerId, ch, payload) => {
          if (opEpoch !== this.roomOpEpoch) return;
          void this.handleTransportBytes(originPeerId, ch, payload, true);
        },
        onIndirectPeerJoin: (peerId, estimatedRttMs) => {
          if (opEpoch !== this.roomOpEpoch) return;
          this.handleTransportPeerJoin(peerId, roomCode, identity, true, estimatedRttMs);
        },
        onIndirectPeerLeave: (peerId) => {
          if (opEpoch !== this.roomOpEpoch) return;
          this.handleTransportPeerLeave(peerId, true);
        },
        isIngressRelayAllowed: (ingressPeerId, originPeerId) => {
          if (opEpoch !== this.roomOpEpoch) return false;
          if (this.peerAuth.isRejectedPeer(ingressPeerId)) return false;
          if (ingressPeerId !== originPeerId) {
            const member = this.snapshot.members.find((m) => m.peerId === ingressPeerId);
            const canRelay = member && (member.isOwner || member.isActingHost || member.isAdmin || member.role === 0);
            if (this.isDirectConnectedPeer(originPeerId)) {
              return Boolean(this.joinConfirmedByHost && this.hasVerifiedLocalMember() &&
                canRelay && member.isVerifiedIdentity && member.isOnline && this.isVerifiedOnline(originPeerId) &&
                !this.peerAuth.isRejectedPeer(originPeerId));
            }
            if (member?.isVerifiedIdentity && !canRelay) return false;
          }
          return true;
        },
      },
    });
    this.overlayRelay = localOverlay;

    let webrtcErr: unknown = null;
    let localWebrtc: WebRtcRoomTransport | null = null;
    try {
      await openWebRtcRoomTransport({
        roomCode, password, iceServers, mqttRelayUrls, nostrRelayUrls,
        isTrustedPeer: id => this.snapshot.members.some(m => m.peerId === id && m.isVerifiedIdentity) &&
          !this.peerAuth.isRejectedPeer(id),
        awaitingHost: () => !this.joinConfirmedByHost && !this.isPermanentJoinRejectionError(this.snapshot.lastError),
        strategyLoader: this.webrtcStrategyLoader,
        mqttWebSocketImpl: this.mqttWebSocketImpl,
        rtcPeerConnectionCtor: this.rtcPeerConnectionCtor,
        onMqttRelayHealthChange: (url, healthy) => {
          if (healthy) this.relays.reportRelaySuccess(url);
          else this.relays.reportRelayFailure(url);
        },
        onAssign: (t) => {
          if (t) {
            localWebrtc = t;
            if (opEpoch === this.roomOpEpoch) {
              this.webrtcTransport = t;
            }
          } else if (this.webrtcTransport === localWebrtc) {
            this.webrtcTransport = null;
          }
        },
        onRoomControl: (peer, payload) => {
          if (opEpoch !== this.roomOpEpoch) return;
          let message: DepartureMessage | AuthoritySignal;
          try { message = JSON.parse(payload); } catch { return; }
          if (message?.type === 'member_departure' || message?.type === 'departure_ack') {
            void this.departures.receive(peer, message, true);
          } else if (message?.type === 'authority_summary' || message?.type === 'authority_conflict') {
            void this.connection.receive(peer, message);
          }
        },
        onSelfIdReady: (selfId) => {
          if (opEpoch !== this.roomOpEpoch) return;
          this.applySelfPeerId(selfId);
          this.webrtcTransport?.setLocalNatType(this.localNatType());
        },
        onPeerJoin: (peerId) => {
          if (opEpoch === this.roomOpEpoch) this.handleTransportPeerJoin(peerId, roomCode, identity, false);
        },
        onPeerLeave: (peerId) => {
          if (opEpoch === this.roomOpEpoch) this.handleTransportPeerLeave(peerId, false);
        },
        onMessage: (peerId, ch, bytes) => {
          if (opEpoch === this.roomOpEpoch) void this.handleTransportBytes(peerId, ch, bytes, false);
        },
        onPeerPathUpdated: (peerId, diagnosis) => {
          if (opEpoch === this.roomOpEpoch) this.handlePeerPathDiagnosis(peerId, diagnosis);
        },
      });
    } catch (err) {
      webrtcErr = err;
      if (this.webrtcTransport === localWebrtc) {
        this.webrtcTransport = null;
      }
      localWebrtc = null;
    }

    if (opEpoch !== this.roomOpEpoch) {
      if (localWebrtc) {
        await (localWebrtc as WebRtcRoomTransport).close().catch(() => {});
        if (this.webrtcTransport === localWebrtc) this.webrtcTransport = null;
      }
      localOverlay.stop();
      if (this.overlayRelay === localOverlay) this.overlayRelay = null;
      return '';
    }

    let bcStarted = false;
    if (this.enableBroadcastChannel && isBroadcastChannelAvailable(this.broadcastChannelImpl)) {
      const bc = new BroadcastChannelRoomTransport(
        {
          roomCode,
          password,
          selfId: this.webrtcTransport?.selfId || undefined,
          channelName: this.broadcastChannelName,
          BroadcastChannelImpl: this.broadcastChannelImpl,
        },
        {
          onPeerJoin: (peerId) => {
            if (opEpoch === this.roomOpEpoch) this.handleTransportPeerJoin(peerId, roomCode, identity, false);
          },
          onPeerLeave: (peerId) => {
            if (opEpoch === this.roomOpEpoch) this.handleTransportPeerLeave(peerId, false);
          },
          onMessage: (peerId, ch, bytes) => {
            if (opEpoch === this.roomOpEpoch) void this.handleTransportBytes(peerId, ch, bytes, false);
          },
          onPeerPathUpdated: (peerId, diagnosis) => {
            if (opEpoch === this.roomOpEpoch) this.handlePeerPathDiagnosis(peerId, diagnosis);
          },
        },
      );
      this.bcTransport = bc;
      if (!this.localPeerId) this.applySelfPeerId(bc.selfId);
      await bc.connect();
      if (opEpoch !== this.roomOpEpoch) {
        await bc.close().catch(() => {});
        if (this.bcTransport === bc) this.bcTransport = null;
        if (localWebrtc) {
          await (localWebrtc as WebRtcRoomTransport).close().catch(() => {});
          if (this.webrtcTransport === localWebrtc) this.webrtcTransport = null;
        }
        localOverlay.stop();
        if (this.overlayRelay === localOverlay) this.overlayRelay = null;
        return '';
      }
      bcStarted = bc.isActive;
    }

    this.signalingUnavailable = !this.webrtcTransport && !this.webrtcStrategyLoader &&
      Boolean(mqttRelayUrls.length || nostrRelayUrls.length);
    if (!this.webrtcTransport && !bcStarted) {
      this.unsubscribeRoomNat?.();
      this.unsubscribeRoomNat = undefined;
      localOverlay.stop();
      if (this.overlayRelay === localOverlay) this.overlayRelay = null;
      throw webrtcErr instanceof Error ? webrtcErr : new Error('No room transport could be initialized');
    }

    this.scheduleTurnRefresh(this.snapshot.activeIceConfig?.expiresAtUnixSec ?? null, this.nowFn());
    this.syncLocalNatType();
    return this.webrtcTransport?.selfId || this.bcTransport?.selfId || identity.publicPlayerId;
  }

  private sendDirectChannelBytes(
    channel: DataChannelIndex, bytes: Uint8Array, targetPeerId?: string, alreadyRelayed?: readonly string[],
  ): void {
    if (targetPeerId) {
      if (this.bcTransport?.hasPeer(targetPeerId)) {
        this.bcTransport.send(channel, bytes, targetPeerId);
        return;
      }
      this.webrtcTransport?.send(channel, bytes, targetPeerId);
      return;
    }

    if (this.bcTransport?.isActive) {
      this.bcTransport.send(channel, bytes);
    }
    if (this.webrtcTransport) {
      const webrtcPeers = this.webrtcTransport.getPeerIds();
      if (this.bcTransport?.isActive || alreadyRelayed?.length) {
        for (const peerId of webrtcPeers) {
          if (!this.bcTransport?.hasPeer(peerId) && !alreadyRelayed?.includes(peerId)) {
            this.webrtcTransport.send(channel, bytes, peerId);
          }
        }
      } else {
        this.webrtcTransport.send(channel, bytes);
      }
    }
  }

  /** OverlayRelayPlane owns the cost comparison, route hysteresis and failure detection. */
  private tryAlternateRoute(channel: DataChannelIndex, bytes: Uint8Array, peerId: string): boolean {
    if (!this.overlayRelay || this.bcTransport?.hasPeer(peerId) ||
        !this.joinConfirmedByHost || !this.hasVerifiedLocalMember() || !this.isVerifiedOnline(peerId)) return false;
    return this.overlayRelay.sendIndirectUnicast(channel, bytes, peerId);
  }

  private sendRawChannelBytes(
    channel: DataChannelIndex, bytes: Uint8Array, targetPeerId?: string, preferFreeRelay = true,
  ): void {
    if (this.password && !targetPeerId) {
      // A connected transport is not a room admission. During SMA1, only send directed
      // handshake messages; membership snapshots and gameplay follow verification.
      for (const member of this.snapshot.members) {
        if (member.isVerifiedIdentity && member.isOnline && member.peerId !== this.getSelfPeerId()) {
          this.sendRawChannelBytes(channel, bytes, member.peerId, preferFreeRelay);
        }
      }
      return;
    }
    // Fragment oversized Ch3 control/checkpoint payloads (> 12 KB) into ordered `SMK1` chunks
    // so 7V7 checkpoints never exceed Firefox/Safari 16 KB SCTP `maxMessageSize`.
    if (channel === 3 && bytes.byteLength > CH3_CHUNK_MAX_WIRE_BYTES && !isChunkedControlFrame(bytes)) {
      const transferId = this.nextCh3TransferId++;
      if (this.nextCh3TransferId > 0xffff_fffe) this.nextCh3TransferId = 1;
      const chunks = encodeCh3Chunks(bytes, transferId);
      for (const chunk of chunks) {
        this.sendRawChannelBytes(3, chunk, targetPeerId, preferFreeRelay);
      }
      return;
    }

    if (targetPeerId) {
      const relayed = this.isDirectConnectedPeer(targetPeerId)
        ? preferFreeRelay && this.tryAlternateRoute(channel, bytes, targetPeerId)
        : this.overlayRelay?.sendIndirectUnicast(channel, bytes, targetPeerId);
      if (!relayed) this.sendDirectChannelBytes(channel, bytes, targetPeerId);
      return;
    }

    // A blackholed connection can be present in both the RTC and the indirect sets.
    const physical = this.webrtcTransport?.getPeerIds();
    const relayed = preferFreeRelay && this.overlayRelay
      ? physical?.filter(id => this.tryAlternateRoute(channel, bytes, id))
      : undefined;
    this.sendDirectChannelBytes(channel, bytes, undefined, relayed);
    this.overlayRelay?.broadcastToIndirectPeers(channel, bytes, physical);
  }

  private getCombinedConnectedPeerRtts(): Record<string, number> {
    const merged: Record<string, number> = {
      ...(this.webrtcTransport?.getConnectedPeerRtts() ?? {}),
      ...(this.overlayRelay?.getAllReachablePeerRtts() ?? {}),
    };
    if (this.bcTransport?.isActive) {
      for (const [peerId, rtt] of Object.entries(this.bcTransport.getConnectedPeerRtts())) {
        merged[peerId] = rtt;
      }
    }
    // A blackholed RTC connection can report "connected" long after the last packet.
    for (const id of Object.keys(merged)) {
      if (this.isPeerStale(id)) delete merged[id];
    }
    return merged;
  }

  private handlePeerPathDiagnosis(peerId: string, diagnosis: PeerPathDiagnosis): void {
    this.overlayRelay?.onDirectPeerRttUpdate(peerId, diagnosis.rttMs, diagnosis.path);
    this.updatePeerDiagnosis(peerId, diagnosis);
    const actingHost = this.hostMigration.getSnapshot().actingHostPeerId;
    if (!this.snapshot.isHost && !this.hostMigration.isMutationFrozen() && (!actingHost || actingHost === peerId)) {
      this.updateSnapshot({ localConnectionPath: diagnosis.path });
    }
  }

  // An early packet, admission or the transport callback can be the first sign of a direct path.
  private registerDirectPeer(peerId: string): void {
    const overlay = this.overlayRelay;
    if (!overlay) return;
    const promoted = overlay.hasIndirectPeer(peerId);
    const diag = this.webrtcTransport?.getPeerDiagnosis?.(peerId);
    const peerDiag = this.getSignalingDiagnostics()?.peers.find((p) => p.peerId === peerId);
    const initialPath = diag?.path === 'connecting' && peerDiag?.relayOnly ? 'turn-relay' : diag?.path;
    overlay.onDirectPeerJoin(peerId, diag?.rttMs, initialPath ? mapPeerPathToOverlayTransport(initialPath) : undefined);
    if (promoted) this.hostMigration.handleDirectPromotion(peerId);
  }

  private handleTransportPeerJoin(
    peerId: string,
    roomCode: string,
    identity: LocalIdentityRecord,
    isIndirect = false,
    indirectRttMs?: number,
  ): void {
    this.recordPeerActivity(peerId);
    if (!isIndirect) this.registerDirectPeer(peerId);
    // An early packet may have registered the transport before its attach callback.
    if (this.activePeerIds.has(peerId) &&
        (!this.snapshot.isHost || this.snapshot.members.some((m) => m.peerId === peerId))) return;
    this.activePeerIds.add(peerId);
    const peerDiag = this.getSignalingDiagnostics()?.peers.find((p) => p.peerId === peerId);
    this.emitDiagnostic('peer.joined', {
      peerId,
      role: this.snapshot.isHost ? 'host' : 'guest',
      indirect: isIndirect,
      localNat: this.localNatType(),
      ...(peerDiag ? {
        remoteNat: peerDiag.remoteNatType,
        relayOnly: peerDiag.relayOnly,
        chOpen: peerDiag.channels.filter((c) => c === 'open').length,
      } : {}),
    });

    if (this.snapshot.isHost) {
      if (!this.snapshot.members.some((m) => m.peerId === peerId)) {
        const pending = createPendingPeerMember(peerId, this.snapshot.rules.allowDirectControl);
        if (isIndirect && typeof indirectRttMs === 'number' && Number.isFinite(indirectRttMs)) {
          pending.rttMs = Math.round(indirectRttMs * 100) / 100;
        }
        this.updateSnapshot({ members: [...this.snapshot.members, pending] });
      }
    } else {
      const helloBytes = encodeEnvelope(this.buildLocalHello(identity, roomCode));
      this.sendRawChannelBytes(3, helloBytes, peerId, false);
    }
    if (this.snapshot.isHost && this.password) {
      // Two hosts never initiate guest admission. Exchange only a directed heartbeat until verified.
      this.hostMigration.broadcastHostHeartbeat(peerId, 3);
    } else this.hostMigration.handlePeerJoin(peerId);
  }

  private handleTransportPeerLeave(peerId: string, fromOverlayIndirectLeave = false): void {
    if (!fromOverlayIndirectLeave) {
      const stillDirectWebRtc = this.webrtcTransport?.getPeerIds().includes(peerId) ?? false;
      const stillDirectBc = this.bcTransport?.hasPeer(peerId) ?? false;
      if (!stillDirectWebRtc && !stillDirectBc) {
        this.overlayRelay?.onDirectPeerLeave(peerId);
      }
    }

    // Only mark peer departed once unreachable across WebRTC, BroadcastChannel, AND Multi-Hop Overlay!
    const stillOnWebRtc = this.webrtcTransport?.getPeerIds().includes(peerId) ?? false;
    const stillOnBc = this.bcTransport?.hasPeer(peerId) ?? false;
    const stillOnOverlay = this.overlayRelay?.isReachable(peerId) ?? false;
    if (stillOnWebRtc || stillOnBc || stillOnOverlay) return;
    if (this.activePeerIds.has(peerId)) this.evictStalePeerInternal(peerId, true);
  }

  private updatePeerDiagnosis(peerId: string, diagnosis: PeerPathDiagnosis): void {
    this.updateSnapshot({ members: updateMemberDiagnosisList(this.snapshot.members, peerId, diagnosis.path, diagnosis.rttMs) });
  }

  private handleInboundRoomCommand(senderPeerId: string, cmd: RoomCommandMsg): void {
    if (this.hostMigration.isMutationFrozen()) return;
    if (!this.snapshot.isHost) return;
    const sender = this.snapshot.members.find((m) => m.peerId === senderPeerId && m.isVerifiedIdentity);
    if (!sender) return;

    switch (cmd.kind) {
      case RoomCommandKind.SET_READY: {
        const nextReady = Boolean(cmd.flag);
        this.updateSnapshot({
          members: this.snapshot.members.map((m) => (m.peerId === senderPeerId ? { ...m, isReady: nextReady } : m)),
        });
        this.broadcastHostRoomMetaAndCheckpoint();
        break;
      }
      case RoomCommandKind.SEAT_UPDATE: {
        const wantSpec = Boolean(cmd.flag) || !cmd.value || cmd.value <= 0;
        const targetRole: 0 | 1 = wantSpec ? 1 : 0;
        const targetRobotId = wantSpec ? 0 : Math.floor(cmd.value ?? 0);
        if (targetRole === 0 && !isRobotSeatAvailableInArena(this.snapshot.arenaId, targetRobotId, this.snapshot.rules)) {
          this.sendEnvelope({ seatRejected: { robotId: targetRobotId, code: SeatRejectCode.UNAVAILABLE } }, senderPeerId);
          return;
        }
        if (targetRole === 0 && !this.snapshot.rules.allowDirectControl && !sender.hasLocalEngine) {
          this.sendEnvelope({ seatRejected: { robotId: targetRobotId, code: SeatRejectCode.UNAVAILABLE } }, senderPeerId);
          return;
        }
        if (targetRole === 0) {
          const occupied = this.snapshot.members.some(
            (m) => m.peerId !== senderPeerId && m.isOnline && m.role === 0 && m.robotId === targetRobotId,
          );
          if (occupied) {
            this.sendEnvelope({ seatRejected: { robotId: targetRobotId, code: SeatRejectCode.OCCUPIED } }, senderPeerId);
            return;
          }
        }
        if (sender.robotId > 0 && sender.robotId !== targetRobotId) {
          this.remoteSync.removeRobot(sender.robotId);
        }
        const updatedMembers = this.snapshot.members.map((m) => {
          if (m.peerId === senderPeerId) {
            const profileId = targetRole === 0
              ? this.getSeatProfile(targetRobotId) ?? defaultSeatProfile(targetRobotId)
              : m.profileId;
            return { ...m, role: targetRole, robotId: targetRobotId, profileId };
          }
          if (targetRole === 0 && targetRobotId > 0 && !m.isOnline && m.robotId === targetRobotId) {
            return { ...m, role: 1 as const, robotId: 0 };
          }
          return m;
        });
        this.remoteSync.pruneRobotsNotIn(this.collectOnlineSeatedRobotIds(updatedMembers));
        this.updateSnapshot({ members: updatedMembers });
        this.broadcastHostRoomMetaAndCheckpoint();
        break;
      }
      case RoomCommandKind.SELECT_VEHICLE: {
        const nextProfileId = typeof cmd.text === 'string' ? cmd.text.trim().slice(0, 64) : '';
        if (!nextProfileId) return;
        const requestedRobotId =
          typeof cmd.value === 'number' && cmd.value > 0 ? Math.floor(cmd.value) : 0;
        if (sender.role !== 0 || !sender.isOnline || !requestedRobotId || requestedRobotId !== sender.robotId) {
          return;
        }
        this.updateSnapshot({
          members: this.snapshot.members.map((m) =>
            m.peerId === senderPeerId ? { ...m, profileId: nextProfileId } : m,
          ),
        });
        this.broadcastHostRoomMetaAndCheckpoint();
        break;
      }
      case RoomCommandKind.RENAME_MEMBER: {
        const nextName = typeof cmd.text === 'string' ? cmd.text.trim().slice(0, 32) : '';
        if (!nextName) return;
        this.updateSnapshot({
          members: this.snapshot.members.map((m) => (m.peerId === senderPeerId ? { ...m, displayName: nextName } : m)),
        });
        this.broadcastHostRoomMetaAndCheckpoint();
        break;
      }
      case RoomCommandKind.KICK_MEMBER: {
        const targetPeerId = cmd.targetPeerId?.trim();
        if (!targetPeerId || !(sender.isAdmin || sender.isOwner || sender.isActingHost)) return;
        const target = this.snapshot.members.find((m) => m.peerId === targetPeerId);
        if (!target || target.isOwner || target.isActingHost || target.peerId === senderPeerId) return;
        if (!sender.isOwner && !sender.isActingHost && target.isAdmin) return;
        this.kickPeer(targetPeerId);
        break;
      }
      case RoomCommandKind.KICK_ALL_MEMBERS:
      case RoomCommandKind.KICK_ALL_SPECTATORS: {
        if (!(sender.isAdmin || sender.isOwner || sender.isActingHost)) return;
        const specOnly = cmd.kind === RoomCommandKind.KICK_ALL_SPECTATORS;
        const targets = this.snapshot.members.filter(
          (m) => !m.isOwner && !m.isActingHost && !m.isAdmin && m.peerId !== senderPeerId && (!specOnly || m.role !== 0),
        );
        for (const t of targets) this.kickPeer(t.peerId);
        break;
      }
      case RoomCommandKind.SET_ADMIN: {
        if (!(sender.isOwner || sender.isActingHost) || !cmd.targetPeerId) return;
        this.setMemberAdmin(cmd.targetPeerId, Boolean(cmd.flag));
        break;
      }
      case RoomCommandKind.REVOKE_ADMINS: {
        if (!(sender.isOwner || sender.isActingHost)) return;
        this.revokeAllAdmins();
        break;
      }
    }
  }

  private handleInboundUpdateConfig(senderPeerId: string, cfg: UpdateConfigMsg): void {
    if (this.hostMigration.isMutationFrozen()) return;
    if (!this.snapshot.isHost || !this.isInActiveRoom()) return;
    const sender = this.snapshot.members.find((m) => m.peerId === senderPeerId && m.isVerifiedIdentity);
    if (!sender || !(sender.isOwner || sender.isActingHost || sender.isAdmin)) return;

    const targetArenaId = decodeWireMapIdDefaultZero(cfg.mapId);
    if (!targetArenaId) return;
    // A rule snapshot for an earlier map also contains that map's defaults.
    if (cfg.changeMap === false && targetArenaId !== this.snapshot.arenaId) return;

    const isOwnerOrActing = Boolean(sender.isOwner || sender.isActingHost);
    const nextRoomName =
      isOwnerOrActing && typeof cfg.roomName === 'string' && cfg.roomName.trim().length > 0
        ? cfg.roomName.trim().slice(0, 64)
        : undefined;
    const nextAllowJoin =
      isOwnerOrActing && typeof cfg.acceptsNewConnections === 'boolean'
        ? cfg.acceptsNewConnections
        : undefined;
    const nextPublicVisible =
      isOwnerOrActing && typeof cfg.broadcastInLobby === 'boolean'
        ? cfg.broadcastInLobby
        : undefined;

    const arenaChanged = targetArenaId !== this.snapshot.arenaId;
    const allowJoinChanged = nextAllowJoin !== undefined && nextAllowJoin !== this.snapshot.allowJoin;
    const fallbackRules =
      arenaChanged || allowJoinChanged
        ? getDefaultLobbyRulesForMode(targetArenaId, true)
        : this.snapshot.rules;

    this.applyAuthoritativeHostConfigUpdate({
      arenaId: targetArenaId,
      rules: cfg.rules ? sanitizeLobbyRules(cfg.rules, fallbackRules) : undefined,
      robotParameters: cfg.robotParameters,
      roomName: nextRoomName,
      allowJoin: nextAllowJoin,
      publicVisible: nextPublicVisible,
    });
  }

  private handleInboundFormationUpdate(
    senderPeerId: string,
    msg: { team?: 'red' | 'blue'; formations: MatchStartingFormations },
  ): void {
    if (this.hostMigration.isMutationFrozen()) return;
    if (!this.snapshot.isHost || !this.isInActiveRoom()) return;
    const sender = this.snapshot.members.find((m) => m.peerId === senderPeerId && m.isVerifiedIdentity);
    if (!sender) return;

    const isManager = Boolean(sender.isOwner || sender.isActingHost || sender.isAdmin);
    const senderTeam = sender.role === 0 && sender.robotId > 0 ? (sender.robotId >= 100 ? 'blue' : 'red') : null;
    if (!isManager && !senderTeam) return;

    const incoming = sanitizeStartingFormations(msg.formations, this.snapshot.startingFormations);
    const current = this.snapshot.startingFormations;
    const targetTeam = isManager ? msg.team : senderTeam ?? undefined;
    const nextFormations = mergeTeamStartingFormations(current, incoming, targetTeam);

    this.commitAndBroadcastHostState({ startingFormations: nextFormations });
  }

  private handleInboundStateSyncRequest(fromPeerId: string): void {
    if (this.hostMigration.isMutationFrozen()) return;
    if (!this.snapshot.isHost || !this.isInActiveRoom() || !fromPeerId) return;
    if (this.password && !this.snapshot.members.some(m => m.peerId === fromPeerId && m.isVerifiedIdentity)) return;
    this.hostMigration.broadcastHostHeartbeat(fromPeerId, 3);
    this.sendEnvelope({ roomMeta: this.stateSync.buildCurrentRoomMeta(this.snapshot) }, fromPeerId);
    this.hostMigration.broadcastCheckpoint(fromPeerId);
  }

  /** Reapply only after proof verification, before publishing the first rejoin checkpoint. */
  private restoreInterruptedSeats(members: RoomMemberView[]): void {
    for (const [robotId, previous] of this.interruptedSeats) {
      const index = members.findIndex(m => m.isOnline && m.isVerifiedIdentity && m.publicPlayerId === previous.publicPlayerId);
      if (index < 0) continue;
      this.interruptedSeats.delete(robotId);
      const member = members[index];
      if (member.robotId ||
          (!this.snapshot.rules.allowDirectControl && !member.hasLocalEngine) ||
          !isRobotSeatAvailableInArena(this.snapshot.arenaId, robotId, this.snapshot.rules) ||
          members.some(m => m.isOnline && m.robotId === robotId)) continue;
      members[index] = { ...member, role: 0, robotId, profileId: this.getSeatProfile(robotId) ?? defaultSeatProfile(robotId) };
    }
  }

  private replaceVerifiedSession(previous: RoomMemberView, replacement: RoomMemberView, joinIntent: JoinIntentValue): boolean {
    const next = replacement.peerId;
    if (previous.peerId === this.getSelfPeerId()) {
      if (this.hostMigration.isMutationFrozen()) return false;
      const epoch = this.roomOpEpoch;
      this.sendRawChannelBytes(3, encodeEnvelope({
        helloResp: { accepted: true, serverAppVersion: APP_VERSION, rejectCode: HelloRejectCode.NONE, assignedPeerId: next, joinIntent },
      }), next, false);
      this.hostMigration.broadcastHostHeartbeat(next, 3);
      void this.hostMigration.transferOwnSession(replacement).then(sent => {
        if (sent && this.roomOpEpoch === epoch) this.sessionReplaced();
      });
      return true;
    }
    // Publish a single roster change. Do not evict the robot, clear its sync history
    // or allocate a new joinSeq while the projectile stream is still in flight.
    this.presence.cancel(previous.publicPlayerId);
    this.departures.remember(previous);
    this.stateSync.membership.replace(previous.peerId, previous.publicPlayerId);
    this.stateSync.membership.reclaim(next);
    this.hostMigration.recordVerifiedMember(next, previous.publicPlayerId);
    this.sendRawChannelBytes(3, encodeEnvelope({
      membershipEnded: { code: MembershipEndCode.SESSION_REPLACED },
    }), previous.peerId, false);
    this.roomTurn.forget(previous.peerId);
    this.activePeerIds.delete(previous.peerId);
    this.lastPeerActivityMs.delete(previous.peerId);
    this.ch3ChunkReassembler.deletePeer(previous.peerId);
    this.updateSnapshot({ members: this.snapshot.members.filter(m => m.peerId !== next)
      .map(m => m.peerId === previous.peerId ? replacement : m) });
    this.sendRawChannelBytes(3, encodeEnvelope({
      helloResp: { accepted: true, serverAppVersion: APP_VERSION, rejectCode: HelloRejectCode.NONE, assignedPeerId: next, joinIntent },
    }), next, false);
    const ctx = this.peerAuthContext();
    ctx.onHostPeerAccepted(next);
    ctx.onHostPeerVerified(next);
    return true;
  }

  private peerAuthContext(): PeerAuthContext {
    const mig = this.hostMigration.getSnapshot();
    return {
      isHost: this.snapshot.isHost, transportKind: this.snapshot.transportKind,
      roomId: this.snapshot.roomId, roomCode: this.snapshot.roomCode,
      allowDirectControl: this.snapshot.rules.allowDirectControl,
      allowJoin: this.snapshot.allowJoin,
      maxMembers: this.snapshot.maxMembers,
      members: this.snapshot.members,
      actingHostPeerId: mig.actingHostPeerId, originalHostPublicId: mig.originalHostPublicId,
      membership: this.stateSync.membership,
      roomOpEpoch: this.roomOpEpoch,
      selfPeerId: this.getSelfPeerId(),
      password: this.password,
      onPasswordMismatch: () => this.handleHandshakeError('JOIN_REJECTED_WRONG_PASSWORD'),
      resumeRoomId: this.resumeRoomId,
      ...this.joinAttempt,
      joinConfirmed: this.joinConfirmedByHost,
      onIncompatibleHost: () => this.handleHandshakeError('VERSION_REMOTE_OUTDATED', HelloRejectCode.APP_VERSION_MISMATCH),
      onSessionReplaced: (previous, next, intent) => this.replaceVerifiedSession(previous, next, intent),
      canAuthenticate: (uid) => this.hostMigration.canAuthenticate(uid),
      isPeerStale: (pid) => this.isPeerStale(pid),
      onEvictStaleDuplicatePeer: (stalePid) => this.evictStalePeerInternal(stalePid, false),
      sendCh3Bytes: (bytes, peerId) => this.sendRawChannelBytes(3, bytes, peerId, false),
      updateMembersAndError: (patch) => {
        if (patch.members && this.interruptedSeats.size) this.restoreInterruptedSeats(patch.members);
        this.updateSnapshot(patch);
      },
      onHostPeerAccepted: (peerId) => {
        this.recordPeerActivity(peerId);
        this.activePeerIds.add(peerId);
        if (this.isDirectConnectedPeer(peerId) && !this.overlayRelay?.hasDirectPeer(peerId)) {
          this.registerDirectPeer(peerId);
        }
        // Ordered Ch3 heartbeat + checkpoint guarantees client binds actingHostPeerId before first checkpoint/roomMeta.
        if (this.password) {
          this.hostMigration.handlePeerJoin(peerId);
        } else {
          this.hostMigration.broadcastHostHeartbeat(peerId, 3);
          this.hostMigration.broadcastCheckpoint(peerId);
        }
      },
      onHostPeerVerified: (peerId) => {
        this.recordPeerActivity(peerId);
        const verified = this.snapshot.members.find((m) => m.peerId === peerId && m.isVerifiedIdentity);
        if (verified?.publicPlayerId) {
          this.hostMigration.confirmRejoinedMember(peerId, verified.publicPlayerId);
          this.presence.verified(verified);
          if (!verified.joinSeq) {
            const joinSeq = this.stateSync.getAuthorityFence().metaRevision + 1;
            this.updateSnapshot({ members: this.snapshot.members.map((m) => m === verified ? { ...m, joinSeq } : m) });
          }
        }
        this.commitAndBroadcastHostState();
        this.syncRoomTurn(this.nowFn());
        this.syncHostedLobbyBeacon();
        this.emitDiagnostic('peer.verified', {
          ...this.hostMigration.getQuorumDiagnostics(),
          role: 'host',
          peerId,
        });
      },
    };
  }

  private handleTransportBytes(
    peerId: string,
    channel: DataChannelIndex,
    bytes: Uint8Array,
    fromOverlay = false,
  ): Promise<void> {
    this.recordPeerActivity(peerId);
    if (!fromOverlay) {
      if (!this.activePeerIds.has(peerId) && !this.peerAuth.isRejectedPeer(peerId) && this.isDirectConnectedPeer(peerId)) {
        this.activePeerIds.add(peerId);
        this.registerDirectPeer(peerId);
      }
      this.overlayRelay?.recordDirectActivity(peerId);
      if (this.overlayRelay?.handleInboundBytes(peerId, channel, bytes)) {
        return Promise.resolve();
      }
    }
    let effectiveBytes = bytes;
    if (channel === 3 && isChunkedControlFrame(bytes)) {
      if (this.peerAuth.isRejectedPeer(peerId)) {
        return Promise.resolve();
      }
      const reassembled = this.ch3ChunkReassembler.ingest(peerId, bytes, this.nowFn());
      if (!reassembled) {
        return Promise.resolve();
      }
      effectiveBytes = reassembled;
    }
    return this.peerAuth.dispatchInboundBytes(
      {
        isHost: this.snapshot.isHost,
        transportKind: this.snapshot.transportKind,
        localArenaId: this.snapshot.arenaId,
        arenaEpoch: this.getArenaEpoch(),
        authorityEpoch: this.hostMigration.getSnapshot().authorityEpoch,
        isMutationFrozen: () => this.hostMigration.isMutationFrozen(),
        handleMigrationControl: async (p, m) => {
          if (m.type === 'room_turn_credentials') {
            if (channel === 3 && !fromOverlay && effectiveBytes === bytes) this.receiveRoomTurn(p, m);
            return;
          }
          if (m.type === 'participant_presence') {
            const authority = this.hostMigration.getSnapshot();
            if (channel === 3 && !fromOverlay && !this.snapshot.isHost && this.joinConfirmedByHost &&
                p === authority.actingHostPeerId && this.presence.accept(m, this.snapshot.roomId, authority.authorityEpoch)) {
              safeNotifyListeners(this.presenceListeners, l => l(m));
            }
            return;
          }
          if (m.type === 'member_departure' || m.type === 'departure_ack') {
            if (channel === 3) await this.departures.receive(p, m);
            return;
          }
          await this.hostMigration.handleControlMessage(p, m);
          if (m.type !== 'host_heartbeat' || this.snapshot.isHost) return;
          const host = this.hostMigration.getSnapshot();
          if (host.actingHostPeerId === p && host.authorityEpoch === m.authorityEpoch && m.hostPeerId === p) {
            this.sampleHostClock(p, m.sentAtMs);
          }
        },
        getPeerAuthContext: () => this.peerAuthContext(), remoteSync: this.remoteSync,
        acceptMatchTick: (t) =>
          !this.hostMigration.isMutationFrozen() && this.stateSync.acceptInboundMatchTick(
            t,
            (seq) => this.hostMigration.recordWorldSequence(seq),
            () => { this.requestStateSync(); },
          ),
        mergePropState: (prop) => {
          this.stateSync.mergePropState(prop);
          this.updateSnapshot({ propStates: this.stateSync.getPropStatesCopy() });
        },
        acceptRoomMeta: (meta, epoch) => this.stateSync.acceptInboundRoomMeta(meta, epoch),
        applyRoomMeta: (patch) => {
          if (patch.arenaChanged) {
            this.remoteSync.clear();
          } else if (patch.members && patch.members.length > 0) {
            const activeSeatedIds = this.collectOnlineSeatedRobotIds(patch.members);
            this.remoteSync.pruneRobotsNotIn(activeSeatedIds);
          }
          const nextRules = patch.rules ?? this.snapshot.rules;
          const targetArenaId = patch.arenaId ?? this.snapshot.arenaId;
          const nextEligibility = patch.rules
            ? evaluateSeatEligibility(nextRules, this.engine.getCapabilities())
            : this.snapshot.seatEligibility;
          let nextMembers = patch.members
            ? applyDirectControlRuleToMembers(
                patch.members,
                nextRules.allowDirectControl,
                this.identity.getIdentity()?.publicPlayerId,
                this.snapshot.isHost,
              )
            : patch.rules || patch.arenaChanged
              ? applyDirectControlRuleToMembers(
                  this.snapshot.members,
                  nextRules.allowDirectControl,
                  this.identity.getIdentity()?.publicPlayerId,
                  this.snapshot.isHost,
                )
              : undefined;
          if (nextMembers && (patch.arenaChanged || nextRules.allowManualSentryControl === false)) {
            nextMembers = nextMembers.map((m) =>
              m.role === 0 && m.robotId > 0 && !isRobotSeatAvailableInArena(targetArenaId, m.robotId, nextRules)
                ? { ...m, role: 1, robotId: 0, isReady: false }
                : m,
            );
          }
          if (this.pendingSeatRelay && (patch.arenaChanged || nextMembers?.some(
            member => this.isSelfMember(member) && member.robotId === this.pendingSeatRelay?.target,
          ))) this.pendingSeatRelay = undefined;
          const effectiveRobotParams =
            patch.robotParameters !== undefined || patch.rules !== undefined
              ? this.stateSync.resolveEffectiveRobotParameters(this.snapshot.isHost, nextRules.followHostRobotParams)
              : undefined;
          this.updateSnapshot({
            ...(patch.roomName ? { roomName: patch.roomName } : {}),
            ...(patch.arenaId ? { arenaId: patch.arenaId } : {}),
            ...(patch.format ? { format: patch.format } : {}),
            ...(patch.maxMembers !== undefined ? { maxMembers: patch.maxMembers } : {}),
            ...(patch.hasPassword !== undefined ? { hasPassword: patch.hasPassword } : {}),
            ...(patch.allowJoin !== undefined ? { allowJoin: patch.allowJoin } : {}),
            ...(patch.publicVisible !== undefined ? { publicVisible: patch.publicVisible } : {}),
            ...(patch.metaRevision !== undefined ? { metaRevision: patch.metaRevision } : {}),
            ...(patch.arenaEpoch !== undefined ? { arenaEpoch: patch.arenaEpoch } : {}),
            ...(patch.rules ? { rules: nextRules, seatEligibility: nextEligibility } : {}),
            ...(nextMembers ? { members: nextMembers } : {}),
            ...(effectiveRobotParams !== undefined ? { robotParameters: effectiveRobotParams } : {}),
            ...(patch.arenaChanged ? { propStates: [] } : {}),
          });
          if (!this.snapshot.isHost) {
            this.markGuestJoinedByHost();
          }
        },
        applyRobotParameters: () => {
          const effective = this.stateSync.resolveEffectiveRobotParameters(this.snapshot.isHost, this.snapshot.rules.followHostRobotParams);
          this.updateSnapshot({ robotParameters: effective });
        },
        applyLobbyRules: (rules) => {
          const eligibility = evaluateSeatEligibility(rules, this.engine.getCapabilities());
          const members = applyDirectControlRuleToMembers(
            this.snapshot.members, rules.allowDirectControl, this.identity.getIdentity()?.publicPlayerId, this.snapshot.isHost,
          );
          const robotParameters = this.stateSync.resolveEffectiveRobotParameters(this.snapshot.isHost, rules.followHostRobotParams);
          this.updateSnapshot({ rules, seatEligibility: eligibility, members, robotParameters });
        },
        onHandshakeAccepted: (hostPeerId, assignedPeerId) => {
          if (assignedPeerId) {
            this.applySelfPeerId(assignedPeerId);
          }
          this.hostMigration.bindInitialActingHostFromHandshake(hostPeerId);
          this.markGuestJoinedByHost();
        },
        onRoomCommand: (senderPeerId, cmd) => this.handleInboundRoomCommand(senderPeerId, cmd),
        onMemberNetworkUpdate: (senderPeerId, natType) => this.applyMemberNatType(senderPeerId, natType),
        onUpdateConfig: (senderPeerId, cfg) => this.handleInboundUpdateConfig(senderPeerId, cfg),
        onSeatRejected: (rej) => {
          if (this.pendingSeatRelay?.target === rej.robotId) this.pendingSeatRelay = undefined;
          const reason =
            rej.code === SeatRejectCode.OCCUPIED
              ? `SEAT_REJECTED_OCCUPIED:#${rej.robotId ?? 0}`
              : rej.code === SeatRejectCode.UNAVAILABLE
                ? 'SEAT_REJECTED_UNAVAILABLE'
                : 'SEAT_REJECTED';
          const rejectedId = typeof rej.robotId === 'number' ? rej.robotId : 0;
          const revertedMembers =
            rejectedId > 0
              ? this.snapshot.members.map((m) =>
                  this.isSelfMember(m) && m.robotId === rejectedId
                    ? { ...m, role: 1 as const, robotId: 0 }
                    : m,
                )
              : this.snapshot.members;
          if (rejectedId > 0) {
            const ownedByOther = this.snapshot.members.some(
              (m) => !this.isSelfMember(m) && m.role === 0 && m.robotId === rejectedId,
            );
            if (!ownedByOther) {
              this.remoteSync.removeRobot(rejectedId);
            }
          }
          this.updateSnapshot({ lastError: reason, members: revertedMembers });
        },
        setHandshakeError: (reason, code) => this.handleHandshakeError(reason, code),
        onMembershipEnded: (code) => {
          if (code === MembershipEndCode.SESSION_REPLACED) return this.sessionReplaced();
          const reason =
            code === MembershipEndCode.HOST_CLOSED
              ? 'MEMBERSHIP_ENDED_HOST_CLOSED'
              : code === MembershipEndCode.KICKED_SPECTATOR
                ? 'MEMBERSHIP_ENDED_KICKED_SPECTATOR'
                : code === MembershipEndCode.KICKED
                  ? 'MEMBERSHIP_ENDED_KICKED'
                  : 'MEMBERSHIP_ENDED';
          const epoch = ++this.roomOpEpoch;
          if (code === MembershipEndCode.HOST_CLOSED || !this.hostMigration.retireVote()) {
            void this.leaveRoomInternal(epoch, reason);
            return;
          }
          // A signed departure acknowledges this exact removal. Queue it on
          // both available paths before disposing of the authenticated session.
          void this.departures.depart(true).finally(() => {
            if (this.roomOpEpoch === epoch) void this.leaveRoomInternal(epoch, reason);
          });
        },
        onWorldFrame: (frame, robots, source, p) => safeNotifyListeners(this.worldFrameListeners, (l) => l(frame, robots, source, p)),
        onMatchTick: (tick, p) => {
          if (tick.serverUnixMs) this.sampleHostClock(p, tick.serverUnixMs);
          this.stateSync.syncAudioTick(tick, this.audioAuthority());
          safeNotifyListeners(this.matchTickListeners, (l) => l(tick, p));
        },
        onEnvelope: (p, ch, env) => safeNotifyListeners(this.envelopeListeners, (l) => l(p, ch, env)),
      },
      peerId, channel, effectiveBytes,
    );
  }

  private buildCurrentHostedLobbyEntry(): RoomDirectoryEntry | null {
    if (this.hostMigration.isMutationFrozen()) return null;
    const hostName =
      this.identity.getIdentity()?.displayName ??
      this.snapshot.members.find((m) => m.isOwner)?.displayName ??
      'Host';
    return buildHostedLobbyEntry(this.snapshot, hostName);
  }

  private syncHostedLobbyBeacon(): void {
    if (!this.snapshot.isHost || !this.snapshot.roomId || !this.snapshot.roomCode) return;
    if (this.hostMigration.isMutationFrozen() || !this.snapshot.publicVisible || !this.snapshot.allowJoin) {
      this.lobbyDirectory?.setHostedRoom(null);
      this.bcLobbyDirectory?.setHostedRoom(null);
      return;
    }
    const entry = this.buildCurrentHostedLobbyEntry();
    if (!entry) return;

    // Ensure BOTH BroadcastChannel AND WebRTC/MQTT directories are started before advertising!
    if (this.bcLobbyDirectory) {
      this.bcLobbyDirectory.setHostedRoom(entry);
    } else if (this.enableBroadcastChannel && isBroadcastChannelAvailable(this.broadcastChannelImpl)) {
      void this.ensureBcLobbyDirectory().then(() => {
        if (this.snapshot.isHost && this.snapshot.allowJoin && this.snapshot.publicVisible) {
          this.bcLobbyDirectory?.setHostedRoom(this.buildCurrentHostedLobbyEntry());
        }
      });
    }

    if (this.lobbyDirectory) {
      this.lobbyDirectory.setHostedRoom(entry);
    } else {
      void this.ensureWebRtcLobbyDirectory()
        .then(() => {
          if (this.snapshot.isHost && this.snapshot.allowJoin && this.snapshot.publicVisible) {
            this.lobbyDirectory?.setHostedRoom(this.buildCurrentHostedLobbyEntry());
          }
        })
        .catch(() => {});
    }
  }

  private async ensureBcLobbyDirectory(): Promise<void> {
    if (!this.enableBroadcastChannel || !isBroadcastChannelAvailable(this.broadcastChannelImpl)) {
      return;
    }
    if (!this.bcLobbyDirectory) {
      this.bcLobbyDirectory = new BroadcastChannelLobbyDirectory({
        channelName: this.broadcastChannelName,
        BroadcastChannelImpl: this.broadcastChannelImpl,
      });
      this.bcLobbyDirectory.subscribe((rooms) => { this.bcRooms = rooms; this.rebuildDirectory(); });
      await this.bcLobbyDirectory.start();
    } else {
      this.bcLobbyDirectory.queryNow();
    }
  }

  private async ensureWebRtcLobbyDirectory(): Promise<void> {
    if (!this.lobbyDiscoveryActive && !this.snapshot.isHost) return;
    if (this.lobbyDirectory) {
      this.lobbyDirectory.queryNow();
      return;
    }
    const dir = new WebRtcLobbyDirectory({
      mqttRelayUrls: this.webrtcStrategyLoader && !this.mqttWebSocketImpl ? [] : this.relays.getEnabledUrls('mqtt'),
      mqttWebSocketImpl: this.mqttWebSocketImpl,
      onMqttRelayHealthChange: (url, healthy) => {
        if (healthy) this.relays.reportRelaySuccess(url);
        else this.relays.reportRelayFailure(url);
      },
    });
    this.lobbyDirectory = dir;
    dir.subscribe((rooms) => { this.webrtcRooms = rooms; this.rebuildDirectory(); });
    await dir.start();
    if (this.bcRooms.length) dir.notifyRoomFound();
  }

  private computeRelaySignature(): string {
    const mqtt = [...this.relays.getEnabledUrls('mqtt')].sort().join(',');
    const nostr = [...this.relays.getEnabledUrls('nostr')].sort().join(',');
    return `${mqtt}|${nostr}`;
  }

  private async restartWebRtcLobbyDirectoryIfActive(): Promise<void> {
    if (!this.lobbyDirectory) return;
    const prev = this.lobbyDirectory;
    this.lobbyDirectory = null;
    this.webrtcRooms = [];
    this.rebuildDirectory();
    await prev.stop();
    await this.ensureWebRtcLobbyDirectory().catch(() => {});
    const restarted = this.lobbyDirectory as WebRtcLobbyDirectory | null;
    if (restarted && this.snapshot.isHost && this.snapshot.allowJoin && this.snapshot.publicVisible) {
      restarted.setHostedRoom(this.buildCurrentHostedLobbyEntry());
    }
  }

  private recomputeSeatEligibility(capabilities: EngineCapabilities): void {
    const next = evaluateSeatEligibility(this.snapshot.rules, capabilities);
    if (hasSeatEligibilityChanged(next, this.snapshot.seatEligibility)) this.updateSnapshot({ seatEligibility: next });
  }

  private rebuildDirectory(): void {
    const directory = mergeRoomDirectories([...this.webrtcRooms, ...this.bcRooms]);
    this.updateSnapshot({ directory });
    if (directory.length) this.lobbyDirectory?.notifyRoomFound();
  }

  private updateSnapshot(patch: Partial<MultiplayerSnapshot>): void {
    const wasHost = this.snapshot.isHost;
    if (patch.isHost === false || (patch.arenaEpoch !== undefined && patch.arenaEpoch !== this.snapshot.arenaEpoch)) {
      this.interruptedSeats.clear();
      if (wasHost) this.presence.clear();
    }
    this.snapshot = { ...this.snapshot, ...patch };
    if (patch.members) {
      for (const m of this.snapshot.members) {
        if (m.isOnline && m.isVerifiedIdentity && m.peerId && m.publicPlayerId) {
          if (m.robotId > 0) this.interruptedSeats.delete(m.robotId);
          this.hostMigration.recordVerifiedMember(m.peerId, m.publicPlayerId);
        }
      }
      this.syncOverlayLocalRole();
    }
    if (this.snapshot.isHost !== wasHost) {
      this.syncOverlayLocalRole();
      if (this.isInActiveRoom()) {
        this.startAntiEntropyLoop();
      } else {
        this.stopAntiEntropyLoop();
      }
    }
    const snap = this.getSnapshot();
    safeNotifyListeners(this.stateListeners, (l) => l(snap));
  }
}

function mergeTeamStartingFormations(
  current: MatchStartingFormations,
  incoming: MatchStartingFormations,
  team?: 'red' | 'blue',
): MatchStartingFormations {
  if (team === 'red') {
    return {
      red: { ...incoming.red },
      blue: { ...current.blue },
      ...(incoming.red3v3 ? { red3v3: { ...incoming.red3v3 } } : {}),
      ...(current.blue3v3 ? { blue3v3: { ...current.blue3v3 } } : {}),
    };
  }
  if (team === 'blue') {
    return {
      red: { ...current.red },
      blue: { ...incoming.blue },
      ...(current.red3v3 ? { red3v3: { ...current.red3v3 } } : {}),
      ...(incoming.blue3v3 ? { blue3v3: { ...incoming.blue3v3 } } : {}),
    };
  }
  return cloneStartingFormations(incoming);
}

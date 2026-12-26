import {
  DEFAULT_LOBBY_RULES,
  type ArenaId, type DataChannelIndex, type EngineCapabilities, type HostMigrationEvent,
  type HostMigrationSnapshot, type LanHostRoomPayload, type LobbyRules, type RoomDirectoryEntry,
  type RoomMemberView, type VenueId,
} from '@/contracts';
import { IdentityService, identityService as defaultIdentityService, type LocalIdentityRecord } from '@/identity/IdentityService';
import {
  MembershipEndCode, RoomCommandKind, SeatRejectCode,
  encodeEnvelope, getChannelForEnvelope, getEnvelopePayloadKind,
  type DecodedNetEnvelope, type MatchTickMsg, type NetEnvelopePayload,
  type PropPoseStateMsg, type RobotParametersStateMsg, type RoomCommandMsg, type WorldFrameMsg,
} from './ProtoCodec';
import {
  RemoteRobotSyncAdapter,
  type LocalRobotPoseInput, type NormalizedRemoteRobotPose, type RemoteSyncSource,
} from './RemoteRobotSyncAdapter';
import { HostMigrationController } from './HostMigrationController';
import { TurnCredentialResolver, turnCredentialResolver as defaultTurnResolver } from './TurnCredentialResolver';
import { RelayPool, relayPool as defaultRelayPool } from './RelayPool';
import {
  WebRtcLobbyDirectory, WebRtcRoomTransport, generateRoomCode,
  type PeerPathDiagnosis, type WebRtcRoomTransportOptions,
} from './WebRtcRoomTransport';
import {
  BroadcastChannelLobbyDirectory, BroadcastChannelRoomTransport, isBroadcastChannelAvailable,
  type BroadcastChannelConstructorLike,
} from './BroadcastChannelRoomTransport';
import { LocalEngineClient, localEngineClient as defaultLocalEngineClient } from './LocalEngineClient';
import { LanWsClient, probeLanServer } from './LanWsClient';
import { diagnoseMemberConnectionPath, type MemberPathBadgeSummary } from './WebRtcPathDiagnosis';
import {
  cloneMultiplayerSnapshot, createFallbackLanRoomEntry, createHostMember,
  createInitialMultiplayerSnapshot, createLanHostMember, evaluateSeatEligibility,
  hasSeatEligibilityChanged, mergeRoomDirectories, parseRoomShareCode, resolveCombinedRelays,
  safeNotifyListeners, saveMultiplayerLastSession, updateMemberDiagnosisList,
  type CustomRelayHints, type HostRoomOptions, type JoinRoomOptions,
  type MultiplayerSnapshot, type SeatEligibility, type UnifiedMultiplayerOptions,
} from './multiplayer/roomShareAndDirectory';
import {
  PeerAuthProtocol, buildHelloReqPayload, createPendingPeerMember,
  openLanWsClient, openWebRtcRoomTransport, type PeerAuthContext,
} from './multiplayer/peerAuthProtocol';
import {
  MultiplayerStateSync, applyDirectControlRuleToMembers, buildHostedLobbyEntry,
  buildHostedSnapshotPatch, buildIdleSnapshotPatch, buildJoinWebRtcSnapshotPatch,
  buildLanJoinSnapshotPatch, createMigrationControllerCallbacks,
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
  readonly remoteSync = new RemoteRobotSyncAdapter();

  private readonly identity: IdentityService;
  private readonly relays: RelayPool;
  private readonly turn: TurnCredentialResolver;
  private readonly engine: LocalEngineClient;
  private readonly webrtcStrategyLoader?: WebRtcRoomTransportOptions['strategyLoader'];
  private readonly enableBroadcastChannel: boolean;
  private readonly broadcastChannelName?: string;
  private readonly broadcastChannelImpl?: BroadcastChannelConstructorLike;
  private readonly hostMigration: HostMigrationController;
  private readonly peerAuth: PeerAuthProtocol;
  private readonly stateSync = new MultiplayerStateSync();

  private webrtcTransport: WebRtcRoomTransport | null = null;
  private bcTransport: BroadcastChannelRoomTransport | null = null;
  private lobbyDirectory: WebRtcLobbyDirectory | null = null;
  private bcLobbyDirectory: BroadcastChannelLobbyDirectory | null = null;
  private lanClient: LanWsClient | null = null;
  private lanHostRelayClient: LanWsClient | null = null;
  private hostedHasPassword = false;
  private localPeerId = '';
  private activePeerIds = new Set<string>();
  private webrtcRooms: RoomDirectoryEntry[] = [];
  private bcRooms: RoomDirectoryEntry[] = [];
  private mdnsRooms: RoomDirectoryEntry[] = [];
  private lanWsRooms: RoomDirectoryEntry[] = [];
  private snapshot: MultiplayerSnapshot;

  private readonly stateListeners = new Set<(snap: MultiplayerSnapshot) => void>();
  private readonly envelopeListeners = new Set<(peerId: string, channel: DataChannelIndex, envelope: DecodedNetEnvelope) => void>();
  private readonly worldFrameListeners = new Set<(frame: WorldFrameMsg, robots: NormalizedRemoteRobotPose[], source: RemoteSyncSource, peerId: string) => void>();
  private readonly matchTickListeners = new Set<(tick: MatchTickMsg, peerId: string) => void>();
  private readonly migrationEventListeners = new Set<(event: HostMigrationEvent) => void>();
  private readonly unsubscribers: Array<() => void> = [];

  constructor(options: UnifiedMultiplayerOptions = {}) {
    this.identity = options.identityService ?? defaultIdentityService;
    this.relays = options.relayPool ?? defaultRelayPool;
    this.turn = options.turnResolver ?? defaultTurnResolver;
    this.engine = options.localEngineClient ?? defaultLocalEngineClient;
    this.webrtcStrategyLoader = options.webrtcStrategyLoader;
    this.enableBroadcastChannel = options.enableBroadcastChannel ?? (options.webrtcStrategyLoader === undefined);
    this.broadcastChannelName = options.broadcastChannelName;
    this.broadcastChannelImpl = options.BroadcastChannelImpl;
    this.peerAuth = new PeerAuthProtocol(this.identity);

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
        sendControlFrame: (ch, bytes, target) => this.sendRawChannelBytes(ch, bytes, target),
        requestIceRestart: (ids) => this.webrtcTransport?.requestIceRestart(ids),
        recordWorldSequence: (seq) => this.hostMigration.recordWorldSequence(seq),
        getMigrationSnapshot: () => this.hostMigration.getSnapshot(),
        updateSnapshot: (patch) => this.updateSnapshot(patch),
        notifyMigrationEvent: (ev) => safeNotifyListeners(this.migrationEventListeners, (l) => l(ev)),
      }),
    });

    const engineSnap = this.engine.getSnapshot();
    this.mdnsRooms = [...engineSnap.lanRooms];
    this.snapshot = createInitialMultiplayerSnapshot(this.mdnsRooms, engineSnap.capabilities, this.hostMigration.getSnapshot());

    this.unsubscribers.push(
      this.engine.subscribe((snap) => {
        this.mdnsRooms = snap.lanRooms;
        this.recomputeSeatEligibility(snap.capabilities);
        this.rebuildDirectory();
      }),
      this.engine.onLanRooms((rooms) => { this.mdnsRooms = rooms; this.rebuildDirectory(); }),
      this.engine.onNetRelay((ev) => this.sendRawChannelBytes(ev.channel, ev.data, ev.peerId)),
    );
  }

  getSnapshot(): MultiplayerSnapshot { return cloneMultiplayerSnapshot(this.snapshot); }
  getRemoteRobotSyncAdapter(): RemoteRobotSyncAdapter { return this.remoteSync; }
  getHostMigrationController(): HostMigrationController { return this.hostMigration; }
  getHostMigrationSnapshot(): HostMigrationSnapshot { return this.hostMigration.getSnapshot(); }
  getMemberPathBadges(): MemberPathBadgeSummary[] { return this.snapshot.members.map((m) => diagnoseMemberConnectionPath(m)); }
  getActiveIdentity(): LocalIdentityRecord | null { return this.identity.getIdentity(); }

  getSelfPeerId(): string {
    return this.localPeerId || this.webrtcTransport?.selfId || this.bcTransport?.selfId || this.identity.getIdentity()?.publicPlayerId || 'local';
  }

  getConnectedPeerIds(): string[] {
    return Array.from(this.activePeerIds);
  }

  subscribe(l: (snap: MultiplayerSnapshot) => void): () => void { this.stateListeners.add(l); return () => this.stateListeners.delete(l); }
  onEnvelope(l: (peerId: string, channel: DataChannelIndex, envelope: DecodedNetEnvelope) => void): () => void { this.envelopeListeners.add(l); return () => this.envelopeListeners.delete(l); }
  onWorldFrame(l: (frame: WorldFrameMsg, robots: NormalizedRemoteRobotPose[], source: RemoteSyncSource, peerId: string) => void): () => void { this.worldFrameListeners.add(l); return () => this.worldFrameListeners.delete(l); }
  onMatchTick(l: (tick: MatchTickMsg, peerId: string) => void): () => void { this.matchTickListeners.add(l); return () => this.matchTickListeners.delete(l); }
  onHostMigrationEvent(l: (event: HostMigrationEvent) => void): () => void { this.migrationEventListeners.add(l); return () => this.migrationEventListeners.delete(l); }

  async startLobbyDiscovery(): Promise<void> {
    if (!this.lobbyDirectory) {
      const iceConfig = await this.turn.resolve({ peerId: this.identity.getIdentity()?.publicPlayerId ?? 'lobby' });
      this.lobbyDirectory = new WebRtcLobbyDirectory({
        iceServers: iceConfig.iceServers,
        mqttRelayUrls: this.relays.getEnabledUrls('mqtt'),
        nostrRelayUrls: this.relays.getEnabledUrls('nostr'),
        strategyLoader: this.webrtcStrategyLoader,
      });
      this.lobbyDirectory.subscribe((rooms) => { this.webrtcRooms = rooms; this.rebuildDirectory(); });
      await this.lobbyDirectory.start();
    }
    if (this.enableBroadcastChannel && !this.bcLobbyDirectory && isBroadcastChannelAvailable(this.broadcastChannelImpl)) {
      this.bcLobbyDirectory = new BroadcastChannelLobbyDirectory({
        channelName: this.broadcastChannelName,
        BroadcastChannelImpl: this.broadcastChannelImpl,
      });
      this.bcLobbyDirectory.subscribe((rooms) => { this.bcRooms = rooms; this.rebuildDirectory(); });
      await this.bcLobbyDirectory.start();
    }
    if (this.engine.isConnected()) void this.engine.requestLanDiscovery().catch(() => {});
  }

  async stopLobbyDiscovery(): Promise<void> {
    if (this.lobbyDirectory) {
      await this.lobbyDirectory.stop();
      this.lobbyDirectory = null;
    }
    if (this.bcLobbyDirectory) {
      await this.bcLobbyDirectory.stop();
      this.bcLobbyDirectory = null;
    }
    this.webrtcRooms = [];
    this.bcRooms = [];
    this.rebuildDirectory();
  }

  async probeManualLanHost(lanAddress: string, lanPort: number): Promise<RoomDirectoryEntry | null> {
    const res = await probeLanServer(lanAddress, lanPort);
    if (!res.reachable) return null;
    const entry = res.roomEntry ?? createFallbackLanRoomEntry(lanAddress, lanPort, res.rttMs);
    this.lanWsRooms = [...this.lanWsRooms.filter((r) => r.roomId !== entry.roomId), entry];
    this.rebuildDirectory();
    return entry;
  }

  async hostRoom(options: HostRoomOptions): Promise<MultiplayerSnapshot> {
    const id = this.requireIdentity();
    await this.leaveRoom();

    const roomCode = options.roomCode ?? generateRoomCode();
    const roomId = `room_${roomCode}_${Date.now().toString(36)}`;
    const rules: LobbyRules = { ...DEFAULT_LOBBY_RULES, ...options.rules };
    const format = options.format ?? '3V3';
    const maxMembers = options.maxMembers ?? (format === '7V7' ? 14 : format === '3V3' ? 6 : 2);
    const allowJoin = options.allowJoin !== false;
    const publicVisible = allowJoin && options.broadcastInLobby !== false;
    this.hostedHasPassword = Boolean(options.password);
    const iceConfig = await this.turn.resolve({ peerId: id.publicPlayerId });
    const caps = this.engine.getCapabilities();
    const seatEligibility = evaluateSeatEligibility(rules, caps);
    const hostMember = createHostMember(id, seatEligibility, caps.localEngineConnected);

    this.updateSnapshot(
      buildHostedSnapshotPatch({
        roomId, roomCode, format, maxMembers, allowJoin, publicVisible, rules, seatEligibility, hostMember, iceConfig,
        robotParameters: this.stateSync.initForHostedRoom(options.robotParameters), options,
      }),
    );
    this.stateSync.setLatestRoomMetaFromSnapshot(this.snapshot);
    this.hostMigration.startAsOriginalHost({ roomId, roomCode, selfPeerId: 'host', selfPublicId: id.publicPlayerId });

    const realSelfPeerId = await this.connectRoomTransports(roomCode, options.password, iceConfig.iceServers, options.customRelays, id);
    this.applySelfPeerId(realSelfPeerId);
    this.stateSync.setLatestRoomMetaFromSnapshot(this.snapshot);

    if (publicVisible) {
      if (!this.lobbyDirectory && !this.bcLobbyDirectory) await this.startLobbyDiscovery();
      const hostedEntry = buildHostedLobbyEntry({
        roomId, roomCode, hostName: id.displayName, format, maxMembers,
        allowDirectControl: rules.allowDirectControl, options,
      });
      this.lobbyDirectory?.setHostedRoom(hostedEntry);
      this.bcLobbyDirectory?.setHostedRoom(hostedEntry);
    }

    // Notify local SimMaster.Engine to advertise mDNS / LAN room info and attach LAN WS host relay if active.
    this.notifyEngineLanHostRoom();
    void this.tryAttachHostLanWsRelay();

    saveMultiplayerLastSession(this.identity, {
      roomId, roomCode, roomName: options.roomName, role: hostMember.role,
      robotId: hostMember.robotId, profileId: hostMember.profileId, source: 'webrtc-public',
    });
    this.updateSnapshot({ status: 'connected', hostMigration: this.hostMigration.getSnapshot() });
    return this.getSnapshot();
  }

  async joinRoomByCode(codeOrShareCode: string, options: JoinRoomOptions = {}): Promise<MultiplayerSnapshot> {
    const id = this.requireIdentity();
    const parsed = parseRoomShareCode(codeOrShareCode);
    if (!parsed) throw new Error(`Invalid room code or share code: "${codeOrShareCode}"`);
    await this.leaveRoom();

    const iceConfig = await this.turn.resolve({ peerId: id.publicPlayerId });
    const initialRules = options.initialRoomMeta?.rules;
    const initialEligibility = initialRules ? evaluateSeatEligibility(initialRules, this.engine.getCapabilities()) : undefined;
    this.updateSnapshot(
      buildJoinWebRtcSnapshotPatch(parsed, iceConfig, {
        ...options.initialRoomMeta,
        hasPassword: options.initialRoomMeta?.hasPassword ?? Boolean(options.password),
        seatEligibility: initialEligibility,
      }),
    );
    this.hostMigration.startAsMember({
      roomId: `room_${parsed.roomCode}`, roomCode: parsed.roomCode,
      selfPeerId: id.publicPlayerId, selfPublicId: id.publicPlayerId,
    });

    const realSelfPeerId = await this.connectRoomTransports(
      parsed.roomCode, options.password, iceConfig.iceServers,
      { mqtt: parsed.customMqttRelays, nostr: parsed.customNostrRelays }, id,
    );
    this.applySelfPeerId(realSelfPeerId);

    saveMultiplayerLastSession(this.identity, {
      roomId: `room_${parsed.roomCode}`, roomCode: parsed.roomCode,
      roomName: this.snapshot.roomName || `Room ${parsed.roomCode}`,
      role: this.snapshot.seatEligibility.forcedRole,
      robotId: this.snapshot.seatEligibility.canJoinCombatSeat ? (options.preferredRobotId ?? 0) : 0,
      profileId: options.profileId ?? 'wheel_leg', source: 'webrtc-public',
    });
    this.updateSnapshot({
      status: this.snapshot.status === 'error' ? 'error' : 'connected',
      hostMigration: this.hostMigration.getSnapshot(),
    });
    return this.getSnapshot();
  }

  async joinDirectoryRoom(entry: RoomDirectoryEntry, options: JoinRoomOptions = {}): Promise<MultiplayerSnapshot> {
    const id = this.requireIdentity();
    const nextRules: LobbyRules = { ...this.snapshot.rules, allowDirectControl: entry.allowDirectControl };
    const seatEligibility = evaluateSeatEligibility(nextRules, this.engine.getCapabilities());

    if ((entry.source === 'lan-ws' || entry.source === 'mdns-offline') && entry.lanAddress && entry.lanPort) {
      await this.leaveRoom();
      this.localPeerId = id.publicPlayerId;
      this.updateSnapshot(buildLanJoinSnapshotPatch(entry, nextRules, seatEligibility));
      this.lanClient = await openLanWsClient({
        lanAddress: entry.lanAddress, lanPort: entry.lanPort, identity: id, roomCode: entry.roomCode,
        localEngineConnected: this.engine.getCapabilities().localEngineConnected, clientId: this.engine.clientId,
        onChannelFrame: (ch, payload) => void this.handleTransportBytes('lan-host', ch, payload),
        onRttUpdate: (rttMs) => this.updatePeerDiagnosis('lan-host', { path: 'offline-lan', rttMs, inspectedAtMs: Date.now() }),
        onDisconnected: (client, err) => {
          // Transient network blips MUST NEVER kick the player out of the room to idle/main menu.
          // Only explicit `MembershipEnded` or `leaveRoom()` exits the room cleanly.
          if (this.lanClient === client) {
            this.updateSnapshot({
              status: 'error',
              lastError: err ?? 'LAN_TRANSPORT_DISCONNECTED',
              members: this.snapshot.members.map((m) => (m.peerId === 'lan-host' ? { ...m, isOnline: false } : m)),
            });
          }
        },
      });
      this.updateSnapshot({ members: [createLanHostMember(entry)], status: 'connected' });
      saveMultiplayerLastSession(this.identity, {
        roomId: entry.roomId, roomCode: entry.roomCode, roomName: entry.roomName,
        role: seatEligibility.forcedRole,
        robotId: seatEligibility.canJoinCombatSeat ? (options.preferredRobotId ?? 0) : 0,
        profileId: options.profileId ?? 'wheel_leg', source: entry.source,
        lanAddress: entry.lanAddress, lanPort: entry.lanPort,
      });
      return this.getSnapshot();
    }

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
    const merged: LobbyRules = { ...this.snapshot.rules, ...rules };
    const eligibility = evaluateSeatEligibility(merged, this.engine.getCapabilities());
    const members = applyDirectControlRuleToMembers(
      this.snapshot.members, merged.allowDirectControl, this.identity.getIdentity()?.publicPlayerId, this.snapshot.isHost,
    );
    const robotParameters = this.stateSync.resolveEffectiveRobotParameters(this.snapshot.isHost, merged.followHostRobotParams);
    this.updateSnapshot({ rules: merged, seatEligibility: eligibility, members, robotParameters });
    if (this.snapshot.isHost && this.snapshot.transportKind === 'webrtc') {
      this.broadcastHostRoomMetaAndCheckpoint();
      this.syncHostedLobbyBeacon();
    }
    return eligibility;
  }

  setRoomAccess(patch: { allowJoin?: boolean; publicVisible?: boolean }): { allowJoin: boolean; publicVisible: boolean } {
    const nextAllowJoin = patch.allowJoin ?? this.snapshot.allowJoin;
    // Toggling `allowJoin` off cascades `publicVisible` off and preserves all existing online members.
    const nextPublicVisible = nextAllowJoin ? (patch.publicVisible ?? this.snapshot.publicVisible) : false;
    this.updateSnapshot({ allowJoin: nextAllowJoin, publicVisible: nextPublicVisible });
    if (this.snapshot.isHost && this.snapshot.transportKind === 'webrtc') {
      this.broadcastHostRoomMetaAndCheckpoint();
      this.syncHostedLobbyBeacon();
      this.notifyEngineLanHostRoom();
    }
    return { allowJoin: nextAllowJoin, publicVisible: nextPublicVisible };
  }

  updateArena(arenaId: ArenaId, venueId?: VenueId): boolean {
    const format = arenaId === 'rmuc2027_7v7' ? '7V7' : arenaId === 'rmul2027_3v3' ? '3V3' : arenaId === 'rmul2027_1v1' ? '1V1' : 'LAB';
    const maxMembers = format === '7V7' ? 14 : format === '3V3' ? 6 : 2;
    this.updateSnapshot({
      arenaId,
      ...(venueId ? { venueId } : {}),
      format,
      maxMembers,
    });
    if (this.snapshot.isHost && this.snapshot.transportKind === 'webrtc') {
      this.broadcastHostRoomMetaAndCheckpoint();
      this.syncHostedLobbyBeacon();
      this.notifyEngineLanHostRoom();
      return true;
    }
    return false;
  }

  setReady(ready: boolean): boolean {
    if (!this.snapshot.roomId || this.snapshot.status === 'idle') return false;
    const selfId = this.getSelfPeerId();
    if (this.snapshot.isHost) {
      this.updateSnapshot({
        members: this.snapshot.members.map((m) => (m.peerId === selfId ? { ...m, isReady: ready } : m)),
      });
      this.broadcastHostRoomMetaAndCheckpoint();
      return true;
    }
    this.updateSnapshot({
      members: this.snapshot.members.map((m) => (m.peerId === selfId ? { ...m, isReady: ready } : m)),
    });
    return this.sendRoomCommandToHost({ kind: RoomCommandKind.SET_READY, flag: ready });
  }

  selectSeat(robotId: number, role: 0 | 1): { ok: boolean; reason?: string } {
    const isSpec = role === 1 || robotId <= 0;
    const targetRole: 0 | 1 = isSpec ? 1 : 0;
    const targetRobotId = isSpec ? 0 : robotId;

    if (targetRole === 0 && !this.snapshot.seatEligibility.canJoinCombatSeat) {
      return {
        ok: false,
        reason: this.snapshot.seatEligibility.guidanceMessage ?? 'DIRECT_CONTROL_DISABLED',
      };
    }

    if (!this.snapshot.roomId || this.snapshot.status === 'idle') {
      return { ok: true };
    }

    const selfId = this.getSelfPeerId();
    if (targetRole === 0) {
      const occupiedByOther = this.snapshot.members.some(
        (m) => m.peerId !== selfId && m.isOnline && m.role === 0 && m.robotId === targetRobotId,
      );
      if (occupiedByOther) {
        return { ok: false, reason: `席位 #${targetRobotId} 已被其他选手占用` };
      }
    }

    if (this.snapshot.isHost) {
      this.updateSnapshot({
        members: this.snapshot.members.map((m) =>
          m.peerId === selfId ? { ...m, role: targetRole, robotId: targetRobotId } : m,
        ),
      });
      this.broadcastHostRoomMetaAndCheckpoint();
      return { ok: true };
    }

    this.updateSnapshot({
      members: this.snapshot.members.map((m) =>
        m.peerId === selfId ? { ...m, role: targetRole, robotId: targetRobotId } : m,
      ),
    });
    this.sendRoomCommandToHost({
      kind: RoomCommandKind.SEAT_UPDATE,
      value: targetRobotId,
      flag: targetRole === 1,
    });
    return { ok: true };
  }

  renameSelf(displayName: string): boolean {
    const clean = displayName.trim().slice(0, 32);
    if (!clean || !this.snapshot.roomId || this.snapshot.status === 'idle') return false;
    const selfId = this.getSelfPeerId();
    this.updateSnapshot({
      members: this.snapshot.members.map((m) => (m.peerId === selfId ? { ...m, displayName: clean } : m)),
    });
    if (this.snapshot.isHost) {
      this.broadcastHostRoomMetaAndCheckpoint();
      this.syncHostedLobbyBeacon();
      return true;
    }
    return this.sendRoomCommandToHost({ kind: RoomCommandKind.RENAME_MEMBER, text: clean });
  }

  setMemberAdmin(peerId: string, isAdmin: boolean): boolean {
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
    if (!this.snapshot.isHost || !this.snapshot.roomId) return false;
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
    if (!this.snapshot.isHost || !targetPeerId || !this.snapshot.roomId) return false;
    const selfId = this.getSelfPeerId();
    const target = this.snapshot.members.find((m) => m.peerId === targetPeerId);
    if (!target || !target.isOnline || target.peerId === selfId || !target.publicPlayerId) return false;

    const ok = this.hostMigration.transferAuthorityToPeer(
      targetPeerId,
      target.publicPlayerId,
      target.displayName,
    );
    if (!ok) return false;

    this.updateSnapshot({
      isHost: false,
      members: this.snapshot.members.map((m) =>
        m.peerId === targetPeerId
          ? { ...m, isOwner: true, isOriginalOwner: true, isActingHost: true, isAdmin: true }
          : m.peerId === selfId || m.isOwner
            ? { ...m, isOwner: false, isOriginalOwner: false, isActingHost: false, isAdmin: true }
            : { ...m, isOwner: false, isOriginalOwner: false, isActingHost: false },
      ),
      hostMigration: this.hostMigration.getSnapshot(),
    });
    this.lobbyDirectory?.setHostedRoom(null);
    this.bcLobbyDirectory?.setHostedRoom(null);
    return true;
  }

  kickMember(peerId: string): boolean {
    if (!peerId || !this.snapshot.roomId) return false;
    if (this.snapshot.isHost) {
      return this.kickPeer(peerId);
    }
    const selfId = this.getSelfPeerId();
    const selfMember = this.snapshot.members.find(
      (m) => m.peerId === selfId || (this.identity.getIdentity() && m.publicPlayerId === this.identity.getIdentity()?.publicPlayerId),
    );
    const target = this.snapshot.members.find((m) => m.peerId === peerId);
    if (!selfMember?.isAdmin || !target || target.isOwner || target.isAdmin || target.peerId === selfId) {
      return false;
    }
    return this.sendRoomCommandToHost({ kind: RoomCommandKind.KICK_MEMBER, targetPeerId: peerId });
  }

  kickPeer(peerId: string): boolean {
    if (!this.snapshot.isHost || !peerId) return false;
    const target = this.snapshot.members.find((m) => m.peerId === peerId);
    if (!target || target.isOwner) return false;
    const code = target.role !== 0 ? MembershipEndCode.KICKED_SPECTATOR : MembershipEndCode.KICKED;
    this.sendEnvelope({ membershipEnded: { code } }, peerId);
    this.peerAuth.handlePeerLeave(peerId);
    this.updateSnapshot({ members: this.snapshot.members.filter((m) => m.peerId !== peerId) });
    if (this.snapshot.transportKind === 'webrtc') {
      this.broadcastHostRoomMetaAndCheckpoint();
      this.syncHostedLobbyBeacon();
    }
    return true;
  }

  updateRobotParameters(params: RobotParametersStateMsg): boolean {
    this.stateSync.updateLocalRobotParameters(params, this.snapshot.isHost);
    const effective = this.stateSync.resolveEffectiveRobotParameters(this.snapshot.isHost, this.snapshot.rules.followHostRobotParams);
    this.updateSnapshot({ robotParameters: effective });
    if (this.snapshot.isHost && this.snapshot.transportKind === 'webrtc') {
      this.broadcastHostRoomMetaAndCheckpoint();
      return true;
    }
    return false;
  }

  sendLocalRobotPose(input: LocalRobotPoseInput): boolean {
    const clientFrame = this.remoteSync.encodeLocalClientFrame(input);
    const source: RemoteSyncSource = this.snapshot.transportKind === 'lan-ws' ? 'lan-ws' : 'webrtc';
    this.remoteSync.ingestClientFrame(clientFrame, Date.now(), source, this.getSelfPeerId());
    if (this.snapshot.transportKind === 'lan-ws' && this.lanClient) return this.lanClient.sendEnvelope({ clientFrame }, 0);
    if (this.hasActiveRoomTransport()) {
      if (this.snapshot.isHost) return this.broadcastWorldFrame(input.includeJoints ?? true);
      return this.sendEnvelope({ clientFrame }, this.hostMigration.getSnapshot().actingHostPeerId ?? undefined);
    }
    return false;
  }

  broadcastWorldFrame(includeJoints = true): boolean {
    if (!this.snapshot.isHost || !this.hasActiveRoomTransport()) return false;
    return this.sendEnvelope({ worldFrame: this.remoteSync.buildWorldFrameFromTracks({ includeJoints }) });
  }

  publishAuthoritativeMatchTick(tick: MatchTickMsg): boolean {
    this.stateSync.recordMatchTickState(tick, (seq) => this.hostMigration.recordWorldSequence(seq));
    if (this.snapshot.isHost && this.snapshot.transportKind === 'webrtc' && !this.hostMigration.isMutationFrozen()) {
      return this.sendEnvelope({ matchTick: tick });
    }
    return false;
  }

  publishAuthoritativePropOverride(prop: PropPoseStateMsg): boolean {
    this.stateSync.mergePropState(prop);
    if (this.snapshot.isHost && this.snapshot.transportKind === 'webrtc' && !this.hostMigration.isMutationFrozen()) {
      const ok = this.sendEnvelope({ propOverride: { state: prop } });
      this.hostMigration.broadcastCheckpoint();
      return ok;
    }
    return false;
  }

  requestOriginalHostReturn(): boolean { return this.hostMigration.requestOriginalHostReturn(); }

  sendEnvelope(payload: NetEnvelopePayload, targetPeerId?: string): boolean {
    const bytes = encodeEnvelope(payload);
    const channel = getChannelForEnvelope(getEnvelopePayloadKind(payload));
    if (this.snapshot.transportKind === 'lan-ws' && this.lanClient) return this.lanClient.sendChannel(channel, bytes);
    if (this.hasActiveRoomTransport()) {
      this.sendRawChannelBytes(channel, bytes, targetPeerId);
      return true;
    }
    return false;
  }

  async closeRoom(): Promise<void> {
    if (this.snapshot.isHost && this.snapshot.transportKind === 'webrtc' && this.hasActiveRoomTransport()) {
      this.sendEnvelope({ membershipEnded: { code: MembershipEndCode.HOST_CLOSED } });
    }
    await this.leaveRoom();
  }

  async leaveRoom(): Promise<void> {
    const wasHost = this.snapshot.isHost;
    this.peerAuth.clear();
    this.hostMigration.stop();
    this.remoteSync.clear();
    this.stateSync.clear();
    this.hostedHasPassword = false;
    this.localPeerId = '';
    this.activePeerIds.clear();

    if (wasHost) {
      this.lobbyDirectory?.setHostedRoom(null);
      this.bcLobbyDirectory?.setHostedRoom(null);
      if (this.engine.isConnected()) {
        void this.engine.sendRequest<Record<string, never>, unknown>('lan.stopHost', {}, 1500).catch(() => {});
      }
    }
    if (this.webrtcTransport) { await this.webrtcTransport.close(); this.webrtcTransport = null; }
    if (this.bcTransport) { await this.bcTransport.close(); this.bcTransport = null; }
    if (this.lanHostRelayClient) {
      const hostRelay = this.lanHostRelayClient;
      this.lanHostRelayClient = null;
      hostRelay.disconnect();
    }
    if (this.lanClient) {
      const client = this.lanClient;
      this.lanClient = null;
      client.disconnect();
    }
    this.updateSnapshot(
      buildIdleSnapshotPatch(
        this.hostMigration.getSnapshot(),
        this.engine.getCapabilities(),
        this.stateSync.getLocalRobotParametersCopy(),
      ),
    );
  }

  async dispose(): Promise<void> {
    await this.leaveRoom();
    await this.stopLobbyDiscovery();
    for (const unsub of this.unsubscribers) unsub();
    this.unsubscribers.length = 0;
    this.stateListeners.clear(); this.envelopeListeners.clear();
    this.worldFrameListeners.clear(); this.matchTickListeners.clear(); this.migrationEventListeners.clear();
  }

  private hasActiveRoomTransport(): boolean {
    return Boolean(this.webrtcTransport || this.bcTransport?.isActive || this.lanHostRelayClient?.isConnected());
  }

  private sendRoomCommandToHost(cmd: RoomCommandMsg): boolean {
    const target = this.snapshot.transportKind === 'lan-ws'
      ? undefined
      : (this.hostMigration.getSnapshot().actingHostPeerId ?? undefined);
    return this.sendEnvelope({ roomCommand: cmd }, target);
  }

  private broadcastHostRoomMetaAndCheckpoint(): void {
    if (!this.snapshot.isHost || !this.hasActiveRoomTransport()) return;
    this.sendEnvelope({ roomMeta: this.stateSync.bumpAndBuildRoomMeta(this.snapshot) });
    this.hostMigration.broadcastCheckpoint();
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
    if (this.snapshot.isHost && this.snapshot.members.some((m) => m.peerId === 'host' || m.peerId === prevSelfId)) {
      this.updateSnapshot({
        members: this.snapshot.members.map((m) =>
          m.peerId === 'host' || m.peerId === prevSelfId ? { ...m, peerId: realSelfPeerId } : m,
        ),
      });
    }
  }

  private async connectRoomTransports(
    roomCode: string, password: string | undefined, iceServers: RTCIceServer[],
    customRelays: CustomRelayHints | undefined, identity: LocalIdentityRecord,
  ): Promise<string> {
    const { mqttRelayUrls, nostrRelayUrls } = resolveCombinedRelays(customRelays, this.relays);

    let webrtcErr: unknown = null;
    try {
      await openWebRtcRoomTransport({
        roomCode, password, iceServers, mqttRelayUrls, nostrRelayUrls, strategyLoader: this.webrtcStrategyLoader,
        onAssign: (t) => { this.webrtcTransport = t; },
        onSelfIdReady: (selfId) => this.applySelfPeerId(selfId),
        onPeerJoin: (peerId) => this.handleTransportPeerJoin(peerId, roomCode, identity),
        onPeerLeave: (peerId) => this.handleTransportPeerLeave(peerId),
        onMessage: (peerId, ch, bytes) => void this.handleTransportBytes(peerId, ch, bytes),
        onPeerPathUpdated: (peerId, diagnosis) => this.handlePeerPathDiagnosis(peerId, diagnosis),
      });
    } catch (err) {
      webrtcErr = err;
      this.webrtcTransport = null;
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
          onPeerJoin: (peerId) => this.handleTransportPeerJoin(peerId, roomCode, identity),
          onPeerLeave: (peerId) => this.handleTransportPeerLeave(peerId),
          onMessage: (peerId, ch, bytes) => void this.handleTransportBytes(peerId, ch, bytes),
          onPeerPathUpdated: (peerId, diagnosis) => this.handlePeerPathDiagnosis(peerId, diagnosis),
        },
      );
      this.bcTransport = bc;
      if (!this.localPeerId) this.applySelfPeerId(bc.selfId);
      await bc.connect();
      bcStarted = bc.isActive;
    }

    if (!this.webrtcTransport && !bcStarted) {
      throw webrtcErr instanceof Error ? webrtcErr : new Error('No room transport could be initialized');
    }

    return this.webrtcTransport?.selfId || this.bcTransport?.selfId || identity.publicPlayerId;
  }

  private sendRawChannelBytes(channel: DataChannelIndex, bytes: Uint8Array, targetPeerId?: string): void {
    if (this.snapshot.transportKind === 'lan-ws' && this.lanClient) {
      this.lanClient.sendChannel(channel, bytes);
      return;
    }

    if (targetPeerId) {
      if (this.bcTransport?.hasPeer(targetPeerId)) {
        this.bcTransport.send(channel, bytes, targetPeerId);
        return;
      }
      if (targetPeerId === 'lan-client' && this.lanHostRelayClient?.isConnected()) {
        this.lanHostRelayClient.sendChannel(channel, bytes);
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
      if (this.bcTransport?.isActive) {
        for (const peerId of webrtcPeers) {
          if (!this.bcTransport.hasPeer(peerId)) {
            this.webrtcTransport.send(channel, bytes, peerId);
          }
        }
      } else {
        this.webrtcTransport.send(channel, bytes);
      }
    }
    if (this.lanHostRelayClient?.isConnected()) {
      this.lanHostRelayClient.sendChannel(channel, bytes);
    }
  }

  private getCombinedConnectedPeerRtts(): Record<string, number> {
    const merged: Record<string, number> = {
      ...(this.webrtcTransport?.getConnectedPeerRtts() ?? {}),
    };
    if (this.bcTransport?.isActive) {
      for (const [peerId, rtt] of Object.entries(this.bcTransport.getConnectedPeerRtts())) {
        merged[peerId] = rtt;
      }
    }
    return merged;
  }

  private handlePeerPathDiagnosis(peerId: string, diagnosis: PeerPathDiagnosis): void {
    this.updatePeerDiagnosis(peerId, diagnosis);
    const actingHost = this.hostMigration.getSnapshot().actingHostPeerId;
    if (!this.snapshot.isHost && (!actingHost || actingHost === peerId)) {
      this.updateSnapshot({ localConnectionPath: diagnosis.path });
    }
  }

  private handleTransportPeerJoin(peerId: string, roomCode: string, identity: LocalIdentityRecord): void {
    if (this.activePeerIds.has(peerId)) return;
    this.activePeerIds.add(peerId);

    if (this.snapshot.isHost) {
      if (!this.snapshot.members.some((m) => m.peerId === peerId)) {
        this.updateSnapshot({ members: [...this.snapshot.members, createPendingPeerMember(peerId, this.snapshot.rules.allowDirectControl)] });
      }
    } else {
      const helloBytes = encodeEnvelope(buildHelloReqPayload(identity, roomCode, this.engine.getCapabilities().localEngineConnected, this.engine.clientId));
      this.sendRawChannelBytes(3, helloBytes, peerId);
    }
    this.hostMigration.handlePeerJoin(peerId);
  }

  private handleTransportPeerLeave(peerId: string): void {
    // Only mark peer departed once disconnected from BOTH WebRTC and BroadcastChannel.
    const stillOnWebRtc = this.webrtcTransport?.getPeerIds().includes(peerId) ?? false;
    const stillOnBc = this.bcTransport?.hasPeer(peerId) ?? false;
    if (stillOnWebRtc || stillOnBc) return;
    if (!this.activePeerIds.delete(peerId)) return;

    this.peerAuth.handlePeerLeave(peerId);
    const nextMembers = this.snapshot.members.filter((m) => m.peerId !== peerId);
    if (nextMembers.length !== this.snapshot.members.length) this.updateSnapshot({ members: nextMembers });
    this.hostMigration.handlePeerLeave(peerId);
    if (this.snapshot.isHost && this.snapshot.transportKind === 'webrtc') {
      this.broadcastHostRoomMetaAndCheckpoint();
      this.syncHostedLobbyBeacon();
    }
  }

  private updatePeerDiagnosis(peerId: string, diagnosis: PeerPathDiagnosis): void {
    this.updateSnapshot({ members: updateMemberDiagnosisList(this.snapshot.members, peerId, diagnosis.path, diagnosis.rttMs) });
  }

  private handleInboundRoomCommand(senderPeerId: string, cmd: RoomCommandMsg): void {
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
        this.updateSnapshot({
          members: this.snapshot.members.map((m) =>
            m.peerId === senderPeerId ? { ...m, role: targetRole, robotId: targetRobotId } : m,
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

  private notifyEngineLanHostRoom(): void {
    if (!this.snapshot.isHost || !this.engine.isConnected() || !this.snapshot.roomId) return;
    const lanWeb = this.engine.getSnapshot().lanWebServer;
    const payload: LanHostRoomPayload = {
      roomId: this.snapshot.roomId,
      roomName: this.snapshot.roomName,
      ...(lanWeb?.enabled && lanWeb.port > 0 ? { port: lanWeb.port } : {}),
      arenaId: this.snapshot.arenaId,
      format: this.snapshot.format,
      memberCount: Math.max(1, this.snapshot.members.filter((m) => m.isOnline).length),
      hasPassword: this.hostedHasPassword,
      roomCode: this.snapshot.roomCode,
      lanVisible: this.snapshot.allowJoin,
    };
    void this.engine.sendRequest<LanHostRoomPayload, unknown>('lan.hostRoom', payload, 1500).catch(() => {});
    if (this.lanHostRelayClient?.isConnected()) {
      this.publishHostLanRoomInfo(this.lanHostRelayClient);
    }
  }

  private async tryAttachHostLanWsRelay(): Promise<void> {
    if (!this.snapshot.isHost || !this.engine.isConnected()) return;
    const lanWeb = this.engine.getSnapshot().lanWebServer;
    if (!lanWeb?.enabled || lanWeb.port <= 0) return;

    const relay = new LanWsClient(
      { wsPath: '/lan-room', connectTimeoutMs: 2500 },
      {
        onChannelFrame: (ch, payload) => {
          void this.handleTransportBytes('lan-client', ch, payload);
        },
        onStateChange: (state) => {
          if (state === 'disconnected' && this.lanHostRelayClient === relay) {
            this.lanHostRelayClient = null;
          }
        },
      },
    );
    try {
      await relay.connect('127.0.0.1', lanWeb.port);
      if (!this.snapshot.isHost) {
        relay.disconnect();
        return;
      }
      this.lanHostRelayClient = relay;
      this.publishHostLanRoomInfo(relay);
    } catch {
      relay.disconnect();
    }
  }

  private publishHostLanRoomInfo(relay: LanWsClient): void {
    const hostName = this.identity.getIdentity()?.displayName ?? 'Host';
    relay.sendControl('lan.roomInfo', {
      roomId: this.snapshot.roomId,
      roomCode: this.snapshot.roomCode,
      roomName: this.snapshot.roomName,
      hostName,
      hostPeerId: this.getSelfPeerId(),
      arenaId: this.snapshot.arenaId,
      venueId: this.snapshot.venueId,
      format: this.snapshot.format,
      maxMembers: this.snapshot.maxMembers,
      hasPassword: this.hostedHasPassword,
      allowDirectControl: this.snapshot.rules.allowDirectControl,
    });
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
      sendCh3Bytes: (bytes, peerId) => this.sendRawChannelBytes(3, bytes, peerId),
      updateMembersAndError: (patch) => this.updateSnapshot(patch),
      onHostPeerAccepted: (peerId) => {
        // Ordered Ch3 heartbeat + checkpoint guarantees client binds actingHostPeerId before first checkpoint/roomMeta.
        this.hostMigration.broadcastHostHeartbeat(peerId, 3);
        this.hostMigration.broadcastCheckpoint(peerId);
      },
      onHostPeerVerified: (peerId) => {
        this.sendEnvelope({ roomMeta: this.stateSync.bumpAndBuildRoomMeta(this.snapshot) }, peerId);
        this.hostMigration.broadcastCheckpoint();
        this.syncHostedLobbyBeacon();
        this.notifyEngineLanHostRoom();
      },
    };
  }

  private handleTransportBytes(peerId: string, channel: DataChannelIndex, bytes: Uint8Array): Promise<void> {
    return this.peerAuth.dispatchInboundBytes(
      {
        isHost: this.snapshot.isHost, transportKind: this.snapshot.transportKind, engineConnected: this.engine.isConnected(),
        relayToEngine: (p, ch, b) => this.engine.relayWebRtcFrame(p, ch, b),
        handleMigrationControl: (p, m) => this.hostMigration.handleControlMessage(p, m),
        getPeerAuthContext: () => this.peerAuthContext(), remoteSync: this.remoteSync,
        acceptMatchTick: (t) => this.stateSync.acceptInboundMatchTick(t, (seq) => this.hostMigration.recordWorldSequence(seq)),
        mergePropState: (prop) => this.stateSync.mergePropState(prop), acceptRoomMeta: (meta) => this.stateSync.acceptInboundRoomMeta(meta),
        applyRoomMeta: (patch) => this.updateSnapshot(patch),
        applyRobotParameters: () => {
          const effective = this.stateSync.resolveEffectiveRobotParameters(this.snapshot.isHost, this.snapshot.rules.followHostRobotParams);
          this.updateSnapshot({ robotParameters: effective });
        },
        applyLobbyRules: (rules) => void this.applyLobbyRules(rules),
        onHandshakeAccepted: (hostPeerId) => {
          this.hostMigration.bindInitialActingHostFromHandshake(hostPeerId);
        },
        onRoomCommand: (senderPeerId, cmd) => this.handleInboundRoomCommand(senderPeerId, cmd),
        onSeatRejected: (rej) => {
          const reason =
            rej.code === SeatRejectCode.OCCUPIED
              ? `SEAT_REJECTED_OCCUPIED:#${rej.robotId ?? 0}`
              : rej.code === SeatRejectCode.UNAVAILABLE
                ? 'SEAT_REJECTED_UNAVAILABLE'
                : 'SEAT_REJECTED';
          this.updateSnapshot({ lastError: reason });
        },
        setHandshakeError: (reason) => this.updateSnapshot({ status: 'error', lastError: reason }),
        onMembershipEnded: (code) => {
          const reason =
            code === MembershipEndCode.HOST_CLOSED
              ? 'MEMBERSHIP_ENDED_HOST_CLOSED'
              : code === MembershipEndCode.KICKED_SPECTATOR
                ? 'MEMBERSHIP_ENDED_KICKED_SPECTATOR'
                : code === MembershipEndCode.KICKED
                  ? 'MEMBERSHIP_ENDED_KICKED'
                  : 'MEMBERSHIP_ENDED';
          void this.leaveRoom().then(() => {
            this.updateSnapshot({ lastError: reason });
          });
        },
        onWorldFrame: (frame, robots, source, p) => safeNotifyListeners(this.worldFrameListeners, (l) => l(frame, robots, source, p)),
        onMatchTick: (tick, p) => safeNotifyListeners(this.matchTickListeners, (l) => l(tick, p)),
        onEnvelope: (p, ch, env) => safeNotifyListeners(this.envelopeListeners, (l) => l(p, ch, env)),
      },
      peerId, channel, bytes,
    );
  }

  private syncHostedLobbyBeacon(): void {
    if ((!this.lobbyDirectory && !this.bcLobbyDirectory) || !this.snapshot.isHost || !this.snapshot.roomId || !this.snapshot.roomCode) return;
    if (!this.snapshot.publicVisible || !this.snapshot.allowJoin) {
      this.lobbyDirectory?.setHostedRoom(null);
      this.bcLobbyDirectory?.setHostedRoom(null);
      return;
    }
    const hostName = this.identity.getIdentity()?.displayName ?? this.snapshot.members.find((m) => m.isOwner)?.displayName ?? 'Host';
    const entry: RoomDirectoryEntry = {
      roomId: this.snapshot.roomId,
      roomCode: this.snapshot.roomCode,
      roomName: this.snapshot.roomName,
      hostName,
      arenaId: this.snapshot.arenaId,
      venueId: this.snapshot.venueId,
      format: this.snapshot.format,
      memberCount: Math.max(1, this.snapshot.members.filter((m) => m.isOnline).length),
      maxMembers: this.snapshot.maxMembers,
      hasPassword: this.hostedHasPassword,
      allowDirectControl: this.snapshot.rules.allowDirectControl,
      source: 'webrtc-public',
      lastSeenMs: Date.now(),
    };
    this.lobbyDirectory?.setHostedRoom(entry);
    this.bcLobbyDirectory?.setHostedRoom(entry);
  }

  private recomputeSeatEligibility(capabilities: EngineCapabilities): void {
    const next = evaluateSeatEligibility(this.snapshot.rules, capabilities);
    if (hasSeatEligibilityChanged(next, this.snapshot.seatEligibility)) this.updateSnapshot({ seatEligibility: next });
  }

  private rebuildDirectory(): void {
    this.updateSnapshot({
      directory: mergeRoomDirectories([...this.webrtcRooms, ...this.bcRooms, ...this.mdnsRooms, ...this.lanWsRooms], {
        preferOfflineLan: this.engine.getCapabilities().canOfflineLanMdns,
      }),
    });
  }

  private updateSnapshot(patch: Partial<MultiplayerSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    const snap = this.getSnapshot();
    safeNotifyListeners(this.stateListeners, (l) => l(snap));
  }
}

export const unifiedMultiplayerManager = new UnifiedMultiplayerManager();

import {
  DEFAULT_LOBBY_RULES,
  type ArenaId, type DataChannelIndex, type EngineCapabilities, type HostMigrationEvent,
  type HostMigrationSnapshot, type LobbyRules, type RoomDirectoryEntry, type VenueId,
} from '@/contracts';
import { IdentityService, identityService as defaultIdentityService, type LocalIdentityRecord } from '@/identity/IdentityService';
import {
  MembershipEndCode,
  encodeEnvelope, getChannelForEnvelope, getEnvelopePayloadKind,
  type DecodedNetEnvelope, type MatchTickMsg, type NetEnvelopePayload,
  type PropPoseStateMsg, type RobotParametersStateMsg, type WorldFrameMsg,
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
  private readonly hostMigration: HostMigrationController;
  private readonly peerAuth: PeerAuthProtocol;
  private readonly stateSync = new MultiplayerStateSync();

  private webrtcTransport: WebRtcRoomTransport | null = null;
  private lobbyDirectory: WebRtcLobbyDirectory | null = null;
  private lanClient: LanWsClient | null = null;
  private hostedHasPassword = false;
  private webrtcRooms: RoomDirectoryEntry[] = [];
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
        getDirectReachablePeers: () => this.webrtcTransport?.getConnectedPeerRtts() ?? {},
        sendControlFrame: (ch, bytes, target) => this.webrtcTransport?.send(ch, bytes, target),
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
      this.engine.onNetRelay((ev) => this.webrtcTransport?.send(ev.channel, ev.data, ev.peerId)),
    );
  }

  getSnapshot(): MultiplayerSnapshot { return cloneMultiplayerSnapshot(this.snapshot); }
  getRemoteRobotSyncAdapter(): RemoteRobotSyncAdapter { return this.remoteSync; }
  getHostMigrationController(): HostMigrationController { return this.hostMigration; }
  getHostMigrationSnapshot(): HostMigrationSnapshot { return this.hostMigration.getSnapshot(); }
  getMemberPathBadges(): MemberPathBadgeSummary[] { return this.snapshot.members.map((m) => diagnoseMemberConnectionPath(m)); }
  getActiveIdentity(): LocalIdentityRecord | null { return this.identity.getIdentity(); }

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
    if (this.engine.isConnected()) void this.engine.requestLanDiscovery().catch(() => {});
  }

  async stopLobbyDiscovery(): Promise<void> {
    if (this.lobbyDirectory) {
      await this.lobbyDirectory.stop();
      this.lobbyDirectory = null;
    }
    this.webrtcRooms = [];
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

    const transport = await this.connectWebRtc(roomCode, options.password, iceConfig.iceServers, options.customRelays, id);
    const realSelfPeerId = transport.selfId || 'host';
    this.updateSnapshot({ members: this.snapshot.members.map((m) => (m.peerId === 'host' ? { ...m, peerId: realSelfPeerId } : m)) });
    this.stateSync.setLatestRoomMetaFromSnapshot(this.snapshot);

    this.hostMigration.startAsOriginalHost({ roomId, roomCode, selfPeerId: realSelfPeerId, selfPublicId: id.publicPlayerId });
    for (const existingPeerId of transport.getPeerIds()) this.hostMigration.handlePeerJoin(existingPeerId);

    if (publicVisible) {
      if (!this.lobbyDirectory) await this.startLobbyDiscovery();
      this.lobbyDirectory?.setHostedRoom(
        buildHostedLobbyEntry({ roomId, roomCode, hostName: id.displayName, format, maxMembers, allowDirectControl: rules.allowDirectControl, options }),
      );
    }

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
        seatEligibility: initialEligibility,
      }),
    );

    const transport = await this.connectWebRtc(
      parsed.roomCode, options.password, iceConfig.iceServers,
      { mqtt: parsed.customMqttRelays, nostr: parsed.customNostrRelays }, id,
    );
    this.hostMigration.startAsMember({
      roomId: `room_${parsed.roomCode}`, roomCode: parsed.roomCode,
      selfPeerId: transport.selfId || id.publicPlayerId, selfPublicId: id.publicPlayerId,
    });
    for (const existingPeerId of transport.getPeerIds()) this.hostMigration.handlePeerJoin(existingPeerId);

    saveMultiplayerLastSession(this.identity, {
      roomId: `room_${parsed.roomCode}`, roomCode: parsed.roomCode,
      roomName: this.snapshot.roomName || `Room ${parsed.roomCode}`,
      role: this.snapshot.seatEligibility.forcedRole,
      robotId: this.snapshot.seatEligibility.canJoinCombatSeat ? (options.preferredRobotId ?? 0) : 0,
      profileId: options.profileId ?? 'wheel_leg', source: 'webrtc-public',
    });
    this.updateSnapshot({ status: 'connected', hostMigration: this.hostMigration.getSnapshot() });
    return this.getSnapshot();
  }

  async joinDirectoryRoom(entry: RoomDirectoryEntry, options: JoinRoomOptions = {}): Promise<MultiplayerSnapshot> {
    const id = this.requireIdentity();
    const nextRules: LobbyRules = { ...this.snapshot.rules, allowDirectControl: entry.allowDirectControl };
    const seatEligibility = evaluateSeatEligibility(nextRules, this.engine.getCapabilities());

    if ((entry.source === 'lan-ws' || entry.source === 'mdns-offline') && entry.lanAddress && entry.lanPort) {
      await this.leaveRoom();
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
      this.sendEnvelope({ roomMeta: this.stateSync.bumpAndBuildRoomMeta(this.snapshot) });
      this.hostMigration.broadcastCheckpoint();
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
      this.sendEnvelope({ roomMeta: this.stateSync.bumpAndBuildRoomMeta(this.snapshot) });
      this.hostMigration.broadcastCheckpoint();
      this.syncHostedLobbyBeacon();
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
      this.sendEnvelope({ roomMeta: this.stateSync.bumpAndBuildRoomMeta(this.snapshot) });
      this.hostMigration.broadcastCheckpoint();
      this.syncHostedLobbyBeacon();
      return true;
    }
    return false;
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
      this.sendEnvelope({ roomMeta: this.stateSync.bumpAndBuildRoomMeta(this.snapshot) });
      this.hostMigration.broadcastCheckpoint();
    }
    return true;
  }

  updateRobotParameters(params: RobotParametersStateMsg): boolean {
    this.stateSync.updateLocalRobotParameters(params, this.snapshot.isHost);
    const effective = this.stateSync.resolveEffectiveRobotParameters(this.snapshot.isHost, this.snapshot.rules.followHostRobotParams);
    this.updateSnapshot({ robotParameters: effective });
    if (this.snapshot.isHost && this.snapshot.transportKind === 'webrtc') {
      this.sendEnvelope({ roomMeta: this.stateSync.bumpAndBuildRoomMeta(this.snapshot) });
      this.hostMigration.broadcastCheckpoint();
      return true;
    }
    return false;
  }

  sendLocalRobotPose(input: LocalRobotPoseInput): boolean {
    const clientFrame = this.remoteSync.encodeLocalClientFrame(input);
    const source: RemoteSyncSource = this.snapshot.transportKind === 'lan-ws' ? 'lan-ws' : 'webrtc';
    this.remoteSync.ingestClientFrame(clientFrame, Date.now(), source, this.webrtcTransport?.selfId || 'local');
    if (this.snapshot.transportKind === 'lan-ws' && this.lanClient) return this.lanClient.sendEnvelope({ clientFrame }, 0);
    if (this.webrtcTransport) {
      if (this.snapshot.isHost) return this.broadcastWorldFrame(input.includeJoints ?? true);
      return this.sendEnvelope({ clientFrame }, this.hostMigration.getSnapshot().actingHostPeerId ?? undefined);
    }
    return false;
  }

  broadcastWorldFrame(includeJoints = true): boolean {
    if (!this.snapshot.isHost || !this.webrtcTransport) return false;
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
    if (this.webrtcTransport) {
      this.webrtcTransport.send(channel, bytes, targetPeerId);
      return true;
    }
    return false;
  }

  async closeRoom(): Promise<void> {
    if (this.snapshot.isHost && this.snapshot.transportKind === 'webrtc' && this.webrtcTransport) {
      this.sendEnvelope({ membershipEnded: { code: MembershipEndCode.HOST_CLOSED } });
    }
    await this.leaveRoom();
  }

  async leaveRoom(): Promise<void> {
    this.peerAuth.clear();
    this.hostMigration.stop();
    this.remoteSync.clear();
    this.stateSync.clear();
    this.hostedHasPassword = false;
    if (this.lobbyDirectory && this.snapshot.isHost) this.lobbyDirectory.setHostedRoom(null);
    if (this.webrtcTransport) { await this.webrtcTransport.close(); this.webrtcTransport = null; }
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

  private requireIdentity(): LocalIdentityRecord {
    const existing = this.identity.getIdentity();
    if (!existing) throw new Error('PLAYER_IDENTITY_REQUIRED');
    return existing;
  }

  private connectWebRtc(
    roomCode: string, password: string | undefined, iceServers: RTCIceServer[],
    customRelays: CustomRelayHints | undefined, identity: LocalIdentityRecord,
  ): Promise<WebRtcRoomTransport> {
    const { mqttRelayUrls, nostrRelayUrls } = resolveCombinedRelays(customRelays, this.relays);
    return openWebRtcRoomTransport({
      roomCode, password, iceServers, mqttRelayUrls, nostrRelayUrls, strategyLoader: this.webrtcStrategyLoader,
      onAssign: (t) => { this.webrtcTransport = t; },
      onPeerJoin: (peerId) => this.handleWebRtcPeerJoin(peerId, roomCode, identity),
      onPeerLeave: (peerId) => this.handlePeerLeave(peerId),
      onMessage: (peerId, ch, bytes) => void this.handleTransportBytes(peerId, ch, bytes),
      onPeerPathUpdated: (peerId, diagnosis) => {
        this.updatePeerDiagnosis(peerId, diagnosis);
        const actingHost = this.hostMigration.getSnapshot().actingHostPeerId;
        if (!this.snapshot.isHost && (!actingHost || actingHost === peerId)) {
          this.updateSnapshot({ localConnectionPath: diagnosis.path });
        }
      },
    });
  }

  private handleWebRtcPeerJoin(peerId: string, roomCode: string, identity: LocalIdentityRecord): void {
    if (this.snapshot.isHost) {
      if (!this.snapshot.members.some((m) => m.peerId === peerId)) {
        this.updateSnapshot({ members: [...this.snapshot.members, createPendingPeerMember(peerId, this.snapshot.rules.allowDirectControl)] });
      }
    } else {
      const helloBytes = encodeEnvelope(buildHelloReqPayload(identity, roomCode, this.engine.getCapabilities().localEngineConnected, this.engine.clientId));
      this.webrtcTransport?.send(3, helloBytes, peerId);
    }
    this.hostMigration.handlePeerJoin(peerId);
  }

  private handlePeerLeave(peerId: string): void {
    this.peerAuth.handlePeerLeave(peerId);
    const nextMembers = this.snapshot.members.filter((m) => m.peerId !== peerId);
    if (nextMembers.length !== this.snapshot.members.length) this.updateSnapshot({ members: nextMembers });
    this.hostMigration.handlePeerLeave(peerId);
    if (this.snapshot.isHost && this.snapshot.transportKind === 'webrtc') this.hostMigration.broadcastCheckpoint();
  }

  private updatePeerDiagnosis(peerId: string, diagnosis: PeerPathDiagnosis): void {
    this.updateSnapshot({ members: updateMemberDiagnosisList(this.snapshot.members, peerId, diagnosis.path, diagnosis.rttMs) });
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
      sendCh3Bytes: (bytes, peerId) =>
        this.snapshot.transportKind === 'lan-ws' ? void this.lanClient?.sendChannel(3, bytes) : this.webrtcTransport?.send(3, bytes, peerId),
      updateMembersAndError: (patch) => this.updateSnapshot(patch),
      onHostPeerAccepted: (peerId) => { this.hostMigration.broadcastHostHeartbeat(peerId); this.hostMigration.broadcastCheckpoint(peerId); },
      onHostPeerVerified: (peerId) => {
        this.sendEnvelope({ roomMeta: this.stateSync.bumpAndBuildRoomMeta(this.snapshot) }, peerId);
        this.hostMigration.broadcastCheckpoint();
        this.syncHostedLobbyBeacon();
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
    if (!this.lobbyDirectory || !this.snapshot.isHost || !this.snapshot.roomId || !this.snapshot.roomCode) return;
    if (!this.snapshot.publicVisible || !this.snapshot.allowJoin) {
      this.lobbyDirectory.setHostedRoom(null);
      return;
    }
    const hostName = this.identity.getIdentity()?.displayName ?? this.snapshot.members.find((m) => m.isOwner)?.displayName ?? 'Host';
    this.lobbyDirectory.setHostedRoom({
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
    });
  }

  private recomputeSeatEligibility(capabilities: EngineCapabilities): void {
    const next = evaluateSeatEligibility(this.snapshot.rules, capabilities);
    if (hasSeatEligibilityChanged(next, this.snapshot.seatEligibility)) this.updateSnapshot({ seatEligibility: next });
  }

  private rebuildDirectory(): void {
    this.updateSnapshot({
      directory: mergeRoomDirectories([...this.webrtcRooms, ...this.mdnsRooms, ...this.lanWsRooms], {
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

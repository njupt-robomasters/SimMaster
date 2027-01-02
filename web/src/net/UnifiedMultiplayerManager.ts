import type { ArenaId, DataChannelIndex, LobbyRules, MatchStartingFormations, RoomDirectoryEntry, VenueId } from '@/contracts';
import { getRandomBytes, bytesToHex } from '@/identity/cryptoPrimitives';
import { offlineLogger } from '@/logging';
import { readSeatVehicles } from '@/sim/seatVehicles';
import type { ILobbyDirectory } from './ILobbyDirectory';
import type { IRoomTransport, PendingPeer } from './IRoomTransport';
import { HOST_LOST_MS } from './netConstants';
import { webNetwork } from './NetworkProvider';
import { RelayPool } from './RelayPool';
import {
  createInitialRoomCoreState, reduceRoomCore, versionMismatch,
  type RoomCoreEffect, type RoomCoreEvent, type RoomCoreState,
} from './SimpleRoomCore';
import {
  APP_VERSION, decodeEnvelope, getChannelForEnvelope,
  MembershipEndCode as End, RoomCommandKind as Cmd,
  type FireShotMsg, type HitReportMsg, type MatchTickMsg, type NetEnvelopePayload,
  type PlayerActionReqMsg, type PropPoseStateMsg, type RestingShotsMsg,
} from './ProtoCodec';
import type { LocalRobotPoseInput } from './RemoteRobotSyncAdapter';
import { MultiplayerStateSync } from './multiplayer/multiplayerStateSync';
import { RoomActions, type RoomAccessResult } from './multiplayer/RoomActions';
import { hostPatch, lobbyEntry, RoomMembership } from './multiplayer/RoomMembership';
import { joinRejectionReason, passwordHash, signJoin } from './multiplayer/join';
import {
  encodeRoomShareCode, evaluateSeatEligibility, initialRoom, parseRoomShareCode,
  type HostRoomOptions, type JoinRoomOptions, type MultiplayerSnapshot, type UnifiedMultiplayerOptions,
} from './multiplayer/roomShareAndDirectory';
export * from './multiplayer/roomShareAndDirectory';

/** Thin transport & lifecycle shell composing the pure `SimpleRoomCore` state machine, `MultiplayerStateSync`, and `RoomActions`. */
export class UnifiedMultiplayerManager {
  private readonly options: UnifiedMultiplayerOptions;
  private readonly network;
  private readonly pool;
  private readonly clock: () => number;
  private readonly stateSync: MultiplayerStateSync;
  private readonly actions: RoomActions;
  private readonly stops: (() => void)[];
  private core: RoomCoreState = createInitialRoomCoreState();
  private lobby?: ILobbyDirectory;
  private wire?: IRoomTransport;
  private sid = '';
  private joining?: { resolve(s: MultiplayerSnapshot): void; reject(e: Error): void };

  readonly remoteSync;
  readonly subscribe;
  readonly onEnvelope;
  readonly onWorldFrame;
  readonly onMatchTick;
  readonly onWelcome;
  readonly onParticipantPresence;

  constructor(options: UnifiedMultiplayerOptions = {}) {
    this.options = options;
    this.network = options.network ?? webNetwork;
    this.pool = options.relayPool ?? new RelayPool();
    this.clock = options.nowFn ?? (() => performance.now());

    this.stateSync = new MultiplayerStateSync(options, {
      sendRawChannelBytes: (ch, bytes, uid) => this.sendRawChannelBytes(ch, bytes, uid),
      dropPeer: (uid) => this.dropPeer(uid),
      getConnectedPeerIds: () => this.getConnectedPeerIds(),
      commit: (patch, except, advertiseNow) => this.commit(patch, except, advertiseNow),
      onSnapshotUpdated: (snap) => this.syncCoreFromSnapshot(snap),
    }, this.clock);

    this.actions = new RoomActions(this.stateSync, this.clock, options, {
      getWire: () => this.wire,
      getSid: () => this.sid,
      getConnectedPeerIds: () => this.getConnectedPeerIds(),
      isFrozen: () => this.isMutationFrozen(),
      dropPeer: (uid) => this.dropPeer(uid),
      commit: (patch, except, advertiseNow, beforeEmit) => this.commit(patch, except, advertiseNow, beforeEmit),
      advertise: () => this.advertise(),
      observeTransfer: (target, permanent) => {
        this.dispatchCore({ type: 'transfer-observed', now: this.clock(), target, permanent });
      },
      clearTransferIfTarget: (uid, changedSession) => {
        if (this.core.transfer?.target === uid && changedSession) {
          this.dispatchCore({ type: 'clear-transfer' });
        }
      },
    });

    this.remoteSync = this.stateSync.remoteSync;
    this.subscribe = this.stateSync.subscribe;
    this.onEnvelope = this.stateSync.onEnvelope;
    this.onWorldFrame = this.stateSync.onWorldFrame;
    this.onMatchTick = this.stateSync.onMatchTick;
    this.onWelcome = this.stateSync.onWelcome;
    this.onParticipantPresence = this.stateSync.onParticipantPresence;

    this.stops = [
      this.actions.nat.subscribe(() => this.actions.syncNat()),
      this.stateSync.identity.subscribe(id => {
        if (this.wire && id?.publicPlayerId !== this.wire.selfId) void this.leaveRoom();
      }),
      this.stateSync.engine.subscribe(({ capabilities }) => {
        const seatEligibility = evaluateSeatEligibility(this.stateSync.snapshot.rules, capabilities);
        if (seatEligibility.canJoinCombatSeat !== this.stateSync.snapshot.seatEligibility.canJoinCombatSeat) {
          this.stateSync.update({ seatEligibility });
        }
      }),
      this.pool.subscribe(() => {
        if (this.lobby) { this.lobby.stop(); this.lobby = undefined; void this.startLobbyDiscovery(); this.advertise(); }
      }),
    ];
  }

  private syncCoreFromSnapshot(s: MultiplayerSnapshot): void {
    const res = reduceRoomCore(this.core, {
      type: 'sync-snapshot', status: s.status, isHost: s.isHost, hostUid: s.hostUid, ownerUid: s.ownerUid,
      epoch: s.epoch, metaRevision: s.metaRevision, members: s.members, connectionNotice: s.connectionNotice,
    });
    this.core = res.state;
  }

  private dispatchCore(event: RoomCoreEvent, salt?: string): RoomCoreEffect[] {
    const res = reduceRoomCore(this.core, event);
    this.core = res.state;
    for (const effect of res.effects) {
      this.applyEffect(effect, salt);
    }
    return res.effects;
  }

  private applyEffect(effect: RoomCoreEffect, salt?: string): void {
    switch (effect.type) {
      case 'host-seen':
        break;
      case 'defend-host':
        this.wire?.announceHost(effect.epoch, effect.ownerUid);
        break;
      case 'follow-host': {
        const prevEpoch = this.stateSync.snapshot.epoch;
        offlineLogger.info('NET', 'Follow host', {
          epoch: effect.epoch, fromEpoch: prevEpoch, reason: effect.reason,
          hadMember: effect.hadMember, wasHost: effect.wasHost,
        });
        this.actions.resetPeers();
        this.actions.clearPendingVisibilityBroadcast();
        if (salt !== undefined) this.stateSync.peerSid.set(effect.uid, salt);
        this.stateSync.rx.set(effect.uid, this.core.hostSeenAt ?? this.clock());
        this.stateSync.tick = null;
        this.stateSync.update(effect.patch);
        if (effect.wasHost) this.lobby?.publishRoom(null, false);
        break;
      }
      case 'promote-host': {
        const self = this.getSelfPeerId(), now = this.clock();
        this.actions.resetPeers();
        this.actions.clearPendingVisibilityBroadcast();
        offlineLogger.info('NET', 'Promote host', { fromEpoch: effect.fromEpoch, epoch: effect.patch.epoch, reason: effect.reason });
        this.wire?.announceHost(effect.patch.epoch, effect.patch.ownerUid);
        for (const m of effect.patch.members) {
          if (m.uid !== self) (m.isOnline ? this.stateSync.rx : this.stateSync.offlineAt).set(m.uid, now);
        }
        this.commit(effect.patch);
        this.actions.syncNat();
        break;
      }
      case 'query-host':
        this.wire?.queryHost();
        break;
      case 'retry-host':
        this.wire?.retryHost();
        break;
      case 'reclaim-host':
        if (this.sendEnvelope({ roomCommand: { kind: Cmd.RECLAIM_HOST } })) {
          this.dispatchCore({ type: 'reclaim-sent' });
          offlineLogger.info('NET', 'Auto reclaim host', { epoch: effect.epoch });
        }
        break;
      case 'set-notice':
        this.stateSync.update({ connectionNotice: effect.notice });
        if (effect.unblocked) this.actions.syncNat();
        break;
      case 'refresh-online-rx':
        for (const m of this.stateSync.snapshot.members) {
          if (m.isOnline) this.stateSync.rx.set(m.uid, effect.now);
        }
        break;
      case 'clear-offline-at':
        this.stateSync.offlineAt.clear();
        break;
      case 'mark-host-rx':
        this.stateSync.rx.set(effect.uid, effect.now);
        break;
      case 'maintain-links':
        if (this.wire) this.actions.maintainLinks(this.wire, effect.now, effect.lastHostRx);
        break;
    }
  }

  private sendRawChannelBytes(ch: DataChannelIndex, bytes: Uint8Array, uid: string): boolean {
    if (!this.wire?.send(uid, ch, bytes)) return false;
    if (ch === 3) this.actions.lastTx.set(uid, this.clock());
    return true;
  }

  private dropPeer(uid: string): void {
    this.actions.lastTx.delete(uid);
    this.stateSync.rx.delete(uid);
    this.stateSync.offlineAt.delete(uid);
    this.stateSync.peerSid.delete(uid);
    this.wire?.disconnectPeer(uid);
  }

  getConnectedPeerIds(): string[] {
    return [...this.stateSync.peerSid.keys()].filter(uid => this.wire?.getPeerLink(uid).open);
  }

  private commit(patch: Partial<MultiplayerSnapshot> = {}, except?: string, advertiseNow = true, beforeEmit?: () => void): void {
    if (!this.core.transfer && this.stateSync.snapshot.connectionNotice?.reason === 'handover' && patch.members &&
        patch.members.every(m => !m.isOnline || m.uid === this.getSelfPeerId() || this.stateSync.peerSid.has(m.uid))) {
      patch.connectionNotice = null;
    }
    this.stateSync.update({ ...patch, metaRevision: this.stateSync.snapshot.metaRevision + 1 }, beforeEmit);
    this.stateSync.send({ roomMeta: this.stateSync.meta() }, this.getConnectedPeerIds().filter(uid => uid !== except));
    if (advertiseNow) this.advertise();
  }

  private directory() { return this.lobby ??= this.network.directory(this.pool.getEnabledUrls()); }
  async startLobbyDiscovery() { this.actions.nat.ensure(); this.network.prefetch(); this.directory().startDiscovery(directory => this.stateSync.update({ directory })); }
  async refreshDiscovery() { return this.lobby ? this.lobby.refreshNow() : this.startLobbyDiscovery(); }
  async stopLobbyDiscovery() { if (!this.stateSync.snapshot.isHost) { this.lobby?.stop(); this.lobby = undefined; } }

  private advertise(): void {
    const e = lobbyEntry(this.stateSync.snapshot);
    this.actions.noteAdvertised(Boolean(e));
    if (e) this.directory().publishRoom(e);
    else this.lobby?.publishRoom(null);
  }

  async hostRoom(o: HostRoomOptions) {
    const roomCode = o.roomCode ?? String(100000 + Math.floor(Math.random() * 900000));
    this.open(encodeRoomShareCode(roomCode, o.customRelays), passwordHash(roomCode, o.password), o);
    return this.stateSync.snapshot;
  }

  async joinDirectoryRoom(entry: RoomDirectoryEntry, options?: JoinRoomOptions) {
    if (entry.protocolVersion !== APP_VERSION) throw new Error(versionMismatch(entry.protocolVersion));
    return this.joinRoomByCode(entry.roomCode, options);
  }

  async joinRoomByCode(code: string, o: JoinRoomOptions = {}) {
    const parsed = parseRoomShareCode(code);
    if (!parsed) throw new Error('房间号应为六位数字');
    this.open(code, o.pwdHash ?? passwordHash(parsed.roomCode, o.password));
    const joined = await new Promise<MultiplayerSnapshot>((resolve, reject) => { this.joining = { resolve, reject }; });
    if (joined.roomCode && o.preferredRobotId && !this.stateSync.member()?.robotId) this.selectSeat(o.preferredRobotId, 0);
    return joined;
  }

  private open(code: string, hash: string, host?: HostRoomOptions): void {
    const id = this.getActiveIdentity();
    if (!id) throw new Error('PLAYER_IDENTITY_REQUIRED');
    if (id.algorithm !== 'Ed25519') throw new Error('联机需要 Ed25519 身份，请先备份当前身份，再创建或导入联机身份');
    const { roomCode, rawShareCode: shareCode, customMqttRelays } = parseRoomShareCode(code)!;
    if (this.stateSync.snapshot.roomCode) this.finish('switch');
    this.network.prefetch();
    this.actions.nat.ensure();
    const sid = this.sid = bytesToHex(getRandomBytes(12));
    const urls = [...new Set([...this.pool.getEnabledUrls(), ...customMqttRelays])];
    this.actions.pwdHash = hash;
    this.stateSync.roster.vehicles = readSeatVehicles(host?.slotVehicles);
    const hostInit = host
      ? hostPatch(id, host, this.stateSync.engine.getCapabilities(), this.actions.nat.snapshot().natType)
      : null;
    const patch = hostInit ?? { status: 'joining' as const };
    this.dispatchCore({
      type: 'open', now: this.clock(), selfId: id.publicPlayerId, isHost: Boolean(hostInit),
      hostUid: hostInit ? id.publicPlayerId : null, ownerUid: hostInit ? id.publicPlayerId : null,
      epoch: hostInit ? 1 : 0, members: hostInit ? hostInit.members : [],
    });
    this.wire = this.network.room({ urls, roomCode, sid, selfId: id.publicPlayerId, events: {
      onReady: (ready, silent = 0) => {
        if (sid !== this.sid) return;
        this.dispatchCore({ type: 'signal-ready', now: this.clock(), ready, silentMs: silent });
        this.tickSelfHealing();
      },
      onVersion: v => { if (this.joining && this.sid === sid) this.finish('version', versionMismatch(v)); },
      onHost: (...args) => sid === this.sid && this.follow(...args),
      onOpen: (uid, salt) => {
        if (this.sid === sid) {
          this.stateSync.send({ join: { ...signJoin(id, this.actions.pwdHash, roomCode, salt, sid), natType: this.actions.nat.snapshot().natType } }, [uid]);
        }
      },
      onMessage: (uid, salt, ch, bytes, pending) => { if (sid === this.sid) this.receive(uid, salt, ch, bytes, pending); },
      onClose: (uid, salt, graceful) => {
        if (this.sid !== sid || this.stateSync.peerSid.get(uid) !== salt) return;
        if (this.stateSync.snapshot.isHost) return this.tickSelfHealing();
        const effects = this.dispatchCore({ type: 'transport-closed', now: this.clock(), uid, graceful });
        if (effects.some(e => e.type === 'mark-host-rx')) this.tickSelfHealing();
      },
    } });
    this.stateSync.update({ roomCode, shareCode, lastError: null, hasPassword: !!hash, ...patch });
    offlineLogger.info('NET', 'Room start', { phase: host ? 'host' : 'join', epoch: this.stateSync.snapshot.epoch });
    if (host) { this.wire.announceHost(1, id.publicPlayerId); this.advertise(); }
    else this.wire.queryHost();
  }

  private follow(uid: string, salt: string, epoch: number, ownerUid: string): boolean {
    const s = this.stateSync.snapshot;
    const now = this.clock();
    const candidate = this.stateSync.member(uid);
    const healthy = (!candidate || ownerUid !== s.ownerUid) && this.core.connectingSince === null && !this.core.closed &&
      this.getConnectedPeerIds().some(id => now - (this.stateSync.rx.get(id) ?? -Infinity) < HOST_LOST_MS);
    const effects = this.dispatchCore({
      type: 'host-announced', now, uid, epoch, ownerUid, healthy,
      sessionMatches: this.stateSync.peerSid.get(uid) === salt,
    }, salt);
    return effects.some(e => e.type === 'host-seen' || e.type === 'follow-host');
  }

  private receive(uid: string, salt: string, ch: DataChannelIndex, bytes: Uint8Array, pending?: PendingPeer): void {
    let e;
    try { e = decodeEnvelope(bytes); } catch { return; }
    if (getChannelForEnvelope(e.payload) !== ch) return;
    if (pending) {
      if (this.actions.admit(uid, salt, pending, e.join) && uid === this.getSelfPeerId()) this.finish('replaced');
      return;
    }
    const s = this.stateSync.snapshot;
    if (this.stateSync.peerSid.get(uid) !== salt || (!s.isHost && uid !== s.hostUid)) return;
    this.stateSync.rx.set(uid, this.clock());
    const cmd = e.roomCommand;
    if (cmd?.kind === Cmd.HEARTBEAT) return;
    if (s.isHost) {
      const sender = this.stateSync.member(uid);
      if (!sender) return;
      if (cmd?.kind === Cmd.RECLAIM_HOST && uid === s.ownerUid) return this.actions.returnHost(uid);
      if (this.isMutationFrozen()) return;
      if (cmd?.kind === Cmd.REQUEST_STATE) return this.stateSync.welcome(uid);
      if (cmd) { this.actions.applyCommand(sender, cmd); return; }
      if (e.updateConfig) { this.actions.applyConfig(e.updateConfig, sender); return; }
    } else {
      if (e.membershipEnded) {
        const code = e.membershipEnded.code;
        return this.finish(code === End.HOST_CLOSED ? 'closed' : code === End.SESSION_REPLACED ? 'replaced' : 'kicked');
      }
      if (e.joinRejected) return this.finish('rejected', joinRejectionReason(e.joinRejected.code));
      if (e.welcome) {
        const { roomMeta, epoch } = e.welcome;
        if (epoch !== s.epoch || roomMeta?.hostUid !== uid || roomMeta.epoch !== epoch || !this.stateSync.applyMeta(roomMeta, e.welcome)) return;
        const wasConnecting = this.core.connectingSince !== null;
        if (wasConnecting) {
          offlineLogger.info('NET', 'WELCOME', { phase: s.status === 'joining' ? 'join' : 'resync', epoch });
        }
        const applied = this.stateSync.snapshot;
        this.dispatchCore({
          type: 'welcome-applied', now: this.clock(), fromUid: uid, epoch,
          ownerUid: applied.ownerUid!, metaRevision: applied.metaRevision, members: applied.members,
        });
        this.actions.syncNat();
        this.joining?.resolve(this.stateSync.snapshot);
        this.joining = undefined;
        return;
      }
      if (this.core.connectingSince !== null) return;
      if (cmd?.kind === Cmd.LEAVE) {
        const effects = this.dispatchCore({ type: 'host-left', now: this.clock(), uid, voluntary: true });
        if (effects.some(ef => ef.type === 'mark-host-rx')) this.tickSelfHealing();
        return;
      }
      if (e.roomMeta) { if (e.roomMeta.hostUid === uid && e.roomMeta.epoch === s.epoch) this.stateSync.applyMeta(e.roomMeta); return; }
      if (e.updateConfig?.pwdHash !== undefined) { this.actions.pwdHash = e.updateConfig.pwdHash; return; }
      if (cmd?.kind === Cmd.TRANSFER_HOST) {
        const permanent = this.actions.acceptTransfer(uid, cmd);
        if (permanent === undefined) return;
        this.dispatchCore({
          type: 'transfer-received', now: this.clock(), targetUid: cmd.targetUid!,
          permanent, busy: Boolean(this.options.isRoomEntryPending?.()),
        });
        return;
      }
      if (e.presence && this.stateSync.presence.accept(e.presence, s.roomCode, s.epoch)) this.stateSync.notices.emit(e.presence);
      if (e.seatRejected) {
        this.stateSync.update({ lastError: e.seatRejected.code === 2 ? 'SEAT_REJECTED_OCCUPIED:' + e.seatRejected.robotId : 'SEAT_REJECTED_UNAVAILABLE' });
      }
    }
    this.stateSync.gameplay(uid, ch, e);
  }

  tickSelfHealing(at?: number): void {
    const wire = this.wire, s = this.stateSync.snapshot;
    if (!wire || !s.roomCode) return;
    const now = at ?? this.clock();
    const busy = this.options.isRoomEntryPending?.() ?? false;
    const hostRx = s.hostUid ? (this.stateSync.rx.get(s.hostUid) ?? null) : null;
    this.dispatchCore({ type: 'tick', now, busy, hostRx });
  }

  private finish(reason: 'leave' | 'switch' | 'close' | 'dispose' | 'version' | 'rejected' | 'closed' | 'replaced' | 'kicked', error?: string): void {
    const prior = this.stateSync.snapshot;
    if (this.wire) offlineLogger.info('NET', 'Room end', { epoch: prior.epoch, reason });
    this.actions.clearPendingVisibilityBroadcast();
    this.sid = '';
    this.wire?.close();
    this.wire = undefined;
    this.actions.resetPeers();
    this.dispatchCore({ type: 'reset' });
    this.stateSync.roster = new RoomMembership();
    this.stateSync.audio.reset();
    if (prior.isHost) this.lobby?.publishRoom(null);
    if (reason === 'closed' || reason === 'replaced' || reason === 'kicked') {
      this.stateSync.update({ isHost: false, connectionNotice: { reason, blocking: true } });
    } else {
      this.stateSync.update({ ...initialRoom(this.stateSync.engine.getCapabilities(), prior.directory), lastError: error ?? null });
    }
    if (error) this.joining?.reject(new Error(error));
    else this.joining?.resolve(this.stateSync.snapshot);
    this.joining = undefined;
  }

  async retryRoomConnection() {
    const { roomCode, isHost, connectionNotice } = this.stateSync.snapshot;
    if (!roomCode) return;
    if (connectionNotice?.reason === 'replaced') await this.joinRoomByCode(roomCode, { pwdHash: this.actions.pwdHash });
    else if (connectionNotice?.reason === 'signal') this.wire?.retrySignal();
    else if (!isHost && this.wire) this.dispatchCore({ type: 'retry-host', now: this.clock() });
  }

  async closeRoom() {
    if (this.stateSync.snapshot.isHost) {
      this.stateSync.send({ membershipEnded: { code: End.HOST_CLOSED } }, this.getConnectedPeerIds());
      this.finish('close');
    }
  }

  async leaveRoom() {
    this.stateSync.send({ roomCommand: { kind: Cmd.LEAVE } }, this.getConnectedPeerIds());
    this.finish('leave');
  }

  async dispose() {
    this.finish('dispose');
    this.lobby?.stop();
    this.stops.forEach(stop => stop());
    this.actions.nat.stop();
  }

  // ── Delegated public API (100% signature-compatible with app/ & ui/) ──
  getAuthorityFence() { return this.stateSync.getAuthorityFence(); }
  getSnapshot() { return this.stateSync.getSnapshot(); }
  getActiveIdentity() { return this.stateSync.getActiveIdentity(); }
  getSelfPeerId() { return this.stateSync.getSelfPeerId(); }
  getRemoteRobotSyncAdapter() { return this.stateSync.getRemoteRobotSyncAdapter(); }
  getRoomAudioAnchor() { return this.stateSync.getRoomAudioAnchor(); }
  isMutationFrozen() { return this.stateSync.isMutationFrozen(); }
  getArenaEpoch() { return this.stateSync.getArenaEpoch(); }
  getAcceptedMatchTick() { return this.stateSync.getAcceptedMatchTick(); }
  lastShotSequence(join: number) { return this.stateSync.lastShotSequence(join); }
  recordRoomShot(join: number | undefined, id: number) { this.stateSync.recordRoomShot(join, id); }
  getSeatProfile(id: number) { return this.stateSync.getSeatProfile(id); }
  syncArenaEpoch(epoch: number) { return this.stateSync.syncArenaEpoch(epoch); }
  bumpArenaEpoch(minEpoch = 0) { return this.stateSync.bumpArenaEpoch(minEpoch); }
  requestStateSync() { return this.stateSync.requestStateSync(); }
  sendEnvelope(payload: NetEnvelopePayload, target?: string) { return this.stateSync.sendEnvelope(payload, target); }
  sendCombatRelay(sender: string, payload: { fireShot: FireShotMsg } | { hitReport: HitReportMsg }) {
    if (this.isMutationFrozen()) return;
    this.stateSync.sendCombatRelay(sender, payload);
  }
  sendRestingBatch(batch: RestingShotsMsg, route?: { only: string } | { except: string }) {
    if (this.isMutationFrozen()) return false;
    return this.stateSync.sendRestingBatch(batch, route);
  }
  sendLocalRobotPose(input: LocalRobotPoseInput) { return this.stateSync.sendLocalRobotPose(input); }
  broadcastWorldFrame(includeJoints = true) { return this.stateSync.broadcastWorldFrame(includeJoints); }
  publishAuthoritativeMatchTick(input: MatchTickMsg, resetAudio = false) { return this.stateSync.publishAuthoritativeMatchTick(input, resetAudio); }
  publishAuthoritativePropOverride(state: PropPoseStateMsg) { return this.stateSync.publishAuthoritativePropOverride(state); }
  syncAuthoritativePropStates(states: readonly PropPoseStateMsg[]) { this.stateSync.syncAuthoritativePropStates(states); }
  getResumeInfo() { return this.actions.getResumeInfo(); }
  applyLobbyRules(rules: Partial<LobbyRules>) { return this.actions.applyLobbyRules(rules); }
  setRoomAccess(patch: { allowJoin?: boolean; publicVisible?: boolean; password?: string }): RoomAccessResult { return this.actions.setRoomAccess(patch); }
  updateArena(arenaId: ArenaId, venueId?: VenueId, overrides?: Partial<LobbyRules>) { return this.actions.updateArena(arenaId, venueId, overrides); }
  updateStartingFormations(formations: MatchStartingFormations, team?: 'red' | 'blue') { return this.actions.updateStartingFormations(formations, team); }
  renameRoom(name: string) { return this.actions.renameRoom(name); }
  sendRefereeCommandIntent(action: string, target?: number, value?: number) { return this.actions.sendRefereeCommandIntent(action, target, value); }
  sendPlayerActionIntent(playerAction: PlayerActionReqMsg) { return this.actions.sendPlayerActionIntent(playerAction); }
  sendPropOverrideIntent(state: PropPoseStateMsg) { return this.actions.sendPropOverrideIntent(state); }
  setReady(flag: boolean) { return this.actions.setReady(flag); }
  renameSelf(text: string) { return this.actions.renameSelf(text); }
  setMemberAdmin(targetUid: string, flag: boolean) { return this.actions.setMemberAdmin(targetUid, flag); }
  revokeAllAdmins() { return this.actions.revokeAllAdmins(); }
  transferHost(uid: string, permanent = true) { return this.actions.transferHost(uid, permanent); }
  kickMember(targetUid: string) { return this.actions.kickMember(targetUid); }
  selectSeat(robotId: number, role: number, profileId?: string) { return this.actions.selectSeat(robotId, role, profileId); }
  selectVehicle(text: string, robotId?: number) { return this.actions.selectVehicle(text, robotId); }
}

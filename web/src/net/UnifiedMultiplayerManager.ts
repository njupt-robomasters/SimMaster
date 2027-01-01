import type { DataChannelIndex, RoomDirectoryEntry } from '@/contracts';
import { getRandomBytes, bytesToHex } from '@/identity/cryptoPrimitives';
import { offlineLogger } from '@/logging';
import { readSeatVehicles } from '@/sim/seatVehicles';
import type { ILobbyDirectory } from './ILobbyDirectory';
import type { PendingPeer } from './IRoomTransport';
import { HOST_LOST_MS } from './netConstants';
import { webNetwork } from './NetworkProvider';
import { RelayPool } from './RelayPool';
import { decideAnnouncement, evaluateConnection, followingHost, promotedHost, versionMismatch } from './SimpleRoomCore';
import { APP_VERSION, decodeEnvelope, getChannelForEnvelope,
  MembershipEndCode as End, RoomCommandKind as Cmd } from './ProtoCodec';
import { RoomActions } from './multiplayer/RoomActions';
import { hostPatch, lobbyEntry, RoomMembership } from './multiplayer/RoomMembership';
import { joinRejectionReason, passwordHash, signJoin } from './multiplayer/join';
import { encodeRoomShareCode, evaluateSeatEligibility, initialRoom, parseRoomShareCode, type HostRoomOptions,
  type JoinRoomOptions, type MultiplayerSnapshot, type UnifiedMultiplayerOptions } from './multiplayer/roomShareAndDirectory';
export * from './multiplayer/roomShareAndDirectory';

export class UnifiedMultiplayerManager extends RoomActions {
  private readonly network = this.options.network ?? webNetwork;
  private readonly pool = this.options.relayPool ?? new RelayPool();
  private readonly stops: (() => void)[];
  private lobby?: ILobbyDirectory;
  private lastTick = 0;
  private offline: number | null = null;
  private connecting: number | null = null;
  private hostSeenAt: number | null = null;
  private departedHost?: string;
  private pendingTransfer?: boolean;
  private restoredAt = -Infinity;
  private lastProbe = -Infinity;
  private joining?: { resolve(s: MultiplayerSnapshot): void; reject(e: Error): void };

  constructor(options: UnifiedMultiplayerOptions = {}) {
    super(options);
    this.stops = [
      this.nat.subscribe(() => this.syncNat()),
      this.identity.subscribe(id => { if (this.wire && id?.publicPlayerId !== this.wire.selfId) void this.leaveRoom(); }),
      this.engine.subscribe(({ capabilities }) => {
        const seatEligibility = evaluateSeatEligibility(this.snapshot.rules, capabilities);
        if (seatEligibility.canJoinCombatSeat !== this.snapshot.seatEligibility.canJoinCombatSeat) this.update({ seatEligibility });
      }),
      this.pool.subscribe(() => {
        if (this.lobby) { this.lobby.stop(); this.lobby = undefined; void this.startLobbyDiscovery(); this.advertise(); }
      }),
    ];
  }

  private directory() { return this.lobby ??= this.network.directory(this.pool.getEnabledUrls()); }
  async startLobbyDiscovery() { this.nat.ensure(); this.network.prefetch(); this.directory().startDiscovery(directory => this.update({ directory })); }
  async refreshDiscovery() { return this.lobby ? this.lobby.refreshNow() : this.startLobbyDiscovery(); }
  async stopLobbyDiscovery() { if (!this.snapshot.isHost) { this.lobby?.stop(); this.lobby = undefined; } }
  private advertise() { const e = lobbyEntry(this.snapshot); if (e) this.directory().publishRoom(e); else this.lobby?.publishRoom(null); }
  async hostRoom(o: HostRoomOptions) {
    const roomCode = o.roomCode ?? String(100000 + Math.floor(Math.random() * 900000));
    this.open(encodeRoomShareCode(roomCode, o.customRelays), passwordHash(roomCode, o.password), o);
    return this.snapshot;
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
    if (joined.roomCode && o.preferredRobotId && !this.member()?.robotId) this.selectSeat(o.preferredRobotId, 0);
    return joined;
  }

  private open(code: string, hash: string, host?: HostRoomOptions) {
    const id = this.getActiveIdentity();
    if (!id) throw new Error('PLAYER_IDENTITY_REQUIRED');
    if (id.algorithm !== 'Ed25519') throw new Error('联机需要 Ed25519 身份，请先备份当前身份，再创建或导入联机身份');
    const { roomCode, rawShareCode: shareCode, customMqttRelays } = parseRoomShareCode(code)!;
    if (this.snapshot.roomCode) this.finish('switch');
    this.network.prefetch();
    this.nat.ensure();
    const sid = this.sid = bytesToHex(getRandomBytes(12));
    const urls = [...new Set([...this.pool.getEnabledUrls(), ...customMqttRelays])];
    this.pwdHash = hash;
    this.lastTick = this.offline = this.clock();
    this.connecting = host ? null : this.clock();
    this.hostSeenAt = null;
    this.departedHost = undefined;
    this.lastProbe = -Infinity;
    this.roster.vehicles = readSeatVehicles(host?.slotVehicles);
    this.wire = this.network.room({ urls, roomCode, sid, selfId: id.publicPlayerId, events: {
      onReady: (ready, silent = 0) => {
        if (sid !== this.sid) return;
        if (ready && !this.closed && this.offline !== null) {
          const now = this.clock();
          this.restoredAt = now; this.lastProbe = -Infinity; this.offlineAt.clear();
          for (const m of this.snapshot.members) if (m.isOnline) this.rx.set(m.uid, now);
        }
        this.offline = ready ? null : this.offline ?? this.clock() - silent;
        this.tickSelfHealing();
      },
      onVersion: v => { if (this.joining && this.sid === sid) this.finish('version', versionMismatch(v)); },
      onHost: (...args) => sid === this.sid && this.follow(...args),
      onOpen: (uid, salt) => { if (this.sid === sid) this.send({ join: { ...signJoin(id, this.pwdHash, roomCode, salt, sid), natType: this.nat.snapshot().natType } }, [uid]); },
      onMessage: (uid, salt, ch, bytes, pending) => { if (sid === this.sid) this.receive(uid, salt, ch, bytes, pending); },
      onClose: (uid, salt, graceful) => {
        if (this.sid !== sid || this.peerSid.get(uid) !== salt) return;
        if (this.snapshot.isHost) return this.tickSelfHealing();
        this.pendingTransfer = undefined;
        if (graceful && this.connecting === null) return this.hostLeft(uid);
        this.connecting ??= this.clock();
        this.wire?.queryHost();
      },
    } });
    this.update({ roomCode, shareCode, lastError: null, hasPassword: !!hash,
      ...(host ? hostPatch(id, host, this.engine.getCapabilities(), this.nat.snapshot().natType) : { status: 'joining' }) });
    offlineLogger.info('NET', 'Room start', { phase: host ? 'host' : 'join', epoch: this.snapshot.epoch });
    if (host) { this.wire.announceHost(1, id.publicPlayerId); this.advertise(); }
    else this.wire.queryHost();
  }

  private follow(uid: string, salt: string, epoch: number, ownerUid: string) {
    const s = this.snapshot;
    const now = this.clock();
    if (s.hostUid === uid && epoch === s.epoch) {
      if (s.isHost || this.peerSid.get(uid) !== salt || ownerUid !== s.ownerUid) return false;
      this.hostSeenAt = now;
      return true;
    }
    const candidate = this.member(uid);
    const healthy = (!candidate || ownerUid !== s.ownerUid) && this.connecting === null && !this.closed &&
      this.getConnectedPeerIds().some(id => now - (this.rx.get(id) ?? -Infinity) < HOST_LOST_MS);
    const grant = this.transfer?.permanent && (!s.isHost || this.peerSid.get(uid) === salt) ? this.transfer.target : undefined;
    const decision = decideAnnouncement(s, uid, epoch, ownerUid, healthy, grant, this.getSelfPeerId());
    if (decision === 'defend') this.wire!.announceHost(epoch, s.ownerUid!);
    if (decision !== 'follow') return false;
    const { reason, patch } = followingHost(s, uid, ownerUid, epoch);
    offlineLogger.info('NET', 'Follow host', { epoch, fromEpoch: s.epoch, reason, hadMember: !!candidate, wasHost: s.isHost });
    this.resetPeers(); this.departedHost = this.pendingTransfer = undefined; this.peerSid.set(uid, salt);
    this.connecting ??= now; this.hostSeenAt = this.lastProbe = now;
    this.rx.set(uid, now); this.tick = null;
    this.update(patch);
    if (s.isHost) this.lobby?.publishRoom(null, false);
    return true;
  }

  private promote(kind?: 'transfer' | 'return' | 'replacement', permanent = false) {
    const s = this.snapshot, self = this.getSelfPeerId(), now = this.clock();
    const reason = kind ?? (this.departedHost === s.hostUid ? 'leave' : this.closed ? 'close' : 'timeout');
    const patch = promotedHost(s, self, reason, permanent);
    this.connecting = this.hostSeenAt = null; this.departedHost = this.pendingTransfer = undefined; this.lastProbe = -Infinity; this.resetPeers();
    offlineLogger.info('NET', 'Promote host', { fromEpoch: s.epoch, epoch: patch.epoch, reason });
    this.wire!.announceHost(patch.epoch, patch.ownerUid);
    for (const m of patch.members) if (m.uid !== self) (m.isOnline ? this.rx : this.offlineAt).set(m.uid, now);
    this.commit(patch);
    this.syncNat();
  }

  private receive(uid: string, salt: string, ch: DataChannelIndex, bytes: Uint8Array, pending?: PendingPeer) {
    let e;
    try { e = decodeEnvelope(bytes); } catch { return; }
    if (getChannelForEnvelope(e.payload) !== ch) return;
    if (pending) {
      if (this.admit(uid, salt, pending, e.join) && uid === this.getSelfPeerId()) this.finish('replaced');
      return;
    }
    const s = this.snapshot;
    if (this.peerSid.get(uid) !== salt || (!s.isHost && uid !== s.hostUid)) return;
    this.rx.set(uid, this.clock());
    const cmd = e.roomCommand;
    if (cmd?.kind === Cmd.HEARTBEAT) return;
    if (s.isHost) {
      const sender = this.member(uid);
      if (!sender) return;
      if (cmd?.kind === Cmd.RECLAIM_HOST && uid === s.ownerUid) return this.returnHost(uid);
      if (this.isMutationFrozen()) return;
      if (cmd?.kind === Cmd.REQUEST_STATE) return this.welcome(uid);
      if (cmd) return this.applyCommand(sender, cmd);
      if (e.updateConfig) return this.applyConfig(e.updateConfig, sender);
    } else {
      if (e.membershipEnded) {
        const code = e.membershipEnded.code;
        return this.finish(code === End.HOST_CLOSED ? 'closed' : code === End.SESSION_REPLACED ? 'replaced' : 'kicked');
      }
      if (e.joinRejected) return this.finish('rejected', joinRejectionReason(e.joinRejected.code));
      if (e.welcome) {
        const { roomMeta, epoch } = e.welcome;
        if (epoch !== s.epoch || roomMeta?.hostUid !== uid || roomMeta.epoch !== epoch || !this.applyMeta(roomMeta, e.welcome)) return;
        if (this.connecting !== null) {
          this.reclaim = this.snapshot.ownerUid === this.getSelfPeerId();
          offlineLogger.info('NET', 'WELCOME', { phase: s.status === 'joining' ? 'join' : 'resync', epoch });
        }
        this.connecting = null;
        this.closed = false;
        if (uid === this.getSelfPeerId()) this.promote('replacement');
        this.syncNat();
        this.joining?.resolve(this.snapshot);
        this.joining = undefined;
        return;
      }
      if (this.connecting !== null) return;
      if (cmd?.kind === Cmd.LEAVE) return this.hostLeft(uid, true);
      if (e.roomMeta) return e.roomMeta.hostUid === uid && e.roomMeta.epoch === s.epoch && this.applyMeta(e.roomMeta);
      if (e.updateConfig?.pwdHash !== undefined) { this.pwdHash = e.updateConfig.pwdHash; return; }
      if (cmd?.kind === Cmd.TRANSFER_HOST) {
        const permanent = this.acceptTransfer(uid, cmd);
        if (permanent === undefined) return;
        if (this.offline !== null || this.options.isRoomEntryPending?.()) {
          if (cmd.targetUid === s.ownerUid) this.reclaim = true;
          else this.pendingTransfer = permanent;
        } else this.promote(cmd.targetUid === s.ownerUid ? 'return' : 'transfer', permanent);
        return;
      }
      if (e.presence && this.presence.accept(e.presence, s.roomCode, s.epoch)) this.notices.emit(e.presence);
      if (e.seatRejected) this.update({ lastError: e.seatRejected.code === 2 ? 'SEAT_REJECTED_OCCUPIED:' + e.seatRejected.robotId : 'SEAT_REJECTED_UNAVAILABLE' });
    }
    this.gameplay(uid, ch, e);
  }

  protected commit(patch: Partial<MultiplayerSnapshot> = {}, except?: string) {
    if (!this.transfer && this.snapshot.connectionNotice?.reason === 'handover' && patch.members &&
        patch.members.every(m => !m.isOnline || m.uid === this.getSelfPeerId() || this.peerSid.has(m.uid))) patch.connectionNotice = null;
    this.update({ ...patch, metaRevision: this.snapshot.metaRevision + 1 });
    this.send({ roomMeta: this.meta() }, this.getConnectedPeerIds().filter(uid => uid !== except));
    this.advertise();
  }
  tickSelfHealing(at?: number) {
    const wire = this.wire, now = at ?? this.clock(), s = this.snapshot;
    if (!wire || !s.roomCode) return;
    const busy = this.options.isRoomEntryPending?.() ?? false;
    // Timers can run before the queued Ch3 messages when the event loop resumes.
    if (!this.closed && (busy || now - this.lastTick > HOST_LOST_MS / 6)) this.restoredAt = now;
    this.lastTick = now;
    const rank = busy || s.isHost || !s.hostUid || !this.member(s.hostUid) ? -1
      : s.members.filter(m => m.isOnline && m.uid !== s.hostUid).findIndex(m => m.uid === wire.selfId);
    const lastHostRx = !s.isHost && s.hostUid && (s.members.length || s.status === 'connected')
      ? Math.max(this.rx.get(s.hostUid) ?? 0, this.restoredAt) : null;
    const silence = lastHostRx === null ? 0 : now - lastHostRx;
    if (!s.isHost && !this.closed && this.offline === null && (s.members.length || s.status === 'connected') &&
        (this.connecting !== null || silence >= HOST_LOST_MS / 2) && now - this.lastProbe >= HOST_LOST_MS / 2) {
      this.lastProbe = now; wire.queryHost();
    }
    if (this.offline !== null) this.offlineAt.clear();
    const hostAlive = !this.closed && this.hostSeenAt !== null && now - this.hostSeenAt < HOST_LOST_MS;
    const handover = this.transfer ? now - this.transfer.at < HOST_LOST_MS :
      s.isHost ? s.connectionNotice?.reason === 'handover' : s.status === 'connected' && !s.metaRevision;
    if (this.pendingTransfer !== undefined && !busy && !this.closed && this.offline === null && this.connecting === null) {
      return this.promote('transfer', this.pendingTransfer);
    }
    const { promote, notice } = evaluateConnection({ now, rank, lastHostRx, closed: this.closed, hostAlive, handover,
      signalLostAt: this.offline, connectingSince: this.connecting });
    if (promote) return this.promote();
    if (s.connectionNotice?.reason !== notice?.reason || s.connectionNotice?.blocking !== notice?.blocking) {
      this.update({ connectionNotice: notice });
      if (s.connectionNotice?.blocking && !notice?.blocking) this.syncNat();
    }
    if (notice?.blocking || this.connecting !== null || (handover && this.closed)) return;
    if (!s.isHost && !busy && !this.closed && this.offline === null && hostAlive && silence >= HOST_LOST_MS) {
      this.connecting = this.lastProbe = now; wire.retryHost(); wire.queryHost(); return;
    }
    if (this.reclaim && !busy && this.offline === null && !notice && !this.closed && s.ownerUid === wire.selfId &&
        this.sendEnvelope({ roomCommand: { kind: Cmd.RECLAIM_HOST } })) {
      this.reclaim = false; offlineLogger.info('NET', 'Auto reclaim host', { epoch: s.epoch });
    }
    this.maintainLinks(wire, now, lastHostRx);
  }
  private hostLeft(uid: string, voluntary = false) {
    if (voluntary) this.departedHost = uid;
    if (this.closed) return;
    this.closed = true; this.hostSeenAt = null; this.rx.set(uid, this.clock()); this.tickSelfHealing();
  }

  private finish(reason: 'leave' | 'switch' | 'close' | 'dispose' | 'version' | 'rejected' | 'closed' | 'replaced' | 'kicked', error?: string) {
    const prior = this.snapshot;
    if (this.wire) offlineLogger.info('NET', 'Room end', { epoch: prior.epoch, reason });
    this.pendingTransfer = undefined;
    this.sid = ''; this.wire?.close(); this.wire = undefined; this.resetPeers();
    this.hostSeenAt = null; this.departedHost = undefined; this.restoredAt = this.lastProbe = -Infinity;
    this.roster = new RoomMembership(); this.audio.reset();
    if (prior.isHost) this.lobby?.publishRoom(null);
    if (reason === 'closed' || reason === 'replaced' || reason === 'kicked') this.update({ isHost: false, connectionNotice: { reason, blocking: true } });
    else this.update({ ...initialRoom(this.engine.getCapabilities(), prior.directory), lastError: error ?? null });
    if (error) this.joining?.reject(new Error(error)); else this.joining?.resolve(this.snapshot);
    this.joining = undefined;
  }
  async retryRoomConnection() {
    const { roomCode, isHost, hostUid, connectionNotice } = this.snapshot;
    if (!roomCode) return;
    if (connectionNotice?.reason === 'replaced') await this.joinRoomByCode(roomCode, { pwdHash: this.pwdHash });
    else if (connectionNotice?.reason === 'signal') this.wire?.retrySignal();
    else if (!isHost && this.wire) {
      const now = this.clock();
      this.connecting = this.restoredAt = this.lastProbe = now;
      if (hostUid) this.rx.set(hostUid, now);
      this.update({ connectionNotice: null }); this.wire.retryHost(); this.wire.queryHost();
    }
  }
  async closeRoom() { if (this.snapshot.isHost) { this.send({ membershipEnded: { code: End.HOST_CLOSED } }, this.getConnectedPeerIds()); this.finish('close'); } }
  async leaveRoom() { this.send({ roomCommand: { kind: Cmd.LEAVE } }, this.getConnectedPeerIds()); this.finish('leave'); }
  async dispose() { this.finish('dispose'); this.lobby?.stop(); this.stops.forEach(stop => stop()); this.nat.stop(); }
}

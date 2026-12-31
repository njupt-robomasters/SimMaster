import type { DataChannelIndex, RoomDirectoryEntry } from '@/contracts';
import type { RoomConnectionNotice } from '@/contracts/RoomRecovery';
import { getRandomBytes, bytesToHex } from '@/identity/cryptoPrimitives';
import { readSeatVehicles } from '@/sim/seatVehicles';
import type { ILobbyDirectory } from './ILobbyDirectory';
import type { IRoomTransport, PendingPeer } from './IRoomTransport';
import { HOST_LOST_MS } from './netConstants';
import { webNetwork } from './NetworkProvider';
import { RelayPool } from './RelayPool';
import { evaluateConnection, winsElection, versionMismatch } from './SimpleRoomCore';
import { APP_VERSION, decodeEnvelope, encodeEnvelope, getChannelForEnvelope, JoinRejectCode as Reject,
  MembershipEndCode as End, RoomCommandKind as Cmd, type JoinMsg } from './ProtoCodec';
import { RoomActions } from './multiplayer/RoomActions';
import { hostPatch, lobbyEntry, participant, RoomMembership } from './multiplayer/RoomMembership';
import { passwordHash, signJoin, validateJoin } from './multiplayer/join';
import { encodeRoomShareCode, evaluateSeatEligibility, initialRoom, parseRoomShareCode, type HostRoomOptions,
  type JoinRoomOptions, type MultiplayerSnapshot, type UnifiedMultiplayerOptions } from './multiplayer/roomShareAndDirectory';
export * from './multiplayer/roomShareAndDirectory';

export class UnifiedMultiplayerManager extends RoomActions {
  private readonly network = this.options.network ?? webNetwork;
  private readonly pool = this.options.relayPool ?? new RelayPool();
  private readonly stops: (() => void)[];
  private lobby?: ILobbyDirectory;
  private wire?: IRoomTransport;
  private sid = '';
  private peerSid = new Map<string, string>();
  private rx = new Map<string, number>();
  private offline: number | null = null;
  private connecting: number | null = null;
  private closed = false;
  private readonly clock = this.options.nowFn ?? (() => performance.now());
  private restoredAt = -Infinity;
  private lastTx = -Infinity;
  private joining?: { resolve(s: MultiplayerSnapshot): void; reject(e: Error): void };

  constructor(options: UnifiedMultiplayerOptions = {}) {
    super(options);
    this.stops = [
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
  async startLobbyDiscovery() {
    this.network.prefetch();
    this.directory().startDiscovery(directory => this.update({ directory }));
  }
  async refreshDiscovery() { return this.lobby ? this.lobby.refreshNow() : this.startLobbyDiscovery(); }
  async stopLobbyDiscovery() {
    if (this.snapshot.isHost) return;
    this.lobby?.stop();
    this.lobby = undefined;
  }
  private advertise() {
    const entry = lobbyEntry(this.snapshot);
    if (entry) this.directory().publishRoom(entry);
    else this.lobby?.publishRoom(null);
  }
  getResumeInfo() {
    const { roomCode, status } = this.snapshot;
    return this.wire && roomCode && (status === 'hosting' || status === 'connected') ? { roomCode, pwdHash: this.pwdHash } : null;
  }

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
    if (this.snapshot.roomCode) this.finish();
    this.network.prefetch();
    const sid = this.sid = bytesToHex(getRandomBytes(12));
    const urls = [...new Set([...this.pool.getEnabledUrls(), ...customMqttRelays])];
    this.pwdHash = hash;
    this.offline = this.clock();
    this.connecting = host ? null : this.clock();
    this.roster.vehicles = readSeatVehicles(host?.slotVehicles);
    this.roster.hostParams = host?.robotParameters ?? null;
    this.wire = this.network.room({ urls, roomCode, sid, selfId: id.publicPlayerId, events: {
      onReady: (ready, silent = 0) => {
        if (sid !== this.sid) return;
        if (ready && this.offline !== null) { this.restoredAt = this.clock(); this.closed = false; }
        this.offline = ready ? null : this.offline ?? this.clock() - silent;
        this.tickSelfHealing();
      },
      onVersion: v => { if (this.joining && this.sid === sid) this.finish(versionMismatch(v)); },
      onHost: (...args) => sid === this.sid && this.follow(...args),
      onOpen: (uid, salt) => {
        if (this.sid === sid) this.send({ join: signJoin(id, this.pwdHash, roomCode, salt, sid) }, [uid]);
      },
      onMessage: (uid, salt, ch, bytes, pending) => { if (sid === this.sid) this.receive(uid, salt, ch, bytes, pending); },
      onClose: (uid, salt) => {
        if (this.sid !== sid || this.peerSid.get(uid) !== salt) return;
        if (!this.snapshot.isHost) { this.closed = true; this.rx.set(uid, this.clock()); }
        this.tickSelfHealing();
      },
    } });
    this.update({ roomCode, shareCode, lastError: null, hasPassword: !!hash,
      ...(host ? hostPatch(id, host, this.engine.getCapabilities()) : { status: 'joining' }) });
    if (host) { this.wire.announceHost(1, id.publicPlayerId); this.advertise(); }
    else this.wire.queryHost();
  }

  private follow(uid: string, salt: string, epoch: number, ownerUid: string) {
    const s = this.snapshot;
    if (!epoch || (s.members.length && !this.member(uid))) return false;
    if (s.hostUid === uid && epoch === s.epoch) return !s.isHost && this.peerSid.get(uid) === salt;
    if (!winsElection(epoch, this.member(uid)?.joinSeq ?? 0, s.epoch, this.member(s.hostUid!)?.joinSeq ?? Infinity)) return false;
    this.peerSid.clear();
    this.peerSid.set(uid, salt);
    this.closed = false;
    this.connecting ??= this.clock();
    this.rx.set(uid, this.clock());
    // Revisions and match sequences are local to the elected host.
    this.tick = null;
    this.update({ isHost: false, hostUid: uid, ownerUid, epoch, metaRevision: 0, arenaEpoch: 0,
      status: s.members.length ? 'connected' : 'joining', localConnectionPath: 'connecting' });
    if (s.isHost) this.advertise();
    return true;
  }

  private promote(ownerUid = this.snapshot.ownerUid!) {
    const { epoch, hostUid, members } = this.snapshot;
    const self = this.getSelfPeerId();
    this.connecting = null;
    this.peerSid.clear();
    this.closed = false;
    this.wire!.announceHost(epoch + 1, ownerUid);
    this.commit({ status: 'hosting', hostUid: self, ownerUid, epoch: epoch + 1, isHost: true, connectionNotice: null,
      localConnectionPath: 'local-host', members: members.map(m => {
        if (m.uid === self) return { ...m, connectionPath: 'local-host', rttMs: 0, isOnline: true };
        this.rx.set(m.uid, this.clock());
        return { ...m, isOnline: m.uid !== hostUid && m.isOnline, connectionPath: 'connecting' };
      }) });
  }

  private admit(uid: string, salt: string, pending: PendingPeer, join?: JoinMsg) {
    const s = this.snapshot;
    const old = this.member(uid);
    const code = join && s.isHost ? validateJoin(join, uid, this.sid, salt, {
      code: s.roomCode!, pwdHash: this.pwdHash, allow: s.allowJoin || !!old || s.ownerUid === uid, kicked: this.roster.kicked.has(uid),
    }) : Reject.INVALID_IDENTITY;
    if (code || !join) return pending.reject(encodeEnvelope({ joinRejected: { code } }));
    if (old && this.peerSid.get(uid) !== salt) this.send({ membershipEnded: { code: End.SESSION_REPLACED } }, [uid]);
    if (!pending.accept()) return;
    this.peerSid.set(uid, salt);
    this.rx.set(uid, this.clock());
    const m = { ...old ?? participant(uid, join.name, ++this.roster.joinSeq), displayName: join.name, isOnline: true };
    if (m.robotId) this.remoteSync.resetPilotClock(m.robotId);
    this.presence.verified(m);
    this.commit({ members: old ? s.members.map(x => x === old ? m : x) : [...s.members, m] }, uid);
    this.welcome(uid);
    if (uid === this.getSelfPeerId()) this.finish(undefined, 'replaced');
  }

  private welcome(uid: string) {
    this.send({ welcome: { epoch: this.snapshot.epoch, roomMeta: this.meta(),
      matchTick: this.tick ?? undefined, props: this.snapshot.propStates } }, [uid]);
  }

  private receive(uid: string, salt: string, ch: DataChannelIndex, bytes: Uint8Array, pending?: PendingPeer) {
    let e;
    try { e = decodeEnvelope(bytes); } catch { return; }
    if (getChannelForEnvelope(e.payload) !== ch) return;
    if (pending) return this.admit(uid, salt, pending, e.join);
    const s = this.snapshot;
    if (this.peerSid.get(uid) !== salt || (!s.isHost && uid !== s.hostUid)) return;
    this.rx.set(uid, this.clock());
    const cmd = e.roomCommand;
    if (s.isHost) {
      const sender = this.member(uid);
      if (!sender || this.isMutationFrozen()) return;
      if (cmd?.kind === Cmd.REQUEST_STATE) return this.welcome(uid);
      if (cmd) return this.applyCommand(sender, cmd);
      if (e.updateConfig) return this.applyConfig(e.updateConfig, sender);
    } else {
      if (e.membershipEnded) {
        const code = e.membershipEnded.code;
        return this.finish(undefined, code === End.HOST_CLOSED ? 'closed' : code === End.SESSION_REPLACED ? 'replaced' : 'kicked');
      }
      if (e.joinRejected) {
        const reason = ['入房失败', '房间已关闭加入', '房间密码错误', '已被房主移出房间', '身份验证失败', '房间版本不一致'];
        return this.finish(reason[e.joinRejected.code ?? 0]);
      }
      if (e.welcome) {
        const { roomMeta, epoch } = e.welcome;
        if (epoch !== s.epoch || roomMeta?.hostUid !== uid || roomMeta.epoch !== epoch || !this.applyMeta(roomMeta, e.welcome)) return;
        this.connecting = null;
        this.closed = false;
        if (uid === this.getSelfPeerId()) this.promote();
        this.joining?.resolve(this.snapshot);
        this.joining = undefined;
        return;
      }
      if (this.connecting !== null) return;
      if (e.roomMeta) return e.roomMeta.hostUid === uid && e.roomMeta.epoch === s.epoch && this.applyMeta(e.roomMeta);
      if (e.updateConfig?.pwdHash !== undefined) { this.pwdHash = e.updateConfig.pwdHash; return; }
      if (cmd?.kind === Cmd.TRANSFER_HOST && cmd.targetUid === this.getSelfPeerId()) return this.promote(cmd.flag ? cmd.targetUid : s.ownerUid!);
      if (e.presence && this.presence.accept(e.presence, s.roomCode, s.epoch)) this.notices.emit(e.presence);
      if (e.seatRejected) this.update({ lastError: e.seatRejected.code === 2 ? 'SEAT_REJECTED_OCCUPIED:' + e.seatRejected.robotId : 'SEAT_REJECTED_UNAVAILABLE' });
    }
    this.gameplay(uid, ch, e);
  }

  protected commit(patch: Partial<MultiplayerSnapshot> = {}, except?: string) {
    this.update({ ...patch, metaRevision: this.snapshot.metaRevision + 1 });
    this.send({ roomMeta: this.meta() }, this.getConnectedPeerIds().filter(uid => uid !== except));
    this.advertise();
  }
  protected sendRawChannelBytes(ch: DataChannelIndex, bytes: Uint8Array, uid: string) {
    if (!this.wire?.send(uid, ch, bytes)) return false;
    this.lastTx = this.clock();
    return true;
  }
  protected dropPeer(uid: string) {
    this.rx.delete(uid);
    this.peerSid.delete(uid);
    this.wire?.disconnectPeer(uid);
  }
  getConnectedPeerIds() { return [...this.peerSid.keys()].filter(uid => this.wire?.getPeerLink(uid).open); }

  tickSelfHealing(at?: number) {
    const wire = this.wire, now = at ?? this.clock(), s = this.snapshot;
    if (!wire || !s.roomCode) return;
    const rank = s.members.filter(m => m.isOnline && m.uid !== s.hostUid).findIndex(m => m.uid === wire.selfId);
    const lastHostRx = !s.isHost && s.hostUid && s.members.length ? Math.max(this.rx.get(s.hostUid) ?? 0, this.restoredAt) : null;
    const { promote, notice } = evaluateConnection({ now, rank, lastHostRx, closed: this.closed,
      signalLostAt: this.offline, connectingSince: this.connecting });
    if (promote) return this.promote();
    if (s.connectionNotice?.reason !== notice?.reason || s.connectionNotice?.blocking !== notice?.blocking) this.update({ connectionNotice: notice });
    if (notice?.blocking || this.connecting !== null) return;
    if (!s.isHost && now - this.lastTx >= HOST_LOST_MS / 6) this.sendEnvelope({ roomCommand: { kind: Cmd.HEARTBEAT } });
    this.refreshLinks(wire, this.rx, now);
  }

  private finish(error?: string, reason?: RoomConnectionNotice['reason']) {
    const prior = this.snapshot;
    this.sid = '';
    this.wire?.close();
    this.wire = undefined;
    this.peerSid.clear();
    this.rx.clear();
    this.restoredAt = this.lastTx = -Infinity;
    this.closed = false;
    this.roster = new RoomMembership();
    this.audio.reset();
    this.presence.clear();
    if (prior.isHost) this.lobby?.publishRoom(null);
    if (reason) this.update({ isHost: false, connectionNotice: { reason, blocking: true } });
    else this.update({ ...initialRoom(this.engine.getCapabilities(), prior.directory), lastError: error ?? null });
    if (error) this.joining?.reject(new Error(error));
    else this.joining?.resolve(this.snapshot);
    this.joining = undefined;
  }
  async retryRoomConnection() {
    const { roomCode, isHost, connectionNotice } = this.snapshot;
    if (!roomCode) return;
    if (connectionNotice?.reason === 'replaced') await this.joinRoomByCode(roomCode, { pwdHash: this.pwdHash });
    else if (!isHost) this.wire?.queryHost();
  }
  async closeRoom() {
    if (!this.snapshot.isHost) return;
    this.sendEnvelope({ membershipEnded: { code: End.HOST_CLOSED } });
    this.finish();
  }
  async leaveRoom() {
    if (!this.snapshot.isHost) this.sendEnvelope({ roomCommand: { kind: Cmd.LEAVE } });
    this.finish();
  }
  async dispose() {
    this.finish();
    this.lobby?.stop();
    this.stops.forEach(stop => stop());
  }
}

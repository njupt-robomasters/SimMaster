import { natDetector } from '../NatTypeDetector';
import { canReceiveHostTransfer, getDefaultLobbyRulesForMode, resolveRoomName, type DataChannelIndex, type ArenaId, type LobbyRules, type MatchStartingFormations,
  type RoomMemberView, type VenueId } from '@/contracts';
import { isNatType } from '@/contracts/NatTypes';
import { normalizeDisplayName } from '@/identity/identityBackup';
import { isRobotProfileId } from '@/contracts/RobotAssetPaths';
import { offlineLogger } from '@/logging';
import { defaultSeatProfile } from '@/sim/seatVehicles';
import type { IRoomTransport, PendingPeer } from '../IRoomTransport';
import { HOST_LOST_MS } from '../netConstants';
import { grantsOwnership } from '../SimpleRoomCore';
import { encodeEnvelope, JoinRejectCode as Reject, type JoinMsg, MembershipEndCode, RoomCommandKind as Cmd, SeatRejectCode,
  type PlayerActionReqMsg, type PropPoseStateMsg, type RoomCommandMsg, type UpdateConfigMsg } from '../ProtoCodec';
import { arenaIdToWireMapId, isRobotSeatAvailableInArena } from '../sync/ArenaMapCodec';
import { robotCommandIntent } from '../sync/robotEditAccess';
import { MultiplayerStateSync } from './multiplayerStateSync';
import { configurationPatch, participant, mergeFormations } from './RoomMembership';
import { passwordHash, validateJoin } from './join';

/** Every guest action is an intent. Only the current host can commit a roster or rules change. */
export abstract class RoomActions extends MultiplayerStateSync {
  protected pwdHash = '';
  protected wire?: IRoomTransport;
  protected sid = '';
  protected readonly clock = this.options.nowFn ?? (() => performance.now());
  private readonly lastTx = new Map<string, number>();
  private returnSid?: string;
  protected transfer?: { target: string; permanent: boolean; at: number };
  protected reclaim = false;
  protected closed = false;
  protected readonly nat = this.options.natDetector ?? natDetector;
  protected syncNat() {
    const self = this.member();
    const text = this.nat.snapshot().natType;
    if (!self || this.isMutationFrozen() || self.natType === text) return;
    const cmd = { kind: Cmd.UPDATE_NAT, text };
    if (this.snapshot.isHost) this.applyCommand(self, cmd);
    else this.sendEnvelope({ roomCommand: cmd });
  }
  protected resetPeers() {
    this.peerSid.clear();
    this.rx.clear();
    this.offlineAt.clear();
    this.lastTx.clear();
    this.returnSid = undefined;
    this.transfer = undefined;
    this.presence.clear();
    this.reclaim = false;
    this.closed = false;
  }
  protected maintainLinks(wire: IRoomTransport, now: number, lastHostRx: number | null) {
    const idle = this.getConnectedPeerIds().filter(uid => now - (this.lastTx.get(uid) ?? -Infinity) >= HOST_LOST_MS / 6);
    if (idle.length) this.send({ roomCommand: { kind: Cmd.HEARTBEAT } }, idle);
    this.refreshLinks(wire, now, lastHostRx);
    const { isHost, ownerUid } = this.snapshot;
    if (isHost && ownerUid && this.returnSid && this.returnSid === this.peerSid.get(ownerUid)) this.returnHost(ownerUid);
  }
  getResumeInfo() {
    const { roomCode, status } = this.snapshot;
    return this.wire && roomCode && (status === 'hosting' || status === 'connected') ? { roomCode, pwdHash: this.pwdHash } : null;
  }
  protected admit(uid: string, salt: string, pending: PendingPeer, join?: JoinMsg) {
    const s = this.snapshot;
    const old = this.member(uid);
    const code = join && s.isHost ? validateJoin(join, uid, this.sid, salt, {
      code: s.roomCode!, pwdHash: this.pwdHash, allow: s.allowJoin || !!old || s.ownerUid === uid, kicked: this.roster.kicked.has(uid),
    }) : Reject.INVALID_IDENTITY;
    if (code || !join) {
      const reason = Object.entries(Reject).find(([, value]) => value === code)?.[0];
      offlineLogger.warn('NET', 'JOIN rejected', { reason });
      return pending.reject(encodeEnvelope({ joinRejected: { code } }));
    }
    if (old && this.peerSid.get(uid) !== salt) this.send({ membershipEnded: { code: MembershipEndCode.SESSION_REPLACED } }, [uid]);
    if (!pending.accept()) return;
    if (this.transfer?.target === uid && this.peerSid.get(uid) !== salt) this.transfer = undefined;
    offlineLogger.info('NET', 'JOIN accepted', { epoch: s.epoch, returning: !!old });
    this.peerSid.set(uid, salt);
    if (uid === s.ownerUid) this.returnSid = undefined;
    this.offlineAt.delete(uid);
    this.rx.set(uid, this.clock());
    const m: RoomMemberView = { ...old ?? participant(uid, join.name, ++this.roster.joinSeq), displayName: join.name,
      natType: isNatType(join.natType) ? join.natType : 'unknown', isOnline: true };
    if (m.robotId) this.remoteSync.resetPilotClock(m.robotId);
    this.presence.verified(m);
    this.commit({ members: old ? s.members.map(x => x === old ? m : x) : [...s.members, m] }, uid);
    this.welcome(uid);
    return true;
  }
  protected sendRawChannelBytes(ch: DataChannelIndex, bytes: Uint8Array, uid: string) {
    if (!this.wire?.send(uid, ch, bytes)) return false;
    // Track reliable Ch3 sends so 30 Hz unreliable Ch0 traffic cannot suppress heartbeats.
    if (ch === 3) this.lastTx.set(uid, this.clock());
    return true;
  }
  protected dropPeer(uid: string) {
    this.lastTx.delete(uid);
    this.rx.delete(uid);
    this.offlineAt.delete(uid);
    this.peerSid.delete(uid);
    this.wire?.disconnectPeer(uid);
  }
  getConnectedPeerIds() { return [...this.peerSid.keys()].filter(uid => this.wire?.getPeerLink(uid).open); }
  private isAdmin() { return this.snapshot.isHost || !!this.member()?.isAdmin; }
  private configure(patch: UpdateConfigMsg) {
    if (this.isMutationFrozen()) return false;
    const s = this.snapshot;
    const config = { mapId: arenaIdToWireMapId(s.arenaId), changeMap: false, ...patch };
    if (!s.roomCode || s.isHost) return this.applyConfig(config);
    return (this.isAdmin() || !!patch.startingFormations) && this.sendEnvelope({ updateConfig: config });
  }

  protected applyConfig(cfg: UpdateConfigMsg, sender?: RoomMemberView) {
    const patch = configurationPatch(this.snapshot, cfg, !!this.pwdHash, sender);
    if (!patch) return false;
    if (this.snapshot.isHost) this.commit(patch);
    else this.update(patch);
    return true;
  }

  applyLobbyRules(rules: Partial<LobbyRules>) {
    this.configure({ rules: { ...this.snapshot.rules, ...rules } });
    return this.snapshot.seatEligibility;
  }

  setRoomAccess(patch: { allowJoin?: boolean; publicVisible?: boolean; password?: string }) {
    if (this.snapshot.isHost && !this.isMutationFrozen()) {
      if (patch.password !== undefined) {
        this.pwdHash = passwordHash(this.snapshot.roomCode!, patch.password);
        this.sendEnvelope({ updateConfig: { pwdHash: this.pwdHash } });
      }
      this.configure({ acceptsNewConnections: patch.allowJoin, broadcastInLobby: patch.publicVisible });
    }
    const { allowJoin, publicVisible } = this.snapshot;
    return { allowJoin, publicVisible };
  }

  updateArena(arenaId: ArenaId, venueId?: VenueId, overrides?: Partial<LobbyRules>) {
    const rules = arenaId === this.snapshot.arenaId ? this.snapshot.rules : getDefaultLobbyRulesForMode(arenaId, !!this.snapshot.roomCode);
    return this.configure({ changeMap: true, mapId: arenaIdToWireMapId(arenaId), venueId, rules: { ...rules, ...overrides } });
  }

  updateStartingFormations(formations: MatchStartingFormations, team?: 'red' | 'blue') {
    if (this.snapshot.roomCode && !this.isAdmin()) {
      const seat = this.member()?.robotId;
      if (!seat || (team && team !== (seat >= 100 ? 'blue' : 'red'))) return false;
    }
    return this.configure({ startingFormations: mergeFormations(this.snapshot.startingFormations, formations, team) });
  }

  renameRoom(name: string): boolean {
    const self = this.member();
    const s = this.snapshot;
    if (!s.isHost || !self?.isOnline || !self.isVerifiedIdentity || self.uid !== s.hostUid || this.isMutationFrozen()) return false;
    const roomName = resolveRoomName(name, self.displayName);
    if (roomName !== s.roomName) this.commit({ roomName });
    return true;
  }

  sendRefereeCommandIntent(action: string, target?: number, value?: number) {
    if (this.snapshot.isHost) return false;
    const refereeCmd = robotCommandIntent(this.member(), this.getAcceptedMatchTick()?.stage, action, target, value);
    return !!refereeCmd && this.sendEnvelope({ refereeCmd });
  }
  sendPlayerActionIntent(playerAction: PlayerActionReqMsg) {
    return !this.snapshot.isHost && this.sendEnvelope({ playerAction });
  }
  sendPropOverrideIntent(state: PropPoseStateMsg) {
    if (this.snapshot.isHost) return this.publishAuthoritativePropOverride(state);
    return this.isAdmin() && this.sendEnvelope({ propOverride: { state, arenaEpoch: this.getArenaEpoch() } });
  }

  protected remove(uid: string, kick = false) {
    if (kick) {
      this.roster.kicked.add(uid);
      this.sendEnvelope({ membershipEnded: { code: MembershipEndCode.KICKED } }, uid);
    }
    this.presence.cancel(uid);
    this.dropPeer(uid);
    this.commit({ members: this.snapshot.members.filter(m => m.uid !== uid) });
  }

  private command(roomCommand: RoomCommandMsg) {
    const self = this.member();
    if (!self || this.isMutationFrozen()) return false;
    return this.snapshot.isHost ? this.applyCommand(self, roomCommand) : this.sendEnvelope({ roomCommand });
  }

  protected applyCommand(sender: RoomMemberView, cmd: RoomCommandMsg): boolean {
    const { members, hostUid, ownerUid, arenaId, rules } = this.snapshot;
    const uid = sender.uid;
    const target = this.member(cmd.targetUid);
    let patch: Partial<RoomMemberView>;
    switch (cmd.kind) {
      case Cmd.LEAVE: this.remove(uid); return true;
      case Cmd.KICK_MEMBER:
        if (!target || target.uid === uid || target.uid === hostUid || target.uid === ownerUid ||
          (uid !== hostUid && (!sender.isAdmin || target.isAdmin))) return false;
        this.remove(target.uid, true);
        return true;
      case Cmd.SET_ADMIN:
        if (uid !== hostUid || !target || target.uid === hostUid) return false;
        this.commit({ members: members.map(m => m === target ? { ...m, isAdmin: !!cmd.flag } : m) });
        return true;
      case Cmd.REVOKE_ADMINS:
        if (uid !== hostUid) return false;
        this.commit({ members: members.map(m => ({ ...m, isAdmin: false })) });
        return true;
      case Cmd.SET_READY: patch = { isReady: !!cmd.flag }; break;
      case Cmd.UPDATE_NAT:
        if (!isNatType(cmd.text) || sender.natType === cmd.text) return false;
        patch = { natType: cmd.text };
        break;
      case Cmd.RENAME_MEMBER:
        try { patch = { displayName: normalizeDisplayName(cmd.text ?? '') }; }
        catch { return false; }
        break;
      case Cmd.SELECT_VEHICLE:
        if (!sender.robotId || sender.robotId !== cmd.value || !isRobotProfileId(cmd.text)) return false;
        patch = { profileId: cmd.text };
        break;
      case Cmd.SEAT_UPDATE: {
        const id = cmd.value ?? 0;
        const occupied = !!id && members.some(m => m.uid !== uid && m.isOnline && m.robotId === id);
        if (occupied || (id && (!isRobotSeatAvailableInArena(arenaId, id, rules) || (!rules.allowDirectControl && !cmd.flag)))) {
          this.sendEnvelope({ seatRejected: { robotId: id, code: occupied ? SeatRejectCode.OCCUPIED : SeatRejectCode.UNAVAILABLE } }, uid);
          return false;
        }
        patch = { role: id ? 0 : 1, robotId: id, hasLocalEngine: !!cmd.flag,
          profileId: id ? this.getSeatProfile(id) ?? defaultSeatProfile(id) : sender.profileId };
        break;
      }
      default: return false;
    }
    this.commit({ members: members.map(m => m === sender ? { ...m, ...patch } :
      patch.robotId && patch.robotId === m.robotId ? { ...m, role: 1, robotId: 0 } : m) });
    return true;
  }

  setReady(flag: boolean) { return this.command({ kind: Cmd.SET_READY, flag }); }
  renameSelf(text: string) { return this.command({ kind: Cmd.RENAME_MEMBER, text }); }
  setMemberAdmin(targetUid: string, flag: boolean) {
    return this.snapshot.isHost && this.command({ kind: Cmd.SET_ADMIN, targetUid, flag });
  }
  revokeAllAdmins() { return this.snapshot.isHost && this.command({ kind: Cmd.REVOKE_ADMINS }); }
  protected returnHost(uid: string) {
    // Freeze and roster refresh can both delay handback. Only the requesting session may receive it.
    this.returnSid = this.transferHost(uid, false) ? undefined : this.peerSid.get(uid);
  }
  transferHost(uid: string, permanent = true) {
    const { isHost, hostUid, ownerUid } = this.snapshot;
    const self = this.getSelfPeerId(), target = this.member(uid);
    if (!isHost || self !== hostUid || !target || !canReceiveHostTransfer(target, self)) return false;
    const flag = grantsOwnership(self, ownerUid, permanent);
    const intent = { roomCommand: { kind: Cmd.TRANSFER_HOST, targetUid: uid, flag } };
    if (!this.sendEnvelope(intent, uid)) return false;
    // A live guest must see the owner's Ch3 grant before trusting a changed owner on MQTT.
    if (flag) this.send(intent, this.getConnectedPeerIds().filter(id => id !== uid));
    this.observeTransfer(uid, flag);
    return true;
  }
  private observeTransfer(target: string, permanent: boolean) {
    this.transfer = { target, permanent, at: this.clock() };
    this.update({ connectionNotice: { reason: 'handover', blocking: false } });
  }
  protected acceptTransfer(sender: string, cmd: RoomCommandMsg) {
    const target = cmd.targetUid && this.member(cmd.targetUid);
    if (!target || !canReceiveHostTransfer(target, sender)) return;
    const permanent = grantsOwnership(sender, this.snapshot.ownerUid, cmd.flag);
    if (target.uid === this.getSelfPeerId()) return permanent;
    if (permanent) {
      this.observeTransfer(target.uid, true);
      this.wire?.queryHost(); // The first announcement may already have arrived ahead of Ch3.
    }
  }
  kickMember(targetUid: string) {
    const target = this.member(targetUid);
    if (!target || targetUid === this.getSelfPeerId() || targetUid === this.snapshot.hostUid ||
      !this.isAdmin() || (target.isAdmin && !this.snapshot.isHost)) return false;
    return this.command({ kind: Cmd.KICK_MEMBER, targetUid });
  }

  selectSeat(robotId: number, role: number, _profileId?: string): { ok: boolean; reason?: string } {
    const id = role === 1 ? 0 : robotId;
    const s = this.snapshot;
    if (id && !isRobotSeatAvailableInArena(s.arenaId, id, s.rules)) return { ok: false, reason: '该席位暂未开放' };
    if (id && !s.seatEligibility.canJoinCombatSeat) return { ok: false, reason: s.seatEligibility.guidanceMessage! };
    if (id && s.members.some(m => m.isOnline && m.robotId === id && m.uid !== this.getSelfPeerId())) {
      return { ok: false, reason: `席位 #${id} 已被其他选手占用` };
    }
    if (s.lastError?.startsWith('SEAT_REJECTED')) this.update({ lastError: null });
    const caps = this.engine.getCapabilities();
    return { ok: this.command({ kind: Cmd.SEAT_UPDATE, value: id, flag: caps.localEngineConnected && !!caps.availableMcuBackends.length }) };
  }

  selectVehicle(text: string, robotId?: number) {
    if (!isRobotProfileId(text)) return false;
    const value = robotId ?? this.member()?.robotId;
    return !!value && this.member()?.robotId === value && this.command({ kind: Cmd.SELECT_VEHICLE, value, text });
  }
}

import { natDetector } from '../NatTypeDetector';
import {
  canReceiveHostTransfer, getDefaultLobbyRulesForMode, resolveRoomName,
  type ArenaId, type LobbyRules, type MatchStartingFormations, type RoomMemberView, type VenueId,
} from '@/contracts';
import { isNatType } from '@/contracts/NatTypes';
import { normalizeDisplayName } from '@/identity/identityBackup';
import { isRobotProfileId } from '@/contracts/RobotAssetPaths';
import { offlineLogger } from '@/logging';
import { defaultSeatProfile } from '@/sim/seatVehicles';
import type { IRoomTransport, PendingPeer } from '../IRoomTransport';
import { HOST_LOST_MS } from '../netConstants';
import { grantsOwnership } from '../SimpleRoomCore';
import {
  encodeEnvelope, JoinRejectCode as Reject, type JoinMsg, MembershipEndCode, RoomCommandKind as Cmd, SeatRejectCode,
  type PlayerActionReqMsg, type PropPoseStateMsg, type RoomCommandMsg, type UpdateConfigMsg,
} from '../ProtoCodec';
import { arenaIdToWireMapId, isRobotSeatAvailableInArena } from '../sync/ArenaMapCodec';
import { robotCommandIntent } from '../sync/robotEditAccess';
import type { MultiplayerStateSync } from './multiplayerStateSync';
import { configurationPatch, mergeFormations, participant } from './RoomMembership';
import { passwordHash, validateJoin } from './join';
import type { MultiplayerSnapshot, UnifiedMultiplayerOptions } from './roomShareAndDirectory';

export const PUBLIC_VISIBILITY_THROTTLE_MS = 500;
export const ROOM_MUTATION_FROZEN_ERROR = '当前房间状态同步中，暂不可修改设置';

export interface RoomAccessResult {
  allowJoin: boolean;
  publicVisible: boolean;
  applied: boolean;
  throttled?: boolean;
  reason?: 'frozen' | 'not-host' | 'unchanged';
}

export interface RoomActionHooks {
  getWire(): IRoomTransport | undefined;
  getSid(): string;
  getConnectedPeerIds(): string[];
  isFrozen(): boolean;
  dropPeer(uid: string): void;
  commit(patch?: Partial<MultiplayerSnapshot>, except?: string, advertiseNow?: boolean, beforeEmit?: () => void): void;
  advertise(): void;
  observeTransfer(target: string, permanent: boolean): void;
  clearTransferIfTarget(uid: string, changedSession: boolean): void;
}

/** Composed host/guest room control & admission controller. Zero inheritance. */
export class RoomActions {
  pwdHash = '';
  readonly lastTx = new Map<string, number>();
  returnSid?: string;
  readonly nat;
  private lastPublicPublishAt = -Infinity;
  private lastPublicWithdrawAt = -Infinity;
  private lastAdvertisedPublic: boolean | null = null;
  private visibilityTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly state: MultiplayerStateSync,
    private readonly clock: () => number,
    options: UnifiedMultiplayerOptions,
    private readonly hooks: RoomActionHooks,
  ) {
    this.nat = options.natDetector ?? natDetector;
  }

  clearPendingVisibilityBroadcast(): void {
    if (this.visibilityTimer !== undefined) {
      clearTimeout(this.visibilityTimer);
      this.visibilityTimer = undefined;
    }
    this.lastPublicPublishAt = -Infinity;
    this.lastPublicWithdrawAt = -Infinity;
    this.lastAdvertisedPublic = null;
  }

  noteAdvertised(publicVisible: boolean): void {
    this.lastAdvertisedPublic = publicVisible;
  }

  resetPeers(): void {
    this.state.peerSid.clear();
    this.state.rx.clear();
    this.state.offlineAt.clear();
    this.lastTx.clear();
    this.returnSid = undefined;
    this.state.presence.clear();
  }

  syncNat(): void {
    const self = this.state.member();
    const text = this.nat.snapshot().natType;
    if (!self || this.hooks.isFrozen() || self.natType === text) return;
    const cmd = { kind: Cmd.UPDATE_NAT, text };
    if (this.state.snapshot.isHost) this.applyCommand(self, cmd);
    else this.state.sendEnvelope({ roomCommand: cmd });
  }

  maintainLinks(wire: IRoomTransport, now: number, lastHostRx: number | null): void {
    const idle = this.hooks.getConnectedPeerIds().filter(uid => now - (this.lastTx.get(uid) ?? -Infinity) >= HOST_LOST_MS / 6);
    if (idle.length) this.state.send({ roomCommand: { kind: Cmd.HEARTBEAT } }, idle);
    this.state.refreshLinks(wire, now, lastHostRx);
    const { isHost, ownerUid } = this.state.snapshot;
    if (isHost && ownerUid && this.returnSid && this.returnSid === this.state.peerSid.get(ownerUid)) {
      this.returnHost(ownerUid);
    }
  }

  getResumeInfo() {
    const { roomCode, status } = this.state.snapshot;
    return this.hooks.getWire() && roomCode && (status === 'hosting' || status === 'connected')
      ? { roomCode, pwdHash: this.pwdHash } : null;
  }

  admit(uid: string, salt: string, pending: PendingPeer, join?: JoinMsg): boolean | undefined {
    const s = this.state.snapshot;
    const old = this.state.member(uid);
    const code = join && s.isHost ? validateJoin(join, uid, this.hooks.getSid(), salt, {
      code: s.roomCode!, pwdHash: this.pwdHash, allow: s.allowJoin || !!old || s.ownerUid === uid, kicked: this.state.roster.kicked.has(uid),
    }) : Reject.INVALID_IDENTITY;
    if (code || !join) {
      const reason = Object.entries(Reject).find(([, value]) => value === code)?.[0];
      offlineLogger.warn('NET', 'JOIN rejected', { reason });
      pending.reject(encodeEnvelope({ joinRejected: { code } }));
      return undefined;
    }
    const changedSession = this.state.peerSid.get(uid) !== salt;
    if (old && changedSession) this.state.send({ membershipEnded: { code: MembershipEndCode.SESSION_REPLACED } }, [uid]);
    if (!pending.accept()) return undefined;
    this.hooks.clearTransferIfTarget(uid, changedSession);
    offlineLogger.info('NET', 'JOIN accepted', { epoch: s.epoch, returning: !!old });
    this.state.peerSid.set(uid, salt);
    if (uid === s.ownerUid) this.returnSid = undefined;
    this.state.offlineAt.delete(uid);
    this.state.rx.set(uid, this.clock());
    const m: RoomMemberView = { ...old ?? participant(uid, join.name, ++this.state.roster.joinSeq), displayName: join.name,
      natType: isNatType(join.natType) ? join.natType : 'unknown', isOnline: true };
    if (m.robotId) this.state.remoteSync.resetPilotClock(m.robotId);
    this.state.presence.verified(m);
    this.hooks.commit(
      { members: old ? s.members.map(x => x === old ? m : x) : [...s.members, m] },
      uid,
      true,
      () => this.state.welcome(uid),
    );
    return true;
  }

  private isAdmin() { return this.state.snapshot.isHost || !!this.state.member()?.isAdmin; }

  private configure(patch: UpdateConfigMsg, advertiseNow = true): boolean {
    if (this.hooks.isFrozen()) return false;
    const s = this.state.snapshot;
    const config = { mapId: arenaIdToWireMapId(s.arenaId), changeMap: false, ...patch };
    if (!s.roomCode || s.isHost) return this.applyConfig(config, undefined, advertiseNow);
    return (this.isAdmin() || !!patch.startingFormations) && this.state.sendEnvelope({ updateConfig: config });
  }

  applyConfig(cfg: UpdateConfigMsg, sender?: RoomMemberView, advertiseNow = true): boolean {
    const patch = configurationPatch(this.state.snapshot, cfg, !!this.pwdHash, sender);
    if (!patch) return false;
    if (this.state.snapshot.isHost) this.hooks.commit(patch, undefined, advertiseNow);
    else this.state.update(patch);
    return true;
  }

  applyLobbyRules(rules: Partial<LobbyRules>) {
    this.configure({ rules: { ...this.state.snapshot.rules, ...rules } });
    return this.state.snapshot.seatEligibility;
  }

  private scheduleVisibilityAdvertise(nextPublic: boolean, forceImmediate: boolean): boolean {
    const now = this.clock();
    const lastBudgetAt = nextPublic ? this.lastPublicPublishAt : this.lastPublicWithdrawAt;
    const elapsed = now - lastBudgetAt;
    if (forceImmediate || elapsed >= PUBLIC_VISIBILITY_THROTTLE_MS) {
      if (this.visibilityTimer !== undefined) {
        clearTimeout(this.visibilityTimer);
        this.visibilityTimer = undefined;
      }
      if (nextPublic) this.lastPublicPublishAt = now;
      else this.lastPublicWithdrawAt = now;
      this.hooks.advertise();
      return false;
    }
    if (this.visibilityTimer === undefined) {
      const waitMs = Math.max(1, PUBLIC_VISIBILITY_THROTTLE_MS - elapsed);
      this.visibilityTimer = setTimeout(() => {
        this.visibilityTimer = undefined;
        const cur = this.state.snapshot;
        if (!cur.isHost || !cur.roomCode) return;
        if (this.lastAdvertisedPublic !== cur.publicVisible) {
          const ts = this.clock();
          if (cur.publicVisible) this.lastPublicPublishAt = ts;
          else this.lastPublicWithdrawAt = ts;
          this.hooks.advertise();
        }
      }, waitMs);
    }
    return true;
  }

  setRoomAccess(patch: { allowJoin?: boolean; publicVisible?: boolean; password?: string }): RoomAccessResult {
    const s = this.state.snapshot;
    if (!s.isHost) {
      return { allowJoin: s.allowJoin, publicVisible: s.publicVisible, applied: false, reason: 'not-host' };
    }
    if (this.hooks.isFrozen()) {
      this.state.update({ lastError: ROOM_MUTATION_FROZEN_ERROR });
      return { allowJoin: s.allowJoin, publicVisible: s.publicVisible, applied: false, reason: 'frozen' };
    }
    const nextAllowJoin = patch.allowJoin ?? s.allowJoin;
    const nextPublicVisible = nextAllowJoin && (patch.publicVisible ?? s.publicVisible);
    const hasPasswordChange = patch.password !== undefined;
    const accessChanged = nextAllowJoin !== s.allowJoin || nextPublicVisible !== s.publicVisible;
    if (!hasPasswordChange && !accessChanged) {
      return { allowJoin: s.allowJoin, publicVisible: s.publicVisible, applied: false, reason: 'unchanged' };
    }

    if (hasPasswordChange) {
      this.pwdHash = passwordHash(s.roomCode!, patch.password);
      this.state.sendEnvelope({ updateConfig: { pwdHash: this.pwdHash } });
    }
    const visibilityOnly = !hasPasswordChange && patch.allowJoin === undefined && patch.publicVisible !== undefined;
    const forceImmediate = !visibilityOnly || !nextAllowJoin;
    const applied = this.configure(
      { acceptsNewConnections: patch.allowJoin, broadcastInLobby: patch.publicVisible },
      false,
    );
    const throttled = applied ? this.scheduleVisibilityAdvertise(this.state.snapshot.publicVisible, forceImmediate) : false;
    const { allowJoin, publicVisible } = this.state.snapshot;
    return { allowJoin, publicVisible, applied, ...(throttled ? { throttled: true } : {}) };
  }

  updateArena(arenaId: ArenaId, venueId?: VenueId, overrides?: Partial<LobbyRules>) {
    const rules = arenaId === this.state.snapshot.arenaId
      ? this.state.snapshot.rules : getDefaultLobbyRulesForMode(arenaId, !!this.state.snapshot.roomCode);
    return this.configure({ changeMap: true, mapId: arenaIdToWireMapId(arenaId), venueId, rules: { ...rules, ...overrides } });
  }

  updateStartingFormations(formations: MatchStartingFormations, team?: 'red' | 'blue') {
    if (this.state.snapshot.roomCode && !this.isAdmin()) {
      const seat = this.state.member()?.robotId;
      if (!seat || (team && team !== (seat >= 100 ? 'blue' : 'red'))) return false;
    }
    return this.configure({ startingFormations: mergeFormations(this.state.snapshot.startingFormations, formations, team) });
  }

  renameRoom(name: string): boolean {
    const self = this.state.member();
    const s = this.state.snapshot;
    if (!s.isHost || !self?.isOnline || !self.isVerifiedIdentity || self.uid !== s.hostUid || this.hooks.isFrozen()) return false;
    const roomName = resolveRoomName(name, self.displayName);
    if (roomName !== s.roomName) this.hooks.commit({ roomName });
    return true;
  }

  private controlResetSequence(): number {
    return Math.max(this.state.getArenaEpoch(), this.state.getAcceptedMatchTick()?.resetSequence ?? 0);
  }

  sendRefereeCommandIntent(action: string, target?: number, value?: number) {
    if (this.state.snapshot.isHost) return false;
    const refereeCmd = robotCommandIntent(this.state.member(), this.state.getAcceptedMatchTick()?.stage, action, target, value);
    if (!refereeCmd) return false;
    return this.state.sendEnvelope({
      refereeCmd: {
        ...refereeCmd,
        mapId: arenaIdToWireMapId(this.state.snapshot.arenaId),
        resetSequence: this.controlResetSequence(),
      },
    });
  }

  sendPlayerActionIntent(playerAction: PlayerActionReqMsg) {
    if (this.state.snapshot.isHost) return false;
    const fenced: PlayerActionReqMsg = {
      ...playerAction,
      mapId: playerAction.mapId ?? arenaIdToWireMapId(this.state.snapshot.arenaId),
      resetSequence: playerAction.resetSequence ?? this.controlResetSequence(),
    };
    return this.state.sendEnvelope({ playerAction: fenced });
  }

  sendPropOverrideIntent(state: PropPoseStateMsg) {
    if (this.state.snapshot.isHost) return this.state.publishAuthoritativePropOverride(state);
    return this.isAdmin() && this.state.sendEnvelope({ propOverride: { state, arenaEpoch: this.state.getArenaEpoch() } });
  }

  remove(uid: string, kick = false) {
    if (kick) {
      this.state.roster.kicked.add(uid);
      this.state.sendEnvelope({ membershipEnded: { code: MembershipEndCode.KICKED } }, uid);
    }
    this.state.presence.cancel(uid);
    this.hooks.dropPeer(uid);
    this.hooks.commit({ members: this.state.snapshot.members.filter(m => m.uid !== uid) });
  }

  private command(roomCommand: RoomCommandMsg) {
    const self = this.state.member();
    if (!self || this.state.isMutationFrozen()) return false;
    return this.state.snapshot.isHost ? this.applyCommand(self, roomCommand) : this.state.sendEnvelope({ roomCommand });
  }

  applyCommand(sender: RoomMemberView, cmd: RoomCommandMsg): boolean {
    const { members, hostUid, ownerUid, arenaId, rules } = this.state.snapshot;
    const uid = sender.uid;
    const target = this.state.member(cmd.targetUid);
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
        this.hooks.commit({ members: members.map(m => m === target ? { ...m, isAdmin: !!cmd.flag } : m) });
        return true;
      case Cmd.REVOKE_ADMINS:
        if (uid !== hostUid) return false;
        this.hooks.commit({ members: members.map(m => ({ ...m, isAdmin: false })) });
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
          this.state.sendEnvelope({ seatRejected: { robotId: id, code: occupied ? SeatRejectCode.OCCUPIED : SeatRejectCode.UNAVAILABLE } }, uid);
          return false;
        }
        patch = { role: id ? 0 : 1, robotId: id, hasLocalEngine: !!cmd.flag,
          profileId: id ? this.state.getSeatProfile(id) ?? defaultSeatProfile(id) : sender.profileId };
        break;
      }
      default: return false;
    }
    this.hooks.commit({ members: members.map(m => m === sender ? { ...m, ...patch } :
      patch.robotId && patch.robotId === m.robotId ? { ...m, role: 1, robotId: 0 } : m) });
    return true;
  }

  setReady(flag: boolean) { return this.command({ kind: Cmd.SET_READY, flag }); }
  renameSelf(text: string) { return this.command({ kind: Cmd.RENAME_MEMBER, text }); }
  setMemberAdmin(targetUid: string, flag: boolean) {
    return this.state.snapshot.isHost && this.command({ kind: Cmd.SET_ADMIN, targetUid, flag });
  }
  revokeAllAdmins() { return this.state.snapshot.isHost && this.command({ kind: Cmd.REVOKE_ADMINS }); }

  returnHost(uid: string) {
    this.returnSid = this.transferHost(uid, false) ? undefined : this.state.peerSid.get(uid);
  }

  transferHost(uid: string, permanent = true): boolean {
    const { isHost, hostUid, ownerUid } = this.state.snapshot;
    const self = this.state.getSelfPeerId(), target = this.state.member(uid);
    if (!isHost || self !== hostUid || !target || !canReceiveHostTransfer(target, self)) return false;
    const flag = grantsOwnership(self, ownerUid, permanent);
    const intent = { roomCommand: { kind: Cmd.TRANSFER_HOST, targetUid: uid, flag } };
    if (!this.state.sendEnvelope(intent, uid)) return false;
    if (flag) this.state.send(intent, this.hooks.getConnectedPeerIds().filter(id => id !== uid));
    this.hooks.observeTransfer(uid, flag);
    return true;
  }

  acceptTransfer(sender: string, cmd: RoomCommandMsg): boolean | undefined {
    const target = cmd.targetUid && this.state.member(cmd.targetUid);
    if (!target || !canReceiveHostTransfer(target, sender)) return undefined;
    const permanent = grantsOwnership(sender, this.state.snapshot.ownerUid, cmd.flag);
    if (target.uid === this.state.getSelfPeerId()) return permanent;
    if (permanent) {
      this.hooks.observeTransfer(target.uid, true);
      this.hooks.getWire()?.queryHost();
    }
    return undefined;
  }

  kickMember(targetUid: string) {
    const target = this.state.member(targetUid);
    if (!target || targetUid === this.state.getSelfPeerId() || targetUid === this.state.snapshot.hostUid ||
      targetUid === this.state.snapshot.ownerUid ||
      !this.isAdmin() || (target.isAdmin && !this.state.snapshot.isHost)) return false;
    return this.command({ kind: Cmd.KICK_MEMBER, targetUid });
  }

  selectSeat(robotId: number, role: number, _profileId?: string): { ok: boolean; reason?: string } {
    const id = role === 1 ? 0 : robotId;
    const s = this.state.snapshot;
    if (id && !isRobotSeatAvailableInArena(s.arenaId, id, s.rules)) return { ok: false, reason: '该席位暂未开放' };
    if (id && !s.seatEligibility.canJoinCombatSeat) return { ok: false, reason: s.seatEligibility.guidanceMessage! };
    if (id && s.members.some(m => m.isOnline && m.robotId === id && m.uid !== this.state.getSelfPeerId())) {
      return { ok: false, reason: `席位 #${id} 已被其他选手占用` };
    }
    if (s.lastError?.startsWith('SEAT_REJECTED')) this.state.update({ lastError: null });
    const caps = this.state.engine.getCapabilities();
    return { ok: this.command({ kind: Cmd.SEAT_UPDATE, value: id, flag: caps.localEngineConnected && !!caps.availableMcuBackends.length }) };
  }

  selectVehicle(text: string, robotId?: number) {
    if (!isRobotProfileId(text)) return false;
    const value = robotId ?? this.state.member()?.robotId;
    return !!value && this.state.member()?.robotId === value && this.command({ kind: Cmd.SELECT_VEHICLE, value, text });
  }
}

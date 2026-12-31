import { normalizeDisplayName } from '@/identity/identityBackup';
import { getDefaultLobbyRulesForMode, type ArenaId, type LobbyRules, type MatchStartingFormations,
  type RoomMemberView, type VenueId } from '@/contracts';
import { defaultSeatProfile } from '@/sim/seatVehicles';
import { MembershipEndCode, RoomCommandKind as Cmd, SeatRejectCode, type PlayerActionReqMsg, type PropPoseStateMsg,
  type RobotParametersStateMsg, type RoomCommandMsg, type UpdateConfigMsg } from '../ProtoCodec';
import { arenaIdToFormat, arenaIdToWireMapId, decodeWireMapIdDefaultZero, encodeRefereeCommandAction,
  isRobotSeatAvailableInArena, isValidVenueId } from '../sync/ArenaMapCodec';
import { MultiplayerStateSync } from './multiplayerStateSync';
import { mergeFormations, sanitizeLobbyRules } from './RoomMembership';
import { passwordHash } from './join';

/** Every guest action is an intent. Only the current host can commit a roster or rules change. */
export abstract class RoomActions extends MultiplayerStateSync {
  protected pwdHash = '';
  protected abstract dropPeer(uid: string): void;

  private isAdmin() { return this.snapshot.isHost || !!this.member()?.isAdmin; }

  private configure(patch: UpdateConfigMsg) {
    if (this.isMutationFrozen()) return false;
    const s = this.snapshot;
    const config = { mapId: arenaIdToWireMapId(s.arenaId), changeMap: false, ...patch };
    if (!s.roomCode || s.isHost) return this.applyConfig(config);
    return (this.isAdmin() || !!patch.startingFormations) && this.sendEnvelope({ updateConfig: config });
  }

  protected applyConfig(cfg: UpdateConfigMsg, sender?: RoomMemberView) {
    const s = this.snapshot;
    const arenaId = decodeWireMapIdDefaultZero(cfg.mapId);
    if (!arenaId || (arenaId !== s.arenaId && !cfg.changeMap)) return false;
    if (sender && !sender.isAdmin) {
      if (!cfg.startingFormations || !sender.robotId || arenaId !== s.arenaId) return false;
      const team = sender.robotId < 100 ? 'red' : 'blue';
      this.commit({ startingFormations: mergeFormations(s.startingFormations, cfg.startingFormations, team) });
      return true;
    }
    const changed = arenaId !== s.arenaId;
    const allowJoin = (!sender && cfg.acceptsNewConnections !== undefined) ? cfg.acceptsNewConnections : s.allowJoin;
    const publicVisible = allowJoin && (!sender ? cfg.broadcastInLobby ?? s.publicVisible : s.publicVisible);
    const defaults = changed || allowJoin !== s.allowJoin ? getDefaultLobbyRulesForMode(arenaId, !!s.roomCode) : s.rules;
    const rules = sanitizeLobbyRules(cfg.rules ?? {}, defaults);
    const members = s.members.map(m => m.robotId && ((!rules.allowDirectControl && !m.hasLocalEngine) ||
      !isRobotSeatAvailableInArena(arenaId, m.robotId, rules)) ? { ...m, robotId: 0, role: 1, isReady: false } : m);
    if (cfg.robotParameters) {
      const params = Object.fromEntries(Object.entries(cfg.robotParameters)
        .filter(([, value]) => typeof value === 'boolean' || Number.isFinite(value)));
      this.roster.hostParams = { ...this.roster.hostParams, ...params };
    }
    const patch = {
      members, rules, arenaId, venueId: isValidVenueId(cfg.venueId) ? cfg.venueId : s.venueId,
      format: arenaIdToFormat(arenaId), arenaEpoch: s.arenaEpoch + Number(changed), allowJoin, publicVisible,
      startingFormations: cfg.startingFormations ?? s.startingFormations, hasPassword: !!this.pwdHash,
      robotParameters: this.roster.hostParams,
    };
    if (s.isHost) this.commit(patch);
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

  updateRobotParameters(robotParameters: RobotParametersStateMsg) {
    if (!this.snapshot.isHost && !this.snapshot.rules.followHostRobotParams) {
      this.roster.localParams = { ...this.roster.localParams, ...robotParameters };
      this.update({ robotParameters: this.roster.localParams });
    }
    return this.configure({ robotParameters });
  }

  sendRefereeCommandIntent(action: string, target?: number, value?: number) {
    const refereeCmd = encodeRefereeCommandAction(action, target, value);
    return !!refereeCmd && this.isAdmin() && !this.snapshot.isHost && this.sendEnvelope({ refereeCmd });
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
      case Cmd.RECLAIM_HOST: return uid === ownerUid && this.transferHost(uid, false);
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
      case Cmd.RENAME_MEMBER:
        try { patch = { displayName: normalizeDisplayName(cmd.text ?? '') }; }
        catch { return false; }
        break;
      case Cmd.SELECT_VEHICLE:
        if (!sender.robotId || sender.robotId !== cmd.value || !cmd.text?.trim()) return false;
        patch = { profileId: cmd.text.trim().slice(0, 64) };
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
  transferHost(uid: string, permanent = true) {
    if (!this.snapshot.isHost || !this.member(uid)?.isOnline || uid === this.getSelfPeerId()) return false;
    return this.sendEnvelope({ roomCommand: { kind: Cmd.TRANSFER_HOST, targetUid: uid, flag: permanent } }, uid);
  }
  requestOriginalHostReturn() {
    return !this.snapshot.isHost && this.snapshot.ownerUid === this.getSelfPeerId() && this.command({ kind: Cmd.RECLAIM_HOST });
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
    const value = robotId ?? this.member()?.robotId;
    return !!value && this.member()?.robotId === value && this.command({ kind: Cmd.SELECT_VEHICLE, value, text });
  }
}

import { events } from './events';
import { type DataChannelIndex, type RoomMemberView } from '@/contracts';
import { identityService } from '@/identity/IdentityService';
import { offlineLogger } from '@/logging';
import { defaultSeatProfile } from '@/sim/seatVehicles';
import { localEngineClient } from '../LocalEngineClient';
import {
  decodePackedRobotPose, encodeEnvelope, FieldOperation, getChannelForEnvelope, getEnvelopePayloadKind,
  PACKED_ROBOT_POSE_BYTES, RoomCommandKind, type DecodedNetEnvelope, type FireShotMsg, type HitReportMsg,
  type MatchTickMsg, type NetEnvelopePayload, type ParticipantNoticeMsg, type PropPoseStateMsg,
  type RestingShotsMsg, type RoomMetaMsg, type WelcomeMsg, type WorldFrameMsg,
} from '../ProtoCodec';
import { RemoteRobotSyncAdapter, type LocalRobotPoseInput, type NormalizedRemoteRobotPose } from '../RemoteRobotSyncAdapter';
import { canEditOwnRobot } from '../sync/robotEditAccess';
import { arenaIdToWireMapId } from '../sync/ArenaMapCodec';
import { RoomAudioClock } from '../sync/RoomAudioClock';
import { encodeRestingShotBatches } from './CombatRelay';
import { ParticipantPresence } from './ParticipantPresence';
import { RoomMembership } from './RoomMembership';
import { evaluateSeatEligibility, initialRoom, type MultiplayerSnapshot, type UnifiedMultiplayerOptions } from './roomShareAndDirectory';
import type { IRoomTransport } from '../IRoomTransport';
import { CONNECT_TIMEOUT_MS } from '../netConstants';
import { isPeerOnline } from '../SimpleRoomCore';

export interface StateSyncTransportHooks {
  sendRawChannelBytes(ch: DataChannelIndex, bytes: Uint8Array, uid: string): boolean;
  dropPeer(uid: string): void;
  getConnectedPeerIds(): string[];
  commit(patch?: Partial<MultiplayerSnapshot>, except?: string, advertiseNow?: boolean): void;
  onSnapshotUpdated(snapshot: MultiplayerSnapshot): void;
}

/** Composed gameplay traffic & roster state handler after admission. Uses ONE monotonic clock. */
export class MultiplayerStateSync {
  readonly identity;
  readonly engine;
  readonly now: () => number;
  readonly audio;
  readonly presence = new ParticipantPresence();
  readonly peerSid = new Map<string, string>();
  readonly rx = new Map<string, number>();
  readonly offlineAt = new Map<string, number>();
  roster = new RoomMembership();
  snapshot: MultiplayerSnapshot;
  tick: MatchTickMsg | null = null;
  private trackMeta: RoomMetaMsg | null = null;
  readonly remoteSync: RemoteRobotSyncAdapter;
  private readonly changes = events<[MultiplayerSnapshot]>();
  private readonly envelopes = events<[string, DataChannelIndex, DecodedNetEnvelope]>();
  private readonly worlds = events<[WorldFrameMsg, NormalizedRemoteRobotPose[], string]>();
  private readonly ticks = events<[MatchTickMsg, string]>();
  private readonly welcomes = events<[MatchTickMsg?]>();
  readonly notices = events<[ParticipantNoticeMsg]>();
  readonly subscribe = this.changes.subscribe;
  readonly onEnvelope = this.envelopes.subscribe;
  readonly onWorldFrame = this.worlds.subscribe;
  readonly onMatchTick = this.ticks.subscribe;
  readonly onWelcome = this.welcomes.subscribe;
  readonly onParticipantPresence = this.notices.subscribe;

  constructor(
    private readonly options: UnifiedMultiplayerOptions,
    private readonly hooks: StateSyncTransportHooks,
    clock: () => number,
  ) {
    this.identity = options.identityService ?? identityService;
    this.engine = options.localEngineClient ?? localEngineClient;
    this.now = clock;
    this.audio = new RoomAudioClock(this.now);
    this.snapshot = initialRoom(this.engine.getCapabilities());
    this.remoteSync = new RemoteRobotSyncAdapter({ nowFn: this.now, resolveProfileId: id => this.getSeatProfile(id) });
  }

  getAuthorityFence() {
    const { epoch: authorityEpoch, metaRevision, arenaEpoch } = this.snapshot;
    return { authorityEpoch, metaRevision, arenaEpoch };
  }

  welcome(uid: string) {
    this.send({ welcome: { epoch: this.snapshot.epoch, roomMeta: this.meta(),
      matchTick: this.tick ?? undefined, props: this.snapshot.propStates } }, [uid]);
  }

  getSnapshot() { return this.snapshot; }
  getActiveIdentity() { return this.identity.getIdentity(); }
  getSelfPeerId() { return this.getActiveIdentity()?.publicPlayerId ?? ''; }
  getRemoteRobotSyncAdapter() { return this.remoteSync; }
  getRoomAudioAnchor() { return this.audio.current; }
  isMutationFrozen() { const s = this.snapshot; return !!s.connectionNotice?.blocking || (!!s.roomCode && !s.metaRevision); }
  getArenaEpoch() { return this.snapshot.arenaEpoch; }
  getAcceptedMatchTick() { return (this.tick?.resetSequence ?? 0) < this.getArenaEpoch() ? null : this.tick; }
  lastShotSequence(join: number) { return this.roster.lastShot(join); }
  recordRoomShot(join: number | undefined, id: number) { this.roster.recordShot(join, id); }

  getSeatProfile(id: number) {
    if (!id || !this.snapshot.roomCode) return;
    return this.snapshot.members.find(m => m.robotId === id)?.profileId || this.roster.vehicles[id] || defaultSeatProfile(id);
  }

  member(uid = this.getSelfPeerId()) { return this.snapshot.members.find(m => m.uid === uid); }
  meta() { return this.roster.meta(this.snapshot, this.audio.epochFor(this.tick)); }

  update(patch: Partial<MultiplayerSnapshot>, beforeEmit?: () => void) {
    const prev = this.snapshot;
    const next = { ...prev, ...patch };
    if (prev.connectionNotice?.reason !== next.connectionNotice?.reason || prev.connectionNotice?.blocking !== next.connectionNotice?.blocking) {
      offlineLogger.info('NET', 'connectionNotice', next.connectionNotice ?? 'clear');
    }
    if (next.epoch !== prev.epoch || next.hostUid !== prev.hostUid) this.remoteSync.resetWorldClock();
    if (patch.rules && patch.rules !== prev.rules) {
      next.seatEligibility = evaluateSeatEligibility(patch.rules, this.engine.getCapabilities());
    }
    if (next.arenaId !== prev.arenaId || next.roomCode !== prev.roomCode) {
      this.remoteSync.clear(); this.tick = this.trackMeta = null;
      if (!patch.propStates) next.propStates = [];
    } else if (patch.members && patch.members !== prev.members) {
      this.prune(patch.members);
    }
    this.snapshot = next;
    this.hooks.onSnapshotUpdated(next);
    beforeEmit?.();
    this.changes.emit(next);
  }

  refreshLinks(wire: IRoomTransport, now: number, lastHostRx: number | null) {
    const s = this.snapshot;
    let changed = false, publish = false;
    const expired = new Set<string>();
    const mapped = s.members.map(m => {
      if (m.uid === wire.selfId || (!s.isHost && m.uid !== s.hostUid)) return m;
      const link = wire.getPeerLink(m.uid);
      const rejoining = s.isHost && m.isOnline && (!this.peerSid.has(m.uid) || s.connectionNotice?.reason === 'handover');
      const isOnline = isPeerOnline(link.open || rejoining, lastHostRx ?? this.rx.get(m.uid) ?? -Infinity, now);
      if (s.isHost) {
        if (isOnline) this.offlineAt.delete(m.uid);
        else {
          const since = this.offlineAt.get(m.uid) ?? now;
          if (!this.offlineAt.has(m.uid)) this.offlineAt.set(m.uid, since);
          if (now - since >= CONNECT_TIMEOUT_MS) expired.add(m.uid);
        }
      }
      const rttMs = Math.max(0, Math.round(link.rttMs));
      if (m.isOnline === isOnline && m.connectionPath === link.path && m.rttMs === rttMs) return m;
      if (s.isHost && m.isOnline && !isOnline) this.presence.interrupt(m, now);
      if (s.isHost && !m.isOnline && isOnline) this.presence.verified({ ...m, isOnline });
      publish ||= m.isOnline !== isOnline || (s.members.length > 2 && m.connectionPath !== link.path);
      changed = true;
      return { ...m, connectionPath: link.path, rttMs, isOnline };
    });
    const members = expired.size ? mapped.filter(m => !expired.has(m.uid)) : mapped;
    if (s.isHost) {
      for (const uid of expired) { this.presence.cancel(uid); this.hooks.dropPeer(uid); }
      if (expired.size) offlineLogger.info('NET', 'Evict offline', { epoch: s.epoch, count: expired.size, remaining: members.length });
      if (publish || expired.size) this.hooks.commit({ members });
      else if (changed) this.update({ members });
      this.presence.flush(now, this.snapshot, presence => { this.notices.emit(presence); this.sendEnvelope({ presence }); });
    } else {
      const localConnectionPath = wire.getPeerLink(s.hostUid!).path;
      if (changed || localConnectionPath !== s.localConnectionPath) this.update({ members, localConnectionPath });
    }
  }

  private prune(members: RoomMemberView[]) {
    this.remoteSync.pruneRobotsNotIn(new Set(members.filter(m => m.isOnline && m.role === 0).map(m => m.robotId)));
  }

  syncArenaEpoch(epoch: number) {
    if (!this.isMutationFrozen() && epoch > this.snapshot.arenaEpoch) this.update({ arenaEpoch: epoch });
    return this.getArenaEpoch();
  }

  bumpArenaEpoch(minEpoch = 0) { return this.syncArenaEpoch(Math.max(this.getArenaEpoch() + 1, minEpoch)); }
  requestStateSync() { return !this.snapshot.isHost && this.sendEnvelope({ roomCommand: { kind: RoomCommandKind.REQUEST_STATE } }); }

  send(payload: NetEnvelopePayload, recipients: string[]): boolean {
    if (!recipients.length) return false;
    const bytes = encodeEnvelope(payload);
    const ch = getChannelForEnvelope(getEnvelopePayloadKind(payload));
    let sent = false;
    for (const uid of recipients) sent = this.hooks.sendRawChannelBytes(ch, bytes, uid) || sent;
    return sent;
  }

  sendEnvelope(payload: NetEnvelopePayload, target?: string): boolean {
    if (this.isMutationFrozen()) return false;
    if (payload.restingShots) return this.sendRestingBatch(payload.restingShots, target ? { only: target } : undefined);
    return this.send(payload, target ? [target] : this.hooks.getConnectedPeerIds());
  }

  sendCombatRelay(sender: string, payload: { fireShot: FireShotMsg } | { hitReport: HitReportMsg }) {
    if (this.snapshot.isHost && !this.isMutationFrozen()) {
      this.send(payload, this.hooks.getConnectedPeerIds().filter(id => id !== sender));
    }
  }

  sendRestingBatch(batch: RestingShotsMsg, route?: { only: string } | { except: string }): boolean {
    if (this.isMutationFrozen() || (route && 'except' in route && !this.snapshot.isHost)) return false;
    const peers = this.hooks.getConnectedPeerIds().filter(id => !route || ('only' in route ? id === route.only : id !== route.except));
    if (!peers.length) return false;
    let sent = true;
    for (const bytes of encodeRestingShotBatches(batch)) {
      for (const uid of peers) sent = this.hooks.sendRawChannelBytes(1, bytes, uid) && sent;
    }
    return sent;
  }

  sendLocalRobotPose(input: LocalRobotPoseInput): boolean {
    if (this.isMutationFrozen()) return false;
    const self = this.member();
    if (!self?.isOnline || self.role !== 0 || self.robotId !== input.robotId) return this.broadcastWorldFrame(input.includeJoints ?? true);
    const clientFrame = this.remoteSync.encodeLocalClientFrame(input);
    this.remoteSync.ingestClientFrame(clientFrame, this.now(), self.uid);
    return this.snapshot.isHost ? this.broadcastWorldFrame(input.includeJoints ?? true) : this.sendEnvelope({ clientFrame });
  }

  broadcastWorldFrame(includeJoints = true): boolean {
    if (!this.snapshot.isHost || this.isMutationFrozen()) return false;
    this.prune(this.snapshot.members);
    return this.sendEnvelope({ worldFrame: this.remoteSync.buildWorldFrameFromTracks({
      includeJoints, mapId: arenaIdToWireMapId(this.snapshot.arenaId),
    }) });
  }

  publishAuthoritativeMatchTick(input: MatchTickMsg, resetAudio = false): boolean {
    if (!this.snapshot.isHost || this.isMutationFrozen()) return false;
    const resetSequence = Math.max(input.resetSequence ?? 0, this.getArenaEpoch());
    const prev = this.tick?.resetSequence === resetSequence ? this.tick.sequence ?? 0 : 0;
    const { members } = this.snapshot;
    const memberRttMs = members.length > 2 ? members.map(m => m.rttMs) : undefined;
    const tick = { ...input, memberRttMs, resetSequence, sequence: Math.max(prev + 1, input.sequence ?? 0),
      metaRevision: this.snapshot.metaRevision };
    this.tick = tick;
    if (this.audio.publish(tick, this.snapshot.epoch, this.options.audioCursorMs, resetAudio)) {
      tick.metaRevision++;
      this.hooks.commit({ arenaEpoch: resetSequence });
    } else this.syncArenaEpoch(resetSequence);
    return this.sendEnvelope({ matchTick: tick });
  }

  applyMeta(meta: RoomMetaMsg, welcome?: WelcomeMsg): boolean {
    const patch = this.roster.apply(this.snapshot, meta, this.getSelfPeerId());
    if (!patch) return false;
    if (welcome) {
      patch.status = 'connected';
      patch.connectionNotice = null;
      patch.propStates = welcome.props ?? [];
    }
    this.update(patch);
    this.trackMeta = meta;
    if (welcome) {
      const accepted = welcome.matchTick && this.acceptTick(welcome.matchTick, true);
      this.welcomes.emit(accepted ? welcome.matchTick : undefined);
    }
    return true;
  }

  private acceptTick(tick: MatchTickMsg, paired = false): boolean {
    const s = this.snapshot;
    if ((tick.format !== undefined && tick.format !== arenaIdToWireMapId(s.arenaId)) ||
        (tick.resetSequence ?? 0) < s.arenaEpoch || (tick.robots?.length ?? 0) > 64 ||
        !Number.isSafeInteger(tick.sequence) || !Number.isFinite(tick.elapsed ?? 0) ||
        tick.robots?.some(r => !Number.isFinite(r.currentHeat ?? 0) || !Number.isFinite(r.hp ?? 0))) return false;
    if (!paired && tick.metaRevision && tick.metaRevision !== s.metaRevision) {
      if (tick.metaRevision > s.metaRevision) this.requestStateSync();
      return false;
    }
    if (this.tick && tick.resetSequence === this.tick.resetSequence && tick.sequence! <= (this.tick.sequence ?? 0)) return false;
    const rtt = tick.memberRttMs;
    if (rtt?.length === s.members.length && tick.metaRevision === s.metaRevision) {
      const self = this.getSelfPeerId();
      const changed = (m: RoomMemberView, i: number) => m.uid !== self && m.uid !== s.hostUid && m.rttMs !== rtt[i];
      if (s.members.some(changed)) this.update({ members: s.members.map((m, i) => changed(m, i) ? { ...m, rttMs: rtt[i] } : m) });
    }
    this.tick = tick;
    this.syncArenaEpoch(tick.resetSequence ?? 0);
    const authority = s.hostUid + '/' + s.epoch;
    if (!paired && tick.serverUnixMs) this.audio.sampleHost(authority, tick.serverUnixMs, this.member(s.hostUid!)?.rttMs ?? 0);
    this.audio.receive(tick, this.trackMeta, authority, paired);
    if (!paired) this.ticks.emit(tick, s.hostUid!);
    return true;
  }

  private mergeProp(prop: PropPoseStateMsg) {
    const props = this.snapshot.propStates;
    const same = (p: PropPoseStateMsg) => p.team === prop.team && p.device === prop.device;
    if (prop.operation === FieldOperation.RESET_ALL) return this.update({ propStates: [] });
    if (prop.operation === FieldOperation.RESET_DEVICE) return this.update({ propStates: props.filter(p => !same(p)) });
    if (prop.operation && prop.operation !== FieldOperation.EDIT) return;
    const hasCoreJoints =
      prop.coreTurnDeg !== undefined || prop.coreShoulderDeg !== undefined ||
      prop.coreElbowDeg !== undefined || prop.coreWristDeg !== undefined ||
      prop.coreYawDeg !== undefined || prop.coreSpinDeg !== undefined ||
      prop.coreRollDeg !== undefined || prop.coreLiftMm !== undefined ||
      prop.corePitchDeg !== undefined;
    let baseProps = props;
    if (hasCoreJoints) {
      baseProps = props.filter(p => !(same(p) && p.corePoseIndex !== undefined));
    } else if (prop.corePoseIndex !== undefined) {
      baseProps = props.map((p) => {
        if (!same(p) || p.corePoseIndex !== undefined) return p;
        const {
          coreTurnDeg: _t, coreShoulderDeg: _s, coreElbowDeg: _e, coreWristDeg: _w,
          coreYawDeg: _y, coreSpinDeg: _sp, coreRollDeg: _r, coreLiftMm: _l, corePitchDeg: _p,
          ...rest
        } = p;
        return rest;
      });
    }
    const old = baseProps.find(p => same(p) && p.corePoseIndex === prop.corePoseIndex);
    if ((old?.revision ?? 0) > (prop.revision ?? Infinity)) return;
    this.update({ propStates: [...baseProps.filter(p => p !== old), { ...old, ...prop }] });
  }

  publishAuthoritativePropOverride(state: PropPoseStateMsg): boolean {
    if (!this.snapshot.isHost || this.isMutationFrozen()) return false;
    this.mergeProp(state);
    return this.sendEnvelope({ propOverride: { state, arenaEpoch: this.getArenaEpoch() } });
  }

  syncAuthoritativePropStates(states: readonly PropPoseStateMsg[]) {
    if (this.snapshot.isHost && !this.isMutationFrozen()) this.update({ propStates: [...states] });
  }

  gameplay(uid: string, ch: DataChannelIndex, e: DecodedNetEnvelope) {
    if (this.isMutationFrozen()) return;
    const s = this.snapshot;
    const sender = this.member(uid);
    if (!sender?.isOnline || (!s.isHost && uid !== s.hostUid)) return;
    if (e.clientFrame) {
      const packed = e.clientFrame.packedRobot;
      if (!s.isHost || sender.role !== 0 || packed?.length !== PACKED_ROBOT_POSE_BYTES ||
          decodePackedRobotPose(packed).robotId !== sender.robotId) return;
      if (!this.remoteSync.ingestClientFrame(e.clientFrame, this.now(), uid)) return;
    } else if (e.worldFrame) {
      if (s.isHost || (e.worldFrame.mapId ?? 0) !== arenaIdToWireMapId(s.arenaId)) return;
      const result = this.remoteSync.ingestWorldFrameChecked(e.worldFrame, this.now(), uid);
      if (!result.accepted) return;
      this.prune(s.members);
      this.worlds.emit(e.worldFrame, result.robots, uid);
    } else if (e.matchTick) {
      if (s.isHost || !this.acceptTick(e.matchTick)) return;
    } else if (e.propOverride?.state) {
      if (e.propOverride.arenaEpoch !== s.arenaEpoch) return;
      if (s.isHost && !sender.isAdmin) return;
      if (!s.isHost) this.mergeProp(e.propOverride.state);
    } else if (s.isHost && !(e.fireShot || e.hitReport || e.restingShots || e.playerAction || e.sightState ||
        (e.refereeCmd && (sender.isAdmin || canEditOwnRobot(sender, this.getAcceptedMatchTick()?.stage, e.refereeCmd))))) return;
    this.envelopes.emit(uid, ch, e);
  }
}

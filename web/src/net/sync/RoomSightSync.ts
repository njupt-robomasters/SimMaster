import { sameSightGraphics, type RoomMemberView, type SightGraphicPrimitive } from '@/contracts';
import type { WebLocalSession } from '@/sim/WebLocalSession';
import type { SightGraphicMsg, SightStateMsg } from '../ProtoCodec';
import type { MultiplayerSnapshot, UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import { arenaIdToWireMapId } from './ArenaMapCodec';

const MAX_GRAPHICS = 512;

// Proto3 omits zero-valued scalars. The referee payload uses 24, 11, 10 and 9-bit fields.
function readGraphics(graphics: readonly SightGraphicMsg[] = []): SightGraphicPrimitive[] | null {
  if (graphics.length > MAX_GRAPHICS) return null;
  const result: SightGraphicPrimitive[] = [];
  for (const g of graphics) {
    const {
      name = 0, type = 0, layer = 0, color = 0, width = 0, x = 0, y = 0, endX = 0, endY = 0,
      radius = 0, startAngle = 0, endAngle = 0, fontSize = 0, text = '',
    } = g;
    if (name > 0xffffff || type > 7 || layer > 9 || color > 8 || width > 1023 || radius > 1023 ||
        x > 2047 || y > 2047 || endX > 2047 || endY > 2047 || startAngle > 511 || endAngle > 511 ||
        fontSize > 511 || text.length > 30) return null;
    result.push({ name, type, layer, color, width, x, y, endX, endY, radius, startAngle, endAngle, fontSize, text });
  }
  return result;
}

function isViewer(member: RoomMemberView): boolean {
  return member.isVerifiedIdentity && member.isOnline && member.robotId === 0;
}

/** Change-driven Ch3 player → authority → verified spectators. Never retransmits static graphics on a timer. */
export class RoomSightSync {
  private readonly received = new Map<number, { uid: string; joinSeq: number }>();
  private readonly hostCache = new Map<number, { uid: string; joinSeq: number; state: SightStateMsg }>();
  private readonly syncedViewers = new Set<string>();
  private sent?: {
    roomKey: string;
    robotId: number;
    speed: number;
    graphics: readonly SightGraphicPrimitive[];
  };
  private roomKey = '';

  constructor(private readonly mp: UnifiedMultiplayerManager, private readonly session: WebLocalSession) {}

  clear(): void {
    for (const id of this.received.keys()) this.session.setRemoteSight(id, null);
    this.received.clear();
    this.hostCache.clear();
    this.syncedViewers.clear();
    this.sent = undefined;
    this.roomKey = '';
  }

  reconcile(snap: MultiplayerSnapshot, _nowMs?: number): void {
    const key = [snap.roomCode, snap.arenaId, snap.arenaEpoch, snap.epoch].join('/');
    if (this.roomKey !== key) {
      this.clear();
      this.roomKey = key;
    }
    const selfId = this.mp.getSelfPeerId();
    const self = snap.members.find((m) => m.uid === selfId);

    // Prune stale local spectator overlays when pilot changes seat, goes offline, or viewer leaves spectator mode.
    if (this.received.size) {
      for (const [id, cached] of this.received) {
        const owner = snap.members.find((m) => m.robotId === id && m.isVerifiedIdentity && m.isOnline && m.role === 0);
        if (!self || !isViewer(self) || !this.session.isSpectatorMode() ||
            owner?.uid !== cached.uid || (owner.joinSeq ?? 0) !== cached.joinSeq) {
          this.session.setRemoteSight(id, null);
          this.received.delete(id);
        }
      }
    }

    if (!snap.isHost) {
      this.hostCache.clear();
      this.syncedViewers.clear();
      return;
    }

    // Host: prune cached pilot overlays whose owner left the seat or went offline.
    for (const [id, cached] of this.hostCache) {
      const owner = snap.members.find((m) => m.robotId === id && m.isVerifiedIdentity && m.isOnline && m.role === 0);
      if (owner?.uid !== cached.uid || (owner.joinSeq ?? 0) !== cached.joinSeq) {
        this.hostCache.delete(id);
      }
    }

    // Host: push cached overlays on-demand ONLY to newly joined/connected spectators.
    const currentViewers = new Set<string>();
    const newViewers: string[] = [];
    for (const member of snap.members) {
      if (member.uid !== selfId && isViewer(member)) {
        currentViewers.add(member.uid);
        if (!this.syncedViewers.has(member.uid)) newViewers.push(member.uid);
      }
    }
    for (const uid of Array.from(this.syncedViewers)) {
      if (!currentViewers.has(uid)) this.syncedViewers.delete(uid);
    }
    if (newViewers.length > 0 && this.hostCache.size > 0) {
      for (const uid of newViewers) {
        let delivered = false;
        for (const cached of this.hostCache.values()) {
          delivered = this.mp.sendEnvelope({ sightState: cached.state }, uid) || delivered;
        }
        if (delivered) this.syncedViewers.add(uid);
      }
    }
  }

  publish(snap: MultiplayerSnapshot, _nowMs?: number): void {
    this.reconcile(snap);
    const id = this.session.getLocalRobotId();
    if (!snap.roomCode || id <= 0 || this.session.isSpectatorMode() || this.session.getArenaId() !== snap.arenaId ||
        !snap.members.some(isViewer)) {
      this.sent = undefined;
      if (snap.isHost && id > 0) this.hostCache.delete(id);
      return;
    }
    const selfId = this.mp.getSelfPeerId();
    const self = snap.members.find((member) => member.uid === selfId);
    if (!self?.isOnline || !self.isVerifiedIdentity || self.role !== 0 || self.robotId !== id) return;
    const host = snap.hostUid;
    if (!snap.isHost && !host) return;

    const snapshot = this.session.getLatestMatchSnapshot();
    const speed = snapshot.muzzleSpeedMps;
    const graphics = snapshot.customUiGraphics.length > MAX_GRAPHICS
      ? snapshot.customUiGraphics.slice(0, MAX_GRAPHICS) : snapshot.customUiGraphics;
    const prev = this.sent;
    const unchanged = Boolean(
      prev && prev.roomKey === this.roomKey && prev.robotId === id &&
      prev.speed === speed && sameSightGraphics(prev.graphics, graphics),
    );
    if (unchanged) {
      // On host, if a newly joined spectator wasn't yet synced when `hostCache` was empty, push only to them.
      if (snap.isHost && this.hostCache.has(id)) {
        const cached = this.hostCache.get(id)!;
        for (const member of snap.members) {
          if (member.uid !== selfId && isViewer(member) && !this.syncedViewers.has(member.uid)) {
            if (this.mp.sendEnvelope({ sightState: cached.state }, member.uid)) {
              this.syncedViewers.add(member.uid);
            }
          }
        }
      }
      return;
    }

    const state: SightStateMsg = {
      roomCode: snap.roomCode, mapId: arenaIdToWireMapId(snap.arenaId), resetSequence: snap.arenaEpoch,
      robotId: id, joinSeq: self.joinSeq, muzzleSpeed: speed, graphics: [...graphics],
    };
    let sent = false;
    if (snap.isHost) {
      this.hostCache.set(id, { uid: self.uid, joinSeq: self.joinSeq, state });
      this.relay(snap, state);
      sent = true;
    } else if (host) {
      sent = this.mp.sendEnvelope({ sightState: state }, host);
    }
    if (sent) {
      this.sent = { roomKey: this.roomKey, robotId: id, speed, graphics: [...graphics] };
    }
  }

  receive(senderPeerId: string, state: SightStateMsg, _nowMs?: number): void {
    const snap = this.mp.getSnapshot();
    const id = state.robotId ?? 0;
    if (!snap.roomCode || id <= 0 || state.roomCode !== snap.roomCode || this.session.getArenaId() !== snap.arenaId ||
        (state.mapId ?? 0) !== arenaIdToWireMapId(snap.arenaId) || (state.resetSequence ?? 0) !== snap.arenaEpoch) return;
    const owner = snap.members.find((m) => m.robotId === id && m.role === 0 && m.isVerifiedIdentity && m.isOnline);
    if (!owner || (snap.isHost && senderPeerId !== owner.uid)) return;
    if (!snap.isHost && senderPeerId !== snap.hostUid) return;
    const speed = state.muzzleSpeed ?? 0;
    if (!Number.isFinite(speed) || speed < 0) return;
    const graphics = readGraphics(state.graphics);
    if (!graphics) return;
    const joinSeq = owner.joinSeq ?? 0;
    if (snap.isHost) {
      const normalized: SightStateMsg = { ...state, joinSeq };
      this.hostCache.set(id, { uid: owner.uid, joinSeq, state: normalized });
      this.relay(snap, normalized);
    } else if ((state.joinSeq ?? 0) !== joinSeq) {
      return;
    }
    const self = snap.members.find((m) => m.uid === this.mp.getSelfPeerId());
    if (!self || !isViewer(self) || !this.session.isSpectatorMode()) return;
    this.reconcile(snap);
    this.received.set(id, { uid: owner.uid, joinSeq });
    this.session.setRemoteSight(id, { graphics, muzzleSpeedMps: speed });
  }

  private relay(snap: MultiplayerSnapshot, sightState: SightStateMsg): boolean {
    const selfId = this.mp.getSelfPeerId();
    let sent = false;
    for (const member of snap.members) {
      if (member.uid !== selfId && isViewer(member)) {
        if (this.mp.sendEnvelope({ sightState }, member.uid)) {
          this.syncedViewers.add(member.uid);
          sent = true;
        }
      }
    }
    return sent;
  }
}

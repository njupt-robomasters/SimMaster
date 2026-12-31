import { sameSightGraphics, type RoomMemberView, type SightGraphicPrimitive } from '@/contracts';
import type { WebLocalSession } from '@/sim/WebLocalSession';
import type { SightGraphicMsg, SightStateMsg } from '../ProtoCodec';
import type { MultiplayerSnapshot, UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import { arenaIdToWireMapId } from './ArenaMapCodec';

import { HOST_LOST_MS, SIGNAL_OFFLINE_MS } from '../netConstants';

const MAX_GRAPHICS = 512;
const REFRESH_MS = HOST_LOST_MS / 6;
const EXPIRY_MS = SIGNAL_OFFLINE_MS / 3;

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

/** Ch3 player → authority → verified spectators. Graphics never enter RoomMeta. */
export class RoomSightSync {
  private readonly received = new Map<number, { uid: string; joinSeq: number; updatedMs: number }>();
  private sent?: { revision: number; robotId: number; speed: number; graphics: readonly SightGraphicPrimitive[]; sentMs: number };
  private roomKey = '';

  constructor(private readonly mp: UnifiedMultiplayerManager, private readonly session: WebLocalSession) {}

  clear(): void {
    for (const id of this.received.keys()) this.session.setRemoteSight(id, null);
    this.received.clear();
    this.sent = undefined;
    this.roomKey = '';
  }

  reconcile(snap: MultiplayerSnapshot, nowMs: number): void {
    const key = [snap.roomCode, snap.arenaId, snap.arenaEpoch, snap.epoch].join('/');
    if (this.roomKey !== key) {
      this.clear();
      this.roomKey = key;
    }
    if (!this.received.size) return;
    const self = snap.members.find((m) => m.uid === this.mp.getSelfPeerId());
    for (const [id, cached] of this.received) {
      const owner = snap.members.find((m) => m.robotId === id && m.isVerifiedIdentity && m.isOnline && m.role === 0);
      if (!self || !isViewer(self) || !this.session.isSpectatorMode() ||
          owner?.uid !== cached.uid || (owner.joinSeq ?? 0) !== cached.joinSeq ||
          nowMs - cached.updatedMs > EXPIRY_MS) {
        this.session.setRemoteSight(id, null);
        this.received.delete(id);
      }
    }
  }

  publish(snap: MultiplayerSnapshot, nowMs: number): void {
    this.reconcile(snap, nowMs);
    const id = this.session.getLocalRobotId();
    if (!snap.roomCode || id <= 0 || this.session.isSpectatorMode() || this.session.getArenaId() !== snap.arenaId ||
        !snap.members.some(isViewer)) {
      this.sent = undefined;
      return;
    }
    const self = snap.members.find((member) => member.uid === this.mp.getSelfPeerId());
    if (!self?.isOnline || !self.isVerifiedIdentity || self.role !== 0 || self.robotId !== id) return;
    const host = snap.hostUid;
    if (!snap.isHost && !host) return;
    const snapshot = this.session.getLatestMatchSnapshot();
    const speed = snapshot.muzzleSpeedMps;
    const graphics = snapshot.customUiGraphics.length > MAX_GRAPHICS
      ? snapshot.customUiGraphics.slice(0, MAX_GRAPHICS) : snapshot.customUiGraphics;
    const prev = this.sent;
    if (prev && prev.revision === snap.metaRevision && prev.robotId === id && nowMs - prev.sentMs < REFRESH_MS &&
        prev.speed === speed && sameSightGraphics(prev.graphics, graphics)) return;
    const state: SightStateMsg = {
      roomCode: snap.roomCode, mapId: arenaIdToWireMapId(snap.arenaId), resetSequence: snap.arenaEpoch,
      robotId: id, joinSeq: self.joinSeq, muzzleSpeed: speed, graphics: [...graphics],
    };
    // A promoted host can retain the old roster until the spectators' channels reopen.
    const sent = snap.isHost ? this.relay(snap, state) : host && this.mp.sendEnvelope({ sightState: state }, host);
    if (sent) this.sent = { revision: snap.metaRevision, robotId: id, speed, graphics, sentMs: nowMs };
  }

  receive(senderPeerId: string, state: SightStateMsg, nowMs: number): void {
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
    if (snap.isHost) this.relay(snap, { ...state, joinSeq });
    else if ((state.joinSeq ?? 0) !== joinSeq) return;
    const self = snap.members.find((m) => m.uid === this.mp.getSelfPeerId());
    if (!self || !isViewer(self) || !this.session.isSpectatorMode()) return;
    this.reconcile(snap, nowMs);
    this.received.set(id, { uid: owner.uid, joinSeq, updatedMs: nowMs });
    this.session.setRemoteSight(id, { graphics, muzzleSpeedMps: speed });
  }

  private relay(snap: MultiplayerSnapshot, sightState: SightStateMsg): boolean {
    const selfId = this.mp.getSelfPeerId();
    let sent = false;
    for (const member of snap.members) {
      if (member.uid !== selfId && isViewer(member)) sent = this.mp.sendEnvelope({ sightState }, member.uid) || sent;
    }
    return sent;
  }
}

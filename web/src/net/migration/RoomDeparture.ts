import type { RoomMemberView, SignedIdentityResponse } from '@/contracts';
import type { IdentityService } from '@/identity/IdentityService';
import { bytesToHex, getRandomBytes, sha256Sync, utf8ToBytes } from '@/identity/cryptoPrimitives';

interface Intent {
  roomId: string;
  authorityEpoch: number;
  hostPeerId: string;
  hostPublicId: string;
  memberPeerId: string;
  memberPublicId: string;
  joinSeq: number;
  requestId: string;
}

export interface DepartureMessage extends Intent {
  type: 'member_departure' | 'departure_ack';
  signature: SignedIdentityResponse;
}

interface Room {
  roomId: string;
  authorityEpoch: number;
  hostPeerId: string;
  hostPublicId: string;
  selfPeerId: string;
  members: readonly RoomMemberView[];
}

interface Options {
  identity: IdentityService;
  now: () => number;
  room: () => Room | null;
  onDeparture: (member: RoomMemberView) => void;
  send: (target: string, msg: DepartureMessage, fallback: boolean) => void;
}

const GRACE_MS = 10_000;
const MAX_RECENT = 128;
const nonce = (intent: Intent, type: DepartureMessage['type']) =>
  'room-departure:' + bytesToHex(sha256Sync(utf8ToBytes(JSON.stringify([
    type, intent.roomId, intent.authorityEpoch, intent.hostPeerId, intent.hostPublicId,
    intent.memberPeerId, intent.memberPublicId, intent.joinSeq, intent.requestId,
  ]))));

/**
 * A transport close is never a resignation. Only the authenticated owner of this exact
 * join may return its vote. Duplicate delivery over RTC and signaling yields the same ACK.
 */
export class RoomDeparture {
  private readonly recent = new Map<string, { member: RoomMemberView; expires: number }>();
  private readonly receipts = new Map<string, { response: DepartureMessage; expires: number }>();
  private pending?: { ack: string; finish: () => void };
  private generation = 0;

  constructor(private readonly options: Options) {}

  clear(): void {
    this.generation++;
    this.pending?.finish();
    this.recent.clear();
    this.receipts.clear();
  }

  private prune() {
    const now = this.options.now();
    for (const records of [this.recent, this.receipts]) {
      for (const [id, entry] of records) if (entry.expires <= now) records.delete(id);
      if (records.size >= MAX_RECENT) records.delete(records.keys().next().value!);
    }
  }

  remember(member?: RoomMemberView): void {
    if (!member?.isVerifiedIdentity || !member.publicPlayerId || !member.peerId) return;
    this.prune();
    this.recent.set(member.peerId, { member: { ...member }, expires: this.options.now() + GRACE_MS });
  }

  private async sign(intent: Intent, type: DepartureMessage['type']): Promise<DepartureMessage | undefined> {
    const id = this.options.identity.getIdentity();
    if (!id || id.publicPlayerId !== (type === 'member_departure' ? intent.memberPublicId : intent.hostPublicId)) return;
    const signature = await this.options.identity.signChallenge(id, {
      roomId: intent.roomId, issuedAtMs: this.options.now(), nonce: nonce(intent, type),
    });
    return { ...intent, type, signature };
  }

  async depart(removed = false): Promise<void> {
    const room = this.options.room();
    const member = room?.members.find(m => m.peerId === room.selfPeerId && m.isVerifiedIdentity);
    if (!room || !member || !room.hostPeerId || room.hostPeerId === room.selfPeerId || !room.hostPublicId) return;
    const generation = this.generation;
    const request = await this.sign({
      roomId: room.roomId, authorityEpoch: room.authorityEpoch,
      memberPeerId: member.peerId, memberPublicId: member.publicPlayerId, joinSeq: member.joinSeq ?? 0,
      hostPeerId: room.hostPeerId, hostPublicId: room.hostPublicId,
      requestId: bytesToHex(getRandomBytes(16)),
    }, 'member_departure');
    if (!request || generation !== this.generation) return;
    if (removed) return this.options.send(room.hostPeerId, request, true);
    await new Promise<void>((resolve) => {
      let retry: ReturnType<typeof setTimeout>;
      const finish = () => {
        clearTimeout(retry);
        this.pending = undefined;
        resolve();
      };
      this.pending = { ack: nonce(request, 'departure_ack'), finish };
      const delays = [100, 160, 220];
      const send = (attempt: number) => {
        if (attempt >= delays.length) return finish();
        retry = setTimeout(() => send(attempt + 1), delays[attempt]);
        this.options.send(room.hostPeerId, request, attempt > 0);
      };
      send(0);
    });
  }

  private current(msg: DepartureMessage): Room | null {
    const room = this.options.room();
    if (!room || msg.roomId !== room.roomId || msg.authorityEpoch !== room.authorityEpoch ||
        msg.hostPeerId !== room.hostPeerId || msg.hostPublicId !== room.hostPublicId) return null;
    return room;
  }

  async receive(from: string, msg: DepartureMessage, viaSignal = false): Promise<void> {
    const room = this.current(msg);
    if (!room || !Number.isSafeInteger(msg.joinSeq) || msg.joinSeq < 0 ||
        typeof msg.requestId !== 'string' || !/^[a-f0-9]{32}$/.test(msg.requestId)) return;
    const uid = msg.signature?.proof?.publicPlayerId;
    const expected = nonce(msg, msg.type);
    if (msg.type === 'departure_ack') {
      if (from !== room.hostPeerId || uid !== room.hostPublicId || room.selfPeerId !== msg.memberPeerId ||
          this.pending?.ack !== expected) return;
      if (await this.options.identity.verifyChallengeSignature(msg.signature, expected) &&
          this.pending?.ack === expected) this.pending.finish();
      return;
    }
    if (msg.type !== 'member_departure' || room.hostPeerId !== room.selfPeerId || from === room.selfPeerId ||
        from !== msg.memberPeerId || uid !== msg.memberPublicId) return;
    const generation = this.generation;
    if (!await this.options.identity.verifyChallengeSignature(msg.signature, expected) || generation !== this.generation) return;
    this.prune();
    const receipt = this.receipts.get(expected);
    if (receipt) return this.options.send(from, receipt.response, viaSignal);
    const response = await this.sign(msg, 'departure_ack');
    const live = this.current(msg);
    if (!response || !live || this.generation !== generation) return;
    const member = live.members.find(m => m.peerId === from && m.isVerifiedIdentity) ?? this.recent.get(from)?.member;
    if (!member?.isVerifiedIdentity || member.publicPlayerId !== uid || (member.joinSeq ?? 0) !== msg.joinSeq) return;
    if (!this.receipts.has(expected)) {
      this.receipts.set(expected, { response, expires: this.options.now() + GRACE_MS });
      this.recent.delete(from);
      this.options.onDeparture(member);
    }
    this.options.send(from, response, viaSignal);
  }
}

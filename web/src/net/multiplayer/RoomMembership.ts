import type { RoomMemberView } from '@/contracts';
import type { AuthoritativeRoomCheckpoint } from '../migration/migrationFrames';
import { JoinRejectCode } from '../ProtoCodec';

type MembershipSnapshot = NonNullable<AuthoritativeRoomCheckpoint['membership']>;
const RETENTION_MS = 24 * 60 * 60 * 1000;
const MAX_DEPARTED = 128;

/** Room-scoped admission records. A disconnected member never occupies a robot seat. */
export class RoomMembership {
  private readonly departed = new Map<string, { isAdmin: boolean; expiresAtMs: number }>();
  private readonly kicked = new Set<string>();
  private readonly replaced = new Map<string, string>();
  private readonly shotSequences = new Map<number, number>();

  constructor(private readonly now: () => number = Date.now) {}

  clear(): void {
    this.departed.clear();
    this.kicked.clear();
    this.replaced.clear();
    this.shotSequences.clear();
  }

  lastShotSequence(joinSeq: number): number {
    return this.shotSequences.get(joinSeq) ?? 0;
  }

  recordShot(joinSeq: number | undefined, shotId: number): void {
    if (!joinSeq || (shotId >>> 16) !== (joinSeq & 0xffff)) return;
    this.advanceShotSequence(joinSeq, shotId & 0xffff);
  }

  private advanceShotSequence(joinSeq: number, seq: number): void {
    const previous = this.lastShotSequence(joinSeq);
    // Ch2 is unordered. Compare forward distance on the 1..65535 ring, skipping zero.
    if (!seq || (previous && (seq - previous + 0xffff) % 0xffff > 0x7fff)) return;
    this.shotSequences.set(joinSeq, seq);
  }

  private pruneShots(members: readonly RoomMemberView[]): void {
    if (!this.shotSequences.size) return;
    const active = new Set(members.filter(m => m?.isVerifiedIdentity).map(m => m.joinSeq));
    for (const seq of this.shotSequences.keys()) {
      if (!active.has(seq)) this.shotSequences.delete(seq);
    }
  }

  remember(member?: RoomMemberView): void {
    if (!member?.isVerifiedIdentity || !member.publicPlayerId || this.kicked.has(member.publicPlayerId)) return;
    this.departed.delete(member.publicPlayerId);
    if (this.departed.size >= MAX_DEPARTED) {
      const oldest = this.departed.keys().next().value;
      if (oldest) this.departed.delete(oldest);
    }
    this.departed.set(member.publicPlayerId, {
      isAdmin: member.isAdmin && !member.isOwner && !member.isActingHost,
      expiresAtMs: this.now() + RETENTION_MS,
    });
  }

  replace(peerId: string, publicPlayerId: string): void {
    if (!peerId || !publicPlayerId) return;
    if (this.replaced.size >= MAX_DEPARTED) this.replaced.delete(this.replaced.keys().next().value!);
    this.replaced.set(peerId, publicPlayerId);
  }

  reclaim(peerId: string): void {
    this.replaced.delete(peerId);
  }

  isReplaced(peerId: string, uid: string): boolean {
    return this.replaced.get(peerId) === uid;
  }

  kick(publicPlayerId: string): void {
    this.departed.delete(publicPlayerId);
    this.kicked.add(publicPlayerId);
  }

  revokeAdmins(): void {
    for (const record of this.departed.values()) record.isAdmin = false;
  }

  isKicked(publicPlayerId: string): boolean {
    return this.kicked.has(publicPlayerId);
  }

  hasDeparted(publicPlayerId: string): boolean {
    const record = this.departed.get(publicPlayerId);
    return Boolean(record && record.expiresAtMs > this.now());
  }

  /** Consume the grant exactly once, after signature verification and all admission checks. */
  admit(publicPlayerId: string, resuming: boolean): boolean {
    const record = this.departed.get(publicPlayerId);
    this.departed.delete(publicPlayerId);
    return Boolean(resuming && record?.isAdmin && record.expiresAtMs > this.now());
  }

  capture(members: readonly RoomMemberView[]): MembershipSnapshot | undefined {
    const now = this.now();
    const departed: MembershipSnapshot['departed'] = [];
    for (const [publicPlayerId, record] of this.departed) {
      const remainingMs = record.expiresAtMs - now;
      if (remainingMs <= 0) this.departed.delete(publicPlayerId);
      else departed.push({ publicPlayerId, isAdmin: record.isAdmin, remainingMs });
    }
    this.pruneShots(members);
    if (!departed.length && !this.kicked.size && !this.replaced.size && !this.shotSequences.size) return undefined;
    return {
      departed, kicked: [...this.kicked],
      ...(this.replaced.size ? { replaced: [...this.replaced] } : {}),
      ...(this.shotSequences.size ? { shotSequences: [...this.shotSequences] } : {}),
    };
  }

  restore(snapshot: MembershipSnapshot | undefined, members: readonly RoomMemberView[]): void {
    this.departed.clear();
    this.replaced.clear();
    // A local shot or a host-relayed Ch2 event may already be newer than the ordered Ch3 snapshot.
    if (Array.isArray(snapshot?.shotSequences)) {
      for (const pair of snapshot.shotSequences.slice(-MAX_DEPARTED)) {
        if (!Array.isArray(pair)) continue;
        const [joinSeq, seq] = pair;
        if (Number.isSafeInteger(joinSeq) && joinSeq > 0 && Number.isInteger(seq) && seq > 0 && seq <= 0xffff) {
          this.advanceShotSequence(joinSeq, seq);
        }
      }
    }
    this.pruneShots(members);
    if (!snapshot) return;
    if (Array.isArray(snapshot.replaced)) {
      for (const pair of snapshot.replaced.slice(-MAX_DEPARTED)) {
        if (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string') this.replace(pair[0], pair[1]);
      }
    }
    if (Array.isArray(snapshot.kicked)) {
      for (const id of snapshot.kicked) {
        if (typeof id === 'string' && id) this.kicked.add(id);
      }
    }
    if (!Array.isArray(snapshot.departed)) return;
    const now = this.now();
    for (const record of snapshot.departed.slice(-MAX_DEPARTED)) {
      const id = record?.publicPlayerId;
      if (typeof id !== 'string' || !id || this.kicked.has(id)) continue;
      if (!Number.isFinite(record.remainingMs) || record.remainingMs <= 0) continue;
      // Remaining lifetime is relative to each machine's clock, including after a host change.
      this.departed.set(id, {
        isAdmin: record.isAdmin === true, expiresAtMs: now + Math.min(record.remainingMs, RETENTION_MS),
      });
    }
  }
}

interface AdmissionContext {
  roomId: string | null;
  originalHostPublicId: string | null;
  allowJoin: boolean;
  maxMembers: number;
  members: readonly RoomMemberView[];
  membership: RoomMembership;
}

/** Run at Hello and again after asynchronous verification, before releasing any stale peer. */
export function checkAdmission(ctx: AdmissionContext, peerId: string, publicId: string, resumeRoomId?: string, replacing = false) {
  if (resumeRoomId && resumeRoomId !== ctx.roomId) return JoinRejectCode.ROOM_CHANGED;
  if (ctx.membership.isKicked(publicId)) return JoinRejectCode.MEMBERSHIP_ENDED;
  const verified = ctx.members.filter((m) => m.isVerifiedIdentity);
  if (verified.some((m) => m.peerId === peerId && m.publicPlayerId === publicId)) return JoinRejectCode.NONE;
  const previous = verified.find((m) => m.publicPlayerId === publicId);
  const original = publicId === ctx.originalHostPublicId;
  const returning = (replacing && previous) || (resumeRoomId && (previous || original || ctx.membership.hasDeparted(publicId)));
  if (!ctx.allowJoin && !returning) return JoinRejectCode.ROOM_LOCKED;
  const count = verified.filter((m) => m.isOnline && m !== previous).length;
  if (ctx.maxMembers > 0 && count >= ctx.maxMembers && !(returning && original)) return JoinRejectCode.ROOM_LOCKED;
  return JoinRejectCode.NONE;
}

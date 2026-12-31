import type { HostMigrationSnapshot, SignedIdentityResponse } from '@/contracts';
import type { RoomConnectionNotice } from '@/contracts/RoomRecovery';
import type { IdentityService } from '@/identity/IdentityService';
import { bytesToHex, sha256Sync, utf8ToBytes } from '@/identity/cryptoPrimitives';
import type { DirectMqttSignalingDiagnostics } from '../transport/DirectMqttSignalingTransport';
import { LEASE_MS, VOTE_HOLD_MS } from './AuthorityLease';
import type { AuthoritativeRoomCheckpoint } from './migrationFrames';

export const CONNECTION_GRACE_MS = 2_000;
export const HEARTBEAT_JITTER_MS = 1_800;
const SUMMARY_MS = 1_000;
const MAX_SKEW_MS = 15_000;
const ACTIVE_MS = VOTE_HOLD_MS + 250;
const digest = (value: unknown) => bytesToHex(sha256Sync(utf8ToBytes(JSON.stringify(value))));

interface Summary {
  type: 'authority_summary';
  roomId: string;
  authorityEpoch: number;
  hostPeerId: string;
  hostPublicId: string;
  rosterVersion: number;
  rosterDigest: string;
  checkpointSeq: number;
  checkpointDigest: string;
  issuedAtMs: number;
}
interface SignedSummary extends Summary { signature: SignedIdentityResponse }
interface Conflict {
  type: 'authority_conflict';
  summaries: [SignedSummary, SignedSummary];
}
export type AuthoritySignal = SignedSummary | Conflict;
interface Observation { summary: SignedSummary; received: number }

interface Options {
  identity: IdentityService;
  authority: () => HostMigrationSnapshot;
  roomId: () => string | null;
  verified: (uid: string, peer: string) => boolean;
  getCheckpoint: () => AuthoritativeRoomCheckpoint | null;
  writable: () => boolean;
  block: (reason: 'signal' | 'conflict' | null) => void;
  publish: (signal: AuthoritySignal) => void;
  now: () => number;
}

function nonce(s: Summary): string {
  return 'room-authority:' + digest([
    s.roomId, s.authorityEpoch, s.hostPeerId, s.hostPublicId, s.rosterVersion,
    s.rosterDigest, s.checkpointSeq, s.checkpointDigest, s.issuedAtMs,
  ]);
}

/** Connectivity is independent of the peer mesh. A working RTC path never substitutes for signaling. */
export class RoomConnection {
  private disconnectedAt?: number;
  private interruptedAt?: number;
  private blocked: 'signal' | 'conflict' | null = null;
  private conflict = false;
  private conflictUntil = 0;
  private nextSummary = 0;
  private generation = 0;
  private lastCheckpoint?: { key: string; digest: string; roster: string };
  private readonly summaries = new Map<string, Observation>();

  constructor(private readonly options: Options) {}

  clear(): void {
    this.generation++;
    this.disconnectedAt = this.interruptedAt = this.lastCheckpoint = undefined;
    this.conflict = false;
    this.conflictUntil = this.nextSummary = 0;
    this.blocked = null;
    this.summaries.clear();
  }

  private setBlocked(value: 'signal' | 'conflict' | null) {
    if (this.blocked === value) return;
    this.blocked = value;
    this.options.block(value);
  }

  tick(diagnostics: DirectMqttSignalingDiagnostics | null, unavailable = false): void {
    const now = this.options.now();
    const offline = diagnostics
      ? !!(diagnostics.totalBrokers || diagnostics.totalNostrRelays) &&
        !diagnostics.readyBrokers && !diagnostics.connectedNostrRelays
      : unavailable;
    if (offline) this.disconnectedAt ??= now;
    else this.disconnectedAt = undefined;
    const signalLost = this.disconnectedAt !== undefined && now - this.disconnectedAt >= CONNECTION_GRACE_MS;
    this.setBlocked(now < this.conflictUntil ? 'conflict' : signalLost ? 'signal' : null);
    if (this.blocked || offline || !diagnostics || !this.options.writable() || now < this.nextSummary) return;
    this.nextSummary = now + SUMMARY_MS;
    void this.announce(now);
  }

  notice(frozen: boolean, age: number, hasPeer: boolean, isLocalHost = false): RoomConnectionNotice | null {
    const now = this.options.now();
    if (this.conflict && !this.blocked && !frozen) this.conflict = false;
    if (this.conflict) return { reason: 'conflict', blocking: true };
    if (this.disconnectedAt !== undefined) {
      return { reason: 'signal', blocking: this.blocked === 'signal' || now - this.disconnectedAt >= CONNECTION_GRACE_MS };
    }
    if (!frozen && age < HEARTBEAT_JITTER_MS) {
      this.interruptedAt = undefined;
      return null;
    }
    this.interruptedAt ??= now - Math.max(0, age);
    const blockAfterMs = frozen ? CONNECTION_GRACE_MS : LEASE_MS;
    return {
      reason: !isLocalHost && hasPeer ? 'host' : 'link',
      blocking: now - this.interruptedAt >= blockAfterMs,
    };
  }

  private async announce(now: number) {
    const generation = this.generation;
    const identity = this.options.identity.getIdentity();
    const authority = this.options.authority();
    if (!identity || authority.actingHostPublicId !== identity.publicPlayerId || !authority.actingHostPeerId) return;
    const cp = this.options.getCheckpoint();
    if (!cp?.electorate || cp.authorityEpoch !== authority.authorityEpoch || cp.roomId !== this.options.roomId()) return;
    const key = [cp.authorityEpoch, cp.seq, cp.electorate.version].join('/');
    if (key !== this.lastCheckpoint?.key) this.lastCheckpoint = { key, digest: digest(cp), roster: digest(cp.electorate) };
    const summary: Summary = {
      type: 'authority_summary', roomId: cp.roomId, hostPeerId: authority.actingHostPeerId,
      hostPublicId: identity.publicPlayerId, authorityEpoch: cp.authorityEpoch, issuedAtMs: now,
      rosterVersion: cp.electorate.version, rosterDigest: this.lastCheckpoint.roster,
      checkpointSeq: cp.seq, checkpointDigest: this.lastCheckpoint.digest,
    };
    const signature = await this.options.identity.signChallenge(identity, {
      roomId: cp.roomId, nonce: nonce(summary), issuedAtMs: now,
    });
    if (generation !== this.generation || !this.options.writable() ||
        this.options.authority().authorityEpoch !== summary.authorityEpoch) return;
    const signed = { ...summary, signature };
    this.options.publish(signed);
    this.observe(signed);
  }

  private async validate(s: SignedSummary): Promise<boolean> {
    if (!s || s.type !== 'authority_summary' || s.roomId !== this.options.roomId() ||
        !Number.isSafeInteger(s.authorityEpoch) || s.authorityEpoch < 1 ||
        !Number.isSafeInteger(s.rosterVersion) || s.rosterVersion < 1 ||
        !Number.isSafeInteger(s.checkpointSeq) || s.checkpointSeq < 1 ||
        !Number.isFinite(s.issuedAtMs) || Math.abs(this.options.now() - s.issuedAtMs) > MAX_SKEW_MS ||
        !/^[a-f0-9]{64}$/.test(s.rosterDigest) || !/^[a-f0-9]{64}$/.test(s.checkpointDigest) ||
        !s.hostPeerId || s.signature?.proof?.publicPlayerId !== s.hostPublicId ||
        !this.options.verified(s.hostPublicId, s.hostPeerId)) return false;
    return this.options.identity.verifyChallengeSignature(s.signature, nonce(s));
  }

  async receive(from: string, signal: AuthoritySignal): Promise<void> {
    const generation = this.generation;
    if (signal.type === 'authority_summary') {
      if (signal.hostPeerId !== from || !await this.validate(signal) || this.generation !== generation) return;
      this.observe(signal);
    } else if (signal.type === 'authority_conflict' && Array.isArray(signal.summaries) && signal.summaries.length === 2) {
      const [a, b] = signal.summaries;
      if (!await this.validate(a) || !await this.validate(b) || generation !== this.generation ||
          a.hostPeerId === b.hostPeerId || Math.abs(a.issuedAtMs - b.issuedAtMs) > ACTIVE_MS ||
          (a.authorityEpoch !== b.authorityEpoch &&
           (a.authorityEpoch < b.authorityEpoch ? a.issuedAtMs < b.issuedAtMs : b.issuedAtMs < a.issuedAtMs))) return;
      if (Math.max(a.authorityEpoch, b.authorityEpoch) < this.options.authority().authorityEpoch) return;
      if (this.summaries.get(a.hostPeerId)?.summary.issuedAtMs === a.issuedAtMs &&
          this.summaries.get(b.hostPeerId)?.summary.issuedAtMs === b.issuedAtMs) return;
      this.summaries.set(a.hostPeerId, { summary: a, received: this.options.now() });
      this.summaries.set(b.hostPeerId, { summary: b, received: this.options.now() });
      this.lockConflict();
    }
  }

  private observe(summary: SignedSummary) {
    const now = this.options.now();
    const prior = this.summaries.get(summary.hostPeerId);
    if (prior && prior.summary.issuedAtMs >= summary.issuedAtMs) return;
    this.summaries.set(summary.hostPeerId, { summary, received: now });
    const authority = this.options.authority();
    for (const [peer, other] of this.summaries) {
      if (peer === summary.hostPeerId || now - other.received > ACTIVE_MS) continue;
      const b = other.summary;
      if (Math.max(b.authorityEpoch, summary.authorityEpoch) < authority.authorityEpoch) continue;
      // A normal election or voluntary transfer advances the epoch. The former
      // authority must not issue a fresh writable announcement after that change.
      if (summary.authorityEpoch > b.authorityEpoch ||
          (summary.authorityEpoch < b.authorityEpoch && summary.issuedAtMs < b.issuedAtMs)) continue;
      if (!this.conflict) this.options.publish({ type: 'authority_conflict', summaries: [summary, b] });
      this.lockConflict();
      return;
    }
  }

  private lockConflict(): void {
    this.conflict = true;
    this.conflictUntil = this.options.now() + ACTIVE_MS;
    this.setBlocked('conflict');
  }
}

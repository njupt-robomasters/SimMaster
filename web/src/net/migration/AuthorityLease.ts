import type { RoomMemberView, SignedIdentityResponse } from '@/contracts';
import type { IdentityService } from '@/identity/IdentityService';
import { bytesToHex, getRandomBytes, sha256Sync, utf8ToBytes } from '@/identity/cryptoPrimitives';
import type { AuthoritativeRoomCheckpoint, MigrationRuntimeState } from './migrationFrames';

/** The transport roster is ephemeral. Only admission, explicit resignation and removal change this one. */
export interface AuthorityRoster {
  version: number;
  voters: Array<[string, string]>; // public identity, authenticated session
  previous?: string[]; // prior committed identities until both majorities have acknowledged the change
}

export interface LeaseRequest {
  type: 'authority_lease';
  roomId: string;
  epoch: number;
  candidate: string;
  candidateId: string;
  roster: string;
  recovery?: AuthorityRoster;
  nonce: string;
}

export interface LeaseVote {
  type: 'authority_vote';
  requestId: string;
  signature: SignedIdentityResponse;
}

export interface LeaseCertificate {
  request: LeaseRequest;
  votes: SignedIdentityResponse[];
}

interface Ballot {
  request: LeaseRequest;
  issuedAt: number;
  wallIssuedAt: number;
  votes: Map<string, SignedIdentityResponse>;
}

// A grant is held longer by each voter than by the requester. Neither message latency
// nor the difference between two machines' wall clocks extends the requester's lease.
export const LEASE_MS = 1_800;
export const VOTE_HOLD_MS = 2_250;
const RENEW_MS = 600;
const digest = (value: unknown) => bytesToHex(sha256Sync(utf8ToBytes(JSON.stringify(value))));
function challenge(r: LeaseRequest): string {
  return 'room-lease:' + digest([r.roomId, r.epoch, r.candidate, r.candidateId, r.roster, r.nonce]);
}

export function validRoster(r: AuthorityRoster): boolean {
  if (!r || !Number.isSafeInteger(r.version) || r.version < 1 || !Array.isArray(r.voters) ||
      !r.voters.length || r.voters.length > 128) return false;
  const valid = (id: unknown) => typeof id === 'string' && id.length > 0 && id.length <= 256;
  const sessions = new Set<string>(), identities = new Set<string>();
  for (const entry of r.voters) {
    if (!Array.isArray(entry) || entry.length !== 2 || !valid(entry[0]) || !valid(entry[1])) return false;
    if (sessions.has(entry[1]) || identities.has(entry[0])) return false;
    sessions.add(entry[1]);
    identities.add(entry[0]);
  }
  return r.previous === undefined || (Array.isArray(r.previous) && r.previous.length > 0 &&
    r.previous.length <= 128 && r.previous.every(valid) && new Set(r.previous).size === r.previous.length);
}

function majority(roster: AuthorityRoster, votes: ReadonlySet<string>) {
  return votes.size * 2 > roster.voters.length && (!roster.previous ||
    roster.previous.filter(id => votes.has(id)).length * 2 > roster.previous.length);
}

export class AuthorityLease {
  readonly voters = new Map<string, string>();
  private pending: Ballot | null = null;
  private granted?: { peer: string; epoch: number; until: number };
  private heldUntil = 0;
  private wallUntil = 0;
  private holderEpoch = 0;
  private holderPeer?: string;
  private awaitingRenewalAt?: number;
  private retired = false;
  private renewAt = 0;
  private rosterDigest = '';
  private certificate?: LeaseCertificate;

  constructor(
    private readonly identity: IdentityService,
    private readonly now: () => number,
    private readonly wall: () => number,
  ) {}

  private holdFrom(monotonic: number, wall: number): void {
    // Some browsers pause performance.now() during system sleep. Either clock
    // may expire the writer, but a clock adjustment can never free a vote early.
    this.heldUntil = monotonic + LEASE_MS;
    this.wallUntil = wall + LEASE_MS;
  }

  private setRoster(s: MigrationRuntimeState, roster: AuthorityRoster) {
    s.electorate = roster;
    this.rosterDigest = digest(roster);
    this.pending = null;
    this.renewAt = 0;
    this.awaitingRenewalAt = undefined;
  }

  seed(s: MigrationRuntimeState, members: readonly RoomMemberView[]): void {
    for (const m of members) {
      if (m?.isOnline && m.isVerifiedIdentity) this.voters.set(m.publicPlayerId, m.peerId);
    }
    this.voters.set(s.selfPublicId, s.selfPeerId);
    this.setRoster(s, { version: 1, voters: [...this.voters] });
    this.transfer(s, true);
  }

  change(s: MigrationRuntimeState, uid: string, peer: string | null, resigned = false): void {
    if (!s.electorate) return;
    // A kick only proposes removal. A later signed resignation can release the
    // old vote even though the member has already disappeared from the UI.
    if ((this.voters.get(uid) ?? null) === peer && !(resigned && s.electorate.previous?.includes(uid))) return;
    const before = this.voters.size;
    const previous = (s.electorate.previous ?? [...this.voters.keys()]).filter(id => !resigned || uid !== id);
    if (peer === null) this.voters.delete(uid);
    else this.voters.set(uid, peer);
    const joint = previous.length && !previous.every(id => this.voters.has(id) && previous.length === this.voters.size);
    this.setRoster(s, {
      version: s.electorate.version + 1, voters: [...this.voters],
      ...(joint ? { previous } : {}),
    });
    // A singleton becomes a multi-party room once, not on every admission.
    if (before === 1 && this.voters.size > 1 && previous.length === 1 && previous[0] === s.selfPublicId) this.holdFrom(this.now(), this.wall());
  }

  adopt(s: MigrationRuntimeState, cp: Pick<AuthoritativeRoomCheckpoint, 'electorate'>): void {
    const initial = !s.electorate;
    const roster = cp.electorate;
    if (!roster || !validRoster(roster)) return;
    if (initial || digest(roster) !== this.rosterDigest) {
      this.voters.clear();
      for (const [uid, peer] of roster.voters) this.voters.set(uid, peer);
      this.setRoster(s, roster);
    }
    if (initial || this.holderEpoch !== s.authorityEpoch || this.holderPeer !== s.actingHostPeerId) this.transfer(s);
  }

  /** A handover releases only the outgoing holder's own term. A delayed
   * nomination cannot spend a promise already made to a different candidate. */
  mayTransfer(from: string, to: string, epoch: number): boolean {
    const g = this.granted;
    if (!g) return true;
    if (epoch < g.epoch) return false;
    if (g.peer === to) return true;
    if (g.epoch === epoch) return false;
    return this.now() >= g.until || (g.peer === from && from === this.holderPeer && g.epoch === this.holderEpoch);
  }

  /** A departing participant cannot promise a vote elsewhere and then
   * independently release its old vote while that promise is still live. */
  retire(s: MigrationRuntimeState): boolean {
    this.retired = true;
    this.pending = null;
    const g = this.granted;
    return !g || g.until <= this.now() || (g.peer === s.actingHostPeerId && g.epoch === s.authorityEpoch);
  }

  isRetired(): boolean { return this.retired; }

  stalled(): boolean {
    return this.awaitingRenewalAt !== undefined && this.now() - this.awaitingRenewalAt >= VOTE_HOLD_MS;
  }

  cancelBallot(): void {
    this.pending = null;
    this.awaitingRenewalAt = undefined;
  }

  transfer(s: MigrationRuntimeState, bootstrap = false): void {
    if (!s.actingHostPeerId) return;
    const now = this.now();
    this.cancelBallot();
    if (bootstrap || this.mayTransfer(this.holderPeer ?? '', s.actingHostPeerId, s.authorityEpoch)) {
      this.granted = { peer: s.actingHostPeerId, epoch: s.authorityEpoch, until: now + VOTE_HOLD_MS };
    }
    this.holderEpoch = s.authorityEpoch;
    this.holderPeer = s.actingHostPeerId;
    // A delayed transfer can arrive after another majority was elected. Nomination
    // changes the intended candidate, not its authority to write before the next vote.
    if (bootstrap && s.selfPeerId === s.actingHostPeerId) this.holdFrom(now, this.wall());
    else this.heldUntil = this.wallUntil = 0;
    if (s.selfPeerId === s.actingHostPeerId && !this.isHeld(s)) s.mutationFrozen = true;
    this.renewAt = 0;
  }

  isHeld(s: MigrationRuntimeState): boolean {
    if (this.retired || s.actingHostPeerId !== s.selfPeerId) return false;
    return this.holderEpoch === s.authorityEpoch && (
      (this.voters.size === 1 && this.voters.get(s.selfPublicId) === s.selfPeerId && !s.electorate?.previous) ||
      (this.heldUntil > this.now() && this.wallUntil > this.wall())
    );
  }

  currentCertificate(): LeaseCertificate | undefined { return this.certificate; }

  pendingRenewal(s: MigrationRuntimeState, peer: string): LeaseRequest | undefined {
    const vote = this.pending;
    if (!vote || vote.request.epoch !== s.authorityEpoch || this.now() >= vote.issuedAt + LEASE_MS ||
        !s.electorate?.voters.some(([, id]) => id === peer)) return;
    return vote.request;
  }

  private reserve(r: LeaseRequest, now: number) {
    const existing = this.granted;
    if (existing && (r.epoch < existing.epoch || (existing.peer !== r.candidate &&
        (existing.until > now || r.epoch === existing.epoch)))) return false;
    if (this.pending && (this.pending.request.epoch !== r.epoch || this.pending.request.candidate !== r.candidate)) {
      this.cancelBallot();
    }
    this.granted = { peer: r.candidate, epoch: r.epoch, until: now + VOTE_HOLD_MS };
    return true;
  }

  request(s: MigrationRuntimeState, election: boolean): LeaseRequest | undefined {
    const now = this.now();
    if (this.retired || !s.electorate || now < this.renewAt || this.voters.get(s.selfPublicId) !== s.selfPeerId ||
        (this.voters.size === 1 && !election)) return;
    if (!election && s.mutationFrozen) this.awaitingRenewalAt ??= now;
    const epoch = election ? Math.max(s.authorityEpoch, this.granted?.epoch ?? 0) + 1 : s.authorityEpoch;
    const request: LeaseRequest = {
      type: 'authority_lease', roomId: s.roomId, epoch, candidate: s.selfPeerId,
      candidateId: s.selfPublicId, roster: this.rosterDigest, nonce: bytesToHex(getRandomBytes(16)),
      ...(!election && s.mutationFrozen ? { recovery: s.electorate } : {}),
    };
    if (!this.reserve(request, now)) return;
    this.pending = { request, issuedAt: now, wallIssuedAt: this.wall(), votes: new Map() };
    this.renewAt = now + RENEW_MS;
    return request;
  }

  private matches(s: MigrationRuntimeState, peer: string, r: LeaseRequest) {
    return !!r && r.roomId === s.roomId && r.roster === this.rosterDigest &&
      r.candidate === peer && this.voters.get(r.candidateId) === peer &&
      typeof r.nonce === 'string' && /^[a-f0-9]{32}$/.test(r.nonce) &&
      Number.isSafeInteger(r.epoch) && r.epoch >= s.authorityEpoch;
  }

  /** An authenticated rejoin or a signed resignation can change the roster while
   * the holder is frozen and cannot send a checkpoint. Grant only to that exact
   * incumbent in its existing term. Never install a roster from a vote request. */
  private canRecover(s: MigrationRuntimeState, peer: string, req: LeaseRequest): boolean {
    const r = req.recovery;
    return !!r && validRoster(r) && req.roster === digest(r) && r.version >= (s.electorate?.version ?? 0) &&
      (s.roomId === req.roomId || s.roomId === `room_${s.roomCode}`) && req.candidate === peer &&
      s.actingHostPeerId === peer && (!s.actingHostPublicId || req.candidateId === s.actingHostPublicId) &&
      typeof req.nonce === 'string' && /^[a-f0-9]{32}$/.test(req.nonce) &&
      Number.isSafeInteger(req.epoch) && (s.electorate ? req.epoch === s.authorityEpoch : req.epoch >= s.authorityEpoch) &&
      r.voters.some(([uid, p]) => uid === s.selfPublicId && p === s.selfPeerId) &&
      r.voters.some(([uid, p]) => uid === req.candidateId && p === peer);
  }

  async vote(s: MigrationRuntimeState, peer: string, req: LeaseRequest, rejoining = false): Promise<LeaseVote | undefined> {
    const identity = this.identity.getIdentity();
    const eligible = () => rejoining ? this.canRecover(s, peer, req) :
      this.voters.get(s.selfPublicId) === s.selfPeerId && (this.matches(s, peer, req) ||
        (this.voters.get(req.candidateId) === peer && this.canRecover(s, peer, req)));
    if (!identity || this.retired || !eligible()) return;
    if (req.epoch === s.authorityEpoch && peer !== s.actingHostPeerId) return;
    const now = this.now();
    if (!this.reserve(req, now)) return;
    const grant = this.granted;
    const signature = await this.identity.signChallenge(identity, {
      roomId: req.roomId, nonce: challenge(req), issuedAtMs: now,
    });
    if (!s.active || this.retired || this.granted !== grant || !eligible()) return;
    return { type: 'authority_vote', requestId: req.nonce, signature };
  }

  async collect(s: MigrationRuntimeState, peer: string, vote: LeaseVote): Promise<LeaseRequest | undefined> {
    const ballot = this.pending;
    const uid = vote.signature?.proof?.publicPlayerId;
    if (!ballot || !uid || uid === s.selfPublicId || this.voters.get(uid) !== peer ||
        ballot.votes.has(uid) || vote.requestId !== ballot.request.nonce) return;
    if (!await this.identity.verifyChallengeSignature(vote.signature, challenge(ballot.request))) return;
    if (!s.active || this.pending !== ballot || !s.electorate ||
        this.now() >= ballot.issuedAt + LEASE_MS || this.wall() >= ballot.wallIssuedAt + LEASE_MS) return;
    ballot.votes.set(uid, vote.signature);
    if (!majority(s.electorate, new Set([s.selfPublicId, ...ballot.votes.keys()]))) return;
    this.cancelBallot();
    this.holdFrom(ballot.issuedAt, ballot.wallIssuedAt);
    this.holderEpoch = ballot.request.epoch;
    this.holderPeer = s.selfPeerId;
    this.certificate = { request: ballot.request, votes: [...ballot.votes.values()] };
    return ballot.request;
  }

  commitRoster(s: MigrationRuntimeState): boolean {
    if (!s.electorate?.previous) return false;
    const { version, voters } = s.electorate;
    this.setRoster(s, { version, voters });
    this.renewAt = this.now() + RENEW_MS;
    return true;
  }

  async verifyClaim(s: MigrationRuntimeState, peer: string, epoch: number, cert?: LeaseCertificate): Promise<boolean> {
    if (!cert || !s.electorate || !this.matches(s, peer, cert.request) || cert.request.epoch !== epoch ||
        !Array.isArray(cert.votes) || cert.votes.length >= this.voters.size) return false;
    const ids = new Set([cert.request.candidateId]);
    for (const vote of cert.votes) {
      const uid = vote?.proof?.publicPlayerId;
      if (!uid || !this.voters.has(uid) || ids.has(uid)) return false;
      ids.add(uid);
    }
    if (!majority(s.electorate, ids)) return false;
    const expected = challenge(cert.request);
    const valid = await Promise.all(cert.votes.map(v => this.identity.verifyChallengeSignature(v, expected)));
    return valid.every(Boolean) && s.active && this.matches(s, peer, cert.request);
  }
}

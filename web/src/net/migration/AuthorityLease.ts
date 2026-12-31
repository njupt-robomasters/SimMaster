import type { RoomMemberView, SignedIdentityResponse } from '@/contracts';
import type { IdentityService } from '@/identity/IdentityService';
import { bytesToHex, getRandomBytes, sha256Sync, utf8ToBytes } from '@/identity/cryptoPrimitives';
import type { AuthoritativeRoomCheckpoint, MigrationRuntimeState } from './migrationFrames';

/** The transport roster is ephemeral. Only admission, explicit resignation and removal change this one. */
export interface AuthorityRoster {
  version: number;
  voters: Array<[string, string]>; // public identity, authenticated session
  previous?: Array<[string, string]>; // prior committed identity/session pairs until both majorities acknowledge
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
export const LEASE_MS = 3_600;
export const VOTE_HOLD_MS = 4_500;
const RENEW_MS = 900;
const MAX_INFLIGHT_BALLOTS = 12;
const MAX_RECENT_COMMITTED_NONCES = 16;
const digest = (value: unknown) => bytesToHex(sha256Sync(utf8ToBytes(JSON.stringify(value))));
function challenge(r: LeaseRequest): string {
  return 'room-lease:' + digest([r.roomId, r.epoch, r.candidate, r.candidateId, r.roster, r.nonce]);
}

export function validRoster(r: AuthorityRoster): boolean {
  if (!r || !Number.isSafeInteger(r.version) || r.version < 1 || !Array.isArray(r.voters) ||
      !r.voters.length || r.voters.length > 128) return false;
  const valid = (id: unknown) => typeof id === 'string' && id.length > 0 && id.length <= 256;
  const validPairs = (pairs: AuthorityRoster['voters']) => {
    if (!Array.isArray(pairs) || !pairs.length || pairs.length > 128) return false;
    const sessions = new Set<string>(), identities = new Set<string>();
    for (const entry of pairs) {
      if (!Array.isArray(entry) || entry.length !== 2 || !valid(entry[0]) || !valid(entry[1])) return false;
      if (sessions.has(entry[1]) || identities.has(entry[0])) return false;
      sessions.add(entry[1]);
      identities.add(entry[0]);
    }
    return true;
  };
  return validPairs(r.voters) && (r.previous === undefined || validPairs(r.previous));
}

function majority(roster: AuthorityRoster, votes: ReadonlySet<string>) {
  if (votes.size * 2 <= roster.voters.length) return false;
  if (!roster.previous) return true;
  const current = new Map(roster.voters);
  return roster.previous.filter(([uid, peer]) => votes.has(uid) && current.get(uid) === peer).length * 2 >
    roster.previous.length;
}

function proposedRoster(
  version: number, voters: Map<string, string>, previous: AuthorityRoster['voters'],
): AuthorityRoster {
  const joint = previous.length && (previous.length !== voters.size ||
    previous.some(([uid, peer]) => voters.get(uid) !== peer));
  return { version: version + 1, voters: [...voters], ...(joint ? { previous } : {}) };
}

export function replaceVoter(roster: AuthorityRoster, uid: string, peer: string): AuthorityRoster {
  const voters = new Map(roster.voters);
  if (voters.get(uid) === peer) return roster;
  voters.set(uid, peer);
  return proposedRoster(roster.version, voters, roster.previous ?? roster.voters);
}

export interface LeaseRejectEvent {
  op: 'vote' | 'collect';
  peerId: string;
  reason: string;
  detail?: Record<string, unknown>;
}

export class AuthorityLease {
  readonly voters = new Map<string, string>();
  private readonly pending = new Map<string, Ballot>();
  private readonly recentCommittedNonces = new Set<string>();
  private latestPending?: Ballot;
  private granted?: { peer: string; epoch: number; until: number };
  private heldUntil = 0;
  private wallUntil = 0;
  private holderEpoch = 0;
  private confirmedEpoch = 0;
  private holderPeer?: string;
  private awaitingRenewalAt?: number;
  private retired = false;
  private renewAt = 0;
  private rosterDigest = '';
  private certificate?: LeaseCertificate;
  private originalPair = false;
  private pairedPeer?: string;

  constructor(
    private readonly identity: IdentityService,
    private readonly now: () => number,
    private readonly wall: () => number,
    private readonly onReject?: (event: LeaseRejectEvent) => void,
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
    for (const nonce of this.pending.keys()) {
      this.rememberCommittedNonce(nonce);
    }
    this.pending.clear();
    this.latestPending = undefined;
    this.renewAt = 0;
    this.awaitingRenewalAt = undefined;
  }

  private rememberCommittedNonce(nonce: string): void {
    this.recentCommittedNonces.add(nonce);
    if (this.recentCommittedNonces.size > MAX_RECENT_COMMITTED_NONCES) {
      const oldest = this.recentCommittedNonces.values().next().value;
      if (oldest !== undefined) this.recentCommittedNonces.delete(oldest);
    }
  }

  seed(s: MigrationRuntimeState, members: readonly RoomMemberView[]): void {
    for (const m of members) {
      if (m?.isOnline && m.isVerifiedIdentity) this.voters.set(m.publicPlayerId, m.peerId);
    }
    this.voters.set(s.selfPublicId, s.selfPeerId);
    this.originalPair = this.voters.size <= 2 && s.selfPeerId === s.actingHostPeerId;
    this.setRoster(s, { version: 1, voters: [...this.voters] });
    this.transfer(s, true);
  }

  change(s: MigrationRuntimeState, uid: string, peer: string | null, resigned = false): void {
    const roster = s.electorate;
    const old = this.voters.get(uid);
    if (!roster || (old ?? null) === peer) return;
    const before = this.voters.size;
    // The original two-person holder is indispensable to every possible
    // 2/2 quorum. Its unchanged session and the other identity's prior signed
    // grant can bridge a reload, but only until any third voter or delegation.
    const pair = this.originalPair && !roster.previous && before === 2 && old && peer &&
      this.pairedPeer === old && this.granted?.peer === s.selfPeerId && this.granted.epoch === s.authorityEpoch &&
      s.selfPeerId === s.actingHostPeerId && s.selfPublicId !== uid;
    this.pairedPeer = undefined;
    // The provisional local ID before connecting a brand new room has never cast a network vote.
    const bootstrap = uid === s.selfPublicId && peer === s.selfPeerId && before === 1 && !roster.previous;
    const previous = (roster.previous ?? roster.voters)
      .filter(([id, session]) => !((resigned || bootstrap) && uid === id && session === old))
      .map(([id, session]): [string, string] => [id, pair && peer && id === uid ? peer : session]);
    if (peer === null) this.voters.delete(uid);
    else this.voters.set(uid, peer);
    if (this.voters.size > 2) this.originalPair = false;
    this.setRoster(s, proposedRoster(roster.version, this.voters, previous));
    if (before === 1 && this.voters.size > 1 && previous.length === 1 &&
        previous[0][0] === s.selfPublicId && previous[0][1] === s.selfPeerId) this.holdFrom(this.now(), this.wall());
  }

  /** Only proof from the retired session can remove its vote or delegate it
   * to a replacement before the old and new rosters both reach a majority. */
  releasePrevious(s: MigrationRuntimeState, uid: string, peer: string): boolean {
    const roster = s.electorate;
    if (!roster?.previous?.some(([id, session]) => id === uid && session === peer)) return false;
    const previous = roster.previous.filter(([id]) => id !== uid);
    const current = this.voters.get(uid);
    if (current) previous.push([uid, current]);
    this.setRoster(s, proposedRoster(roster.version, this.voters, previous));
    return true;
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
    this.cancelBallot();
    const g = this.granted;
    return !g || g.until <= this.now() || (g.peer === s.actingHostPeerId && g.epoch === s.authorityEpoch);
  }

  isRetired(): boolean { return this.retired; }

  stalled(): boolean {
    return this.awaitingRenewalAt !== undefined && this.now() - this.awaitingRenewalAt >= VOTE_HOLD_MS;
  }

  /**
   * Stepping down to a new election term resolves ties between unconfirmed nominees,
   * but MUST NOT fire during an uncommitted roster change (`electorate.previous`) or on
   * an already-confirmed 2-voter incumbent (where the lone peer cannot advance the term
   * alone and stepping down drops `recovery`, creating a permanent deadlock).
   */
  canStepDownOnStall(s: MigrationRuntimeState): boolean {
    if (!this.stalled()) return false;
    if (s.electorate?.previous) return false;
    if (this.voters.size <= 2 && this.confirmedEpoch === s.authorityEpoch && this.holderPeer === s.selfPeerId) {
      return false;
    }
    return true;
  }

  cancelBallot(): void {
    this.pending.clear();
    this.latestPending = undefined;
    this.awaitingRenewalAt = undefined;
  }

  private prunePending(now: number, wall: number): void {
    for (const [id, ballot] of this.pending) {
      if (now >= ballot.issuedAt + LEASE_MS || wall >= ballot.wallIssuedAt + LEASE_MS) {
        this.pending.delete(id);
        if (this.latestPending === ballot) this.latestPending = undefined;
      }
    }
  }

  transfer(s: MigrationRuntimeState, bootstrap = false): void {
    if (!s.actingHostPeerId) return;
    if (!bootstrap) this.originalPair = false;
    const now = this.now();
    this.cancelBallot();
    if (bootstrap || this.mayTransfer(this.holderPeer ?? '', s.actingHostPeerId, s.authorityEpoch)) {
      this.granted = { peer: s.actingHostPeerId, epoch: s.authorityEpoch, until: now + VOTE_HOLD_MS };
    }
    this.holderEpoch = s.authorityEpoch;
    this.holderPeer = s.actingHostPeerId;
    // A delayed transfer can arrive after another majority was elected. Nomination
    // changes the intended candidate, not its authority to write before the next vote.
    if (bootstrap && s.selfPeerId === s.actingHostPeerId) {
      this.holdFrom(now, this.wall());
      this.confirmedEpoch = s.authorityEpoch;
    } else {
      this.heldUntil = this.wallUntil = 0;
      if (this.confirmedEpoch !== s.authorityEpoch || s.selfPeerId !== s.actingHostPeerId) {
        this.confirmedEpoch = 0;
      }
    }
    if (s.selfPeerId === s.actingHostPeerId && !this.isHeld(s)) s.mutationFrozen = true;
    this.renewAt = 0;
  }

  /**
   * A confirmed acting host in a room with at most 2 voters cannot be outvoted by the
   * lone remaining peer (1/2 is never a strict majority), and `RoomConnection` guards
   * against dual-host conflicts over signaling. Keep the host writable while signaling
   * stays connected instead of freezing the host on guest lag or abrupt disconnect.
   */
  isAnchoredPairHolder(s: MigrationRuntimeState): boolean {
    return !this.retired &&
      s.actingHostPeerId === s.selfPeerId &&
      this.holderEpoch === s.authorityEpoch &&
      this.confirmedEpoch === s.authorityEpoch &&
      this.holderPeer === s.selfPeerId &&
      this.voters.get(s.selfPublicId) === s.selfPeerId &&
      this.voters.size <= 2 &&
      (!s.electorate?.previous || s.electorate.previous.length <= 2);
  }

  isHeld(s: MigrationRuntimeState): boolean {
    if (this.retired || s.actingHostPeerId !== s.selfPeerId) return false;
    return this.holderEpoch === s.authorityEpoch && (
      (this.voters.size === 1 && this.voters.get(s.selfPublicId) === s.selfPeerId && !s.electorate?.previous) ||
      this.isAnchoredPairHolder(s) ||
      (this.heldUntil > this.now() && this.wallUntil > this.wall())
    );
  }

  currentCertificate(): LeaseCertificate | undefined { return this.certificate; }

  pendingRenewal(s: MigrationRuntimeState, peer: string): LeaseRequest | undefined {
    this.prunePending(this.now(), this.wall());
    const vote = this.latestPending;
    if (!vote || vote.request.epoch !== s.authorityEpoch ||
        !s.electorate?.voters.some(([, id]) => id === peer)) return;
    return vote.request;
  }

  private reserve(r: LeaseRequest, now: number, keepElectionWindow = false) {
    const existing = this.granted;
    if (existing && (r.epoch < existing.epoch || (existing.peer !== r.candidate &&
        (existing.until > now || r.epoch === existing.epoch)))) return false;
    if (r.candidate !== this.holderPeer || r.epoch !== this.holderEpoch) this.originalPair = false;
    if (this.latestPending && (this.latestPending.request.epoch !== r.epoch || this.latestPending.request.candidate !== r.candidate)) {
      this.cancelBallot();
    }
    const until = keepElectionWindow && existing && existing.peer === r.candidate &&
      existing.epoch === r.epoch && existing.until > now
      ? existing.until
      : now + VOTE_HOLD_MS;
    this.granted = { peer: r.candidate, epoch: r.epoch, until };
    return true;
  }

  request(s: MigrationRuntimeState, election: boolean): LeaseRequest | undefined {
    const now = this.now();
    const wall = this.wall();
    if (this.retired || !s.electorate || now < this.renewAt || this.voters.get(s.selfPublicId) !== s.selfPeerId ||
        (this.voters.size === 1 && !election)) return;
    if (!election && s.mutationFrozen) this.awaitingRenewalAt ??= now;
    // Keep one active election ballot per VOTE_HOLD_MS window instead of bumping epoch every
    // RENEW_MS (which would otherwise refresh split-vote promises forever in a 2-vs-2 livelock).
    if (election && this.latestPending &&
        this.latestPending.request.epoch > s.authorityEpoch &&
        this.latestPending.request.candidate === s.selfPeerId &&
        this.granted && this.granted.until > now &&
        now < this.latestPending.issuedAt + LEASE_MS && wall < this.latestPending.wallIssuedAt + LEASE_MS) {
      this.renewAt = now + RENEW_MS;
      return this.latestPending.request;
    }
    const epoch = election ? Math.max(s.authorityEpoch, this.granted?.epoch ?? 0) + 1 : s.authorityEpoch;
    const request: LeaseRequest = {
      type: 'authority_lease', roomId: s.roomId, epoch, candidate: s.selfPeerId,
      candidateId: s.selfPublicId, roster: this.rosterDigest, nonce: bytesToHex(getRandomBytes(16)),
      ...(!election && (s.mutationFrozen || Boolean(s.electorate.previous)) ? { recovery: s.electorate } : {}),
    };
    if (!this.reserve(request, now, election)) return;
    this.prunePending(now, wall);
    if (this.pending.size >= MAX_INFLIGHT_BALLOTS) {
      const oldest = this.pending.keys().next().value;
      if (oldest !== undefined) this.pending.delete(oldest);
    }
    const ballot: Ballot = { request, issuedAt: now, wallIssuedAt: wall, votes: new Map() };
    this.pending.set(request.nonce, ballot);
    this.latestPending = ballot;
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
    const reject = (reason: string, detail?: Record<string, unknown>) => {
      this.onReject?.({ op: 'vote', peerId: peer, reason, detail });
      return undefined;
    };
    const isCurrentVoter = () => this.voters.get(s.selfPublicId) === s.selfPeerId;
    const canRecoverFromKnownHost = () =>
      (this.voters.size === 0 || this.voters.get(req.candidateId) === peer) && this.canRecover(s, peer, req);
    const eligible = () => rejoining ? this.canRecover(s, peer, req) :
      (isCurrentVoter() && this.matches(s, peer, req)) || canRecoverFromKnownHost();
    if (!identity) return reject('no-identity');
    if (this.retired) return reject('retired');
    if (!eligible()) {
      return reject(
        rejoining ? 'rejoining-cannot-recover' : isCurrentVoter() ? 'roster-mismatch' : 'not-in-voters',
        {
          reqEpoch: req.epoch,
          localEpoch: s.authorityEpoch,
          localVersion: s.electorate?.version ?? 0,
          reqVersion: req.recovery?.version ?? null,
          hasRecovery: Boolean(req.recovery),
          actingHostMatches: s.actingHostPeerId === peer,
          voters: this.voters.size,
        },
      );
    }
    if (req.epoch === s.authorityEpoch && peer !== s.actingHostPeerId) {
      return reject('epoch-host-mismatch', { reqEpoch: req.epoch, localEpoch: s.authorityEpoch });
    }
    const now = this.now();
    if (!this.reserve(req, now, req.epoch > s.authorityEpoch)) {
      return reject('reserved-other', {
        reqEpoch: req.epoch,
        grantedEpoch: this.granted?.epoch ?? 0,
        grantedRemainingMs: this.granted ? Math.max(0, Math.round(this.granted.until - now)) : 0,
      });
    }
    const grant = this.granted;
    const signature = await this.identity.signChallenge(identity, {
      roomId: req.roomId, nonce: challenge(req), issuedAtMs: now,
    });
    if (!s.active || this.retired || this.granted !== grant || !eligible()) {
      return reject('async-state-changed');
    }
    return { type: 'authority_vote', requestId: req.nonce, signature };
  }

  async collect(
    s: MigrationRuntimeState,
    peer: string,
    vote: LeaseVote,
    onVerifiedVoter?: (peerId: string) => void,
  ): Promise<LeaseRequest | undefined> {
    const ballot = this.pending.get(vote.requestId);
    const uid = vote.signature?.proof?.publicPlayerId;
    if (!ballot) {
      if (!this.recentCommittedNonces.has(vote.requestId)) {
        this.onReject?.({ op: 'collect', peerId: peer, reason: 'unknown-ballot', detail: { inflight: this.pending.size } });
      }
      return;
    }
    if (!uid || uid === s.selfPublicId || this.voters.get(uid) !== peer || ballot.votes.has(uid)) {
      if (!ballot.votes.has(uid ?? '')) {
        this.onReject?.({ op: 'collect', peerId: peer, reason: 'voter-mismatch', detail: { voters: this.voters.size } });
      }
      return;
    }
    if (!await this.identity.verifyChallengeSignature(vote.signature, challenge(ballot.request))) {
      this.onReject?.({ op: 'collect', peerId: peer, reason: 'bad-signature' });
      return;
    }
    const now = this.now();
    const wall = this.wall();
    if (!s.active || this.pending.get(vote.requestId) !== ballot || !s.electorate ||
        now >= ballot.issuedAt + LEASE_MS || wall >= ballot.wallIssuedAt + LEASE_MS) {
      if (now >= ballot.issuedAt + LEASE_MS || wall >= ballot.wallIssuedAt + LEASE_MS) {
        this.onReject?.({
          op: 'collect',
          peerId: peer,
          reason: 'ballot-expired',
          detail: { elapsedMs: Math.round(now - ballot.issuedAt), wallElapsedMs: Math.round(wall - ballot.wallIssuedAt) },
        });
      }
      return;
    }
    onVerifiedVoter?.(peer);
    ballot.votes.set(uid, vote.signature);
    if (!majority(s.electorate, new Set([s.selfPublicId, ...ballot.votes.keys()]))) return;
    for (const [id, entry] of this.pending) {
      if (entry.issuedAt <= ballot.issuedAt) {
        this.rememberCommittedNonce(id);
        this.pending.delete(id);
        if (this.latestPending === entry) this.latestPending = undefined;
      }
    }
    this.awaitingRenewalAt = undefined;
    const nextHeld = ballot.issuedAt + LEASE_MS;
    const nextWall = ballot.wallIssuedAt + LEASE_MS;
    if (this.holderEpoch !== ballot.request.epoch || this.holderPeer !== s.selfPeerId) {
      this.heldUntil = nextHeld;
      this.wallUntil = nextWall;
    } else {
      this.heldUntil = Math.max(this.heldUntil, nextHeld);
      this.wallUntil = Math.max(this.wallUntil, nextWall);
    }
    this.holderEpoch = ballot.request.epoch;
    this.confirmedEpoch = ballot.request.epoch;
    this.holderPeer = s.selfPeerId;
    if (this.originalPair && this.voters.size === 2 && ballot.request.epoch === s.authorityEpoch) {
      this.pairedPeer = peer;
    }
    this.certificate = { request: ballot.request, votes: [...ballot.votes.values()] };
    return ballot.request;
  }

  commitRoster(s: MigrationRuntimeState): boolean {
    if (!s.electorate?.previous) return false;
    const { version, voters } = s.electorate;
    this.setRoster(s, { version, voters });
    const now = this.now();
    this.renewAt = Math.min(now + RENEW_MS, Math.max(now, this.heldUntil - Math.floor(LEASE_MS / 2)));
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

import { replaceVoter, validRoster } from './AuthorityLease';
import type {
  DataChannelIndex,
  HostMigrationEvent,
  IdentityChallenge,
  SignedIdentityResponse,
} from '@/contracts';
import { base64UrlToBytes, bytesToHex, getRandomBytes } from '@/identity/cryptoPrimitives';
import { IdentityService, derivePublicPlayerId } from '@/identity/IdentityService';
import {
  DEFAULT_OWNER_CHALLENGE_TTL_MS,
  MAX_PENDING_OWNER_CHALLENGES,
  buildCheckpointSnapshot,
  cloneCheckpoint,
  isValidEpoch,
  recordKnownVerifiedMembers,
  rewriteMembersForAuthority,
  sanitizeNonceSegment,
  snapshotFromState,
  type AuthoritativeRoomCheckpoint,
  type HostClaimMessage,
  type HostHandoverSnapshotMessage,
  type HostMigrationControllerCallbacks,
  type MigrationControlMessage,
  type MigrationRuntimeState,
  type OwnerReturnChallengeMessage,
  type OwnerReturnHelloMessage,
  type OwnerReturnProofMessage,
} from './migrationFrames';

import {
  OWNER_RETURN_RETRY_INTERVAL_MS,
  broadcastHostStepDown,
  compareAuthorityPreference,
  currentAuthorityCandidate,
  isKnownVerifiedRoomPeer,
  reassertCurrentAuthority,
  type AuthorityOps,
} from './hostElection';
import { reconcileSplitBrainCheckpoints } from './splitBrainReconciler';

const MAX_USED_OWNER_PROOF_NONCES = 128;
const MAX_CLOCK_SKEW_FUTURE_MS = 5_000;
const HEX_64_RE = /^[0-9a-f]{64}$/i;

export function sanitizeRoomNonceSegment(roomId: string): string {
  return roomId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || 'room';
}

export function isValidCheckpointShape(cp: unknown): cp is AuthoritativeRoomCheckpoint {
  if (!cp || typeof cp !== 'object' || Array.isArray(cp)) return false;
  const candidate = cp as Partial<AuthoritativeRoomCheckpoint>;
  if (candidate.electorate !== undefined && !validRoster(candidate.electorate)) return false;
  if (!isValidEpoch(candidate.authorityEpoch)) return false;
  if (typeof candidate.seq !== 'number' || !Number.isSafeInteger(candidate.seq) || candidate.seq < 0) return false;
  if (!Array.isArray(candidate.propState)) return false;
  if (!Array.isArray(candidate.robotStates)) return false;
  if (!Array.isArray(candidate.members)) return false;
  if (candidate.unreachablePeerIds !== undefined && (!Array.isArray(candidate.unreachablePeerIds) ||
      !candidate.unreachablePeerIds.every(id => typeof id === 'string' && id.length > 0))) return false;
  if (
    candidate.lobbyRules !== undefined &&
    (candidate.lobbyRules === null || typeof candidate.lobbyRules !== 'object' || Array.isArray(candidate.lobbyRules))
  ) {
    return false;
  }
  if (
    candidate.controlRemainder !== undefined &&
    (candidate.controlRemainder === null ||
      typeof candidate.controlRemainder !== 'object' ||
      Array.isArray(candidate.controlRemainder))
  ) {
    return false;
  }
  return true;
}

export interface VerifyClaimOwnerProofOptions {
  currentRoomId: string;
  nowMs?: number;
  maxAgeMs?: number;
  /**
   * When true, enforces local wall-clock TTL (`nowMs - issuedAtMs <= maxAgeMs`) — ONLY safe when
   * checked on the issuing challenger's own clock. Defaults to false for third-party peers so
   * cross-PC clock skew never breaks original-host return; cryptographic freshness is already
   * guaranteed by `(roomId, predecessorEpoch === claimEpoch - 1, claimedPeerId, usedProofNonces)`
   * plus the Ed25519 signature over the 256-bit random nonce.
   */
  enforceLocalExpiry?: boolean;
  usedProofNonces?: Map<string, number>;
}

export interface PendingOwnerReturnChallenge {
  peerId: string;
  claimedPublicId: string;
  challenge: IdentityChallenge;
  authorityEpoch: number;
  challengeEpoch: number;
  expiresAtMs: number;
}

/** Separate the deputy's proof from a guest login and from the owner's transferable signature. */
function deputyChallenge(roomId: string, peerId: string, authorityEpoch: number, nonce: string): string {
  return `${sanitizeRoomNonceSegment(roomId)}:acting-host:${authorityEpoch}:${sanitizeNonceSegment(peerId)}:${nonce}`;
}

export interface OwnerReturnOps {
  isAuthorityWritable?: () => boolean;
  callbacks: HostMigrationControllerCallbacks;
  sendControl: (channel: DataChannelIndex, msg: MigrationControlMessage, targetPeerId?: string) => void;
  emitEvent: (kind: HostMigrationEvent['kind'], message: string) => void;
  broadcastHeartbeat: (targetPeerId?: string) => void;
}

/**
 * Verifies a forwarded `ownerProof` carried on an incoming `host_claim` so non-acting peers
 * independently authenticate original-host return against forged or replayed claims.
 * Strictly binds roomId (`parts[0]`), exact predecessor epoch (`claimEpoch - 1`), peerId,
 * challenge freshness, and single-use replay protection.
 */
export async function verifyClaimOwnerProof(
  identityService: IdentityService,
  originalHostPublicId: string | null,
  claimedPeerId: string,
  claimEpoch: number,
  ownerProof: SignedIdentityResponse | undefined,
  options: VerifyClaimOwnerProofOptions,
): Promise<boolean> {
  if (!ownerProof || !originalHostPublicId || !options.currentRoomId) return false;
  if (!isValidEpoch(claimEpoch) || claimEpoch < 2) return false;
  if (ownerProof.proof?.publicPlayerId !== originalHostPublicId) return false;

  const nonce = ownerProof.nonce;
  if (typeof nonce !== 'string' || nonce.length === 0) return false;

  const parts = nonce.split(':');
  // Canonical format: `${safeRoom}:owner-return:${authorityEpoch}:${peerSeg}:${issuedAtMs}:${hex64}`
  if (parts.length !== 6) return false;
  const expectedRoomSeg = sanitizeRoomNonceSegment(options.currentRoomId);
  if (parts[0] !== expectedRoomSeg) return false;
  if (parts[1] !== 'owner-return') return false;

  const nonceEpoch = Number(parts[2]);
  if (!Number.isSafeInteger(nonceEpoch) || nonceEpoch < 1 || nonceEpoch !== claimEpoch - 1) return false;

  if (parts[3] !== sanitizeNonceSegment(claimedPeerId)) return false;

  const issuedAtMs = Number(parts[4]);
  const nowMs = options.nowMs ?? Date.now();
  const maxAgeMs = Math.max(1000, options.maxAgeMs ?? DEFAULT_OWNER_CHALLENGE_TTL_MS);
  if (!Number.isSafeInteger(issuedAtMs) || issuedAtMs <= 0) return false;
  // Third-party peers do NOT share a synchronized wall clock with the issuing acting host:
  // cross-PC clock skew (+10s..+60s) must never reject a valid Ed25519 owner-return proof.
  // Only enforce wall-clock TTL when explicitly checked on the issuing challenger's own clock.
  if (options.enforceLocalExpiry) {
    if (nowMs - issuedAtMs > maxAgeMs) return false;
    if (issuedAtMs - nowMs > Math.min(MAX_CLOCK_SKEW_FUTURE_MS, maxAgeMs)) return false;
  }

  if (!HEX_64_RE.test(parts[5])) return false;

  if (options.usedProofNonces?.has(nonce)) return false;

  try {
    const pubKeyBytes = base64UrlToBytes(ownerProof.proof.publicKeyB64);
    const verifyRes = await identityService.verifyChallengeSignatureDetailed(ownerProof, nonce);
    if (!verifyRes.valid) {
      return false;
    }
    const derived = await derivePublicPlayerId(pubKeyBytes);
    if (derived !== originalHostPublicId) return false;
  } catch {
    return false;
  }

  if (options.usedProofNonces) {
    if (options.usedProofNonces.size >= MAX_USED_OWNER_PROOF_NONCES) {
      for (const [k, ts] of options.usedProofNonces.entries()) {
        if (nowMs - ts > maxAgeMs * 2) options.usedProofNonces.delete(k);
      }
      while (options.usedProofNonces.size >= MAX_USED_OWNER_PROOF_NONCES) {
        const oldestKey = options.usedProofNonces.keys().next().value;
        if (!oldestKey) break;
        options.usedProofNonces.delete(oldestKey);
      }
    }
    options.usedProofNonces.set(nonce, nowMs);
  }

  return true;
}

/**
 * Guards inbound `host_claim` messages asserting `originalHostPublicId` against forged claims.
 * Always requires cryptographic `ownerProof` unless `fromPeerId` was already cryptographically verified.
 * Returns `{ allowed, verifiedOwnerClaim }`.
 */
export async function verifyInboundOwnerClaim(
  identityService: IdentityService,
  state: MigrationRuntimeState,
  fromPeerId: string,
  msg: HostClaimMessage,
  isLocalActingHost: boolean,
  emitEvent: (kind: HostMigrationEvent['kind'], message: string) => void,
  proofOptions: VerifyClaimOwnerProofOptions,
): Promise<{ allowed: boolean; verifiedOwnerClaim: boolean }> {
  if (state.originalHostPublicId === null || msg.claimedByPublicId !== state.originalHostPublicId) {
    return { allowed: true, verifiedOwnerClaim: false };
  }
  if (state.originalHostPeerId !== null && fromPeerId === state.originalHostPeerId) {
    return { allowed: true, verifiedOwnerClaim: true };
  }
  if (isLocalActingHost) {
    emitEvent('owner-return-rejected', `Rejected unverified host_claim claiming original host from ${fromPeerId}.`);
    return { allowed: false, verifiedOwnerClaim: false };
  }
  const valid = await verifyClaimOwnerProof(
    identityService,
    state.originalHostPublicId,
    fromPeerId,
    msg.authorityEpoch,
    msg.ownerProof,
    proofOptions,
  );
  if (!valid) {
    emitEvent(
      'owner-return-rejected',
      `Rejected forged original-host host_claim from ${fromPeerId}: invalid cryptographic proof.`,
    );
    return { allowed: false, verifiedOwnerClaim: false };
  }
  return { allowed: true, verifiedOwnerClaim: true };
}

export async function applyInboundHostClaim(
  identityService: IdentityService,
  state: MigrationRuntimeState,
  fromPeerId: string,
  msg: HostClaimMessage,
  ops: AuthorityOps,
  verifier?: OwnerReturnVerifier,
): Promise<void> {
  if (!fromPeerId || !isValidEpoch(msg.authorityEpoch) || (msg.claimedByPeerId && msg.claimedByPeerId !== fromPeerId)) return;
  if (msg.authorityEpoch < state.authorityEpoch) return;
  if (msg.checkpoint !== undefined && !isValidCheckpointShape(msg.checkpoint)) return;
  // A voluntary claim only confirms the old host's Ch3 handover. It never grants authority by itself.
  if (msg.transferKind === 'voluntary-transfer' || msg.transferKind === 'departing-host') return;
  if (msg.transferKind !== undefined && msg.transferKind !== 'owner-return') return;
  if (msg.transferKind === 'owner-return' && (!msg.ownerProof || msg.claimedByPublicId !== state.originalHostPublicId)) return;

  const isLocalActing = () => state.active && state.actingHostPeerId === state.selfPeerId;
  const remoteUnreachable = Array.isArray(msg.unreachablePeerIds)
    ? msg.unreachablePeerIds.filter((id): id is string => typeof id === 'string')
    : [];

  const ownerCheck = await verifyInboundOwnerClaim(
    identityService,
    state,
    fromPeerId,
    msg,
    isLocalActing(),
    ops.emitEvent,
    {
      currentRoomId: state.roomId,
      nowMs: ops.nowFn(),
      maxAgeMs: verifier?.getChallengeTtlMs() ?? DEFAULT_OWNER_CHALLENGE_TTL_MS,
      usedProofNonces: verifier?.getUsedProofNonces(),
    },
  );
  if (!ownerCheck.allowed || !state.active || msg.authorityEpoch < state.authorityEpoch) return;

  if ((state.mutationFrozen || state.status === 'electing') && fromPeerId !== state.actingHostPeerId && !ownerCheck.verifiedOwnerClaim &&
      !isKnownVerifiedRoomPeer(state, fromPeerId, msg.claimedByPublicId)) return;
  const now = ops.nowFn();
  const localActingNow = isLocalActing();
  const isLocalOriginalOwner =
    state.originalHostPublicId !== null && state.selfPublicId === state.originalHostPublicId;
  const localCandidate = currentAuthorityCandidate(state, ops.callbacks);
  const remoteMemberCount =
    typeof msg.memberCount === 'number' && Number.isSafeInteger(msg.memberCount) && msg.memberCount >= 0
      ? msg.memberCount
      : msg.checkpoint?.members?.filter((m) => m.isOnline).length ?? 0;
  const remoteMetaRevision =
    typeof msg.metaRevision === 'number' && Number.isSafeInteger(msg.metaRevision) && msg.metaRevision >= 0
      ? msg.metaRevision
      : msg.checkpoint?.metaRevision ?? msg.checkpoint?.roomMeta?.revision ?? 0;
  const remoteCandidate = {
    peerId: fromPeerId,
    publicPlayerId: msg.claimedByPublicId ?? '',
    isVerifiedOriginalOwner:
      ownerCheck.verifiedOwnerClaim || (state.originalHostPeerId !== null && fromPeerId === state.originalHostPeerId),
    authorityEpoch: msg.authorityEpoch,
    memberCount: remoteMemberCount,
    metaRevision: remoteMetaRevision,
    status: msg.status,
    unreachableCount: remoteUnreachable.length,
  };

  // Split-Brain Original-Owner Healing: if we are the live original owner and another acting host
  // sends a host_claim at >= our epoch, initiate cryptographic owner-return instead of stepping down!
  if (
    localActingNow &&
    isLocalOriginalOwner &&
    fromPeerId !== state.selfPeerId &&
    msg.originalHostPublicId === state.selfPublicId &&
    !ownerCheck.verifiedOwnerClaim
  ) {
    if (
      state.ownerReturnRequestedToPeerId !== fromPeerId ||
      now - (state.ownerReturnRequestedAtMs ?? 0) >= OWNER_RETURN_RETRY_INTERVAL_MS
    ) {
      ops.requestOwnerReturn(fromPeerId);
    }
    return;
  }

  if (localActingNow && fromPeerId !== state.selfPeerId) {
    // Healthy local acting host can NEVER be dethroned by an unauthenticated rogue host_claim,
    // EXCEPT when resolving a healed split-brain with a verified original owner OR a previously
    // verified room member using ONE consistent deterministic total order!
    if (!ownerCheck.verifiedOwnerClaim) {
      const isKnownVerifiedPeer = isKnownVerifiedRoomPeer(state, fromPeerId, msg.claimedByPublicId);
      if (!isKnownVerifiedPeer) {
        return;
      }
      if (compareAuthorityPreference(remoteCandidate, localCandidate) >= 0) {
        if (msg.authorityEpoch > state.authorityEpoch) {
          state.authorityEpoch = msg.authorityEpoch + 1;
          state.lastTransitionAtMs = now;
        }
        reassertCurrentAuthority(state, fromPeerId, ops);
        return;
      }
      // Remote verified host strictly outranks us -> notify our followers before stepping down!
      broadcastHostStepDown(
        state,
        fromPeerId,
        msg.claimedByPublicId ?? '',
        msg.authorityEpoch,
        msg.reason || `Split-brain resolved in favor of ${msg.claimedByPublicId || fromPeerId} (epoch ${msg.authorityEpoch}).`,
        ops,
      );
    }
  } else if (msg.authorityEpoch > state.authorityEpoch && fromPeerId !== state.actingHostPeerId) {
    // Non-acting peers must reject unauthenticated higher-epoch claims while the current acting host
    // heartbeat is still fresh and no election is underway (unless this is a cryptographically verified owner return).
    const isCurrentHostHealthy =
      state.actingHostPeerId !== null && !state.mutationFrozen &&
      state.status !== 'electing' &&
      now - state.lastHostHeartbeatMs < ops.hostTimeoutMs;
    if (isCurrentHostHealthy && !ownerCheck.verifiedOwnerClaim && !msg.certificate) {
      return;
    }
  } else if (
    msg.authorityEpoch === state.authorityEpoch &&
    state.actingHostPeerId !== null &&
    state.actingHostPeerId !== fromPeerId
  ) {
    const cmp = compareAuthorityPreference(remoteCandidate, localCandidate);
    if (cmp >= 0) {
      return;
    }
  }

  const hostOrEpochChanged =
    msg.authorityEpoch > state.authorityEpoch ||
    (state.actingHostPeerId !== null && state.actingHostPeerId !== fromPeerId);
  if (!hostOrEpochChanged && msg.checkpoint && msg.checkpoint.seq <= state.checkpointSeq) return;
  Object.assign(state, {
    authorityEpoch: msg.authorityEpoch, actingHostPeerId: fromPeerId, actingHostPublicId: msg.claimedByPublicId,
    status: msg.status, unreachablePeerIds: [...remoteUnreachable], lastHostHeartbeatMs: now, mutationFrozen: false,
    lastTransitionAtMs: now, pendingElectionExpectedWinner: null, ownerReturnRequestedToPeerId: null,
  });
  if (!state.originalHostPublicId && msg.originalHostPublicId) state.originalHostPublicId = msg.originalHostPublicId;
  if (
    state.originalHostPublicId &&
    msg.claimedByPublicId === state.originalHostPublicId &&
    ownerCheck.verifiedOwnerClaim
  ) {
    state.originalHostPeerId = fromPeerId;
  }
  state.excludedElectionPeerIds.clear();
  state.departedPeerIds.clear();

  // Notify authority change BEFORE applying the new host's checkpoint so any host-switch
  // revision rebase runs BEFORE committing the new authority's exact (metaRevision, arenaEpoch).
  ops.callbacks.onAuthorityChanged?.(snapshotFromState(state), isLocalActing());

  if (msg.checkpoint) {
    recordKnownVerifiedMembers(state, msg.checkpoint.members);
    if (
      typeof msg.checkpoint.roomId === 'string' &&
      msg.checkpoint.roomId.trim().length > 0 &&
      (!state.roomId || state.roomId === `room_${state.roomCode}`) &&
      (!state.roomCode || msg.checkpoint.roomCode === state.roomCode)
    ) {
      state.roomId = msg.checkpoint.roomId.trim();
    }
    state.checkpointSeq = hostOrEpochChanged ? msg.checkpoint.seq : Math.max(state.checkpointSeq, msg.checkpoint.seq);
    state.latestCheckpoint = cloneCheckpoint(msg.checkpoint);
    ops.callbacks.applyCheckpointState(cloneCheckpoint(msg.checkpoint));
  } else if (hostOrEpochChanged) {
    state.checkpointSeq = 0;
  }

  if (!hostOrEpochChanged) return;
  const eventKind =
    msg.status === 'degraded-partial-mesh' ? 'degraded-partial-mesh'
      : msg.ownerProof && ownerCheck.verifiedOwnerClaim ? 'owner-return-completed' : 'host-migrated';
  ops.emitEvent(eventKind, msg.reason || `Acting host switched to ${msg.claimedByPublicId || fromPeerId} (epoch ${msg.authorityEpoch})`);
}

/**
 * Cryptographic challenge-response verifier and handover state machine for original-host return
 * (`owner_return_hello` -> `owner_return_challenge` -> `owner_return_proof` -> `host_handover_snapshot`).
 */
export class OwnerReturnVerifier {
  private readonly pendingChallenges = new Map<string, PendingOwnerReturnChallenge>();
  private readonly usedProofNonces = new Map<string, number>();
  private reclaim?: {
    peerId: string;
    nonce: string;
    deputyId?: string;
    response?: SignedIdentityResponse;
    epoch?: number;
    retryDirectAtMs?: number;
  };
  private handover?: { message: HostHandoverSnapshotMessage; expiresAtMs: number };

  constructor(
    private readonly identityService: IdentityService,
    private readonly challengeTtlMs: number,
    private readonly nowFn: () => number,
  ) {}

  getChallengeTtlMs(): number {
    return this.challengeTtlMs;
  }

  getUsedProofNonces(): Map<string, number> {
    return this.usedProofNonces;
  }

  clear(): void {
    this.handover = undefined;
    this.reclaim = undefined;
    this.pendingChallenges.clear();
    this.usedProofNonces.clear();
  }

  deletePeer(peerId: string): void {
    if (this.handover?.message.targetOwnerPeerId === peerId) this.handover = undefined;
    if (this.reclaim?.peerId === peerId) this.reclaim = undefined;
    this.pendingChallenges.delete(peerId);
  }

  // Opening a direct channel invalidates in-flight relay frames from that peer.
  // Retry only the existing signed transfer, never a newer room snapshot.
  onDirectPromotion(state: MigrationRuntimeState, peerId: string, ops: OwnerReturnOps): void {
    const now = this.nowFn();
    if (this.reclaim?.peerId === peerId) this.reclaim.retryDirectAtMs = now + OWNER_RETURN_RETRY_INTERVAL_MS;
    this.expireHandover(state, now);
    const pending = this.handover;
    if (!pending || pending.message.targetOwnerPeerId !== peerId) return;
    this.handover = undefined;
    ops.sendControl(3, pending.message, peerId);
  }

  private expireHandover(state: MigrationRuntimeState, now: number): void {
    if (!this.handover) return;
    const { message, expiresAtMs } = this.handover;
    if (now >= expiresAtMs || state.actingHostPeerId !== message.targetOwnerPeerId ||
        state.authorityEpoch !== message.authorityEpoch || state.roomId !== message.checkpoint.roomId ||
        state.checkpointSeq !== message.checkpoint.seq || state.lastHostHeartbeatMs > message.checkpoint.capturedAtMs) {
      this.handover = undefined;
    }
  }

  takeDirectRetry(state: MigrationRuntimeState, now: number): string | undefined {
    this.expireHandover(state, now);
    // Let a signed response already in flight finish before replacing its nonce.
    const claim = this.reclaim;
    if (claim?.retryDirectAtMs === undefined || now < claim.retryDirectAtMs) return;
    claim.retryDirectAtMs = undefined;
    if (state.actingHostPeerId === state.selfPeerId && state.ownerReturnRequestedToPeerId === claim.peerId) {
      return claim.peerId;
    }
  }

  requestReturn(state: MigrationRuntimeState, ops: OwnerReturnOps, actingHostPeerId?: string): boolean {
    const isSplitBrainOwnerReclaim =
      state.actingHostPeerId === state.selfPeerId &&
      state.originalHostPublicId !== null &&
      state.originalHostPublicId === state.selfPublicId &&
      Boolean(actingHostPeerId && actingHostPeerId !== state.selfPeerId);
    if (!state.active || (state.actingHostPeerId === state.selfPeerId && !isSplitBrainOwnerReclaim)) return false;
    const identity = ops.callbacks.getLocalIdentity();
    const targetPeer = actingHostPeerId ?? state.actingHostPeerId;
    if (!identity || !targetPeer || targetPeer === state.selfPeerId) return false;

    const now = this.nowFn();
    state.ownerReturnRequestedToPeerId = targetPeer;
    state.ownerReturnRequestedAtMs = now;
    this.reclaim = isSplitBrainOwnerReclaim ? { peerId: targetPeer, nonce: bytesToHex(getRandomBytes(32)) } : undefined;
    ops.sendControl(
      3,
      {
        type: 'owner_return_hello',
        peerId: state.selfPeerId,
        publicPlayerId: identity.publicPlayerId,
        displayName: identity.displayName,
        requestedAtMs: now,
        reclaim: this.reclaim && { authorityEpoch: state.authorityEpoch, nonce: this.reclaim.nonce },
      },
      targetPeer,
    );
    return true;
  }

  async handleHello(
    state: MigrationRuntimeState,
    fromPeerId: string,
    msg: OwnerReturnHelloMessage,
    ops: OwnerReturnOps,
  ): Promise<void> {
    if (!state.active || state.actingHostPeerId !== state.selfPeerId) return;
    if (!fromPeerId || fromPeerId === state.selfPeerId || (msg.peerId && msg.peerId !== fromPeerId)) return;

    const now = this.nowFn();
    for (const [k, pending] of this.pendingChallenges.entries()) {
      if (now > pending.expiresAtMs) this.pendingChallenges.delete(k);
    }

    if (!state.originalHostPublicId || msg.publicPlayerId !== state.originalHostPublicId) {
      ops.emitEvent(
        'owner-return-rejected',
        `Rejected owner return request from ${fromPeerId}: publicPlayerId does not match original host.`,
      );
      ops.sendControl(
        3,
        { type: 'owner_return_rejected', reason: 'PUBLIC_ID_MISMATCH', authorityEpoch: state.authorityEpoch },
        fromPeerId,
      );
      return;
    }

    if (!this.pendingChallenges.has(fromPeerId) && this.pendingChallenges.size >= MAX_PENDING_OWNER_CHALLENGES) {
      const oldestKey = this.pendingChallenges.keys().next().value;
      if (oldestKey) this.pendingChallenges.delete(oldestKey);
    }

    const safeRoom = sanitizeRoomNonceSegment(state.roomId);
    if (msg.reclaim && (!isValidEpoch(msg.reclaim.authorityEpoch) || !HEX_64_RE.test(msg.reclaim.nonce))) return;
    const challengeEpoch = Math.max(state.authorityEpoch, msg.reclaim?.authorityEpoch ?? 0);
    if (!Number.isSafeInteger(challengeEpoch + 1)) return;
    const challenge: IdentityChallenge = {
      roomId: safeRoom,
      nonce: `${safeRoom}:owner-return:${challengeEpoch}:${sanitizeNonceSegment(fromPeerId)}:${now}:${bytesToHex(getRandomBytes(32))}`,
      issuedAtMs: now,
    };

    this.pendingChallenges.set(fromPeerId, {
      peerId: fromPeerId,
      claimedPublicId: msg.publicPlayerId,
      challenge,
      authorityEpoch: state.authorityEpoch,
      challengeEpoch,
      expiresAtMs: now + this.challengeTtlMs,
    });

    let actingHostProof: SignedIdentityResponse | undefined;
    if (msg.reclaim) {
      const local = ops.callbacks.getLocalIdentity();
      if (!local || local.publicPlayerId !== state.selfPublicId) return;
      actingHostProof = await this.identityService.signChallenge(local, {
        roomId: safeRoom, issuedAtMs: now,
        nonce: deputyChallenge(safeRoom, state.selfPeerId, challengeEpoch, msg.reclaim.nonce),
      });
      if (!state.active || this.pendingChallenges.get(fromPeerId)?.challenge !== challenge) return;
    }
    ops.sendControl(
      3,
      { type: 'owner_return_challenge', challenge, authorityEpoch: challengeEpoch, fromActingHostPeerId: state.selfPeerId, actingHostProof },
      fromPeerId,
    );
  }

  async handleChallenge(
    state: MigrationRuntimeState,
    fromPeerId: string,
    msg: OwnerReturnChallengeMessage,
    ops: OwnerReturnOps,
  ): Promise<void> {
    const isActing = state.active && state.actingHostPeerId === state.selfPeerId;
    const isOrig = state.active && state.originalHostPublicId !== null && state.originalHostPublicId === state.selfPublicId;
    const isSplitBrainReclaim = isActing && isOrig && fromPeerId === state.ownerReturnRequestedToPeerId;
    if ((isActing && !isSplitBrainReclaim) || !isOrig || !msg.challenge || typeof msg.challenge.nonce !== 'string') return;
    if (fromPeerId !== state.actingHostPeerId && fromPeerId !== state.ownerReturnRequestedToPeerId) return;

    const parts = msg.challenge.nonce.split(':');
    if (parts.length !== 6 || parts[1] !== 'owner-return' || parts[3] !== sanitizeNonceSegment(state.selfPeerId)) return;
    if (msg.fromActingHostPeerId !== fromPeerId || msg.challenge.roomId !== parts[0] ||
        !isValidEpoch(msg.authorityEpoch) || parts[2] !== String(msg.authorityEpoch)) return;
    if (!HEX_64_RE.test(parts[5])) return;
    if (parts[0] !== sanitizeRoomNonceSegment(state.roomId)) return;

    const identity = ops.callbacks.getLocalIdentity();
    if (!identity) return;

    const reclaim = this.reclaim;
    if (isSplitBrainReclaim) {
      const proof = msg.actingHostProof;
      if (!reclaim || reclaim.peerId !== fromPeerId || !proof || msg.authorityEpoch < state.authorityEpoch) return;
      const expected = deputyChallenge(state.roomId, fromPeerId, msg.authorityEpoch, reclaim.nonce);
      if (!await this.identityService.verifyChallengeSignature(proof, expected)) return;
      const known = state.knownVerifiedPeers?.get(fromPeerId);
      if (this.reclaim !== reclaim || (known && known !== proof.proof.publicPlayerId)) return;
      reclaim.deputyId = proof.proof.publicPlayerId;
    }
    const response = await this.identityService.signChallenge(identity, msg.challenge);
    const stillActing = state.active && state.actingHostPeerId === state.selfPeerId;
    const stillSplitBrainReclaim = stillActing && fromPeerId === state.ownerReturnRequestedToPeerId;
    if (
      !state.active ||
      (stillActing && (!stillSplitBrainReclaim || !reclaim || this.reclaim !== reclaim)) ||
      state.originalHostPublicId !== state.selfPublicId
    ) {
      return;
    }
    if (reclaim) {
      reclaim.response = response;
      reclaim.epoch = msg.authorityEpoch + 1;
    }
    ops.sendControl(3, { type: 'owner_return_proof', response, authorityEpoch: msg.authorityEpoch }, fromPeerId);
  }

  async handleProofAndHandover(
    state: MigrationRuntimeState,
    fromPeerId: string,
    msg: OwnerReturnProofMessage,
    ops: OwnerReturnOps,
  ): Promise<void> {
    if (!state.active || state.actingHostPeerId !== state.selfPeerId) return;

    const pending = this.pendingChallenges.get(fromPeerId);
    this.pendingChallenges.delete(fromPeerId);
    const reject = (reason: string) => {
      if (!state.active || state.actingHostPeerId !== state.selfPeerId) return;
      ops.emitEvent('owner-return-rejected', `Rejected owner return proof from ${fromPeerId}: ${reason}`);
      ops.sendControl(3, { type: 'owner_return_rejected', reason, authorityEpoch: state.authorityEpoch }, fromPeerId);
    };

    if (!pending) return reject('NO_PENDING_CHALLENGE');
    if (this.nowFn() > pending.expiresAtMs) return reject('CHALLENGE_EXPIRED');
    if (!isValidEpoch(msg.authorityEpoch) || msg.authorityEpoch !== pending.challengeEpoch || pending.authorityEpoch !== state.authorityEpoch) {
      return reject('AUTHORITY_EPOCH_MISMATCH');
    }
    if (!state.originalHostPublicId) return reject('MISSING_ORIGINAL_HOST_ID');
    if (msg.response?.proof?.publicPlayerId !== state.originalHostPublicId) return reject('OWNER_PUBLIC_ID_MISMATCH');

    const expectedEpoch = pending.authorityEpoch;
    const expectedOriginalHostPublicId = state.originalHostPublicId;
    const isStillAuthoritative = (): boolean =>
      state.active &&
      state.actingHostPeerId === state.selfPeerId &&
      state.authorityEpoch === expectedEpoch &&
      ops.isAuthorityWritable?.() !== false &&
      state.originalHostPublicId === expectedOriginalHostPublicId;

    let verifyRes;
    try {
      verifyRes = await this.identityService.verifyChallengeSignatureDetailed(msg.response, pending.challenge.nonce);
    } catch {
      return reject('VERIFICATION_ERROR');
    }
    if (!isStillAuthoritative()) return;
    if (!verifyRes.valid) return reject(verifyRes.reason ?? 'INVALID_SIGNATURE');

    let derivedPublicId = '';
    try {
      const pubBytes = base64UrlToBytes(msg.response.proof.publicKeyB64);
      derivedPublicId = await derivePublicPlayerId(pubBytes);
    } catch {
      return reject('INVALID_PUBLIC_KEY');
    }
    if (!isStillAuthoritative()) return;
    if (this.nowFn() > pending.expiresAtMs) return reject('CHALLENGE_EXPIRED');
    if (derivedPublicId !== expectedOriginalHostPublicId) return reject('DERIVED_PUBLIC_ID_MISMATCH');

    const now = this.nowFn();
    this.usedProofNonces.set(pending.challenge.nonce, now);
    const prevStatusBeforeReturn = state.status;
    state.status = 'returning-to-owner';
    state.mutationFrozen = true;
    state.lastTransitionAtMs = now;
    ops.emitEvent(
      'owner-return-started',
      `Verified original host (${state.originalHostPublicId}) on peer ${fromPeerId}; transferring authoritative state.`,
    );

    const nextEpoch = pending.challengeEpoch + 1;
    state.checkpointSeq += 1;
    const handoverCheckpoint = buildCheckpointSnapshot(state, nextEpoch, now, ops.callbacks.captureCheckpointState());
    handoverCheckpoint.members = rewriteMembersForAuthority({
      members: handoverCheckpoint.members,
      originalHostPublicId: state.originalHostPublicId,
      selfPeerId: state.selfPeerId,
      localHasEngine: ops.callbacks.getLocalHasEngine(),
      newActingHostPeerId: fromPeerId,
      newActingHostPublicId: state.originalHostPublicId,
      newActingHostDisplayName: msg.response.proof.displayName,
    });
    // An owner proof may finish before ordinary room admission. Apply the
    // same seat checks before publishing the first handover checkpoint.
    ops.callbacks.restoreInterruptedSeats?.(handoverCheckpoint.members);
    if (handoverCheckpoint.electorate) {
      const roster = handoverCheckpoint.electorate;
      handoverCheckpoint.electorate = replaceVoter(roster, state.originalHostPublicId, fromPeerId);
    }
    state.latestCheckpoint = cloneCheckpoint(handoverCheckpoint);

    Object.assign(state, {
      authorityEpoch: nextEpoch,
      actingHostPeerId: fromPeerId,
      actingHostPublicId: state.originalHostPublicId,
      originalHostPeerId: fromPeerId,
      status: 'normal',
      unreachablePeerIds: [],
      lastHostHeartbeatMs: now,
      lastTransitionAtMs: now,
      mutationFrozen: false,
    });

    const message: HostHandoverSnapshotMessage = {
      type: 'host_handover_snapshot', transferKind: 'owner-return', authorityEpoch: nextEpoch,
      targetOwnerPeerId: fromPeerId, targetOwnerPublicId: state.originalHostPublicId,
      fromActingHostPeerId: state.selfPeerId, fromStatus: prevStatusBeforeReturn,
      checkpoint: handoverCheckpoint, ownerProof: msg.response,
    };
    this.handover = { message, expiresAtMs: pending.expiresAtMs };
    ops.sendControl(3, message, fromPeerId);
    ops.callbacks.onAuthorityChanged?.(snapshotFromState(state), false);
    ops.callbacks.applyCheckpointState(cloneCheckpoint(handoverCheckpoint));
    ops.emitEvent('owner-return-completed', `Verified owner resumed authority at epoch ${nextEpoch}.`);
  }

  handleHandoverSnapshot(
    state: MigrationRuntimeState,
    fromPeerId: string,
    msg: HostHandoverSnapshotMessage,
    ops: OwnerReturnOps,
  ): void {
    const identity = ops.callbacks.getLocalIdentity();
    if (!identity || !isValidEpoch(msg.authorityEpoch) || !isValidCheckpointShape(msg.checkpoint)) return;
    if (fromPeerId !== state.actingHostPeerId && fromPeerId !== state.ownerReturnRequestedToPeerId) return;
    if (!fromPeerId || msg.fromActingHostPeerId !== fromPeerId || msg.targetOwnerPeerId !== state.selfPeerId) return;
    if (
      msg.ownerProof?.proof?.publicPlayerId !== identity.publicPlayerId ||
      msg.targetOwnerPublicId !== identity.publicPlayerId ||
      state.originalHostPublicId !== identity.publicPlayerId
    ) return;
    if (msg.checkpoint.roomCode !== state.roomCode || msg.checkpoint.authorityEpoch !== msg.authorityEpoch) return;
    if (msg.checkpoint.roomId !== state.roomId) return;
    if (msg.authorityEpoch <= state.authorityEpoch && state.authorityEpoch > 0) return;

    const now = this.nowFn();
    const wasLocalActingHost = state.actingHostPeerId === state.selfPeerId;
    if (wasLocalActingHost) {
      // A pending host-to-host transport is not yet a member. Bind its snapshot to
      // both signatures and the exact instance before adding any peer to the roster.
      const claim = this.reclaim;
      if (!claim?.response || !claim.deputyId || claim.peerId !== fromPeerId || claim.epoch !== msg.authorityEpoch ||
          msg.ownerProof.nonce !== claim.response.nonce || msg.ownerProof.signatureB64 !== claim.response.signatureB64 ||
          msg.checkpoint.originalHostPublicId !== state.selfPublicId ||
          !msg.checkpoint.members.some((m) => m?.peerId === fromPeerId && m.isVerifiedIdentity && m.isOnline &&
            m.publicPlayerId === claim.deputyId)) return;
    }
    this.reclaim = undefined;
    let restored = cloneCheckpoint(msg.checkpoint);

    if (wasLocalActingHost) {
      // Split-brain partition heal where the Original Owner stayed live in its own partition:
      // deterministically reconcile state quality (so an offline 1-node degraded guest can NEVER
      // roll back a healthy room!) and union live connected members across BOTH healed halves.
      const localLiveCheckpoint = buildCheckpointSnapshot(
        state,
        state.authorityEpoch,
        now,
        ops.callbacks.captureCheckpointState(),
      );
      recordKnownVerifiedMembers(state, localLiveCheckpoint.members);
      const connectedPeers = new Set<string>(
        ops.callbacks.getConnectedPeerIds
          ? ops.callbacks.getConnectedPeerIds()
          : Object.keys(ops.callbacks.getDirectReachablePeers()),
      );
      connectedPeers.add(fromPeerId);
      // The deputy added a provisional seat for this owner when handing over. It
      // is not another voter and must not overwrite the owner's live seat.
      restored.members = restored.members.filter((m) =>
        m.peerId !== state.selfPeerId && m.publicPlayerId !== state.selfPublicId);
      for (const member of restored.members) {
        // The rest of the authenticated partition may still be negotiating its
        // individual links to us. Preserve its verified members and their seats.
        if (member.isOnline && member.isVerifiedIdentity) connectedPeers.add(member.peerId);
      }
      restored = reconcileSplitBrainCheckpoints({
        localCheckpoint: localLiveCheckpoint,
        localExpired: ops.isAuthorityWritable?.() === false,
        localStatus: state.status,
        incomingCheckpoint: restored,
        incomingStatus: msg.fromStatus,
        targetEpoch: msg.authorityEpoch,
        selfPeerId: state.selfPeerId,
        selfPublicId: identity.publicPlayerId,
        selfDisplayName: identity.displayName,
        localHasEngine: ops.callbacks.getLocalHasEngine(),
        connectedPeerIds: connectedPeers,
        knownVerifiedPeers: state.knownVerifiedPeers,
      });
    } else {
      restored.authorityEpoch = msg.authorityEpoch;
      restored.originalHostPublicId = identity.publicPlayerId;
      restored.members = rewriteMembersForAuthority({
        members: restored.members,
        originalHostPublicId: identity.publicPlayerId,
        selfPeerId: state.selfPeerId,
        localHasEngine: ops.callbacks.getLocalHasEngine(),
        newActingHostPeerId: state.selfPeerId,
        newActingHostPublicId: identity.publicPlayerId,
        newActingHostDisplayName: identity.displayName,
      });
    }

    // A recovered owner must renew against the serving deputy's actual electorate.
    // Never replace those votes with the isolated client's potentially stale roster.
    restored.electorate = msg.checkpoint.electorate;
    Object.assign(state, {
      originalHostPublicId: identity.publicPlayerId,
      originalHostPeerId: state.selfPeerId,
      actingHostPeerId: state.selfPeerId,
      actingHostPublicId: identity.publicPlayerId,
      authorityEpoch: msg.authorityEpoch,
      status: 'normal',
      mutationFrozen: false,
      unreachablePeerIds: [],
      lastHostHeartbeatMs: now,
      lastTransitionAtMs: now,
      ownerReturnRequestedToPeerId: null,
      ownerReturnRequestedAtMs: 0,
      pendingElectionExpectedWinner: null,
      checkpointSeq: Math.max(state.checkpointSeq, restored.seq) + 1,
    });
    state.excludedElectionPeerIds.clear();
    state.departedPeerIds.clear();
    restored.seq = state.checkpointSeq;
    recordKnownVerifiedMembers(state, restored.members);
    state.latestCheckpoint = cloneCheckpoint(restored);

    ops.callbacks.applyCheckpointState(cloneCheckpoint(restored));

    const reason = `Original host ${identity.displayName} (${identity.publicPlayerId}) reclaimed authority from ${fromPeerId} at epoch ${msg.authorityEpoch}.`;
    ops.emitEvent('owner-return-completed', reason);
    ops.sendControl(3, {
      type: 'host_claim',
      transferKind: 'owner-return',
      claimedByPeerId: state.selfPeerId,
      claimedByPublicId: identity.publicPlayerId,
      originalHostPublicId: identity.publicPlayerId,
      authorityEpoch: state.authorityEpoch,
      status: 'normal',
      unreachablePeerIds: [],
      memberCount: restored.members.filter((m) => m.isOnline).length,
      metaRevision: restored.metaRevision ?? restored.roomMeta?.revision ?? 0,
      checkpoint: restored,
      reason,
      sentAtMs: now,
      ...(msg.ownerProof ? { ownerProof: msg.ownerProof } : {}),
    });
    ops.broadcastHeartbeat();
    ops.callbacks.onAuthorityChanged?.(snapshotFromState(state), true);
  }
}

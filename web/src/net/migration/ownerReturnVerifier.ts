import type {
  DataChannelIndex,
  HostMigrationEvent,
  IdentityChallenge,
  SignedIdentityResponse,
} from '@/contracts';
import { base64UrlToBytes, bytesToHex, getRandomBytes } from '@/identity/cryptoPrimitives';
import { IdentityService, derivePublicPlayerId } from '@/identity/IdentityService';
import {
  MAX_PENDING_OWNER_CHALLENGES,
  buildCheckpointSnapshot,
  cloneCheckpoint,
  isValidEpoch,
  rewriteMembersForAuthority,
  sanitizeNonceSegment,
  snapshotFromState,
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
  compareAuthorityPreference,
  currentAuthorityCandidate,
  reassertCurrentAuthority,
  type AuthorityOps,
} from './hostElection';

export interface PendingOwnerReturnChallenge {
  peerId: string;
  claimedPublicId: string;
  challenge: IdentityChallenge;
  authorityEpoch: number;
  expiresAtMs: number;
}

export interface OwnerReturnOps {
  callbacks: HostMigrationControllerCallbacks;
  sendControl: (channel: DataChannelIndex, msg: MigrationControlMessage, targetPeerId?: string) => void;
  emitEvent: (kind: HostMigrationEvent['kind'], message: string) => void;
  broadcastHeartbeat: (targetPeerId?: string) => void;
}

/**
 * Verifies a forwarded `ownerProof` carried on an incoming `host_claim` so non-acting peers
 * independently authenticate original-host return against forged claims.
 */
export async function verifyClaimOwnerProof(
  identityService: IdentityService,
  originalHostPublicId: string | null,
  claimedPeerId: string,
  claimEpoch: number,
  ownerProof: SignedIdentityResponse | undefined,
): Promise<boolean> {
  if (!ownerProof || !originalHostPublicId) return false;
  if (ownerProof.proof?.publicPlayerId !== originalHostPublicId) return false;
  const nonce = ownerProof.nonce;
  if (typeof nonce !== 'string' || !nonce.includes(':owner-return:')) return false;
  if (!nonce.includes(`:${sanitizeNonceSegment(claimedPeerId)}:`)) return false;

  const parts = nonce.split(':');
  const markerIdx = parts.indexOf('owner-return');
  if (markerIdx < 0 || markerIdx + 1 >= parts.length) return false;
  const nonceEpoch = Number(parts[markerIdx + 1]);
  if (!Number.isSafeInteger(nonceEpoch) || nonceEpoch < 1 || nonceEpoch >= claimEpoch) return false;

  try {
    const verifyRes = await identityService.verifyChallengeSignatureDetailed(ownerProof, nonce);
    if (!verifyRes.valid) return false;
    const derived = await derivePublicPlayerId(base64UrlToBytes(ownerProof.proof.publicKeyB64));
    return derived === originalHostPublicId;
  } catch {
    return false;
  }
}

/**
 * Guards inbound `host_claim` messages asserting `originalHostPublicId` against forged claims.
 * Returns `{ allowed, verifiedOwnerClaim }`.
 */
export async function verifyInboundOwnerClaim(
  identityService: IdentityService,
  state: MigrationRuntimeState,
  fromPeerId: string,
  msg: HostClaimMessage,
  isLocalActingHost: boolean,
  emitEvent: (kind: HostMigrationEvent['kind'], message: string) => void,
): Promise<{ allowed: boolean; verifiedOwnerClaim: boolean }> {
  if (
    state.originalHostPublicId === null ||
    msg.claimedByPublicId !== state.originalHostPublicId ||
    fromPeerId === state.originalHostPeerId
  ) {
    return { allowed: true, verifiedOwnerClaim: false };
  }
  if (isLocalActingHost) {
    emitEvent('owner-return-rejected', `Rejected unverified host_claim claiming original host from ${fromPeerId}.`);
    return { allowed: false, verifiedOwnerClaim: false };
  }
  if (msg.status === 'normal' || state.status !== 'electing' || msg.ownerProof !== undefined) {
    const valid = await verifyClaimOwnerProof(
      identityService,
      state.originalHostPublicId,
      fromPeerId,
      msg.authorityEpoch,
      msg.ownerProof,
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
  return { allowed: true, verifiedOwnerClaim: false };
}

export async function applyInboundHostClaim(
  identityService: IdentityService,
  state: MigrationRuntimeState,
  fromPeerId: string,
  msg: HostClaimMessage,
  ops: AuthorityOps,
): Promise<void> {
  if (!fromPeerId || !isValidEpoch(msg.authorityEpoch) || (msg.claimedByPeerId && msg.claimedByPeerId !== fromPeerId)) return;
  if (msg.authorityEpoch < state.authorityEpoch) return;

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
  );
  if (!ownerCheck.allowed || !state.active || msg.authorityEpoch < state.authorityEpoch) return;

  if (msg.authorityEpoch === state.authorityEpoch && state.actingHostPeerId !== null && state.actingHostPeerId !== fromPeerId) {
    const cmp = compareAuthorityPreference(
      {
        peerId: fromPeerId,
        publicPlayerId: msg.claimedByPublicId ?? '',
        isVerifiedOriginalOwner:
          ownerCheck.verifiedOwnerClaim || (state.originalHostPeerId !== null && fromPeerId === state.originalHostPeerId),
        status: msg.status,
        unreachableCount: remoteUnreachable.length,
      },
      currentAuthorityCandidate(state),
    );
    if (cmp >= 0) {
      if (isLocalActing()) reassertCurrentAuthority(state, fromPeerId, ops);
      return;
    }
  }

  const now = ops.nowFn();
  const epochAdvanced = msg.authorityEpoch > state.authorityEpoch;
  Object.assign(state, {
    authorityEpoch: msg.authorityEpoch, actingHostPeerId: fromPeerId, actingHostPublicId: msg.claimedByPublicId,
    status: msg.status, unreachablePeerIds: [...remoteUnreachable], lastHostHeartbeatMs: now,
    lastTransitionAtMs: now, pendingElectionExpectedWinner: null, ownerReturnRequestedToPeerId: null,
  });
  if (!state.originalHostPublicId && msg.originalHostPublicId) state.originalHostPublicId = msg.originalHostPublicId;
  if (
    state.originalHostPublicId && msg.claimedByPublicId === state.originalHostPublicId &&
    (ownerCheck.verifiedOwnerClaim || state.originalHostPeerId === null || state.originalHostPeerId === fromPeerId)
  ) {
    state.originalHostPeerId = fromPeerId;
  }
  state.excludedElectionPeerIds.clear();
  state.departedPeerIds.clear();

  if (msg.checkpoint) {
    state.checkpointSeq = epochAdvanced ? msg.checkpoint.seq : Math.max(state.checkpointSeq, msg.checkpoint.seq);
    state.latestCheckpoint = cloneCheckpoint(msg.checkpoint);
    ops.callbacks.applyCheckpointState(cloneCheckpoint(msg.checkpoint));
  }

  const eventKind =
    msg.status === 'degraded-partial-mesh' ? 'degraded-partial-mesh'
      : msg.claimedByPublicId === state.originalHostPublicId ? 'owner-return-completed' : 'host-migrated';
  ops.emitEvent(eventKind, msg.reason || `Acting host switched to ${msg.claimedByPublicId || fromPeerId} (epoch ${msg.authorityEpoch})`);
  ops.callbacks.onAuthorityChanged?.(snapshotFromState(state), isLocalActing());
}

/**
 * Cryptographic challenge-response verifier and handover state machine for original-host return
 * (`owner_return_hello` -> `owner_return_challenge` -> `owner_return_proof` -> `host_handover_snapshot`).
 */
export class OwnerReturnVerifier {
  private readonly pendingChallenges = new Map<string, PendingOwnerReturnChallenge>();

  constructor(
    private readonly identityService: IdentityService,
    private readonly challengeTtlMs: number,
    private readonly nowFn: () => number,
  ) {}

  clear(): void {
    this.pendingChallenges.clear();
  }

  deletePeer(peerId: string): void {
    this.pendingChallenges.delete(peerId);
  }

  requestReturn(state: MigrationRuntimeState, ops: OwnerReturnOps, actingHostPeerId?: string): boolean {
    if (!state.active || state.actingHostPeerId === state.selfPeerId) return false;
    const identity = ops.callbacks.getLocalIdentity();
    const targetPeer = actingHostPeerId ?? state.actingHostPeerId;
    if (!identity || !targetPeer) return false;

    state.ownerReturnRequestedToPeerId = targetPeer;
    ops.sendControl(
      3,
      {
        type: 'owner_return_hello',
        peerId: state.selfPeerId,
        publicPlayerId: identity.publicPlayerId,
        displayName: identity.displayName,
        requestedAtMs: this.nowFn(),
      },
      targetPeer,
    );
    return true;
  }

  handleHello(
    state: MigrationRuntimeState,
    fromPeerId: string,
    msg: OwnerReturnHelloMessage,
    ops: OwnerReturnOps,
  ): void {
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

    const safeRoom = state.roomId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || 'room';
    const challenge: IdentityChallenge = {
      roomId: safeRoom,
      nonce: `${safeRoom}:owner-return:${state.authorityEpoch}:${sanitizeNonceSegment(fromPeerId)}:${bytesToHex(getRandomBytes(32))}`,
      issuedAtMs: now,
    };

    this.pendingChallenges.set(fromPeerId, {
      peerId: fromPeerId,
      claimedPublicId: msg.publicPlayerId,
      challenge,
      authorityEpoch: state.authorityEpoch,
      expiresAtMs: now + this.challengeTtlMs,
    });

    ops.sendControl(
      3,
      { type: 'owner_return_challenge', challenge, authorityEpoch: state.authorityEpoch, fromActingHostPeerId: state.selfPeerId },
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
    if (isActing || !isOrig || !msg.challenge || typeof msg.challenge.nonce !== 'string') return;
    if (fromPeerId !== state.actingHostPeerId && fromPeerId !== state.ownerReturnRequestedToPeerId) return;

    const expectedPeerSeg = `:${sanitizeNonceSegment(state.selfPeerId)}:`;
    if (!msg.challenge.nonce.includes(':owner-return:') || !msg.challenge.nonce.includes(expectedPeerSeg)) return;
    const identity = ops.callbacks.getLocalIdentity();
    if (!identity) return;

    const response = await this.identityService.signChallenge(identity, msg.challenge);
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
      ops.emitEvent('owner-return-rejected', `Rejected owner return proof from ${fromPeerId}: ${reason}`);
      ops.sendControl(3, { type: 'owner_return_rejected', reason, authorityEpoch: state.authorityEpoch }, fromPeerId);
    };

    if (!pending) return reject('NO_PENDING_CHALLENGE');
    if (this.nowFn() > pending.expiresAtMs) return reject('CHALLENGE_EXPIRED');
    if (!isValidEpoch(msg.authorityEpoch) || msg.authorityEpoch !== state.authorityEpoch || pending.authorityEpoch !== state.authorityEpoch) {
      return reject('AUTHORITY_EPOCH_MISMATCH');
    }
    if (!state.originalHostPublicId) return reject('MISSING_ORIGINAL_HOST_ID');
    if (msg.response?.proof?.publicPlayerId !== state.originalHostPublicId) return reject('OWNER_PUBLIC_ID_MISMATCH');

    let verifyRes: { valid: boolean; reason?: string };
    try {
      verifyRes = await this.identityService.verifyChallengeSignatureDetailed(msg.response, pending.challenge.nonce);
    } catch {
      return reject('VERIFICATION_ERROR');
    }
    if (!verifyRes.valid) return reject(verifyRes.reason ?? 'INVALID_SIGNATURE');

    let derivedPublicId = '';
    try {
      derivedPublicId = await derivePublicPlayerId(base64UrlToBytes(msg.response.proof.publicKeyB64));
    } catch {
      return reject('INVALID_PUBLIC_KEY');
    }
    if (derivedPublicId !== state.originalHostPublicId) return reject('DERIVED_PUBLIC_ID_MISMATCH');

    const now = this.nowFn();
    state.status = 'returning-to-owner';
    state.mutationFrozen = true;
    state.lastTransitionAtMs = now;
    ops.emitEvent(
      'owner-return-started',
      `Verified original host (${state.originalHostPublicId}) on peer ${fromPeerId}; transferring authoritative state.`,
    );

    const nextEpoch = state.authorityEpoch + 1;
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

    ops.sendControl(
      3,
      {
        type: 'host_handover_snapshot',
        authorityEpoch: nextEpoch,
        targetOwnerPeerId: fromPeerId,
        targetOwnerPublicId: state.originalHostPublicId,
        fromActingHostPeerId: state.selfPeerId,
        checkpoint: handoverCheckpoint,
        ownerProof: msg.response,
      },
      fromPeerId,
    );
    ops.callbacks.applyCheckpointState(cloneCheckpoint(handoverCheckpoint));
    ops.callbacks.onAuthorityChanged?.(snapshotFromState(state), false);
  }

  handleHandoverSnapshot(
    state: MigrationRuntimeState,
    fromPeerId: string,
    msg: HostHandoverSnapshotMessage,
    ops: OwnerReturnOps,
  ): void {
    const identity = ops.callbacks.getLocalIdentity();
    if (!identity || !isValidEpoch(msg.authorityEpoch) || !msg.checkpoint) return;
    if (state.actingHostPeerId !== null && fromPeerId !== state.actingHostPeerId) return;
    if (msg.targetOwnerPublicId !== identity.publicPlayerId) return;
    if (msg.authorityEpoch <= state.authorityEpoch && state.authorityEpoch > 0) return;

    const now = this.nowFn();
    const restored = cloneCheckpoint(msg.checkpoint);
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

    Object.assign(state, {
      originalHostPublicId: identity.publicPlayerId,
      originalHostPeerId: state.selfPeerId,
      actingHostPeerId: state.selfPeerId,
      actingHostPublicId: identity.publicPlayerId,
      authorityEpoch: msg.authorityEpoch,
      status: 'normal',
      unreachablePeerIds: [],
      lastHostHeartbeatMs: now,
      lastTransitionAtMs: now,
      ownerReturnRequestedToPeerId: null,
      pendingElectionExpectedWinner: null,
      checkpointSeq: Math.max(state.checkpointSeq, restored.seq) + 1,
    });
    state.excludedElectionPeerIds.clear();
    state.departedPeerIds.clear();
    restored.seq = state.checkpointSeq;
    state.latestCheckpoint = cloneCheckpoint(restored);

    ops.callbacks.applyCheckpointState(cloneCheckpoint(restored));

    const reason = `Original host ${identity.displayName} (${identity.publicPlayerId}) reclaimed authority from ${fromPeerId} at epoch ${msg.authorityEpoch}.`;
    ops.emitEvent('owner-return-completed', reason);
    ops.sendControl(3, {
      type: 'host_claim',
      claimedByPeerId: state.selfPeerId,
      claimedByPublicId: identity.publicPlayerId,
      originalHostPublicId: identity.publicPlayerId,
      authorityEpoch: state.authorityEpoch,
      status: 'normal',
      unreachablePeerIds: [],
      checkpoint: restored,
      reason,
      sentAtMs: now,
      ...(msg.ownerProof ? { ownerProof: msg.ownerProof } : {}),
    });
    ops.broadcastHeartbeat();
    ops.callbacks.onAuthorityChanged?.(snapshotFromState(state), true);
  }
}

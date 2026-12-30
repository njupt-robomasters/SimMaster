import type { DataChannelIndex, HostMigrationEvent, HostMigrationStatus, RoomMemberView } from '@/contracts';
import {
  MAX_GOSSIP_PEERS,
  buildCheckpointSnapshot,
  cloneCheckpoint,
  compareStringsLex,
  isValidEpoch,
  recordKnownVerifiedMembers,
  rewriteMembersForAuthority,
  sanitizeReachablePeers,
  snapshotFromState,
  type HostClaimMessage,
  type HostHeartbeatMessage,
  type HostMigrationControllerCallbacks,
  type HostStepDownMessage,
  type MeshReachabilityMessage,
  type MigrationControlMessage,
  type MigrationRuntimeState,
} from './migrationFrames';

const UNKNOWN_RTT_PENALTY_MS = 9999;
export const OWNER_RETURN_RETRY_INTERVAL_MS = 2500;

export interface AuthorityTieBreakCandidate {
  peerId: string;
  publicPlayerId: string;
  isVerifiedOriginalOwner: boolean;
  authorityEpoch?: number;
  memberCount?: number;
  metaRevision?: number;
  status: HostMigrationStatus;
  unreachableCount: number;
}

export interface ElectionCandidateInput {
  peerId: string;
  publicPlayerId: string;
  hasLocalEngine: boolean;
  /** Optional member role (`0 = player`, `1 = spectator`); defaults to `0` (player) when omitted. */
  role?: number;
  /** Optional room cryptographic verification status; defaults to `true` when omitted. */
  isVerified?: boolean;
  reachablePeers: Record<string, number>;
}

export interface HostElectionInput {
  candidates: readonly ElectionCandidateInput[];
  /** Last verified online roster, before transport failures removed local candidates. */
  totalOnline?: number;
  localPeerId?: string;
  originalHostPublicId?: string | null;
  requireLocalEngine?: boolean;
  gossipReportedPeerIds?: ReadonlySet<string>;
}

export interface CandidateScoreSummary {
  peerId: string;
  publicPlayerId: string;
  hasLocalEngine: boolean;
  isSpectator: boolean;
  coveredCount: number;
  totalCandidates: number;
  isFullMesh: boolean;
  maxRttMs: number;
  avgRttMs: number;
  unreachablePeerIds: string[];
}

export interface HostElectionResult {
  winner: CandidateScoreSummary | null;
  status: 'migrated' | 'degraded-partial-mesh';
  unreachablePeerIds: string[];
  rankings: CandidateScoreSummary[];
}

export interface StoredGossipRecord {
  msg: MeshReachabilityMessage;
  receivedAtMs: number;
}

export interface AuthorityOps {
  isAuthorityWritable?: () => boolean;
  callbacks: HostMigrationControllerCallbacks;
  nowFn: () => number;
  hostTimeoutMs: number;
  sendControl: (channel: DataChannelIndex, msg: MigrationControlMessage, targetPeerId?: string) => void;
  emitEvent: (kind: HostMigrationEvent['kind'], message: string, previousHostPeerId?: string) => void;
  broadcastHeartbeat: (targetPeerId?: string) => void;
  requestOwnerReturn: (actingHostPeerId?: string) => boolean;
}

/**
 * Deterministic total order for split-brain conflict resolution (negative => `a` wins):
 * verified original owner > healthy/fewer unreachable > higher `(authorityEpoch, memberCount, metaRevision)` > lex `publicPlayerId`/`peerId`.
 */
export function compareAuthorityPreference(a: AuthorityTieBreakCandidate, b: AuthorityTieBreakCandidate): number {
  if (a.isVerifiedOriginalOwner !== b.isVerifiedOriginalOwner) return a.isVerifiedOriginalOwner ? -1 : 1;
  const aDeg = a.status === 'degraded-partial-mesh';
  const bDeg = b.status === 'degraded-partial-mesh';
  if (aDeg !== bDeg) return aDeg ? 1 : -1;
  if (a.unreachableCount !== b.unreachableCount) return a.unreachableCount - b.unreachableCount;
  const aEpoch = typeof a.authorityEpoch === 'number' && Number.isFinite(a.authorityEpoch) ? a.authorityEpoch : 0;
  const bEpoch = typeof b.authorityEpoch === 'number' && Number.isFinite(b.authorityEpoch) ? b.authorityEpoch : 0;
  if (aEpoch !== bEpoch) return bEpoch - aEpoch;
  const aMembers = typeof a.memberCount === 'number' && Number.isFinite(a.memberCount) ? a.memberCount : 0;
  const bMembers = typeof b.memberCount === 'number' && Number.isFinite(b.memberCount) ? b.memberCount : 0;
  if (aMembers !== bMembers) return bMembers - aMembers;
  const aMetaRev = typeof a.metaRevision === 'number' && Number.isFinite(a.metaRevision) ? a.metaRevision : 0;
  const bMetaRev = typeof b.metaRevision === 'number' && Number.isFinite(b.metaRevision) ? b.metaRevision : 0;
  if (aMetaRev !== bMetaRev) return bMetaRev - aMetaRev;
  const aHasPub = a.publicPlayerId.length > 0;
  const bHasPub = b.publicPlayerId.length > 0;
  if (aHasPub !== bHasPub) return aHasPub ? -1 : 1;
  const pubCmp = compareStringsLex(a.publicPlayerId, b.publicPlayerId);
  return pubCmp !== 0 ? pubCmp : compareStringsLex(a.peerId, b.peerId);
}

/**
 * Returns true ONLY if `peerId` itself is a verified member in the current checkpoint OR
 * was previously cryptographically verified in this room (with matching `publicPlayerId` if supplied).
 * Never trusts an unverified unknown `peerId` merely claiming a public `publicPlayerId` string.
 */
export function isKnownVerifiedRoomPeer(
  state: MigrationRuntimeState,
  peerId: string,
  publicPlayerId?: string,
): boolean {
  if (!peerId) return false;
  if (state.knownVerifiedPeers) {
    const knownPub = state.knownVerifiedPeers.get(peerId);
    if (knownPub && (!publicPlayerId || knownPub === publicPlayerId)) {
      return true;
    }
  }
  return Boolean(
    state.latestCheckpoint?.members?.some(
      (m) =>
        m.isVerifiedIdentity &&
        m.peerId === peerId &&
        (!publicPlayerId || !m.publicPlayerId || m.publicPlayerId === publicPlayerId),
    ),
  );
}

/**
 * Emits an authoritative `host_step_down` notice from a stepping-down host to its followers so they
 * converge onto the winning host in 1 RTT without waiting for the 8-second heartbeat watchdog.
 */
export function broadcastHostStepDown(
  state: MigrationRuntimeState,
  newHostPeerId: string,
  newHostPublicId: string,
  authorityEpoch: number,
  reason: string,
  ops: AuthorityOps,
): void {
  const msg: HostStepDownMessage = {
    type: 'host_step_down',
    fromPeerId: state.selfPeerId,
    newHostPeerId,
    newHostPublicId,
    authorityEpoch,
    reason,
    sentAtMs: ops.nowFn(),
  };
  ops.sendControl(3, msg);
}

export function applyInboundHostStepDown(
  state: MigrationRuntimeState,
  fromPeerId: string,
  msg: HostStepDownMessage,
  ops: AuthorityOps,
): void {
  if (!state.active || !fromPeerId) return;
  if (state.actingHostPeerId === state.selfPeerId) return;
  if (state.actingHostPeerId === null || fromPeerId !== state.actingHostPeerId) return;
  if (msg.fromPeerId && msg.fromPeerId !== fromPeerId) return;
  if (!isValidEpoch(msg.authorityEpoch) || msg.authorityEpoch < state.authorityEpoch) return;
  if (!msg.newHostPeerId || msg.newHostPeerId === state.selfPeerId) return;

  const now = ops.nowFn();
  Object.assign(state, {
    authorityEpoch: msg.authorityEpoch,
    actingHostPeerId: msg.newHostPeerId,
    actingHostPublicId: msg.newHostPublicId || null,
    status: 'migrated',
    mutationFrozen: false,
    unreachablePeerIds: [],
    checkpointSeq: 0,
    lastHostHeartbeatMs: now,
    lastTransitionAtMs: now,
    pendingElectionExpectedWinner: null,
  });
  ops.emitEvent(
    'host-migrated',
    msg.reason || `Previous acting host stepped down; following ${msg.newHostPublicId || msg.newHostPeerId} (epoch ${msg.authorityEpoch}).`,
  );
  ops.callbacks.onAuthorityChanged?.(snapshotFromState(state), false);
  ops.callbacks.onStateDriftDetected?.(0, 0);
}

/** Owner preference only breaks candidate ties. It never substitutes for a vote. */
export function coversRoomQuorum(covered: number, electorate: number): boolean {
  return electorate > 0 && covered * 2 > electorate;
}

/** Pure, 100% deterministic full-mesh / degraded partial-mesh host election over candidate set `V`. */
export function electNextHost(input: HostElectionInput): HostElectionResult {
  const uniqueMap = new Map<string, ElectionCandidateInput>();
  for (const cand of input.candidates) {
    if (cand.peerId && cand.isVerified !== false) uniqueMap.set(cand.peerId, cand);
  }
  const candidates = Array.from(uniqueMap.values());
  if (candidates.length === 0) {
    return { winner: null, status: 'degraded-partial-mesh', unreachablePeerIds: [], rankings: [] };
  }

  const total = candidates.length;
  const electorate = Math.max(total, input.totalOnline ?? total);
  const owner = candidates.find(c => c.publicPlayerId === input.originalHostPublicId);
  const entries = candidates.map((c) => {
    let coveredCount = 1, maxRttMs = 0, rttSum = 0, rttCount = 0;
    const unreachablePeerIds: string[] = [];
    for (const p of candidates) {
      if (p.peerId === c.peerId) continue;
      const link = isLinkReachable(c, p, input.gossipReportedPeerIds);
      if (link.reachable) {
        coveredCount++;
        if (link.rttMs > maxRttMs) maxRttMs = link.rttMs;
        rttSum += link.rttMs;
        rttCount++;
      } else {
        unreachablePeerIds.push(p.peerId);
      }
    }
    unreachablePeerIds.sort(compareStringsLex);
    const summary: CandidateScoreSummary = {
      peerId: c.peerId, publicPlayerId: c.publicPlayerId, hasLocalEngine: c.hasLocalEngine,
      isSpectator: typeof c.role === 'number' && c.role !== 0,
      coveredCount, totalCandidates: total, isFullMesh: coveredCount === total,
      maxRttMs, avgRttMs: rttCount > 0 ? rttSum / rttCount : 0, unreachablePeerIds,
    };
    return summary;
  });

  const requireEngine = Boolean(input.requireLocalEngine);
  entries.sort((a, b) => {
    if (a.coveredCount !== b.coveredCount) return b.coveredCount - a.coveredCount;
    if (requireEngine && a.hasLocalEngine !== b.hasLocalEngine) return a.hasLocalEngine ? -1 : 1;
    if (owner && (a.peerId === owner.peerId || b.peerId === owner.peerId)) return a.peerId === owner.peerId ? -1 : 1;
    // Combat players (`role === 0`) are strictly prioritized over spectators (`role !== 0`).
    if (a.isSpectator !== b.isSpectator) return a.isSpectator ? 1 : -1;
    if (Math.abs(a.maxRttMs - b.maxRttMs) > 1e-6) return a.maxRttMs - b.maxRttMs;
    if (Math.abs(a.avgRttMs - b.avgRttMs) > 1e-6) return a.avgRttMs - b.avgRttMs;
    const aHasPub = a.publicPlayerId.length > 0;
    const bHasPub = b.publicPlayerId.length > 0;
    if (aHasPub !== bHasPub) return aHasPub ? -1 : 1;
    const pubCmp = compareStringsLex(a.publicPlayerId, b.publicPlayerId);
    return pubCmp !== 0 ? pubCmp : compareStringsLex(a.peerId, b.peerId);
  });

  // Losing links (including the old host) cannot shrink the denominator. A stale report
  // from an inaccessible majority is never evidence that this partition may host.
  const local = entries.find(c => c.peerId === input.localPeerId);
  const winner = entries.find(c => {
    if (input.localPeerId && (!local || c.unreachablePeerIds.includes(input.localPeerId))) return false;
    if (c.coveredCount === 1) return electorate === 1 && c.peerId === owner?.peerId;
    return coversRoomQuorum(c.coveredCount, electorate);
  });
  if (!winner) {
    return { winner: null, status: 'degraded-partial-mesh', unreachablePeerIds: local?.unreachablePeerIds ?? [], rankings: entries };
  }
  return {
    winner,
    status: winner.isFullMesh ? 'migrated' : 'degraded-partial-mesh',
    unreachablePeerIds: [...winner.unreachablePeerIds],
    rankings: entries,
  };
}

export function ingestMeshReachability(params: {
  fromPeerId: string;
  msg: MeshReachabilityMessage;
  selfPeerId: string;
  actingHostPeerId: string | null;
  isLocalActingHost: boolean;
  nowMs: number;
  gossipByPeerId: Map<string, StoredGossipRecord>;
  directReachablePeers: Record<string, number>;
}): Array<{ targetPeerId: string; message: MeshReachabilityMessage }> {
  const { fromPeerId, msg, selfPeerId, actingHostPeerId, gossipByPeerId, nowMs } = params;
  if (!fromPeerId) return [];

  const isAuthorizedHostRelay =
    typeof msg.relayedBy === 'string' &&
    msg.relayedBy === fromPeerId &&
    fromPeerId === actingHostPeerId &&
    typeof msg.peerId === 'string' &&
    msg.peerId.length > 0 &&
    msg.peerId !== fromPeerId;

  if (!isAuthorizedHostRelay && msg.peerId && msg.peerId !== fromPeerId) return [];
  const peerId = isAuthorizedHostRelay ? msg.peerId : fromPeerId;
  if (peerId === selfPeerId) return [];

  const sentAtMs = typeof msg.sentAtMs === 'number' && Number.isFinite(msg.sentAtMs) ? msg.sentAtMs : nowMs;
  const existing = gossipByPeerId.get(peerId);
  if (isAuthorizedHostRelay && existing && existing.msg.sentAtMs >= sentAtMs) return [];

  if (!existing && gossipByPeerId.size >= MAX_GOSSIP_PEERS) {
    let oldestKey: string | null = null;
    let oldestTs = Number.POSITIVE_INFINITY;
    for (const [k, v] of gossipByPeerId.entries()) {
      if (v.receivedAtMs < oldestTs) { oldestTs = v.receivedAtMs; oldestKey = k; }
    }
    if (oldestKey) gossipByPeerId.delete(oldestKey);
  }

  const sanitizedReachable = sanitizeReachablePeers(msg.reachablePeers);
  const normalizedMsg: MeshReachabilityMessage = {
    type: 'mesh_reachability',
    peerId,
    publicPlayerId: typeof msg.publicPlayerId === 'string' ? msg.publicPlayerId : '',
    hasLocalEngine: Boolean(msg.hasLocalEngine),
    ...(typeof msg.role === 'number' && Number.isInteger(msg.role) ? { role: msg.role } : {}),
    reachablePeers: sanitizedReachable,
    lastWorldSeq: typeof msg.lastWorldSeq === 'number' && Number.isFinite(msg.lastWorldSeq) ? msg.lastWorldSeq : 0,
    authorityEpoch: isValidEpoch(msg.authorityEpoch) ? msg.authorityEpoch : 0,
    sentAtMs,
  };
  gossipByPeerId.set(peerId, { msg: normalizedMsg, receivedAtMs: nowMs });

  const relays: Array<{ targetPeerId: string; message: MeshReachabilityMessage }> = [];
  if (params.isLocalActingHost && !isAuthorizedHostRelay) {
    for (const targetPeerId of Object.keys(params.directReachablePeers)) {
      if (targetPeerId === peerId || targetPeerId === selfPeerId) continue;
      if (!Object.prototype.hasOwnProperty.call(sanitizedReachable, targetPeerId)) {
        relays.push({ targetPeerId, message: { ...normalizedMsg, relayedBy: selfPeerId } });
      }
    }
  }
  return relays;
}

export function buildElectionCandidates(params: {
  state: MigrationRuntimeState;
  localHasEngine: boolean;
  directReachablePeers: Record<string, number>;
  gossipByPeerId: Map<string, StoredGossipRecord>;
  knownMembers: readonly RoomMemberView[];
  nowMs: number;
  gossipMaxAgeMs: number;
}): { candidates: ElectionCandidateInput[]; gossipReportedPeerIds: Set<string> } {
  const { state, gossipByPeerId } = params;
  const candidateMap = new Map<string, ElectionCandidateInput>();
  const gossipReportedPeerIds = new Set<string>();
  const isExcluded = (peerId: string): boolean =>
    !peerId || (peerId === state.actingHostPeerId && peerId !== state.selfPeerId) || state.excludedElectionPeerIds.has(peerId);

  const filterReachable = (map: Record<string, number>, ownerId: string): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const [id, rtt] of Object.entries(map)) {
      if (!isExcluded(id) && id !== ownerId) out[id] = rtt;
    }
    return out;
  };

  const memberByPeer = new Map<string, RoomMemberView>();
  for (const m of params.knownMembers) {
    if (m.peerId) memberByPeer.set(m.peerId, m);
  }

  const isCandidateVerified = (peerId: string, publicPlayerId: string, member?: RoomMemberView): boolean => {
    if (member) return Boolean(member.isVerifiedIdentity && member.isOnline &&
      (!publicPlayerId || member.publicPlayerId === publicPlayerId));
    if (
      peerId === state.selfPeerId &&
      state.originalHostPublicId !== null &&
      state.selfPublicId === state.originalHostPublicId
    ) {
      return true;
    }
    return false;
  };

  const filteredSelf = filterReachable(params.directReachablePeers, state.selfPeerId);
  const selfMember = memberByPeer.get(state.selfPeerId);
  candidateMap.set(state.selfPeerId, {
    peerId: state.selfPeerId,
    publicPlayerId: state.selfPublicId,
    hasLocalEngine: params.localHasEngine,
    role: selfMember?.role ?? 0,
    isVerified: isCandidateVerified(state.selfPeerId, state.selfPublicId, selfMember),
    reachablePeers: filteredSelf,
  });
  gossipReportedPeerIds.add(state.selfPeerId);

  for (const [peerId, rec] of gossipByPeerId.entries()) {
    if (params.nowMs - rec.receivedAtMs > params.gossipMaxAgeMs) {
      gossipByPeerId.delete(peerId);
      continue;
    }
    if (isExcluded(peerId) || peerId === state.selfPeerId) continue;
    const knownMember = memberByPeer.get(peerId);
    const pubId = knownMember?.publicPlayerId || rec.msg.publicPlayerId || '';
    candidateMap.set(peerId, {
      peerId,
      publicPlayerId: pubId,
      hasLocalEngine: rec.msg.hasLocalEngine,
      role: knownMember?.role ?? rec.msg.role ?? 0,
      isVerified: isCandidateVerified(peerId, pubId, knownMember),
      reachablePeers: filterReachable(rec.msg.reachablePeers, peerId),
    });
    gossipReportedPeerIds.add(peerId);
  }

  const discoveredPeerIds = new Set<string>(Object.keys(filteredSelf));
  for (const cand of candidateMap.values()) {
    for (const peerId of Object.keys(cand.reachablePeers)) discoveredPeerIds.add(peerId);
  }
  for (const m of params.knownMembers) {
    if (m.isOnline && m.peerId && !isExcluded(m.peerId)) discoveredPeerIds.add(m.peerId);
  }

  for (const peerId of discoveredPeerIds) {
    if (isExcluded(peerId) || candidateMap.has(peerId)) continue;
    const member = memberByPeer.get(peerId);
    const pubId = member?.publicPlayerId ?? '';
    candidateMap.set(peerId, {
      peerId,
      publicPlayerId: pubId,
      hasLocalEngine: member?.hasLocalEngine ?? false,
      role: member?.role ?? 0,
      isVerified: isCandidateVerified(peerId, pubId, member),
      reachablePeers: {},
    });
  }

  return { candidates: Array.from(candidateMap.values()), gossipReportedPeerIds };
}

export function applyInboundHeartbeat(
  state: MigrationRuntimeState,
  fromPeerId: string,
  msg: HostHeartbeatMessage,
  ops: AuthorityOps,
): void {
  if (!fromPeerId || !isValidEpoch(msg.authorityEpoch) || (msg.hostPeerId && msg.hostPeerId !== fromPeerId)) return;

  const isLocalActing = () => state.active && state.actingHostPeerId === state.selfPeerId;
  const isLocalOriginalOwner =
    state.originalHostPublicId !== null && state.selfPublicId === state.originalHostPublicId;
  const now = ops.nowFn();
  const wasLocalActing = isLocalActing();

  // Split-Brain Original-Owner Healing:
  // If we ARE the live original owner and receive a heartbeat from another acting host in the same
  // room (even at an equal or higher epoch after a network partition), initiate cryptographic
  // `owner_return_hello` so the other acting host verifies our Ed25519 signature and hands over
  // atomically at `maxEpoch + 1` with zero oscillation and zero unauthenticated step-down!
  if (
    wasLocalActing &&
    isLocalOriginalOwner &&
    fromPeerId !== state.selfPeerId &&
    msg.originalHostPublicId === state.selfPublicId &&
    msg.hostPublicId !== state.selfPublicId
  ) {
    const canInitiate =
      state.ownerReturnRequestedToPeerId !== fromPeerId ||
      now - (state.ownerReturnRequestedAtMs ?? 0) >= OWNER_RETURN_RETRY_INTERVAL_MS;
    if (canInitiate) {
      ops.requestOwnerReturn(fromPeerId);
    }
    return;
  }

  if (msg.authorityEpoch < state.authorityEpoch) return;

  // A plain heartbeat can solicit resync. Once a roster is committed, a change
  // of authority requires the verified majority claim or an ordered handover.
  if (state.electorate && (fromPeerId !== state.actingHostPeerId ||
      (state.actingHostPublicId && msg.hostPublicId !== state.actingHostPublicId) ||
      msg.authorityEpoch !== state.authorityEpoch)) return;

  // An unauthenticated host_heartbeat claiming originalHostPublicId from an unverified peer
  // must NEVER hijack authority or update originalHostPeerId.
  // Allow only the initial room-attach heartbeat when no acting host has been established yet.
  const isInitialUnattached = state.actingHostPeerId === null && state.authorityEpoch === 0;
  if (
    !isInitialUnattached &&
    fromPeerId !== state.actingHostPeerId &&
    state.originalHostPublicId !== null &&
    msg.hostPublicId === state.originalHostPublicId &&
    fromPeerId !== state.originalHostPeerId
  ) {
    return;
  }

  if ((state.mutationFrozen || state.status === 'electing') && fromPeerId !== state.actingHostPeerId &&
      !isKnownVerifiedRoomPeer(state, fromPeerId, msg.hostPublicId)) return;
  const localCandidate = currentAuthorityCandidate(state, ops.callbacks);
  const remoteUnreachableCount =
    typeof msg.unreachableCount === 'number' && Number.isSafeInteger(msg.unreachableCount) && msg.unreachableCount >= 0
      ? msg.unreachableCount : msg.status === 'degraded-partial-mesh' ? 1 : 0;
  const remoteMemberCount =
    typeof msg.memberCount === 'number' && Number.isSafeInteger(msg.memberCount) && msg.memberCount >= 0
      ? msg.memberCount : 0;
  const remoteMetaRevision =
    typeof msg.metaRevision === 'number' && Number.isSafeInteger(msg.metaRevision) && msg.metaRevision >= 0
      ? msg.metaRevision : 0;
  const remoteCandidate: AuthorityTieBreakCandidate = {
    peerId: fromPeerId,
    publicPlayerId: msg.hostPublicId ?? '',
    isVerifiedOriginalOwner: state.originalHostPeerId !== null && fromPeerId === state.originalHostPeerId,
    authorityEpoch: msg.authorityEpoch,
    memberCount: remoteMemberCount,
    metaRevision: remoteMetaRevision,
    status: msg.status,
    unreachableCount: remoteUnreachableCount,
  };

  // Dual-host split-brain resolution when a local acting host receives a heartbeat from another host:
  // Only allow conflict resolution with a verified original owner OR a previously verified room member
  // (blocking unauthenticated third-party spoofing per SEC-2.2!), using ONE strict total order.
  if (wasLocalActing && fromPeerId !== state.selfPeerId) {
    const isKnownVerifiedPeer =
      remoteCandidate.isVerifiedOriginalOwner ||
      isKnownVerifiedRoomPeer(state, fromPeerId, msg.hostPublicId);
    if (!isKnownVerifiedPeer) {
      return;
    }
    const cmp = compareAuthorityPreference(remoteCandidate, localCandidate);
    if (cmp >= 0) {
      if (msg.authorityEpoch > state.authorityEpoch) {
        // Local host strictly outranks remote (e.g. healthy > degraded); advance epoch once so remote steps down cleanly.
        state.authorityEpoch = msg.authorityEpoch + 1;
        state.lastTransitionAtMs = now;
      }
      reassertCurrentAuthority(state, fromPeerId, ops);
      return;
    }
    // Remote host strictly wins the total order -> step down and notify followers in 1 RTT!
    const stepDownReason = `Split-brain resolved in favor of ${msg.hostPublicId || fromPeerId} (epoch ${msg.authorityEpoch}).`;
    broadcastHostStepDown(state, fromPeerId, msg.hostPublicId ?? '', msg.authorityEpoch, stepDownReason, ops);
    Object.assign(state, {
      authorityEpoch: msg.authorityEpoch,
      actingHostPeerId: fromPeerId,
      actingHostPublicId: msg.hostPublicId,
      status: msg.status,
      mutationFrozen: false,
      unreachablePeerIds: [],
      checkpointSeq: 0,
      lastHostHeartbeatMs: now,
      lastTransitionAtMs: now,
      pendingElectionExpectedWinner: null,
    });
    ops.emitEvent('host-migrated', stepDownReason);
    ops.callbacks.onAuthorityChanged?.(snapshotFromState(state), false);
    ops.callbacks.onStateDriftDetected?.(remoteMetaRevision, msg.seq);
    return;
  }

  // Non-acting peers must NOT abandon a healthy current acting host on an unauthenticated higher-epoch heartbeat.
  const isCurrentHostHealthy =
    state.actingHostPeerId !== null && !state.mutationFrozen &&
    state.status !== 'electing' &&
    now - state.lastHostHeartbeatMs < ops.hostTimeoutMs;
  if (
    !wasLocalActing &&
    state.actingHostPeerId !== null &&
    fromPeerId !== state.actingHostPeerId &&
    msg.authorityEpoch > state.authorityEpoch &&
    isCurrentHostHealthy
  ) {
    return;
  }

  let shouldAccept =
    msg.authorityEpoch > state.authorityEpoch || state.actingHostPeerId === null || state.actingHostPeerId === fromPeerId;

  if (!shouldAccept && msg.authorityEpoch === state.authorityEpoch && state.actingHostPeerId !== null) {
    const cmp = compareAuthorityPreference(remoteCandidate, localCandidate);
    if (cmp < 0) shouldAccept = true;
  }

  if (shouldAccept) {
    const epochOrHostChanged =
      msg.authorityEpoch > state.authorityEpoch ||
      (state.actingHostPeerId !== null && state.actingHostPeerId !== fromPeerId);
    state.authorityEpoch = msg.authorityEpoch;
    state.actingHostPeerId = fromPeerId;
    state.actingHostPublicId = msg.hostPublicId;
    if (epochOrHostChanged) {
      state.checkpointSeq = 0;
    }
    if (!state.originalHostPublicId && msg.originalHostPublicId) state.originalHostPublicId = msg.originalHostPublicId;
    // SECURITY (SEC-2): NEVER set state.originalHostPeerId from an unverified host_heartbeat.
    state.lastHostHeartbeatMs = now;
    // A heartbeat can request a snapshot, but never resumes a partitioned simulation.
    if (state.mutationFrozen) {
      ops.callbacks.onStateDriftDetected?.(remoteMetaRevision, msg.seq);
      return;
    }
    if ((state.status === 'electing' || isInitialUnattached || epochOrHostChanged) && fromPeerId !== state.selfPeerId) {
      state.status = msg.status;
      state.pendingElectionExpectedWinner = null;
      state.mutationFrozen = false;
      state.unreachablePeerIds = [];
      state.excludedElectionPeerIds.clear();
      state.departedPeerIds.clear();
    }
    if ((wasLocalActing || epochOrHostChanged) && !isLocalActing()) {
      ops.callbacks.onAuthorityChanged?.(snapshotFromState(state), false);
    }

    // Anti-entropy drift check: if authoritative host advertises newer metaRevision or checkpoint seq,
    // request an immediate ordered Ch3 state resync so packet loss heals within 1 RTT.
    if (!isLocalActing() && fromPeerId === state.actingHostPeerId) {
      const localMetaRev = ops.callbacks.getMetaRevision?.() ?? 0;
      if (
        (remoteMetaRevision > 0 && remoteMetaRevision > localMetaRev) ||
        (typeof msg.seq === 'number' && Number.isSafeInteger(msg.seq) && msg.seq > state.checkpointSeq)
      ) {
        ops.callbacks.onStateDriftDetected?.(remoteMetaRevision, msg.seq);
      }
    }
  }

  const isNowOriginalOwner =
    state.originalHostPublicId !== null && state.selfPublicId === state.originalHostPublicId;
  if (
    !isLocalActing() &&
    isNowOriginalOwner &&
    fromPeerId !== state.selfPeerId &&
    (state.ownerReturnRequestedToPeerId !== fromPeerId ||
      now - (state.ownerReturnRequestedAtMs ?? 0) >= OWNER_RETURN_RETRY_INTERVAL_MS)
  ) {
    ops.requestOwnerReturn(fromPeerId);
  }
}

export function assumeActingHostAuthority(
  state: MigrationRuntimeState,
  result: HostElectionResult,
  triggerReason: string,
  ops: AuthorityOps,
  nextEpoch: number,
): void {
  const now = ops.nowFn();
  const prevHost = state.actingHostPeerId;
  const unreachableSet = new Set<string>(result.unreachablePeerIds);
  for (const id of state.excludedElectionPeerIds) {
    if (id !== state.selfPeerId && id !== prevHost && !state.departedPeerIds.has(id)) {
      unreachableSet.add(id);
    }
  }
  const unreachable = Array.from(unreachableSet).sort(compareStringsLex);
  const isDegraded = result.status === 'degraded-partial-mesh' || unreachable.length > 0;

  Object.assign(state, {
    authorityEpoch: nextEpoch,
    actingHostPeerId: state.selfPeerId,
    actingHostPublicId: state.selfPublicId,
    status: isDegraded ? 'degraded-partial-mesh' : 'migrated',
    mutationFrozen: false,
    unreachablePeerIds: unreachable,
    lastHostHeartbeatMs: now,
    lastTransitionAtMs: now,
    pendingElectionExpectedWinner: null,
    checkpointSeq: state.checkpointSeq + 1,
  });
  state.excludedElectionPeerIds.clear();
  state.departedPeerIds.clear();

  const checkpoint = buildCheckpointSnapshot(state, nextEpoch, now, ops.callbacks.captureCheckpointState());
  recordKnownVerifiedMembers(state, checkpoint.members);
  const localIdentity = ops.callbacks.getLocalIdentity();
  checkpoint.members = rewriteMembersForAuthority({
    members: checkpoint.members,
    originalHostPublicId: state.originalHostPublicId,
    selfPeerId: state.selfPeerId,
    localHasEngine: ops.callbacks.getLocalHasEngine(),
    newActingHostPeerId: state.selfPeerId,
    newActingHostPublicId: state.selfPublicId,
    newActingHostDisplayName: localIdentity?.displayName,
  });
  if (prevHost && prevHost !== state.selfPeerId) {
    // The transport can remove the old holder before the election completes.
    // Preserve the last confirmed seat without keeping it occupied.
    const departed = checkpoint.members.find(m => m.peerId === prevHost && m.isVerifiedIdentity) ??
      state.latestCheckpoint?.members.find(m => m.peerId === prevHost && m.isVerifiedIdentity);
    if (departed?.isOnline && departed.role === 0 && departed.robotId > 0) ops.callbacks.onHostInterrupted?.(departed);
    checkpoint.members = checkpoint.members.filter((m) => m.peerId !== prevHost);
  }

  state.latestCheckpoint = cloneCheckpoint(checkpoint);
  ops.callbacks.applyCheckpointState(cloneCheckpoint(checkpoint));

  const hostLabel = localIdentity?.displayName || state.selfPublicId || state.selfPeerId;
  const msgText = isDegraded
    ? `Partial-mesh host migration: ${hostLabel} (${state.selfPeerId}) assumed authority (epoch ${nextEpoch}); unreachable peers may disconnect: [${unreachable.join(', ')}]. Trigger: ${triggerReason}`
    : `Full-mesh host migration: ${hostLabel} (${state.selfPeerId}) assumed authority (epoch ${nextEpoch}). Trigger: ${triggerReason}`;

  ops.emitEvent(isDegraded ? 'degraded-partial-mesh' : 'host-migrated', msgText);
  if (isDegraded && unreachable.length > 0) {
    ops.callbacks.onRequestIceRestart?.(unreachable);
    ops.emitEvent('ice-restart-requested', `Requested WebRTC ICE restart / TURN reconnect for unreachable peers: [${unreachable.join(', ')}].`);
  }

  const onlineMemberCount = checkpoint.members.filter((m) => m.isOnline).length;
  const metaRevision = ops.callbacks.getMetaRevision?.() ?? checkpoint.metaRevision ?? checkpoint.roomMeta?.revision ?? 0;
  const claim: HostClaimMessage = {
    type: 'host_claim', claimedByPeerId: state.selfPeerId, claimedByPublicId: state.selfPublicId,
    originalHostPublicId: state.originalHostPublicId ?? state.selfPublicId, authorityEpoch: nextEpoch,
    status: state.status, unreachablePeerIds: unreachable,
    memberCount: onlineMemberCount,
    metaRevision,
    checkpoint, reason: msgText, sentAtMs: now,
  };
  ops.sendControl(3, claim);
  ops.broadcastHeartbeat();
  ops.callbacks.onAuthorityChanged?.(snapshotFromState(state), true);
}

export function reassertCurrentAuthority(state: MigrationRuntimeState, targetPeerId: string, ops: AuthorityOps): void {
  if (!state.active || state.actingHostPeerId !== state.selfPeerId) return;
  const now = ops.nowFn();
  const cp = state.latestCheckpoint
    ? cloneCheckpoint(state.latestCheckpoint)
    : buildCheckpointSnapshot(state, state.authorityEpoch, now, ops.callbacks.captureCheckpointState());
  const memberCount = ops.callbacks.getMemberCount?.() ?? cp.members.filter((m) => m.isOnline).length;
  const metaRevision = ops.callbacks.getMetaRevision?.() ?? cp.metaRevision ?? cp.roomMeta?.revision ?? 0;
  ops.sendControl(
    3,
    {
      type: 'host_claim', claimedByPeerId: state.selfPeerId, claimedByPublicId: state.selfPublicId,
      originalHostPublicId: state.originalHostPublicId ?? state.selfPublicId, authorityEpoch: state.authorityEpoch,
      status: state.status, unreachablePeerIds: [...state.unreachablePeerIds],
      memberCount,
      metaRevision,
      checkpoint: cp,
      reason: `Split-brain resolved in favor of ${state.selfPublicId || state.selfPeerId} (epoch ${state.authorityEpoch})`,
      sentAtMs: now,
    },
    targetPeerId,
  );
  ops.broadcastHeartbeat(targetPeerId);
}

export function currentAuthorityCandidate(
  state: MigrationRuntimeState,
  callbacks?: Pick<HostMigrationControllerCallbacks, 'getMemberCount' | 'getMetaRevision'>,
): AuthorityTieBreakCandidate {
  const cpMembers = state.latestCheckpoint?.members?.filter((m) => m.isOnline).length ?? 0;
  const cpMetaRev = state.latestCheckpoint?.metaRevision ?? state.latestCheckpoint?.roomMeta?.revision ?? 0;
  return {
    peerId: state.actingHostPeerId ?? '',
    publicPlayerId: state.actingHostPublicId ?? '',
    isVerifiedOriginalOwner: state.originalHostPeerId !== null && state.actingHostPeerId === state.originalHostPeerId,
    authorityEpoch: state.authorityEpoch,
    memberCount: callbacks?.getMemberCount?.() ?? cpMembers,
    metaRevision: callbacks?.getMetaRevision?.() ?? cpMetaRev,
    status: state.status,
    unreachableCount: state.unreachablePeerIds.length,
  };
}

function isLinkReachable(
  c: ElectionCandidateInput,
  p: ElectionCandidateInput,
  gossipReported?: ReadonlySet<string>,
): { reachable: boolean; rttMs: number } {
  if (c.peerId === p.peerId) return { reachable: true, rttMs: 0 };
  const cMap = c.reachablePeers && typeof c.reachablePeers === 'object' ? c.reachablePeers : {};
  const pMap = p.reachablePeers && typeof p.reachablePeers === 'object' ? p.reachablePeers : {};
  const cHasP = Object.prototype.hasOwnProperty.call(cMap, p.peerId);
  const pHasC = Object.prototype.hasOwnProperty.call(pMap, c.peerId);
  const cRep = gossipReported ? gossipReported.has(c.peerId) : true;
  const pRep = gossipReported ? gossipReported.has(p.peerId) : true;
  const reachable = cRep && pRep ? cHasP && pHasC : cRep ? cHasP : pRep ? pHasC : false;
  if (!reachable) return { reachable: false, rttMs: Number.POSITIVE_INFINITY };

  const rttC = cMap[p.peerId];
  const rttP = pMap[c.peerId];
  const cValid = typeof rttC === 'number' && Number.isFinite(rttC) && rttC >= 0;
  const pValid = typeof rttP === 'number' && Number.isFinite(rttP) && rttP >= 0;
  const rttMs = cValid && pValid ? (rttC + rttP) / 2 : cValid ? rttC : pValid ? rttP : UNKNOWN_RTT_PENALTY_MS;
  return { reachable: true, rttMs };
}

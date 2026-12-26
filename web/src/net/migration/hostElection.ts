import type { DataChannelIndex, HostMigrationEvent, HostMigrationStatus, RoomMemberView } from '@/contracts';
import {
  MAX_GOSSIP_PEERS,
  buildCheckpointSnapshot,
  cloneCheckpoint,
  compareStringsLex,
  isValidEpoch,
  rewriteMembersForAuthority,
  sanitizeReachablePeers,
  snapshotFromState,
  type HostClaimMessage,
  type HostHeartbeatMessage,
  type HostMigrationControllerCallbacks,
  type MeshReachabilityMessage,
  type MigrationControlMessage,
  type MigrationRuntimeState,
} from './migrationFrames';

const UNKNOWN_RTT_PENALTY_MS = 9999;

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
  reachablePeers: Record<string, number>;
}

export interface HostElectionInput {
  candidates: readonly ElectionCandidateInput[];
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
  callbacks: HostMigrationControllerCallbacks;
  nowFn: () => number;
  hostTimeoutMs: number;
  sendControl: (channel: DataChannelIndex, msg: MigrationControlMessage, targetPeerId?: string) => void;
  emitEvent: (kind: HostMigrationEvent['kind'], message: string) => void;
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
  if (aEpoch > 0 && bEpoch > 0 && aEpoch !== bEpoch) return bEpoch - aEpoch;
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

/** Pure, 100% deterministic full-mesh / degraded partial-mesh host election over candidate set `V`. */
export function electNextHost(input: HostElectionInput): HostElectionResult {
  const uniqueMap = new Map<string, ElectionCandidateInput>();
  for (const cand of input.candidates) if (cand.peerId) uniqueMap.set(cand.peerId, cand);
  const candidates = Array.from(uniqueMap.values());
  if (candidates.length === 0) {
    return { winner: null, status: 'degraded-partial-mesh', unreachablePeerIds: [], rankings: [] };
  }

  const total = candidates.length;
  const summaries: CandidateScoreSummary[] = candidates.map((c) => {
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
    return {
      peerId: c.peerId, publicPlayerId: c.publicPlayerId, hasLocalEngine: c.hasLocalEngine,
      isSpectator: typeof c.role === 'number' && c.role !== 0,
      coveredCount, totalCandidates: total, isFullMesh: coveredCount === total,
      maxRttMs, avgRttMs: rttCount > 0 ? rttSum / rttCount : 0, unreachablePeerIds,
    };
  });

  const requireEngine = Boolean(input.requireLocalEngine);
  summaries.sort((a, b) => {
    if (a.coveredCount !== b.coveredCount) return b.coveredCount - a.coveredCount;
    if (requireEngine && a.hasLocalEngine !== b.hasLocalEngine) return a.hasLocalEngine ? -1 : 1;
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

  const winner = summaries[0];
  return {
    winner,
    status: winner.isFullMesh ? 'migrated' : 'degraded-partial-mesh',
    unreachablePeerIds: [...winner.unreachablePeerIds],
    rankings: summaries,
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

  const filteredSelf = filterReachable(params.directReachablePeers, state.selfPeerId);
  const selfMember = memberByPeer.get(state.selfPeerId);
  candidateMap.set(state.selfPeerId, {
    peerId: state.selfPeerId,
    publicPlayerId: state.selfPublicId,
    hasLocalEngine: params.localHasEngine,
    role: selfMember?.role ?? 0,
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
    candidateMap.set(peerId, {
      peerId,
      publicPlayerId: rec.msg.publicPlayerId || knownMember?.publicPlayerId || '',
      hasLocalEngine: rec.msg.hasLocalEngine,
      role: knownMember?.role ?? rec.msg.role ?? 0,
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
    candidateMap.set(peerId, {
      peerId,
      publicPlayerId: member?.publicPlayerId ?? '',
      hasLocalEngine: member?.hasLocalEngine ?? false,
      role: member?.role ?? 0,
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
  if (msg.authorityEpoch < state.authorityEpoch) return;

  const isLocalActing = () => state.active && state.actingHostPeerId === state.selfPeerId;
  const now = ops.nowFn();
  const wasLocalActing = isLocalActing();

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

  // Dual-host split-brain resolution when a local acting host receives a higher-epoch heartbeat:
  // Only allow step-down when the remote host is a verified original owner OR is a legitimate
  // majority/reconnected room member (strictly higher memberCount or local degraded partition),
  // blocking unauthenticated third-party spoofing (SEC-2.2).
  if (wasLocalActing && fromPeerId !== state.selfPeerId && msg.authorityEpoch > state.authorityEpoch) {
    const isKnownVerifiedPeer = Boolean(
      state.latestCheckpoint?.members?.some(
        (m) =>
          (m.peerId === fromPeerId || (msg.hostPublicId && m.publicPlayerId === msg.hostPublicId)) &&
          m.isVerifiedIdentity,
      ),
    );
    const localMembers = localCandidate.memberCount ?? 0;
    const isMajorityOrRecoveredPartition =
      remoteCandidate.isVerifiedOriginalOwner ||
      (isKnownVerifiedPeer &&
        (state.status === 'degraded-partial-mesh' ||
          remoteMemberCount > localMembers ||
          (remoteMemberCount > 0 && remoteMemberCount === localMembers && remoteMetaRevision > (localCandidate.metaRevision ?? 0))));
    if (!isMajorityOrRecoveredPartition) {
      return;
    }
    const cmp = compareAuthorityPreference(remoteCandidate, localCandidate);
    if (cmp >= 0) {
      reassertCurrentAuthority(state, fromPeerId, ops);
      return;
    }
  }

  // Non-acting peers must NOT abandon a healthy current acting host on an unauthenticated higher-epoch heartbeat.
  const isCurrentHostHealthy =
    state.actingHostPeerId !== null &&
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
    else if (isLocalActing()) { reassertCurrentAuthority(state, fromPeerId, ops); return; }
  }

  if (shouldAccept) {
    state.authorityEpoch = msg.authorityEpoch;
    state.actingHostPeerId = fromPeerId;
    state.actingHostPublicId = msg.hostPublicId;
    if (!state.originalHostPublicId && msg.originalHostPublicId) state.originalHostPublicId = msg.originalHostPublicId;
    // SECURITY (SEC-2): NEVER set state.originalHostPeerId from an unverified host_heartbeat.
    state.lastHostHeartbeatMs = now;
    if (state.status === 'electing' && fromPeerId !== state.selfPeerId) {
      state.status = msg.status;
      state.pendingElectionExpectedWinner = null;
    }
    if (wasLocalActing && !isLocalActing()) ops.callbacks.onAuthorityChanged?.(snapshotFromState(state), false);
  }

  if (
    !isLocalActing() && state.originalHostPublicId !== null &&
    state.selfPublicId === state.originalHostPublicId && fromPeerId !== state.selfPeerId &&
    state.ownerReturnRequestedToPeerId !== fromPeerId
  ) {
    ops.requestOwnerReturn(fromPeerId);
  }
}

export function assumeActingHostAuthority(
  state: MigrationRuntimeState,
  result: HostElectionResult,
  triggerReason: string,
  ops: AuthorityOps,
): void {
  const now = ops.nowFn();
  const prevHost = state.actingHostPeerId;
  const nextEpoch = state.authorityEpoch + 1;
  const directReachable = ops.callbacks.getDirectReachablePeers();
  const unreachableSet = new Set<string>(result.unreachablePeerIds);
  for (const id of state.excludedElectionPeerIds) {
    if (id !== state.selfPeerId && id !== prevHost && !state.departedPeerIds.has(id) && !Object.prototype.hasOwnProperty.call(directReachable, id)) {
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
    unreachablePeerIds: unreachable,
    lastHostHeartbeatMs: now,
    lastTransitionAtMs: now,
    pendingElectionExpectedWinner: null,
    checkpointSeq: state.checkpointSeq + 1,
  });
  state.excludedElectionPeerIds.clear();
  state.departedPeerIds.clear();

  const checkpoint = buildCheckpointSnapshot(state, nextEpoch, now, ops.callbacks.captureCheckpointState());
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

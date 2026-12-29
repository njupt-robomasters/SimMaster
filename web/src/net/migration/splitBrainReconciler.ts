import type { HostMigrationStatus, RoomMemberView } from '@/contracts';
import {
  cloneCheckpoint,
  compareStringsLex,
  rewriteMembersForAuthority,
  type AuthoritativeRoomCheckpoint,
} from './migrationFrames';

export interface PartitionStateQuality {
  status: HostMigrationStatus;
  verifiedOnlineMembers: number;
  arenaEpoch: number;
  metaRevision: number;
  matchTickSequence: number;
  isOriginalOwnerSide: boolean;
  tieBreakId: string;
}

/**
 * Deterministic total order comparing the state richness/validity of two healed split-brain
 * partitions (negative => `a` is preferred as the canonical room state):
 * 1. More verified online members strictly beats fewer (multi-player majority > lonely 1-node
 *    isolated partition, so a disconnected 1-node host can never wipe out a live multi-player match!)
 * 2. Healthy (`normal`/`migrated`) beats `degraded-partial-mesh` when member counts are equal
 * 3. Higher `(arenaEpoch, metaRevision, matchTickSequence)` beats lower
 * 4. Original owner partition wins exact ties, then lexicographic `tieBreakId`.
 */
export function comparePartitionStateQuality(
  a: PartitionStateQuality,
  b: PartitionStateQuality,
): number {
  if (a.verifiedOnlineMembers !== b.verifiedOnlineMembers) {
    return b.verifiedOnlineMembers - a.verifiedOnlineMembers;
  }
  const aDeg = a.status === 'degraded-partial-mesh';
  const bDeg = b.status === 'degraded-partial-mesh';
  if (aDeg !== bDeg) return aDeg ? 1 : -1;
  if (a.arenaEpoch !== b.arenaEpoch) return b.arenaEpoch - a.arenaEpoch;
  if (a.metaRevision !== b.metaRevision) return b.metaRevision - a.metaRevision;
  if (a.matchTickSequence !== b.matchTickSequence) return b.matchTickSequence - a.matchTickSequence;
  if (a.isOriginalOwnerSide !== b.isOriginalOwnerSide) return a.isOriginalOwnerSide ? -1 : 1;
  return compareStringsLex(a.tieBreakId, b.tieBreakId);
}

/**
 * Merges live members from a primary (winning) partition and a secondary (rejoining) partition:
 * - Preserves all winning-partition members and their robot seats intact.
 * - Re-admits live connected members from the secondary partition (deduplicating by `publicPlayerId`
 *   and `peerId`).
 * - Deterministically resolves robot seat collisions by keeping the winning partition's seat holder
 *   and moving the colliding secondary member to spectator (`role: 1, robotId: 0`).
 */
export function mergePartitionMembers(params: {
  primaryMembers: readonly RoomMemberView[];
  secondaryMembers: readonly RoomMemberView[];
  connectedPeerIds: ReadonlySet<string>;
  selfPeerId: string;
  knownVerifiedPeers?: ReadonlyMap<string, string>;
}): RoomMemberView[] {
  const result: RoomMemberView[] = [];
  const seenPeerIds = new Set<string>();
  const seenPublicIds = new Set<string>();
  const occupiedRobotIds = new Set<number>();

  const isLivePeer = (peerId: string): boolean =>
    peerId === params.selfPeerId || params.connectedPeerIds.has(peerId);

  const secondaryVerifiedByPeer = new Map<string, RoomMemberView>();
  for (const m of params.secondaryMembers) {
    if (m.peerId && m.isVerifiedIdentity && m.publicPlayerId && isLivePeer(m.peerId)) {
      secondaryVerifiedByPeer.set(m.peerId, m);
    }
  }

  for (const m of params.primaryMembers) {
    if (!m.peerId || seenPeerIds.has(m.peerId)) continue;
    if (m.publicPlayerId && seenPublicIds.has(m.publicPlayerId)) continue;
    const known = params.knownVerifiedPeers?.get(m.peerId);
    if (m.isVerifiedIdentity && known && m.publicPlayerId !== known) continue;
    if (!isLivePeer(m.peerId)) continue;
    // Never let a freshly-arrived unverified or identity-less pending stub in primaryMembers
    // shadow a genuinely verified member record from secondaryMembers (e.g. partition-heal race!).
    if ((!m.isVerifiedIdentity || !m.publicPlayerId) && secondaryVerifiedByPeer.has(m.peerId)) {
      continue;
    }
    seenPeerIds.add(m.peerId);
    if (m.publicPlayerId) seenPublicIds.add(m.publicPlayerId);
    if (m.isOnline && m.role === 0 && m.robotId > 0) {
      occupiedRobotIds.add(m.robotId);
    }
    result.push({ ...m });
  }

  for (const m of params.secondaryMembers) {
    if (!m.peerId || seenPeerIds.has(m.peerId)) continue;
    if (m.publicPlayerId && seenPublicIds.has(m.publicPlayerId)) continue;
    if (!isLivePeer(m.peerId)) continue;

    // Only carry verified status across partitions if the peer was previously verified with matching publicPlayerId.
    const previouslyVerifiedPub = params.knownVerifiedPeers?.get(m.peerId);
    const trustedVerified = Boolean(
      m.isVerifiedIdentity &&
        m.publicPlayerId &&
        (!params.knownVerifiedPeers ||
          previouslyVerifiedPub === undefined ||
          previouslyVerifiedPub === m.publicPlayerId),
    );

    const seatCollision = m.role === 0 && m.robotId > 0 && occupiedRobotIds.has(m.robotId);
    const resolvedRole: 0 | 1 = seatCollision ? 1 : m.role === 0 ? 0 : 1;
    const resolvedRobotId = seatCollision || resolvedRole !== 0 ? 0 : m.robotId;
    if (resolvedRole === 0 && resolvedRobotId > 0) {
      occupiedRobotIds.add(resolvedRobotId);
    }

    seenPeerIds.add(m.peerId);
    if (m.publicPlayerId) seenPublicIds.add(m.publicPlayerId);
    result.push({
      ...m,
      role: resolvedRole,
      robotId: resolvedRobotId,
      isOnline: true,
      isVerifiedIdentity: trustedVerified,
    });
  }

  return result;
}

/**
 * Reconciles a live original-owner's local checkpoint against an incoming split-brain
 * `host_handover_snapshot` checkpoint from the other partition's Acting Host.
 * Guarantees deterministic state selection, monotonic `(authorityEpoch, metaRevision, arenaEpoch)`,
 * and full preservation of all currently connected members across both healed halves.
 */
export function reconcileSplitBrainCheckpoints(params: {
  localCheckpoint: AuthoritativeRoomCheckpoint;
  localExpired?: boolean;
  localStatus: HostMigrationStatus;
  incomingCheckpoint: AuthoritativeRoomCheckpoint;
  incomingStatus?: HostMigrationStatus;
  targetEpoch: number;
  selfPeerId: string;
  selfPublicId: string;
  selfDisplayName?: string;
  localHasEngine: boolean;
  connectedPeerIds: ReadonlySet<string>;
  knownVerifiedPeers?: ReadonlyMap<string, string>;
}): AuthoritativeRoomCheckpoint {
  const localMetaRev =
    params.localCheckpoint.metaRevision ?? params.localCheckpoint.roomMeta?.revision ?? 0;
  const incomingMetaRev =
    params.incomingCheckpoint.metaRevision ?? params.incomingCheckpoint.roomMeta?.revision ?? 0;
  const localArenaEpoch =
    params.localCheckpoint.arenaEpoch ?? params.localCheckpoint.matchTick?.resetSequence ?? 0;
  const incomingArenaEpoch =
    params.incomingCheckpoint.arenaEpoch ?? params.incomingCheckpoint.matchTick?.resetSequence ?? 0;

  const localQuality: PartitionStateQuality = {
    status: params.localStatus,
    verifiedOnlineMembers: params.localCheckpoint.members.filter((m) => m.isOnline && m.isVerifiedIdentity).length,
    arenaEpoch: localArenaEpoch,
    metaRevision: localMetaRev,
    matchTickSequence: params.localCheckpoint.matchTick?.sequence ?? 0,
    isOriginalOwnerSide: true,
    tieBreakId: params.selfPublicId || params.selfPeerId,
  };
  const incomingQuality: PartitionStateQuality = {
    status: params.incomingStatus ?? 'migrated',
    verifiedOnlineMembers: params.incomingCheckpoint.members.filter((m) => m.isOnline && m.isVerifiedIdentity).length,
    arenaEpoch: incomingArenaEpoch,
    metaRevision: incomingMetaRev,
    matchTickSequence: params.incomingCheckpoint.matchTick?.sequence ?? 0,
    isOriginalOwnerSide: false,
    tieBreakId: params.incomingCheckpoint.originalHostPublicId || 'incoming',
  };

  // The disconnected owner's stale list often still contains every participant.
  // It cannot outrank the serving majority after losing its own lease.
  const localWins = !params.localExpired && comparePartitionStateQuality(localQuality, incomingQuality) <= 0;
  const primary = cloneCheckpoint(localWins ? params.localCheckpoint : params.incomingCheckpoint);
  const secondary = localWins ? params.incomingCheckpoint : params.localCheckpoint;

  const mergedMembers = mergePartitionMembers({
    primaryMembers: primary.members,
    secondaryMembers: secondary.members,
    connectedPeerIds: params.connectedPeerIds,
    selfPeerId: params.selfPeerId,
    knownVerifiedPeers: params.knownVerifiedPeers,
  });

  const nextMetaRevision = Math.max(localMetaRev, incomingMetaRev) + 1;
  const nextArenaEpoch = Math.max(localArenaEpoch, incomingArenaEpoch);

  primary.authorityEpoch = params.targetEpoch;
  primary.originalHostPublicId = params.selfPublicId;
  primary.metaRevision = nextMetaRevision;
  primary.arenaEpoch = nextArenaEpoch;
  if (primary.roomMeta) {
    primary.roomMeta = {
      ...primary.roomMeta,
      revision: nextMetaRevision,
    };
  }
  if (primary.matchTick) {
    primary.matchTick = {
      ...primary.matchTick,
      metaRevision: nextMetaRevision,
      resetSequence: Math.max(primary.matchTick.resetSequence ?? 0, nextArenaEpoch),
    };
  }
  primary.members = rewriteMembersForAuthority({
    members: mergedMembers,
    originalHostPublicId: params.selfPublicId,
    selfPeerId: params.selfPeerId,
    localHasEngine: params.localHasEngine,
    newActingHostPeerId: params.selfPeerId,
    newActingHostPublicId: params.selfPublicId,
    newActingHostDisplayName: params.selfDisplayName,
  });

  return primary;
}

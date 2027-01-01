import { MatchStage, type ArenaId } from '@/contracts';
import { isRobotProfileId } from '@/contracts/RobotAssetPaths';
import type { MultiplayerSnapshot } from '../UnifiedMultiplayerManager';
import { isRobotSeatAvailableInArena, isValidRobotSeatForArena } from './ArenaMapCodec';

export function profileName(id: string | undefined): string | undefined {
  return isRobotProfileId(id) ? id : undefined;
}

export function isActiveMatch(stage?: MatchStage, pausedFrom?: MatchStage): boolean {
  return stage === MatchStage.InProgress || stage === MatchStage.Settlement ||
    (stage === MatchStage.Paused && pausedFrom === MatchStage.InProgress);
}

export function hasAuthoritativeMemberRoster(snap: MultiplayerSnapshot): boolean {
  if (snap.isHost) return true;
  if (snap.metaRevision > 0) return true;
  return snap.members.some((m) => m.isVerifiedIdentity || (m.role === 0 && m.robotId > 0));
}

/** A newly occupied seat wins over a stale offline entry regardless of roster order. */
export function collectRosterSeatSets(snap: MultiplayerSnapshot, arenaId: ArenaId): {
  onlineSeatIds: Set<number>;
  offlineSeatIds: Set<number>;
  profileByRobotId: Map<number, string | undefined>;
} {
  const onlineSeatIds = new Set<number>();
  const offlineSeatIds = new Set<number>();
  const profileByRobotId = new Map<number, string | undefined>();
  for (const m of snap.members) {
    if (m.role !== 0 || m.robotId <= 0) continue;
    if (!isRobotSeatAvailableInArena(arenaId, m.robotId, snap.rules)) continue;
    if (m.isOnline) {
      onlineSeatIds.add(m.robotId);
      profileByRobotId.set(m.robotId, profileName(m.profileId));
    }
  }
  for (const m of snap.members) {
    if (m.role !== 0 || m.robotId <= 0) continue;
    if (!isValidRobotSeatForArena(arenaId, m.robotId)) continue;
    if (!m.isOnline && !onlineSeatIds.has(m.robotId)) {
      offlineSeatIds.add(m.robotId);
    }
  }
  return { onlineSeatIds, offlineSeatIds, profileByRobotId };
}

import { MatchStage, type MatchSnapshot, type MatchRobotSnapshot, type TeamSide } from '@/contracts';
import { derivePenaltyScreenState, playerScreenMask } from '@/app/runtime/PlayerScreen';
import type { ArenaHudRootProps, PenaltyScreenState } from '../hudTypes';
import { canRobotUseLocalSupplyZone } from '../overlays/supplyModalState';

interface HudSeat {
  viewerTeam: TeamSide;
  isSpectator?: boolean;
  localRobotId: number | null;
  attachedRobotId: number | null;
}

export function resolveHudSeat(
  snapshot: MatchSnapshot,
  { viewerTeam, isSpectator, localRobotId, attachedRobotId }: HudSeat,
  resolveRobotSnapshot?: ArenaHudRootProps['resolveRobotSnapshot'],
) {
  const resolvedIsSpectator = isSpectator ?? (localRobotId === null || viewerTeam === 'spectator');
  const mapTeam: TeamSide = resolvedIsSpectator ? 'spectator' : viewerTeam;
  const possessedRobotId = resolvedIsSpectator ? attachedRobotId : localRobotId;
  const lookupRobot = (id: number | null) => {
    if (id === null) return undefined;
    return resolveRobotSnapshot?.(id) ?? snapshot.robots.find((r) => r.robotId === id);
  };
  const possessedRobot = lookupRobot(possessedRobotId);
  const localRobot = resolvedIsSpectator ? undefined : lookupRobot(localRobotId);
  const activePlayerRobot = resolvedIsSpectator ? undefined : (localRobot ?? possessedRobot);
  const isPossessedBlue =
    possessedRobot !== undefined
      ? possessedRobot.team === 'blue'
      : viewerTeam === 'blue';
  const focusRobotId = resolvedIsSpectator ? (attachedRobotId ?? 0) : (localRobotId ?? possessedRobot?.robotId ?? 0);
  return { resolvedIsSpectator, mapTeam, possessedRobot, localRobot, activePlayerRobot, isPossessedBlue, focusRobotId };
}

export function resolveHudPenalty(
  stage: MatchStage,
  localRobot: MatchRobotSnapshot | undefined,
  resolvedIsSpectator: boolean,
  penaltyState?: PenaltyScreenState | null,
) {
  const resolvedPenalty: PenaltyScreenState | null = resolvedIsSpectator || stage === MatchStage.Settlement
    ? null
    : penaltyState === undefined ? derivePenaltyScreenState(localRobot) : penaltyState;
  const mask = playerScreenMask(stage, localRobot, resolvedPenalty);
  const competitionBlocked = mask !== null;
  return { resolvedPenalty, mask, competitionBlocked };
}

export function resolveSupplyRobot(snapshot: MatchSnapshot, robot: MatchRobotSnapshot | undefined) {
  return robot && !robot.inSupplyZone && canRobotUseLocalSupplyZone(snapshot, robot)
    ? { ...robot, inSupplyZone: true }
    : robot;
}

import { MinimapVisibilityMode, type LobbyRules, type MatchSnapshot } from '@/contracts';
import { canOpenExchange, canSendPlayerAction } from '@/app/runtime/PlayerEligibility';
import { isHeavyId } from '@/sim/launcherSettings';
import type { HandheldPanel } from '@/ui/arena/HandheldDrawers';
import { resolveMapVisibility } from '@/ui/hud/utils/minimapMath';
import type { PlayerView } from '@/ui/viewport/playerView';

export type HandheldPage = HandheldPanel | 'score' | 'map' | 'referee' | 'actions';
export type HandheldAction = 'O' | 'I' | 'H' | 'P' | 'R';

export function isDrawer(page: HandheldPage | null): page is HandheldPanel {
  return page === 'room' || page === 'graphics' || page === 'system' || page === 'robot';
}

type ArenaRules = Pick<LobbyRules, 'minimapVisibility' | 'allowRobotUpright'>;

/** The same seat, phase and fairness gates as physical shortcuts. No inferred equipment defaults. */
export function handheldAccess(
  snapshot: MatchSnapshot, player: PlayerView, rules: ArenaRules, canManageRoom: boolean,
) {
  const { competitionBlocked, countdownLocked, selectedTeam, isSpectator, localMatchRobot } = player;
  const robot = localMatchRobot?.team === selectedTeam ? localMatchRobot : undefined;
  const mapTeam = isSpectator ? 'spectator' : selectedTeam;
  const interactive = !competitionBlocked && !countdownLocked;
  const actions: HandheldAction[] = [];
  if (interactive) {
    if (robot && canOpenExchange(snapshot, robot, 'ammo')) {
      actions.push(isHeavyId(robot.robotId) ? 'I' : 'O');
    }
    if (canOpenExchange(snapshot, robot, 'hp')) actions.push('H');
    actions.push('P');
    if (rules.allowRobotUpright && canSendPlayerAction(snapshot, robot, 'upright-robot')) actions.push('R');
  }
  const pages: Record<HandheldPage, boolean> = {
    room: true, graphics: true, system: true,
    referee: canManageRoom,
    robot: interactive && !isSpectator,
    score: !competitionBlocked,
    map: !competitionBlocked && resolveMapVisibility(mapTeam, rules.minimapVisibility) !== MinimapVisibilityMode.Off,
    actions: actions.length > 0,
  };
  return { pages, actions };
}

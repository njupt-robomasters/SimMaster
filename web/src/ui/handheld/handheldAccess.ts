import type { LobbyRules, MatchSnapshot } from '@/contracts';
import { canOpenExchange, canUseOperatorRune } from '@/app/runtime/PlayerEligibility';
import { hasHeavyLauncher } from '@/sim/launcherSettings';
import type { HandheldPanel } from '@/ui/arena/HandheldDrawers';
import type { PlayerView } from '@/ui/viewport/playerView';

export type HandheldPage = HandheldPanel | 'score' | 'map' | 'referee' | 'rune' | 'exit';

export interface HandheldRefereeButtons {
  P: boolean;
  ammo: { enabled: boolean; label: 'O' | 'I' };
  H: boolean;
  F: boolean;
}

export function isDrawer(page: HandheldPage | null): page is HandheldPanel {
  return page === 'room' || page === 'graphics' || page === 'robot';
}

type ArenaRules = Pick<LobbyRules, 'assistInfoEnhanced' | 'allowRobotUpright'>;

/** The same seat, phase and fairness gates as physical shortcuts. No inferred equipment defaults. */
export function handheldAccess(
  snapshot: MatchSnapshot, player: PlayerView, _rules: ArenaRules, canManageRoom: boolean,
) {
  const { competitionBlocked, countdownLocked, selectedTeam, isSpectator, localMatchRobot } = player;
  const robot = localMatchRobot?.team === selectedTeam ? localMatchRobot : undefined;
  const interactive = !competitionBlocked && !countdownLocked;
  const refereeButtons: HandheldRefereeButtons = {
    P: interactive,
    ammo: {
      label: robot && hasHeavyLauncher(robot) ? 'I' : 'O',
      enabled: interactive && Boolean(robot && canOpenExchange(snapshot, robot, 'ammo')),
    },
    H: interactive && canOpenExchange(snapshot, robot, 'hp'),
    F: interactive && Boolean(robot && canUseOperatorRune(snapshot, robot)),
  };
  const pages: Record<HandheldPage, boolean> = {
    exit: true,
    room: true,
    graphics: true,
    referee: canManageRoom,
    robot: interactive && !isSpectator,
    score: !competitionBlocked,
    map: !competitionBlocked,
    rune: refereeButtons.F,
  };
  return { pages, refereeButtons };
}

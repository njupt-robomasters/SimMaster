import { useCallback, useEffect, useLayoutEffect, useState } from 'react';
import { MatchStage, type LobbyRules, type MatchSnapshot } from '@/contracts';
import type { PlayerView } from '@/ui/viewport/playerView';
import { handheldAccess, type HandheldPage } from './handheldAccess';

export type HandheldNavigation = NonNullable<ReturnType<typeof useHandheldNavigation>>;

/** A modal or a changed seat invalidates the previous page, including its pending confirmations. */
export function useHandheldNavigation(
  handheld: boolean,
  occluded: boolean,
  snapshot: MatchSnapshot,
  player: PlayerView,
  rules: LobbyRules,
  canManageRoom: boolean,
) {
  const [requested, open] = useState<HandheldPage | null>(null);
  const close = useCallback(() => open(null), []);
  const access = handheld ? handheldAccess(snapshot, player, rules, canManageRoom) : null;
  const page = !occluded && requested && access?.pages[requested] ? requested : null;
  const settled = snapshot.stage === MatchStage.Settlement;

  useLayoutEffect(() => {
    if (requested !== page) close();
  }, [requested, page, close]);
  useLayoutEffect(close, [close, snapshot.arenaId, snapshot.resetSequence, player.selectedTeam, player.selectedRobotId, settled]);

  useEffect(() => {
    if (page !== 'map' && page !== 'exit') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || (event.key !== 'Escape' && event.code !== 'Escape')) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      close();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [page, close]);

  return access && { ...access, page, open, close, visible: !occluded };
}

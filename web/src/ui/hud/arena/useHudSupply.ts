import { useCallback, useEffect, useState } from 'react';
import { canOpenExchange } from '@/app/runtime/PlayerEligibility';
import type { MatchRobotSnapshot, MatchSnapshot } from '@/contracts';
import { isEditableElement } from '@/input/PointerDomEvents';
import { useAppStore } from '@/store';
import type { ArenaHudRootProps, SupplyModalMode } from '../hudTypes';
import { supplyShortcutBlocked } from '../overlays/supplyHotkeys';

type SupplyControls = Pick<ArenaHudRootProps, 'activeSupplyModal' | 'onSupplyModalChange'>;

export function useHudSupply(
  snapshot: MatchSnapshot,
  localRobot: MatchRobotSnapshot | undefined,
  isLocalHeavy: boolean,
  competitionBlocked: boolean,
  { activeSupplyModal: controlledSupplyModal, onSupplyModalChange }: SupplyControls,
) {
  const [internalSupplyModal, setInternalSupplyModal] = useState<SupplyModalMode>('none');
  const activeSupplyModal = controlledSupplyModal ?? internalSupplyModal;
  const setSupplyModal = useCallback((next: SupplyModalMode) => {
    if (controlledSupplyModal === undefined) setInternalSupplyModal(next);
    onSupplyModalChange?.(next);
  }, [controlledSupplyModal, onSupplyModalChange]);

  const canOpenAmmo = canOpenExchange(snapshot, localRobot, 'ammo');
  const canOpenRemote = canOpenExchange(snapshot, localRobot, 'hp');
  // Never restore a partial order after a seat loses the ability to exchange.
  useEffect(() => {
    if (activeSupplyModal === 'none') return;
    if (competitionBlocked || (activeSupplyModal === 'ammo' && !canOpenAmmo) ||
        (activeSupplyModal === 'hp' && !canOpenRemote)) setSupplyModal('none');
  }, [competitionBlocked, activeSupplyModal, canOpenAmmo, canOpenRemote, setSupplyModal]);

  // The O/H shortcuts are routed by the input adapter. I is exclusive to the 42 mm panel.
  useEffect(() => {
    if (!isLocalHeavy || !canOpenAmmo || competitionBlocked || activeSupplyModal === 'ammo') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.repeat || e.ctrlKey || e.altKey || e.metaKey || e.code !== 'KeyI') return;
      if (isEditableElement(e.target) || e.target instanceof HTMLSelectElement || supplyShortcutBlocked()) return;
      const st = useAppStore.getState();
      if (st.openOverlays.settings || st.openOverlays.identityModal || st.openOverlays.touchEditor) return;
      e.preventDefault();
      if (st.openOverlays.playerSettings) st.closeOverlay('playerSettings');
      setSupplyModal('ammo');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isLocalHeavy, canOpenAmmo, competitionBlocked, activeSupplyModal, setSupplyModal]);

  return { activeSupplyModal, setSupplyModal };
}

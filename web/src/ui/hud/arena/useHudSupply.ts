import { useEffect, useState } from 'react';
import { MatchStage, type MatchRobotSnapshot, type MatchSnapshot } from '@/contracts';
import { useAppStore } from '@/store';
import type { ArenaHudRootProps, SupplyModalMode } from '../hudTypes';
import { canBuyRespawn } from '../overlays/supplyModalState';

type SupplyControls = Pick<ArenaHudRootProps,
  'activeSupplyModal' | 'onSupplyModalChange' | 'onQuickKeyAction' | 'onPlayerAction'
>;

export function useHudSupply(
  snapshot: MatchSnapshot,
  localRobot: MatchRobotSnapshot | undefined,
  isLocalHeavy: boolean,
  competitionBlocked: boolean,
  { activeSupplyModal: controlledSupplyModal, onSupplyModalChange, onQuickKeyAction, onPlayerAction }: SupplyControls,
) {
  const [internalSupplyModal, setInternalSupplyModal] = useState<SupplyModalMode>('none');
  const activeSupplyModal = controlledSupplyModal ?? internalSupplyModal;
  const setSupplyModal = (next: SupplyModalMode) => {
    if (controlledSupplyModal === undefined) setInternalSupplyModal(next);
    onSupplyModalChange?.(next);
  };

  // Do not restore a half-completed exchange after the screen becomes available again.
  useEffect(() => {
    if (competitionBlocked && activeSupplyModal !== 'none') setSupplyModal('none');
  }, [competitionBlocked, activeSupplyModal]);

  const handleQuickKey = (code: string) => {
    if (code === 'KeyO' || code === 'KeyI' || code === 'KeyH') {
      const next = code === 'KeyH' ? 'hp' : 'ammo';
      const st = useAppStore.getState();
      if (st.openOverlays.playerSettings) {
        st.closeOverlay('playerSettings');
        setSupplyModal(next);
      } else {
        setSupplyModal(activeSupplyModal === next ? 'none' : next);
      }
    } else if (code === 'F1') {
      if (!canBuyRespawn(snapshot, localRobot)) return;
      setSupplyModal(activeSupplyModal === 'respawn' ? 'none' : 'respawn');
    } else if (code === 'KeyR') {
      onPlayerAction?.('upright-robot');
    }
    onQuickKeyAction?.(code);
  };

  // Official Heavy (slot #1 重装) I-key opens 42mm supply modal cleanly alongside Infantry O-key,
  // including direct P/H -> I mutual-exclusion modal switching.
  useEffect(() => {
    if (
      !isLocalHeavy ||
      competitionBlocked ||
      snapshot.stage === MatchStage.Settlement ||
      activeSupplyModal === 'ammo'
    ) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat || e.ctrlKey || e.altKey || e.metaKey || e.code !== 'KeyI') return;
      const target = e.target as HTMLElement | null;
      if (target) {
        if (target.isContentEditable || target.tagName === 'TEXTAREA') return;
        if (
          target.tagName === 'INPUT' &&
          !['range', 'checkbox', 'radio', 'button'].includes((target as HTMLInputElement).type?.toLowerCase() ?? 'text')
        ) {
          return;
        }
      }
      const st = useAppStore.getState();
      if (st.openOverlays.settings || st.openOverlays.identityModal || st.openOverlays.touchEditor) {
        return;
      }
      if (
        typeof document !== 'undefined' &&
        document.querySelector('[data-settlement-overlay], [data-identity-modal]')
      ) {
        return;
      }
      e.preventDefault();
      if (st.openOverlays.playerSettings) {
        st.closeOverlay('playerSettings');
      }
      setSupplyModal('ammo');
      onQuickKeyAction?.('KeyI');
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isLocalHeavy, competitionBlocked, snapshot.stage, activeSupplyModal, onQuickKeyAction]);

  return { activeSupplyModal, setSupplyModal, handleQuickKey };
}

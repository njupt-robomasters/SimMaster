import { useCallback, useEffect, useMemo, useState } from 'react';
import { playerScreenMask } from '@/app/runtime/PlayerScreen';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { MatchStage, type MatchSnapshot } from '@/contracts';
import type { InputAdapterCallbacks } from '@/input';
import { useAppStore, type AppStoreState } from '@/store';
import type { SupplyModalMode } from '@/ui/hud/hudTypes';
import { canOpenRespawnModal, type PlayerView } from './playerView';

function blocksPanelShortcut({ screen, openOverlays }: AppStoreState) {
  return screen !== 'arena' || openOverlays.settings || openOverlays.identityModal || openOverlays.touchEditor;
}

type PanelShortcuts = Pick<InputAdapterCallbacks,
  'onOpenSettings' | 'onOpenPlayerSettings' | 'onOpenSupply' | 'onOpenRemoteExchange' | 'onOpenBuyRespawn'
>;

export function useArenaPanels(
  snapshot: MatchSnapshot,
  { isArenaScreen, isSpectator, competitionBlocked }: PlayerView,
  roomDialogOpen: boolean,
) {
  const [supplyModal, setSupplyModal] = useState<SupplyModalMode>('none');
  const [bigMapOpen, setBigMapOpen] = useState(false);
  const openOverlays = useAppStore((s) => s.openOverlays);
  const desktopHandoffStatus = useAppStore((s) => s.desktopHandoffState.status);
  const anyModalOpen =
    roomDialogOpen || !isArenaScreen || desktopHandoffStatus !== 'idle' ||
    openOverlays.settings || openOverlays.playerSettings ||
    openOverlays.identityModal || openOverlays.touchEditor || supplyModal !== 'none' ||
    bigMapOpen || competitionBlocked;

  const closePanels = useCallback(() => {
    setSupplyModal('none');
    setBigMapOpen(false);
  }, []);

  const openPlayerSettings = useCallback(() => {
    closePanels();
    useAppStore.getState().openOverlay('playerSettings');
  }, [closePanels]);

  const togglePlayerSettings = useCallback(() => {
    const st = useAppStore.getState();
    if (st.openOverlays.playerSettings) st.closeOverlay('playerSettings');
    else openPlayerSettings();
  }, [openPlayerSettings]);

  useEffect(() => {
    if (!isArenaScreen) closePanels();
  }, [isArenaScreen, closePanels]);

  useEffect(() => {
    if (isSpectator || snapshot.stage === MatchStage.Settlement || competitionBlocked) {
      setSupplyModal('none');
    } else {
      setSupplyModal((cur) => (cur === 'respawn' ? 'none' : cur));
    }
  }, [isSpectator, snapshot.stage, snapshot.resetSequence, competitionBlocked]);

  // The input adapter persists across screen and seat changes. Evaluate eligibility at keydown.
  const shortcuts = useMemo<PanelShortcuts>(() => {
    function toggleSupply(mode: 'ammo' | 'hp' | 'respawn') {
      const st = useAppStore.getState();
      if (blocksPanelShortcut(st) || st.selectedTeam === 'spectator' || st.selectedRobotId <= 0) return;
      const snap = st.matchSnapshot ?? simMasterRuntime.session.getLatestMatchSnapshot();
      if (mode === 'respawn') {
        if (!canOpenRespawnModal(snap, st.selectedRobotId)) return;
        if (st.openOverlays.playerSettings) st.closeOverlay('playerSettings');
        setBigMapOpen(false);
      } else {
        const local = snap.robots.find((r) => r.robotId === st.selectedRobotId);
        if (snap.stage === MatchStage.Settlement || !local?.isAlive || playerScreenMask(snap.stage, local)) return;
        setBigMapOpen(false);
        if (st.openOverlays.playerSettings) {
          st.closeOverlay('playerSettings');
          setSupplyModal(mode);
          return;
        }
      }
      setSupplyModal((current) => current === mode ? 'none' : mode);
    }

    return {
      onOpenSettings: () => {
        const st = useAppStore.getState();
        if (st.openOverlays.playerSettings) {
          st.closeOverlay('playerSettings');
          return;
        }
        setSupplyModal((current) => {
          if (current === 'none') st.toggleOverlay('settings');
          return 'none';
        });
      },
      onOpenPlayerSettings: () => {
        const st = useAppStore.getState();
        const snap = st.matchSnapshot;
        if (snap && playerScreenMask(snap.stage, snap.robots.find((r) => r.robotId === st.selectedRobotId))) return;
        if (st.openOverlays.playerSettings) {
          st.closeOverlay('playerSettings');
          return;
        }
        if (!blocksPanelShortcut(st)) openPlayerSettings();
      },
      onOpenSupply: () => toggleSupply('ammo'),
      onOpenRemoteExchange: () => toggleSupply('hp'),
      onOpenBuyRespawn: () => toggleSupply('respawn'),
    };
  }, [openPlayerSettings]);

  return {
    openOverlays, anyModalOpen, supplyModal, setSupplyModal, setBigMapOpen,
    closePanels, openPlayerSettings, togglePlayerSettings, shortcuts,
  };
}

import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { canOpenExchange } from '@/app/runtime/PlayerEligibility';
import { isHeavyId } from '@/sim/launcherSettings';
import { supplyShortcutBlocked } from '@/ui/hud/overlays/supplyHotkeys';
import { playerScreenMask } from '@/app/runtime/PlayerScreen';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { isMatchCountdown, MatchStage, type ArenaId } from '@/contracts';
import type { InputAdapterCallbacks } from '@/input';
import { useAppStore, type AppStoreState } from '@/store';
import type { SupplyModalMode } from '@/ui/hud/hudTypes';
import { canOpenRespawnModal, type PlayerView } from './playerView';

function blocksPanelShortcut({ screen, openOverlays }: AppStoreState) {
  return screen !== 'arena' || openOverlays.settings || openOverlays.identityModal || openOverlays.touchEditor;
}

type PanelShortcuts = Pick<InputAdapterCallbacks,
  'onOpenSettings' | 'onOpenPlayerSettings' | 'onOpenSupply' | 'onOpenRemoteExchange' | 'onOpenBuyRespawn'
> & { onTouchSupply: () => void };

export interface ArenaPanelsSnapshotMeta {
  stage: MatchStage;
  arenaId: ArenaId;
  resetSequence: number;
}

export type ArenaPanelsPlayerContext = Pick<
  PlayerView,
  'isArenaScreen' | 'isSpectator' | 'selectedTeam' | 'selectedRobotId' | 'competitionBlocked' | 'countdownLocked'
>;

export function useArenaPanels(
  snapshotMeta: ArenaPanelsSnapshotMeta,
  { isArenaScreen, isSpectator, selectedTeam, selectedRobotId, competitionBlocked, countdownLocked }: ArenaPanelsPlayerContext,
  blockedByDialog: boolean,
  handheld = false,
) {
  const [supplyModal, setSupplyModal] = useState<SupplyModalMode>('none');
  const [bigMapOpen, setBigMapOpen] = useState(false);
  const openOverlays = useAppStore((s) => s.openOverlays);
  const desktopHandoffStatus = useAppStore((s) => s.desktopHandoffState.status);
  const overlayOpen =
    blockedByDialog || !isArenaScreen || desktopHandoffStatus !== 'idle' ||
    openOverlays.settings || openOverlays.playerSettings ||
    openOverlays.identityModal || openOverlays.touchEditor;
  const anyModalOpen = overlayOpen || supplyModal !== 'none' || bigMapOpen || competitionBlocked || countdownLocked;

  const closePanels = useCallback(() => {
    setSupplyModal('none');
    setBigMapOpen(false);
  }, []);

  const openPlayerSettings = useCallback(() => {
    const st = useAppStore.getState();
    const snap = st.matchSnapshot;
    if (snap && st.selectedTeam !== 'spectator' && st.selectedRobotId > 0 &&
        (isMatchCountdown(snap) || playerScreenMask(snap.stage, snap.robots.find((r) => r.robotId === st.selectedRobotId)))) return;
    closePanels();
    st.openOverlay('playerSettings');
  }, [closePanels]);

  const togglePlayerSettings = useCallback(() => {
    const st = useAppStore.getState();
    if (st.openOverlays.playerSettings) st.closeOverlay('playerSettings');
    else openPlayerSettings();
  }, [openPlayerSettings]);

  // A rotation prompt or system dialog cancels the phone's open quote before input can resume.
  useLayoutEffect(() => {
    if (!isArenaScreen || (handheld && overlayOpen)) closePanels();
  }, [isArenaScreen, handheld, overlayOpen, closePanels]);

  useEffect(() => {
    if (isSpectator || snapshotMeta.stage === MatchStage.Settlement || competitionBlocked || countdownLocked) {
      setSupplyModal('none');
    } else {
      setSupplyModal((cur) => (cur === 'respawn' ? 'none' : cur));
    }
  }, [isSpectator, snapshotMeta.stage, competitionBlocked, countdownLocked]);

  useLayoutEffect(() => setSupplyModal('none'), [
    handheld, selectedTeam, selectedRobotId, snapshotMeta.arenaId, snapshotMeta.resetSequence,
  ]);

  // The input adapter persists across screen and seat changes. Evaluate eligibility at keydown.
  const shortcuts = useMemo<PanelShortcuts>(() => {
    function toggleSupply(mode: 'ammo' | 'hp' | 'respawn', touch = false) {
      const st = useAppStore.getState();
      if (blocksPanelShortcut(st) || supplyShortcutBlocked() || st.selectedTeam === 'spectator' || st.selectedRobotId <= 0) return;
      const snap = st.matchSnapshot ?? simMasterRuntime.session.getLatestMatchSnapshot();
      if (mode === 'respawn') {
        if (!canOpenRespawnModal(snap, st.selectedRobotId)) return;
        if (st.openOverlays.playerSettings) st.closeOverlay('playerSettings');
        setBigMapOpen(false);
      } else {
        const local = snap.robots.find((r) => r.robotId === st.selectedRobotId);
        if (!local || local.team !== st.selectedTeam || !canOpenExchange(snap, local, mode)) return;
        if (!touch && mode === 'ammo' && isHeavyId(local.robotId)) return;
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
        if (st.openOverlays.playerSettings) {
          st.closeOverlay('playerSettings');
          return;
        }
        if (!blocksPanelShortcut(st)) openPlayerSettings();
      },
      onOpenSupply: () => toggleSupply('ammo'),
      onTouchSupply: () => toggleSupply('ammo', true),
      onOpenRemoteExchange: () => toggleSupply('hp'),
      onOpenBuyRespawn: () => toggleSupply('respawn'),
    };
  }, [openPlayerSettings]);

  return {
    openOverlays, overlayOpen, anyModalOpen, supplyModal, setSupplyModal, setBigMapOpen,
    closePanels, openPlayerSettings, togglePlayerSettings, shortcuts,
  };
}

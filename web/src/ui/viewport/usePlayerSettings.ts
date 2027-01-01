import { useCallback, useState, type RefObject } from 'react';
import type { ArenaViewportController } from '@/app/ArenaViewportController';
import { patchUserPreferences, readUserPreferences } from '@/app/UserPreferencesStore';
import { useAppStore } from '@/store';
import type { OfficialHudUiPrefs, PlayerVehicleConfig } from '@/ui/arena/PlayerSettingsPanelView';
import { formatSeatLoginNotice } from '@/ui/hud/utils/officialBattleMessageFormatter';
import type { useBattleNotices } from './useBattleNotices';
import type { useSpectatorCamera } from './useSpectatorCamera';

export function useHudPreferences() {
  const [hudUiPrefs, setHudUiPrefs] = useState<OfficialHudUiPrefs>(() => {
    const savedUi = readUserPreferences().playerPrefs?.uiPrefs;
    return {
      showCrosshair: savedUi?.showCrosshair ?? true,
      showMinimap: savedUi?.showMinimap ?? true,
      showCustomUi: savedUi?.showCustomUi ?? true,
      keyboardControlSource: savedUi?.keyboardControlSource ?? 'official',
      videoOrientation: savedUi?.videoOrientation ?? 'normal',
    };
  });
  const handleHudUiPrefsChange = useCallback((patch: Partial<OfficialHudUiPrefs>) => {
    setHudUiPrefs((prev) => {
      const next: OfficialHudUiPrefs = { ...prev, ...patch };
      const existingPlayerPrefs = readUserPreferences().playerPrefs;
      patchUserPreferences({
        playerPrefs: {
          ...existingPlayerPrefs,
          uiPrefs: {
            ...existingPlayerPrefs?.uiPrefs,
            ...next,
          },
        },
      });
      return next;
    });
  }, []);
  return { hudUiPrefs, handleHudUiPrefsChange };
}

export function useApplyPlayerConfig(
  controllerRef: RefObject<Pick<ArenaViewportController, 'applyPlayerVehicleConfig'> | null>,
  { inputRef, setSpectatorObservedRobotId }: ReturnType<typeof useSpectatorCamera>,
  pushNotice: ReturnType<typeof useBattleNotices>['pushNotice'],
) {
  return useCallback(
    async (cfg: PlayerVehicleConfig) => {
      const isSpec = cfg.team === 'spectator' || cfg.robotId <= 0;
      const ctrl = controllerRef.current;
      if (!ctrl) return false;
      // The panel closes through its success handler only after the requested seat is confirmed.
      await ctrl.applyPlayerVehicleConfig(cfg, inputRef.current);
      const appState = useAppStore.getState();
      if (ctrl !== controllerRef.current || appState.selectedRobotId !== cfg.robotId ||
          appState.selectedTeam !== cfg.team) return false;
      setSpectatorObservedRobotId(0);
      if (isSpec) {
        inputRef.current?.setDriverContext({ hasSpectatorFollowTarget: false });
        inputRef.current?.exitPointerLock();
      }
      inputRef.current?.setCameraMode(isSpec ? 3 : 1);
      pushNotice(
        formatSeatLoginNotice({
          isSpectator: isSpec,
          displayName: appState.identity?.displayName,
          robotId: cfg.robotId,
          language: appState.language,
        }),
        'success',
      );
      return true;
    },
    [controllerRef, inputRef, setSpectatorObservedRobotId, pushNotice],
  );
}

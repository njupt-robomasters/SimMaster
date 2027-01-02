import { useEffect, useRef, useState } from 'react';
import { canChoosePerformance, isPlayerInfantry } from '@/app/runtime/PlayerEligibility';
import { isHeavyId } from '@/sim/launcherSettings';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { patchUserPreferences, readUserPreferences } from '@/app/UserPreferencesStore';
import { isFullCustomPerformanceOverride, MatchStage } from '@/contracts';
import { createLanguageTranslator } from '@/i18n';
import type { ChassisPriority, WeaponPriority } from '@/sim/types';
import { DEFAULT_FPS_CAP, useAppStore } from '@/store';
import type { OfficialHudUiPrefs, PlayerSettingsPanelViewProps, PlayerVehicleConfig } from '../PlayerSettingsPanelView';
import type { usePlayerSeats, VehicleSettings } from './usePlayerSeats';

type PlayerPanelPrefs = Pick<PlayerVehicleConfig,
  'autoAimMode' | 'sensitivity' | 'chassisPriority' | 'weaponPriority'
> & { uiPrefs: OfficialHudUiPrefs };

const DEFAULT_PLAYER_PANEL_PREFS: PlayerPanelPrefs = {
  autoAimMode: 'enemy',
  sensitivity: 36,
  chassisPriority: 'health',
  weaponPriority: 'cooling',
  uiPrefs: {
    showCrosshair: true,
    showMinimap: true,
    showCustomUi: true,
    keyboardControlSource: 'official',
    videoOrientation: 'normal',
  },
};

function readHydratedPlayerPanelPrefs(): PlayerPanelPrefs {
  const saved = readUserPreferences().playerPrefs;
  const defaults = DEFAULT_PLAYER_PANEL_PREFS;
  return {
    autoAimMode: saved?.autoAimMode ?? defaults.autoAimMode,
    sensitivity: saved?.sensitivity ?? defaults.sensitivity,
    chassisPriority: saved?.chassisPriority ?? defaults.chassisPriority,
    weaponPriority: saved?.weaponPriority ?? defaults.weaponPriority,
    uiPrefs: { ...defaults.uiPrefs, ...saved?.uiPrefs },
  };
}

type PreferenceCallbacks = Pick<PlayerSettingsPanelViewProps,
  'onSensitivityChange' | 'onPerformanceChange' | 'uiPrefs' | 'onUiPrefsChange'
>;

export function usePlayerPreferences(
  { roster, selected }: ReturnType<typeof usePlayerSeats>,
  { onSensitivityChange, onPerformanceChange, uiPrefs: controlledUiPrefs, onUiPrefsChange }: PreferenceCallbacks,
) {
  const { loggedIn, selectedRobotId } = roster;
  const matchSnapshot = useAppStore((s) => s.matchSnapshot);
  const [initialPrefs] = useState(readHydratedPlayerPanelPrefs);
  const [sensitivity, setSensitivity] = useState(initialPrefs.sensitivity);
  const [chassisPriority, setChassisPriority] = useState(initialPrefs.chassisPriority);
  const [weaponPriority, setWeaponPriority] = useState(initialPrefs.weaponPriority);
  const [localUiPrefs, setLocalUiPrefs] = useState(initialPrefs.uiPrefs);

  // Restore the parent viewport once, leaving controlled HUD preferences with their owner.
  const didMountHydrateRef = useRef(false);
  useEffect(() => {
    if (didMountHydrateRef.current) return;
    didMountHydrateRef.current = true;
    const saved = readUserPreferences().playerPrefs;
    if (!saved) return;
    const hydrated = readHydratedPlayerPanelPrefs();
    if (saved.sensitivity !== undefined) {
      onSensitivityChange?.(hydrated.sensitivity);
    }
    if (saved.uiPrefs && !controlledUiPrefs) {
      onUiPrefsChange?.({ ...hydrated.uiPrefs });
    }
  }, [onSensitivityChange, onUiPrefsChange, controlledUiPrefs]);

  const uiPrefs = controlledUiPrefs ?? localUiPrefs;
  const updateUiPrefs = (patch: Partial<OfficialHudUiPrefs>) => {
    patchUserPreferences({ playerPrefs: { uiPrefs: patch } });
    if (!controlledUiPrefs) setLocalUiPrefs((prev) => ({ ...prev, ...patch }));
    onUiPrefsChange?.(patch);
  };

  useEffect(() => {
    if (!roster.isOpen) return;
    const hydrated = readHydratedPlayerPanelPrefs();
    setSensitivity(hydrated.sensitivity);
    setLocalUiPrefs(hydrated.uiPrefs);
    const liveInternal = loggedIn
      ? simMasterRuntime?.session?.getRefereeEngine?.()?.getRobotInternal?.(selectedRobotId)
      : undefined;
    setChassisPriority(liveInternal?.chassisPriority ?? hydrated.chassisPriority);
    setWeaponPriority(liveInternal?.weaponPriority ?? hydrated.weaponPriority);
  }, [roster, loggedIn, selectedRobotId]);

  const activeSeatForPerf = loggedIn ? selectedRobotId : selected.id;
  const liveRobot = matchSnapshot?.robots.find((r) => r.robotId === activeSeatForPerf);
  const isHeroSeat = isHeavyId(activeSeatForPerf);
  const fixedPerformance = !isPlayerInfantry(activeSeatForPerf) || roster.arenaId === 'rmul2027_1v1' ||
    isFullCustomPerformanceOverride(liveRobot);
  const phase = matchSnapshot ?? { arenaId: roster.arenaId, stage: MatchStage.NotStarted };
  const perfLocked = fixedPerformance || !canChoosePerformance(phase, activeSeatForPerf);

  const vehicleSettings = (): VehicleSettings => ({
    autoAimMode: readHydratedPlayerPanelPrefs().autoAimMode,
    sensitivity, chassisPriority, weaponPriority,
    powerLimitWatts: liveRobot?.chassisPowerLimitWatts ?? 80,
    heatLimit: liveRobot?.heatLimit ?? 200,
    initialAmmo: liveRobot?.ammoRemaining ?? 200,
    spawnSlotIndex: 0,
  });

  const applyLivePerformance = (
    robotId: number,
    nextChassis: ChassisPriority,
    nextWeapon: WeaponPriority,
  ) => {
    if (robotId <= 0) return;
    if (onPerformanceChange) {
      onPerformanceChange(robotId, nextChassis, nextWeapon);
      return;
    }
    const cmd = useAppStore.getState().commands.setRobotPerformance;
    if (cmd) {
      cmd(robotId, nextChassis, nextWeapon);
      return;
    }
    const session = simMasterRuntime?.session;
    const ref = session?.getRefereeEngine?.();
    if (ref?.setPerformance) {
      ref.setPerformance(robotId, nextChassis, nextWeapon);
      const latest = session?.getLatestMatchSnapshot?.();
      if (latest) useAppStore.getState().setMatchSnapshot(latest);
    }
  };

  const reset = (clearConflict: () => void, handheld = false) => {
    const defaults = DEFAULT_PLAYER_PANEL_PREFS;
    const nextUi = handheld ? {
      ...uiPrefs,
      showCrosshair: defaults.uiPrefs.showCrosshair,
      videoOrientation: defaults.uiPrefs.videoOrientation,
    } : defaults.uiPrefs;
    // Persist the exact change once. HUD callbacks may synchronously render controlled props.
    patchUserPreferences({
      playerPrefs: {
        sensitivity: defaults.sensitivity,
        uiPrefs: nextUi,
        ...(!perfLocked && {
          chassisPriority: defaults.chassisPriority,
          weaponPriority: defaults.weaponPriority,
        }),
      },
    });
    setSensitivity(defaults.sensitivity);
    onSensitivityChange?.(defaults.sensitivity);
    if (!controlledUiPrefs) setLocalUiPrefs(nextUi);
    onUiPrefsChange?.({ ...nextUi });
    const { patchAudioConfig, patchRenderQuality, pushToast } = useAppStore.getState();
    patchAudioConfig({ sfxVolume: 0.5, bgmVolume: 0.5 });
    patchRenderQuality({ maxFps: DEFAULT_FPS_CAP });
    clearConflict();
    if (!perfLocked) {
      setChassisPriority(defaults.chassisPriority);
      setWeaponPriority(defaults.weaponPriority);
      if (loggedIn) applyLivePerformance(selectedRobotId, defaults.chassisPriority, defaults.weaponPriority);
    }
    const stNow = useAppStore.getState();
    const t = createLanguageTranslator(stNow.language);
    pushToast('info', t('web.playerSettings.resetDone'), 2400, 'settings:player-reset');
  };

  const handleChassisChange = (next: ChassisPriority) => {
    if (perfLocked) return;
    setChassisPriority(next);
    patchUserPreferences({ playerPrefs: { chassisPriority: next } });
    if (loggedIn) {
      applyLivePerformance(selectedRobotId, next, weaponPriority);
    }
  };

  const handleWeaponChange = (next: WeaponPriority) => {
    if (perfLocked) return;
    setWeaponPriority(next);
    patchUserPreferences({ playerPrefs: { weaponPriority: next } });
    if (loggedIn) {
      applyLivePerformance(selectedRobotId, chassisPriority, next);
    }
  };

  const handleSensitivityChange = (next: number) => {
    const clamped = Math.max(1, Math.min(100, Math.round(next)));
    setSensitivity(clamped);
    patchUserPreferences({ playerPrefs: { sensitivity: clamped } });
    onSensitivityChange?.(clamped);
  };

  return {
    vehicleSettings, reset,
    performance: {
      chassisPriority, weaponPriority, perfLocked, fixedPerformance, isHeroSeat,
      chassisPower: liveRobot?.chassisPowerLimitWatts, heatLimit: liveRobot?.heatLimit,
      handleChassisChange, handleWeaponChange,
    },
    sensitivity: { value: sensitivity, onChange: handleSensitivityChange },
    hud: { uiPrefs, updateUiPrefs },
  };
}

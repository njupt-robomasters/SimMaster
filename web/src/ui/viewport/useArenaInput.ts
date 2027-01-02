import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { resolveRobotInputCapabilities } from '@/app/ArenaViewportController';
import { togglePlatformFullscreen } from '@/app/PlatformShellAdapter';
import { isVt13RemoteEligible, RELEASED_VT13_REMOTE_CONTROLS } from '@/app/runtime/EngineInput';
import { isMatchCountdown, MatchStage } from '@/contracts';
import {
  readUserPreferences,
  resolveCurrentAutoAimMode,
  subscribeUserPreferences,
} from '@/app/UserPreferencesStore';
import { createLanguageTranslator } from '@/i18n';
import { InputAdapter, isTouchEnvironment } from '@/input';
import { computeNextFreeFlySpeedMps, FREE_FLY_DEFAULT_SPEED_MPS } from '@/sim/CameraStateMachine';
import { DEFAULT_ROBOT_PARAMETERS } from '@/sim/types';
import { DEFAULT_VT13_STATE, useAppStore } from '@/store';
import type { OfficialHudUiPrefs } from '@/ui/arena/PlayerSettingsPanelView';
import { handlePlayerAction } from './arenaCommands';
import { createArenaInputDisplayStore } from './arenaInputDisplay';
import type { PlayerView } from './playerView';
import type { useArenaPanels } from './useArenaPanels';
import type { useSpectatorCamera } from './useSpectatorCamera';

type Camera = ReturnType<typeof useSpectatorCamera>;
type PanelShortcuts = ReturnType<typeof useArenaPanels>['shortcuts'];
export type ArenaInputPlayerContext = Pick<
  PlayerView,
  'isArenaScreen' | 'isSpectator' | 'selectedRobotId' | 'robotActiveOnline' | 'competitionBlocked' | 'countdownLocked'
>;

interface ArenaInputOptions {
  player: ArenaInputPlayerContext;
  camera: Camera;
  shortcuts: PanelShortcuts;
  anyModalOpen: boolean;
  keepCanvasOpaque: boolean;
  keyboardControlSource: OfficialHudUiPrefs['keyboardControlSource'];
  canActivatePowerRune: boolean;
}

function useInputAdapter({ inputRef, handleSelectCameraMode, cycleSpectatorTarget }: Camera, shortcuts: PanelShortcuts) {
  const inputDisplay = useMemo(() => createArenaInputDisplayStore(), []);
  const [showTouchControls] = useState<boolean>(() => isTouchEnvironment());
  const freeFlySpeedRef = useRef<number>(FREE_FLY_DEFAULT_SPEED_MPS);

  // Keep the adapter and DOM attachment stable. Driver context changes below in a layout effect.
  const inputAdapter = useMemo(() => {
    const init = useAppStore.getState();
    const isSpectator = init.selectedTeam === 'spectator' || init.selectedRobotId <= 0;
    const savedSensitivity = readUserPreferences().playerPrefs?.sensitivity;
    const adapter = new InputAdapter({
      keyBindings: init.keyBindings,
      ...(typeof savedSensitivity === 'number'
        ? { officialSensitivitySlider: savedSensitivity }
        : {}),
      initialCameraMode: init.cameraMode,
      isLoggedInPlayer: !isSpectator,
      robotActiveOnline: !isSpectator,
      allowDirectDrive: true,
      hasSpectatorFollowTarget: false,
      autoAimMode: resolveCurrentAutoAimMode(),
      robotCapabilities: resolveRobotInputCapabilities(init.robotCatalog, init.selectedProfileId),
      callbacks: {
        ...shortcuts,
        onCameraModeChange: (mode) => handleSelectCameraMode(mode, false),
        onCycleSpectatorTarget: cycleSpectatorTarget,
        onAction: (action) => {
          // Touch buttons open the same confirmation panels as O/I/H.
          if (action === 'buy-ammo') shortcuts.onTouchSupply();
          else if (action === 'buy-hp') shortcuts.onOpenRemoteExchange?.();
          else handlePlayerAction(action);
        },
        onOpenVt13: () => {
          const st = useAppStore.getState();
          if (!isVt13RemoteEligible(st)) {
            if (st.openOverlays.vt13) st.closeOverlay('vt13');
            return;
          }
          st.toggleOverlay('vt13');
        },
        onToggleFullscreen: togglePlatformFullscreen,
        onMouseButtonsChange: inputDisplay.setMouseInput,
        onPointerLockChange: inputDisplay.setPointerCaptured,
        onWheelZoom: (deltaNotches) => {
          const st = useAppStore.getState();
          if (st.screen !== 'arena' || inputRef.current?.getCameraMode() !== 5) return;
          const nextSpeed = computeNextFreeFlySpeedMps(freeFlySpeedRef.current, deltaNotches);
          freeFlySpeedRef.current = nextSpeed;
          st.pushToast('info', createLanguageTranslator(st.language)('web.camera.freeFlySpeed', nextSpeed), 1600, 'camera:freefly-speed');
        },
        // InputAdapter emits the action once after a full second of local input.
        // A parallel simulation timer would fire early at accelerated match speeds.
        onRuneHoldProgress: inputDisplay.setRuneHoldProgress,
        onVt13KeysChange: (keyMask, pressed) => {
          // Official binary parity: KeyF (bit 9 = 0x0200) & all 16 VT13 keys dual-dispatch cleanly
          // without ever swallowing KeyF before the Power Rune hold handler.
          const st = useAppStore.getState();
          if (st.screen !== 'arena' || st.controlSource !== 'mcu') return;
          if (st.matchSnapshot && isMatchCountdown(st.matchSnapshot)) return;
          if (st.selectedTeam === 'spectator' || st.selectedRobotId <= 0) return;
          const pressedKeys: Record<string, boolean> = {};
          if (keyMask && inputRef.current?.canDriveRobot()) {
            for (const code of pressed) pressedKeys[code] = true;
          }
          st.patchVt13State({ pressedKeys });
        },
      },
    });
    return adapter;
  }, [inputRef, inputDisplay, handleSelectCameraMode, cycleSpectatorTarget, shortcuts]);
  inputRef.current = inputAdapter;

  return { inputAdapter, inputDisplay, showTouchControls };
}

function useMcuDriver(player: ArenaInputPlayerContext, isMcuMode: boolean, selectedProfileId: string) {
  const arenaId = useAppStore((s) => s.arenaId);
  const matchStage = useAppStore((s) => s.matchSnapshot?.stage);
  const { competitionBlocked, countdownLocked, isArenaScreen, isSpectator, selectedRobotId } = player;
  const isSettlement = matchStage === MatchStage.Settlement;
  useLayoutEffect(() => {
    if (!competitionBlocked && !countdownLocked && !isSettlement) return;
    const st = useAppStore.getState();
    if (!isSettlement) {
      if (st.openOverlays.playerSettings) st.closeOverlay('playerSettings');
      if (st.openOverlays.touchEditor) st.closeOverlay('touchEditor');
    }
    // A joystick drag or held trigger may have begun before the mask unmounted VT13.
    if (st.controlSource === 'mcu') {
      st.patchVt13State({ ...RELEASED_VT13_REMOTE_CONTROLS, pressedKeys: {} });
    }
  }, [competitionBlocked, countdownLocked, isSettlement, isMcuMode]);

  const mcuRemoteTargetRef = useRef<string>('');
  const isMcuDriver =
    isArenaScreen && isMcuMode && !isSpectator && selectedRobotId > 0 &&
    !countdownLocked && !competitionBlocked && !isSettlement;
  useEffect(() => {
    const st = useAppStore.getState();
    if (!isMcuDriver) {
      mcuRemoteTargetRef.current = '';
      if (st.openOverlays.vt13) {
        st.closeOverlay('vt13');
      }
      return;
    }

    const targetKey = `${arenaId}|${selectedRobotId}|${selectedProfileId}`;
    if (mcuRemoteTargetRef.current !== targetKey) {
      mcuRemoteTargetRef.current = targetKey;
      st.setVt13State({
        ...DEFAULT_VT13_STATE,
        leds: [...DEFAULT_VT13_STATE.leds],
        pressedKeys: {},
      });
      st.openOverlay('vt13');
    }
  }, [isMcuDriver, arenaId, selectedRobotId, selectedProfileId]);
}

export function useArenaInput({
  player, camera, shortcuts, anyModalOpen, keepCanvasOpaque, keyboardControlSource, canActivatePowerRune,
}: ArenaInputOptions) {
  const { isArenaScreen, isSpectator, selectedRobotId, robotActiveOnline, competitionBlocked, countdownLocked } = player;
  const { cameraMode, hasValidSpectatorTarget } = camera;
  const input = useInputAdapter(camera, shortcuts);
  const { inputAdapter } = input;
  const robotCatalog = useAppStore((s) => s.robotCatalog);
  const selectedProfileId = useAppStore((s) => s.selectedProfileId);
  const robotActionKeyBindings = useAppStore((s) => s.robotActionKeyBindings);
  const controlSource = useAppStore((s) => s.controlSource);
  const allowDirectControl = useAppStore((s) => s.lobbyRules.allowDirectControl);
  const allowManualSentryControl = useAppStore((s) => s.lobbyRules.allowManualSentryControl);
  const assistInfoEnhanced = useAppStore((s) => s.lobbyRules.assistInfoEnhanced);
  const allowRobotUpright = useAppStore((s) => s.lobbyRules.allowRobotUpright);
  const sentryControlBlocked = !isSpectator && selectedRobotId % 100 === 7 && !allowManualSentryControl;
  const keyBindings = useAppStore((s) => s.keyBindings);
  const autoAimMode = useSyncExternalStore(
    subscribeUserPreferences,
    () => resolveCurrentAutoAimMode(),
    () => DEFAULT_ROBOT_PARAMETERS.autoAimMode,
  );
  const isMcuMode = controlSource === 'mcu';
  const activeRobotCapabilities = useMemo(
    () => resolveRobotInputCapabilities(robotCatalog, selectedProfileId),
    [robotCatalog, selectedProfileId],
  );
  const activeRobotActions = useMemo(
    () => robotCatalog.find((entry) => entry.profileId === selectedProfileId)?.controllerActions ?? [],
    [robotCatalog, selectedProfileId],
  );

  useLayoutEffect(() => {
    inputAdapter.setKeyBindings(keyBindings);
    inputAdapter.setRobotActions(
      selectedProfileId,
      activeRobotActions,
      robotActionKeyBindings[selectedProfileId],
    );
    inputAdapter.setCameraMode(cameraMode);
    inputAdapter.setSuspended(anyModalOpen || !keepCanvasOpaque);
    inputAdapter.setDriverContext({
      isLoggedInPlayer: isArenaScreen && !isSpectator,
      robotActiveOnline: robotActiveOnline && !sentryControlBlocked,
      allowDirectDrive: !sentryControlBlocked && (isMcuMode || allowDirectControl) && keyboardControlSource === 'official',
      isMcuMode: !sentryControlBlocked && isArenaScreen && isMcuMode && !isSpectator && selectedRobotId > 0 && !countdownLocked && !competitionBlocked,
      allowExtraCameras: assistInfoEnhanced,
      allowRobotUpright,
      hasSpectatorFollowTarget: hasValidSpectatorTarget,
      autoAimMode,
      canActivatePowerRune,
      robotCapabilities: activeRobotCapabilities,
    });
  }, [
    inputAdapter, keyBindings, selectedProfileId, activeRobotActions, robotActionKeyBindings,
    cameraMode, anyModalOpen, keepCanvasOpaque, isArenaScreen, isSpectator,
    selectedRobotId, countdownLocked, competitionBlocked, robotActiveOnline, sentryControlBlocked, isMcuMode,
    allowDirectControl, assistInfoEnhanced, allowRobotUpright, hasValidSpectatorTarget,
    autoAimMode, keyboardControlSource, canActivatePowerRune, activeRobotCapabilities,
  ]);

  // If the room disables manual sentry control while seated on a sentry, cleanly eject back to spectator with notice.
  useEffect(() => {
    if (!isArenaScreen || !sentryControlBlocked) return;
    const st = useAppStore.getState();
    const msg = createLanguageTranslator(st.language)('web.roomPanel.sentryManualDisabled');
    st.pushToast('warning', msg, 3200, 'room:sentry-manual-disabled');
    if (st.commands.selectSeat) {
      void st.commands.selectSeat(0, 1);
    } else {
      st.setPlayerSelection({ team: 'spectator', robotId: 0 });
      st.setCameraMode(3);
    }
  }, [isArenaScreen, sentryControlBlocked]);

  // Diagnostics use the same seat command for spectators and players.
  useEffect(() => {
    if (typeof window === 'undefined' || !window.__SIMMASTER_DIAG__) return;
    const diag = window.__SIMMASTER_DIAG__ as Record<string, unknown>;
    const loginSeat = async (robotId: number) => {
      await useAppStore.getState().commands.selectSeat?.(robotId, robotId <= 0 ? 1 : 0);
    };
    diag.selectRobot = loginSeat;
    diag.loginRobot = loginSeat;
  }, []);

  useEffect(() => {
    inputAdapter.setRobotCapabilities(activeRobotCapabilities);
    inputAdapter.resetRobotMotionState();
    inputAdapter.clearTransientInputs();
  }, [inputAdapter, selectedProfileId, selectedRobotId, activeRobotCapabilities]);

  useMcuDriver(player, isMcuMode, selectedProfileId);
  return { ...input, activeRobotCapabilities, isMcuMode };
}

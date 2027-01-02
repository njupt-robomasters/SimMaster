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
import { InputAdapter, isTouchEnvironment, type MouseButtonState } from '@/input';
import { computeNextFreeFlySpeedMps, FREE_FLY_DEFAULT_SPEED_MPS } from '@/sim/CameraStateMachine';
import { DEFAULT_ROBOT_PARAMETERS } from '@/sim/types';
import { DEFAULT_VT13_STATE, useAppStore } from '@/store';
import type { OfficialHudUiPrefs } from '@/ui/arena/PlayerSettingsPanelView';
import { handlePlayerAction } from './arenaCommands';
import type { PlayerView } from './playerView';
import type { useArenaPanels } from './useArenaPanels';
import type { useSpectatorCamera } from './useSpectatorCamera';

type Camera = ReturnType<typeof useSpectatorCamera>;
type PanelShortcuts = ReturnType<typeof useArenaPanels>['shortcuts'];

interface ArenaInputOptions {
  player: PlayerView;
  camera: Camera;
  shortcuts: PanelShortcuts;
  anyModalOpen: boolean;
  keepCanvasOpaque: boolean;
  keyboardControlSource: OfficialHudUiPrefs['keyboardControlSource'];
  canActivatePowerRune: boolean;
}

function useInputAdapter({ inputRef, handleSelectCameraMode, cycleSpectatorTarget }: Camera, shortcuts: PanelShortcuts) {
  const [mouseInput, setMouseInput] = useState<MouseButtonState>({ left: false, middle: false, right: false });
  const [pointerCaptured, setPointerCaptured] = useState(false);
  const [runeHoldProgress, setRuneHoldProgress] = useState(0);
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
        onMouseButtonsChange: setMouseInput,
        onPointerLockChange: setPointerCaptured,
        onWheelZoom: (deltaNotches) => {
          const st = useAppStore.getState();
          if (st.screen !== 'arena' || inputRef.current?.getCameraMode() !== 5) return;
          const nextSpeed = computeNextFreeFlySpeedMps(freeFlySpeedRef.current, deltaNotches);
          freeFlySpeedRef.current = nextSpeed;
          st.pushToast('info', `自由视角速度：${nextSpeed} m/s`, 1600, 'camera:freefly-speed');
        },
        // InputAdapter emits the action once after a full second of local input.
        // A parallel simulation timer would fire early at accelerated match speeds.
        onRuneHoldProgress: setRuneHoldProgress,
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
  }, [inputRef, handleSelectCameraMode, cycleSpectatorTarget, shortcuts]);
  inputRef.current = inputAdapter;

  return { inputAdapter, mouseInput, pointerCaptured, runeHoldProgress, showTouchControls };
}

function useMcuDriver(player: PlayerView, isMcuMode: boolean, selectedProfileId: string) {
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

const VT13_DISPLAY_LABELS: ReadonlyArray<readonly [string, string]> = [
  ['KeyW', 'W'], ['KeyS', 'S'], ['KeyA', 'A'], ['KeyD', 'D'],
  ['ShiftLeft', 'SHIFT'], ['ShiftRight', 'SHIFT'],
  ['ControlLeft', 'CTRL'], ['ControlRight', 'CTRL'],
  ['KeyQ', 'Q'], ['KeyE', 'E'], ['KeyR', 'R'], ['KeyF', 'F'],
  ['KeyG', 'G'], ['KeyZ', 'Z'], ['KeyX', 'X'], ['KeyC', 'C'],
  ['KeyV', 'V'], ['KeyB', 'B'],
];

function formatActiveControlText(activeKeys: Record<string, boolean>): string {
  const keys: string[] = [];
  for (const [code, label] of VT13_DISPLAY_LABELS) {
    if (activeKeys[code] && !keys.includes(label)) keys.push(label);
  }
  return keys.join(' ');
}

function useActiveKeys(isArenaScreen: boolean, anyModalOpen: boolean, keepCanvasOpaque: boolean) {
  const [activeKeys, setActiveKeys] = useState<Record<string, boolean>>({});
  useEffect(() => {
    if (!isArenaScreen || anyModalOpen || !keepCanvasOpaque) { setActiveKeys({}); return; }
    const onDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      if (e.target instanceof HTMLElement) {
        if (e.target.isContentEditable || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') return;
        if (
          e.target.tagName === 'INPUT' &&
          !['range', 'checkbox', 'radio', 'button'].includes((e.target as HTMLInputElement).type?.toLowerCase() ?? 'text')
        ) {
          return;
        }
      }
      setActiveKeys((p) => (p[e.code] ? p : { ...p, [e.code]: true }));
    };
    const onUp = (e: KeyboardEvent) => setActiveKeys((prev) => {
      if (!prev[e.code]) return prev;
      const next = { ...prev };
      delete next[e.code];
      return next;
    });
    const clearKeys = () => setActiveKeys((prev) => (Object.keys(prev).length === 0 ? prev : {}));
    const onVisibilityChange = () => {
      if (document.hidden) clearKeys();
    };
    window.addEventListener('keydown', onDown);
    window.addEventListener('keyup', onUp);
    window.addEventListener('blur', clearKeys);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('keydown', onDown);
      window.removeEventListener('keyup', onUp);
      window.removeEventListener('blur', clearKeys);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [isArenaScreen, anyModalOpen, keepCanvasOpaque]);

  const activeControlText = useMemo(() => formatActiveControlText(activeKeys), [activeKeys]);
  const activeTriggerText = useMemo(() => {
    const raw = Object.keys(activeKeys).map((c) => c.replace(/^Key|^Digit/, ''));
    return raw.join(' ');
  }, [activeKeys]);
  return { activeKeys, activeControlText, activeTriggerText };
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
  const lobbyRules = useAppStore((s) => s.lobbyRules);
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
      robotActiveOnline,
      allowDirectDrive: (isMcuMode || lobbyRules.allowDirectControl) && keyboardControlSource === 'official',
      isMcuMode: isArenaScreen && isMcuMode && !isSpectator && selectedRobotId > 0 && !countdownLocked && !competitionBlocked,
      allowExtraCameras: lobbyRules.allowExtraCameras,
      allowRobotUpright: lobbyRules.allowRobotUpright,
      hasSpectatorFollowTarget: hasValidSpectatorTarget,
      autoAimMode,
      canActivatePowerRune,
      robotCapabilities: activeRobotCapabilities,
    });
  }, [
    inputAdapter, keyBindings, selectedProfileId, activeRobotActions, robotActionKeyBindings,
    cameraMode, anyModalOpen, keepCanvasOpaque, isArenaScreen, isSpectator,
    selectedRobotId, countdownLocked, competitionBlocked, robotActiveOnline, isMcuMode, lobbyRules.allowDirectControl, lobbyRules.allowExtraCameras,
    lobbyRules.allowRobotUpright, hasValidSpectatorTarget, autoAimMode, keyboardControlSource,
    canActivatePowerRune, activeRobotCapabilities,
  ]);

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
  const keys = useActiveKeys(isArenaScreen, anyModalOpen, keepCanvasOpaque);
  return { ...input, ...keys, activeRobotCapabilities, isMcuMode };
}

import React, { useEffect, useRef, useState } from 'react';
import { Activity, AlertTriangle, Crosshair, Sliders, X } from 'lucide-react';
import {
  MatchStage,
  MCU_BACKEND_LABELS,
  NATIVE_KEY_BINDINGS,
  type ControlSource,
  type EngineCapabilities,
  type McuBoardTelemetry,
  type NativeKeyBindingsConfig,
} from '@/contracts';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import {
  patchUserPreferences,
  readUserPreferences,
  resolveHydratedDirectParams,
} from '@/app/UserPreferencesStore';
import { useI18n } from '@/i18n';
import type { AutoAimMode, RobotParameters } from '@/sim/types';
import { DEFAULT_ROBOT_PARAMETERS } from '@/sim/types';
import { selectSessionMcuBackend, useAppStore } from '@/store';
import type { McuRuntimeTelemetry } from '@/store/types';
import { DesktopClientHoverTip } from '@/ui/common/DesktopClientHoverTip';
import { robotZipDrop } from '@/ui/common/robotZipDrop';
import { TacticalNumberSlider } from '@/ui/common/TacticalNumberSlider';
import {
  invokeLocalClientWakeup,
  notifyDesktopClientDownload,
} from '@/ui/settings/graphicsPresetUtils';
import { AlgorithmPeripheralsSection } from './AlgorithmPeripheralsSection';
import {
  ArenaChamferFrame,
  NativeSegmentedSelector,
  SM_THEME,
  TacticalActionBtn,
  TacticalToggleSwitch,
} from './arenaTheme';
import { McuBoardCard, sortMcuBoardsUpperFirst } from './McuBoardCard';

export interface QuickSimPopoverProps {
  onClose: () => void;
  onOpenPlayerSettings?: () => void;
  onRobotAction?: (action: 'upright-robot' | 'return-to-spawn') => void;
  onDirectParamsChange?: (patch: Partial<RobotParameters>) => void;
  profileIdOverride?: string;
  controlSourceOverride?: ControlSource;
  mcuRuntimeOverride?: McuRuntimeTelemetry;
  mcuBoardsOverride?: McuBoardTelemetry[];
  capabilitiesOverride?: Partial<EngineCapabilities>;
  maxHeightPx?: number;
  className?: string;
}

/** Retains applied direct-drive tuning across popover open/close cycles and F5 reloads. */
let sessionDirectParams: RobotParameters = resolveHydratedDirectParams(
  readUserPreferences().directControlParams,
);

const DEFAULT_MCU_SUPPLY_VOLTAGE_V = 25.2;
const DEFAULT_MCU_BATTERY_RESISTANCE_MOHM = 40;

let sessionMcuSupplyVoltageV =
  readUserPreferences().mcuSupplyVoltageV ?? DEFAULT_MCU_SUPPLY_VOLTAGE_V;
let sessionMcuBatteryResistanceMilliOhm =
  readUserPreferences().mcuBatteryResistanceMOhm ?? DEFAULT_MCU_BATTERY_RESISTANCE_MOHM;

type QuickKeybindAction = keyof Omit<NativeKeyBindingsConfig, 'openOscilloscope'>;

const KEYBIND_ACTION_KEYS: Record<keyof NativeKeyBindingsConfig, string> = {
  moveForward: 'keyBindings.Forward',
  moveBackward: 'keyBindings.Backward',
  moveLeft: 'keyBindings.StrafeLeft',
  moveRight: 'keyBindings.StrafeRight',
  spinTop: 'keyBindings.SpinCcw',
  spinTopCcw: 'keyBindings.SpinCcw',
  spinTopCw: 'keyBindings.SpinCw',
  jump: 'keyBindings.Jump',
  crouchFold: 'keyBindings.Fold',
  fold: 'keyBindings.Fold',
  unfold: 'keyBindings.Unfold',
  legLow: 'keyBindings.LegLow',
  legMiddle: 'keyBindings.LegMiddle',
  legHigh: 'keyBindings.LegHigh',
  superCap: 'globalTopChrome.SuperCap',
  powerRuneInteract: 'keyBindings.PowerRune',
  quickBuyAmmo: 'keyBindings.QuickBuyAmmo',
  quickBuyHp: 'keyBindings.QuickBuyHp',
  quickRespawn: 'keyBindings.QuickRespawn',
  uprightRobot: 'globalTopChrome.RightRobot',
  toggleCursor: 'keyBindings.ToggleCursor',
  openSettings: 'keyBindings.OpenSettings',
  openVt13: 'keyBindings.OpenVt13',
  playerSettings: 'keyBindings.PlayerSettings',
  confirmAction: 'keyBindings.Confirm',
  cancelAction: 'keyBindings.Cancel',
  openOscilloscope: 'globalTopChrome.Oscilloscope',
};

/**
 * MCU realtime factor (RTF) status color thresholds:
 * - `>= 0.95`: green (`#36D97C`)
 * - `0.60..0.95`: gold (`#F4C461`)
 * - `< 0.60`: red (`#E63946`)
 */
export function getMcuRtfColor(rtf: number): string {
  if (!Number.isFinite(rtf) || rtf < 0.6) return SM_THEME.red;
  if (rtf < 0.95) return SM_THEME.gold;
  return SM_THEME.greenBright;
}

function resolvePickedElfFilePath(file: File): string {
  const desktopBridge =
    typeof globalThis !== 'undefined'
      ? (globalThis as unknown as {
          simmasterDesktop?: { getPathForFile?: (f: File) => string };
        }).simmasterDesktop
      : undefined;
  const fromBridge = desktopBridge?.getPathForFile?.(file);
  if (typeof fromBridge === 'string' && fromBridge.trim().length > 0) {
    return fromBridge.trim();
  }
  const withPath = file as File & { path?: string };
  if (typeof withPath.path === 'string' && withPath.path.trim().length > 0) {
    return withPath.path.trim();
  }
  return file.name;
}

function formatKeyShort(code: string | undefined): string {
  if (!code) return '—';
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  if (code === 'ShiftLeft' || code === 'ShiftRight') return 'Shift';
  if (code === 'ControlLeft' || code === 'ControlRight') return 'Ctrl';
  if (code === 'AltLeft' || code === 'AltRight') return 'Alt';
  return code === 'Space' ? 'Space' : code;
}

/**
 * Top-right Quick Robot & Controls popover:
 * manifest-driven robot & fold capabilities, live keybinds / MCU simulation,
 * visible greyed-out algorithm peripherals with desktop hover tip, and uniform cyan sliders.
 */
export function QuickSimPopover({
  onClose,
  onRobotAction,
  onDirectParamsChange,
  profileIdOverride,
  controlSourceOverride,
  mcuRuntimeOverride,
  mcuBoardsOverride,
  capabilitiesOverride,
  maxHeightPx,
  className = '',
}: QuickSimPopoverProps) {
  const { t, language } = useI18n();
  const screen = useAppStore((s) => s.screen);
  const robotCatalog = useAppStore((s) => s.robotCatalog);
  const storeProfileId = useAppStore((s) => s.selectedProfileId);
  const selectedProfileId = profileIdOverride ?? storeProfileId;
  const selectedTeam = useAppStore((s) => s.selectedTeam);
  const selectedRobotId = useAppStore((s) => s.selectedRobotId);
  const matchSnapshot = useAppStore((s) => s.matchSnapshot);
  const storeControlSource = useAppStore((s) => s.controlSource);
  const controlSource = controlSourceOverride ?? storeControlSource;
  const storeCapabilities = useAppStore((s) => s.capabilities);
  const capabilities = capabilitiesOverride
    ? { ...storeCapabilities, ...capabilitiesOverride }
    : storeCapabilities;
  const mcuBackend = useAppStore(selectSessionMcuBackend);
  const setMcuBackend = useAppStore((s) => s.setMcuBackend);
  const canControl = useAppStore((s) => s.lease.isSelfActiveController);
  const storeMcuRuntime = useAppStore((s) => s.mcuRuntime);
  const mcuRuntime = mcuRuntimeOverride ?? storeMcuRuntime;
  const storeMcuBoards = useAppStore((s) => s.mcuBoards);
  const mcuBoards = mcuBoardsOverride ?? storeMcuBoards;
  const sensorsStatus = useAppStore((s) => s.sensorsStatus);
  const sensorsPending = useAppStore((s) => s.sensorsPending);
  const keyBindings = useAppStore((s) => s.keyBindings);
  const lobbyRules = useAppStore((s) => s.lobbyRules);
  const openOverlays = useAppStore((s) => s.openOverlays);
  const commands = useAppStore((s) => s.commands);

  const setSelectedProfileId = useAppStore((s) => s.setSelectedProfileId);
  const setControlSource = useAppStore((s) => s.setControlSource);
  const patchSensorsStatus = useAppStore((s) => s.patchSensorsStatus);
  const setKeyBinding = useAppStore((s) => s.setKeyBinding);
  const resetKeyBindings = useAppStore((s) => s.resetKeyBindings);
  const toggleOverlay = useAppStore((s) => s.toggleOverlay);
  const pushToast = useAppStore((s) => s.pushToast);

  const [capturingKey, setCapturingKey] = useState<QuickKeybindAction | null>(null);
  const [params, setParams] = useState<RobotParameters>(() => {
    const saved = readUserPreferences().directControlParams;
    const hydrated = saved ? resolveHydratedDirectParams(saved) : { ...DEFAULT_ROBOT_PARAMETERS };
    sessionDirectParams = hydrated;
    return hydrated;
  });
  const [mcuSupplyVoltageV, setMcuSupplyVoltageV] = useState<number>(() => {
    const saved = readUserPreferences().mcuSupplyVoltageV;
    const initial =
      saved ?? simMasterRuntime?.engineBridge?.getMcuSupplyVoltage?.() ?? DEFAULT_MCU_SUPPLY_VOLTAGE_V;
    sessionMcuSupplyVoltageV = initial;
    return initial;
  });
  const [mcuBatteryResistanceMilliOhm, setMcuBatteryResistanceMilliOhm] = useState<number>(() => {
    const saved = readUserPreferences().mcuBatteryResistanceMOhm;
    const bridgeExt = simMasterRuntime?.engineBridge as
      | { getMcuBatteryResistanceMilliOhm?: () => number }
      | undefined;
    const initial =
      saved ?? bridgeExt?.getMcuBatteryResistanceMilliOhm?.() ?? DEFAULT_MCU_BATTERY_RESISTANCE_MOHM;
    sessionMcuBatteryResistanceMilliOhm = initial;
    return initial;
  });
  // Until the user edits, the path belongs to live board telemetry. SWD can
  // replace the active image while this drawer is open.
  const [flash, setFlash] = useState<{ profileId: string; boardId: string; path?: string } | null>(null);
  const drawer = flash?.profileId === selectedProfileId ? flash : null;
  const [busyBoardId, setBusyBoardId] = useState<string | null>(null);
  const [refreshingWslDistros, setRefreshingWslDistros] = useState(false);
  const elfPickerRef = useRef<HTMLInputElement | null>(null);
  const elfPickerBoardRef = useRef<{ profileId: string; boardId: string } | null>(null);

  const isLoggedInRobot = selectedTeam !== 'spectator' && selectedRobotId > 0;
  const activeRobot = robotCatalog.find((r) => r.profileId === selectedProfileId) ?? robotCatalog[0];
  const hasJumpCap = Boolean(activeRobot?.canJump);
  const hasFoldCap = Boolean(activeRobot?.hasFold);
  const hasLegsCap = Boolean(activeRobot?.hasLegs);
  const sensorsUnlocked = capabilities.canBridgeWslSensors;
  const mcuUnlocked = capabilities.availableMcuBackends.length > 0;
  const electronEngineConnecting = Boolean(
    capabilities.isElectronShell && !capabilities.localEngineConnected,
  );
  const mcuClickable = mcuUnlocked || electronEngineConnecting;
  // Browsers keep the desktop handoff. A connecting shell can still retry.
  const showModeSelector = mcuClickable || !capabilities.isElectronShell;
  const orderedMcuBoards = sortMcuBoardsUpperFirst(mcuBoards);
  const isVehicleSwitchLocked =
    matchSnapshot?.stage === MatchStage.InProgress ||
    matchSnapshot?.stage === MatchStage.Paused;

  const engineOsPlatform = simMasterRuntime?.localEngine?.getSnapshot?.()?.osPlatform;
  const showWslRow =
    engineOsPlatform != null
      ? engineOsPlatform === 'windows' || sensorsStatus.availableWslDistros.length > 0
      : undefined;

  let headerRateText = t('web.topChrome.mcuStarting');
  let headerRateColor: string = SM_THEME.gold;
  if (mcuRuntime.phase === 'running') {
    headerRateText = `${mcuRuntime.rtf.toFixed(2)}×`;
    headerRateColor = getMcuRtfColor(mcuRuntime.rtf);
  } else if (mcuRuntime.phase === 'error') {
    headerRateText = t('web.topChrome.mcuError');
    headerRateColor = SM_THEME.red;
  } else if (!mcuRuntimeOverride && mcuBoardsOverride) {
    const runningBoardOverride = mcuBoardsOverride.find((b) => b.running);
    if (runningBoardOverride) {
      headerRateText = `${runningBoardOverride.simSpeedRatio.toFixed(2)}×`;
      headerRateColor = getMcuRtfColor(runningBoardOverride.simSpeedRatio);
    }
  }
  const headerLoadText =
    mcuRuntime.loadPct >= 0 ? t('globalTopChrome.LoadPct', mcuRuntime.loadPct) : t('globalTopChrome.LoadEmpty');
  const headerCpuText =
    mcuRuntime.systemCpuPct >= 0 ? `CPU ${Math.round(mcuRuntime.systemCpuPct)}%` : 'CPU --';

  const handleRefreshWslDistros = async () => {
    if (refreshingWslDistros) return;
    setRefreshingWslDistros(true);
    try {
      await simMasterRuntime?.engineBridge?.refreshWslDistros?.();
    } finally {
      setRefreshingWslDistros(false);
    }
  };

  const handleFlashFirmware = async (boardId: string, path: string) => {
    const targetPath = path.trim();
    if (!targetPath) {
      pushToast('warning', t('mcu.FirmwarePath'), 3000, 'mcu:firmware-path');
      return;
    }
    setBusyBoardId(boardId);
    try {
      const boards = await simMasterRuntime.engineBridge.loadMcuFirmware(selectedProfileId, boardId, targetPath);
      const updated = boards?.find((board) => board.boardId === boardId);
      if (updated && !updated.faultText) {
        setFlash((cur) => cur?.profileId === selectedProfileId && cur.boardId === boardId ? null : cur);
      }
    } finally {
      setBusyBoardId((cur) => (cur === boardId ? null : cur));
    }
  };

  const handleElfFileSelected = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    const target = elfPickerBoardRef.current;
    elfPickerBoardRef.current = null;
    e.target.value = '';
    if (!file || !target || target.profileId !== selectedProfileId || target.boardId !== drawer?.boardId) return;
    const resolvedPath = resolvePickedElfFilePath(file);
    setFlash({ ...target, path: resolvedPath });
    const looksLikeFullPath = /[\\/]/.test(resolvedPath);
    if (looksLikeFullPath) {
      void handleFlashFirmware(target.boardId, resolvedPath);
    } else {
      pushToast('info', t('mcu.AbsolutePath'), 3600, 'mcu:firmware-path');
    }
  };

  const handleRestoreDefaultFirmware = async (boardId: string) => {
    setBusyBoardId(boardId);
    try {
      await simMasterRuntime.engineBridge.restoreDefaultMcuFirmware(boardId);
    } finally {
      setBusyBoardId((cur) => (cur === boardId ? null : cur));
    }
  };

  const handleClearBoardStorage = async (boardId: string) => {
    setBusyBoardId(boardId);
    try {
      await simMasterRuntime.engineBridge.clearMcuBoardStorage(boardId);
    } finally {
      setBusyBoardId((cur) => (cur === boardId ? null : cur));
    }
  };

  const handleProfileChange = (nextProfileId: string) => {
    if (isVehicleSwitchLocked || nextProfileId === selectedProfileId) return;
    const isLoggedIn = selectedTeam !== 'spectator' && selectedRobotId > 0;
    if (screen !== 'arena' || !isLoggedIn) {
      setSelectedProfileId(nextProfileId);
      return;
    }

    const session = simMasterRuntime?.session;
    const referee = session?.getRefereeEngine?.();
    const stage = referee?.currentStage ?? matchSnapshot?.stage ?? MatchStage.NotStarted;
    if (stage === MatchStage.InProgress || stage === MatchStage.Paused) return;

    if (commands.switchPlayerRobot) {
      void commands.switchPlayerRobot({
        team: selectedTeam,
        robotId: selectedRobotId,
        profileId: nextProfileId,
        controlSource,
      });
      return;
    }

    setSelectedProfileId(nextProfileId);
    simMasterRuntime?.multiplayer?.selectVehicle?.(nextProfileId, selectedRobotId);
    if (typeof session?.setLocalPlayerSeat === 'function') {
      void session.setLocalPlayerSeat(selectedRobotId, nextProfileId).then(() => {
        const latest = session.getLatestMatchSnapshot();
        if (latest) useAppStore.getState().setMatchSnapshot(latest);
      });
    } else if (referee) {
      referee.setRobotProfile(selectedRobotId, nextProfileId);
      const sessionExt = session as unknown as { localProfileId?: string };
      sessionExt.localProfileId = nextProfileId;
      session?.setRemotePlayerOnline?.(selectedRobotId, true, nextProfileId);
      const latest = session?.getLatestMatchSnapshot?.();
      if (latest) useAppStore.getState().setMatchSnapshot(latest);
    }
  };

  const handleWakeup = () => invokeLocalClientWakeup(commands, pushToast, language === 'en-US');
  const handleDownload = () => notifyDesktopClientDownload(pushToast, language === 'en-US');

  useEffect(() => {
    if (!capturingKey) return;
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      e.stopPropagation();
      if (e.key === 'Escape' || e.code === 'Escape') {
        setCapturingKey(null);
        return;
      }
      const { swappedWith } = setKeyBinding(capturingKey, e.code);
      if (swappedWith) {
        const labelKey = KEYBIND_ACTION_KEYS[swappedWith];
        pushToast('info', t('keyBindings.Swapped', t(labelKey)), 2400, 'settings:keybind');
      }
      setCapturingKey(null);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [capturingKey, setKeyBinding, pushToast, t]);

  const patchParams = (patch: Partial<RobotParameters>) => {
    setParams((prev) => {
      const next = { ...prev, ...patch };
      sessionDirectParams = next;
      patchUserPreferences({ directControlParams: next });
      const mcuLivePatch: {
        wheelFriction?: number;
        chassisUnlimitedPower?: boolean;
        superCapEnabled?: boolean;
        muzzleSpeedRangeMps?: number;
        ballisticDispersionDistM?: number;
      } = {};
      if (patch.wheelFriction !== undefined) mcuLivePatch.wheelFriction = patch.wheelFriction;
      if (patch.chassisUnlimitedPower !== undefined) {
        mcuLivePatch.chassisUnlimitedPower = patch.chassisUnlimitedPower;
      }
      if (patch.superCapEnabled !== undefined) mcuLivePatch.superCapEnabled = patch.superCapEnabled;
      if (patch.projectileSpeedRangeMps !== undefined) {
        mcuLivePatch.muzzleSpeedRangeMps = patch.projectileSpeedRangeMps;
      }
      if (patch.dispersionDistanceM !== undefined) {
        mcuLivePatch.ballisticDispersionDistM = patch.dispersionDistanceM;
      }
      if (Object.keys(mcuLivePatch).length > 0) {
        simMasterRuntime?.engineBridge?.setMcuElectricalConfig?.(mcuLivePatch);
      }
      if (onDirectParamsChange) {
        onDirectParamsChange(patch);
      } else {
        void commands.updateRobotParams?.(patch);
      }
      return next;
    });
  };

  const resetDriveParams = () => {
    patchParams({
      directControlMoveSpeedMps: DEFAULT_ROBOT_PARAMETERS.directControlMoveSpeedMps,
      directControlSpinRateRadS: DEFAULT_ROBOT_PARAMETERS.directControlSpinRateRadS,
      directControlMoveAccelMps2: DEFAULT_ROBOT_PARAMETERS.directControlMoveAccelMps2,
      directControlSpinAccelRadS2: DEFAULT_ROBOT_PARAMETERS.directControlSpinAccelRadS2,
      jumpHeightM: DEFAULT_ROBOT_PARAMETERS.jumpHeightM,
      wheelFriction: DEFAULT_ROBOT_PARAMETERS.wheelFriction,
      superCapEnabled: DEFAULT_ROBOT_PARAMETERS.superCapEnabled,
      chassisUnlimitedPower: DEFAULT_ROBOT_PARAMETERS.chassisUnlimitedPower,
    });
  };

  const resetLauncherParams = () => {
    patchParams({
      projectileMuzzleSpeedMps: DEFAULT_ROBOT_PARAMETERS.projectileMuzzleSpeedMps,
      directControlFireRateHz: DEFAULT_ROBOT_PARAMETERS.directControlFireRateHz,
      projectileSpeedRangeMps: DEFAULT_ROBOT_PARAMETERS.projectileSpeedRangeMps,
      dispersionDistanceM: DEFAULT_ROBOT_PARAMETERS.dispersionDistanceM,
      directControlHeatProtectionEnabled: DEFAULT_ROBOT_PARAMETERS.directControlHeatProtectionEnabled,
    });
  };

  const resetAimParams = () => {
    patchParams({
      autoAimMode: DEFAULT_ROBOT_PARAMETERS.autoAimMode,
      autoAimFovDeg: DEFAULT_ROBOT_PARAMETERS.autoAimFovDeg,
    });
  };

  const updateMcuSupplyVoltage = (nextVoltageV: number) => {
    setMcuSupplyVoltageV(nextVoltageV);
    sessionMcuSupplyVoltageV = nextVoltageV;
    patchUserPreferences({ mcuSupplyVoltageV: nextVoltageV });
    simMasterRuntime?.engineBridge?.setMcuSupplyVoltage?.(nextVoltageV);
  };

  const updateMcuWheelFriction = (wheelFriction: number) => {
    patchParams({ wheelFriction });
  };

  const updateMcuBatteryResistance = (nextResistanceMilliOhm: number) => {
    const clamped = Math.max(0, Math.min(100, Math.round(nextResistanceMilliOhm)));
    setMcuBatteryResistanceMilliOhm(clamped);
    sessionMcuBatteryResistanceMilliOhm = clamped;
    patchUserPreferences({ mcuBatteryResistanceMOhm: clamped });
    simMasterRuntime?.engineBridge?.setMcuElectricalConfig?.({
      batteryResistanceMilliOhm: clamped,
    });
  };

  const resetMcuEnergyParams = () => {
    setMcuSupplyVoltageV(DEFAULT_MCU_SUPPLY_VOLTAGE_V);
    sessionMcuSupplyVoltageV = DEFAULT_MCU_SUPPLY_VOLTAGE_V;
    setMcuBatteryResistanceMilliOhm(DEFAULT_MCU_BATTERY_RESISTANCE_MOHM);
    sessionMcuBatteryResistanceMilliOhm = DEFAULT_MCU_BATTERY_RESISTANCE_MOHM;
    patchUserPreferences({
      mcuSupplyVoltageV: DEFAULT_MCU_SUPPLY_VOLTAGE_V,
      mcuBatteryResistanceMOhm: DEFAULT_MCU_BATTERY_RESISTANCE_MOHM,
    });
    simMasterRuntime?.engineBridge?.setMcuElectricalConfig?.({
      supplyVoltageV: DEFAULT_MCU_SUPPLY_VOLTAGE_V,
      batteryResistanceMilliOhm: DEFAULT_MCU_BATTERY_RESISTANCE_MOHM,
      wheelFriction: DEFAULT_ROBOT_PARAMETERS.wheelFriction,
      superCapEnabled: DEFAULT_ROBOT_PARAMETERS.superCapEnabled,
      chassisUnlimitedPower: DEFAULT_ROBOT_PARAMETERS.chassisUnlimitedPower,
    });
    patchParams({
      wheelFriction: DEFAULT_ROBOT_PARAMETERS.wheelFriction,
      superCapEnabled: DEFAULT_ROBOT_PARAMETERS.superCapEnabled,
      chassisUnlimitedPower: DEFAULT_ROBOT_PARAMETERS.chassisUnlimitedPower,
    });
  };

  const resetMcuSpreadParams = () => {
    patchParams({
      projectileSpeedRangeMps: DEFAULT_ROBOT_PARAMETERS.projectileSpeedRangeMps,
      dispersionDistanceM: DEFAULT_ROBOT_PARAMETERS.dispersionDistanceM,
    });
  };

  const updateSensors = (patch: Partial<typeof sensorsStatus>) => {
    if (!sensorsUnlocked) return;
    const isTogglePatch =
      patch.enabled !== undefined ||
      patch.cdcSerialEnabled !== undefined ||
      patch.mid360UdpEnabled !== undefined;
    if (!isTogglePatch) {
      patchSensorsStatus(patch);
    }
    if (!commands.updateSensorsConfig) {
      if (isTogglePatch) patchSensorsStatus(patch);
      return;
    }
    return commands.updateSensorsConfig(patch);
  };

  const resolveKeyCode = (action: QuickKeybindAction): string | undefined => {
    if (action === 'spinTopCcw') {
      return keyBindings.spinTopCcw ?? keyBindings.spinTop ?? NATIVE_KEY_BINDINGS.spinTopCcw;
    }
    return keyBindings[action] ?? NATIVE_KEY_BINDINGS[action];
  };

  const renderKeyCap = (
    action: QuickKeybindAction,
    accent: 'primary' | 'cyan' | 'gold' = 'primary',
    minWidth = 34
  ) => {
    const listening = capturingKey === action;
    const color = accent === 'cyan' ? '#7CE6FC' : accent === 'gold' ? '#F4C461' : '#EFF5FC';
    return (
      <button
        type="button"
        data-keybind-cap={action}
        onClick={() => setCapturingKey(listening ? null : action)}
        className={`h-[24px] px-1.5 rounded-[3px] border text-[10.5px] font-bold font-mono cursor-pointer transition-colors ${
          listening
            ? 'bg-[#F4A261]/24 border-[#F4A261] text-[#FFE8C8] animate-pulse'
            : 'bg-[#172436] border-[#446284] hover:border-[#00B4D8]'
        }`}
        style={{ minWidth, color: listening ? undefined : color }}
        title={t('keyBindings.Remap')}
      >
        {listening ? t('settings.PressKey') : formatKeyShort(resolveKeyCode(action))}
      </button>
    );
  };

  return (
    <ArenaChamferFrame
      cutSize={10}
      accentEdge="top"
      accentColor={SM_THEME.blue}
      showBrackets
      style={maxHeightPx ? { maxHeight: `${maxHeightPx}px` } : undefined}
      className={`w-[420px] max-w-[94vw] ${maxHeightPx ? '' : 'max-h-[calc(100vh-92px)]'} flex flex-col p-3 ${className}`}
      data-quick-sim-popover
      {...robotZipDrop(commands.importRobotZip)}
      data-keybind-capturing={capturingKey ? 'true' : undefined}
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-[#253852]">
        <span className="text-[13px] font-bold text-[#F1F6FC] whitespace-nowrap">{t('globalTopChrome.RobotControls')}</span>
        <div className="flex items-center gap-2 min-w-0">
          {controlSource === 'mcu' && (
            <div
              className="bg-[#101C2B]/85 border border-[#344C68] rounded-[3px] px-[7px] py-[2px] flex items-center gap-1.5 font-mono text-[10.5px] tabular-nums whitespace-nowrap"
              data-mcu-telemetry-pill
            >
              <span
                className="font-semibold"
                style={{ color: headerRateColor }}
                data-mcu-header-rate
              >
                {headerRateText}
              </span>
              <span className="text-[#5D7B9B]">·</span>
              <span className="text-[#7CE6FC]" data-mcu-header-load>
                {headerLoadText}
              </span>
              <span className="text-[#5D7B9B]">·</span>
              <span className="text-[#7CE6FC]" data-mcu-header-cpu>
                {headerCpuText}
              </span>
            </div>
          )}
          <button type="button" onClick={onClose} className="p-0.5 text-[#95ABC6] hover:text-white cursor-pointer shrink-0" data-quick-sim-close aria-label={t('globalTopChrome.CloseRobotControls')}>
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Scrollable Body */}
      <div className="mt-2 flex-1 overflow-y-auto sm-scroll pr-1 space-y-2.5 text-xs">
        {/* SECTION 1: Active Robot */}
        <section className="space-y-1">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5">
              <span className="text-[11px] font-semibold text-[#DCE8F5]">{t('globalTopChrome.CurrentRobot')}</span>
              {isVehicleSwitchLocked && (
                <span className="text-[10px] text-[#F4A261]">{t('globalTopChrome.MatchLock')}</span>
              )}
            </div>
          </div>
          <select
            data-quick-sim-profile
            aria-label={t('globalTopChrome.CurrentRobot')}
            value={selectedProfileId}
            disabled={isVehicleSwitchLocked}
            onChange={(e) => handleProfileChange(e.target.value)}
            className="w-full h-[28px] px-2 rounded-[3px] bg-[#0E1624] border border-[#304663] text-[11.5px] text-[#F1F6FC] focus:outline-none focus:border-[#00D4FF] disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {robotCatalog.map((r) => (
              <option key={r.profileId} value={r.profileId}>
                {r.displayNameOverride ?? (r.displayNameKey ? t(r.displayNameKey) : r.profileId)}
              </option>
            ))}
          </select>
        </section>

        <div className="h-px bg-[#253852]/80" />

        {/* SECTION 2: Control Mode & Keybinds / Boards */}
        <section className="space-y-1.5">
          {showModeSelector && (
            <>
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold text-[#DCE8F5]">{t('globalTopChrome.InputMode')}</span>
                {!lobbyRules.allowDirectControl && <span className="text-[10px] text-[#F4A261]">{t('globalTopChrome.DirectControlDisabled')}</span>}
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  data-quick-sim-mode="direct"
                  onClick={() => setControlSource('direct')}
                  className={`h-[28px] rounded-[3px] border text-[11.5px] font-semibold cursor-pointer transition-colors ${
                    controlSource === 'direct'
                      ? 'bg-[#00B4D8]/24 border-[#00B4D8] text-white shadow-[inset_0_1px_0_rgba(124,230,252,0.28),0_0_10px_rgba(0,180,216,0.22)]'
                      : 'bg-[#070C15]/60 border-[#2E435E] text-[#A6BCD4] hover:border-[#4A6B92] hover:text-white'
                  }`}
                >
                  {t('createRoom.DirectControl')}
                </button>
                <div className="w-full min-w-0 flex">
                  <DesktopClientHoverTip
                    disabled={!mcuUnlocked && !capabilities.isElectronShell}
                    placement="left"
                    description={t('mcu.DesktopRequired')}
                    onWakeup={handleWakeup}
                    onDownload={handleDownload}
                    className="w-full"
                  >
                    <button
                      type="button"
                      data-quick-sim-mode="mcu"
                      aria-disabled={!mcuClickable ? true : undefined}
                      title={electronEngineConnecting ? t('mcu.Connect') : undefined}
                      onClick={() => {
                        if (mcuUnlocked) {
                          setControlSource('mcu');
                          return;
                        }
                        if (electronEngineConnecting) {
                          pushToast('info', t('mcu.Connecting'), 3000, 'mcu:hil-status');
                          void simMasterRuntime?.engineBridge
                            ?.ensureElectronEngineConnected?.(8000)
                            .then((connected) => {
                              const latest = useAppStore.getState();
                              if (connected && latest.capabilities.availableMcuBackends.length > 0) {
                                latest.setControlSource('mcu');
                              } else {
                                latest.pushToast(
                                  'warning',
                                  t('mcu.EngineUnavailable'),
                                  3200,
                                  'mcu:hil-status',
                                );
                              }
                            });
                        }
                      }}
                      className={`w-full h-[28px] rounded-[3px] border text-[11.5px] font-semibold transition-colors ${
                        !mcuClickable
                          ? 'bg-[#181E29]/80 border-[#2B3544] text-[#687A90] opacity-60 cursor-not-allowed'
                          : controlSource === 'mcu'
                            ? 'bg-[#00B4D8]/24 border-[#00B4D8] text-white shadow-[inset_0_1px_0_rgba(124,230,252,0.28),0_0_10px_rgba(0,180,216,0.22)] cursor-pointer'
                            : 'bg-[#070C15]/60 border-[#2E435E] text-[#A6BCD4] hover:border-[#4A6B92] hover:text-white cursor-pointer'
                      }`}
                    >
                      {t('globalTopChrome.McuSimulation')}
                    </button>
                  </DesktopClientHoverTip>
                </div>
              </div>
            </>
          )}

          {controlSource === 'direct' ? (
            <div className="p-2 rounded-[4px] bg-[#070C15]/85 border border-[#2C425E] space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-[11.5px] font-semibold text-[#EEF4FC]">{t('globalTopChrome.KeyBindings')}</span>
                <button type="button" onClick={resetKeyBindings} className="text-[10.5px] text-[#7CE6FC] hover:underline cursor-pointer">{t('settings.Defaults')}</button>
              </div>
              <div className="grid grid-cols-2 gap-2 items-center">
                <div className="flex flex-col items-center gap-1">
                  {renderKeyCap('moveForward', 'primary', 32)}
                  <div className="flex items-center gap-1">
                    {renderKeyCap('moveLeft', 'primary', 32)}
                    {renderKeyCap('moveBackward', 'primary', 32)}
                    {renderKeyCap('moveRight', 'primary', 32)}
                  </div>
                  <span className="text-[10px] text-[#95ABC6]">{t('globalTopChrome.Movement')}</span>
                </div>
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2"><span className="text-[11px] text-[#B4C6DA]">{t('keyBindings.SpinCcw')}</span>{renderKeyCap('spinTopCcw', 'cyan', 58)}</div>
                  <div className="flex items-center justify-between gap-2"><span className="text-[11px] text-[#B4C6DA]">{t('keyBindings.SpinCw')}</span>{renderKeyCap('spinTopCw', 'cyan', 58)}</div>
                  {hasJumpCap && <div className="flex items-center justify-between gap-2"><span className="text-[11px] text-[#B4C6DA]">{t('keyBindings.Jump')}</span>{renderKeyCap('jump', 'gold', 58)}</div>}
                </div>
              </div>
              {hasFoldCap && (
                <div className="grid grid-cols-2 gap-2 pt-1 border-t border-[#1C2F47]">
                  <div className="flex items-center justify-center gap-2"><span className="text-[11px] text-[#B4C6DA]">{t('keyBindings.Fold')}</span>{renderKeyCap('fold', 'gold', 38)}</div>
                  <div className="flex items-center justify-center gap-2"><span className="text-[11px] text-[#B4C6DA]">{t('keyBindings.Unfold')}</span>{renderKeyCap('unfold', 'gold', 38)}</div>
                </div>
              )}
              {hasLegsCap && (
                <div className="grid grid-cols-3 gap-1.5 pt-1 border-t border-[#1C2F47]">
                  <div className="flex items-center justify-center gap-1.5"><span className="text-[11px] text-[#B4C6DA]">{t('keyBindings.LegLow')}</span>{renderKeyCap('legLow', 'gold', 34)}</div>
                  <div className="flex items-center justify-center gap-1.5"><span className="text-[11px] text-[#B4C6DA]">{t('keyBindings.LegMiddle')}</span>{renderKeyCap('legMiddle', 'gold', 34)}</div>
                  <div className="flex items-center justify-center gap-1.5"><span className="text-[11px] text-[#B4C6DA]">{t('keyBindings.LegHigh')}</span>{renderKeyCap('legHigh', 'gold', 34)}</div>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-1.5">
              {capabilities.availableMcuBackends.length > 1 && (
                <div className="flex items-center gap-3" data-mcu-backends>
                  <span className="shrink-0 text-[11px] font-semibold text-[#DCE8F5]">{t('mcu.Backend')}</span>
                  <NativeSegmentedSelector
                    value={mcuBackend}
                    height={28}
                    options={capabilities.availableMcuBackends.map((id) => ({
                      value: id,
                      label: MCU_BACKEND_LABELS[id],
                      disabled: !canControl || !!busyBoardId || mcuRuntime.phase === 'starting',
                      title: id === mcuBackend ? undefined : t('mcu.RestartOnSwitch'),
                    }))}
                    onChange={setMcuBackend}
                  />
                </div>
              )}
              <input
                ref={elfPickerRef}
                type="file"
                accept=".elf"
                className="hidden"
                aria-label={t('mcu.ChooseElf')}
                onChange={handleElfFileSelected}
              />
              {orderedMcuBoards.length === 0 ? (
                mcuRuntime.phase === 'error' ? (
                  <div
                    className="p-2.5 rounded-[4px] bg-[#E63946]/15 border border-[#E63946]/70 flex items-start gap-2 text-[11px] text-[#FFB2B9]"
                    data-mcu-error-banner
                  >
                    <AlertTriangle className="w-3.5 h-3.5 text-[#E63946] shrink-0 mt-0.5" />
                    <span>{mcuRuntime.error || t('mcu.StartFailed')}</span>
                  </div>
                ) : (
                  <div
                    className="p-2.5 rounded-[4px] bg-[#070C15]/85 border border-[#2C425E] flex items-center gap-2 text-[11px] text-[#F4C461]"
                    data-mcu-starting-banner
                  >
                    <span className="w-2 h-2 rounded-full bg-[#F4C461] animate-pulse shrink-0" />
                    <span>{t('mcu.Starting')}</span>
                  </div>
                )
              ) : (
                orderedMcuBoards.map((board) => (
                  <McuBoardCard
                    key={board.boardId}
                    board={board}
                    isStarting={mcuRuntime.phase === 'starting' || mcuRuntime.phase === 'idle'}
                    disabled={busyBoardId === board.boardId}
                    activeFlashBoardId={drawer?.boardId ?? null}
                    elfPathDraft={drawer?.path ?? board.firmwarePath ?? ''}
                    onElfPathChange={(path) => setFlash({ profileId: selectedProfileId, boardId: board.boardId, path })}
                    onToggleFlashDrawer={(boardId) => {
                      setFlash(drawer?.boardId === boardId ? null : { profileId: selectedProfileId, boardId });
                    }}
                    onPickElfFile={(boardId) => {
                      elfPickerBoardRef.current = { profileId: selectedProfileId, boardId };
                      elfPickerRef.current?.click();
                    }}
                    onSubmitFlashElf={(boardId) => void handleFlashFirmware(boardId, drawer?.path ?? board.firmwarePath ?? '')}
                    onResetBoard={(boardId) => void commands.restartMcuBoard?.(boardId)}
                    onRestoreFirmware={(boardId) => void handleRestoreDefaultFirmware(boardId)}
                    onClearStorage={(boardId) => void handleClearBoardStorage(boardId)}
                    onToggleGdb={capabilities.canUseOpenOcd ? (boardId, enabled) => void commands.toggleMcuGdb?.(boardId, enabled) : undefined}
                  />
                ))
              )}
            </div>
          )}
        </section>

        {/* SECTION 3: Algorithm Peripherals (MCU simulation mode ONLY; hidden in direct control) */}
        {controlSource === 'mcu' && sensorsUnlocked && (
          <>
            <div className="h-px bg-[#253852]" />

            <AlgorithmPeripheralsSection
              sensorsStatus={sensorsStatus}
              pendingTransitions={sensorsPending}
              unlocked={sensorsUnlocked}
              profileId={selectedProfileId}
              showWslRow={showWslRow}
              refreshingWslDistros={refreshingWslDistros}
              onConfigure={updateSensors}
              onRefreshWslDistros={() => void handleRefreshWslDistros()}
              onWakeupDesktop={handleWakeup}
              onDownloadDesktop={handleDownload}
              onCopyNotice={(txt) => pushToast('success', t('globalTopChrome.Copied', txt), 2200, 'sim:copy')}
            />
          </>
        )}

        <div className="h-px bg-[#253852]" />

        {/* SECTION 4: Categorized Parameter Cards (1:1 Native grouping & uniform alignment) */}
        <section className="space-y-2">
          <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[#EEF4FC]">
            <Sliders className="w-3.5 h-3.5 text-[#7CE6FC]" />
            <span>{controlSource === 'direct' ? t('globalTopChrome.DirectParamSettings') : t('globalTopChrome.SimParamSettings')}</span>
          </div>

          {controlSource === 'direct' ? (
            <div className="space-y-2">
              {/* Card 1: 直控运动 */}
              <div
                className="p-2.5 rounded-[4px] bg-[#070C15]/85 border border-[#2C425E] space-y-1.5"
                data-sim-card="drive"
              >
                <div className="flex items-center justify-between">
                  <span className="text-[11.5px] font-semibold text-[#EEF4FC]">{t('globalTopChrome.DirectControl')}</span>
                  <button
                    type="button"
                    onClick={resetDriveParams}
                    className="text-[10.5px] text-[#7CE6FC] hover:underline cursor-pointer"
                  >
                    {t('settings.Defaults')}
                  </button>
                </div>
                <TacticalNumberSlider
                  label={t('globalTopChrome.MaxSpeed')}
                  labelClassName="!w-[76px]"
                  min={0.5}
                  max={6.0}
                  step={0.1}
                  precision={1}
                  unit="m/s"
                  value={params.directControlMoveSpeedMps}
                  onChange={(directControlMoveSpeedMps) => patchParams({ directControlMoveSpeedMps })}
                />
                <TacticalNumberSlider
                  label={t('globalTopChrome.SpinRate')}
                  labelClassName="!w-[76px]"
                  min={0}
                  max={25}
                  step={0.5}
                  precision={1}
                  unit="rad/s"
                  value={params.directControlSpinRateRadS}
                  onChange={(directControlSpinRateRadS) => patchParams({ directControlSpinRateRadS })}
                />
                <TacticalNumberSlider
                  label={t('globalTopChrome.MoveAccel')}
                  labelClassName="!w-[76px]"
                  min={1}
                  max={50}
                  step={1}
                  precision={0}
                  unit="m/s²"
                  value={params.directControlMoveAccelMps2}
                  onChange={(directControlMoveAccelMps2) => patchParams({ directControlMoveAccelMps2 })}
                />
                <TacticalNumberSlider
                  label={t('globalTopChrome.SpinAccel')}
                  labelClassName="!w-[76px]"
                  min={5}
                  max={300}
                  step={5}
                  precision={0}
                  unit="rad/s²"
                  value={params.directControlSpinAccelRadS2}
                  onChange={(directControlSpinAccelRadS2) => patchParams({ directControlSpinAccelRadS2 })}
                />
                {hasJumpCap && (
                  <TacticalNumberSlider
                    label={t('globalTopChrome.JumpHeight')}
                    labelClassName="!w-[76px]"
                    min={0.1}
                    max={1.0}
                    step={0.05}
                    precision={2}
                    unit="m"
                    value={params.jumpHeightM}
                    onChange={(jumpHeightM) => patchParams({ jumpHeightM })}
                  />
                )}
                <TacticalNumberSlider
                  label={t('globalTopChrome.WheelFriction')}
                  labelClassName="!w-[76px]"
                  min={0.01}
                  max={3.0}
                  step={0.05}
                  precision={2}
                  unit="μ"
                  value={params.wheelFriction}
                  onChange={(wheelFriction) => patchParams({ wheelFriction })}
                />
                <div className="pt-0.5 space-y-0.5">
                  <TacticalToggleSwitch
                    title={t('globalTopChrome.SuperCap')}
                    compact
                    checked={params.superCapEnabled}
                    onChange={(superCapEnabled) => patchParams({ superCapEnabled })}
                  />
                  <TacticalToggleSwitch
                    title={t('globalTopChrome.UnlimitedPower')}
                    compact
                    checked={params.chassisUnlimitedPower}
                    onChange={(chassisUnlimitedPower) => patchParams({ chassisUnlimitedPower })}
                  />
                </div>
              </div>

              {/* Card 2: 发射机构 */}
              <div
                className="p-2.5 rounded-[4px] bg-[#070C15]/85 border border-[#2C425E] space-y-1.5"
                data-sim-card="launcher"
              >
                <div className="flex items-center justify-between">
                  <span className="text-[11.5px] font-semibold text-[#EEF4FC]">{t('globalTopChrome.Launcher')}</span>
                  <button
                    type="button"
                    onClick={resetLauncherParams}
                    className="text-[10.5px] text-[#7CE6FC] hover:underline cursor-pointer"
                  >
                    {t('settings.Defaults')}
                  </button>
                </div>
                <TacticalNumberSlider
                  label={t('globalTopChrome.MuzzleSpeed')}
                  labelClassName="!w-[76px]"
                  min={10}
                  max={35}
                  step={0.5}
                  precision={1}
                  unit="m/s"
                  value={params.projectileMuzzleSpeedMps}
                  onChange={(projectileMuzzleSpeedMps) => patchParams({ projectileMuzzleSpeedMps })}
                />
                <TacticalNumberSlider
                  label={t('globalTopChrome.FireRate')}
                  labelClassName="!w-[76px]"
                  min={1}
                  max={30}
                  step={1}
                  precision={0}
                  unit="Hz"
                  value={params.directControlFireRateHz}
                  onChange={(directControlFireRateHz) => patchParams({ directControlFireRateHz })}
                />
                <TacticalNumberSlider
                  label={t('globalTopChrome.SpeedRange')}
                  labelClassName="!w-[76px]"
                  min={0}
                  max={5}
                  step={0.1}
                  precision={1}
                  unit="m/s"
                  value={params.projectileSpeedRangeMps}
                  onChange={(projectileSpeedRangeMps) => patchParams({ projectileSpeedRangeMps })}
                />
                <TacticalNumberSlider
                  label={t('globalTopChrome.Dispersion')}
                  labelClassName="!w-[76px]"
                  valueBoxClassName="w-[116px]"
                  min={0}
                  max={20}
                  step={1}
                  precision={0}
                  value={params.dispersionDistanceM}
                  formatDisplayValue={(v) => (v <= 0 ? t('globalTopChrome.NoSpread') : t('globalTopChrome.SmallPlateDistance', Math.round(v)))}
                  onChange={(dispersionDistanceM) => patchParams({ dispersionDistanceM })}
                />
                <TacticalToggleSwitch
                  title={t('globalTopChrome.HeatProtection')}
                  compact
                  checked={params.directControlHeatProtectionEnabled}
                  onChange={(directControlHeatProtectionEnabled) =>
                    patchParams({ directControlHeatProtectionEnabled })
                  }
                />
              </div>

              {/* Card 3: 瞄准设置 */}
              <div
                className="p-2.5 rounded-[4px] bg-[#070C15]/85 border border-[#2C425E] space-y-1.5"
                data-sim-card="aim"
              >
                <div className="flex items-center justify-between">
                  <span className="text-[11.5px] font-semibold text-[#EEF4FC]">{t('globalTopChrome.AimSettings')}</span>
                  <button
                    type="button"
                    onClick={resetAimParams}
                    className="text-[10.5px] text-[#7CE6FC] hover:underline cursor-pointer"
                  >
                    {t('settings.Defaults')}
                  </button>
                </div>
                <div className="flex items-center gap-2 min-h-[26px]">
                  <span className="shrink-0 w-[76px] text-[11.5px] text-[#C5D8EC] whitespace-nowrap">
                    {t('globalTopChrome.AutoAim')}
                  </span>
                  <div className="flex-1 min-w-0">
                    <NativeSegmentedSelector<AutoAimMode>
                      height={24}
                      value={params.autoAimMode}
                      options={[
                        { value: 'off', label: t('roomModels.Off') },
                        { value: 'enemy', label: t('globalTopChrome.Enemy') },
                        { value: 'both', label: t('globalTopChrome.Both') },
                      ]}
                      onChange={(autoAimMode) => patchParams({ autoAimMode })}
                    />
                  </div>
                </div>
                {params.autoAimMode !== 'off' && (
                  <TacticalNumberSlider
                    label={t('globalTopChrome.AutoAimFov')}
                    labelClassName="!w-[76px]"
                    min={10}
                    max={120}
                    step={1}
                    precision={0}
                    unit="°"
                    value={params.autoAimFovDeg}
                    onChange={(autoAimFovDeg) => patchParams({ autoAimFovDeg })}
                  />
                )}
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              {/* MCU Card 1: 底盘与能量 */}
              <div
                className="p-2.5 rounded-[4px] bg-[#070C15]/85 border border-[#2C425E] space-y-1.5"
                data-sim-card="mcu-energy"
              >
                <div className="flex items-center justify-between">
                  <span className="text-[11.5px] font-semibold text-[#EEF4FC]">{t('mcu.ChassisEnergy')}</span>
                  <button
                    type="button"
                    onClick={resetMcuEnergyParams}
                    className="text-[10.5px] text-[#7CE6FC] hover:underline cursor-pointer"
                  >
                    {t('settings.Defaults')}
                  </button>
                </div>
                <TacticalNumberSlider
                  label={t('globalTopChrome.WheelFriction')}
                  labelClassName="!w-[76px]"
                  min={0.01}
                  max={3.0}
                  step={0.05}
                  precision={2}
                  unit="μ"
                  value={params.wheelFriction}
                  onChange={updateMcuWheelFriction}
                />
                <TacticalNumberSlider
                  label={t('mcu.SupplyVoltage')}
                  labelClassName="!w-[76px]"
                  min={18}
                  max={26}
                  step={0.1}
                  precision={1}
                  unit="V"
                  value={mcuSupplyVoltageV}
                  onChange={updateMcuSupplyVoltage}
                />
                <TacticalNumberSlider
                  label={t('mcu.BatteryResistance')}
                  labelClassName="!w-[76px]"
                  min={0}
                  max={100}
                  step={1}
                  precision={0}
                  unit="mΩ"
                  value={mcuBatteryResistanceMilliOhm}
                  onChange={updateMcuBatteryResistance}
                />
                <div className="pt-0.5 space-y-0.5">
                  <TacticalToggleSwitch
                    title={t('globalTopChrome.SuperCap')}
                    compact
                    checked={params.superCapEnabled}
                    onChange={(superCapEnabled) => patchParams({ superCapEnabled })}
                  />
                  <TacticalToggleSwitch
                    title={t('globalTopChrome.UnlimitedPower')}
                    compact
                    checked={params.chassisUnlimitedPower}
                    onChange={(chassisUnlimitedPower) => patchParams({ chassisUnlimitedPower })}
                  />
                </div>
              </div>

              {/* MCU Card 2: 弹道散布 */}
              <div
                className="p-2.5 rounded-[4px] bg-[#070C15]/85 border border-[#2C425E] space-y-1.5"
                data-sim-card="mcu-spread"
              >
                <div className="flex items-center justify-between">
                  <span className="text-[11.5px] font-semibold text-[#EEF4FC]">{t('globalTopChrome.Dispersion')}</span>
                  <button
                    type="button"
                    onClick={resetMcuSpreadParams}
                    className="text-[10.5px] text-[#7CE6FC] hover:underline cursor-pointer"
                  >
                    {t('settings.Defaults')}
                  </button>
                </div>
                <TacticalNumberSlider
                  label={t('globalTopChrome.SpeedRange')}
                  labelClassName="!w-[76px]"
                  min={0}
                  max={5}
                  step={0.1}
                  precision={1}
                  unit="m/s"
                  value={params.projectileSpeedRangeMps}
                  onChange={(projectileSpeedRangeMps) => patchParams({ projectileSpeedRangeMps })}
                />
                <TacticalNumberSlider
                  label={t('globalTopChrome.Dispersion')}
                  labelClassName="!w-[76px]"
                  valueBoxClassName="w-[116px]"
                  min={0}
                  max={20}
                  step={1}
                  precision={0}
                  value={params.dispersionDistanceM}
                  formatDisplayValue={(v) => (v <= 0 ? t('globalTopChrome.NoSpread') : t('globalTopChrome.SmallPlateDistance', Math.round(v)))}
                  onChange={(dispersionDistanceM) => patchParams({ dispersionDistanceM })}
                />
              </div>
            </div>
          )}
        </section>

        <div className="h-px bg-[#253852]" />

        {/* SECTION 5: Quick Actions */}
        <section className="space-y-2">
          <div className="grid grid-cols-2 gap-2">
            <TacticalActionBtn
              variant="secondary"
              active={isLoggedInRobot && openOverlays.oscilloscope}
              disabled={!isLoggedInRobot}
              title={!isLoggedInRobot ? t('globalTopChrome.ScopeRequiresRobot') : undefined}
              className="w-full"
              data-quick-sim-oscilloscope-btn
              onClick={() => {
                if (!isLoggedInRobot) return;
                toggleOverlay('oscilloscope');
              }}
            >
              <Activity className="w-3.5 h-3.5" />
              <span>{isLoggedInRobot && openOverlays.oscilloscope ? t('globalTopChrome.CloseScope') : t('globalTopChrome.Oscilloscope')}</span>
            </TacticalActionBtn>
            <TacticalActionBtn
              variant="secondary"
              active={isLoggedInRobot && openOverlays.positionIndicators}
              disabled={!isLoggedInRobot}
              title={!isLoggedInRobot ? t('globalTopChrome.IndicatorsRequireRobot') : undefined}
              className="w-full"
              data-quick-sim-position-indicators-btn
              onClick={() => {
                if (!isLoggedInRobot) return;
                toggleOverlay('positionIndicators');
              }}
            >
              <Crosshair className="w-3.5 h-3.5" />
              <span>
                {isLoggedInRobot && openOverlays.positionIndicators
                  ? t('globalTopChrome.CloseIndicators')
                  : t('diagnostics.TabIndicators')}
              </span>
            </TacticalActionBtn>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <TacticalActionBtn
              variant="primary"
              disabled={!lobbyRules.allowRobotUpright}
              onClick={() => {
                onRobotAction?.('upright-robot');
                if (controlSource === 'mcu') {
                  simMasterRuntime.engineBridge.sendPlayerAction('upright-robot');
                }
              }}
            >
              {t('globalTopChrome.RightRobot')}
            </TacticalActionBtn>
            <TacticalActionBtn
              variant="primary"
              disabled={!lobbyRules.allowReturnToSpawn}
              onClick={() => {
                onRobotAction?.('return-to-spawn');
                if (controlSource === 'mcu') {
                  simMasterRuntime.engineBridge.sendPlayerAction('return-to-spawn');
                }
              }}
            >
              {t('globalTopChrome.ReturnToSpawn')}
            </TacticalActionBtn>
          </div>
        </section>
      </div>
    </ArenaChamferFrame>
  );
}

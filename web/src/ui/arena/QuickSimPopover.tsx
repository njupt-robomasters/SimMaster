import React, { useEffect, useRef, useState } from 'react';
import { Activity, AlertTriangle, Cpu, Eraser, FolderOpen, RotateCcw, Settings, Sliders, Undo2, Upload, Usb, X } from 'lucide-react';
import {
  MatchStage,
  NATIVE_KEY_BINDINGS,
  type ControlSource,
  type EngineCapabilities,
  type McuBoardTelemetry,
  type NativeKeyBindingsConfig,
} from '@/contracts';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { useI18n } from '@/i18n';
import type { AutoAimMode, RobotParameters } from '@/sim/types';
import { DEFAULT_ROBOT_PARAMETERS } from '@/sim/types';
import { useAppStore } from '@/store';
import { DesktopClientHoverTip } from '@/ui/common/DesktopClientHoverTip';
import { TacticalNumberSlider } from '@/ui/common/TacticalNumberSlider';
import {
  DESKTOP_CLIENT_REQUIRED_TIP,
  invokeLocalClientWakeup,
  notifyDesktopClientDownload,
} from '@/ui/settings/graphicsPresetUtils';
import {
  ArenaChamferFrame,
  NativeSegmentedSelector,
  SM_THEME,
  TacticalActionBtn,
  TacticalToggleSwitch,
} from './arenaTheme';

export interface QuickSimPopoverProps {
  onClose: () => void;
  onOpenPlayerSettings?: () => void;
  onRobotAction?: (action: 'upright-robot' | 'return-to-spawn') => void;
  onDirectParamsChange?: (patch: Partial<RobotParameters>) => void;
  profileIdOverride?: string;
  controlSourceOverride?: ControlSource;
  mcuBoardsOverride?: McuBoardTelemetry[];
  capabilitiesOverride?: Partial<EngineCapabilities>;
  maxHeightPx?: number;
  className?: string;
}

/** Retains applied direct-drive tuning across popover open/close cycles within the session. */
let sessionDirectParams: RobotParameters = { ...DEFAULT_ROBOT_PARAMETERS };

const DEFAULT_MCU_SUPPLY_VOLTAGE_V = 25.2;

let sessionMcuSupplyVoltageV = DEFAULT_MCU_SUPPLY_VOLTAGE_V;

type QuickKeybindAction = keyof NativeKeyBindingsConfig;

/**
 * MCU realtime factor (RTF) status color thresholds:
 * - `>= 0.95`: green (`#36D97C`)
 * - `0.60..0.95`: amber (`#F4A261`)
 * - `< 0.60`: red (`#E63946`)
 */
export function getMcuRtfColor(rtf: number): string {
  if (!Number.isFinite(rtf) || rtf < 0.6) return SM_THEME.red;
  if (rtf < 0.95) return SM_THEME.amber;
  return SM_THEME.greenBright;
}

function getFirmwareBasename(path: string | undefined): string {
  if (!path) return '未加载';
  const normalized = path.replace(/\\/g, '/').trim();
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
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
  onOpenPlayerSettings,
  onRobotAction,
  onDirectParamsChange,
  profileIdOverride,
  controlSourceOverride,
  mcuBoardsOverride,
  capabilitiesOverride,
  maxHeightPx,
  className = '',
}: QuickSimPopoverProps) {
  const { t } = useI18n();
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
  const storeMcuBoards = useAppStore((s) => s.mcuBoards);
  const mcuBoards = mcuBoardsOverride ?? storeMcuBoards;
  const sensorsStatus = useAppStore((s) => s.sensorsStatus);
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
  const openSystemPreferences = useAppStore((s) => s.openSystemPreferences);
  const pushToast = useAppStore((s) => s.pushToast);

  const [capturingKey, setCapturingKey] = useState<QuickKeybindAction | null>(null);
  const [params, setParams] = useState<RobotParameters>(() => ({ ...sessionDirectParams }));
  const [mcuSupplyVoltageV, setMcuSupplyVoltageV] = useState<number>(
    () => simMasterRuntime?.engineBridge?.getMcuSupplyVoltage?.() ?? sessionMcuSupplyVoltageV,
  );
  const [flashingBoardId, setFlashingBoardId] = useState<string | null>(null);
  const [firmwareDrafts, setFirmwareDrafts] = useState<Record<string, string>>({});
  const [busyBoardId, setBusyBoardId] = useState<string | null>(null);
  const elfPickerRef = useRef<HTMLInputElement | null>(null);
  const elfPickerBoardRef = useRef<string | null>(null);

  const activeRobot = robotCatalog.find((r) => r.profileId === selectedProfileId) ?? robotCatalog[0];
  const hasJumpCap = Boolean(activeRobot?.canJump);
  const hasFoldCap = Boolean(activeRobot?.hasFold);
  const hasLegsCap = Boolean(activeRobot?.hasLegs);
  const sensorsUnlocked = capabilities.canBridgeWslSensors;
  const mcuUnlocked = capabilities.canRunRenodeMcu;
  const isVehicleSwitchLocked = matchSnapshot?.stage === MatchStage.InProgress;
  const onlineMcuBoardCount = mcuBoards.filter((b) => b.running).length;
  const primaryMcuBoard = mcuBoards.find((b) => b.running) ?? mcuBoards[0];

  const handleFlashFirmware = async (boardId: string, pathOverride?: string) => {
    const targetPath = (pathOverride ?? firmwareDrafts[boardId] ?? '').trim();
    if (!targetPath) {
      pushToast('warning', '请选择或输入 .elf 固件文件路径');
      return;
    }
    setBusyBoardId(boardId);
    try {
      await simMasterRuntime.engineBridge.loadMcuFirmware(selectedProfileId, boardId, targetPath);
      setFlashingBoardId((cur) => (cur === boardId ? null : cur));
    } finally {
      setBusyBoardId((cur) => (cur === boardId ? null : cur));
    }
  };

  const handleElfFileSelected = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    const targetBoardId = elfPickerBoardRef.current;
    e.target.value = '';
    if (!file || !targetBoardId) return;
    const resolvedPath = resolvePickedElfFilePath(file);
    setFirmwareDrafts((prev) => ({ ...prev, [targetBoardId]: resolvedPath }));
    const looksLikeFullPath = /[\\/]/.test(resolvedPath);
    if (looksLikeFullPath) {
      void handleFlashFirmware(targetBoardId, resolvedPath);
    } else {
      setFlashingBoardId(targetBoardId);
      pushToast('info', '浏览器环境请补全或粘贴该 .elf 文件的本地绝对路径后确认刷入');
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
    setSelectedProfileId(nextProfileId);
    const isLoggedIn = selectedTeam !== 'spectator' && selectedRobotId > 0;
    if (screen !== 'arena' || !isLoggedIn) return;

    const session = simMasterRuntime?.session;
    const referee = session?.getRefereeEngine?.();
    const stage = referee?.currentStage ?? matchSnapshot?.stage ?? MatchStage.NotStarted;
    if (stage === MatchStage.InProgress) return;

    if (stage === MatchStage.NotStarted && commands.switchPlayerRobot) {
      void commands.switchPlayerRobot({
        team: selectedTeam,
        robotId: selectedRobotId,
        profileId: nextProfileId,
        controlSource,
      });
      return;
    }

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

  const handleWakeup = () => invokeLocalClientWakeup(commands, pushToast);
  const handleDownload = () => notifyDesktopClientDownload(pushToast);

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
      if (swappedWith) pushToast('info', `已交换冲突键位：${swappedWith}`);
      setCapturingKey(null);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [capturingKey, setKeyBinding, pushToast]);

  const patchParams = (patch: Partial<RobotParameters>) => {
    setParams((prev) => {
      const next = { ...prev, ...patch };
      sessionDirectParams = next;
      onDirectParamsChange?.(patch);
      if (patch.projectileMuzzleSpeedMps !== undefined) {
        void commands.updateRobotParams?.({ muzzleSpeedMps: patch.projectileMuzzleSpeedMps });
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
    simMasterRuntime?.engineBridge?.setMcuSupplyVoltage?.(nextVoltageV);
  };

  const updateMcuWheelFriction = (wheelFriction: number) => {
    patchParams({ wheelFriction });
    simMasterRuntime?.engineBridge?.setMcuElectricalConfig?.({ wheelFriction });
  };

  const resetMcuEnergyParams = () => {
    patchParams({
      wheelFriction: DEFAULT_ROBOT_PARAMETERS.wheelFriction,
      superCapEnabled: DEFAULT_ROBOT_PARAMETERS.superCapEnabled,
      chassisUnlimitedPower: DEFAULT_ROBOT_PARAMETERS.chassisUnlimitedPower,
    });
    setMcuSupplyVoltageV(DEFAULT_MCU_SUPPLY_VOLTAGE_V);
    sessionMcuSupplyVoltageV = DEFAULT_MCU_SUPPLY_VOLTAGE_V;
    simMasterRuntime?.engineBridge?.setMcuElectricalConfig?.({
      supplyVoltageV: DEFAULT_MCU_SUPPLY_VOLTAGE_V,
      wheelFriction: DEFAULT_ROBOT_PARAMETERS.wheelFriction,
    });
  };

  const resetMcuSpreadParams = () => {
    patchParams({
      projectileMuzzleSpeedMps: DEFAULT_ROBOT_PARAMETERS.projectileMuzzleSpeedMps,
      projectileSpeedRangeMps: DEFAULT_ROBOT_PARAMETERS.projectileSpeedRangeMps,
      dispersionDistanceM: DEFAULT_ROBOT_PARAMETERS.dispersionDistanceM,
    });
  };

  const updateSensors = (patch: Partial<typeof sensorsStatus>) => {
    if (!sensorsUnlocked) return;
    patchSensorsStatus(patch);
    void commands.updateSensorsConfig?.(patch);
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
            ? 'bg-[#3B2814] border-[#F4A261] text-[#FFE0B5] animate-pulse'
            : 'bg-[#172436] border-[#446284] hover:border-[#00D4FF]'
        }`}
        style={{ minWidth, color: listening ? undefined : color }}
        title="点击后按键重绑定"
      >
        {listening ? '按键…' : formatKeyShort(resolveKeyCode(action))}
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
      data-keybind-capturing={capturingKey ? 'true' : undefined}
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-[#253852]">
        <span className="text-[13px] font-bold text-[#F1F6FC]">战车与操控</span>
        <div className="flex items-center gap-2">
          {controlSource === 'mcu' && mcuBoards.length > 0 && (
            <span
              className="font-mono text-[10.5px] font-semibold text-[#7CE6FC]"
              data-mcu-online-count
            >
              {onlineMcuBoardCount} 板在线
            </span>
          )}
          <button type="button" onClick={onClose} className="p-0.5 text-[#95ABC6] hover:text-white cursor-pointer" aria-label="关闭战车与操控面板">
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
              <span className="text-[11px] font-semibold text-[#DCE8F5]">当前战车</span>
              {isVehicleSwitchLocked && (
                <span className="text-[10px] text-[#F4A261]">比赛中锁定</span>
              )}
            </div>
            {onOpenPlayerSettings && (
              <button
                type="button"
                onClick={() => { onClose(); onOpenPlayerSettings(); }}
                className="text-[10.5px] font-semibold text-[#7CE6FC] hover:underline cursor-pointer"
              >
                席位与切车 (P) ▸
              </button>
            )}
          </div>
          <select
            aria-label="当前战车"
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
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-[#DCE8F5]">操控模式</span>
            {!lobbyRules.allowDirectControl && <span className="text-[10px] text-[#F4A261]">房间规则已禁用直控</span>}
          </div>
          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              onClick={() => setControlSource('direct' as ControlSource)}
              className={`h-[28px] rounded-[3px] border text-[11.5px] font-semibold cursor-pointer transition-colors ${
                controlSource === 'direct' ? 'bg-[#123D54] border-[#00D4FF] text-white' : 'bg-[#101927] border-[#2C425E] text-[#9EB5CE] hover:text-white'
              }`}
            >
              游戏直控
            </button>
            <DesktopClientHoverTip
              disabled={!mcuUnlocked}
              placement="left"
              description={DESKTOP_CLIENT_REQUIRED_TIP}
              onWakeup={handleWakeup}
              onDownload={handleDownload}
              className="w-full"
            >
              <button
                type="button"
                aria-disabled={!mcuUnlocked ? true : undefined}
                onClick={() => { if (mcuUnlocked) setControlSource('mcu'); }}
                className={`w-full h-[28px] rounded-[3px] border text-[11.5px] font-semibold transition-colors ${
                  !mcuUnlocked
                    ? 'bg-[#0C1420]/75 border-[#253852] text-[#7E96B2] opacity-55 cursor-not-allowed'
                    : controlSource === 'mcu'
                      ? 'bg-[#143D30] border-[#36D97C] text-white cursor-pointer'
                      : 'bg-[#101927] border-[#2C425E] text-[#9EB5CE] hover:text-white cursor-pointer'
                }`}
              >
                单片机仿真
              </button>
            </DesktopClientHoverTip>
          </div>

          {controlSource === 'direct' ? (
            <div className="p-2 rounded-[4px] bg-[#070C15]/85 border border-[#2C425E] space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-[11.5px] font-semibold text-[#EEF4FC]">快捷键位绑定</span>
                <button type="button" onClick={resetKeyBindings} className="text-[10.5px] text-[#7CE6FC] hover:underline cursor-pointer">恢复默认</button>
              </div>
              <div className="grid grid-cols-2 gap-2 items-center">
                <div className="flex flex-col items-center gap-1">
                  {renderKeyCap('moveForward', 'primary', 32)}
                  <div className="flex items-center gap-1">
                    {renderKeyCap('moveLeft', 'primary', 32)}
                    {renderKeyCap('moveBackward', 'primary', 32)}
                    {renderKeyCap('moveRight', 'primary', 32)}
                  </div>
                  <span className="text-[10px] text-[#95ABC6]">底盘移动</span>
                </div>
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2"><span className="text-[11px] text-[#B4C6DA]">逆时针小陀螺</span>{renderKeyCap('spinTopCcw', 'cyan', 58)}</div>
                  <div className="flex items-center justify-between gap-2"><span className="text-[11px] text-[#B4C6DA]">顺时针小陀螺</span>{renderKeyCap('spinTopCw', 'cyan', 58)}</div>
                  {hasJumpCap && <div className="flex items-center justify-between gap-2"><span className="text-[11px] text-[#B4C6DA]">跳跃</span>{renderKeyCap('jump', 'gold', 58)}</div>}
                </div>
              </div>
              {hasFoldCap && (
                <div className="grid grid-cols-2 gap-2 pt-1 border-t border-[#1C2F47]">
                  <div className="flex items-center justify-center gap-2"><span className="text-[11px] text-[#B4C6DA]">折叠</span>{renderKeyCap('fold', 'gold', 38)}</div>
                  <div className="flex items-center justify-center gap-2"><span className="text-[11px] text-[#B4C6DA]">展开</span>{renderKeyCap('unfold', 'gold', 38)}</div>
                </div>
              )}
              {hasLegsCap && (
                <div className="grid grid-cols-3 gap-1.5 pt-1 border-t border-[#1C2F47]">
                  <div className="flex items-center justify-center gap-1.5"><span className="text-[11px] text-[#B4C6DA]">低腿姿</span>{renderKeyCap('legLow', 'gold', 34)}</div>
                  <div className="flex items-center justify-center gap-1.5"><span className="text-[11px] text-[#B4C6DA]">中腿姿</span>{renderKeyCap('legMiddle', 'gold', 34)}</div>
                  <div className="flex items-center justify-center gap-1.5"><span className="text-[11px] text-[#B4C6DA]">高腿姿</span>{renderKeyCap('legHigh', 'gold', 34)}</div>
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-1.5">
              <input
                ref={elfPickerRef}
                type="file"
                accept=".elf"
                className="hidden"
                aria-label="选择固件 ELF 文件"
                onChange={handleElfFileSelected}
              />
              {mcuBoards.length === 0 ? (
                <div className="p-2.5 rounded-[4px] bg-[#070C15]/85 border border-[#2C425E] text-[11px] text-[#95ABC6]">
                  未检测到运行中的电控板卡。加载机器人包后将自动列出主控板。
                </div>
              ) : (
                mcuBoards.map((board) => {
                  const rtfColor = getMcuRtfColor(board.simSpeedRatio);
                  const gdbEnabled = board.gdbConnected || board.gdbPort > 0;
                  const gdbLabel = board.gdbPort > 0 ? `GDB:${board.gdbPort}` : 'GDB';
                  const isEditingFw = flashingBoardId === board.boardId;
                  const isBusy = busyBoardId === board.boardId;
                  const draftPath = firmwareDrafts[board.boardId] ?? board.firmwarePath ?? '';
                  return (
                    <div
                      key={board.boardId}
                      className="p-2.5 rounded-[4px] bg-[#070C15]/85 border border-[#2C425E] space-y-1.5"
                      data-mcu-board-card={board.boardId}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <Cpu
                            className="w-3.5 h-3.5 shrink-0"
                            style={{
                              color: board.faultText
                                ? SM_THEME.red
                                : board.running
                                  ? SM_THEME.greenBright
                                  : SM_THEME.textDim,
                            }}
                          />
                          <span className="font-semibold text-[#F1F6FC] truncate">{board.boardName}</span>
                          <span className="px-1 rounded bg-[#18273B] text-[9.5px] font-mono text-[#7CE6FC] shrink-0">
                            {board.role}
                          </span>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => {
                              setFirmwareDrafts((prev) => ({
                                ...prev,
                                [board.boardId]: prev[board.boardId] ?? board.firmwarePath ?? '',
                              }));
                              setFlashingBoardId((cur) => (cur === board.boardId ? null : board.boardId));
                            }}
                            className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-[#14293D] border border-[#2E5578] text-[10px] text-[#7CE6FC] hover:border-[#00D4FF] cursor-pointer disabled:opacity-50"
                            title="刷入自定义 .elf 固件"
                            data-mcu-flash-btn={board.boardId}
                          >
                            <Upload className="w-2.5 h-2.5" />刷入
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleRestoreDefaultFirmware(board.boardId)}
                            className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-[#1A2C42] border border-[#35506F] text-[10px] text-[#DCE8F5] hover:border-[#00D4FF] cursor-pointer disabled:opacity-50"
                            title="恢复出厂默认固件"
                            data-mcu-restore-btn={board.boardId}
                          >
                            <Undo2 className="w-2.5 h-2.5" />默认
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleClearBoardStorage(board.boardId)}
                            className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-[#1A2C42] border border-[#35506F] text-[10px] text-[#DCE8F5] hover:border-[#F4A261] cursor-pointer disabled:opacity-50"
                            title="清除板载 Flash / 存储"
                            data-mcu-clear-storage-btn={board.boardId}
                          >
                            <Eraser className="w-2.5 h-2.5" />清存储
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void commands.restartMcuBoard?.(board.boardId)}
                            className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-[#1A2C42] border border-[#35506F] text-[10px] text-[#DCE8F5] hover:border-[#00D4FF] cursor-pointer disabled:opacity-50"
                            title="复位板卡"
                          >
                            <RotateCcw className="w-2.5 h-2.5" />复位
                          </button>
                        </div>
                      </div>
                      <div className="flex items-center justify-between text-[10.5px] font-mono text-[#95ABC6]">
                        <span>
                          速率{' '}
                          <strong style={{ color: rtfColor }} data-mcu-board-rtf={board.boardId}>
                            {board.simSpeedRatio.toFixed(2)}×
                          </strong>
                        </span>
                        <span>CAN {board.canTxRateHz}/{board.canRxRateHz}Hz</span>
                        <label className="inline-flex items-center gap-1 cursor-pointer text-[#DCE8F5]">
                          <span data-mcu-board-gdb={board.boardId}>{gdbLabel}</span>
                          <input
                            type="checkbox"
                            checked={gdbEnabled}
                            onChange={(e) => void commands.toggleMcuGdb?.(board.boardId, e.target.checked)}
                            className="accent-[#00D4FF]"
                          />
                        </label>
                      </div>
                      <div
                        className="text-[10px] font-mono text-[#7C95B0] truncate"
                        title={board.firmwarePath || '未加载固件'}
                      >
                        固件: {getFirmwareBasename(board.firmwarePath)}
                      </div>
                      {isEditingFw && (
                        <div className="flex items-center gap-1 pt-0.5" data-mcu-flash-panel={board.boardId}>
                          <input
                            type="text"
                            value={draftPath}
                            onChange={(e) =>
                              setFirmwareDrafts((prev) => ({
                                ...prev,
                                [board.boardId]: e.target.value,
                              }))
                            }
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                void handleFlashFirmware(board.boardId);
                              }
                            }}
                            placeholder="本地 .elf 固件路径"
                            className="flex-1 min-w-0 h-[24px] px-1.5 rounded-[3px] bg-[#0D1624] border border-[#35506F] text-[10.5px] font-mono text-[#EEF4FC] focus:outline-none focus:border-[#00D4FF]"
                            data-mcu-firmware-input={board.boardId}
                          />
                          <button
                            type="button"
                            onClick={() => {
                              elfPickerBoardRef.current = board.boardId;
                              elfPickerRef.current?.click();
                            }}
                            className="h-[24px] px-1.5 rounded-[3px] bg-[#16273B] border border-[#35506F] text-[10px] text-[#DCE8F5] hover:border-[#00D4FF] cursor-pointer shrink-0 inline-flex items-center gap-0.5"
                            title="选择 .elf 文件"
                          >
                            <FolderOpen className="w-3 h-3" />.elf
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleFlashFirmware(board.boardId)}
                            className="h-[24px] px-2 rounded-[3px] bg-[#0E4A64] border border-[#00C8EC] text-[10px] font-semibold text-white hover:brightness-110 cursor-pointer shrink-0 disabled:opacity-50"
                          >
                            确认
                          </button>
                        </div>
                      )}
                      {board.faultText && (
                        <div
                          data-mcu-board-fault={board.boardId}
                          className="flex items-start gap-1.5 px-2 py-1 rounded-[3px] bg-[#2A1219]/90 border border-[#E63946]/70 text-[10.5px] text-[#FF9DA6] leading-snug break-words"
                        >
                          <AlertTriangle className="w-3 h-3 text-[#E63946] shrink-0 mt-0.5" />
                          <span>{board.faultText}</span>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          )}
        </section>

        {/* SECTION 3: Algorithm Peripherals (MCU simulation mode ONLY; hidden in direct control) */}
        {controlSource === 'mcu' && (
          <>
            <div className="h-px bg-[#253852]" />

            <section className="space-y-1.5" data-sim-sensors-section>
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[#EEF4FC]">
                  <Usb className="w-3.5 h-3.5 text-[#7CE6FC]" />
                  <span>算法外设</span>
                </div>
                {sensorsUnlocked && <span className="text-[10.5px] text-[#36D97C] font-medium">已就绪</span>}
              </div>
              <div className="w-full p-2.5 rounded-[4px] bg-[#070C15]/85 border border-[#2C425E] space-y-2">
                <DesktopClientHoverTip
                  disabled={!sensorsUnlocked}
                  placement="left"
                  featureLabel="工业相机流"
                  description={DESKTOP_CLIENT_REQUIRED_TIP}
                  onWakeup={handleWakeup}
                  onDownload={handleDownload}
                  className={`w-full ${sensorsUnlocked ? '' : 'cursor-not-allowed'}`}
                >
                  <div className="w-full">
                    <TacticalToggleSwitch
                      title="工业相机流（UVC / 海康 U3V）"
                      compact
                      disabled={!sensorsUnlocked}
                      checked={sensorsStatus.enabled}
                      onChange={(enabled) => updateSensors({ enabled })}
                    />
                  </div>
                </DesktopClientHoverTip>

                <div className="grid grid-cols-2 gap-2">
                  <DesktopClientHoverTip
                    disabled={!sensorsUnlocked}
                    placement="left"
                    featureLabel="工业相机协议"
                    description={DESKTOP_CLIENT_REQUIRED_TIP}
                    onWakeup={handleWakeup}
                    onDownload={handleDownload}
                    className={`w-full ${sensorsUnlocked ? '' : 'cursor-not-allowed'}`}
                  >
                    <div className="w-full">
                      <NativeSegmentedSelector<'uvc-mjpeg' | 'hikvision-u3v'>
                        height={24}
                        value={sensorsStatus.cameraMode}
                        options={[
                          { value: 'hikvision-u3v', label: '海康 U3V', disabled: !sensorsUnlocked },
                          { value: 'uvc-mjpeg', label: 'UVC', disabled: !sensorsUnlocked },
                        ]}
                        onChange={(cameraMode) => updateSensors({ cameraMode })}
                      />
                    </div>
                  </DesktopClientHoverTip>

                  <DesktopClientHoverTip
                    disabled={!sensorsUnlocked}
                    placement="left"
                    featureLabel="Linux 子系统挂载"
                    description={DESKTOP_CLIENT_REQUIRED_TIP}
                    onWakeup={handleWakeup}
                    onDownload={handleDownload}
                    className={`w-full ${sensorsUnlocked ? '' : 'cursor-not-allowed'}`}
                  >
                    <select
                      aria-label="Linux 子系统发行版"
                      disabled={!sensorsUnlocked}
                      value={sensorsStatus.selectedWslDistro}
                      onChange={(e) => updateSensors({ selectedWslDistro: e.target.value })}
                      className={`w-full h-[24px] px-2 rounded-[3px] border text-[10.5px] ${
                        sensorsUnlocked
                          ? 'bg-[#142338] border-[#385371] text-[#DCE8F5] cursor-pointer'
                          : 'pointer-events-none bg-[#0B121F]/80 border-[#283C54] text-[#95ABC6] opacity-65'
                      }`}
                    >
                      {sensorsStatus.availableWslDistros.length === 0 ? (
                        <option value="">未检测到 WSL 发行版</option>
                      ) : (
                        sensorsStatus.availableWslDistros.map((d) => <option key={d} value={d}>WSL2: {d}</option>)
                      )}
                    </select>
                  </DesktopClientHoverTip>
                </div>

                <div className={`flex items-center justify-between text-[10.5px] font-mono ${sensorsUnlocked ? 'text-[#95ABC6]' : 'text-[#8DA5BF] opacity-65'}`}>
                  <span>{sensorsStatus.cameraWidth}×{sensorsStatus.cameraHeight} @ <strong className={sensorsUnlocked ? 'text-[#7CE6FC]' : 'text-[#95ABC6]'}>{sensorsStatus.cameraFps} FPS</strong></span>
                  <span className={sensorsUnlocked ? 'text-[#36D97C]' : 'text-[#8DA5BF]'}>{sensorsUnlocked && sensorsStatus.enabled && sensorsStatus.cameraBandwidthMbps > 0 ? `${sensorsStatus.cameraBandwidthMbps.toFixed(1)} Mbps` : '--'}</span>
                </div>

                <div className="pt-1.5 border-t border-[#1D3048] space-y-1.5 text-[10.8px]">
                  <DesktopClientHoverTip
                    disabled={!sensorsUnlocked}
                    placement="left"
                    featureLabel="虚拟串口 CDC-ACM"
                    description={DESKTOP_CLIENT_REQUIRED_TIP}
                    onWakeup={handleWakeup}
                    onDownload={handleDownload}
                    className={`w-full ${sensorsUnlocked ? '' : 'cursor-not-allowed'}`}
                  >
                    <div className={`w-full flex items-center justify-between ${sensorsUnlocked ? 'text-[#B4C6DA]' : 'text-[#95ABC6] opacity-65'}`}>
                      <span>虚拟串口 CDC-ACM</span>
                      <span className={`font-mono ${sensorsUnlocked && sensorsStatus.cdcSerialAttached ? 'text-[#36D97C]' : 'text-[#8DA5BF]'}`}>
                        {sensorsUnlocked && sensorsStatus.cdcSerialAttached ? '已挂载 /dev/ttyACM0' : '未挂载'}
                      </span>
                    </div>
                  </DesktopClientHoverTip>

                  <DesktopClientHoverTip
                    disabled={!sensorsUnlocked}
                    placement="left"
                    featureLabel="MID-360 激光雷达"
                    description={DESKTOP_CLIENT_REQUIRED_TIP}
                    onWakeup={handleWakeup}
                    onDownload={handleDownload}
                    className={`w-full ${sensorsUnlocked ? '' : 'cursor-not-allowed'}`}
                  >
                    <div className="w-full">
                      <TacticalToggleSwitch
                        title={`MID-360 激光雷达 (${sensorsStatus.mid360TargetHost}:${sensorsStatus.mid360TargetPort})`}
                        compact
                        disabled={!sensorsUnlocked}
                        checked={sensorsStatus.mid360UdpEnabled}
                        onChange={(mid360UdpEnabled) => updateSensors({ mid360UdpEnabled })}
                      />
                    </div>
                  </DesktopClientHoverTip>
                </div>
              </div>
            </section>
          </>
        )}

        <div className="h-px bg-[#253852]" />

        {/* SECTION 4: Categorized Parameter Cards (1:1 Native grouping & uniform alignment) */}
        <section className="space-y-2">
          <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[#EEF4FC]">
            <Sliders className="w-3.5 h-3.5 text-[#7CE6FC]" />
            <span>{controlSource === 'direct' ? '直控参数设置' : '电控与弹道参数'}</span>
          </div>

          {controlSource === 'direct' ? (
            <div className="space-y-2">
              {/* Card 1: 直控运动 */}
              <div
                className="p-2.5 rounded-[4px] bg-[#070C15]/85 border border-[#2C425E] space-y-1.5"
                data-sim-card="drive"
              >
                <div className="flex items-center justify-between">
                  <span className="text-[11.5px] font-semibold text-[#EEF4FC]">直控运动</span>
                  <button
                    type="button"
                    onClick={resetDriveParams}
                    className="text-[10.5px] text-[#7CE6FC] hover:underline cursor-pointer"
                  >
                    恢复默认
                  </button>
                </div>
                <TacticalNumberSlider
                  label="最大速度"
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
                  label="小陀螺转速"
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
                  label="移动加速度"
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
                  label="旋转加速度"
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
                    label="跳跃高度"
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
                  label="车轮摩擦"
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
                    title="超级电容"
                    compact
                    checked={params.superCapEnabled}
                    onChange={(superCapEnabled) => patchParams({ superCapEnabled })}
                  />
                  <TacticalToggleSwitch
                    title="无限功率"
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
                  <span className="text-[11.5px] font-semibold text-[#EEF4FC]">发射机构</span>
                  <button
                    type="button"
                    onClick={resetLauncherParams}
                    className="text-[10.5px] text-[#7CE6FC] hover:underline cursor-pointer"
                  >
                    恢复默认
                  </button>
                </div>
                <TacticalNumberSlider
                  label="弹丸初速"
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
                  label="射击频率"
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
                  label="弹速波动"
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
                  label="弹道散布"
                  labelClassName="!w-[76px]"
                  min={0}
                  max={20}
                  step={1}
                  precision={0}
                  unit="m"
                  value={params.dispersionDistanceM}
                  onChange={(dispersionDistanceM) => patchParams({ dispersionDistanceM })}
                />
                <TacticalToggleSwitch
                  title="枪口热量保护"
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
                  <span className="text-[11.5px] font-semibold text-[#EEF4FC]">瞄准设置</span>
                  <button
                    type="button"
                    onClick={resetAimParams}
                    className="text-[10.5px] text-[#7CE6FC] hover:underline cursor-pointer"
                  >
                    恢复默认
                  </button>
                </div>
                <div className="flex items-center gap-2 min-h-[26px]">
                  <span className="shrink-0 w-[76px] text-[11.5px] text-[#C5D8EC] whitespace-nowrap">
                    辅助自瞄
                  </span>
                  <div className="flex-1 min-w-0">
                    <NativeSegmentedSelector<AutoAimMode>
                      height={24}
                      value={params.autoAimMode}
                      options={[
                        { value: 'off', label: '关闭' },
                        { value: 'enemy', label: '仅敌方' },
                        { value: 'both', label: '全部' },
                      ]}
                      onChange={(autoAimMode) => patchParams({ autoAimMode })}
                    />
                  </div>
                </div>
                {params.autoAimMode !== 'off' && (
                  <TacticalNumberSlider
                    label="自瞄视场"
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
              {/* MCU Card 1: 底盘与能源 */}
              <div
                className="p-2.5 rounded-[4px] bg-[#070C15]/85 border border-[#2C425E] space-y-1.5"
                data-sim-card="mcu-energy"
              >
                <div className="flex items-center justify-between">
                  <span className="text-[11.5px] font-semibold text-[#EEF4FC]">底盘与能源</span>
                  <button
                    type="button"
                    onClick={resetMcuEnergyParams}
                    className="text-[10.5px] text-[#7CE6FC] hover:underline cursor-pointer"
                  >
                    恢复默认
                  </button>
                </div>
                <TacticalNumberSlider
                  label="车轮摩擦"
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
                  label="供电电压"
                  labelClassName="!w-[76px]"
                  min={18}
                  max={26}
                  step={0.1}
                  precision={1}
                  unit="V"
                  value={mcuSupplyVoltageV}
                  onChange={updateMcuSupplyVoltage}
                />
                <div className="pt-0.5 space-y-0.5">
                  <TacticalToggleSwitch
                    title="超级电容"
                    compact
                    checked={params.superCapEnabled}
                    onChange={(superCapEnabled) => patchParams({ superCapEnabled })}
                  />
                  <TacticalToggleSwitch
                    title="无限功率"
                    compact
                    checked={params.chassisUnlimitedPower}
                    onChange={(chassisUnlimitedPower) => patchParams({ chassisUnlimitedPower })}
                  />
                </div>
                <div className="pt-1.5 border-t border-[#1D3048] text-[10.8px] text-[#8DA5BF]">
                  {primaryMcuBoard ? (
                    <>
                      实时倍率{' '}
                      <strong
                        className="font-mono"
                        style={{ color: getMcuRtfColor(primaryMcuBoard.simSpeedRatio) }}
                      >
                        {primaryMcuBoard.simSpeedRatio.toFixed(2)}×
                      </strong>{' '}
                      · 指令吞吐 {primaryMcuBoard.mips.toFixed(1)} MIPS · 电气特性由机器人包描述决定
                    </>
                  ) : (
                    '电气参数与电机特性由机器人包硬件描述决定'
                  )}
                </div>
              </div>

              {/* MCU Card 2: 弹道散布 */}
              <div
                className="p-2.5 rounded-[4px] bg-[#070C15]/85 border border-[#2C425E] space-y-1.5"
                data-sim-card="mcu-spread"
              >
                <div className="flex items-center justify-between">
                  <span className="text-[11.5px] font-semibold text-[#EEF4FC]">弹道散布</span>
                  <button
                    type="button"
                    onClick={resetMcuSpreadParams}
                    className="text-[10.5px] text-[#7CE6FC] hover:underline cursor-pointer"
                  >
                    恢复默认
                  </button>
                </div>
                <TacticalNumberSlider
                  label="弹丸初速"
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
                  label="弹速波动"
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
                  label="弹道散布"
                  labelClassName="!w-[76px]"
                  min={0}
                  max={20}
                  step={1}
                  precision={0}
                  unit="m"
                  value={params.dispersionDistanceM}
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
              variant="primary"
              disabled={!lobbyRules.allowRobotUpright}
              onClick={() => {
                onRobotAction?.('upright-robot');
                if (controlSource === 'mcu') {
                  simMasterRuntime.engineBridge.sendPlayerAction('upright-robot');
                }
              }}
            >
              一键扶正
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
              回到出生点
            </TacticalActionBtn>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <TacticalActionBtn variant="ghost" active={openOverlays.oscilloscope} onClick={() => { if (!openOverlays.oscilloscope) onClose(); toggleOverlay('oscilloscope'); }}>
              <Activity className="w-3.5 h-3.5" />
              <span>{openOverlays.oscilloscope ? '关闭示波器' : '实时示波器'}</span>
            </TacticalActionBtn>
            <TacticalActionBtn
              variant="ghost"
              onClick={() => {
                onClose();
                openSystemPreferences();
              }}
              data-open-full-settings-btn
            >
              <Settings className="w-3.5 h-3.5" />
              <span>完整设置</span>
            </TacticalActionBtn>
          </div>
        </section>
      </div>
    </ArenaChamferFrame>
  );
}

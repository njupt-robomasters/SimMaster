import React, { useEffect, useState } from 'react';
import { Activity, Cpu, RotateCcw, Settings, Sliders, Usb, X } from 'lucide-react';
import { MatchStage, type ControlSource, type KeyBindingsConfig } from '@/contracts';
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
  maxHeightPx?: number;
  className?: string;
}

/** Retains applied direct-drive tuning across popover open/close cycles within the session. */
let sessionDirectParams: RobotParameters = { ...DEFAULT_ROBOT_PARAMETERS };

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
  const controlSource = useAppStore((s) => s.controlSource);
  const capabilities = useAppStore((s) => s.capabilities);
  const mcuBoards = useAppStore((s) => s.mcuBoards);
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

  const [capturingKey, setCapturingKey] = useState<keyof KeyBindingsConfig | null>(null);
  const [params, setParams] = useState<RobotParameters>(() => ({ ...sessionDirectParams }));

  const activeRobot = robotCatalog.find((r) => r.profileId === selectedProfileId) ?? robotCatalog[0];
  const hasJumpCap = Boolean(activeRobot?.canJump);
  const hasFoldCap = Boolean(activeRobot?.hasFold);
  const sensorsUnlocked = capabilities.canBridgeWslSensors;
  const mcuUnlocked = capabilities.canRunRenodeMcu;
  const isVehicleSwitchLocked = matchSnapshot?.stage === MatchStage.InProgress;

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

    if (referee) {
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

  const resetParams = () => {
    const defaults = { ...DEFAULT_ROBOT_PARAMETERS };
    sessionDirectParams = defaults;
    setParams(defaults);
    onDirectParamsChange?.(defaults);
    void commands.updateRobotParams?.({ muzzleSpeedMps: defaults.projectileMuzzleSpeedMps });
  };

  const updateSensors = (patch: Partial<typeof sensorsStatus>) => {
    if (!sensorsUnlocked) return;
    patchSensorsStatus(patch);
    void commands.updateSensorsConfig?.(patch);
  };

  const renderKeyCap = (
    action: keyof KeyBindingsConfig,
    accent: 'primary' | 'cyan' | 'gold' = 'primary',
    minWidth = 34
  ) => {
    const listening = capturingKey === action;
    const color = accent === 'cyan' ? '#7CE6FC' : accent === 'gold' ? '#F4C461' : '#EFF5FC';
    return (
      <button
        type="button"
        onClick={() => setCapturingKey(listening ? null : action)}
        className={`h-[24px] px-1.5 rounded-[3px] border text-[10.5px] font-bold font-mono cursor-pointer transition-colors ${
          listening
            ? 'bg-[#3B2814] border-[#F4A261] text-[#FFE0B5] animate-pulse'
            : 'bg-[#172436] border-[#446284] hover:border-[#00D4FF]'
        }`}
        style={{ minWidth, color: listening ? undefined : color }}
        title="点击后按键重绑定"
      >
        {listening ? '按键…' : formatKeyShort(keyBindings[action])}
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
            <span className="font-mono text-[10.5px] font-semibold text-[#7CE6FC]">
              {mcuBoards.length} 板在线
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
                {r.displayNameOverride ?? (r.displayNameKey ? t(r.displayNameKey) : r.profileId)} ({r.canJump ? '可跳跃' : r.hasFold ? '可折叠' : r.canStrafe ? '全向' : '标准'})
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
              键鼠直控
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
                  <div className="flex items-center justify-between gap-2"><span className="text-[11px] text-[#B4C6DA]">小陀螺</span>{renderKeyCap('spinTop', 'cyan', 58)}</div>
                  <div className="flex items-center justify-between gap-2"><span className="text-[11px] text-[#B4C6DA]">超级电容</span>{renderKeyCap('superCap', 'cyan', 58)}</div>
                  {hasJumpCap && <div className="flex items-center justify-between gap-2"><span className="text-[11px] text-[#B4C6DA]">跳跃</span>{renderKeyCap('jump', 'gold', 58)}</div>}
                  {hasFoldCap && <div className="flex items-center justify-between gap-2"><span className="text-[11px] text-[#B4C6DA]">折叠/展开</span>{renderKeyCap('crouchFold', 'gold', 58)}</div>}
                </div>
              </div>
            </div>
          ) : (
            <div className="space-y-1.5">
              {mcuBoards.length === 0 ? (
                <div className="p-2.5 rounded-[4px] bg-[#070C15]/85 border border-[#2C425E] text-[11px] text-[#95ABC6]">
                  未检测到运行中的电控板卡。加载机器人包后将自动列出主控板。
                </div>
              ) : (
                mcuBoards.map((board) => (
                  <div key={board.boardId} className="p-2.5 rounded-[4px] bg-[#070C15]/85 border border-[#2C425E] space-y-1.5">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <Cpu className="w-3.5 h-3.5 text-[#36D97C] shrink-0" />
                        <span className="font-semibold text-[#F1F6FC] truncate">{board.boardName}</span>
                        <span className="px-1 rounded bg-[#18273B] text-[9.5px] font-mono text-[#7CE6FC]">{board.role}</span>
                      </div>
                      <button type="button" onClick={() => void commands.restartMcuBoard?.(board.boardId)} className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#1A2C42] border border-[#35506F] text-[10px] text-[#DCE8F5] hover:border-[#00D4FF] cursor-pointer">
                        <RotateCcw className="w-2.5 h-2.5" />复位
                      </button>
                    </div>
                    <div className="flex items-center justify-between text-[10.5px] font-mono text-[#95ABC6]">
                      <span>速率 {board.simSpeedRatio.toFixed(2)}×</span>
                      <span>CAN {board.canTxRateHz}/{board.canRxRateHz}Hz</span>
                      <label className="inline-flex items-center gap-1 cursor-pointer text-[#DCE8F5]">
                        <span>GDB:{board.gdbPort}</span>
                        <input type="checkbox" checked={board.gdbConnected} onChange={(e) => void commands.toggleMcuGdb?.(board.boardId, e.target.checked)} className="accent-[#00D4FF]" />
                      </label>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}
        </section>

        <div className="h-px bg-[#253852]" />

        {/* SECTION 3: Algorithm Peripherals (each local-only option muted & hover-anchored individually) */}
        <section className="space-y-1.5">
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
                  {sensorsStatus.availableWslDistros.map((d) => <option key={d} value={d}>WSL2: {d}</option>)}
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

        <div className="h-px bg-[#253852]" />

        {/* SECTION 4: Direct-Control & Launcher Parameters */}
        <section className="space-y-2">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[#EEF4FC]">
              <Sliders className="w-3.5 h-3.5 text-[#7CE6FC]" />
              <span>{controlSource === 'direct' ? '直控参数设置' : '发射与电控参数'}</span>
            </div>
            <button type="button" onClick={resetParams} className="text-[10.5px] text-[#7CE6FC] hover:underline cursor-pointer">恢复默认</button>
          </div>
          <div className="p-2.5 rounded-[4px] bg-[#070C15]/85 border border-[#2C425E] space-y-1.5">
            {controlSource === 'direct' && (
              <>
                <TacticalNumberSlider label="最大速度" labelClassName="w-[76px]" min={0.5} max={6.0} step={0.1} precision={1} unit="m/s" value={params.directControlMoveSpeedMps} onChange={(directControlMoveSpeedMps) => patchParams({ directControlMoveSpeedMps })} />
                <TacticalNumberSlider label="小陀螺转速" labelClassName="w-[76px]" min={0} max={25} step={0.5} precision={1} unit="rad/s" value={params.directControlSpinRateRadS} onChange={(directControlSpinRateRadS) => patchParams({ directControlSpinRateRadS })} />
                {hasJumpCap && <TacticalNumberSlider label="跳跃高度" labelClassName="w-[76px]" min={0.1} max={1.2} step={0.05} precision={2} unit="m" value={params.jumpHeightM} onChange={(jumpHeightM) => patchParams({ jumpHeightM })} />}
              </>
            )}
            <TacticalNumberSlider label="弹丸初速" labelClassName="w-[76px]" min={10} max={35} step={0.5} precision={1} unit="m/s" value={params.projectileMuzzleSpeedMps} onChange={(projectileMuzzleSpeedMps) => patchParams({ projectileMuzzleSpeedMps })} />
            {controlSource === 'direct' ? (
              <div className="pt-1 border-t border-[#1D3048] space-y-1.5">
                <TacticalNumberSlider label="射击频率" labelClassName="w-[76px]" min={1} max={25} step={1} precision={0} unit="Hz" value={params.directControlFireRateHz} onChange={(directControlFireRateHz) => patchParams({ directControlFireRateHz })} />
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-[#B4C6DA] shrink-0">辅助自瞄</span>
                  <NativeSegmentedSelector<AutoAimMode> height={24} value={params.autoAimMode} options={[{ value: 'off', label: '关闭' }, { value: 'enemy', label: '仅敌方' }, { value: 'both', label: '全部' }]} onChange={(autoAimMode) => patchParams({ autoAimMode })} />
                </div>
                {params.autoAimMode !== 'off' && <TacticalNumberSlider label="自瞄视场" labelClassName="w-[76px]" min={5} max={60} step={1} precision={0} unit="°" value={params.autoAimFovDeg} onChange={(autoAimFovDeg) => patchParams({ autoAimFovDeg })} />}
                <TacticalToggleSwitch title="超级电容放电" compact checked={params.superCapEnabled} onChange={(superCapEnabled) => patchParams({ superCapEnabled })} />
                <TacticalToggleSwitch title="枪口热量保护" compact checked={params.directControlHeatProtectionEnabled} onChange={(directControlHeatProtectionEnabled) => patchParams({ directControlHeatProtectionEnabled })} />
              </div>
            ) : (
              <div className="pt-1.5 border-t border-[#1D3048] text-[10.8px] text-[#8DA5BF]">
                {mcuBoards.length > 0
                  ? `实时倍率 ${mcuBoards[0].simSpeedRatio.toFixed(2)}× · 指令吞吐 ${mcuBoards[0].mips.toFixed(1)} MIPS · 电气特性由机器人包描述决定`
                  : '电气参数与电机特性由机器人包硬件描述决定'}
              </div>
            )}
          </div>
        </section>

        <div className="h-px bg-[#253852]" />

        {/* SECTION 5: Quick Actions */}
        <section className="space-y-2">
          <div className="grid grid-cols-2 gap-2">
            <TacticalActionBtn variant="primary" disabled={!lobbyRules.allowRobotUpright} onClick={() => onRobotAction?.('upright-robot')}>一键扶正</TacticalActionBtn>
            <TacticalActionBtn variant="primary" disabled={!lobbyRules.allowReturnToSpawn} onClick={() => onRobotAction?.('return-to-spawn')}>回到出生点</TacticalActionBtn>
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

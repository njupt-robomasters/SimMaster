import React, { useEffect, useState } from 'react';
import { Activity, Cpu, RotateCcw, Settings, Sliders, Usb, X, Zap } from 'lucide-react';
import type { ControlSource, KeyBindingsConfig } from '@/contracts';
import { useI18n } from '@/i18n';
import type { AutoAimMode, RobotParameters } from '@/sim/types';
import { DEFAULT_ROBOT_PARAMETERS } from '@/sim/types';
import { useAppStore } from '@/store';
import { CapabilityGateBadge, triggerLocalEngineWakeup } from '@/ui/common';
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
  /** Optional profile override (useful for SSR/unit tests; defaults to store `selectedProfileId`). */
  profileIdOverride?: string;
  /** Maximum logical height before touching the bottom hint bar */
  maxHeightPx?: number;
  className?: string;
}

function formatKeyShort(code: string | undefined): string {
  if (!code) return '—';
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  if (code === 'ShiftLeft' || code === 'ShiftRight') return 'Shift';
  if (code === 'ControlLeft' || code === 'ControlRight') return 'Ctrl';
  if (code === 'AltLeft' || code === 'AltRight') return 'Alt';
  if (code === 'Space') return 'Space';
  return code;
}

/**
 * Exact 1:1 420px 5-section Quick Robot & Controls popover matching `GlobalTopChromeView.axaml`:
 *  1) Active Robot & Control Source
 *  2) Control Mode (`键鼠直控` / `本地真单片机`) + Quick Keybind Editor / Board Cards
 *  3) Inline `SensorPanel` (UVC/Hikvision/WSL2 + CDC Serial + MID-360 Lidar)
 *  4) Direct-Drive / MCU Tuning Sliders
 *  5) Quick Vehicle & Diagnostic Actions (`扶正`, `回出生点`, `切车 P`, `示波器`)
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
  const robotCatalog = useAppStore((s) => s.robotCatalog);
  const storeProfileId = useAppStore((s) => s.selectedProfileId);
  const selectedProfileId = profileIdOverride ?? storeProfileId;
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
  const openOverlay = useAppStore((s) => s.openOverlay);
  const pushToast = useAppStore((s) => s.pushToast);

  const [capturingKey, setCapturingKey] = useState<keyof KeyBindingsConfig | null>(null);
  const [params, setParams] = useState<RobotParameters>(() => ({ ...DEFAULT_ROBOT_PARAMETERS }));
  const [mouseSensitivity, setMouseSensitivity] = useState(36);
  const [supplyVoltage, setSupplyVoltage] = useState(25.2);
  const [batteryResistanceMohm, setBatteryResistanceMohm] = useState(40);
  const [camAdvOpen, setCamAdvOpen] = useState(false);

  const activeRobot =
    robotCatalog.find((r) => r.profileId === selectedProfileId) ?? robotCatalog[0];
  const hasJumpCap = Boolean(activeRobot?.canJump);
  const hasFoldCap = Boolean(activeRobot?.hasFold);

  useEffect(() => {
    if (!capturingKey) return;
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      e.stopPropagation();
      if (e.key === 'Escape') {
        setCapturingKey(null);
        return;
      }
      const { swappedWith } = setKeyBinding(capturingKey, e.code);
      if (swappedWith) {
        pushToast('info', `已交换冲突键位：${swappedWith}`);
      }
      setCapturingKey(null);
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [capturingKey, setKeyBinding, pushToast]);

  const patchParams = (patch: Partial<RobotParameters>) => {
    setParams((prev) => {
      const next = { ...prev, ...patch };
      onDirectParamsChange?.(patch);
      if (patch.projectileMuzzleSpeedMps !== undefined) {
        void commands.updateRobotParams?.({ muzzleSpeedMps: patch.projectileMuzzleSpeedMps });
      }
      return next;
    });
  };

  const updateSensors = (patch: Partial<typeof sensorsStatus>) => {
    patchSensorsStatus(patch);
    void commands.updateSensorsConfig?.(patch);
  };

  const handleControlMode = (mode: ControlSource) => {
    if (mode === 'mcu' && !capabilities.canRunRenodeMcu) {
      pushToast('warning', '本地真单片机仿真需连接本地桌面端');
      return;
    }
    setControlSource(mode);
  };

  const renderKeyCap = (
    action: keyof KeyBindingsConfig,
    accent: 'primary' | 'cyan' | 'gold' = 'primary',
    minWidth = 34
  ) => {
    const listening = capturingKey === action;
    const color =
      accent === 'cyan' ? '#7CE6FC' : accent === 'gold' ? '#F4C461' : '#EFF5FC';
    return (
      <button
        type="button"
        onClick={() => setCapturingKey(listening ? null : action)}
        className={`h-[24px] px-1.5 rounded-[3px] border text-[10.5px] font-bold font-mono cursor-pointer transition-colors ${
          listening
            ? 'bg-[#3B2814] border-[#F4A261] text-[#FFE0B5] animate-pulse'
            : 'bg-[#172436] border-[#446284] hover:border-[#00B4D8]'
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
      className={`w-[420px] max-w-[94vw] ${
        maxHeightPx ? '' : 'max-h-[calc(100vh-92px)]'
      } flex flex-col p-3 ${className}`}
      data-quick-sim-popover
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-[#253852]">
        <span className="text-[13px] font-bold text-[#F1F6FC]">战车与操控</span>
        <div className="flex items-center gap-2">
          {controlSource === 'mcu' && (
            <div className="flex items-center gap-1.5 rounded-[3px] border border-[#344C68] bg-[#101C2B]/85 px-2 py-0.5 font-mono text-[10.5px]">
              <span className="font-bold text-[#F4C461]">
                {mcuBoards[0] ? `${mcuBoards[0].simSpeedRatio.toFixed(2)}×` : '—'}
              </span>
              <span className="text-[#58708C]">·</span>
              <span className="text-[#7CE6FC]">
                {mcuBoards.length} 板在线
              </span>
            </div>
          )}
          <button
            type="button"
            onClick={onClose}
            className="p-0.5 text-[#95ABC6] hover:text-white cursor-pointer"
            aria-label="关闭战车与操控面板"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Scrollable 5-Section Body */}
      <div className="mt-2 flex-1 overflow-y-auto sm-scroll pr-1 space-y-2.5 text-xs">
        {/* SECTION 1: 战车选择 */}
        <section className="space-y-1">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-[#DCE8F5]">当前战车包</span>
            {onOpenPlayerSettings && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenPlayerSettings();
                }}
                className="text-[10.5px] font-semibold text-[#7CE6FC] hover:underline cursor-pointer"
              >
                席位与切车 (P) ▸
              </button>
            )}
          </div>
          <select
            value={selectedProfileId}
            onChange={(e) => setSelectedProfileId(e.target.value)}
            className="w-full h-[28px] px-2 rounded-[3px] bg-[#0E1624] border border-[#304663] text-[11.5px] text-[#F1F6FC] focus:outline-none focus:border-[#00B4D8]"
          >
            {robotCatalog.map((r) => (
              <option key={r.profileId} value={r.profileId}>
                {r.displayNameOverride ?? (r.displayNameKey ? t(r.displayNameKey) : r.profileId)} (
                {r.canJump ? '可跳跃' : r.hasFold ? '可折叠' : r.canStrafe ? '全向' : '标准'})
              </option>
            ))}
          </select>
        </section>

        <div className="h-px bg-[#253852]/80" />

        {/* SECTION 2: 操控模式 & 键位 / 板卡 */}
        <section className="space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-[#DCE8F5]">操控模式</span>
            {!lobbyRules.allowDirectControl && (
              <span className="text-[10px] text-[#F4A261]">房间规则已禁用直控</span>
            )}
          </div>

          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              onClick={() => handleControlMode('direct')}
              className={`h-[28px] rounded-[3px] border text-[11.5px] font-semibold cursor-pointer transition-colors ${
                controlSource === 'direct'
                  ? 'bg-[#123D54] border-[#00C8EC] text-white'
                  : 'bg-[#101927] border-[#2C425E] text-[#9EB5CE] hover:text-white'
              }`}
            >
              键鼠直控
            </button>
            <button
              type="button"
              onClick={() => handleControlMode('mcu')}
              className={`h-[28px] rounded-[3px] border text-[11.5px] font-semibold cursor-pointer transition-colors ${
                controlSource === 'mcu'
                  ? 'bg-[#143D30] border-[#36D97C] text-white'
                  : 'bg-[#101927] border-[#2C425E] text-[#9EB5CE] hover:text-white'
              }`}
            >
              本地真单片机
            </button>
          </div>

          {!capabilities.canRunRenodeMcu && (
            <div className="flex items-center justify-between gap-2">
              <CapabilityGateBadge
                requiredCapability="canRunRenodeMcu"
                labelLocked="真单片机需本地引擎"
                compact
                showActions={false}
              />
              <button
                type="button"
                onClick={() => {
                  triggerLocalEngineWakeup(commands.wakeupLocalEngine);
                  pushToast('info', '正在唤醒本地引擎…');
                }}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[3px] bg-[#16273B] hover:bg-[#1E354F] border border-[#35597D] text-[10.8px] font-medium text-[#8CE6FA] hover:text-white transition-colors cursor-pointer"
              >
                <Zap className="w-3 h-3" />
                <span>唤醒本地引擎</span>
              </button>
            </div>
          )}

          {controlSource === 'direct' ? (
            <div className="p-2 rounded-[4px] bg-[#070C15]/85 border border-[#2C425E] space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-[11.5px] font-semibold text-[#EEF4FC]">快捷键位绑定</span>
                <button
                  type="button"
                  onClick={resetKeyBindings}
                  className="text-[10.5px] text-[#7CE6FC] hover:underline cursor-pointer"
                >
                  恢复默认
                </button>
              </div>
              <div className="grid grid-cols-2 gap-2 items-center">
                {/* Left: WASD inverted-T */}
                <div className="flex flex-col items-center gap-1">
                  {renderKeyCap('moveForward', 'primary', 32)}
                  <div className="flex items-center gap-1">
                    {renderKeyCap('moveLeft', 'primary', 32)}
                    {renderKeyCap('moveBackward', 'primary', 32)}
                    {renderKeyCap('moveRight', 'primary', 32)}
                  </div>
                  <span className="text-[10px] text-[#95ABC6]">底盘移动</span>
                </div>
                {/* Right: Spin & Jump/Fold */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] text-[#B4C6DA]">小陀螺</span>
                    {renderKeyCap('spinTop', 'cyan', 58)}
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] text-[#B4C6DA]">超级电容</span>
                    {renderKeyCap('superCap', 'cyan', 58)}
                  </div>
                  {hasJumpCap && (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] text-[#B4C6DA]">跳跃</span>
                      {renderKeyCap('jump', 'gold', 58)}
                    </div>
                  )}
                  {hasFoldCap && (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] text-[#B4C6DA]">折叠/展开</span>
                      {renderKeyCap('crouchFold', 'gold', 58)}
                    </div>
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div className="space-y-1.5">
              {mcuBoards.length === 0 ? (
                <div className="p-2.5 rounded-[4px] bg-[#070C15]/85 border border-[#2C425E] text-[11px] text-[#95ABC6]">
                  未检测到运行中的电控板卡。连接本地引擎并加载机器人包后将自动列出主控板。
                </div>
              ) : (
                mcuBoards.map((board) => (
                  <div
                    key={board.boardId}
                    className="p-2.5 rounded-[4px] bg-[#070C15]/85 border border-[#2C425E] space-y-1.5"
                  >
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <Cpu className="w-3.5 h-3.5 text-[#36D97C] shrink-0" />
                        <span className="font-semibold text-[#F1F6FC] truncate">
                          {board.boardName}
                        </span>
                        <span className="px-1 rounded bg-[#18273B] text-[9.5px] font-mono text-[#7CE6FC]">
                          {board.role}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => void commands.restartMcuBoard?.(board.boardId)}
                        className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-[#1A2C42] border border-[#35506F] text-[10px] text-[#DCE8F5] hover:border-[#00B4D8] cursor-pointer"
                      >
                        <RotateCcw className="w-2.5 h-2.5" />
                        复位
                      </button>
                    </div>
                    <div className="flex items-center justify-between text-[10.5px] font-mono text-[#95ABC6]">
                      <span>速率 {board.simSpeedRatio.toFixed(2)}×</span>
                      <span>CAN {board.canTxRateHz}/{board.canRxRateHz}Hz</span>
                      <label className="inline-flex items-center gap-1 cursor-pointer text-[#DCE8F5]">
                        <span>GDB:{board.gdbPort}</span>
                        <input
                          type="checkbox"
                          checked={board.gdbConnected}
                          onChange={(e) =>
                            void commands.toggleMcuGdb?.(board.boardId, e.target.checked)
                          }
                          className="accent-[#00B4D8]"
                        />
                      </label>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}
        </section>

        <div className="h-px bg-[#253852]" />

        {/* SECTION 3: 内联算法外设 SensorPanel (UVC / Hikvision / WSL2 / CDC / MID-360) */}
        <section className="space-y-2">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[#EEF4FC]">
              <Usb className="w-3.5 h-3.5 text-[#7CE6FC]" />
              <span>算法外设与视觉链路</span>
            </div>
            <CapabilityGateBadge
              requiredCapability="canBridgeWslSensors"
              labelReady="WSL2 就绪"
              labelLocked="需本地引擎"
              compact
              showActions={false}
            />
          </div>

          <div className="p-2.5 rounded-[4px] bg-[#070C15]/85 border border-[#2C425E] space-y-2">
            {/* Industrial Camera */}
            <TacticalToggleSwitch
              title="工业相机流（UVC / 海康 U3V）"
              compact
              checked={sensorsStatus.enabled}
              disabled={!capabilities.canBridgeWslSensors}
              onChange={(enabled) => updateSensors({ enabled })}
            />
            <div className="grid grid-cols-2 gap-2">
              <NativeSegmentedSelector<'uvc-mjpeg' | 'hikvision-u3v'>
                height={24}
                value={sensorsStatus.cameraMode}
                options={[
                  { value: 'hikvision-u3v', label: '海康 U3V', disabled: !capabilities.canBridgeWslSensors },
                  { value: 'uvc-mjpeg', label: 'UVC', disabled: !capabilities.canBridgeWslSensors },
                ]}
                onChange={(cameraMode) => updateSensors({ cameraMode })}
              />
              <select
                value={sensorsStatus.selectedWslDistro}
                disabled={!capabilities.canBridgeWslSensors}
                onChange={(e) => updateSensors({ selectedWslDistro: e.target.value })}
                className="h-[24px] px-2 rounded-[3px] bg-[#142338] border border-[#385371] text-[10.5px] text-[#DCE8F5]"
                title="WSL2 发行版"
              >
                {sensorsStatus.availableWslDistros.map((d) => (
                  <option key={d} value={d}>
                    WSL2: {d}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex items-center justify-between text-[10.5px] font-mono text-[#95ABC6]">
              <span>
                {sensorsStatus.cameraWidth}×{sensorsStatus.cameraHeight} @{' '}
                <strong className="text-[#7CE6FC]">{sensorsStatus.cameraFps} FPS</strong>
              </span>
              <span className="text-[#36D97C]">
                {sensorsStatus.enabled && sensorsStatus.cameraBandwidthMbps > 0
                  ? `${sensorsStatus.cameraBandwidthMbps.toFixed(1)} Mbps`
                  : '--'}
              </span>
              <button
                type="button"
                onClick={() => setCamAdvOpen((v) => !v)}
                className="text-[#7CE6FC] hover:underline cursor-pointer"
              >
                {camAdvOpen ? '收起' : '串口/雷达 ▸'}
              </button>
            </div>

            {camAdvOpen && (
              <div className="pt-2 border-t border-[#1D3048] space-y-1.5 text-[10.8px]">
                <div className="flex items-center justify-between text-[#B4C6DA]">
                  <span>虚拟串口 CDC-ACM</span>
                  <span
                    className={`font-mono ${
                      sensorsStatus.cdcSerialAttached ? 'text-[#36D97C]' : 'text-[#7A92AD]'
                    }`}
                  >
                    {sensorsStatus.cdcSerialAttached ? '已挂载 /dev/ttyACM0' : '未挂载'}
                  </span>
                </div>
                <TacticalToggleSwitch
                  title={`MID-360 激光雷达 (${sensorsStatus.mid360TargetHost}:${sensorsStatus.mid360TargetPort})`}
                  compact
                  checked={sensorsStatus.mid360UdpEnabled}
                  disabled={!capabilities.canBridgeWslSensors}
                  onChange={(mid360UdpEnabled) => updateSensors({ mid360UdpEnabled })}
                />
              </div>
            )}
          </div>
        </section>

        <div className="h-px bg-[#253852]" />

        {/* SECTION 4: 参数调校 */}
        <section className="space-y-2">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-[#EEF4FC]">
              <Sliders className="w-3.5 h-3.5 text-[#7CE6FC]" />
              <span>{controlSource === 'direct' ? '直控参数设置' : '电控仿真参数'}</span>
            </div>
            <button
              type="button"
              onClick={() => {
                setParams({ ...DEFAULT_ROBOT_PARAMETERS });
                setMouseSensitivity(36);
                setSupplyVoltage(25.2);
                setBatteryResistanceMohm(40);
              }}
              className="text-[10.5px] text-[#7CE6FC] hover:underline cursor-pointer"
            >
              恢复默认
            </button>
          </div>

          {controlSource === 'direct' ? (
            <div className="p-2.5 rounded-[4px] bg-[#070C15]/85 border border-[#2C425E] space-y-2">
              <label className="grid grid-cols-[78px_1fr_54px] items-center gap-2">
                <span className="text-[11px] text-[#B4C6DA]">最大速度</span>
                <input
                  type="range"
                  min={0.5}
                  max={6.0}
                  step={0.1}
                  value={params.directControlMoveSpeedMps}
                  onChange={(e) =>
                    patchParams({ directControlMoveSpeedMps: Number(e.target.value) })
                  }
                  className="accent-[#00B4D8]"
                />
                <span className="text-right font-mono text-[10.8px] text-[#7CE6FC]">
                  {params.directControlMoveSpeedMps.toFixed(1)} m/s
                </span>
              </label>

              <label className="grid grid-cols-[78px_1fr_54px] items-center gap-2">
                <span className="text-[11px] text-[#B4C6DA]">小陀螺转速</span>
                <input
                  type="range"
                  min={0}
                  max={25}
                  step={0.5}
                  value={params.directControlSpinRateRadS}
                  onChange={(e) =>
                    patchParams({ directControlSpinRateRadS: Number(e.target.value) })
                  }
                  className="accent-[#00B4D8]"
                />
                <span className="text-right font-mono text-[10.8px] text-[#7CE6FC]">
                  {params.directControlSpinRateRadS.toFixed(1)} rad
                </span>
              </label>

              <label className="grid grid-cols-[78px_1fr_54px] items-center gap-2">
                <span className="text-[11px] text-[#B4C6DA]">鼠标灵敏度</span>
                <input
                  type="range"
                  min={1}
                  max={100}
                  step={1}
                  value={mouseSensitivity}
                  onChange={(e) => setMouseSensitivity(Number(e.target.value))}
                  className="accent-[#00B4D8]"
                />
                <span className="text-right font-mono text-[10.8px] text-[#7CE6FC]">
                  {mouseSensitivity}
                </span>
              </label>

              <label className="grid grid-cols-[78px_1fr_54px] items-center gap-2">
                <span className="text-[11px] text-[#B4C6DA]">弹丸初速</span>
                <input
                  type="range"
                  min={10}
                  max={35}
                  step={0.5}
                  value={params.projectileMuzzleSpeedMps}
                  onChange={(e) =>
                    patchParams({ projectileMuzzleSpeedMps: Number(e.target.value) })
                  }
                  className="accent-[#00B4D8]"
                />
                <span className="text-right font-mono text-[10.8px] text-[#7CE6FC]">
                  {params.projectileMuzzleSpeedMps.toFixed(1)} m/s
                </span>
              </label>

              <div className="pt-1 border-t border-[#1D3048] space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-[#B4C6DA] shrink-0">辅助自瞄</span>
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
                <TacticalToggleSwitch
                  title="超级电容放电"
                  compact
                  checked={params.superCapEnabled}
                  onChange={(superCapEnabled) => patchParams({ superCapEnabled })}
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
            </div>
          ) : (
            <div className="p-2.5 rounded-[4px] bg-[#070C15]/85 border border-[#2C425E] space-y-2">
              <label className="grid grid-cols-[88px_1fr_54px] items-center gap-2">
                <span className="text-[11px] text-[#B4C6DA]">供电电压</span>
                <input
                  type="range"
                  min={18}
                  max={26}
                  step={0.1}
                  value={supplyVoltage}
                  onChange={(e) => setSupplyVoltage(Number(e.target.value))}
                  className="accent-[#36D97C]"
                />
                <span className="text-right font-mono text-[10.8px] text-[#7CE6FC]">
                  {supplyVoltage.toFixed(1)} V
                </span>
              </label>
              <label className="grid grid-cols-[88px_1fr_54px] items-center gap-2">
                <span className="text-[11px] text-[#B4C6DA]">电池内阻</span>
                <input
                  type="range"
                  min={0}
                  max={100}
                  step={1}
                  value={batteryResistanceMohm}
                  onChange={(e) => setBatteryResistanceMohm(Number(e.target.value))}
                  className="accent-[#36D97C]"
                />
                <span className="text-right font-mono text-[10.8px] text-[#7CE6FC]">
                  {batteryResistanceMohm} mΩ
                </span>
              </label>
            </div>
          )}
        </section>

        <div className="h-px bg-[#253852]" />

        {/* SECTION 5: 快捷操作 */}
        <section className="space-y-2">
          <div className="grid grid-cols-2 gap-2">
            <TacticalActionBtn
              variant="primary"
              disabled={!lobbyRules.allowRobotUpright}
              onClick={() => onRobotAction?.('upright-robot')}
            >
              一键扶正
            </TacticalActionBtn>
            <TacticalActionBtn
              variant="primary"
              disabled={!lobbyRules.allowReturnToSpawn}
              onClick={() => onRobotAction?.('return-to-spawn')}
            >
              回到出生点
            </TacticalActionBtn>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <TacticalActionBtn
              variant="ghost"
              active={openOverlays.oscilloscope}
              onClick={() => {
                if (!openOverlays.oscilloscope) onClose();
                toggleOverlay('oscilloscope');
              }}
            >
              <Activity className="w-3.5 h-3.5" />
              <span>{openOverlays.oscilloscope ? '关闭示波器' : '实时示波器'}</span>
            </TacticalActionBtn>
            <TacticalActionBtn
              variant="ghost"
              onClick={() => {
                onClose();
                if (typeof window !== 'undefined') {
                  window.dispatchEvent(new Event('simmaster:open-settings-expanded'));
                } else {
                  openOverlay('settings');
                }
              }}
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

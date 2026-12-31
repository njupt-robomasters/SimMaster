import { memo } from 'react';
import { Activity, Crosshair, X } from 'lucide-react';
import type { ControlSource, EngineCapabilities, McuBoardTelemetry } from '@/contracts';
import { useI18n } from '@/i18n';
import type { RobotParameters } from '@/sim/types';
import { useAppStore } from '@/store';
import type { McuRuntimeTelemetry } from '@/store/types';
import { DesktopClientHoverTip } from '@/ui/common/DesktopClientHoverTip';
import { robotZipDrop } from '@/ui/common/robotZipDrop';
import { AlgorithmPeripheralsSection } from './AlgorithmPeripheralsSection';
import { ArenaChamferFrame, SM_THEME, TacticalActionBtn } from './arenaTheme';
import { McuRuntimeBadge } from './McuRuntimeBadge';
import { McuBoardList } from './quickSim/McuBoardList';
import { QuickKeyBindings, useKeyCapture } from './quickSim/QuickKeyBindings';
import { RobotParameterCards } from './quickSim/RobotParameterCards';
import { useSensorBridge } from './quickSim/useSensorBridge';
import { useControlMode, useRobotProfile } from './quickSim/useSimSelection';

export { getMcuRtfColor } from './McuRuntimeBadge';

export interface QuickSimPopoverProps {
  onClose: () => void;
  onOpenPlayerSettings?: () => void;
  onRobotAction?: (action: 'upright-robot') => void;
  onDirectParamsChange?: (patch: Partial<RobotParameters>) => void;
  profileIdOverride?: string;
  controlSourceOverride?: ControlSource;
  mcuRuntimeOverride?: McuRuntimeTelemetry;
  mcuBoardsOverride?: McuBoardTelemetry[];
  capabilitiesOverride?: Partial<EngineCapabilities>;
  maxHeightPx?: number;
  className?: string;
}

function QuickActions({ isLoggedInRobot, onRobotAction }: {
  isLoggedInRobot: boolean;
  onRobotAction: QuickSimPopoverProps['onRobotAction'];
}) {
  const { t } = useI18n();
  const allowRobotUpright = useAppStore((s) => s.lobbyRules.allowRobotUpright);
  const openOverlays = useAppStore((s) => s.openOverlays);
  const toggleOverlay = useAppStore((s) => s.toggleOverlay);
  return (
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
      <TacticalActionBtn
        className="w-full"
        variant="primary"
        disabled={!allowRobotUpright}
        onClick={() => onRobotAction?.('upright-robot')}
      >
        {t('globalTopChrome.RightRobot')}
      </TacticalActionBtn>
    </section>
  );
}

function ControlModeSelector({ mode }: { mode: ReturnType<typeof useControlMode> }) {
  const { t } = useI18n();
  const allowDirectControl = useAppStore((s) => s.lobbyRules.allowDirectControl);
  const {
    controlSource, selectDirect, selectMcu, mcuClickable, requiresDesktop,
    electronEngineConnecting, handleWakeup, handleDownload,
  } = mode;
  if (!mode.showModeSelector) return null;

  return (
    <>
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-semibold text-[#DCE8F5]">{t('globalTopChrome.InputMode')}</span>
        {!allowDirectControl && <span className="text-[10px] text-[#F4A261]">{t('globalTopChrome.DirectControlDisabled')}</span>}
      </div>
      <div className="grid grid-cols-2 gap-1.5">
        <button
          type="button"
          data-quick-sim-mode="direct"
          onClick={selectDirect}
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
            disabled={requiresDesktop}
            placement="left"
            onWakeup={handleWakeup}
            onDownload={handleDownload}
            className="w-full"
          >
            <button
              type="button"
              data-quick-sim-mode="mcu"
              aria-disabled={!mcuClickable ? true : undefined}
              title={electronEngineConnecting ? t('mcu.Connect') : undefined}
              onClick={selectMcu}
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
  );
}

/** Robot selection, control mode, and tuning with the current vehicle's capabilities. */
export const QuickSimPopover = memo(function QuickSimPopover({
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
  const { t } = useI18n();
  const importRobotZip = useAppStore((s) => s.commands.importRobotZip);
  const pushToast = useAppStore((s) => s.pushToast);
  const mode = useControlMode(controlSourceOverride, capabilitiesOverride, profileIdOverride);
  const { controlSource, capabilities, handleWakeup, handleDownload } = mode;
  const {
    robotCatalog, activeRobot, selectedProfileId, selectedRobotId,
    isLoggedInRobot, isVehicleSwitchLocked, handleProfileChange,
  } = useRobotProfile(controlSource, profileIdOverride);
  const capture = useKeyCapture();
  const sensors = useSensorBridge(controlSource === 'mcu' && capabilities.canBridgeWslSensors);

  return (
    <ArenaChamferFrame
      cutSize={10}
      accentEdge="top"
      accentColor={SM_THEME.blue}
      showBrackets
      style={maxHeightPx ? { maxHeight: `${maxHeightPx}px` } : undefined}
      className={`w-[420px] max-w-[94vw] ${maxHeightPx ? '' : 'max-h-[calc(100vh-92px)]'} flex flex-col p-3 ${className}`}
      data-quick-sim-popover
      {...robotZipDrop(importRobotZip)}
      data-keybind-capturing={capture.capturingKey ? 'true' : undefined}
    >
      {/* Header */}
      <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-[#253852]">
        <span className="text-[13px] font-bold text-[#F1F6FC] whitespace-nowrap">{t('globalTopChrome.RobotControls')}</span>
        <div className="flex items-center gap-2 min-w-0">
          {controlSource === 'mcu' && (
            <McuRuntimeBadge runtimeOverride={mcuRuntimeOverride} boardsOverride={mcuBoardsOverride} />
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
                {r.isCustomImported ? t('robotPackage.CustomImported', r.profileId) : t(r.displayNameKey)}
              </option>
            ))}
          </select>
        </section>

        <div className="h-px bg-[#253852]/80" />

        <div className="h-px bg-[#253852]/80" />

        {/* SECTION 2: Control Mode & Keybinds / Boards */}
        <section className="space-y-1.5">
          <ControlModeSelector mode={mode} />

          {controlSource === 'direct' ? (
            <QuickKeyBindings capture={capture} activeRobot={activeRobot} />
          ) : (
            <McuBoardList
              selectedProfileId={selectedProfileId}
              canUseOpenOcd={capabilities.canUseOpenOcd}
              mcuRuntimeOverride={mcuRuntimeOverride}
              mcuBoardsOverride={mcuBoardsOverride}
            />
          )}
        </section>

        {/* SECTION 3: Algorithm Peripherals (MCU simulation mode ONLY; hidden in direct control) */}
        {controlSource === 'mcu' && sensors.unlocked && (
          <>
            <div className="h-px bg-[#253852]" />

            <AlgorithmPeripheralsSection
              {...sensors}
              profileId={selectedProfileId}
              onWakeupDesktop={handleWakeup}
              onDownloadDesktop={handleDownload}
              onCopyNotice={(txt) => pushToast('success', t('globalTopChrome.Copied', txt), 2200, 'sim:copy')}
            />
          </>
        )}

        <div className="h-px bg-[#253852]" />

        <RobotParameterCards
          controlSource={controlSource}
          activeRobot={activeRobot}
          selectedRobotId={selectedRobotId}
          onDirectParamsChange={onDirectParamsChange}
        />

        <div className="h-px bg-[#253852]" />
        <QuickActions isLoggedInRobot={isLoggedInRobot} onRobotAction={onRobotAction} />
      </div>
    </ArenaChamferFrame>
  );
});

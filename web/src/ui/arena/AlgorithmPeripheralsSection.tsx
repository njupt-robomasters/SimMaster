import { useCallback, useEffect, useRef, useState } from 'react';
import type { SensorsBridgeStatus } from '@/contracts';
import type { SensorPendingTransitions, ToastKind } from '@/store/types';
import { DesktopClientHoverTip } from '@/ui/common/DesktopClientHoverTip';
import { copyTextToClipboard } from '@/ui/common/clipboard';
import { CameraCard } from './peripherals/CameraCard';
import { LidarCard, useLidarSettings } from './peripherals/LidarCard';
import { SELECT_CLASS } from './peripherals/PeripheralCard';
import { SerialCard, useSerialSettings } from './peripherals/SerialCard';
import { useCameraSettings } from './peripherals/useCameraSettings';
import type { ConfigureSensors } from './peripherals/useSensorDraft';
import { useSensorToggles } from './peripherals/useSensorToggles';

export { formatSerialBoardLabel } from './peripherals/SerialCard';
export { resolveTargetCameraFps } from './peripherals/useCameraSettings';

export interface AlgorithmPeripheralsSectionProps {
  sensorsStatus: SensorsBridgeStatus;
  pendingTransitions?: SensorPendingTransitions;
  unlocked: boolean;
  profileId?: string;
  showWslRow?: boolean;
  refreshingWslDistros?: boolean;
  onConfigure: ConfigureSensors;
  onRefreshWslDistros?: () => void;
  onWakeupDesktop?: () => void;
  onDownloadDesktop?: () => void;
  onCopyNotice?: (copiedText: string) => void;
  onNotifyToast?: (
    kind: ToastKind,
    message: string,
    durationMs?: number,
    dedupeKey?: string,
  ) => void;
  cameraMountCommand?: string;
  serialMountCommand?: string;
  serialDialoutHint?: string;
  serialError?: string | null;
  className?: string;
}

const WSL_DISTRO_TOOLTIP =
  '选择目标 WSL2 发行版。挂载后同一 WSL2 内核下的 Docker 容器可通过 --device 或 --network=host 访问外设。';

function isWindowsHost(): boolean {
  if (typeof navigator === 'undefined') return false;
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = nav.userAgentData?.platform || navigator.platform || navigator.userAgent || '';
  return /win/i.test(platform);
}

function useSensorNotices(onCopyNotice: AlgorithmPeripheralsSectionProps['onCopyNotice']) {
  const [noticeText, setNoticeText] = useState<string | null>(null);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const showNotice = useCallback((message: string) => {
    if (noticeTimerRef.current !== null) {
      clearTimeout(noticeTimerRef.current);
    }
    setNoticeText(message);
    noticeTimerRef.current = setTimeout(() => {
      noticeTimerRef.current = null;
      setNoticeText(null);
    }, 2500);
  }, []);

  useEffect(
    () => () => {
      if (noticeTimerRef.current !== null) {
        clearTimeout(noticeTimerRef.current);
        noticeTimerRef.current = null;
      }
    },
    [],
  );

  const handleCopy = useCallback(
    async (value: string) => {
      const trimmed = value.trim();
      if (!trimmed) return;
      try {
        await copyTextToClipboard(trimmed);
        onCopyNotice?.(trimmed);
      } catch {
        showNotice('复制失败，请重试');
      }
    },
    [onCopyNotice, showNotice],
  );

  return { noticeText, showNotice, handleCopy };
}

/**
 * 1:1 native SimMaster `SensorPanel` ("算法外设"):
 * - WSL distro row (Windows / when distros are present)
 * - Card 1: USB 串口 (CDC-ACM)
 * - Card 2: 工业相机 (UVC / 海康 USB3 Vision)
 * - Card 3: MID-360 雷达
 * Toggle switches control mount/enable only; when unlocked, parameters stay visible and editable even
 * while OFF, with common settings exposed directly and low-frequency identity/noise options tucked
 * under "高级设置 ▾". Pure-web sessions gate the section behind `DesktopClientHoverTip`.
 */
export function AlgorithmPeripheralsSection({
  sensorsStatus,
  pendingTransitions,
  unlocked,
  showWslRow,
  refreshingWslDistros = false,
  onConfigure,
  onRefreshWslDistros,
  onWakeupDesktop,
  onDownloadDesktop,
  onCopyNotice,
  onNotifyToast,
  cameraMountCommand,
  serialMountCommand,
  serialError,
  className = '',
}: AlgorithmPeripheralsSectionProps) {
  const { noticeText, showNotice, handleCopy } = useSensorNotices(onCopyNotice);

  // The desktop hover wrapper can appear or disappear. Keep drafts outside its subtree.
  const editor = { sensorsStatus, onConfigure, showNotice };
  const serial = useSerialSettings(editor);
  const camera = useCameraSettings(editor);
  const lidar = useLidarSettings(editor);
  const toggles = useSensorToggles({
    sensorsStatus,
    pendingTransitions,
    unlocked,
    onConfigure,
    onNotifyToast,
    readLidarEnablePatch: lidar.readPendingHostsPatch,
  });

  const resolvedShowWslRow =
    showWslRow ?? (isWindowsHost() || sensorsStatus.availableWslDistros.length > 0);
  const wslDistros = sensorsStatus.availableWslDistros;

  const isCapturing = sensorsStatus.cameraLiveSettings?.streaming === true;
  const delays = [
    ['图像', isCapturing ? sensorsStatus.cameraLatencyMs : null],
    ['IMU', toggles.serial.checked ? sensorsStatus.imuLatencyMs : null],
    ['Δt', isCapturing && toggles.serial.checked ? sensorsStatus.imageImuDeltaMs : null],
  ] as const;

  const sectionContent = (
    <section
      className={`w-full space-y-2 ${className}`}
      data-sim-sensors-section
      data-sensors-unlocked={unlocked ? 'true' : 'false'}
    >
      {/* Section Header */}
      <div className="text-[11.5px] font-semibold text-[#EEF4FC]">算法外设</div>

      {delays.some(([, value]) => Number.isFinite(value)) && (
        <div className="flex flex-wrap justify-between gap-1 text-[10.5px] tabular-nums text-[#B4C6DA]"
          title="采样至发送完成的平均延迟（近 1 秒），Δt = 图像 − IMU" data-sensor-latency>
          {delays.map(([label, value]) => typeof value === 'number' && Number.isFinite(value) && (
            <span key={label}>{label} <span className="text-[#7CE6FC]">{value.toFixed(1)} ms</span></span>
          ))}
        </div>
      )}

      {/* WSL Distro Row */}
      {resolvedShowWslRow && (
        <div
          className="grid grid-cols-[auto_1fr_auto] gap-2 items-center"
          title={WSL_DISTRO_TOOLTIP}
          data-wsl-distro-row
        >
          <span className="text-[11px] text-[#B4C6DA] whitespace-nowrap">WSL 发行版</span>
          <select
            aria-label="WSL 发行版"
            title={WSL_DISTRO_TOOLTIP}
            value={sensorsStatus.selectedWslDistro}
            disabled={!unlocked || refreshingWslDistros || wslDistros.length === 0}
            onChange={(e) => onConfigure({ selectedWslDistro: e.target.value })}
            className={SELECT_CLASS}
          >
            {wslDistros.length === 0 ? (
              <option value="">{refreshingWslDistros ? '探测中...' : '未检测到可用 WSL'}</option>
            ) : (
              wslDistros.map((distro) => (
                <option key={distro} value={distro}>
                  {distro}
                </option>
              ))
            )}
          </select>
          <button
            type="button"
            disabled={!unlocked || refreshingWslDistros}
            onClick={() => onRefreshWslDistros?.()}
            className="h-[24px] px-2.5 rounded-[3px] bg-[#142338] border border-[#385371] text-[11px] text-[#7CE6FC] hover:bg-[#1B2F4B] hover:border-[#4E83B5] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap transition-colors"
            data-wsl-refresh-btn
          >
            刷新
          </button>
        </div>
      )}

      <SerialCard
        sensorsStatus={sensorsStatus}
        toggle={toggles.serial}
        settings={serial}
        handleCopy={handleCopy}
        serialError={serialError}
        serialMountCommand={serialMountCommand}
      />
      <CameraCard
        sensorsStatus={sensorsStatus}
        toggle={toggles.camera}
        settings={camera}
        handleCopy={handleCopy}
        cameraMountCommand={cameraMountCommand}
      />
      <LidarCard sensorsStatus={sensorsStatus} toggle={toggles.lidar} settings={lidar} handleCopy={handleCopy} />

      {/* Transient feedback / validation notice */}
      {noticeText && (
        <div
          className="text-[10.5px] text-[#F4C461] leading-snug break-words"
          data-sensor-notice
        >
          {noticeText}
        </div>
      )}
    </section>
  );

  if (!unlocked) {
    return (
      <DesktopClientHoverTip
        disabled
        placement="left"
        onWakeup={onWakeupDesktop}
        onDownload={onDownloadDesktop}
        className="block w-full"
      >
        {sectionContent}
      </DesktopClientHoverTip>
    );
  }

  return sectionContent;
}

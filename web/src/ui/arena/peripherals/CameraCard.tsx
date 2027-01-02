import type { SensorsBridgeStatus } from '@/contracts';
import {
  AdvancedField, AdvancedPanel, COPY_CHIP_CLASS, DraftInput, MountError, PendingBadge,
  PeripheralCard, SELECT_CLASS, type SensorCardProps,
} from './PeripheralCard';
import { CAMERA_RESOLUTION_PRESETS, DEFAULT_HIK_VID_PID, type useCameraSettings } from './useCameraSettings';

interface CameraCardProps extends SensorCardProps {
  settings: ReturnType<typeof useCameraSettings>;
  cameraMountCommand?: string;
}

export function CameraCard({
  sensorsStatus, toggle, settings, handleCopy, cameraMountCommand,
}: CameraCardProps) {
  const { advanced, resolution, tuning, hik, uvc, selectMode } = settings;
  const isHikMode = sensorsStatus.cameraMode === 'hikvision-u3v';
  const isCapturing = sensorsStatus.cameraLiveSettings?.streaming === true;
  const isCameraMounted =
    (sensorsStatus.cameraNodes?.length ?? 0) > 0 ||
    (sensorsStatus.cameraNodes === undefined &&
      sensorsStatus.usbipListening &&
      !sensorsStatus.lastError);
  const cameraStateText = isCapturing ? '正在采集' : isCameraMounted ? '已挂载' : '等待挂载';
  const cameraStateColor = isCapturing || isCameraMounted ? '#36D97C' : '#B4C6DA';

  const cameraNodeChips: string[] =
    sensorsStatus.cameraNodes && sensorsStatus.cameraNodes.length > 0
      ? sensorsStatus.cameraNodes
      : isHikMode
        ? [DEFAULT_HIK_VID_PID]
        : sensorsStatus.cameraSymlink?.trim()
          ? [sensorsStatus.cameraSymlink.trim()]
          : [];

  const measuredFps = isCapturing && Number.isFinite(sensorsStatus.cameraMeasuredFps)
    ? Math.max(0, sensorsStatus.cameraMeasuredFps ?? 0) : 0;
  const resolvedMountCommand =
    cameraMountCommand ||
    `usbip attach --remote=127.0.0.1 --tcp-port=${sensorsStatus.usbipPort || 3240} --busid=1-1`;

  return (
    <PeripheralCard title="工业相机" toggle={toggle}>
      <div className="space-y-2" data-sensor-camera-body>
        {/* Status Row (visible only while mounted or mounting) */}
        {(toggle.checked || toggle.pending === 'mounting') && (
          <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 min-h-[22px]">
            {toggle.pending === 'mounting' ? (
              <PendingBadge toggle={toggle} />
            ) : (
              <span
                className="text-[11px] font-medium whitespace-nowrap"
                style={{ color: cameraStateColor }}
              >
                {cameraStateText}
              </span>
            )}
            <div className="flex flex-wrap items-center gap-1 min-w-0">
              {toggle.pending !== 'mounting' &&
                cameraNodeChips.map((chip) => (
                  <button
                    key={chip}
                    type="button"
                    title="点击复制地址或设备路径"
                    onClick={() => void handleCopy(chip)}
                    className={COPY_CHIP_CLASS}
                  >
                    {chip}
                  </button>
                ))}
            </div>
            <span
              className="shrink-0 font-mono text-[11px] font-semibold text-[#7CE6FC] tabular-nums whitespace-nowrap"
              data-camera-measured-fps
            >
              {measuredFps.toFixed(1)} FPS
            </span>
          </div>
        )}

        {/* Protocol & Resolution Row */}
        <div className="grid grid-cols-[1.25fr_1fr] gap-1.5">
          <select
            aria-label="相机协议"
            value={sensorsStatus.cameraMode}
            onChange={(e) => selectMode(e.target.value as SensorsBridgeStatus['cameraMode'])}
            className={SELECT_CLASS}
            data-camera-protocol-select
          >
            <option value="hikvision-u3v">海康 USB3 Vision</option>
            <option value="uvc-mjpeg">标准 USB 相机</option>
          </select>

          <select
            aria-label="相机分辨率"
            value={resolution.value}
            onChange={(e) => resolution.select(e.target.value)}
            className={SELECT_CLASS}
            data-camera-resolution-select
          >
            {CAMERA_RESOLUTION_PRESETS.map((p) => (
              <option key={`${p.width}x${p.height}`} value={`${p.width}x${p.height}`}>
                {p.label}
              </option>
            ))}
            <option value="custom">自定义</option>
          </select>
        </div>

        {resolution.isCustomSize && (
          <div className="grid grid-cols-[auto_1fr_auto_auto_1fr] items-center gap-1.5" data-camera-custom-size-row>
            <span className="text-[11px] text-[#B4C6DA]">宽</span>
            <DraftInput inputMode="numeric" aria-label="自定义宽度" draft={resolution.width} commit={resolution.commit} />
            <span className="text-[11px] text-[#7A94B0] px-0.5">×</span>
            <span className="text-[11px] text-[#B4C6DA]">高</span>
            <DraftInput inputMode="numeric" aria-label="自定义高度" draft={resolution.height} commit={resolution.commit} />
          </div>
        )}

        <div className="grid grid-cols-3 gap-1.5">
          <label className="space-y-1 min-w-0">
            <span className="block text-[10.5px] text-[#B4C6DA] truncate">目标帧率 (FPS)</span>
            <DraftInput
              inputMode="numeric"
              aria-label="目标帧率 (FPS)"
              data-camera-target-fps-input
              draft={tuning.fps}
              commit={tuning.commitFps}
            />
          </label>
          <label className="space-y-1 min-w-0">
            <span className="block text-[10.5px] text-[#B4C6DA] truncate">曝光 (ms)</span>
            <DraftInput inputMode="decimal" aria-label="曝光 (ms)" draft={tuning.exposure} commit={tuning.commitExposure} />
          </label>
          <label className="space-y-1 min-w-0">
            <span className="block text-[10.5px] text-[#B4C6DA] truncate">增益 (dB)</span>
            <DraftInput inputMode="decimal" aria-label="增益 (dB)" draft={tuning.gain} commit={tuning.commitGain} />
          </label>
        </div>

        {!isHikMode && (
          <AdvancedField
            label="Linux 固定软链"
            draft={uvc.symlink}
            commit={uvc.commit}
            placeholder="/dev/video0"
            data-camera-symlink-input
          />
        )}

        {toggle.checked && toggle.pending === null && sensorsStatus.lastError && (
          <MountError
            sensor="camera"
            message={sensorsStatus.lastError}
            command={resolvedMountCommand}
            handleCopy={handleCopy}
          />
        )}
        <AdvancedPanel sensor="camera" state={advanced}>
          {isHikMode ? (
            <>
              <AdvancedField label="VID:PID" readOnlyValue={DEFAULT_HIK_VID_PID} />
              <AdvancedField label="型号" draft={hik.model} commit={hik.commit} />
              <AdvancedField label="序列号" draft={hik.serial} commit={hik.commit} />
              <AdvancedField label="自定义名称" draft={hik.name} commit={hik.commit} placeholder="留空默认显示型号" />
            </>
          ) : (
            <>
              <AdvancedField label="设备名称" draft={uvc.name} commit={uvc.commit} />
              <AdvancedField label="VID:PID" draft={uvc.vidPid} commit={uvc.commit} />
              <AdvancedField label="序列号" draft={uvc.serial} commit={uvc.commit} />
            </>
          )}
        </AdvancedPanel>
      </div>
    </PeripheralCard>
  );
}

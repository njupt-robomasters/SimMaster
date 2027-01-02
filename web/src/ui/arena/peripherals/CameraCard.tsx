import type { SensorsBridgeStatus } from '@/contracts';
import { localizeRuntimeError, useI18n } from '@/i18n';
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
  const { t, language } = useI18n();
  const { advanced, resolution, tuning, hik, uvc, selectMode } = settings;
  const isHikMode = sensorsStatus.cameraMode === 'hikvision-u3v';
  const isCapturing = sensorsStatus.cameraLiveSettings?.streaming === true;
  const isCameraMounted =
    (sensorsStatus.cameraNodes?.length ?? 0) > 0 ||
    (sensorsStatus.cameraNodes === undefined &&
      sensorsStatus.usbipListening &&
      !sensorsStatus.lastError);
  const cameraStateText = isCapturing
    ? t('web.sensors.capturing')
    : isCameraMounted
      ? t('web.sensors.mounted')
      : t('web.sensors.waitingMount');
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
    <PeripheralCard title={t('web.sensors.cameraTitle')} toggle={toggle}>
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
                    title={t('web.sensors.clickToCopyPath')}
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
            aria-label={t('web.sensors.cameraProtocol')}
            value={sensorsStatus.cameraMode}
            onChange={(e) => selectMode(e.target.value as SensorsBridgeStatus['cameraMode'])}
            className={SELECT_CLASS}
            data-camera-protocol-select
          >
            <option value="hikvision-u3v">{t('web.sensors.hikvisionU3v')}</option>
            <option value="uvc-mjpeg">{t('web.sensors.standardUvc')}</option>
          </select>

          <select
            aria-label={t('web.sensors.cameraResolution')}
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
            <option value="custom">{t('web.sensors.customResolution')}</option>
          </select>
        </div>

        {resolution.isCustomSize && (
          <div className="grid grid-cols-[auto_1fr_auto_auto_1fr] items-center gap-1.5" data-camera-custom-size-row>
            <span className="text-[11px] text-[#B4C6DA]">{t('web.sensors.widthShort')}</span>
            <DraftInput inputMode="numeric" aria-label={t('web.sensors.customWidth')} draft={resolution.width} commit={resolution.commit} />
            <span className="text-[11px] text-[#7A94B0] px-0.5">×</span>
            <span className="text-[11px] text-[#B4C6DA]">{t('web.sensors.heightShort')}</span>
            <DraftInput inputMode="numeric" aria-label={t('web.sensors.customHeight')} draft={resolution.height} commit={resolution.commit} />
          </div>
        )}

        <div className="grid grid-cols-3 gap-1.5">
          <label className="space-y-1 min-w-0">
            <span className="block text-[10.5px] text-[#B4C6DA] truncate">{t('web.sensors.targetFps')}</span>
            <DraftInput
              inputMode="numeric"
              aria-label={t('web.sensors.targetFps')}
              data-camera-target-fps-input
              draft={tuning.fps}
              commit={tuning.commitFps}
            />
          </label>
          <label className="space-y-1 min-w-0">
            <span className="block text-[10.5px] text-[#B4C6DA] truncate">{t('web.sensors.exposureMs')}</span>
            <DraftInput inputMode="decimal" aria-label={t('web.sensors.exposureMs')} draft={tuning.exposure} commit={tuning.commitExposure} />
          </label>
          <label className="space-y-1 min-w-0">
            <span className="block text-[10.5px] text-[#B4C6DA] truncate">{t('web.sensors.gainDb')}</span>
            <DraftInput inputMode="decimal" aria-label={t('web.sensors.gainDb')} draft={tuning.gain} commit={tuning.commitGain} />
          </label>
        </div>

        {!isHikMode && (
          <AdvancedField
            label={t('web.sensors.linuxSymlink')}
            draft={uvc.symlink}
            commit={uvc.commit}
            placeholder="/dev/video0"
            data-camera-symlink-input
          />
        )}

        {toggle.checked && toggle.pending === null && sensorsStatus.lastError && (
          <MountError
            sensor="camera"
            message={localizeRuntimeError(sensorsStatus.lastError, sensorsStatus.lastError, language)}
            command={resolvedMountCommand}
            handleCopy={handleCopy}
          />
        )}
        <AdvancedPanel sensor="camera" state={advanced}>
          {isHikMode ? (
            <>
              <AdvancedField label="VID:PID" readOnlyValue={DEFAULT_HIK_VID_PID} />
              <AdvancedField label={t('web.sensors.modelName')} draft={hik.model} commit={hik.commit} />
              <AdvancedField label={t('web.sensors.serialNumber')} draft={hik.serial} commit={hik.commit} />
              <AdvancedField label={t('web.sensors.customName')} draft={hik.name} commit={hik.commit} placeholder={t('web.sensors.customNamePlaceholder')} />
            </>
          ) : (
            <>
              <AdvancedField label={t('web.sensors.deviceName')} draft={uvc.name} commit={uvc.commit} />
              <AdvancedField label="VID:PID" draft={uvc.vidPid} commit={uvc.commit} />
              <AdvancedField label={t('web.sensors.serialNumber')} draft={uvc.serial} commit={uvc.commit} />
            </>
          )}
        </AdvancedPanel>
      </div>
    </PeripheralCard>
  );
}

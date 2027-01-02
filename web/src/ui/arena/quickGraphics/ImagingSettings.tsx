import type { CameraImagingPreset, IspProfile, RenderQualityConfig } from '@/contracts';
import { useAppStore } from '@/store';
import { TacticalNumberSlider } from '@/ui/common/TacticalNumberSlider';
import {
  applyImagingDetailPatch, applyImagingPreset, applyManualExposure, ISP_PROFILE_OPTIONS_COMPACT,
  resolveGainDb, resolveManualExposureMs,
} from '@/ui/settings/graphicsPresetUtils';
import { SM_THEME, TacticalToggleSwitch } from '../arenaTheme';
import { PresetSelector } from './GraphicsSelectors';

const DEFAULT_CAMERA_FOV_DEG = 68;
const MIN_CAMERA_FOV_DEG = 45;
const MAX_CAMERA_FOV_DEG = 105;

const COLOR_SLIDERS = [
  { field: 'gamma', label: '伽玛', min: 0.65, max: 1.5, step: 0.01, precision: 2 },
  { field: 'contrast', label: '对比度', min: 0.5, max: 1.6, step: 0.01, precision: 2 },
  { field: 'saturation', label: '饱和度', min: 0, max: 2, step: 0.01, precision: 2 },
  { field: 'temperature', label: '色温微调', min: -0.3, max: 0.3, step: 0.005, precision: 3 },
  { field: 'tint', label: '色调偏移', min: -0.2, max: 0.2, step: 0.005, precision: 3 },
] as const;

function clampFov(value: number) {
  return Math.min(MAX_CAMERA_FOV_DEG, Math.max(MIN_CAMERA_FOV_DEG, Math.round(value)));
}

function DetailTitle({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-2">
      <span className="text-[10.5px] font-bold text-[#EEF4FC] whitespace-nowrap">{`— ${label}`}</span>
      <div className="flex-1 h-px bg-[#24374F]" />
    </div>
  );
}

function ImagingDetails({ renderQuality }: { renderQuality: RenderQualityConfig }) {
  const patchRenderQuality = useAppStore((s) => s.patchRenderQuality);
  const mainImaging = renderQuality.mainImaging;
  const isHikvision = mainImaging.ispProfile === 'hikvision-low-exp';
  const autoExposureOn = !isHikvision && mainImaging.autoExposure !== false;
  const manualExposureMs = resolveManualExposureMs(renderQuality);
  const manualGainDb = resolveGainDb(isHikvision ? renderQuality.aimbotImaging : mainImaging);
  const cameraFovDeg = typeof renderQuality.cameraFovDeg === 'number' && Number.isFinite(renderQuality.cameraFovDeg)
    ? clampFov(renderQuality.cameraFovDeg)
    : DEFAULT_CAMERA_FOV_DEG;

  const update = (patch: Partial<CameraImagingPreset>) =>
    applyImagingDetailPatch(patch, renderQuality, patchRenderQuality);
  const manual = (patch: { exposureMs?: number; gainDb?: number }) =>
    applyManualExposure(patch, renderQuality, patchRenderQuality);
  const handleCameraFovChange = (value: number) =>
    patchRenderQuality({ cameraFovDeg: clampFov(value), previewAimbotCamera: false });

  return (
    <div className="p-2 rounded-[4px] bg-[#070C15]/85 border border-[#283C54] space-y-2" data-imaging-details-panel>
      <div className="space-y-1.5" data-camera-fov-section>
        <DetailTitle label="镜头视角" />
        <TacticalNumberSlider
          label="视场角 (FOV)"
          labelClassName="w-[76px]"
          min={MIN_CAMERA_FOV_DEG}
          max={MAX_CAMERA_FOV_DEG}
          step={1}
          precision={0}
          unit="°"
          value={cameraFovDeg}
          onChange={handleCameraFovChange}
        />
      </div>

      <div className="space-y-1.5">
        <DetailTitle label="曝光" />
        {!isHikvision && (
          <TacticalToggleSwitch
            title="自动曝光"
            compact
            checked={autoExposureOn}
            onChange={(autoExposure) => update({ autoExposure })}
          />
        )}
        {autoExposureOn ? (
          <TacticalNumberSlider
            label="曝光补偿"
            labelClassName="w-[76px]"
            min={-3.0}
            max={3.0}
            step={0.05}
            precision={2}
            unit="EV"
            value={mainImaging.exposureEv}
            onChange={(exposureEv) => update({ exposureEv })}
          />
        ) : (
          <>
            <TacticalNumberSlider
              label="曝光时间"
              labelClassName="w-[76px]"
              min={0.1}
              max={30.0}
              step={0.1}
              precision={1}
              unit="ms"
              value={manualExposureMs}
              onChange={(exposureMs) => manual({ exposureMs })}
            />
            <TacticalNumberSlider
              label="增益"
              labelClassName="w-[76px]"
              min={0.0}
              max={24.0}
              step={0.1}
              precision={1}
              unit="dB"
              value={manualGainDb}
              onChange={(gainDb) => manual({ gainDb })}
            />
          </>
        )}
      </div>

      <div className="space-y-1.5">
        <DetailTitle label="色彩" />
        {COLOR_SLIDERS.map(({ field, ...slider }) => (
          <TacticalNumberSlider
            key={field}
            {...slider}
            labelClassName="w-[76px]"
            value={mainImaging[field] ?? 0}
            onChange={(value) => update({ [field]: value })}
          />
        ))}
      </div>

      {!isHikvision && (
        <div className="space-y-1.5">
          <DetailTitle label="灯条辉光" />
          <TacticalToggleSwitch
            title="灯条泛光"
            compact
            checked={renderQuality.bloom}
            onChange={(bloom) => patchRenderQuality({ bloom })}
          />
          <TacticalNumberSlider
            label="泛光强度"
            labelClassName="w-[76px]"
            min={0.0}
            max={0.45}
            step={0.005}
            precision={3}
            disabled={!renderQuality.bloom}
            value={mainImaging.bloomStrength}
            onChange={(bloomStrength) => update({ bloomStrength })}
          />
          <TacticalNumberSlider
            label="泛光阈值"
            labelClassName="w-[76px]"
            min={0.1}
            max={4.0}
            step={0.05}
            precision={2}
            disabled={!renderQuality.bloom}
            value={mainImaging.bloomThreshold ?? 2.55}
            onChange={(bloomThreshold) => update({ bloomThreshold })}
          />
        </div>
      )}
    </div>
  );
}

export function ImagingSettings({ renderQuality, defaultOpen }: {
  renderQuality: RenderQualityConfig;
  defaultOpen?: boolean;
}) {
  const patchRenderQuality = useAppStore((s) => s.patchRenderQuality);
  return (
    <section className="space-y-1.5">
      <PresetSelector<IspProfile>
        kind="imaging"
        defaultOpen={defaultOpen}
        accentColor={SM_THEME.blueCyan}
        value={renderQuality.mainImaging.ispProfile}
        options={ISP_PROFILE_OPTIONS_COMPACT}
        onChange={(isp) => applyImagingPreset(isp, renderQuality, patchRenderQuality)}
      >
        <ImagingDetails renderQuality={renderQuality} />
      </PresetSelector>
    </section>
  );
}

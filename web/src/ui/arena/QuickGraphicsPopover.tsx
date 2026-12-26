import React, { useState } from 'react';
import { X } from 'lucide-react';
import type {
  GpuPreference,
  IspProfile,
  QualityPreset,
  RenderBackendId,
  RenderQualityConfig,
  VenueId,
} from '@/contracts';
import { useAppStore } from '@/store';
import { DesktopClientHoverTip } from '@/ui/common/DesktopClientHoverTip';
import { TacticalNumberSlider } from '@/ui/common/TacticalNumberSlider';
import {
  applyImagingDetailPatch,
  applyImagingPreset,
  applyManualExposure,
  applyQualityPreset,
  applyRayTracingMode,
  DESKTOP_CLIENT_REQUIRED_TIP,
  formatDetectedGpuName,
  FPS_LIMIT_OPTIONS,
  getRayTracingMode,
  getRayTracingOptions,
  getRenderBackendOptions,
  GPU_PREFERENCE_OPTIONS,
  invokeLocalClientWakeup,
  ISP_PROFILE_OPTIONS_COMPACT,
  notifyDesktopClientDownload,
  QUALITY_PRESET_OPTIONS,
  RENDER_SCALE_OPTIONS,
  resolveGainDb,
  resolveManualExposureMs,
  snapRenderScale,
  VENUE_OPTIONS,
  type RayTracingMode,
  type SegmentedCapabilityOption,
} from '@/ui/settings/graphicsPresetUtils';
import {
  ArenaChamferFrame,
  NativeSegmentedSelector,
  SM_THEME,
  TacticalToggleSwitch,
} from './arenaTheme';

export interface QuickGraphicsPopoverProps {
  onClose: () => void;
  onToggleAimbotPreview?: () => void;
  /** Optional initial state for the collapsible imaging details drawer (used by tests/deep-links). */
  defaultImagingDetailsOpen?: boolean;
  /** Optional initial state for the collapsible ray-tracing details drawer (used by tests/deep-links). */
  defaultRtDetailsOpen?: boolean;
  /** Optional override for SSR tests where React `renderToStaticMarkup` reads Zustand's initial server snapshot. */
  renderQualityOverride?: RenderQualityConfig;
  /** Maximum logical height before touching the bottom hint bar */
  maxHeightPx?: number;
  className?: string;
}

function CapabilitySegmentedBar<T extends string>({
  value,
  options,
  onChange,
  accentColor = SM_THEME.blue,
  height = 28,
  onWakeup,
  onDownload,
}: {
  value: T;
  options: ReadonlyArray<SegmentedCapabilityOption<T>>;
  onChange: (next: T) => void;
  accentColor?: string;
  height?: number;
  tipPlacement?: 'top' | 'bottom';
  onWakeup: () => void;
  onDownload: () => void;
}) {
  const activeIdx = options.findIndex((o) => o.value === value && !o.disabled);
  const innerHeight = Math.max(20, height - 4);
  const compactLabels = options.length >= 4;
  return (
    <div
      role="tablist"
      className="flex w-full items-center p-[2px] rounded-[4px] border border-[#2B3F59] bg-[#080E18]/90"
      style={{ minHeight: height }}
    >
      {options.map((opt, idx) => {
        const active = opt.value === value && !opt.disabled;
        const showDivider = idx > 0 && idx !== activeIdx && idx - 1 !== activeIdx;
        const btn = (
          <button
            type="button"
            role="tab"
            aria-selected={active}
            aria-disabled={opt.disabled ? true : undefined}
            disabled={opt.disabled && !opt.requiresDesktopClient}
            onClick={() => {
              if (!opt.disabled) onChange(opt.value);
            }}
            className={`relative w-full min-w-0 inline-flex items-center justify-center ${
              compactLabels ? 'px-1.5 text-[11px]' : 'px-2 text-[11.5px]'
            } rounded-[3px] border font-semibold transition-colors whitespace-nowrap ${
              opt.disabled
                ? 'border-transparent opacity-45 cursor-not-allowed text-[#7E96B2]'
                : active
                  ? 'cursor-pointer text-white shadow-[inset_0_1px_0_rgba(124,230,252,0.18)]'
                  : 'cursor-pointer border-transparent text-[#8FA6C2] hover:text-[#E2EEF9] hover:bg-[#172438]/75'
            }`}
            style={{
              height: innerHeight,
              ...(active
                ? {
                    backgroundColor: `${accentColor}2E`,
                    borderColor: accentColor,
                  }
                : undefined),
            }}
          >
            <span className="truncate">{opt.label}</span>
          </button>
        );
        const item =
          opt.requiresDesktopClient && opt.disabled ? (
            <DesktopClientHoverTip
              disabled
              placement="left"
              description={DESKTOP_CLIENT_REQUIRED_TIP}
              onWakeup={onWakeup}
              onDownload={onDownload}
              className="flex-1 min-w-0 flex"
            >
              {btn}
            </DesktopClientHoverTip>
          ) : (
            <div className="flex-1 min-w-0 flex">{btn}</div>
          );
        return (
          <React.Fragment key={opt.value}>
            {idx > 0 && (
              <span
                aria-hidden="true"
                className={`w-[1px] h-[14px] shrink-0 transition-opacity ${
                  showDivider ? 'bg-[#22344B] opacity-100' : 'opacity-0'
                }`}
              />
            )}
            {item}
          </React.Fragment>
        );
      })}
    </div>
  );
}

/**
 * Top-right Quick Graphics popover sharing preset/ISP helpers with `SettingsGraphicsTab`.
 */
export function QuickGraphicsPopover({
  onClose,
  defaultImagingDetailsOpen = false,
  defaultRtDetailsOpen = false,
  renderQualityOverride,
  maxHeightPx,
  className = '',
}: QuickGraphicsPopoverProps) {
  const storeRenderQuality = useAppStore((s) => s.renderQuality);
  const renderQuality = renderQualityOverride ?? storeRenderQuality;
  const renderStats = useAppStore((s) => s.renderStats);
  const activeRenderBackendId = useAppStore((s) => s.activeRenderBackendId);
  const availableGpus = useAppStore((s) => s.availableGpus);
  const capabilities = useAppStore((s) => s.capabilities);
  const venueId = useAppStore((s) => s.venueId);
  const commands = useAppStore((s) => s.commands);
  const pushToast = useAppStore((s) => s.pushToast);

  const setVenueId = useAppStore((s) => s.setVenueId);
  const patchRenderQuality = useAppStore((s) => s.patchRenderQuality);
  const setActiveRenderBackendId = useAppStore((s) => s.requestRenderBackendSwitch);

  const [qualityDetailsOpen, setQualityDetailsOpen] = useState(false);
  const [rtDetailsOpen, setRtDetailsOpen] = useState(defaultRtDetailsOpen);
  const [imagingDetailsOpen, setImagingDetailsOpen] = useState(defaultImagingDetailsOpen);

  const frameMs = renderStats.frameTimeMs > 0 ? renderStats.frameTimeMs.toFixed(1) : '--';
  const hasHardwareRt = capabilities.canUseNativeSimRender;
  const nativeGpus = availableGpus.filter((g) => !g.id.startsWith('pref:'));
  const hasNativeGpuPicker =
    (capabilities.isElectronShell || capabilities.canUseNativeSimRender) && nativeGpus.length > 0;
  const detectedGpuLabel = formatDetectedGpuName(renderStats.gpuName);
  const rtMode = getRayTracingMode(renderQuality);

  const mainImaging = renderQuality.mainImaging;
  const isHikvision = mainImaging.ispProfile === 'hikvision-low-exp';
  const autoExposureOn = !isHikvision && mainImaging.autoExposure !== false;
  const manualExposureMs = resolveManualExposureMs(renderQuality);
  const manualGainDb = resolveGainDb(isHikvision ? renderQuality.aimbotImaging : mainImaging);

  const handleWakeup = () => invokeLocalClientWakeup(commands, pushToast);
  const handleDownload = () => notifyDesktopClientDownload(pushToast);

  return (
    <ArenaChamferFrame
      cutSize={10}
      accentEdge="top"
      accentColor={SM_THEME.blue}
      showBrackets
      style={maxHeightPx ? { maxHeight: `${maxHeightPx}px` } : undefined}
      className={`w-[468px] max-w-[94vw] ${maxHeightPx ? '' : 'max-h-[calc(100vh-92px)]'} flex flex-col p-3 ${className}`}
      data-quick-graphics-popover
    >
      {/* Header Row */}
      <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-[#253852]">
        <span className="text-[13px] font-bold text-[#F1F6FC]">画质与光追</span>
        <div className="flex items-center gap-2">
          {frameMs !== '--' && (
            <span className="font-mono text-[10.5px] font-semibold text-[#7CE6FC] sm-tabular">
              {frameMs} ms
            </span>
          )}
          <button
            type="button"
            onClick={onClose}
            className="p-0.5 text-[#95ABC6] hover:text-white cursor-pointer"
            aria-label="关闭画质面板"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Scrollable Body */}
      <div className="mt-2 flex-1 overflow-y-auto sm-scroll pr-1 space-y-2 text-xs">
        {/* GROUP 1: Venue, Backend, GPU & FPS Limit */}
        <section className="space-y-1.5">
          <div className="space-y-1">
            <div className="text-[11px] text-[#B4C6DA]">体育馆</div>
            <NativeSegmentedSelector<VenueId> height={25} value={venueId} options={VENUE_OPTIONS} onChange={setVenueId} />
          </div>

          <div className="space-y-1">
            <div className="text-[11px] text-[#B4C6DA]">渲染后端</div>
            <CapabilitySegmentedBar<RenderBackendId>
              height={25}
              value={activeRenderBackendId}
              options={getRenderBackendOptions(capabilities)}
              onChange={setActiveRenderBackendId}
              tipPlacement="bottom"
              onWakeup={handleWakeup}
              onDownload={handleDownload}
            />
          </div>

          <div className="space-y-1">
            <div className="text-[11px] text-[#B4C6DA]">当前显卡</div>
            {hasNativeGpuPicker ? (
              <select
                aria-label="当前显卡"
                value={renderQuality.selectedAdapterId ?? ''}
                onChange={(e) => patchRenderQuality({ selectedAdapterId: e.target.value || null })}
                className="w-full h-[26px] px-2 rounded-[3px] bg-[#0E1624] border border-[#304663] text-[11px] text-[#F1F6FC] focus:outline-none focus:border-[#00D4FF] cursor-pointer"
              >
                <option value="">自动选择显卡</option>
                {nativeGpus.map((gpu) => (
                  <option key={gpu.id} value={gpu.id}>
                    {gpu.name} ({gpu.kind === 'discrete' ? '独显' : gpu.kind === 'integrated' ? '核显' : gpu.vendor})
                  </option>
                ))}
              </select>
            ) : (
              <DesktopClientHoverTip
                disabled
                placement="left"
                description={DESKTOP_CLIENT_REQUIRED_TIP}
                onWakeup={handleWakeup}
                onDownload={handleDownload}
                className="w-full cursor-not-allowed"
              >
                <select
                  aria-label="当前显卡"
                  disabled
                  value={detectedGpuLabel}
                  onChange={() => {}}
                  className="pointer-events-none w-full h-[26px] px-2 rounded-[3px] bg-[#0B121F]/75 border border-[#253852] text-[11px] text-[#7E96B2] opacity-75"
                >
                  <option value={detectedGpuLabel}>{detectedGpuLabel}</option>
                </select>
              </DesktopClientHoverTip>
            )}
          </div>

          <div className="space-y-1">
            <div className="text-[11px] text-[#B4C6DA]">帧率上限</div>
            <NativeSegmentedSelector<number>
              height={24}
              value={renderQuality.maxFps}
              options={FPS_LIMIT_OPTIONS}
              onChange={(maxFps) => patchRenderQuality({ maxFps })}
            />
          </div>
        </section>

        <div className="h-px bg-[#253852]/80" />

        {/* GROUP 2: Quality Preset + Ray Tracing */}
        <section className="space-y-1.5">
          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold text-[#EEF4FC]">画质预设</span>
              <button
                type="button"
                onClick={() => setQualityDetailsOpen((v) => !v)}
                className="px-2 py-0.5 rounded-[3px] bg-[#172436] border border-[#2F4766] text-[10px] text-[#9EC4E6] hover:text-white cursor-pointer"
              >
                {qualityDetailsOpen ? '▾ 画质细节' : '▸ 画质细节'}
              </button>
            </div>
            <NativeSegmentedSelector<QualityPreset>
              height={25}
              accentColor={SM_THEME.greenBright}
              value={renderQuality.preset}
              options={QUALITY_PRESET_OPTIONS}
              onChange={(preset) => applyQualityPreset(preset, patchRenderQuality)}
            />
            {qualityDetailsOpen && (
              <div className="p-2 rounded-[4px] bg-[#070C15]/85 border border-[#283C54] space-y-1.5">
                <div className="space-y-1">
                  <div className="text-[11px] text-[#B4C6DA]">渲染分辨率倍率</div>
                  <NativeSegmentedSelector<number>
                    height={24}
                    value={snapRenderScale(renderQuality.renderScale)}
                    options={RENDER_SCALE_OPTIONS}
                    onChange={(renderScale) => patchRenderQuality({ renderScale })}
                  />
                </div>
                <div className="grid grid-cols-2 gap-x-3">
                  <TacticalToggleSwitch title="实时阴影" compact checked={renderQuality.shadows} onChange={(shadows) => patchRenderQuality({ shadows })} />
                  <TacticalToggleSwitch title="泛光 Bloom" compact checked={renderQuality.bloom} onChange={(bloom) => patchRenderQuality({ bloom })} />
                  <TacticalToggleSwitch title="多重采样 MSAA" compact checked={renderQuality.msaa} onChange={(msaa) => patchRenderQuality({ msaa })} />
                  <TacticalToggleSwitch
                    title="平面反射"
                    compact
                    checked={renderQuality.planarReflections}
                    onChange={(planarReflections) =>
                      patchRenderQuality(
                        planarReflections
                          ? { planarReflections: true }
                          : { planarReflections: false, simulatedRayTracing: false }
                      )
                    }
                  />
                </div>
                {!hasNativeGpuPicker && (
                  <div className="pt-1 border-t border-[#1D3048] space-y-1">
                    <div className="text-[10.5px] text-[#95ABC6]">显卡电源偏好</div>
                    <NativeSegmentedSelector<GpuPreference>
                      height={23}
                      value={renderQuality.gpuPreference}
                      options={GPU_PREFERENCE_OPTIONS}
                      onChange={(gpuPreference) => patchRenderQuality({ gpuPreference })}
                    />
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <span className="text-[11px] font-semibold text-[#EEF4FC]">光线追踪</span>
              <button
                type="button"
                onClick={() => setRtDetailsOpen((v) => !v)}
                className="px-2 py-0.5 rounded-[3px] bg-[#172436] border border-[#2F4766] text-[10px] text-[#9EC4E6] hover:text-white cursor-pointer"
              >
                {rtDetailsOpen ? '▾ 光追细节' : '▸ 光追细节'}
              </button>
            </div>
            <CapabilitySegmentedBar<RayTracingMode>
              height={25}
              accentColor={SM_THEME.amber}
              value={rtMode}
              options={getRayTracingOptions(hasHardwareRt)}
              onChange={(mode) => applyRayTracingMode(mode, patchRenderQuality)}
              tipPlacement="top"
              onWakeup={handleWakeup}
              onDownload={handleDownload}
            />
            {rtDetailsOpen && (
              <div
                className="p-2 rounded-[4px] bg-[#070C15]/85 border border-[#283C54] text-[10.5px] text-[#8DA5BF] space-y-1"
                data-rt-details-panel
              >
                <div>
                  当前管线：
                  <span className="text-[#DCE8F5]">
                    {renderQuality.rayTracing
                      ? '硬件光追（本地渲染器）'
                      : renderQuality.simulatedRayTracing
                        ? '模拟光追（柔化平面反射 + 菲涅尔高光 + 软阴影 GI）'
                        : renderQuality.planarReflections
                          ? '平面反射 + PBR'
                          : '标准光栅化'}
                  </span>
                </div>
                <div>
                  当前显卡：{detectedGpuLabel} · Draw Calls {renderStats.drawCalls}
                </div>
              </div>
            )}
          </div>
        </section>

        <div className="h-px bg-[#253852]/80" />

        {/* GROUP 3: Imaging Preset & Collapsible Native-Aligned ISP Details */}
        <section className="space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-[#EEF4FC]">成像预设</span>
            <button
              type="button"
              data-imaging-details-toggle
              onClick={() => setImagingDetailsOpen((v) => !v)}
              className="px-2 py-0.5 rounded-[3px] bg-[#172436] border border-[#2F4766] text-[10px] text-[#9EC4E6] hover:text-white cursor-pointer"
            >
              {imagingDetailsOpen ? '▾ 成像细节' : '▸ 成像细节'}
            </button>
          </div>
          <NativeSegmentedSelector<IspProfile>
            height={25}
            accentColor="#00D4FF"
            value={mainImaging.ispProfile}
            options={ISP_PROFILE_OPTIONS_COMPACT}
            onChange={(isp) => applyImagingPreset(isp, renderQuality, patchRenderQuality)}
          />
          {imagingDetailsOpen && (
            <div className="p-2 rounded-[4px] bg-[#070C15]/85 border border-[#283C54] space-y-2" data-imaging-details-panel>
              {/* 曝光 */}
              <div className="space-y-1.5">
                <div className="flex items-center gap-2">
                  <span className="text-[10.5px] font-bold text-[#EEF4FC] whitespace-nowrap">— 曝光</span>
                  <div className="flex-1 h-px bg-[#24374F]" />
                </div>
                {!isHikvision && (
                  <TacticalToggleSwitch
                    title="自动曝光"
                    compact
                    checked={autoExposureOn}
                    onChange={(autoExposure) =>
                      applyImagingDetailPatch({ autoExposure }, renderQuality, patchRenderQuality)
                    }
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
                    onChange={(exposureEv) =>
                      applyImagingDetailPatch({ exposureEv }, renderQuality, patchRenderQuality)
                    }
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
                      onChange={(exposureMs) =>
                        applyManualExposure({ exposureMs }, renderQuality, patchRenderQuality)
                      }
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
                      onChange={(gainDb) =>
                        applyManualExposure({ gainDb }, renderQuality, patchRenderQuality)
                      }
                    />
                  </>
                )}
              </div>

              {/* 色彩 */}
              <div className="space-y-1.5">
                <div className="flex items-center gap-2">
                  <span className="text-[10.5px] font-bold text-[#EEF4FC] whitespace-nowrap">— 色彩</span>
                  <div className="flex-1 h-px bg-[#24374F]" />
                </div>
                <TacticalNumberSlider
                  label="伽玛"
                  labelClassName="w-[76px]"
                  min={0.65}
                  max={1.5}
                  step={0.01}
                  precision={2}
                  value={mainImaging.gamma}
                  onChange={(gamma) =>
                    applyImagingDetailPatch({ gamma }, renderQuality, patchRenderQuality)
                  }
                />
                <TacticalNumberSlider
                  label="对比度"
                  labelClassName="w-[76px]"
                  min={0.5}
                  max={1.6}
                  step={0.01}
                  precision={2}
                  value={mainImaging.contrast}
                  onChange={(contrast) =>
                    applyImagingDetailPatch({ contrast }, renderQuality, patchRenderQuality)
                  }
                />
                <TacticalNumberSlider
                  label="饱和度"
                  labelClassName="w-[76px]"
                  min={0.0}
                  max={2.0}
                  step={0.01}
                  precision={2}
                  value={mainImaging.saturation}
                  onChange={(saturation) =>
                    applyImagingDetailPatch({ saturation }, renderQuality, patchRenderQuality)
                  }
                />
                <TacticalNumberSlider
                  label="色温微调"
                  labelClassName="w-[76px]"
                  min={-0.3}
                  max={0.3}
                  step={0.005}
                  precision={3}
                  value={mainImaging.temperature ?? 0}
                  onChange={(temperature) =>
                    applyImagingDetailPatch({ temperature }, renderQuality, patchRenderQuality)
                  }
                />
                <TacticalNumberSlider
                  label="色调偏移"
                  labelClassName="w-[76px]"
                  min={-0.2}
                  max={0.2}
                  step={0.005}
                  precision={3}
                  value={mainImaging.tint ?? 0}
                  onChange={(tint) =>
                    applyImagingDetailPatch({ tint }, renderQuality, patchRenderQuality)
                  }
                />
              </div>

              {/* 灯条辉光 */}
              <div className="space-y-1.5">
                <div className="flex items-center gap-2">
                  <span className="text-[10.5px] font-bold text-[#EEF4FC] whitespace-nowrap">— 灯条辉光</span>
                  <div className="flex-1 h-px bg-[#24374F]" />
                </div>
                <TacticalNumberSlider
                  label="泛光强度"
                  labelClassName="w-[76px]"
                  min={0.0}
                  max={0.45}
                  step={0.005}
                  precision={3}
                  disabled={!renderQuality.bloom}
                  value={mainImaging.bloomStrength}
                  onChange={(bloomStrength) =>
                    applyImagingDetailPatch({ bloomStrength }, renderQuality, patchRenderQuality)
                  }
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
                  onChange={(bloomThreshold) =>
                    applyImagingDetailPatch({ bloomThreshold }, renderQuality, patchRenderQuality)
                  }
                />
              </div>
            </div>
          )}
        </section>
      </div>
    </ArenaChamferFrame>
  );
}

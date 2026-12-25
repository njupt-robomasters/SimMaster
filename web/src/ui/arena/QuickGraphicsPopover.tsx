import React, { useState } from 'react';
import { Camera, Eye, X } from 'lucide-react';
import type {
  GpuPreference,
  IspProfile,
  QualityPreset,
  RenderBackendId,
  VenueId,
} from '@/contracts';
import { useAppStore } from '@/store';
import { CapabilityGateBadge } from '@/ui/common';
import {
  applyMainIsp,
  applyQualityPreset,
  applyRayTracingMode,
  formatRenderBackendLabel,
  FPS_LIMIT_OPTIONS,
  getRayTracingMode,
  getRenderBackendOptions,
  GPU_PREFERENCE_OPTIONS,
  ISP_PROFILE_OPTIONS_COMPACT,
  QUALITY_PRESET_OPTIONS,
  VENUE_OPTIONS,
  type RayTracingMode,
} from '@/ui/settings/graphicsPresetUtils';
import {
  ArenaChamferFrame,
  NativeSegmentedSelector,
  SM_THEME,
  TacticalActionBtn,
  TacticalToggleSwitch,
} from './arenaTheme';

export interface QuickGraphicsPopoverProps {
  onClose: () => void;
  onToggleAimbotPreview?: () => void;
  /** Maximum logical height before touching the bottom hint bar */
  maxHeightPx?: number;
  className?: string;
}

/**
 * Top-right Quick Graphics popover sharing preset/ISP helpers with `SettingsGraphicsTab`.
 * Expands vertically up to `maxHeightPx` and keeps real FPS cap & Web GPU preference in details.
 */
export function QuickGraphicsPopover({
  onClose,
  onToggleAimbotPreview,
  maxHeightPx,
  className = '',
}: QuickGraphicsPopoverProps) {
  const renderQuality = useAppStore((s) => s.renderQuality);
  const renderStats = useAppStore((s) => s.renderStats);
  const activeRenderBackendId = useAppStore((s) => s.activeRenderBackendId);
  const availableGpus = useAppStore((s) => s.availableGpus);
  const capabilities = useAppStore((s) => s.capabilities);
  const venueId = useAppStore((s) => s.venueId);

  const setVenueId = useAppStore((s) => s.setVenueId);
  const patchRenderQuality = useAppStore((s) => s.patchRenderQuality);
  const patchMainImaging = useAppStore((s) => s.patchMainImaging);
  const patchAimbotImaging = useAppStore((s) => s.patchAimbotImaging);
  const togglePreviewAimbotCamera = useAppStore((s) => s.togglePreviewAimbotCamera);
  const setActiveRenderBackendId = useAppStore((s) => s.setActiveRenderBackendId);

  const [qualityDetailsOpen, setQualityDetailsOpen] = useState(false);
  const [rtDetailsOpen, setRtDetailsOpen] = useState(false);
  const [imagingDetailsOpen, setImagingDetailsOpen] = useState(false);

  const fpsRounded = renderStats.fps > 0 ? Math.round(renderStats.fps) : 60;
  const frameMs = renderStats.frameTimeMs > 0 ? renderStats.frameTimeMs.toFixed(1) : '--';
  const shortBackend = formatRenderBackendLabel(activeRenderBackendId);
  const hasHardwareRt = capabilities.canUseNativeSimRender;
  const hasNativeGpuPicker = capabilities.isElectronShell && availableGpus.length > 0;
  const rtMode = getRayTracingMode(renderQuality);

  const handleToggleAimbot = () => {
    if (onToggleAimbotPreview) onToggleAimbotPreview();
    else togglePreviewAimbotCamera();
  };

  return (
    <ArenaChamferFrame
      cutSize={10}
      accentEdge="top"
      accentColor={SM_THEME.blue}
      showBrackets
      style={maxHeightPx ? { maxHeight: `${maxHeightPx}px` } : undefined}
      className={`w-[468px] max-w-[94vw] ${
        maxHeightPx ? '' : 'max-h-[calc(100vh-92px)]'
      } flex flex-col p-3 ${className}`}
      data-quick-graphics-popover
    >
      {/* Header Row + Live Telemetry Pill */}
      <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-[#253852]">
        <span className="text-[13px] font-bold text-[#F1F6FC]">
          {hasHardwareRt ? '画质与光追' : '画质设置'}
        </span>
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1.5 rounded-[3px] border border-[#344C68] bg-[#101C2B]/85 px-2 py-0.5 font-mono text-[10.5px]">
            <span className="font-bold text-[#F4C461]">{fpsRounded} FPS</span>
            <span className="text-[#58708C]">·</span>
            <span className="font-semibold text-[#7CE6FC]">{shortBackend}</span>
            <span className="text-[#58708C]">·</span>
            <span className="font-semibold text-[#7CE6FC]">{frameMs} ms</span>
          </div>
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
            <NativeSegmentedSelector<VenueId>
              height={25}
              value={venueId}
              options={VENUE_OPTIONS}
              onChange={setVenueId}
            />
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <span className="text-[11px] text-[#B4C6DA]">渲染后端</span>
              <CapabilityGateBadge
                requiredCapability="canUseNativeSimRender"
                labelReady="SimRender 可用"
                labelLocked="SimRender 需本地引擎"
                compact
                showActions={false}
              />
            </div>
            <NativeSegmentedSelector<RenderBackendId>
              height={25}
              value={activeRenderBackendId}
              options={getRenderBackendOptions(capabilities)}
              onChange={setActiveRenderBackendId}
            />
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-[#B4C6DA]">{hasNativeGpuPicker ? '渲染显卡' : '当前显卡'}</span>
              {!hasNativeGpuPicker && (
                <span className="font-mono text-[10.5px] text-[#7CE6FC] truncate max-w-[300px]">
                  {renderStats.gpuName || '自动检测'}
                </span>
              )}
            </div>
            {hasNativeGpuPicker && (
              <select
                value={renderQuality.selectedAdapterId ?? ''}
                onChange={(e) => patchRenderQuality({ selectedAdapterId: e.target.value || null })}
                className="w-full h-[26px] px-2 rounded-[3px] bg-[#0E1624] border border-[#304663] text-[11px] text-[#F1F6FC] focus:outline-none focus:border-[#00B4D8]"
              >
                <option value="">自动选择 GPU</option>
                {availableGpus.map((gpu) => (
                  <option key={gpu.id} value={gpu.id}>
                    {gpu.name} (
                    {gpu.kind === 'discrete' ? '独显' : gpu.kind === 'integrated' ? '核显' : gpu.vendor}
                    )
                  </option>
                ))}
              </select>
            )}
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-[#B4C6DA]">帧率上限</span>
              <span className="font-mono text-[10.5px] text-[#95ABC6]">
                {renderQuality.maxFps > 0 ? `上限 ${renderQuality.maxFps} FPS` : '跟随屏幕刷新率'}
              </span>
            </div>
            <NativeSegmentedSelector<number>
              height={24}
              value={renderQuality.maxFps}
              options={FPS_LIMIT_OPTIONS}
              onChange={(maxFps) => patchRenderQuality({ maxFps })}
            />
          </div>
        </section>

        <div className="h-px bg-[#253852]/80" />

        {/* GROUP 2: Quality Preset + Reflections / Hardware RT */}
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
                <label className="block space-y-1">
                  <div className="flex justify-between text-[11px] text-[#B4C6DA]">
                    <span>渲染分辨率倍率</span>
                    <span className="font-mono text-[#7CE6FC]">
                      {Math.round(renderQuality.renderScale * 100)}%
                    </span>
                  </div>
                  <input
                    type="range"
                    min={0.5}
                    max={1.5}
                    step={0.05}
                    value={renderQuality.renderScale}
                    onChange={(e) => patchRenderQuality({ renderScale: Number(e.target.value) })}
                    className="w-full accent-[#00B4D8] cursor-pointer"
                  />
                </label>
                <div className="grid grid-cols-2 gap-x-3">
                  <TacticalToggleSwitch
                    title="实时阴影"
                    compact
                    checked={renderQuality.shadows}
                    onChange={(shadows) => patchRenderQuality({ shadows })}
                  />
                  <TacticalToggleSwitch
                    title="泛光 Bloom"
                    compact
                    checked={renderQuality.bloom}
                    onChange={(bloom) => patchRenderQuality({ bloom })}
                  />
                  <TacticalToggleSwitch
                    title="多重采样 MSAA"
                    compact
                    checked={renderQuality.msaa}
                    onChange={(msaa) => patchRenderQuality({ msaa })}
                  />
                  <TacticalToggleSwitch
                    title="平面反射"
                    compact
                    checked={renderQuality.planarReflections}
                    onChange={(planarReflections) => patchRenderQuality({ planarReflections })}
                  />
                </div>
                {!hasNativeGpuPicker && (
                  <div className="pt-1 border-t border-[#1D3048] space-y-1">
                    <div className="flex items-center justify-between text-[10.5px] text-[#95ABC6]">
                      <span>显卡电源偏好</span>
                      <span className="text-[#6F88A6]">切换后端或刷新后生效</span>
                    </div>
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
              <span className="text-[11px] font-semibold text-[#EEF4FC]">
                {hasHardwareRt ? '光线追踪与反射' : '画面反射'}
              </span>
              <button
                type="button"
                onClick={() => setRtDetailsOpen((v) => !v)}
                className="px-2 py-0.5 rounded-[3px] bg-[#172436] border border-[#2F4766] text-[10px] text-[#9EC4E6] hover:text-white cursor-pointer"
              >
                {rtDetailsOpen
                  ? hasHardwareRt
                    ? '▾ 光追细节'
                    : '▾ 显示细节'
                  : hasHardwareRt
                    ? '▸ 光追细节'
                    : '▸ 显示细节'}
              </button>
            </div>
            <NativeSegmentedSelector<RayTracingMode>
              height={25}
              accentColor={SM_THEME.amber}
              value={rtMode}
              options={
                hasHardwareRt
                  ? [
                      { value: 'off', label: '关闭' },
                      { value: 'sim', label: '平面反射' },
                      { value: 'hw', label: '硬件光追' },
                    ]
                  : [
                      { value: 'off', label: '关闭' },
                      { value: 'sim', label: '平面反射' },
                    ]
              }
              onChange={(mode) => applyRayTracingMode(mode, patchRenderQuality)}
            />
            {rtDetailsOpen && (
              <div className="p-2 rounded-[4px] bg-[#070C15]/85 border border-[#283C54] space-y-1">
                <TacticalToggleSwitch
                  title="场地头顶血条"
                  compact
                  checked={renderQuality.showOverheadHealthBars}
                  onChange={(showOverheadHealthBars) =>
                    patchRenderQuality({ showOverheadHealthBars })
                  }
                />
                <div className="text-[10.5px] text-[#7E97B3]">
                  当前显卡：{renderStats.gpuName || '自动'} · Draw Calls {renderStats.drawCalls}
                </div>
              </div>
            )}
          </div>
        </section>

        <div className="h-px bg-[#253852]/80" />

        {/* GROUP 3: Imaging Presets & Independent Exposure + Aimbot Camera Preview */}
        <section className="space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold text-[#EEF4FC]">成像预设与独立曝光</span>
            <button
              type="button"
              onClick={() => setImagingDetailsOpen((v) => !v)}
              className="px-2 py-0.5 rounded-[3px] bg-[#172436] border border-[#2F4766] text-[10px] text-[#9EC4E6] hover:text-white cursor-pointer"
            >
              {imagingDetailsOpen ? '▾ 成像细节' : '▸ 成像细节'}
            </button>
          </div>

          <NativeSegmentedSelector<IspProfile>
            height={25}
            accentColor="#38C8E8"
            value={renderQuality.mainImaging.ispProfile}
            options={ISP_PROFILE_OPTIONS_COMPACT}
            onChange={(isp) => applyMainIsp(isp, patchMainImaging)}
          />

          <div className="p-2 rounded-[4px] bg-[#070C15]/85 border border-[#283C54] space-y-1.5">
            <label className="block space-y-1">
              <div className="flex justify-between text-[11px]">
                <span className="text-[#B4C6DA]">主视角曝光 EV</span>
                <span className="font-mono font-semibold text-[#7CE6FC]">
                  {renderQuality.mainImaging.exposureEv >= 0 ? '+' : ''}
                  {renderQuality.mainImaging.exposureEv.toFixed(1)} EV
                </span>
              </div>
              <input
                type="range"
                min={-6}
                max={3}
                step={0.1}
                value={renderQuality.mainImaging.exposureEv}
                onChange={(e) => patchMainImaging({ exposureEv: Number(e.target.value) })}
                className="w-full accent-[#00B4D8] cursor-pointer"
              />
            </label>

            <label className="block space-y-1">
              <div className="flex justify-between text-[11px]">
                <span className="text-[#F4C461]">自瞄低曝光 EV（海康工业相机）</span>
                <span className="font-mono font-semibold text-[#F4C461]">
                  {renderQuality.aimbotImaging.exposureEv >= 0 ? '+' : ''}
                  {renderQuality.aimbotImaging.exposureEv.toFixed(1)} EV
                </span>
              </div>
              <input
                type="range"
                min={-6}
                max={3}
                step={0.1}
                value={renderQuality.aimbotImaging.exposureEv}
                onChange={(e) => patchAimbotImaging({ exposureEv: Number(e.target.value) })}
                className="w-full accent-[#F4A261] cursor-pointer"
              />
            </label>

            {imagingDetailsOpen && (
              <div className="grid grid-cols-2 gap-2.5 pt-1 border-t border-[#1D3048]">
                <label className="space-y-0.5">
                  <div className="flex justify-between text-[10.5px] text-[#95ABC6]">
                    <span>主画面对比度</span>
                    <span className="font-mono text-[#DCE8F5]">
                      {renderQuality.mainImaging.contrast.toFixed(2)}
                    </span>
                  </div>
                  <input
                    type="range"
                    min={0.5}
                    max={2}
                    step={0.02}
                    value={renderQuality.mainImaging.contrast}
                    onChange={(e) => patchMainImaging({ contrast: Number(e.target.value) })}
                    className="w-full accent-[#00B4D8]"
                  />
                </label>
                <label className="space-y-0.5">
                  <div className="flex justify-between text-[10.5px] text-[#95ABC6]">
                    <span>自瞄对比度</span>
                    <span className="font-mono text-[#F4C461]">
                      {renderQuality.aimbotImaging.contrast.toFixed(2)}
                    </span>
                  </div>
                  <input
                    type="range"
                    min={0.5}
                    max={2}
                    step={0.02}
                    value={renderQuality.aimbotImaging.contrast}
                    onChange={(e) => patchAimbotImaging({ contrast: Number(e.target.value) })}
                    className="w-full accent-[#F4A261]"
                  />
                </label>
              </div>
            )}
          </div>

          <TacticalActionBtn
            variant={renderQuality.previewAimbotCamera ? 'amber' : 'primary'}
            className="w-full py-2 text-[12px]"
            onClick={handleToggleAimbot}
          >
            {renderQuality.previewAimbotCamera ? (
              <Eye className="w-3.5 h-3.5" />
            ) : (
              <Camera className="w-3.5 h-3.5" />
            )}
            <span>
              {renderQuality.previewAimbotCamera
                ? '退出自瞄预览（当前：海康视角）'
                : '预览自瞄画面（海康视角）'}
            </span>
          </TacticalActionBtn>
        </section>
      </div>
    </ArenaChamferFrame>
  );
}

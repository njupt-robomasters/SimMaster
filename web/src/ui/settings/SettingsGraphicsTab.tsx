import React, { useState } from 'react';
import { Camera, Eye } from 'lucide-react';
import type {
  CameraImagingPreset,
  GpuPreference,
  IspProfile,
  QualityPreset,
  RenderBackendId,
  RobotCncFinish,
  RobotPlateFinish,
  VenueId,
} from '@/contracts';
import { useAppStore } from '@/store';
import {
  ArenaChamferFrame,
  DualSegmentUsageBar,
  NativeSegmentedSelector,
  SM_THEME,
  TacticalActionBtn,
  TacticalToggleSwitch,
} from '@/ui/arena/arenaTheme';
import {
  applyMainIsp,
  applyQualityPreset,
  applyRayTracingMode,
  CNC_FINISH_OPTIONS,
  formatByteSize,
  formatRenderBackendLabel,
  FPS_LIMIT_OPTIONS,
  getRayTracingMode,
  getRenderBackendOptions,
  GPU_PREFERENCE_OPTIONS,
  ISP_PROFILE_OPTIONS_FULL,
  PLATE_FINISH_OPTIONS,
  QUALITY_PRESET_OPTIONS,
  VENUE_OPTIONS,
  type RayTracingMode,
} from './graphicsPresetUtils';

interface ImagingCardProps {
  title: string;
  evLabel: string;
  accentHex: string;
  accentClass: string;
  imaging: CameraImagingPreset;
  onPatch: (patch: Partial<CameraImagingPreset>) => void;
}

function ImagingSlidersCard({ title, evLabel, accentHex, accentClass, imaging, onPatch }: ImagingCardProps) {
  return (
    <div className="p-2.5 rounded-[4px] bg-[#070C15]/85 border border-[#283C54] space-y-2">
      <div className="text-[11px] font-semibold" style={{ color: accentHex }}>{title}</div>
      <label className="block space-y-0.5">
        <div className="flex justify-between text-[11px] text-[#B4C6DA]">
          <span>{evLabel}</span>
          <span className="font-mono" style={{ color: accentHex }}>{imaging.exposureEv.toFixed(1)} EV</span>
        </div>
        <input
          type="range"
          min={-6}
          max={3}
          step={0.1}
          value={imaging.exposureEv}
          onChange={(e) => onPatch({ exposureEv: Number(e.target.value) })}
          className={`w-full ${accentClass}`}
        />
      </label>
      <label className="block space-y-0.5">
        <div className="flex justify-between text-[11px] text-[#B4C6DA]">
          <span>对比度</span>
          <span className="font-mono" style={{ color: accentHex }}>{imaging.contrast.toFixed(2)}</span>
        </div>
        <input
          type="range"
          min={0.5}
          max={2}
          step={0.02}
          value={imaging.contrast}
          onChange={(e) => onPatch({ contrast: Number(e.target.value) })}
          className={`w-full ${accentClass}`}
        />
      </label>
    </div>
  );
}

/**
 * Stage 2 Graphics Tab: venue, backend, GPU selection, FPS cap, robot plate/CNC finish,
 * quality & reflection presets, main/aimbot independent exposure, and live telemetry bars.
 */
export function SettingsGraphicsTab() {
  const capabilities = useAppStore((s) => s.capabilities);
  const renderQuality = useAppStore((s) => s.renderQuality);
  const renderStats = useAppStore((s) => s.renderStats);
  const activeRenderBackendId = useAppStore((s) => s.activeRenderBackendId);
  const availableGpus = useAppStore((s) => s.availableGpus);
  const venueId = useAppStore((s) => s.venueId);
  const assetCacheSummary = useAppStore((s) => s.assetCacheSummary);

  const setVenueId = useAppStore((s) => s.setVenueId);
  const patchRenderQuality = useAppStore((s) => s.patchRenderQuality);
  const patchMainImaging = useAppStore((s) => s.patchMainImaging);
  const patchAimbotImaging = useAppStore((s) => s.patchAimbotImaging);
  const togglePreviewAimbotCamera = useAppStore((s) => s.togglePreviewAimbotCamera);
  const setActiveRenderBackendId = useAppStore((s) => s.setActiveRenderBackendId);

  const [qualityDetailsOpen, setQualityDetailsOpen] = useState(false);
  const [rtDetailsOpen, setRtDetailsOpen] = useState(false);
  const [imagingDetailsOpen, setImagingDetailsOpen] = useState(false);

  const fpsTarget = renderQuality.maxFps > 0 ? renderQuality.maxFps : 120;
  const fpsNow = renderStats.fps > 0 ? renderStats.fps : 60;
  const frameTimeMs = renderStats.frameTimeMs > 0 ? renderStats.frameTimeMs : 1000 / Math.max(1, fpsNow);
  const frameBudgetMs = 1000 / Math.max(30, fpsTarget);
  const fpsRatio = Math.min(1, fpsNow / Math.max(30, fpsTarget));
  const frameTimeRatio = Math.min(1, frameTimeMs / (frameBudgetMs * 1.5));
  const drawCallsRatio = Math.min(1, renderStats.drawCalls / 500);
  const trianglesRatio = Math.min(1, renderStats.triangles / 350000);
  const cacheBytes = assetCacheSummary?.totalCachedBytes ?? 0;
  const cacheTotalBytes = Math.max(
    1,
    assetCacheSummary?.bundles.reduce((acc, b) => acc + b.totalBytes, 0) ?? 120 * 1024 * 1024
  );
  const cacheRatio = Math.min(1, cacheBytes / cacheTotalBytes);

  const hasHardwareRt = capabilities.canUseNativeSimRender;
  const backendLabel = formatRenderBackendLabel(activeRenderBackendId);
  const rtMode = getRayTracingMode(renderQuality);
  const rtOptions: Array<{ value: RayTracingMode; label: string }> = hasHardwareRt
    ? [{ value: 'off', label: '关闭' }, { value: 'sim', label: '平面反射' }, { value: 'hw', label: '硬件光追' }]
    : [{ value: 'off', label: '关闭' }, { value: 'sim', label: '平面反射' }];

  return (
    <>
      <div className="flex items-center justify-between">
        <span className="text-[12px] font-semibold text-[#EEF4FC]">基础显示与性能</span>
        <div className="flex items-center gap-2 rounded-[3px] border border-[#344C68] bg-[#101C2B]/85 px-2.5 py-1 font-mono text-[11px]">
          <span className="font-bold text-[#36D97C]">{Math.round(fpsNow)} FPS</span>
          <span className="text-[#58708C]">·</span>
          <span className="font-semibold text-[#F4C461]">{backendLabel}</span>
          <span className="text-[#58708C]">·</span>
          <span className="font-semibold text-[#7CE6FC]">{frameTimeMs.toFixed(1)} ms</span>
        </div>
      </div>

      {/* Card 1: Venue, Backend, GPU, FPS */}
      <ArenaChamferFrame cutSize={10} accentEdge="left" accentColor={SM_THEME.blue} surfaceColor={SM_THEME.surfaceCard} borderColor="#324B6B" className="p-3.5 space-y-2.5">
        <div className="grid grid-cols-[112px_1fr] items-center gap-2">
          <span className="text-[#B4C6DA]">体育馆</span>
          <NativeSegmentedSelector<VenueId> height={30} value={venueId} options={VENUE_OPTIONS} onChange={setVenueId} />
        </div>
        <div className="grid grid-cols-[112px_1fr] items-center gap-2">
          <span className="text-[#B4C6DA]">渲染后端</span>
          <NativeSegmentedSelector<RenderBackendId> height={30} value={activeRenderBackendId} options={getRenderBackendOptions(capabilities)} onChange={setActiveRenderBackendId} />
        </div>
        <div className="grid grid-cols-[112px_1fr] items-center gap-2">
          <span className="text-[#B4C6DA]">渲染设备</span>
          {capabilities.isElectronShell && availableGpus.length > 0 ? (
            <select
              value={renderQuality.selectedAdapterId ?? ''}
              onChange={(e) => patchRenderQuality({ selectedAdapterId: e.target.value || null })}
              className="h-[32px] px-2.5 rounded-[3px] bg-[#0E1624] border border-[#304663] text-[11.5px] text-[#F1F6FC]"
            >
              <option value="">自动选择 GPU</option>
              {availableGpus.map((g) => (
                <option key={g.id} value={g.id}>{g.name} ({g.vendor})</option>
              ))}
            </select>
          ) : (
            <NativeSegmentedSelector<GpuPreference> height={30} value={renderQuality.gpuPreference} options={GPU_PREFERENCE_OPTIONS} onChange={(gpuPreference) => patchRenderQuality({ gpuPreference })} />
          )}
        </div>
        <div className="grid grid-cols-[112px_1fr] items-center gap-2">
          <span className="text-[#B4C6DA]">帧率上限</span>
          <NativeSegmentedSelector<number> height={30} value={renderQuality.maxFps} options={FPS_LIMIT_OPTIONS} onChange={(maxFps) => patchRenderQuality({ maxFps })} />
        </div>
      </ArenaChamferFrame>

      {/* Card 2: Plate & CNC Material Finishes */}
      <ArenaChamferFrame cutSize={10} accentEdge="left" accentColor={SM_THEME.blue} surfaceColor={SM_THEME.surfaceCard} borderColor="#324B6B" className="p-3.5 space-y-2.5">
        <div className="grid grid-cols-[112px_1fr] items-center gap-2">
          <span className="text-[#B4C6DA]">战车板材</span>
          <NativeSegmentedSelector<RobotPlateFinish> height={30} value={renderQuality.plateFinish ?? 'carbon'} options={PLATE_FINISH_OPTIONS} onChange={(plateFinish) => patchRenderQuality({ plateFinish })} />
        </div>
        <div className="grid grid-cols-[112px_1fr] items-center gap-2">
          <span className="text-[#B4C6DA]">战车 CNC 件</span>
          <NativeSegmentedSelector<RobotCncFinish> height={30} value={renderQuality.cncFinish ?? 'anodized'} options={CNC_FINISH_OPTIONS} onChange={(cncFinish) => patchRenderQuality({ cncFinish })} />
        </div>
      </ArenaChamferFrame>

      {/* Card 3: Quality Preset + Foldable Details */}
      <ArenaChamferFrame cutSize={10} accentEdge="left" accentColor={SM_THEME.greenBright} surfaceColor={SM_THEME.surfaceCard} borderColor="#324B6B" className="p-3.5 space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-[13px] font-bold text-[#F1F6FC]">画质预设</span>
          <button
            type="button"
            onClick={() => setQualityDetailsOpen((v) => !v)}
            className="px-2.5 py-1 rounded-[4px] bg-[#1C2A3E] border border-[#35506F] text-[11px] text-[#9EC4E6] hover:text-white cursor-pointer"
          >
            {qualityDetailsOpen ? '▾ 画质细节' : '▸ 画质细节'}
          </button>
        </div>
        <NativeSegmentedSelector<QualityPreset>
          height={32}
          accentColor={SM_THEME.greenBright}
          value={renderQuality.preset}
          options={QUALITY_PRESET_OPTIONS}
          onChange={(preset) => applyQualityPreset(preset, patchRenderQuality)}
        />
        {qualityDetailsOpen && (
          <div className="pt-2 space-y-2 border-t border-[#243852]">
            <label className="block space-y-1">
              <div className="flex justify-between text-[#B4C6DA]">
                <span>渲染缩放比例</span>
                <span className="font-mono text-[#7CE6FC]">{Math.round(renderQuality.renderScale * 100)}%</span>
              </div>
              <input
                type="range"
                min={0.5}
                max={1.5}
                step={0.05}
                value={renderQuality.renderScale}
                onChange={(e) => patchRenderQuality({ renderScale: Number(e.target.value) })}
                className="w-full accent-[#00B4D8]"
              />
            </label>
            <div className="grid grid-cols-2 gap-x-6">
              <TacticalToggleSwitch title="实时阴影" compact checked={renderQuality.shadows} onChange={(shadows) => patchRenderQuality({ shadows })} />
              <TacticalToggleSwitch title="多重采样 MSAA" compact checked={renderQuality.msaa} onChange={(msaa) => patchRenderQuality({ msaa })} />
              <TacticalToggleSwitch title="泛光 Bloom" compact checked={renderQuality.bloom} onChange={(bloom) => patchRenderQuality({ bloom })} />
              <TacticalToggleSwitch title="平面反射" compact checked={renderQuality.planarReflections} onChange={(planarReflections) => patchRenderQuality({ planarReflections })} />
              <TacticalToggleSwitch title="头顶血条" compact checked={renderQuality.showOverheadHealthBars} onChange={(showOverheadHealthBars) => patchRenderQuality({ showOverheadHealthBars })} />
            </div>
          </div>
        )}
      </ArenaChamferFrame>

      {/* Card 4: Reflections / Hardware RT */}
      <ArenaChamferFrame cutSize={10} accentEdge="left" accentColor={SM_THEME.amber} surfaceColor={SM_THEME.surfaceCard} borderColor="#324B6B" className="p-3.5 space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-[13px] font-bold text-[#F1F6FC]">{hasHardwareRt ? '光线追踪与反射' : '画面反射'}</span>
          <button
            type="button"
            onClick={() => setRtDetailsOpen((v) => !v)}
            className="px-2.5 py-1 rounded-[4px] bg-[#1C2A3E] border border-[#35506F] text-[11px] text-[#9EC4E6] hover:text-white cursor-pointer"
          >
            {rtDetailsOpen ? (hasHardwareRt ? '▾ 光追细节' : '▾ 反射细节') : hasHardwareRt ? '▸ 光追细节' : '▸ 反射细节'}
          </button>
        </div>
        <NativeSegmentedSelector<RayTracingMode>
          height={32}
          accentColor={SM_THEME.amber}
          value={rtMode}
          options={rtOptions}
          onChange={(mode) => applyRayTracingMode(mode, patchRenderQuality)}
        />
        {rtDetailsOpen && (
          <div className="pt-2 border-t border-[#243852] text-[11px] text-[#95ABC6]">
            当前模式：{renderQuality.rayTracing ? '硬件光追 (SimRender)' : renderQuality.planarReflections ? 'PBR + 平面反射' : '标准光栅化'}
          </div>
        )}
      </ArenaChamferFrame>

      {/* Card 5: Imaging Presets & Independent Exposure */}
      <ArenaChamferFrame cutSize={10} accentEdge="left" accentColor="#38C8E8" surfaceColor={SM_THEME.surfaceCard} borderColor="#324B6B" className="p-3.5 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[13px] font-bold text-[#F1F6FC]">成像预设与自瞄曝光</span>
          <div className="flex items-center gap-2">
            <TacticalActionBtn
              variant={renderQuality.previewAimbotCamera ? 'amber' : 'primary'}
              className="py-1 px-2.5 text-[11px]"
              onClick={togglePreviewAimbotCamera}
            >
              {renderQuality.previewAimbotCamera ? <Eye className="w-3 h-3" /> : <Camera className="w-3 h-3" />}
              <span>{renderQuality.previewAimbotCamera ? '退出自瞄预览' : '预览自瞄画面（海康视角）'}</span>
            </TacticalActionBtn>
            <button
              type="button"
              onClick={() => setImagingDetailsOpen((v) => !v)}
              className="px-2.5 py-1 rounded-[4px] bg-[#1C2A3E] border border-[#35506F] text-[11px] text-[#9EC4E6] hover:text-white cursor-pointer"
            >
              {imagingDetailsOpen ? '▾ 成像细节' : '▸ 成像细节'}
            </button>
          </div>
        </div>
        <NativeSegmentedSelector<IspProfile>
          height={32}
          accentColor="#38C8E8"
          value={renderQuality.mainImaging.ispProfile}
          options={ISP_PROFILE_OPTIONS_FULL}
          onChange={(isp) => applyMainIsp(isp, patchMainImaging)}
        />
        {imagingDetailsOpen && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-2 border-t border-[#243852]">
            <ImagingSlidersCard title="主画面曝光" evLabel="曝光 EV" accentHex="#7CE6FC" accentClass="accent-[#00B4D8]" imaging={renderQuality.mainImaging} onPatch={patchMainImaging} />
            <ImagingSlidersCard title="自瞄工业相机独立曝光" evLabel="自瞄低曝光 EV" accentHex="#F4C461" accentClass="accent-[#F4A261]" imaging={renderQuality.aimbotImaging} onPatch={patchAimbotImaging} />
          </div>
        )}
      </ArenaChamferFrame>

      {/* Card 6: 4× Live Resource Telemetry Bars */}
      <ArenaChamferFrame cutSize={10} accentEdge="left" accentColor={SM_THEME.blue} surfaceColor={SM_THEME.surfaceCard} borderColor="#324B6B" className="p-3.5 space-y-2.5">
        <div className="flex items-center justify-between">
          <span className="text-[12.5px] font-bold text-[#F1F6FC]">实时渲染与资源占用</span>
          <div className="flex items-center gap-3 text-[10.5px] text-[#95ABC6]">
            <span className="inline-flex items-center gap-1"><span className="w-2 h-2 rounded-[2px] bg-[#00D4FF]" />当前负载</span>
            <span className="inline-flex items-center gap-1"><span className="w-2 h-2 rounded-[2px] bg-[#3D5878]" />预算上限</span>
          </div>
        </div>
        <DualSegmentUsageBar label="FPS 帧率达成" readout={`${Math.round(fpsNow)} / ${fpsTarget} FPS`} appRatio={fpsRatio} totalRatio={1} appColor="#36D97C" systemColor="#2D5248" />
        <DualSegmentUsageBar label="Frame Time 帧耗时" readout={`${frameTimeMs.toFixed(1)} ms / ${frameBudgetMs.toFixed(1)} ms`} appRatio={frameTimeRatio} totalRatio={Math.min(1, frameTimeRatio + 0.12)} appColor="#00D4FF" systemColor="#3D5878" />
        <DualSegmentUsageBar label="Draw Calls & 三角面" readout={`${renderStats.drawCalls} calls · ${(renderStats.triangles / 1000).toFixed(1)}k tris`} appRatio={drawCallsRatio} totalRatio={Math.max(drawCallsRatio, trianglesRatio)} appColor="#F4A261" systemColor="#52463A" />
        <DualSegmentUsageBar label="资产缓存 & 内存占用" readout={`${formatByteSize(cacheBytes)} / ${formatByteSize(cacheTotalBytes)}`} appRatio={cacheRatio} totalRatio={Math.min(1, cacheRatio + 0.08)} appColor="#38C8E8" systemColor="#2B4660" />
      </ArenaChamferFrame>
    </>
  );
}

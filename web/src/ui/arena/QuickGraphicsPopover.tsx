import React, { useState } from 'react';
import { Loader2, X } from 'lucide-react';
import type {
  EngineCapabilities,
  GpuPreference,
  IspProfile,
  QualityPreset,
  RenderBackendId,
  RenderQualityConfig,
  RenderStats,
  RobotCncFinish,
  RobotPlateFinish,
  VenueId,
} from '@/contracts';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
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
  formatSimRenderGpuOptionLabel,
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
  getFpsStatusColor,
  NativeSegmentedSelector,
  SM_THEME,
  TacticalToggleSwitch,
} from './arenaTheme';

export interface GraphicsLoadTelemetry {
  kind: 'gpu' | 'estimated';
  label: string;
  percent: number;
}

/**
 * Strict 3-tier render load resolver (zero fabricated percentages):
 * 1. Real native GPU utilization (`0..100`) -> `GPU XX%`
 * 2. Real measured per-frame render duration divided by real frame interval -> `负载 XX%`
 * 3. Neither measurable -> `null` (display FPS only, no raw `ms` or fake `%`)
 */
export function resolveGraphicsLoadTelemetry(
  stats: Pick<RenderStats, 'fps' | 'frameTimeMs' | 'gpuUtilizationPct' | 'renderWorkMs'>,
): GraphicsLoadTelemetry | null {
  if (
    typeof stats.gpuUtilizationPct === 'number' &&
    Number.isFinite(stats.gpuUtilizationPct) &&
    stats.gpuUtilizationPct >= 0
  ) {
    const pct = Math.min(100, Math.max(0, Math.round(stats.gpuUtilizationPct)));
    return { kind: 'gpu', label: `GPU ${pct}%`, percent: pct };
  }

  const renderWorkMs = stats.renderWorkMs;
  if (typeof renderWorkMs !== 'number' || !Number.isFinite(renderWorkMs) || renderWorkMs <= 0) {
    return null;
  }

  const frameIntervalMs =
    typeof stats.frameTimeMs === 'number' &&
    Number.isFinite(stats.frameTimeMs) &&
    stats.frameTimeMs > 0
      ? stats.frameTimeMs
      : typeof stats.fps === 'number' && Number.isFinite(stats.fps) && stats.fps > 0.5
        ? 1000 / stats.fps
        : 0;

  if (frameIntervalMs <= 0) {
    return null;
  }

  const pct = Math.min(100, Math.max(0, Math.round((renderWorkMs / frameIntervalMs) * 100)));
  return { kind: 'estimated', label: `负载 ${pct}%`, percent: pct };
}

export interface QuickGraphicsPopoverProps {
  onClose: () => void;
  onToggleAimbotPreview?: () => void;
  /** Optional initial state for the collapsible quality details drawer (used by tests/deep-links). */
  defaultQualityDetailsOpen?: boolean;
  /** Optional initial state for the collapsible imaging details drawer (used by tests/deep-links). */
  defaultImagingDetailsOpen?: boolean;
  /** Optional initial state for the collapsible ray-tracing details drawer (used by tests/deep-links). */
  defaultRtDetailsOpen?: boolean;
  /** Optional override for SSR tests where React `renderToStaticMarkup` reads Zustand's initial server snapshot. */
  renderQualityOverride?: RenderQualityConfig;
  /** Optional render stats override for deterministic SSR/unit tests. */
  renderStatsOverride?: RenderStats;
  /** Optional active render backend override for SSR tests. */
  activeRenderBackendIdOverride?: RenderBackendId;
  /** Optional capabilities override for SSR tests. */
  capabilitiesOverride?: Partial<EngineCapabilities>;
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
      className="flex w-full items-center p-[2px] rounded-[4px] border border-[#2B3E57] bg-[#080D16]/85"
      style={{ minHeight: height }}
    >
      {options.map((opt, idx) => {
        const active = opt.value === value && !opt.disabled;
        const loading = Boolean(opt.loading && !opt.disabled);
        const showDivider = idx > 0 && idx !== activeIdx && idx - 1 !== activeIdx;
        const btn = (
          <button
            type="button"
            role="tab"
            aria-selected={active}
            aria-busy={loading ? true : undefined}
            data-backend-starting={loading ? 'true' : undefined}
            aria-disabled={opt.disabled ? true : undefined}
            disabled={opt.disabled && !opt.requiresDesktopClient}
            title={opt.title}
            onClick={() => {
              if (!opt.disabled) onChange(opt.value);
            }}
            className={`relative w-full min-w-0 inline-flex items-center justify-center ${
              compactLabels ? 'px-1.5 text-[11px]' : 'px-2 text-[11.5px]'
            } rounded-[3px] border font-semibold transition-colors whitespace-nowrap ${
              opt.disabled
                ? 'border-transparent opacity-45 cursor-not-allowed text-[#5E738E]'
                : active
                  ? 'cursor-pointer text-white'
                  : loading
                    ? 'cursor-wait text-[#9EEBFF] animate-pulse'
                    : 'cursor-pointer border-transparent text-[#8AA0BA] hover:text-[#DCE8F5] hover:bg-[#283952]/75'
            }`}
            style={{
              height: innerHeight,
              ...(active
                ? {
                    backgroundColor: `${accentColor}3D`,
                    borderColor: accentColor,
                    boxShadow: `inset 0 1px 0 rgba(255, 255, 255, 0.22), 0 0 8px ${accentColor}26`,
                  }
                : loading
                  ? {
                      backgroundColor: `${accentColor}24`,
                      borderColor: `${accentColor}B3`,
                    }
                  : undefined),
            }}
          >
            {loading && (
              <Loader2 className="w-3 h-3 mr-1 shrink-0 animate-spin text-[#7CE6FC]" aria-hidden="true" />
            )}
            <span className="truncate">{opt.label}</span>
            {active && (
              <span
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-1.5 bottom-0 h-[2px] rounded-full"
                style={{ backgroundColor: accentColor }}
              />
            )}
          </button>
        );
        const item = (
          <div className="flex-1 min-w-0 flex">
            {opt.requiresDesktopClient && opt.disabled ? (
              <DesktopClientHoverTip
                disabled
                placement="left"
                description={DESKTOP_CLIENT_REQUIRED_TIP}
                onWakeup={onWakeup}
                onDownload={onDownload}
                className="w-full flex"
              >
                {btn}
              </DesktopClientHoverTip>
            ) : (
              btn
            )}
          </div>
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

const DEFAULT_CAMERA_FOV_DEG = 68;
const MIN_CAMERA_FOV_DEG = 45;
const MAX_CAMERA_FOV_DEG = 105;

const PLATE_FINISH_OPTIONS: Array<{ value: RobotPlateFinish; label: string }> = [
  { value: 'carbon', label: '3K 碳纤' },
  { value: 'matte', label: '黑玻纤' },
  { value: 'green', label: '绿 FR-4' },
  { value: 'amber', label: '琥珀' },
];

const CNC_FINISH_OPTIONS: Array<{ value: RobotCncFinish; label: string }> = [
  { value: 'anodized', label: '黑色阳极氧化' },
  { value: 'raw', label: '本色拉丝铝' },
];

/**
 * Top-right Quick Graphics popover sharing preset/ISP helpers with `SettingsGraphicsTab`.
 */
export const QuickGraphicsPopover = React.memo(function QuickGraphicsPopover({
  onClose,
  defaultQualityDetailsOpen = false,
  defaultImagingDetailsOpen = false,
  defaultRtDetailsOpen = false,
  renderQualityOverride,
  renderStatsOverride,
  activeRenderBackendIdOverride,
  capabilitiesOverride,
  maxHeightPx,
  className = '',
}: QuickGraphicsPopoverProps) {
  const [qualityDetailsOpen, setQualityDetailsOpen] = useState(defaultQualityDetailsOpen);
  const [rtDetailsOpen, setRtDetailsOpen] = useState(defaultRtDetailsOpen);
  const [imagingDetailsOpen, setImagingDetailsOpen] = useState(defaultImagingDetailsOpen);

  const storeRenderQuality = useAppStore((s) => s.renderQuality);
  const renderQuality = renderQualityOverride ?? storeRenderQuality;
  const storeRoundedFps = useAppStore((s) =>
    Number.isFinite(s.renderStats.fps) && s.renderStats.fps > 0.5
      ? Math.round(s.renderStats.fps)
      : 0,
  );
  const storeLoadLabel = useAppStore(
    (s) => resolveGraphicsLoadTelemetry(s.renderStats)?.label ?? null,
  );
  const roundedFps = renderStatsOverride
    ? Number.isFinite(renderStatsOverride.fps) && renderStatsOverride.fps > 0.5
      ? Math.round(renderStatsOverride.fps)
      : 0
    : storeRoundedFps;
  const loadLabel = renderStatsOverride
    ? (resolveGraphicsLoadTelemetry(renderStatsOverride)?.label ?? null)
    : storeLoadLabel;
  const storeRenderGpuName = useAppStore((s) => s.renderStats.gpuName);
  const renderGpuName = renderStatsOverride?.gpuName ?? storeRenderGpuName;
  const rtDrawCalls = useAppStore((s) => (rtDetailsOpen ? s.renderStats.drawCalls : 0));
  const storeActiveRenderBackendId = useAppStore((s) => s.activeRenderBackendId);
  const activeRenderBackendId = activeRenderBackendIdOverride ?? storeActiveRenderBackendId;
  const simRenderStarting = useAppStore((s) => s.simRenderStarting);
  const simRenderStatus = useAppStore((s) => s.simRenderStatus);
  const availableGpus = useAppStore((s) => s.availableGpus);
  const storeCapabilities = useAppStore((s) => s.capabilities);
  const capabilities = capabilitiesOverride
    ? { ...storeCapabilities, ...capabilitiesOverride }
    : storeCapabilities;
  const venueId = useAppStore((s) => s.venueId);
  const commands = useAppStore((s) => s.commands);
  const pushToast = useAppStore((s) => s.pushToast);

  const setVenueId = useAppStore((s) => s.setVenueId);
  const patchRenderQuality = useAppStore((s) => s.patchRenderQuality);
  const setActiveRenderBackendId = useAppStore((s) => s.requestRenderBackendSwitch);

  const hasLiveFps = roundedFps > 0;
  const popFpsColor = hasLiveFps
    ? getFpsStatusColor(roundedFps, renderQuality.maxFps)
    : SM_THEME.gold;
  const hasHardwareRt = Boolean(
    capabilities.canUseNativeSimRender ||
      (capabilities as typeof capabilities & { canRunSimRender?: boolean }).canRunSimRender
  );
  const isSimRenderActive = activeRenderBackendId === 'simrender-shm';
  const simRenderGpuOptions =
    simRenderStatus.adapterDetails && simRenderStatus.adapterDetails.length > 0
      ? simRenderStatus.adapterDetails.map((d) => ({
          id: `adapter-${d.index}`,
          name: d.name,
          isDiscrete: d.type.toLowerCase() === 'discrete',
          hwRtCapable: Boolean(d.hwRtCapable),
        }))
      : availableGpus
          .filter((g) => !g.id.startsWith('pref:'))
          .map((g) => ({
            id: g.id,
            name: g.name,
            isDiscrete: g.kind === 'discrete',
            hwRtCapable: Boolean(g.hwRtCapable),
          }));
  const resolvedSimRenderAdapterId = (() => {
    if (simRenderGpuOptions.length === 0) return '';
    if (
      renderQuality.selectedAdapterId &&
      simRenderGpuOptions.some((o) => o.id === renderQuality.selectedAdapterId)
    ) {
      return renderQuality.selectedAdapterId;
    }
    if (
      simRenderStatus.adapterDetails &&
      simRenderStatus.adapterDetails.length > 0 &&
      typeof simRenderStatus.activeAdapterIndex === 'number'
    ) {
      const activeByIndex = simRenderGpuOptions.find(
        (o) => o.id === `adapter-${simRenderStatus.activeAdapterIndex}`,
      );
      if (activeByIndex) return activeByIndex.id;
    }
    const activeName = (simRenderStatus.activeGpu || '').trim().toLowerCase();
    if (activeName) {
      const activeByName = simRenderGpuOptions.find(
        (o) => o.name.trim().toLowerCase() === activeName,
      );
      if (activeByName) return activeByName.id;
    }
    const firstDiscrete = simRenderGpuOptions.find((o) => o.isDiscrete);
    return (firstDiscrete ?? simRenderGpuOptions[0]).id;
  })();
  const detectedGpuLabel = formatDetectedGpuName(renderGpuName);
  const rtMode = getRayTracingMode(renderQuality);

  const mainImaging = renderQuality.mainImaging;
  const isHikvision = mainImaging.ispProfile === 'hikvision-low-exp';
  const autoExposureOn = !isHikvision && mainImaging.autoExposure !== false;
  const manualExposureMs = resolveManualExposureMs(renderQuality);
  const manualGainDb = resolveGainDb(isHikvision ? renderQuality.aimbotImaging : mainImaging);
  const cameraFovDeg =
    typeof renderQuality.cameraFovDeg === 'number' && Number.isFinite(renderQuality.cameraFovDeg)
      ? Math.min(MAX_CAMERA_FOV_DEG, Math.max(MIN_CAMERA_FOV_DEG, Math.round(renderQuality.cameraFovDeg)))
      : DEFAULT_CAMERA_FOV_DEG;
  const plateFinish: RobotPlateFinish = renderQuality.plateFinish ?? 'carbon';
  const cncFinish: RobotCncFinish = renderQuality.cncFinish ?? 'anodized';

  const handleCameraFovChange = (nextFov: number) => {
    const clamped = Math.min(
      MAX_CAMERA_FOV_DEG,
      Math.max(MIN_CAMERA_FOV_DEG, Math.round(nextFov)),
    );
    patchRenderQuality({ cameraFovDeg: clamped });
    const cam = simMasterRuntime?.session?.getCameraStateMachine?.() as unknown as
      | {
          currentMode?: number;
          setFovDeg?: (v: number) => void;
          focusFreeCamera?: (
            eye: { x: number; y: number; z: number },
            target: { x: number; y: number; z: number },
            fovDeg?: number,
          ) => void;
        }
      | undefined;
    if (cam?.setFovDeg) {
      cam.setFovDeg(clamped);
    } else if (cam && cam.currentMode === 5 && cam.focusFreeCamera) {
      const pose = simMasterRuntime?.session?.getLatestRenderFrame?.()?.mainCamera;
      if (pose) {
        cam.focusFreeCamera(pose.position, pose.target, clamped);
      }
    }
  };

  const handleWakeup = () => invokeLocalClientWakeup(commands, pushToast);
  const handleDownload = () => notifyDesktopClientDownload(pushToast, false, commands);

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
          {(hasLiveFps || loadLabel !== null) && (
            <div className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[3px] bg-[#101C2B]/80 border border-[#344C68] font-mono text-[10.5px] sm-tabular">
              {hasLiveFps && (
                <span className="font-bold" style={{ color: popFpsColor }} data-quick-graphics-fps>
                  {roundedFps} FPS
                </span>
              )}
              {hasLiveFps && loadLabel !== null && <span className="text-[#58708C]">·</span>}
              {loadLabel !== null && (
                <span className="font-semibold text-[#7CE6FC]" data-quick-graphics-load>
                  {loadLabel}
                </span>
              )}
            </div>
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
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] text-[#B4C6DA]">渲染后端</span>
              {capabilities.isElectronShell && !capabilities.localEngineConnected && (
                <span className="text-[10px] text-[#7CE6FC]" data-electron-engine-connecting>
                  桌面端引擎连接中…
                </span>
              )}
            </div>
            <CapabilitySegmentedBar<RenderBackendId>
              height={25}
              value={activeRenderBackendId}
              options={getRenderBackendOptions(capabilities, simRenderStarting)}
              onChange={setActiveRenderBackendId}
              tipPlacement="bottom"
              onWakeup={handleWakeup}
              onDownload={handleDownload}
            />
          </div>

          {isSimRenderActive && (
            <div className="space-y-1" data-simrender-gpu-section>
              <div className="text-[11px] text-[#B4C6DA]">当前显卡</div>
              {simRenderGpuOptions.length > 0 ? (
                <select
                  aria-label="当前显卡"
                  value={resolvedSimRenderAdapterId}
                  onChange={(e) => {
                    const nextId = e.target.value || null;
                    patchRenderQuality({ selectedAdapterId: nextId });
                  }}
                  className="w-full h-[26px] px-2 rounded-[3px] bg-[#0E1624] border border-[#304663] text-[11px] text-[#F1F6FC] focus:outline-none focus:border-[#00D4FF] cursor-pointer"
                >
                  {simRenderGpuOptions.map((gpu) => (
                    <option key={gpu.id} value={gpu.id}>
                      {formatSimRenderGpuOptionLabel(gpu.name, gpu.hwRtCapable)}
                    </option>
                  ))}
                </select>
              ) : (
                <select
                  aria-label="当前显卡"
                  disabled
                  value={detectedGpuLabel}
                  onChange={() => {}}
                  className="w-full h-[26px] px-2 rounded-[3px] bg-[#0B121F]/75 border border-[#253852] text-[11px] text-[#7E96B2] opacity-75"
                >
                  <option value={detectedGpuLabel}>{detectedGpuLabel}</option>
                </select>
              )}
            </div>
          )}

          <div className="space-y-1">
            <div className="text-[11px] text-[#B4C6DA]">帧率上限</div>
            <NativeSegmentedSelector<number>
              height={24}
              accentColor={SM_THEME.blueCyan}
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
              <div
                className="p-2 rounded-[4px] bg-[#070C15]/85 border border-[#283C54] space-y-1.5"
                data-quality-details-panel
              >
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
                <div className="pt-1 border-t border-[#1D3048] space-y-1.5" data-surface-finish-controls>
                  <div className="space-y-1">
                    <div className="text-[10.5px] text-[#95ABC6]">战车板材</div>
                    <NativeSegmentedSelector<RobotPlateFinish>
                      height={23}
                      value={plateFinish}
                      options={PLATE_FINISH_OPTIONS}
                      onChange={(nextPlate) => patchRenderQuality({ plateFinish: nextPlate })}
                    />
                  </div>
                  <div className="space-y-1">
                    <div className="text-[10.5px] text-[#95ABC6]">战车 CNC 件</div>
                    <NativeSegmentedSelector<RobotCncFinish>
                      height={23}
                      value={cncFinish}
                      options={CNC_FINISH_OPTIONS}
                      onChange={(nextCnc) => patchRenderQuality({ cncFinish: nextCnc })}
                    />
                  </div>
                </div>
                {!isSimRenderActive && (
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
              options={getRayTracingOptions(hasHardwareRt, capabilities.isElectronShell)}
              onChange={(mode) => {
                applyRayTracingMode(mode, patchRenderQuality);
                if (mode === 'hw' && hasHardwareRt && activeRenderBackendId !== 'simrender-shm') {
                  const extCommands = commands as typeof commands & {
                    selectRenderBackend?: (id: RenderBackendId) => Promise<void> | void;
                  };
                  if (extCommands.selectRenderBackend) {
                    void extCommands.selectRenderBackend('simrender-shm');
                  } else {
                    setActiveRenderBackendId('simrender-shm');
                  }
                }
              }}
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
                    {activeRenderBackendId === 'simrender-shm' && renderQuality.rayTracing
                      ? '硬件光追（光追渲染器）'
                      : renderQuality.simulatedRayTracing
                        ? '模拟光追（柔化平面反射 + 菲涅尔高光 + 软阴影 GI）'
                        : renderQuality.planarReflections
                          ? '平面反射 + PBR'
                          : '标准光栅化'}
                  </span>
                </div>
                <div>
                  当前显卡：{detectedGpuLabel} · 绘制调用 {rtDrawCalls}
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
            accentColor={SM_THEME.blueCyan}
            value={mainImaging.ispProfile}
            options={ISP_PROFILE_OPTIONS_COMPACT}
            onChange={(isp) => applyImagingPreset(isp, renderQuality, patchRenderQuality)}
          />
          {imagingDetailsOpen && (
            <div className="p-2 rounded-[4px] bg-[#070C15]/85 border border-[#283C54] space-y-2" data-imaging-details-panel>
              {/* 镜头视角 */}
              <div className="space-y-1.5" data-camera-fov-section>
                <div className="flex items-center gap-2">
                  <span className="text-[10.5px] font-bold text-[#EEF4FC] whitespace-nowrap">— 镜头视角</span>
                  <div className="flex-1 h-px bg-[#24374F]" />
                </div>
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
});

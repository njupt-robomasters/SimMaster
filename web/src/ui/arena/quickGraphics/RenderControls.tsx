import type { EngineCapabilities, QualityPreset, RenderBackendId, RenderQualityConfig, RenderStats, VenueId } from '@/contracts';
import { resolveNativeLighting } from '@/contracts/RenderProtocol';
import { retryWebGpu, webGpuRecoveryMessageKey } from '@/app/WebGpuRecovery';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import {
  applyQualityPreset, applyRayTracingMode, FPS_LIMIT_OPTIONS, getRayTracingMode, getRayTracingOptions,
  getRenderBackendOptions, invokeLocalClientWakeup, notifyDesktopClientDownload, QUALITY_PRESET_OPTIONS,
  HANDHELD_SCALE_OPTIONS, RENDER_SCALE_OPTIONS, snapRenderScale, type RayTracingMode,
} from '@/ui/settings/graphicsPresetUtils';
import { NativeGpuControls, WebGpuControls } from '../GraphicsGpuControls';
import { NativeSegmentedSelector, SM_THEME, TacticalToggleSwitch } from '../arenaTheme';
import { CapabilitySegmentedBar, PresetSelector } from './GraphicsSelectors';

export function useRenderBackend(
  activeRenderBackendIdOverride?: RenderBackendId,
  capabilitiesOverride?: Partial<EngineCapabilities>,
) {
  const { t, language } = useI18n();
  const activeRenderBackendId = useAppStore((s) => activeRenderBackendIdOverride ?? s.activeRenderBackendId);
  const storeCapabilities = useAppStore((s) => s.capabilities);
  const capabilities = capabilitiesOverride
    ? { ...storeCapabilities, ...capabilitiesOverride }
    : storeCapabilities;
  const commands = useAppStore((s) => s.commands);
  const pushToast = useAppStore((s) => s.pushToast);
  const setActiveRenderBackendId = useAppStore((s) => s.requestRenderBackendSwitch);

  function selectBackend(id: RenderBackendId) {
    if (id === 'three-webgpu') {
      if (!retryWebGpu()) {
        pushToast('warning', t('gpu.retryFailed'), 3600, 'gpu:retry-failed');
        return;
      }
      useAppStore.getState().dismissToastByKey('gpu:retry-failed');
    }
    setActiveRenderBackendId(id);
  }

  return {
    activeRenderBackendId, capabilities, selectBackend,
    isNativeRenderActive: activeRenderBackendId === 'render-shm',
    desktopActions: {
      onWakeup: () => invokeLocalClientWakeup(commands, pushToast, language === 'en-US'),
      onDownload: () => notifyDesktopClientDownload(pushToast, language === 'en-US', commands),
    },
  };
}

type Backend = ReturnType<typeof useRenderBackend>;

export function BackendSettings({ backend, renderStatsOverride, maxFps, handheld }: {
  handheld?: boolean;
  backend: Backend;
  renderStatsOverride?: RenderStats;
  maxFps: number;
}) {
  const { t } = useI18n();
  const { activeRenderBackendId, capabilities, isNativeRenderActive, selectBackend, desktopActions } = backend;
  const renderStarting = useAppStore((s) => s.renderStarting);
  const venueId = useAppStore((s) => s.venueId);
  const venues = useAppStore((s) => s.venueCatalog);
  const setVenueId = useAppStore((s) => s.setVenueId);
  const patchRenderQuality = useAppStore((s) => s.patchRenderQuality);
  const recoveryKey = webGpuRecoveryMessageKey();
  const backends = getRenderBackendOptions(capabilities, renderStarting, t('mcu.Connect'))
    .filter(option => !handheld || !option.requiresDesktopClient);
  return (
    <section className="space-y-1.5">
      <div className="space-y-1">
        <div className="text-[11px] text-[#B4C6DA]">{t('globalTopChrome.Stadium')}</div>
        <NativeSegmentedSelector<VenueId>
          className="[&>button]:basis-auto [&>button]:px-1"
          height={25} value={venueId} onChange={setVenueId}
          options={venues.map(({ id, labelKey }) => ({ value: id, label: t(labelKey) }))}
        />
      </div>

      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] text-[#B4C6DA]">渲染后端</span>
          {capabilities.isElectronShell && !capabilities.localEngineConnected && (
            <span className="text-[10px] text-[#7CE6FC]" data-electron-engine-connecting>
              {t('mcu.Connect')}
            </span>
          )}
        </div>
        <CapabilitySegmentedBar<RenderBackendId>
          height={25}
          value={activeRenderBackendId}
          options={backends}
          onChange={selectBackend}
          {...desktopActions}
        />
      </div>

      {recoveryKey && activeRenderBackendId === 'three-webgl2' && (
        <div data-webgpu-recovery role="status" className="text-[11px] text-[#FFD687]">
          {t(recoveryKey)}
        </div>
      )}
      {isNativeRenderActive ? <NativeGpuControls /> : <WebGpuControls stats={renderStatsOverride} />}

      <div className="space-y-1">
        <div className="text-[11px] text-[#B4C6DA]">帧率上限</div>
        <NativeSegmentedSelector<number>
          height={24}
          accentColor={SM_THEME.blueCyan}
          value={maxFps}
          options={FPS_LIMIT_OPTIONS}
          onChange={(maxFps) => patchRenderQuality({ maxFps })}
        />
      </div>
    </section>
  );
}

export function QualitySettings({ backend, renderQuality, defaultOpen, handheld = false }: {
  handheld?: boolean;
  backend: Backend;
  renderQuality: RenderQualityConfig;
  defaultOpen?: boolean;
}) {
  const { capabilities, isNativeRenderActive, selectBackend, desktopActions } = backend;
  const renderStatus = useAppStore((s) => s.renderStatus);
  const patchRenderQuality = useAppStore((s) => s.patchRenderQuality);
  const nativeLighting = isNativeRenderActive ? resolveNativeLighting(renderQuality, renderStatus) : null;
  const hasHardwareRt = capabilities.canUseNativeRender && nativeLighting?.hardware !== false;
  const pipeline = getRayTracingMode({
    ...renderQuality, ...(nativeLighting?.settings ?? { rayTracing: false }),
  });
  const scaleOptions = handheld ? HANDHELD_SCALE_OPTIONS : RENDER_SCALE_OPTIONS;
  const rtOptions = getRayTracingOptions(hasHardwareRt, capabilities.isElectronShell || isNativeRenderActive)
    .filter(option => !handheld || !option.requiresDesktopClient)
    .filter(({ value }) => value !== 'planar' || nativeLighting?.planar !== false);

  function selectPipeline(mode: RayTracingMode) {
    applyRayTracingMode(mode, patchRenderQuality);
    if (mode === 'hw' && hasHardwareRt && !isNativeRenderActive) selectBackend('render-shm');
  }

  return (
    <section className="space-y-1.5">
      <div className="space-y-1">
        <PresetSelector<QualityPreset>
          kind="quality"
          defaultOpen={defaultOpen}
          accentColor={SM_THEME.greenBright}
          value={renderQuality.preset}
          options={QUALITY_PRESET_OPTIONS}
          onChange={(preset) => applyQualityPreset(preset, patchRenderQuality, handheld)}
        >
          <div
            className="p-2 rounded-[4px] bg-[#070C15]/85 border border-[#283C54] space-y-1.5"
            data-quality-details-panel
          >
            {!isNativeRenderActive && (
              <div className="space-y-1">
                <div className="text-[11px] text-[#B4C6DA]">渲染分辨率倍率</div>
                <NativeSegmentedSelector<number>
                  height={24}
                  value={snapRenderScale(renderQuality.renderScale, scaleOptions)}
                  options={scaleOptions}
                  onChange={(renderScale) => patchRenderQuality({ renderScale })}
                />
              </div>
            )}
            {nativeLighting?.pbr !== false && (
              <TacticalToggleSwitch title="实时阴影" compact checked={renderQuality.shadows} onChange={(shadows) => patchRenderQuality({ shadows })} />
            )}
            <TacticalToggleSwitch title="多重采样 MSAA" compact checked={renderQuality.msaa} onChange={(msaa) => patchRenderQuality({ msaa })} />
          </div>
        </PresetSelector>
      </div>

      <div className="space-y-1">
        <div className="text-[11px] font-semibold text-[#EEF4FC]">光线追踪</div>
        <CapabilitySegmentedBar<RayTracingMode>
          height={25}
          accentColor={SM_THEME.amber}
          value={pipeline}
          options={rtOptions}
          onChange={selectPipeline}
          {...desktopActions}
        />
      </div>
    </section>
  );
}

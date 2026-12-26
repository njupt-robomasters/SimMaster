import {
  exposureEvToMs,
  exposureMsToEv,
  type CameraImagingPreset,
  type EngineCapabilities,
  type GpuPreference,
  type IspProfile,
  type QualityPreset,
  type RenderBackendId,
  type RenderQualityConfig,
  type VenueId,
} from '@/contracts';
import { DEFAULT_DESKTOP_RELEASES_URL } from '@/app/desktopHandoff';
import { useAppStore } from '@/store';

export type RayTracingMode = 'off' | 'planar' | 'sim' | 'hw';

export const DESKTOP_CLIENT_REQUIRED_TIP = '需安装本地桌面客户端';
export const DESKTOP_CLIENT_DOWNLOAD_TOAST = '已打开 SimMaster 桌面端下载页';

export const VENUE_OPTIONS: Array<{ value: VenueId; label: string }> = [
  { value: 'default_studio', label: '默认体育馆' },
  { value: 'none', label: '无体育馆' },
];

export const FPS_LIMIT_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 30, label: '30' },
  { value: 60, label: '60' },
  { value: 120, label: '120' },
  { value: 0, label: '不限' },
];

export const RENDER_SCALE_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 0.75, label: '0.75×' },
  { value: 1.0, label: '1.0× (原生)' },
  { value: 1.25, label: '1.25×' },
  { value: 1.5, label: '1.5×' },
];

export const QUALITY_PRESET_OPTIONS: Array<{ value: QualityPreset; label: string }> = [
  { value: 'low', label: '低' },
  { value: 'medium', label: '中' },
  { value: 'high', label: '高' },
  { value: 'ultra', label: '极致' },
];

export const GPU_PREFERENCE_OPTIONS: Array<{ value: GpuPreference; label: string }> = [
  { value: 'auto', label: '自动' },
  { value: 'high-performance', label: '独显优先' },
  { value: 'low-power', label: '核显优先' },
];

export const ISP_PROFILE_OPTIONS_COMPACT: Array<{ value: IspProfile; label: string }> = [
  { value: 'clean', label: '直播' },
  { value: 'fpv-link', label: '图传' },
  { value: 'hikvision-low-exp', label: '海康' },
  { value: 'custom', label: '自定义' },
];

const QUALITY_PRESET_PATCHES: Record<QualityPreset, Partial<RenderQualityConfig>> = {
  low: {
    preset: 'low',
    renderScale: 0.75,
    shadows: false,
    bloom: false,
    msaa: false,
    planarReflections: false,
    simulatedRayTracing: false,
  },
  medium: {
    preset: 'medium',
    renderScale: 1.0,
    shadows: true,
    bloom: true,
    msaa: false,
    planarReflections: false,
    simulatedRayTracing: false,
  },
  high: {
    preset: 'high',
    renderScale: 1.0,
    shadows: true,
    bloom: true,
    msaa: true,
    planarReflections: true,
    simulatedRayTracing: false,
  },
  ultra: {
    preset: 'ultra',
    renderScale: 1.25,
    shadows: true,
    bloom: true,
    msaa: true,
    planarReflections: true,
    simulatedRayTracing: true,
  },
};

const MAIN_ISP_PATCHES: Record<IspProfile, Partial<CameraImagingPreset>> = {
  clean: {
    ispProfile: 'clean',
    autoExposure: true,
    exposureEv: 0.065,
    exposureMs: 10.0,
    gainDb: 0.0,
    temperature: -0.029,
    tint: 0.012,
    gamma: 1.03,
    contrast: 1.035,
    saturation: 1.08,
    bloomStrength: 0.085,
    bloomThreshold: 2.55,
  },
  'fpv-link': {
    ispProfile: 'fpv-link',
    autoExposure: true,
    exposureEv: 0.31,
    exposureMs: 10.0,
    gainDb: 0.0,
    temperature: 0.047,
    tint: 0.021,
    gamma: 1.09,
    contrast: 1.045,
    saturation: 1.35,
    bloomStrength: 0.115,
    bloomThreshold: 2.28,
  },
  'hikvision-low-exp': {
    ispProfile: 'hikvision-low-exp',
    autoExposure: false,
    exposureMs: 2.0,
    gainDb: 0.0,
    exposureEv: -3.0,
    temperature: 0.0,
    tint: 0.0,
    gamma: 1.0,
    contrast: 1.0,
    saturation: 1.0,
    bloomStrength: 0.035,
    bloomThreshold: 2.55,
  },
  custom: {
    ispProfile: 'custom',
  },
};

export function snapRenderScale(scale: number): number {
  const safe = Number.isFinite(scale) ? scale : 1.0;
  let best = RENDER_SCALE_OPTIONS[1].value;
  let bestDiff = Math.abs(safe - best);
  for (const opt of RENDER_SCALE_OPTIONS) {
    const diff = Math.abs(safe - opt.value);
    if (diff < bestDiff) {
      best = opt.value;
      bestDiff = diff;
    }
  }
  return best;
}

export function resolveAimbotExposureMs(renderQuality: RenderQualityConfig): number {
  const raw =
    renderQuality.aimbotExposureMs ??
    renderQuality.aimbotImaging.exposureMs ??
    exposureEvToMs(renderQuality.aimbotImaging.exposureEv);
  const clamped = Math.min(30.0, Math.max(0.1, Number.isFinite(raw) ? raw : 2.0));
  return Number(clamped.toFixed(1));
}

export function resolveManualExposureMs(renderQuality: RenderQualityConfig): number {
  if (renderQuality.mainImaging.ispProfile === 'hikvision-low-exp') {
    return resolveAimbotExposureMs(renderQuality);
  }
  const raw =
    renderQuality.mainImaging.exposureMs ??
    exposureEvToMs(renderQuality.mainImaging.exposureEv);
  const clamped = Math.min(30.0, Math.max(0.1, Number.isFinite(raw) ? raw : 10.0));
  return Number(clamped.toFixed(1));
}

export function resolveGainDb(imaging: CameraImagingPreset): number {
  const raw = imaging.gainDb;
  const clamped = Math.min(24.0, Math.max(0.0, Number.isFinite(raw) ? raw! : 0.0));
  return Number(clamped.toFixed(1));
}

export function applyManualExposure(
  params: { exposureMs?: number; gainDb?: number },
  renderQuality: RenderQualityConfig,
  patchRenderQuality: (patch: Partial<RenderQualityConfig>) => void
): void {
  const inHikvision = renderQuality.mainImaging.ispProfile === 'hikvision-low-exp';
  const curMs = inHikvision
    ? resolveAimbotExposureMs(renderQuality)
    : resolveManualExposureMs(renderQuality);
  const curGain = resolveGainDb(
    inHikvision ? renderQuality.aimbotImaging : renderQuality.mainImaging
  );
  const nextMs = Number(
    Math.min(30.0, Math.max(0.1, params.exposureMs ?? curMs)).toFixed(1)
  );
  const nextGain = Number(
    Math.min(24.0, Math.max(0.0, params.gainDb ?? curGain)).toFixed(1)
  );
  const syncedEv = exposureMsToEv(nextMs, nextGain);

  const nextAimbot: CameraImagingPreset = {
    ...renderQuality.aimbotImaging,
    autoExposure: false,
    exposureMs: nextMs,
    gainDb: nextGain,
    exposureEv: syncedEv,
  };
  const nextMain: CameraImagingPreset =
    inHikvision || renderQuality.mainImaging.autoExposure === false
      ? {
          ...renderQuality.mainImaging,
          autoExposure: false,
          exposureMs: nextMs,
          gainDb: nextGain,
          exposureEv: syncedEv,
          // Editing exposureMs / gainDb while in Hikvision keeps 'hikvision-low-exp' (never flips to 'custom')
          ispProfile: inHikvision ? 'hikvision-low-exp' : 'custom',
        }
      : renderQuality.mainImaging;

  patchRenderQuality({
    aimbotExposureMs: nextMs,
    aimbotImaging: nextAimbot,
    mainImaging: nextMain,
  });
}

export function applyAimbotExposureMs(
  ms: number,
  renderQuality: RenderQualityConfig,
  patchRenderQuality: (patch: Partial<RenderQualityConfig>) => void
): void {
  applyManualExposure({ exposureMs: ms }, renderQuality, patchRenderQuality);
}

export function applyImagingDetailPatch(
  patch: Partial<CameraImagingPreset>,
  renderQuality: RenderQualityConfig,
  patchRenderQuality: (qPatch: Partial<RenderQualityConfig>) => void
): void {
  const nextMain: CameraImagingPreset = {
    ...renderQuality.mainImaging,
    ...patch,
    ispProfile: 'custom',
  };
  if (patch.autoExposure === false) {
    const ms = Number(
      Math.min(
        30.0,
        Math.max(
          0.1,
          Number.isFinite(nextMain.exposureMs)
            ? nextMain.exposureMs!
            : exposureEvToMs(nextMain.exposureEv)
        )
      ).toFixed(1)
    );
    const gainDb = resolveGainDb(nextMain);
    nextMain.exposureMs = ms;
    nextMain.gainDb = gainDb;
    nextMain.exposureEv = exposureMsToEv(ms, gainDb);
  }
  patchRenderQuality({
    mainImaging: nextMain,
    ...(renderQuality.previewAimbotCamera ? { previewAimbotCamera: false } : {}),
  });
}

export function applyQualityPreset(
  preset: QualityPreset,
  patchRenderQuality: (patch: Partial<RenderQualityConfig>) => void
): void {
  patchRenderQuality(QUALITY_PRESET_PATCHES[preset]);
}

export function applyImagingPreset(
  ispProfile: IspProfile,
  currentQuality: RenderQualityConfig,
  patchRenderQuality: (patch: Partial<RenderQualityConfig>) => void
): void {
  const basePatch = MAIN_ISP_PATCHES[ispProfile];
  const nextMain: CameraImagingPreset = {
    ...currentQuality.mainImaging,
    ...basePatch,
  };
  if (ispProfile === 'hikvision-low-exp') {
    const ms = basePatch.exposureMs ?? 2.0;
    const gainDb = basePatch.gainDb ?? 0.0;
    const syncedEv = exposureMsToEv(ms, gainDb);
    const nextAimbot: CameraImagingPreset = {
      ...currentQuality.aimbotImaging,
      ...basePatch,
      exposureMs: ms,
      gainDb,
      exposureEv: syncedEv,
    };
    patchRenderQuality({
      mainImaging: { ...nextMain, exposureEv: syncedEv },
      aimbotImaging: nextAimbot,
      aimbotExposureMs: ms,
      previewAimbotCamera: true,
    });
    return;
  }
  patchRenderQuality({
    mainImaging: nextMain,
    previewAimbotCamera: false,
  });
}

export function formatDetectedGpuName(gpuName?: string | null): string {
  const trimmed = gpuName?.trim();
  if (!trimmed || trimmed.toLowerCase() === 'auto') return '自动检测显卡';
  return trimmed;
}

export function formatSimRenderGpuOptionLabel(name: string, hwRtCapable: boolean): string {
  return `${name} (${hwRtCapable ? '支持硬件光追' : '仅光栅'})`;
}

export interface SegmentedCapabilityOption<T extends string | number> {
  value: T;
  label: string;
  disabled?: boolean;
  requiresDesktopClient?: boolean;
  title?: string;
  loading?: boolean;
}

export function getRenderBackendOptions(
  capabilities: EngineCapabilities,
  simRenderStarting = false,
): Array<SegmentedCapabilityOption<RenderBackendId>> {
  const electronEngineConnecting = Boolean(
    capabilities.isElectronShell && !capabilities.localEngineConnected,
  );
  return [
    {
      value: 'three-webgpu',
      label: 'WebGPU',
      disabled: !capabilities.availableRenderBackends.includes('three-webgpu'),
    },
    {
      value: 'three-webgl2',
      label: 'WebGL2',
      disabled: !capabilities.availableRenderBackends.includes('three-webgl2'),
    },
    {
      value: 'simrender-shm',
      label: simRenderStarting ? '光追渲染器 (启动中…)' : '光追渲染器',
      disabled: !capabilities.canUseNativeSimRender && !electronEngineConnecting,
      requiresDesktopClient: !capabilities.canUseNativeSimRender && !capabilities.isElectronShell,
      loading: simRenderStarting,
      ...(electronEngineConnecting ? { title: '桌面端引擎连接中… 点击立即尝试连接' } : {}),
    },
  ];
}

export function getRayTracingOptions(
  hasHardwareRt: boolean,
  isElectronShell = false,
): Array<SegmentedCapabilityOption<RayTracingMode>> {
  return [
    { value: 'off', label: '关闭' },
    { value: 'planar', label: '平面反射' },
    { value: 'sim', label: '模拟光追' },
    {
      value: 'hw',
      label: '硬件光追',
      disabled: !hasHardwareRt,
      requiresDesktopClient: !hasHardwareRt && !isElectronShell,
    },
  ];
}

export function getRayTracingMode(renderQuality: RenderQualityConfig): RayTracingMode {
  if (renderQuality.rayTracing) return 'hw';
  if (renderQuality.simulatedRayTracing) return 'sim';
  if (renderQuality.planarReflections) return 'planar';
  return 'off';
}

export function applyRayTracingMode(
  mode: RayTracingMode,
  patchRenderQuality: (patch: Partial<RenderQualityConfig>) => void
): void {
  if (mode === 'off') {
    patchRenderQuality({
      rayTracing: false,
      simulatedRayTracing: false,
      planarReflections: false,
    });
  } else if (mode === 'planar') {
    patchRenderQuality({
      rayTracing: false,
      simulatedRayTracing: false,
      planarReflections: true,
    });
  } else if (mode === 'sim') {
    patchRenderQuality({
      rayTracing: false,
      simulatedRayTracing: true,
      planarReflections: true,
    });
  } else {
    patchRenderQuality({
      rayTracing: true,
      simulatedRayTracing: true,
      planarReflections: true,
    });
  }
}

export function invokeLocalClientWakeup(
  commands: {
    launchLocalEngine?: () => Promise<void> | void;
    wakeupLocalEngine?: () => Promise<void> | void;
  },
  pushToast: (kind: 'info' | 'success' | 'warning' | 'error', message: string) => void,
  isEn = false
): void {
  const fn = commands.launchLocalEngine ?? commands.wakeupLocalEngine;
  if (fn) {
    void fn();
    return;
  }
  pushToast('info', isEn ? 'Launching local desktop client…' : '正在尝试唤起本地桌面客户端…');
}

export function notifyDesktopClientDownload(
  pushToast: (kind: 'info' | 'success' | 'warning' | 'error', message: string) => void,
  isEn = false,
  commands?: {
    openDesktopDownload?: () => void;
    openDesktopManualDownload?: (url?: string) => void;
  }
): void {
  const storeCommands = useAppStore.getState().commands;
  const openDownload = commands?.openDesktopDownload ?? storeCommands.openDesktopDownload;
  if (openDownload) {
    openDownload();
    return;
  }
  const openManual = commands?.openDesktopManualDownload ?? storeCommands.openDesktopManualDownload;
  if (openManual) {
    openManual(DEFAULT_DESKTOP_RELEASES_URL);
  } else if (typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(DEFAULT_DESKTOP_RELEASES_URL, '_blank', 'noopener,noreferrer');
  }
  pushToast(
    'info',
    isEn ? 'Opened SimMaster Desktop download page' : DESKTOP_CLIENT_DOWNLOAD_TOAST
  );
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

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
  type RobotCncFinish,
  type RobotPlateFinish,
  type VenueId,
} from '@/contracts';

export type RayTracingMode = 'off' | 'sim' | 'hw';

export const DESKTOP_CLIENT_REQUIRED_TIP = '需安装本地桌面客户端';
export const DESKTOP_CLIENT_DOWNLOAD_TOAST = '桌面客户端安装包即将上线';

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

export const PLATE_FINISH_OPTIONS: Array<{ value: RobotPlateFinish; label: string }> = [
  { value: 'carbon', label: '黑 3K 碳纤维' },
  { value: 'matte', label: '黑色玻纤' },
  { value: 'green', label: '绿色 FR-4' },
  { value: 'amber', label: '黄色 3240' },
];

export const CNC_FINISH_OPTIONS: Array<{ value: RobotCncFinish; label: string }> = [
  { value: 'anodized', label: '黑色阳极氧化' },
  { value: 'raw', label: '本色拉丝铝' },
];

export const ISP_PROFILE_OPTIONS_FULL: Array<{ value: IspProfile; label: string }> = [
  { value: 'clean', label: '直播' },
  { value: 'fpv-link', label: '图传' },
  { value: 'hikvision-low-exp', label: '海康' },
];

export const ISP_PROFILE_OPTIONS_COMPACT: Array<{ value: IspProfile; label: string }> = [
  { value: 'clean', label: '直播' },
  { value: 'fpv-link', label: '图传' },
  { value: 'hikvision-low-exp', label: '海康' },
];

export const QUALITY_PRESET_PATCHES: Record<QualityPreset, Partial<RenderQualityConfig>> = {
  low: {
    preset: 'low',
    renderScale: 0.75,
    shadows: false,
    bloom: false,
    msaa: false,
    planarReflections: false,
  },
  medium: {
    preset: 'medium',
    renderScale: 1.0,
    shadows: true,
    bloom: true,
    msaa: false,
    planarReflections: false,
  },
  high: {
    preset: 'high',
    renderScale: 1.0,
    shadows: true,
    bloom: true,
    msaa: true,
    planarReflections: true,
  },
  ultra: {
    preset: 'ultra',
    renderScale: 1.25,
    shadows: true,
    bloom: true,
    msaa: true,
    planarReflections: true,
  },
};

export const MAIN_ISP_PATCHES: Record<IspProfile, Partial<CameraImagingPreset>> = {
  clean: {
    ispProfile: 'clean',
    exposureEv: 0.0,
    contrast: 1.04,
    saturation: 1.0,
    bloomStrength: 0.35,
  },
  'fpv-link': {
    ispProfile: 'fpv-link',
    exposureEv: -0.4,
    contrast: 1.12,
    saturation: 0.92,
    bloomStrength: 0.22,
  },
  'hikvision-low-exp': {
    ispProfile: 'hikvision-low-exp',
    exposureEv: -3.0,
    contrast: 1.2,
    saturation: 1.1,
    bloomStrength: 0.06,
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
  const clamped = Math.min(20.0, Math.max(0.5, Number.isFinite(raw) ? raw : 2.0));
  return Number(clamped.toFixed(1));
}

export function applyAimbotExposureMs(
  ms: number,
  renderQuality: RenderQualityConfig,
  patchRenderQuality: (patch: Partial<RenderQualityConfig>) => void
): void {
  const clampedMs = Number(Math.min(20.0, Math.max(0.5, ms)).toFixed(1));
  const syncedEv = exposureMsToEv(clampedMs);
  const nextAimbot: CameraImagingPreset = {
    ...renderQuality.aimbotImaging,
    exposureEv: syncedEv,
    exposureMs: clampedMs,
  };
  const nextMain =
    renderQuality.mainImaging.ispProfile === 'hikvision-low-exp'
      ? { ...renderQuality.mainImaging, exposureEv: syncedEv }
      : renderQuality.mainImaging;
  patchRenderQuality({
    aimbotExposureMs: clampedMs,
    aimbotImaging: nextAimbot,
    mainImaging: nextMain,
  });
}

export function applyQualityPreset(
  preset: QualityPreset,
  patchRenderQuality: (patch: Partial<RenderQualityConfig>) => void
): void {
  patchRenderQuality(QUALITY_PRESET_PATCHES[preset]);
}

export function applyMainIsp(
  ispProfile: IspProfile,
  patchMainImaging: (patch: Partial<CameraImagingPreset>) => void
): void {
  patchMainImaging(MAIN_ISP_PATCHES[ispProfile]);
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
    ...(ispProfile === 'hikvision-low-exp'
      ? { exposureEv: currentQuality.aimbotImaging.exposureEv }
      : {}),
  };
  patchRenderQuality({
    mainImaging: nextMain,
    previewAimbotCamera: ispProfile === 'hikvision-low-exp',
  });
}

export function formatRenderBackendLabel(backendId: RenderBackendId): string {
  if (backendId === 'simrender-shm') return '本地渲染器';
  if (backendId === 'three-webgl2') return 'WebGL2';
  if (backendId === 'wgpu-native') return 'wgpu';
  return 'WebGPU';
}

export function formatDetectedGpuName(gpuName?: string | null): string {
  const trimmed = gpuName?.trim();
  if (!trimmed || trimmed.toLowerCase() === 'auto') return '自动检测显卡';
  return trimmed;
}

export interface SegmentedCapabilityOption<T extends string | number> {
  value: T;
  label: string;
  disabled?: boolean;
  requiresDesktopClient?: boolean;
}

export function getRenderBackendOptions(
  capabilities: EngineCapabilities
): Array<SegmentedCapabilityOption<RenderBackendId>> {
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
      label: '本地渲染器',
      disabled: !capabilities.canUseNativeSimRender,
      requiresDesktopClient: !capabilities.canUseNativeSimRender,
    },
  ];
}

export function getRayTracingOptions(
  hasHardwareRt: boolean
): Array<SegmentedCapabilityOption<RayTracingMode>> {
  return [
    { value: 'off', label: '关闭' },
    { value: 'sim', label: '平面反射' },
    {
      value: 'hw',
      label: '硬件光追',
      disabled: !hasHardwareRt,
      requiresDesktopClient: !hasHardwareRt,
    },
  ];
}

export function getRayTracingMode(renderQuality: RenderQualityConfig): RayTracingMode {
  if (renderQuality.rayTracing) return 'hw';
  if (renderQuality.planarReflections) return 'sim';
  return 'off';
}

export function applyRayTracingMode(
  mode: RayTracingMode,
  patchRenderQuality: (patch: Partial<RenderQualityConfig>) => void
): void {
  if (mode === 'off') {
    patchRenderQuality({ rayTracing: false, planarReflections: false });
  } else if (mode === 'sim') {
    patchRenderQuality({ rayTracing: false, planarReflections: true });
  } else {
    patchRenderQuality({ rayTracing: true, planarReflections: true });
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
  isEn = false
): void {
  pushToast('info', isEn ? 'Desktop client installer coming soon' : DESKTOP_CLIENT_DOWNLOAD_TOAST);
}

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

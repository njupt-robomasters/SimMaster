import type {
  CameraImagingPreset,
  EngineCapabilities,
  GpuPreference,
  IspProfile,
  QualityPreset,
  RenderBackendId,
  RenderQualityConfig,
  RobotCncFinish,
  RobotPlateFinish,
  VenueId,
} from '@/contracts';

export type RayTracingMode = 'off' | 'sim' | 'hw';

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
  { value: 'clean', label: '官方直播' },
  { value: 'fpv-link', label: 'RoboMaster 图传' },
  { value: 'hikvision-low-exp', label: '海康低曝光' },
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
    renderScale: 0.9,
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
    exposureEv: -3.5,
    contrast: 1.2,
    saturation: 1.1,
    bloomStrength: 0.06,
  },
};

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

export function formatRenderBackendLabel(backendId: RenderBackendId): string {
  if (backendId === 'simrender-shm') return 'SimRender';
  if (backendId === 'three-webgl2') return 'WebGL2';
  if (backendId === 'wgpu-native') return 'wgpu';
  return 'WebGPU';
}

export function getRenderBackendOptions(capabilities: EngineCapabilities): Array<{
  value: RenderBackendId;
  label: string;
  badge?: string;
  disabled?: boolean;
}> {
  return [
    {
      value: 'three-webgpu',
      label: 'WebGPU',
      badge: capabilities.hasWebGpu ? 'GPU' : '回退',
      disabled: !capabilities.availableRenderBackends.includes('three-webgpu'),
    },
    {
      value: 'three-webgl2',
      label: 'WebGL2',
      disabled: !capabilities.availableRenderBackends.includes('three-webgl2'),
    },
    {
      value: 'simrender-shm',
      label: 'SimRender',
      badge: capabilities.canUseNativeSimRender ? '本地渲染' : undefined,
      disabled: !capabilities.canUseNativeSimRender,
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

export function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

import {
  DEFAULT_RENDER_QUALITY,
  exposureEvToMs,
  exposureMsToEv,
  type CameraImagingPreset,
  type EngineCapabilities,
  type IspProfile,
  type QualityPreset,
  type RenderBackendId,
  type RenderQualityConfig,
  type VenueId,
} from '@/contracts';
import { DEFAULT_DESKTOP_RELEASES_URL } from '@/app/desktopHandoff';
import { displayRenderQuality } from '@/app/UserPreferencesStore';
import { createLanguageTranslator, type I18nContextValue } from '@/i18n';
import { useAppStore } from '@/store';

export type RayTracingMode = 'off' | 'planar' | 'hw';

export const DESKTOP_CLIENT_DOWNLOAD_TOAST = '已打开 SimMaster 桌面端下载页';

export function getVenueOptions(t: I18nContextValue['t'] = createLanguageTranslator()): Array<{ value: VenueId; label: string }> {
  return [
    { value: 'default_studio', label: t('web.graphics.venueDefault') },
    { value: 'none', label: t('web.graphics.venueNone') },
  ];
}

export function getFpsLimitOptions(t: I18nContextValue['t'] = createLanguageTranslator()): Array<{ value: number; label: string }> {
  return [
    { value: 30, label: '30' },
    { value: 60, label: '60' },
    { value: 120, label: '120' },
    { value: 0, label: t('web.playerSettings.fpsUnlimited') },
  ];
}

export function getRenderScaleOptions(t: I18nContextValue['t'] = createLanguageTranslator()): Array<{ value: number; label: string }> {
  return [
    { value: 0.75, label: '0.75×' },
    { value: 1.0, label: t('web.graphics.scaleNative') },
    { value: 1.25, label: '1.25×' },
    { value: 1.5, label: '1.5×' },
  ];
}

export function getQualityPresetOptions(t: I18nContextValue['t'] = createLanguageTranslator()): Array<{ value: QualityPreset; label: string }> {
  return [
    { value: 'low', label: t('web.graphics.presetLow') },
    { value: 'medium', label: t('web.graphics.presetMedium') },
    { value: 'high', label: t('web.graphics.presetHigh') },
    { value: 'ultra', label: t('web.graphics.presetUltra') },
  ];
}

export function getIspProfileOptionsCompact(t: I18nContextValue['t'] = createLanguageTranslator()): Array<{ value: IspProfile; label: string }> {
  return [
    { value: 'clean', label: t('web.graphics.ispClean') },
    { value: 'fpv-link', label: t('web.graphics.ispFpvLink') },
    { value: 'hikvision-low-exp', label: t('web.graphics.ispHikvision') },
  ];
}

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

export const HANDHELD_SCALE_OPTIONS = [
  { value: 0.5, label: '0.5×' },
  ...RENDER_SCALE_OPTIONS.map(option => option.value === 1 ? { value: 1, label: '1.0×' } : option),
];

export const QUALITY_PRESET_OPTIONS: Array<{ value: QualityPreset; label: string }> = [
  { value: 'low', label: '低' },
  { value: 'medium', label: '中' },
  { value: 'high', label: '高' },
  { value: 'ultra', label: '极致' },
];

export const ISP_PROFILE_OPTIONS_COMPACT: Array<{ value: IspProfile; label: string }> = [
  { value: 'clean', label: '直播' },
  { value: 'fpv-link', label: '图传' },
  { value: 'hikvision-low-exp', label: '海康' },
];

type QualityDefaults = Pick<RenderQualityConfig, 'preset' | 'renderScale' | 'shadows' | 'msaa'>;
const QUALITY_PRESET_PATCHES: Record<QualityPreset, QualityDefaults> = {
  low: { preset: 'low', renderScale: 0.75, shadows: false, msaa: false },
  medium: { preset: 'medium', renderScale: 1, shadows: true, msaa: false },
  high: { preset: 'high', renderScale: 1, shadows: true, msaa: true },
  ultra: { preset: 'ultra', renderScale: 1.25, shadows: true, msaa: true },
};

type ImagingDefaults = Pick<RenderQualityConfig, 'mainImaging' | 'bloom' | 'cameraFovDeg'>;
const IMAGING_PRESETS: Record<IspProfile, ImagingDefaults> = {
  clean: {
    mainImaging: DEFAULT_RENDER_QUALITY.mainImaging,
    cameraFovDeg: DEFAULT_RENDER_QUALITY.cameraFovDeg,
    bloom: true,
  },
  'fpv-link': {
    mainImaging: {
      ...DEFAULT_RENDER_QUALITY.mainImaging,
      ispProfile: 'fpv-link',
      exposureEv: 0.31,
      temperature: 0.047,
      tint: 0.021,
      gamma: 1.09,
      contrast: 1.045,
      saturation: 1.35,
      bloomStrength: 0.115,
      bloomThreshold: 2.28,
    },
    cameraFovDeg: 82,
    bloom: true,
  },
  'hikvision-low-exp': {
    mainImaging: DEFAULT_RENDER_QUALITY.aimbotImaging,
    cameraFovDeg: 56,
    bloom: true,
  },
};

export function snapRenderScale(scale: number, options = RENDER_SCALE_OPTIONS): number {
  const safe = Number.isFinite(scale) ? scale : 1.0;
  let best = 1;
  let bestDiff = Math.abs(safe - best);
  for (const opt of options) {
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

  const exposure = { autoExposure: false, exposureMs: nextMs, gainDb: nextGain, exposureEv: syncedEv };
  patchRenderQuality({
    mainImaging: { ...renderQuality.mainImaging, ...exposure },
    ...(inHikvision && {
      aimbotExposureMs: nextMs,
      aimbotImaging: { ...renderQuality.aimbotImaging, ...exposure },
    }),
  });
}

export function applyImagingDetailPatch(
  patch: Partial<CameraImagingPreset>,
  renderQuality: RenderQualityConfig,
  patchRenderQuality: (qPatch: Partial<RenderQualityConfig>) => void
): void {
  const nextMain: CameraImagingPreset = {
    ...renderQuality.mainImaging,
    ...patch,
    ispProfile: renderQuality.mainImaging.ispProfile,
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
  patchRenderQuality: (patch: Partial<RenderQualityConfig>) => void,
  handheld = false,
): void {
  const defaults = QUALITY_PRESET_PATCHES[preset];
  patchRenderQuality(handheld && preset === 'low' ? { ...defaults, renderScale: displayRenderQuality(true).renderScale } : defaults);
}

export function applyImagingPreset(
  ispProfile: IspProfile,
  _currentQuality: RenderQualityConfig,
  patchRenderQuality: (patch: Partial<RenderQualityConfig>) => void
): void {
  const defaults = IMAGING_PRESETS[ispProfile];
  const previewAimbotCamera = ispProfile === 'hikvision-low-exp';
  patchRenderQuality({
    ...defaults,
    mainImaging: { ...defaults.mainImaging },
    previewAimbotCamera,
    ...(previewAimbotCamera && {
      aimbotImaging: { ...defaults.mainImaging },
      aimbotExposureMs: defaults.mainImaging.exposureMs,
    }),
  });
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
  renderStarting = false,
  connectingTitle?: string,
  t: I18nContextValue['t'] = createLanguageTranslator(),
): Array<SegmentedCapabilityOption<RenderBackendId>> {
  const electronEngineConnecting = Boolean(
    capabilities.isElectronShell && !capabilities.localEngineConnected,
  );
  const resolvedConnectingTitle = connectingTitle ?? t('web.graphics.localEngineConnecting');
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
      value: 'render-shm',
      label: t('web.graphics.renderNative'),
      disabled: !capabilities.canUseNativeRender && !electronEngineConnecting,
      requiresDesktopClient: !capabilities.canUseNativeRender && !capabilities.isElectronShell,
      loading: renderStarting,
      ...(electronEngineConnecting ? { title: resolvedConnectingTitle } : {}),
    },
  ];
}

export function getRayTracingOptions(
  hasHardwareRt: boolean,
  isElectronShell = false,
  t: I18nContextValue['t'] = createLanguageTranslator(),
): Array<SegmentedCapabilityOption<RayTracingMode>> {
  return [
    { value: 'off', label: t('web.graphics.rtOff') },
    { value: 'planar', label: t('web.graphics.rtPlanar') },
    {
      value: 'hw',
      label: t('web.graphics.rtHardware'),
      disabled: !hasHardwareRt,
      requiresDesktopClient: !hasHardwareRt && !isElectronShell,
    },
  ];
}

export function getRayTracingMode(renderQuality: RenderQualityConfig): RayTracingMode {
  if (renderQuality.rayTracing) return 'hw';
  if (renderQuality.planarReflections) return 'planar';
  return 'off';
}

export function applyRayTracingMode(
  mode: RayTracingMode,
  patchRenderQuality: (patch: Partial<RenderQualityConfig>) => void
): void {
  patchRenderQuality({ rayTracing: mode === 'hw', planarReflections: mode === 'planar' });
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
  pushToast('info', isEn ? 'Engine connection is unavailable.' : '暂时无法连接引擎。');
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

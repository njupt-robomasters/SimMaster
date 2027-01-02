import { DEFAULT_RENDER_QUALITY, type CameraImagingPreset, type RenderQualityConfig } from '@/contracts';

export interface PostPipelineOptions {
  msaaEnabled: boolean;
  smaaEnabled?: boolean;
  bloomEnabled?: boolean;
  rcasEnabled?: boolean;
  bloomStrength: number;
  bloomRadius: number;
  bloomThreshold: number;
  sharpness: number;
}

// Live photographic studio bloom: significantly tighter radius & restrained strength matching real RMUC broadcast photography
// (crisp saturated LED strips with only a subtle 2-5px tight edge glare — zero wide neon haze bleeding onto dark armor).
export const LIVE_BLOOM_THRESHOLD = 2.55;
export const LIVE_BLOOM_STRENGTH = 0.082;
export const LIVE_BLOOM_RADIUS = 0.10;
const LIVE_BLOOM_REF_STRENGTH = DEFAULT_RENDER_QUALITY.mainImaging.bloomStrength;
export const LIVE_EXPOSURE_EV_REF = 0.065;
export const DEFAULT_RCAS_SHARPNESS = 0.26;

const POST_GRADING_EPS = 1e-3;

interface PostGradingTuple {
  temperature: number;
  tint: number;
  gamma: number;
  saturation: number;
  contrast: number;
}

const NEUTRAL_POST_GRADING: PostGradingTuple = {
  temperature: 0,
  tint: 0,
  gamma: 1,
  saturation: 1,
  contrast: 1,
};

const DEFAULT_CLEAN_POST_GRADING: PostGradingTuple = {
  temperature: DEFAULT_RENDER_QUALITY.mainImaging.temperature ?? 0,
  tint: DEFAULT_RENDER_QUALITY.mainImaging.tint ?? 0,
  gamma: DEFAULT_RENDER_QUALITY.mainImaging.gamma,
  saturation: DEFAULT_RENDER_QUALITY.mainImaging.saturation,
  contrast: DEFAULT_RENDER_QUALITY.mainImaging.contrast,
};

function matchesGrading(imaging: CameraImagingPreset, ref: PostGradingTuple): boolean {
  const temperature = Number.isFinite(imaging.temperature) ? imaging.temperature! : 0;
  const tint = Number.isFinite(imaging.tint) ? imaging.tint! : 0;
  const gamma = Number.isFinite(imaging.gamma) ? imaging.gamma : 1;
  const saturation = Number.isFinite(imaging.saturation) ? imaging.saturation : 1;
  const contrast = Number.isFinite(imaging.contrast) ? imaging.contrast : 1;
  return (
    Math.abs(temperature - ref.temperature) <= POST_GRADING_EPS &&
    Math.abs(tint - ref.tint) <= POST_GRADING_EPS &&
    Math.abs(gamma - ref.gamma) <= POST_GRADING_EPS &&
    Math.abs(saturation - ref.saturation) <= POST_GRADING_EPS &&
    Math.abs(contrast - ref.contrast) <= POST_GRADING_EPS
  );
}

export function displayBloomStrength(
  quality: RenderQualityConfig,
  imaging = quality.mainImaging,
  previewAimbot = Boolean(quality.previewAimbotCamera),
): number {
  if (!quality.bloom || previewAimbot || imaging?.ispProfile === 'hikvision-low-exp') return 0;
  const strength = Number.isFinite(imaging?.bloomStrength) ? imaging.bloomStrength : LIVE_BLOOM_REF_STRENGTH;
  return strength > 1e-4 ? LIVE_BLOOM_STRENGTH * Math.min(6, strength / LIVE_BLOOM_REF_STRENGTH) : 0;
}

/**
 * Pure predicate deciding whether the fullscreen post-processing pipeline
 * (`EffectComposer`+`UnrealBloomPass`+`RCAS` on WebGL2; `PostProcessing`+`BloomNode`+`RCAS` on WebGPU)
 * is required. When false (e.g. mobile Low quality with `bloom: false`), the renderer draws
 * directly to the default framebuffer with native ACESFilmic tone mapping and sRGB output.
 */
export function shouldUsePostPipeline(
  quality: RenderQualityConfig,
  imaging?: CameraImagingPreset,
  previewAimbot = Boolean(quality.previewAimbotCamera),
): boolean {
  const activeImaging = imaging ?? (previewAimbot ? quality.aimbotImaging : quality.mainImaging);
  if (displayBloomStrength(quality, activeImaging, previewAimbot) > 0) return true;
  if (Boolean(quality.msaa && quality.preset === 'ultra')) return true;
  if (!activeImaging) return false;
  if (matchesGrading(activeImaging, NEUTRAL_POST_GRADING)) return false;
  if (activeImaging.ispProfile === 'clean' && matchesGrading(activeImaging, DEFAULT_CLEAN_POST_GRADING)) {
    return false;
  }
  return true;
}

export function postOptions(quality: RenderQualityConfig): PostPipelineOptions {
  const previewAimbot = Boolean(quality.previewAimbotCamera);
  const activeImaging = previewAimbot ? quality.aimbotImaging : quality.mainImaging;
  const isHikvision = previewAimbot || activeImaging?.ispProfile === 'hikvision-low-exp';
  const bloomStrength = displayBloomStrength(quality, activeImaging, previewAimbot);
  const bloomThreshold = Number.isFinite(activeImaging?.bloomThreshold)
    ? Math.max(0.1, Math.min(4.0, activeImaging.bloomThreshold!))
    : LIVE_BLOOM_THRESHOLD;
  const sharpness = isHikvision ? 0 : DEFAULT_RCAS_SHARPNESS;
  return {
    msaaEnabled: Boolean(quality.msaa),
    smaaEnabled: Boolean(quality.msaa && quality.preset === 'ultra'),
    bloomEnabled: bloomStrength > 0,
    rcasEnabled: sharpness > 1e-4,
    bloomStrength,
    bloomRadius: LIVE_BLOOM_RADIUS,
    bloomThreshold,
    sharpness,
  };
}

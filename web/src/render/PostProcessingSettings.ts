import type { RenderQualityConfig } from '@/contracts';

export interface PostPipelineOptions {
  msaaEnabled: boolean;
  smaaEnabled?: boolean;
  bloomStrength: number;
  bloomRadius: number;
  bloomThreshold: number;
  sharpness: number;
}

// Live photographic studio bloom: significantly tighter radius & restrained strength matching real RMUC broadcast photography
// (crisp saturated LED strips with only a subtle 2-5px tight edge glare — zero wide neon haze bleeding onto dark armor).
export const LIVE_BLOOM_THRESHOLD = 2.55;
export const LIVE_BLOOM_STRENGTH = 0.056;
export const LIVE_BLOOM_RADIUS = 0.13;
export const LIVE_BLOOM_REF_STRENGTH = 0.085;
export const LIVE_EXPOSURE_EV_REF = 0.065;
export const DEFAULT_RCAS_SHARPNESS = 0.26;

export function postOptions(quality: RenderQualityConfig) {
  return {
    msaaEnabled: Boolean(quality.msaa),
    smaaEnabled: Boolean(quality.msaa && quality.preset === 'ultra'),
    bloomStrength: LIVE_BLOOM_STRENGTH,
    bloomRadius: LIVE_BLOOM_RADIUS,
    bloomThreshold: LIVE_BLOOM_THRESHOLD,
    sharpness: DEFAULT_RCAS_SHARPNESS,
  };
}

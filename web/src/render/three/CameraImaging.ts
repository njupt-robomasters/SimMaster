import * as THREE from 'three';
import { exposureEvToMs, type CameraImagingPreset } from '@/contracts';
import { LIVE_EXPOSURE_EV_REF } from '../PostProcessingSettings';

export interface CameraGrading {
  exposure: number;
  temperature: number;
  tint: number;
  gamma: number;
  saturation: number;
  contrast: number;
}

/** Broadcast AE is relative to +0.065 EV. Manual exposure uses 16 ms / 0 dB as its reference. */
export function cameraExposure(
  imaging: CameraImagingPreset,
  fallbackAutoEv: number,
  fallbackManualEv: number,
): number {
  const manual = imaging.autoExposure === false ||
    (imaging.autoExposure !== true && imaging.ispProfile === 'hikvision-low-exp');
  const fallbackEv = manual ? fallbackManualEv : fallbackAutoEv;
  const ev = Number.isFinite(imaging.exposureEv) ? imaging.exposureEv : fallbackEv;
  if (!manual) return Math.pow(2, ev - LIVE_EXPOSURE_EV_REF);

  const rawMs = Number.isFinite(imaging.exposureMs) ? imaging.exposureMs! : exposureEvToMs(ev);
  const clampedMs = Math.max(0.01, Math.min(1000.0, rawMs));
  const gainDb = Number.isFinite(imaging.gainDb)
    ? Math.max(0.0, Math.min(48.0, imaging.gainDb!))
    : 0.0;
  return (clampedMs / 16.0) * Math.pow(10, gainDb / 20.0);
}

export function computeImagingExposure(imaging: CameraImagingPreset): number {
  return cameraExposure(imaging, LIVE_EXPOSURE_EV_REF, -3);
}

/** Keep main viewport and industrial camera grading ranges identical. */
export function cameraGrading(imaging: CameraImagingPreset, exposure: number): CameraGrading {
  return {
    exposure,
    temperature: THREE.MathUtils.clamp(
      Number.isFinite(imaging.temperature) ? imaging.temperature! : 0.0,
      -0.3,
      0.3,
    ),
    tint: THREE.MathUtils.clamp(
      Number.isFinite(imaging.tint) ? imaging.tint! : 0.0,
      -0.2,
      0.2,
    ),
    gamma: THREE.MathUtils.clamp(
      Number.isFinite(imaging.gamma) ? imaging.gamma : 1.0,
      0.5,
      1.8,
    ),
    saturation: THREE.MathUtils.clamp(
      Number.isFinite(imaging.saturation) ? imaging.saturation : 1.0,
      0.0,
      2.0,
    ),
    contrast: THREE.MathUtils.clamp(
      Number.isFinite(imaging.contrast) ? imaging.contrast : 1.0,
      0.5,
      1.6,
    ),
  };
}

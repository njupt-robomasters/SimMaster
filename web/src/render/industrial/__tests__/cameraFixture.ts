import * as THREE from 'three';
import { DEFAULT_RENDER_QUALITY, type CameraImagingPreset, type RenderCameraPose } from '@/contracts';

export const SAMPLE_POSE: RenderCameraPose = {
  position: { x: 0.2, y: 0, z: 0.55 },
  target: { x: 4.2, y: 0, z: 0.55 },
  up: { x: 0, y: 0, z: 1 },
  fovDeg: 52,
  nearM: 0.04,
  farM: 120,
};

export const HIKVISION_LOW_EXP: CameraImagingPreset = {
  ...DEFAULT_RENDER_QUALITY.aimbotImaging,
  autoExposure: false,
  exposureEv: -3.0,
  exposureMs: 2.0,
  gainDb: 0.0,
  temperature: 0.0,
  tint: 0.0,
  gamma: 1.0,
  saturation: 1.0,
  contrast: 1.0,
  ispProfile: 'hikvision-low-exp',
};

export const BRIGHT_EXPOSURE: CameraImagingPreset = {
  ...DEFAULT_RENDER_QUALITY.aimbotImaging,
  autoExposure: false,
  exposureEv: 1.0,
  exposureMs: 16.0,
  gainDb: 6.0,
  temperature: 0.0,
  tint: 0.0,
  gamma: 1.0,
  saturation: 1.0,
  contrast: 1.0,
  ispProfile: 'hikvision-low-exp',
};

export function makeHalfFloatHdrFrame(
  width: number,
  height: number,
  pixelFn: (x: number, y: number) => [number, number, number],
): Uint16Array {
  const buf = new Uint16Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixelFn(x, y);
      const idx = (y * width + x) * 4;
      buf[idx] = THREE.DataUtils.toHalfFloat(r);
      buf[idx + 1] = THREE.DataUtils.toHalfFloat(g);
      buf[idx + 2] = THREE.DataUtils.toHalfFloat(b);
      buf[idx + 3] = THREE.DataUtils.toHalfFloat(1.0);
    }
  }
  return buf;
}

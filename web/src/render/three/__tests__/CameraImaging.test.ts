import { expect, it } from 'vitest';
import { DEFAULT_RENDER_QUALITY } from '@/contracts';
import { computeIndustrialCameraExposure, resolveIndustrialGradingParams } from '../../IndustrialCameraStreamer';
import { cameraGrading, computeImagingExposure } from '../CameraImaging';

it('preserves distinct exposure fallbacks for the viewport and industrial camera', () => {
  const automatic = { ...DEFAULT_RENDER_QUALITY.mainImaging, exposureEv: NaN };
  expect(computeImagingExposure(automatic)).toBe(1);
  expect(computeIndustrialCameraExposure(automatic, -4)).toBe(2 ** (-4 - 0.065));
  const manual = { ...DEFAULT_RENDER_QUALITY.aimbotImaging, exposureMs: undefined, exposureEv: NaN };
  expect(computeImagingExposure(manual)).toBe(0.125);
  expect(computeIndustrialCameraExposure(manual, -4)).toBe(0.0625);
  expect(computeIndustrialCameraExposure(manual, NaN)).toBe(0.125);
});

it('shares ISP limits and honors explicit automatic exposure on a low-exposure preset', () => {
  const imaging = {
    ...DEFAULT_RENDER_QUALITY.aimbotImaging,
    autoExposure: true, exposureEv: 0.065, exposureMs: 1, gainDb: 9,
    temperature: 1, tint: -1, gamma: NaN, contrast: 3, saturation: -3,
  };
  const main = cameraGrading(imaging, computeImagingExposure(imaging));
  expect(main).toEqual({ exposure: 1, temperature: 0.3, tint: -0.2, gamma: 1, contrast: 1.6, saturation: 0 });
  expect(resolveIndustrialGradingParams(imaging)).toEqual(main);
});

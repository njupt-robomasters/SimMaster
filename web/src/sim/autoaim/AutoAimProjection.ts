import { clamp, DEG_TO_RAD } from '../math3d';

/** Native `AppSettings.DefaultAutoAimFovDeg` & bounds (`10°..120°`, default `45°`). */
export const MIN_AUTO_AIM_FOV_DEG = 10.0;
export const MAX_AUTO_AIM_FOV_DEG = 120.0;
export const DEFAULT_AUTO_AIM_FOV_DEG = 45.0;

/** 4:3 sensor height-to-width ratio (`0.75 * tan(halfHorizontalFov)`). */
export const AUTO_AIM_SENSOR_VERTICAL_RATIO = 0.75;

/**
 * 1:1 port of native `SimMaster.Core.AutoAimProjection`:
 * 4:3 auto-aim sensor field expressed in camera space, clipped to the visible viewport.
 */
export interface AutoAimProjection {
  /** Clipped horizontal half-angle tangent in camera space (`min(aimX, screenX)`). */
  halfHorizontalTan: number;
  /** Clipped vertical half-angle tangent in camera space (`min(aimY, screenY)`). */
  halfVerticalTan: number;
  /** Fraction of viewport width occupied by the auto-aim FOV box (`[0, 1]`). */
  widthRatio: number;
  /** Fraction of viewport height occupied by the auto-aim FOV box (`[0, 1]`). */
  heightRatio: number;
}

/**
 * Normalizes a horizontal auto-aim FOV angle in degrees matching
 * `AppSettings.NormalizeAutoAimFovDeg` (`10°..120°`, fallback `45°`).
 */
export function normalizeAutoAimFovDeg(value: number): number {
  return Number.isFinite(value)
    ? clamp(value, MIN_AUTO_AIM_FOV_DEG, MAX_AUTO_AIM_FOV_DEG)
    : DEFAULT_AUTO_AIM_FOV_DEG;
}

/**
 * Exact 1:1 port of `SimMaster.Core.AutoAimProjection.Create`:
 * - `aimX = tan(halfHorizontalRadians)`
 * - `aimY = 0.75 * aimX` (4:3 sensor aspect)
 * - `screenY = tan(cameraVerticalDeg * PI / 360)`
 * - `screenX = screenY * aspect`
 * - `halfHorizontalTan = min(aimX, screenX)`
 * - `halfVerticalTan = min(aimY, screenY)`
 * - `widthRatio = clamp(aimX / screenX, 0, 1)`
 * - `heightRatio = clamp(aimY / screenY, 0, 1)`
 */
export function createAutoAimProjection(
  halfHorizontalRadians: number,
  cameraVerticalDeg: number,
  aspect: number,
): AutoAimProjection {
  const safeHalfRad = Number.isFinite(halfHorizontalRadians)
    ? clamp(
        halfHorizontalRadians,
        MIN_AUTO_AIM_FOV_DEG * DEG_TO_RAD * 0.5,
        MAX_AUTO_AIM_FOV_DEG * DEG_TO_RAD * 0.5,
      )
    : DEFAULT_AUTO_AIM_FOV_DEG * DEG_TO_RAD * 0.5;
  const safeCamV = Number.isFinite(cameraVerticalDeg) && cameraVerticalDeg > 1 && cameraVerticalDeg < 175
    ? cameraVerticalDeg
    : 68.0;
  const safeAspect = Number.isFinite(aspect) && aspect > 0.05 ? aspect : 16 / 9;

  const aimX = Math.tan(safeHalfRad);
  const aimY = AUTO_AIM_SENSOR_VERTICAL_RATIO * aimX;
  const screenY = Math.tan(safeCamV * DEG_TO_RAD * 0.5);
  const screenX = screenY * safeAspect;

  return {
    halfHorizontalTan: Math.min(aimX, screenX),
    halfVerticalTan: Math.min(aimY, screenY),
    widthRatio: clamp(aimX / screenX, 0, 1),
    heightRatio: clamp(aimY / screenY, 0, 1),
  };
}

/** Convenience wrapper accepting horizontal `autoAimFovDeg` directly in degrees. */
export function computeAutoAimProjection(
  autoAimFovDeg: number,
  cameraVerticalDeg: number,
  aspect: number,
): AutoAimProjection {
  const normalizedDeg = normalizeAutoAimFovDeg(autoAimFovDeg);
  return createAutoAimProjection(normalizedDeg * DEG_TO_RAD * 0.5, cameraVerticalDeg, aspect);
}

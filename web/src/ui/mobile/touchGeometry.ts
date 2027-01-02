export const WIDGET_SCALE_MIN = 0.7;
export const WIDGET_SCALE_MAX = 1.5;
export const WIDGET_OPACITY_MIN = 0.2;
export const WIDGET_OPACITY_MAX = 1.0;
export const AIM_SENSITIVITY_MIN = 0.35;
export const AIM_SENSITIVITY_MAX = 2.5;
export const AIM_SENSITIVITY_DEFAULT = 1.0;
export const STICK_DEADZONE_MIN = 0.05;
export const STICK_DEADZONE_MAX = 0.3;
export const STICK_DEADZONE_DEFAULT = 0.12;

export interface StickOutputVector {
  /** Normalized horizontal movement (-1 left .. +1 right) */
  vx: number;
  /** Normalized forward movement (-1 backward .. +1 forward) */
  vy: number;
  /** Rescaled output magnitude in [0, 1] after deadzone */
  magnitude: number;
  /** Clamped visual thumb offset X in px */
  clampedDx: number;
  /** Clamped visual thumb offset Y in px */
  clampedDy: number;
  /** Direction angle in radians (0 = right, -PI/2 = up) */
  angleRad: number;
  inDeadzone: boolean;
}

function clampFinite(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

export function clampAimSensitivity(value: number): number {
  return Math.round(
    clampFinite(value, AIM_SENSITIVITY_MIN, AIM_SENSITIVITY_MAX, AIM_SENSITIVITY_DEFAULT) * 100,
  ) / 100;
}

export function clampStickDeadzone(value: number): number {
  return Math.round(
    clampFinite(value, STICK_DEADZONE_MIN, STICK_DEADZONE_MAX, STICK_DEADZONE_DEFAULT) * 100,
  ) / 100;
}

/**
 * Pure virtual thumbstick math: radial deadzone, smooth unit-circle radius clamping,
 * and proportional rescaling to clean `vx / vy` in `[-1, 1]`.
 */
export function computeStickOutput(
  rawDx: number,
  rawDy: number,
  maxRadiusPx: number,
  deadzoneRatio: number = STICK_DEADZONE_DEFAULT,
): StickOutputVector {
  const radius = Math.max(1, Number.isFinite(maxRadiusPx) ? maxRadiusPx : 48);
  const dz = clampStickDeadzone(deadzoneRatio);
  const dx = Number.isFinite(rawDx) ? rawDx : 0;
  const dy = Number.isFinite(rawDy) ? rawDy : 0;

  const dist = Math.hypot(dx, dy);
  if (dist < 1e-5) {
    return {
      vx: 0,
      vy: 0,
      magnitude: 0,
      clampedDx: 0,
      clampedDy: 0,
      angleRad: 0,
      inDeadzone: true,
    };
  }

  const clampedDist = Math.min(radius, dist);
  const nx = dx / dist;
  const ny = dy / dist;
  const clampedDx = nx * clampedDist;
  const clampedDy = ny * clampedDist;
  const angleRad = Math.atan2(ny, nx);
  const normDist = clampedDist / radius;

  if (normDist <= dz) {
    return {
      vx: 0,
      vy: 0,
      magnitude: 0,
      clampedDx,
      clampedDy,
      angleRad,
      inDeadzone: true,
    };
  }

  const rescaled = Math.min(1, (normDist - dz) / Math.max(1e-4, 1 - dz));
  return {
    vx: Math.max(-1, Math.min(1, nx * rescaled)),
    vy: Math.max(-1, Math.min(1, -ny * rescaled)),
    magnitude: rescaled,
    clampedDx,
    clampedDy,
    angleRad,
    inDeadzone: false,
  };
}

import type { TouchControlId } from '@/contracts';

export type MobileTouchControlId =
  | TouchControlId
  | 'btn-remote'
  | 'btn-stance';

export const ALL_MOBILE_CONTROL_IDS: readonly MobileTouchControlId[] = [
  'move-stick',
  'aim-pad',
  'btn-fire',
  'btn-autoaim',
  'btn-spin',
  'btn-jump',
  'btn-fold',
  'btn-stance',
  'btn-cap',
  'btn-rune',
  'btn-supply',
  'btn-remote',
  'btn-camera',
];

export type MobileWidgetShape = 'stick' | 'pad' | 'primary' | 'action' | 'utility' | 'stance' | 'rune';

export interface MobileWidgetBaseSpec {
  width: number;
  height: number;
  shape: MobileWidgetShape;
  defaultLabel: string;
  keyHint?: string;
}

export const MOBILE_WIDGET_SPECS: Readonly<Record<MobileTouchControlId, MobileWidgetBaseSpec>> = {
  'move-stick': { width: 132, height: 132, shape: 'stick', defaultLabel: '移动摇杆' },
  'aim-pad': { width: 168, height: 142, shape: 'pad', defaultLabel: '瞄准区' },
  'btn-fire': { width: 76, height: 76, shape: 'primary', defaultLabel: '开火' },
  'btn-autoaim': { width: 58, height: 58, shape: 'action', defaultLabel: '自瞄' },
  'btn-spin': { width: 56, height: 56, shape: 'action', defaultLabel: '小陀螺' },
  'btn-jump': { width: 58, height: 58, shape: 'action', defaultLabel: '跳跃' },
  'btn-fold': { width: 52, height: 52, shape: 'action', defaultLabel: '折叠' },
  'btn-stance': { width: 116, height: 38, shape: 'stance', defaultLabel: '腿姿' },
  'btn-cap': { width: 56, height: 56, shape: 'action', defaultLabel: '超电' },
  'btn-rune': { width: 56, height: 56, shape: 'rune', defaultLabel: '能量机关', keyHint: 'F' },
  'btn-supply': { width: 52, height: 42, shape: 'utility', defaultLabel: '补给', keyHint: 'O' },
  'btn-remote': { width: 52, height: 42, shape: 'utility', defaultLabel: '远程', keyHint: 'H' },
  'btn-camera': { width: 52, height: 42, shape: 'utility', defaultLabel: '视角' },
};

export const WIDGET_XPCT_MIN = 0.04;
export const WIDGET_XPCT_MAX = 0.96;
export const WIDGET_YPCT_MIN = 0.06;
export const WIDGET_YPCT_MAX = 0.94;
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

export interface MobileTouchWidgetLayout {
  id: MobileTouchControlId;
  label: string;
  /** Normalized center position (0..1) inside the safe viewport */
  xPct: number;
  yPct: number;
  /** Scale multiplier clamped strictly to [0.7, 1.5] */
  scale: number;
  /** Opacity clamped strictly to [0.2, 1.0] */
  opacity: number;
  visible: boolean;
}

export interface SafeAreaInsets {
  top?: number;
  right?: number;
  bottom?: number;
  left?: number;
}

export interface ResolvedWidgetRect {
  cx: number;
  cy: number;
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
  clampedXPct: number;
  clampedYPct: number;
}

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

export function clampMobileWidgetLayout(widget: MobileTouchWidgetLayout): MobileTouchWidgetLayout {
  const spec = MOBILE_WIDGET_SPECS[widget.id];
  return {
    id: widget.id,
    label: typeof widget.label === 'string' && widget.label.trim() ? widget.label.trim() : spec.defaultLabel,
    xPct: clampFinite(widget.xPct, WIDGET_XPCT_MIN, WIDGET_XPCT_MAX, 0.5),
    yPct: clampFinite(widget.yPct, WIDGET_YPCT_MIN, WIDGET_YPCT_MAX, 0.5),
    scale: Math.round(clampFinite(widget.scale, WIDGET_SCALE_MIN, WIDGET_SCALE_MAX, 1.0) * 100) / 100,
    opacity: Math.round(clampFinite(widget.opacity, WIDGET_OPACITY_MIN, WIDGET_OPACITY_MAX, 0.86) * 100) / 100,
    visible: Boolean(widget.visible),
  };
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

/**
 * Continuous viewport scale multiplier so controls feel proportional across compact
 * phones (740x360), standard phones (844x390), and tablets (1024x768).
 */
export function computeMobileResponsiveScale(viewportWidth: number, viewportHeight: number): number {
  const w = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 844;
  const h = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 390;
  return clampFinite(Math.min(w / 900, h / 440), 0.72, 1.05, 0.9);
}

/**
 * Resolves exact pixel placement of a widget inside ANY viewport dimensions and safe-area
 * insets, guaranteeing zero clipping or off-screen drift on 844x390 / 1024x768 / 740x360.
 */
export function resolveWidgetViewportRect(
  widget: MobileTouchWidgetLayout,
  viewportWidth: number,
  viewportHeight: number,
  safeInsets: SafeAreaInsets = {},
  edgeMarginPx = 6,
): ResolvedWidgetRect {
  const vw = Math.max(120, Number.isFinite(viewportWidth) ? viewportWidth : 844);
  const vh = Math.max(120, Number.isFinite(viewportHeight) ? viewportHeight : 390);
  const insetTop = Math.max(0, Number.isFinite(safeInsets.top ?? 0) ? (safeInsets.top ?? 0) : 0);
  const insetRight = Math.max(0, Number.isFinite(safeInsets.right ?? 0) ? (safeInsets.right ?? 0) : 0);
  const insetBottom = Math.max(0, Number.isFinite(safeInsets.bottom ?? 0) ? (safeInsets.bottom ?? 0) : 0);
  const insetLeft = Math.max(0, Number.isFinite(safeInsets.left ?? 0) ? (safeInsets.left ?? 0) : 0);
  const margin = Math.max(0, edgeMarginPx);

  const spec = MOBILE_WIDGET_SPECS[widget.id];
  const resp = computeMobileResponsiveScale(vw, vh);
  const scale = clampFinite(widget.scale, WIDGET_SCALE_MIN, WIDGET_SCALE_MAX, 1.0);

  const usableW = Math.max(36, vw - insetLeft - insetRight - margin * 2);
  const usableH = Math.max(36, vh - insetTop - insetBottom - margin * 2);

  const width = Math.max(28, Math.min(Math.round(spec.width * scale * resp), usableW));
  const height = Math.max(28, Math.min(Math.round(spec.height * scale * resp), usableH));

  const minCx = insetLeft + margin + width / 2;
  const maxCx = Math.max(minCx, vw - insetRight - margin - width / 2);
  const minCy = insetTop + margin + height / 2;
  const maxCy = Math.max(minCy, vh - insetBottom - margin - height / 2);

  const safeXPct = clampFinite(widget.xPct, WIDGET_XPCT_MIN, WIDGET_XPCT_MAX, 0.5);
  const safeYPct = clampFinite(widget.yPct, WIDGET_YPCT_MIN, WIDGET_YPCT_MAX, 0.5);

  const cx = clampFinite(safeXPct * vw, minCx, maxCx, (minCx + maxCx) / 2);
  const cy = clampFinite(safeYPct * vh, minCy, maxCy, (minCy + maxCy) / 2);

  return {
    cx,
    cy,
    left: cx - width / 2,
    top: cy - height / 2,
    right: cx + width / 2,
    bottom: cy + height / 2,
    width,
    height,
    clampedXPct: cx / vw,
    clampedYPct: cy / vh,
  };
}

/**
 * Clamps dragged widget percentage coordinates against both normalized bounds and
 * exact rendered pixel edges inside the current editor stage.
 */
export function clampDragPctToViewport(
  id: MobileTouchControlId,
  rawXPct: number,
  rawYPct: number,
  scale: number,
  stageWidth: number,
  stageHeight: number,
  snapToGrid: boolean,
  safeInsets: SafeAreaInsets = {},
): { xPct: number; yPct: number } {
  const snappedX = snapToGrid ? Math.round(rawXPct / 0.02) * 0.02 : rawXPct;
  const snappedY = snapToGrid ? Math.round(rawYPct / 0.02) * 0.02 : rawYPct;
  const candidate = clampMobileWidgetLayout({
    id,
    label: MOBILE_WIDGET_SPECS[id].defaultLabel,
    xPct: snappedX,
    yPct: snappedY,
    scale,
    opacity: 0.9,
    visible: true,
  });
  const rect = resolveWidgetViewportRect(candidate, stageWidth, stageHeight, safeInsets);
  return {
    xPct: Math.round(clampFinite(rect.clampedXPct, WIDGET_XPCT_MIN, WIDGET_XPCT_MAX, 0.5) * 1000) / 1000,
    yPct: Math.round(clampFinite(rect.clampedYPct, WIDGET_YPCT_MIN, WIDGET_YPCT_MAX, 0.5) * 1000) / 1000,
  };
}

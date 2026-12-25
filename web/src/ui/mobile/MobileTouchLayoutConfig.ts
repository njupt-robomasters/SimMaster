import { useSyncExternalStore } from 'react';
import type { TouchControlId } from '@/contracts';
import type { StorageLike } from './TouchLayoutStore';

/**
 * Unified non-identity localStorage key for mobile virtual control layouts,
 * presets, and touch tuning parameters. Strictly separate from player identity keys.
 */
export const MOBILE_TOUCH_LAYOUT_STORAGE_KEY = 'simmaster.touchLayout';
export const LEGACY_MOBILE_TOUCH_LAYOUT_STORAGE_KEYS = [
  'simmaster.mobileTouchLayout.v2',
  'simmaster.touchLayouts.v1',
] as const;
export const MOBILE_TOUCH_LAYOUT_SCHEMA_VERSION = 2 as const;
export const MOBILE_TOUCH_LAYOUT_VERSION = MOBILE_TOUCH_LAYOUT_SCHEMA_VERSION;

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

export const BUILTIN_CLASSIC_PRESET_ID = 'classic-two-finger';
export const BUILTIN_FOUR_FINGER_PRESET_ID = 'four-finger-pro';
export const BUILTIN_COMPACT_PRESET_ID = 'compact-small';

export const BUILTIN_MOBILE_PRESET_IDS: readonly string[] = [
  BUILTIN_CLASSIC_PRESET_ID,
  BUILTIN_FOUR_FINGER_PRESET_ID,
  BUILTIN_COMPACT_PRESET_ID,
];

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

export interface MobileTouchLayoutPreset {
  id: string;
  name: string;
  widgets: Record<MobileTouchControlId, MobileTouchWidgetLayout>;
}

export interface PersistedMobileTouchLayoutState {
  schemaVersion: typeof MOBILE_TOUCH_LAYOUT_SCHEMA_VERSION;
  version: typeof MOBILE_TOUCH_LAYOUT_VERSION;
  activePresetId: string;
  aimSensitivity: number;
  stickDeadzone: number;
  snapToGrid: boolean;
  presets: MobileTouchLayoutPreset[];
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

function w(
  id: MobileTouchControlId,
  xPct: number,
  yPct: number,
  scale = 1.0,
  opacity = 0.88,
  visible = true,
): MobileTouchWidgetLayout {
  return clampMobileWidgetLayout({
    id,
    label: MOBILE_WIDGET_SPECS[id].defaultLabel,
    xPct,
    yPct,
    scale,
    opacity,
    visible,
  });
}

/**
 * Preset 1: 经典双指 (Classic Two-Thumb)
 * Keeps top scoreboard (y < 0.20) & bottom-left HP bar cleanly unobstructed across phones & tablets.
 */
export function buildClassicTwoFingerWidgets(): Record<MobileTouchControlId, MobileTouchWidgetLayout> {
  return {
    'move-stick': w('move-stick', 0.13, 0.52, 1.0, 0.84),
    'aim-pad': w('aim-pad', 0.72, 0.51, 1.0, 0.44),
    'btn-fire': w('btn-fire', 0.89, 0.66, 1.05, 0.92),
    'btn-autoaim': w('btn-autoaim', 0.89, 0.44, 0.96, 0.88),
    'btn-spin': w('btn-spin', 0.68, 0.78, 0.94, 0.88),
    'btn-jump': w('btn-jump', 0.78, 0.78, 0.96, 0.88),
    'btn-fold': w('btn-fold', 0.58, 0.78, 0.90, 0.85),
    'btn-stance': w('btn-stance', 0.45, 0.78, 0.94, 0.88),
    'btn-cap': w('btn-cap', 0.26, 0.57, 0.92, 0.86),
    'btn-rune': w('btn-rune', 0.23, 0.27, 0.92, 0.86),
    'btn-supply': w('btn-supply', 0.07, 0.27, 0.90, 0.84),
    'btn-remote': w('btn-remote', 0.15, 0.27, 0.90, 0.84),
    'btn-camera': w('btn-camera', 0.90, 0.25, 0.90, 0.84),
  };
}

/**
 * Preset 2: 四指进阶 (Four-Finger Competitive Claw)
 * Upper-left fire & cap for left index, upper-right autoaim/spin/rune for right index,
 * leaving both thumbs exclusively dedicated to fluid movement and continuous aim tracking.
 */
export function buildFourFingerProWidgets(): Record<MobileTouchControlId, MobileTouchWidgetLayout> {
  return {
    'move-stick': w('move-stick', 0.14, 0.55, 0.96, 0.84),
    'aim-pad': w('aim-pad', 0.72, 0.53, 1.04, 0.42),
    'btn-fire': w('btn-fire', 0.11, 0.27, 1.05, 0.92),
    'btn-autoaim': w('btn-autoaim', 0.89, 0.27, 1.0, 0.92),
    'btn-spin': w('btn-spin', 0.79, 0.27, 0.92, 0.88),
    'btn-jump': w('btn-jump', 0.89, 0.56, 0.98, 0.90),
    'btn-fold': w('btn-fold', 0.76, 0.78, 0.88, 0.86),
    'btn-stance': w('btn-stance', 0.54, 0.78, 0.92, 0.88),
    'btn-cap': w('btn-cap', 0.22, 0.27, 0.92, 0.88),
    'btn-rune': w('btn-rune', 0.69, 0.27, 0.90, 0.86),
    'btn-supply': w('btn-supply', 0.33, 0.78, 0.88, 0.84),
    'btn-remote': w('btn-remote', 0.41, 0.78, 0.88, 0.84),
    'btn-camera': w('btn-camera', 0.67, 0.78, 0.86, 0.82),
  };
}

/**
 * Preset 3: 小屏紧凑 (Compact Small-Screen)
 * Tightened scale and peripheral margins optimized for 740x360 / 844x390 screens
 * to maximize center combat sightline and keep HUD bars crystal clear.
 */
export function buildCompactSmallWidgets(): Record<MobileTouchControlId, MobileTouchWidgetLayout> {
  return {
    'move-stick': w('move-stick', 0.12, 0.52, 0.86, 0.82),
    'aim-pad': w('aim-pad', 0.70, 0.50, 0.90, 0.40),
    'btn-fire': w('btn-fire', 0.90, 0.64, 0.94, 0.92),
    'btn-autoaim': w('btn-autoaim', 0.90, 0.43, 0.84, 0.88),
    'btn-spin': w('btn-spin', 0.69, 0.77, 0.84, 0.86),
    'btn-jump': w('btn-jump', 0.79, 0.77, 0.86, 0.88),
    'btn-fold': w('btn-fold', 0.59, 0.77, 0.80, 0.84),
    'btn-stance': w('btn-stance', 0.46, 0.77, 0.84, 0.86),
    'btn-cap': w('btn-cap', 0.24, 0.56, 0.82, 0.84),
    'btn-rune': w('btn-rune', 0.22, 0.26, 0.82, 0.84),
    'btn-supply': w('btn-supply', 0.07, 0.26, 0.82, 0.82),
    'btn-remote': w('btn-remote', 0.145, 0.26, 0.82, 0.82),
    'btn-camera': w('btn-camera', 0.91, 0.24, 0.80, 0.82),
  };
}

export function createBuiltinMobilePresets(): MobileTouchLayoutPreset[] {
  return [
    {
      id: BUILTIN_CLASSIC_PRESET_ID,
      name: '经典双指',
      widgets: buildClassicTwoFingerWidgets(),
    },
    {
      id: BUILTIN_FOUR_FINGER_PRESET_ID,
      name: '四指进阶',
      widgets: buildFourFingerProWidgets(),
    },
    {
      id: BUILTIN_COMPACT_PRESET_ID,
      name: '小屏紧凑',
      widgets: buildCompactSmallWidgets(),
    },
  ];
}

export function cloneMobilePreset(
  preset: MobileTouchLayoutPreset,
  newId?: string,
  newName?: string,
): MobileTouchLayoutPreset {
  const widgets = {} as Record<MobileTouchControlId, MobileTouchWidgetLayout>;
  for (const id of ALL_MOBILE_CONTROL_IDS) {
    widgets[id] = clampMobileWidgetLayout({ ...preset.widgets[id] });
  }
  return {
    id: newId ?? preset.id,
    name: newName ?? preset.name,
    widgets,
  };
}

export function createInitialMobileLayoutState(): PersistedMobileTouchLayoutState {
  return {
    schemaVersion: MOBILE_TOUCH_LAYOUT_SCHEMA_VERSION,
    version: MOBILE_TOUCH_LAYOUT_VERSION,
    activePresetId: BUILTIN_CLASSIC_PRESET_ID,
    aimSensitivity: AIM_SENSITIVITY_DEFAULT,
    stickDeadzone: STICK_DEADZONE_DEFAULT,
    snapToGrid: true,
    presets: createBuiltinMobilePresets(),
  };
}

function getDefaultLocalStorage(): StorageLike | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Storage access unavailable (private browsing / restricted sandbox)
  }
  return null;
}

function normalizeStoredPreset(
  raw: unknown,
  fallbackWidgets: Record<MobileTouchControlId, MobileTouchWidgetLayout>,
): MobileTouchLayoutPreset | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' && obj.id.trim().length > 0 ? obj.id.trim() : null;
  const name = typeof obj.name === 'string' && obj.name.trim().length > 0 ? obj.name.trim() : null;
  if (!id || !name) return null;

  const rawWidgets =
    obj.widgets && typeof obj.widgets === 'object'
      ? (obj.widgets as Record<string, unknown>)
      : {};
  const widgets = {} as Record<MobileTouchControlId, MobileTouchWidgetLayout>;

  for (const cid of ALL_MOBILE_CONTROL_IDS) {
    const fb = fallbackWidgets[cid];
    const candidate = rawWidgets[cid];
    if (candidate && typeof candidate === 'object') {
      const item = candidate as Partial<MobileTouchWidgetLayout>;
      widgets[cid] = clampMobileWidgetLayout({
        id: cid,
        label: typeof item.label === 'string' && item.label.trim() ? item.label : fb.label,
        xPct: typeof item.xPct === 'number' ? item.xPct : fb.xPct,
        yPct: typeof item.yPct === 'number' ? item.yPct : fb.yPct,
        scale: typeof item.scale === 'number' ? item.scale : fb.scale,
        opacity: typeof item.opacity === 'number' ? item.opacity : fb.opacity,
        visible: typeof item.visible === 'boolean' ? item.visible : fb.visible,
      });
    } else {
      widgets[cid] = { ...fb };
    }
  }

  return { id, name, widgets };
}

export class MobileTouchLayoutStore {
  private readonly storageKey: string;
  private readonly storage: StorageLike | null;
  private state: PersistedMobileTouchLayoutState;
  private readonly listeners = new Set<() => void>();

  constructor(
    storage?: StorageLike | null,
    storageKey: string = MOBILE_TOUCH_LAYOUT_STORAGE_KEY,
  ) {
    this.storageKey = storageKey;
    this.storage = storage === undefined ? getDefaultLocalStorage() : storage;
    this.state = this.loadFromStorage();
  }

  public getState(): PersistedMobileTouchLayoutState {
    return this.state;
  }

  public getPresets(): readonly MobileTouchLayoutPreset[] {
    return this.state.presets;
  }

  public getActivePreset(): MobileTouchLayoutPreset {
    return (
      this.state.presets.find((p) => p.id === this.state.activePresetId) ??
      this.state.presets[0] ??
      createBuiltinMobilePresets()[0]
    );
  }

  public getAimSensitivity(): number {
    return this.state.aimSensitivity;
  }

  public getStickDeadzone(): number {
    return this.state.stickDeadzone;
  }

  public getSnapToGrid(): boolean {
    return this.state.snapToGrid;
  }

  public subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  public selectPreset(presetId: string): boolean {
    if (!this.state.presets.some((p) => p.id === presetId)) return false;
    this.setState({ ...this.state, activePresetId: presetId });
    return true;
  }

  public updateWidget(
    id: MobileTouchControlId,
    patch: Partial<Omit<MobileTouchWidgetLayout, 'id'>>,
  ): void {
    const active = this.getActivePreset();
    const updated = clampMobileWidgetLayout({ ...active.widgets[id], ...patch, id });
    const nextPresets = this.state.presets.map((preset) =>
      preset.id === active.id
        ? { ...preset, widgets: { ...preset.widgets, [id]: updated } }
        : preset,
    );
    this.setState({ ...this.state, presets: nextPresets });
  }

  public setAimSensitivity(value: number): void {
    this.setState({
      ...this.state,
      aimSensitivity: clampAimSensitivity(value),
    });
  }

  public setStickDeadzone(value: number): void {
    this.setState({
      ...this.state,
      stickDeadzone: clampStickDeadzone(value),
    });
  }

  public setSnapToGrid(enabled: boolean): void {
    this.setState({
      ...this.state,
      snapToGrid: Boolean(enabled),
    });
  }

  public createPreset(name: string, copyFromActive = true): MobileTouchLayoutPreset {
    const trimmed = name.trim() || `自定义方案 ${this.state.presets.length + 1}`;
    const source = copyFromActive ? this.getActivePreset() : createBuiltinMobilePresets()[0];
    const id = `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const nextPreset = cloneMobilePreset(source, id, trimmed);
    this.setState({
      ...this.state,
      activePresetId: id,
      presets: [...this.state.presets, nextPreset],
    });
    return nextPreset;
  }

  public deletePreset(presetId: string): boolean {
    if (this.isBuiltinPreset(presetId)) return false;
    const nextPresets = this.state.presets.filter((p) => p.id !== presetId);
    if (nextPresets.length === this.state.presets.length || nextPresets.length === 0) return false;
    const nextActive =
      this.state.activePresetId === presetId ? nextPresets[0].id : this.state.activePresetId;
    this.setState({ ...this.state, activePresetId: nextActive, presets: nextPresets });
    return true;
  }

  public isBuiltinPreset(presetId: string): boolean {
    return BUILTIN_MOBILE_PRESET_IDS.includes(presetId);
  }

  public resetActivePresetToDefault(): void {
    const active = this.getActivePreset();
    const builtins = createBuiltinMobilePresets();
    const factory = builtins.find((p) => p.id === active.id) ?? builtins[0];
    const resetWidgets = cloneMobilePreset(factory).widgets;
    const nextPresets = this.state.presets.map((preset) =>
      preset.id === active.id ? { ...preset, widgets: resetWidgets } : preset,
    );
    this.setState({
      ...this.state,
      aimSensitivity: AIM_SENSITIVITY_DEFAULT,
      stickDeadzone: STICK_DEADZONE_DEFAULT,
      presets: nextPresets,
    });
  }

  public resetAllToDefault(): void {
    this.setState(createInitialMobileLayoutState());
  }

  public reload(): void {
    this.state = this.loadFromStorage();
    this.notify();
  }

  private loadFromStorage(): PersistedMobileTouchLayoutState {
    if (!this.storage) return createInitialMobileLayoutState();
    let rawStr: string | null = null;
    let migratedFromLegacyKey: string | null = null;

    try {
      rawStr = this.storage.getItem(this.storageKey);
      if (!rawStr && this.storageKey === MOBILE_TOUCH_LAYOUT_STORAGE_KEY) {
        for (const legacyKey of LEGACY_MOBILE_TOUCH_LAYOUT_STORAGE_KEYS) {
          const candidate = this.storage.getItem(legacyKey);
          if (candidate) {
            rawStr = candidate;
            migratedFromLegacyKey = legacyKey;
            break;
          }
        }
      }
    } catch {
      return createInitialMobileLayoutState();
    }
    if (!rawStr) return createInitialMobileLayoutState();

    try {
      const parsed = JSON.parse(rawStr) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return createInitialMobileLayoutState();
      }
      const obj = parsed as Omit<
        Partial<PersistedMobileTouchLayoutState>,
        'schemaVersion' | 'version' | 'presets'
      > & {
        schemaVersion?: unknown;
        version?: unknown;
        presets?: unknown;
      };

      const hasSchemaVersion = typeof obj.schemaVersion === 'number';
      const hasVersion = typeof obj.version === 'number';
      const effectiveVersion = hasSchemaVersion ? obj.schemaVersion : obj.version;
      const isUpgradeFromV1 =
        migratedFromLegacyKey === 'simmaster.touchLayouts.v1' || effectiveVersion === 1;

      if (isUpgradeFromV1) {
        if (effectiveVersion !== 1 && effectiveVersion !== MOBILE_TOUCH_LAYOUT_SCHEMA_VERSION) {
          return createInitialMobileLayoutState();
        }
      } else {
        // Strict schema version verification: mismatched/missing versions safely recover defaults
        if (effectiveVersion !== MOBILE_TOUCH_LAYOUT_SCHEMA_VERSION) {
          return createInitialMobileLayoutState();
        }
        if (
          hasSchemaVersion &&
          hasVersion &&
          obj.schemaVersion !== obj.version
        ) {
          return createInitialMobileLayoutState();
        }
      }

      if (!Array.isArray(obj.presets) || obj.presets.length === 0) {
        return createInitialMobileLayoutState();
      }

      const builtins = createBuiltinMobilePresets();
      const builtinMap = new Map(builtins.map((b) => [b.id, b]));
      const fallbackWidgets = builtins[0].widgets;

      const mapLegacyPresetId = (rawId: string): string => {
        if (!isUpgradeFromV1) return rawId;
        if (rawId === 'default-landscape') return BUILTIN_CLASSIC_PRESET_ID;
        if (rawId === 'claw-four-finger') return BUILTIN_FOUR_FINGER_PRESET_ID;
        return rawId;
      };

      const parsedById = new Map<string, MobileTouchLayoutPreset>();
      const customPresets: MobileTouchLayoutPreset[] = [];

      for (const item of obj.presets) {
        const rawCandidateId =
          item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string'
            ? (item as { id: string }).id.trim()
            : '';
        const mappedId = mapLegacyPresetId(rawCandidateId);
        const remappedItem =
          item && typeof item === 'object' && mappedId !== rawCandidateId
            ? { ...(item as unknown as Record<string, unknown>), id: mappedId }
            : item;
        const refWidgets = builtinMap.get(mappedId)?.widgets ?? fallbackWidgets;
        const normalized = normalizeStoredPreset(remappedItem, refWidgets);
        if (!normalized || parsedById.has(normalized.id)) continue;
        parsedById.set(normalized.id, normalized);
        if (!builtinMap.has(normalized.id)) {
          customPresets.push(normalized);
        }
      }

      // Guarantee all 3 built-in presets always exist in canonical order
      const finalPresets: MobileTouchLayoutPreset[] = builtins.map((builtin) => {
        const stored = parsedById.get(builtin.id);
        return stored ? { ...stored, name: builtin.name } : builtin;
      });
      finalPresets.push(...customPresets);

      const validIds = new Set(finalPresets.map((p) => p.id));
      const rawActiveId =
        typeof obj.activePresetId === 'string' ? mapLegacyPresetId(obj.activePresetId) : '';
      const activePresetId = validIds.has(rawActiveId)
        ? rawActiveId
        : BUILTIN_CLASSIC_PRESET_ID;

      const loaded: PersistedMobileTouchLayoutState = {
        schemaVersion: MOBILE_TOUCH_LAYOUT_SCHEMA_VERSION,
        version: MOBILE_TOUCH_LAYOUT_VERSION,
        activePresetId,
        aimSensitivity: clampAimSensitivity(
          typeof obj.aimSensitivity === 'number' ? obj.aimSensitivity : AIM_SENSITIVITY_DEFAULT,
        ),
        stickDeadzone: clampStickDeadzone(
          typeof obj.stickDeadzone === 'number' ? obj.stickDeadzone : STICK_DEADZONE_DEFAULT,
        ),
        snapToGrid: typeof obj.snapToGrid === 'boolean' ? obj.snapToGrid : true,
        presets: finalPresets,
      };

      // Silent 1-time migration from legacy keys or v1 schema into unified `simmaster.touchLayout`
      // and cleanup of any stale duplicate legacy keys.
      if (migratedFromLegacyKey || isUpgradeFromV1) {
        try {
          this.storage.setItem(this.storageKey, JSON.stringify(loaded));
          if (this.storageKey === MOBILE_TOUCH_LAYOUT_STORAGE_KEY) {
            for (const legacyKey of LEGACY_MOBILE_TOUCH_LAYOUT_STORAGE_KEYS) {
              this.storage.removeItem?.(legacyKey);
            }
          }
        } catch {
          // Ignore storage write errors during silent migration
        }
      } else if (this.storageKey === MOBILE_TOUCH_LAYOUT_STORAGE_KEY) {
        try {
          for (const legacyKey of LEGACY_MOBILE_TOUCH_LAYOUT_STORAGE_KEYS) {
            if (this.storage.getItem(legacyKey) !== null) {
              this.storage.removeItem?.(legacyKey);
            }
          }
        } catch {
          // Ignore legacy key cleanup errors
        }
      }

      return loaded;
    } catch {
      // Corrupt JSON or malformed data safely recovers factory defaults
      return createInitialMobileLayoutState();
    }
  }

  private setState(next: PersistedMobileTouchLayoutState): void {
    this.state = next;
    this.saveToStorage();
    this.notify();
  }

  private saveToStorage(): void {
    if (!this.storage) return;
    try {
      this.storage.setItem(this.storageKey, JSON.stringify(this.state));
    } catch {
      // Ignore storage quota / sandbox write errors
    }
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

export const mobileTouchLayoutStore = new MobileTouchLayoutStore();

export function useMobileTouchLayout(store: MobileTouchLayoutStore = mobileTouchLayoutStore) {
  const state = useSyncExternalStore(
    store.subscribe,
    () => store.getState(),
    () => store.getState(),
  );
  const activePreset =
    state.presets.find((p) => p.id === state.activePresetId) ?? state.presets[0];

  return {
    state,
    activePreset,
    presets: state.presets,
    aimSensitivity: state.aimSensitivity,
    stickDeadzone: state.stickDeadzone,
    snapToGrid: state.snapToGrid,
    selectPreset: (id: string) => store.selectPreset(id),
    updateWidget: (
      id: MobileTouchControlId,
      patch: Partial<Omit<MobileTouchWidgetLayout, 'id'>>,
    ) => store.updateWidget(id, patch),
    setAimSensitivity: (value: number) => store.setAimSensitivity(value),
    setStickDeadzone: (value: number) => store.setStickDeadzone(value),
    setSnapToGrid: (enabled: boolean) => store.setSnapToGrid(enabled),
    createPreset: (name: string, copyFromActive?: boolean) =>
      store.createPreset(name, copyFromActive),
    deletePreset: (id: string) => store.deletePreset(id),
    resetActivePresetToDefault: () => store.resetActivePresetToDefault(),
    resetAllToDefault: () => store.resetAllToDefault(),
    isBuiltinPreset: (id: string) => store.isBuiltinPreset(id),
  };
}

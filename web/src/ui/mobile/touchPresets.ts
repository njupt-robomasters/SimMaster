import type { TouchControlId, TouchLayoutPreset, TouchWidgetLayout } from '@/contracts';
import {
  ALL_MOBILE_CONTROL_IDS,
  MOBILE_WIDGET_SPECS,
  clampMobileWidgetLayout,
  type MobileTouchControlId,
  type MobileTouchWidgetLayout,
} from './touchGeometry';

export const BUILTIN_CLASSIC_PRESET_ID = 'classic-two-finger';
export const BUILTIN_FOUR_FINGER_PRESET_ID = 'four-finger-pro';
export const BUILTIN_COMPACT_PRESET_ID = 'compact-small';

export const BUILTIN_MOBILE_PRESET_IDS: readonly string[] = [
  BUILTIN_CLASSIC_PRESET_ID,
  BUILTIN_FOUR_FINGER_PRESET_ID,
  BUILTIN_COMPACT_PRESET_ID,
];

export interface MobileTouchLayoutPreset {
  id: string;
  name: string;
  widgets: Record<MobileTouchControlId, MobileTouchWidgetLayout>;
}

function mobileWidget(
  id: MobileTouchControlId,
  xPct: number,
  yPct: number,
  scale: number,
  opacity: number,
): MobileTouchWidgetLayout {
  return clampMobileWidgetLayout({
    id,
    label: MOBILE_WIDGET_SPECS[id].defaultLabel,
    xPct,
    yPct,
    scale,
    opacity,
    visible: true,
  });
}

/**
 * Preset 1: 经典双指 (Classic Two-Thumb)
 * Keeps top scoreboard (y < 0.20) & bottom-left HP bar cleanly unobstructed across phones & tablets.
 */
export function buildClassicTwoFingerWidgets(): Record<MobileTouchControlId, MobileTouchWidgetLayout> {
  return {
    'move-stick': mobileWidget('move-stick', 0.13, 0.52, 1.0, 0.84),
    'aim-pad': mobileWidget('aim-pad', 0.72, 0.51, 1.0, 0.44),
    'btn-fire': mobileWidget('btn-fire', 0.89, 0.66, 1.05, 0.92),
    'btn-autoaim': mobileWidget('btn-autoaim', 0.89, 0.44, 0.96, 0.88),
    'btn-spin': mobileWidget('btn-spin', 0.68, 0.78, 0.94, 0.88),
    'btn-jump': mobileWidget('btn-jump', 0.78, 0.78, 0.96, 0.88),
    'btn-fold': mobileWidget('btn-fold', 0.58, 0.78, 0.90, 0.85),
    'btn-stance': mobileWidget('btn-stance', 0.45, 0.78, 0.94, 0.88),
    'btn-cap': mobileWidget('btn-cap', 0.26, 0.57, 0.92, 0.86),
    'btn-rune': mobileWidget('btn-rune', 0.23, 0.27, 0.92, 0.86),
    'btn-supply': mobileWidget('btn-supply', 0.07, 0.27, 0.90, 0.84),
    'btn-remote': mobileWidget('btn-remote', 0.15, 0.27, 0.90, 0.84),
    'btn-camera': mobileWidget('btn-camera', 0.90, 0.25, 0.90, 0.84),
  };
}

/**
 * Preset 2: 四指进阶 (Four-Finger Competitive Claw)
 * Upper-left fire & cap for left index, upper-right autoaim/spin/rune for right index,
 * leaving both thumbs exclusively dedicated to fluid movement and continuous aim tracking.
 */
export function buildFourFingerProWidgets(): Record<MobileTouchControlId, MobileTouchWidgetLayout> {
  return {
    'move-stick': mobileWidget('move-stick', 0.14, 0.55, 0.96, 0.84),
    'aim-pad': mobileWidget('aim-pad', 0.72, 0.53, 1.04, 0.42),
    'btn-fire': mobileWidget('btn-fire', 0.11, 0.27, 1.05, 0.92),
    'btn-autoaim': mobileWidget('btn-autoaim', 0.89, 0.27, 1.0, 0.92),
    'btn-spin': mobileWidget('btn-spin', 0.79, 0.27, 0.92, 0.88),
    'btn-jump': mobileWidget('btn-jump', 0.89, 0.56, 0.98, 0.90),
    'btn-fold': mobileWidget('btn-fold', 0.76, 0.78, 0.88, 0.86),
    'btn-stance': mobileWidget('btn-stance', 0.54, 0.78, 0.92, 0.88),
    'btn-cap': mobileWidget('btn-cap', 0.22, 0.27, 0.92, 0.88),
    'btn-rune': mobileWidget('btn-rune', 0.69, 0.27, 0.90, 0.86),
    'btn-supply': mobileWidget('btn-supply', 0.33, 0.78, 0.88, 0.84),
    'btn-remote': mobileWidget('btn-remote', 0.41, 0.78, 0.88, 0.84),
    'btn-camera': mobileWidget('btn-camera', 0.67, 0.78, 0.86, 0.82),
  };
}

/**
 * Preset 3: 小屏紧凑 (Compact Small-Screen)
 * Tightened scale and peripheral margins optimized for 740x360 / 844x390 screens
 * to maximize center combat sightline and keep HUD bars crystal clear.
 */
export function buildCompactSmallWidgets(): Record<MobileTouchControlId, MobileTouchWidgetLayout> {
  return {
    'move-stick': mobileWidget('move-stick', 0.12, 0.52, 0.86, 0.82),
    'aim-pad': mobileWidget('aim-pad', 0.70, 0.50, 0.90, 0.40),
    'btn-fire': mobileWidget('btn-fire', 0.90, 0.64, 0.94, 0.92),
    'btn-autoaim': mobileWidget('btn-autoaim', 0.90, 0.43, 0.84, 0.88),
    'btn-spin': mobileWidget('btn-spin', 0.69, 0.77, 0.84, 0.86),
    'btn-jump': mobileWidget('btn-jump', 0.79, 0.77, 0.86, 0.88),
    'btn-fold': mobileWidget('btn-fold', 0.59, 0.77, 0.80, 0.84),
    'btn-stance': mobileWidget('btn-stance', 0.46, 0.77, 0.84, 0.86),
    'btn-cap': mobileWidget('btn-cap', 0.24, 0.56, 0.82, 0.84),
    'btn-rune': mobileWidget('btn-rune', 0.22, 0.26, 0.82, 0.84),
    'btn-supply': mobileWidget('btn-supply', 0.07, 0.26, 0.82, 0.82),
    'btn-remote': mobileWidget('btn-remote', 0.145, 0.26, 0.82, 0.82),
    'btn-camera': mobileWidget('btn-camera', 0.91, 0.24, 0.80, 0.82),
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

// The original layout API has distinct dimensions, labels, preset IDs and scale bounds.
export const ALL_TOUCH_CONTROL_IDS: readonly TouchControlId[] = [
  'move-stick',
  'aim-pad',
  'btn-fire',
  'btn-autoaim',
  'btn-spin',
  'btn-jump',
  'btn-fold',
  'btn-cap',
  'btn-supply',
  'btn-rune',
  'btn-camera',
];

export const TOUCH_WIDGET_BASE_SIZES: Readonly<
  Record<TouchControlId, { width: number; height: number; shape: 'stick' | 'pad' | 'button' }>
> = {
  'move-stick': { width: 136, height: 136, shape: 'stick' },
  'aim-pad': { width: 156, height: 156, shape: 'pad' },
  'btn-fire': { width: 78, height: 78, shape: 'button' },
  'btn-autoaim': { width: 60, height: 60, shape: 'button' },
  'btn-spin': { width: 58, height: 58, shape: 'button' },
  'btn-jump': { width: 58, height: 58, shape: 'button' },
  'btn-fold': { width: 54, height: 54, shape: 'button' },
  'btn-cap': { width: 58, height: 58, shape: 'button' },
  'btn-supply': { width: 52, height: 52, shape: 'button' },
  'btn-rune': { width: 52, height: 52, shape: 'button' },
  'btn-camera': { width: 50, height: 50, shape: 'button' },
};

export const BUILTIN_DEFAULT_PRESET_ID = 'default-landscape';
export const BUILTIN_CLAW_PRESET_ID = 'claw-four-finger';

function legacyWidget(
  id: TouchControlId,
  label: string,
  xPct: number,
  yPct: number,
  scale: number,
  opacity: number,
): TouchWidgetLayout {
  return { id, label, xPct, yPct, scale, opacity, visible: true };
}

export function buildDefaultLandscapeWidgets(): Record<TouchControlId, TouchWidgetLayout> {
  return {
    'move-stick': legacyWidget('move-stick', '移动摇杆', 0.14, 0.72, 1.0, 0.82),
    'aim-pad': legacyWidget('aim-pad', '瞄准触控区', 0.76, 0.62, 1.0, 0.55),
    'btn-fire': legacyWidget('btn-fire', '开火', 0.89, 0.74, 1.05, 0.9),
    'btn-autoaim': legacyWidget('btn-autoaim', '自瞄', 0.89, 0.53, 0.95, 0.85),
    'btn-spin': legacyWidget('btn-spin', '小陀螺', 0.71, 0.86, 0.95, 0.85),
    'btn-jump': legacyWidget('btn-jump', '跳跃', 0.81, 0.86, 0.95, 0.85),
    'btn-fold': legacyWidget('btn-fold', '折叠', 0.62, 0.86, 0.9, 0.82),
    'btn-cap': legacyWidget('btn-cap', '超电', 0.27, 0.85, 0.95, 0.85),
    'btn-supply': legacyWidget('btn-supply', '补给', 0.10, 0.42, 0.9, 0.8),
    'btn-rune': legacyWidget('btn-rune', '神符', 0.19, 0.44, 0.9, 0.8),
    'btn-camera': legacyWidget('btn-camera', '视角', 0.90, 0.34, 0.9, 0.82),
  };
}

export function buildFourFingerClawWidgets(): Record<TouchControlId, TouchWidgetLayout> {
  const base = buildDefaultLandscapeWidgets();
  return {
    ...base,
    'move-stick': { ...base['move-stick'], xPct: 0.15, yPct: 0.74, scale: 0.95 },
    'btn-fire': { ...base['btn-fire'], xPct: 0.14, yPct: 0.28, scale: 1.05, opacity: 0.92 },
    'btn-autoaim': { ...base['btn-autoaim'], xPct: 0.86, yPct: 0.28, scale: 1.0, opacity: 0.9 },
    'aim-pad': { ...base['aim-pad'], xPct: 0.80, yPct: 0.68, scale: 1.1, opacity: 0.5 },
    'btn-spin': { ...base['btn-spin'], xPct: 0.66, yPct: 0.86, scale: 0.95 },
    'btn-jump': { ...base['btn-jump'], xPct: 0.90, yPct: 0.54, scale: 0.95 },
    'btn-cap': { ...base['btn-cap'], xPct: 0.27, yPct: 0.78, scale: 0.95 },
    'btn-camera': { ...base['btn-camera'], xPct: 0.74, yPct: 0.24, scale: 0.85 },
  };
}

export function createDefaultPresets(): TouchLayoutPreset[] {
  return [
    {
      id: BUILTIN_DEFAULT_PRESET_ID,
      name: '默认横屏',
      widgets: buildDefaultLandscapeWidgets(),
    },
    {
      id: BUILTIN_CLAW_PRESET_ID,
      name: '四指爪式',
      widgets: buildFourFingerClawWidgets(),
    },
  ];
}

export function clonePreset(preset: TouchLayoutPreset, newId?: string, newName?: string): TouchLayoutPreset {
  const widgets = {} as Record<TouchControlId, TouchWidgetLayout>;
  for (const id of ALL_TOUCH_CONTROL_IDS) {
    widgets[id] = { ...preset.widgets[id] };
  }
  return {
    id: newId ?? preset.id,
    name: newName ?? preset.name,
    widgets,
  };
}

export function clampWidgetLayout(widget: TouchWidgetLayout): TouchWidgetLayout {
  const clamp = (v: number, lo: number, hi: number, fallback: number) =>
    Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : fallback;
  return {
    id: widget.id,
    label: String(widget.label || widget.id),
    xPct: clamp(widget.xPct, 0.04, 0.96, 0.5),
    yPct: clamp(widget.yPct, 0.06, 0.94, 0.5),
    scale: clamp(widget.scale, 0.5, 2.0, 1.0),
    opacity: clamp(widget.opacity, 0.15, 1.0, 0.85),
    visible: Boolean(widget.visible),
  };
}

export function mapLegacyPresetId(id: string): string {
  if (id === BUILTIN_DEFAULT_PRESET_ID) return BUILTIN_CLASSIC_PRESET_ID;
  if (id === BUILTIN_CLAW_PRESET_ID) return BUILTIN_FOUR_FINGER_PRESET_ID;
  return id;
}

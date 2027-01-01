import { AIM_SENSITIVITY_DEFAULT, STICK_DEADZONE_DEFAULT } from './touchGeometry';

export const HANDHELD_CONTROLS = [
  'aim-pad', 'move-stick', 'btn-fire', 'btn-fire-left', 'btn-spin', 'btn-cap',
  'btn-jump', 'btn-fold', 'btn-stance', 'btn-camera', 'btn-autoaim', 'btn-rune',
] as const;

export type HandheldControlId = typeof HANDHELD_CONTROLS[number];
export type HandheldPresetId = 'two' | 'three';

export interface HandheldAdjustment {
  xPct?: number;
  yPct?: number;
  scale?: number;
  opacity?: number;
  visible?: boolean;
}

export interface HandheldPreset {
  id: HandheldPresetId;
  widgets: Partial<Record<HandheldControlId, HandheldAdjustment>>;
  aimSensitivity: number;
  stickDeadzone: number;
}

export interface StageSize {
  width: number;
  height: number;
}

export interface HandheldBox extends StageSize {
  left: number;
  top: number;
}

export interface HandheldWidget extends HandheldBox {
  id: HandheldControlId;
  opacity: number;
  visible: boolean;
}

export function defaultHandheldPreset(id: HandheldPresetId): HandheldPreset {
  return { id, widgets: {}, aimSensitivity: AIM_SENSITIVITY_DEFAULT, stickDeadzone: STICK_DEADZONE_DEFAULT };
}

export const HANDHELD_MIN_HIT = 44;
const SIDE = 8;
const TOP = 56;
const GAP = 5;
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));

/** Anchor to the safe edges, leaving room for the toolbar, actions and vitals. Units are CSS pixels. */
function anchors({ width: w, height: h }: StageSize, preset: HandheldPresetId) {
  const unit = clamp(Math.min(w / 795, (h - TOP) / 326), 0.74, 1.12);
  const three = preset === 'three';
  const round = (x: number, y: number, size: number) => ({ x, y, width: size * unit, height: size * unit });
  const aimStart = w * (three ? 0.40 : 0.43);
  const aimEnd = w - (three ? 192 : 211) * unit;
  const aimBottom = h - 50;
  return {
    'aim-pad': { x: (aimStart + aimEnd) / 2, y: (64 + aimBottom) / 2, width: aimEnd - aimStart, height: aimBottom - 64 },
    'move-stick': round(97 * unit, h - 92 * unit, 140),
    'btn-fire-left': three ? round(123 * unit, TOP + 46 * unit, 82) : round(53 * unit, h - 218 * unit, 66),
    'btn-spin': round((three ? 67 : 139) * unit, h - 215 * unit, 57),
    'btn-cap': round(209 * unit, h - 71 * unit, 56),
    'btn-stance': round(211 * unit, h - 149 * unit, 54),
    'btn-rune': round(219 * unit, TOP + 39 * unit, 56),
    'btn-camera': round(w - 43 * unit, TOP + 36 * unit, 51),
    'btn-jump': round(w - 46 * unit, h - 175 * unit, 59),
    'btn-fold': round(w - 119 * unit, h - 175 * unit, 56),
    'btn-autoaim': round(w - (three ? 151 : 173) * unit, h - 60 * unit, 56),
    'btn-fire': three ? round(w - 66 * unit, h - 80 * unit, 80) : round(w - 84 * unit, h - 86 * unit, 86),
  };
}

function intersects(box: HandheldBox, other: HandheldBox): boolean {
  return box.left < other.left + other.width + GAP && other.left < box.left + box.width + GAP &&
    box.top < other.top + other.height + GAP && other.top < box.top + box.height + GAP;
}

function thumbBox(box: HandheldBox): HandheldBox {
  return {
    left: box.left + (box.width - HANDHELD_MIN_HIT) / 2,
    top: box.top + (box.height - HANDHELD_MIN_HIT) / 2,
    width: HANDHELD_MIN_HIT,
    height: HANDHELD_MIN_HIT,
  };
}

/** A drag into another button slides to its nearest free edge. This also keeps saved edits usable after a resize. */
function place(wanted: HandheldBox, stage: StageSize, occupied: HandheldBox[]): HandheldBox {
  const { width, height } = wanted;
  const maxX = stage.width - width - SIDE;
  const maxY = stage.height - height - SIDE;
  const box = { width, height, left: clamp(wanted.left, SIDE, maxX), top: clamp(wanted.top, TOP, maxY) };
  if (!occupied.some((other) => intersects(box, other))) return box;

  const xs = [box.left, SIDE, maxX];
  const ys = [box.top, TOP, maxY];
  for (const other of occupied) {
    xs.push(other.left - width - GAP, other.left + other.width + GAP);
    ys.push(other.top - height - GAP, other.top + other.height + GAP);
  }
  let best: HandheldBox | undefined;
  let distance = Infinity;
  for (const left of xs) {
    if (left < SIDE || left > maxX) continue;
    for (const top of ys) {
      if (top < TOP || top > maxY) continue;
      const d = (left - box.left) ** 2 + (top - box.top) ** 2;
      if (d >= distance) continue;
      const candidate = { width, height, left, top };
      if (occupied.some((other) => intersects(candidate, other))) continue;
      distance = d;
      best = candidate;
    }
  }
  if (best) return best;
  // On a narrow phone keep a usable key even when all edited sizes cannot fit together.
  if (width === HANDHELD_MIN_HIT && height === HANDHELD_MIN_HIT) return box;
  return place(thumbBox(box), stage, occupied);
}

/** Opaque buttons win over the swipe area. Keep an unobstructed thumb-sized centre for acquiring it. */
function placeAim(wanted: HandheldBox, stage: StageSize, occupied: HandheldBox[]): HandheldBox {
  const bounded = place(wanted, stage, []);
  const focus = place(thumbBox(bounded), stage, occupied);
  const cx = focus.left + HANDHELD_MIN_HIT / 2;
  const cy = focus.top + HANDHELD_MIN_HIT / 2;
  const width = Math.min(wanted.width, 2 * (cx - SIDE), 2 * (stage.width - cx - SIDE));
  const height = Math.min(wanted.height, 2 * (cy - TOP), 2 * (stage.height - cy - SIDE));
  return { width, height, left: cx - width / 2, top: cy - height / 2 };
}

export function resolveHandheldLayout(preset: HandheldPreset, stage: StageSize): HandheldWidget[] {
  const { width: w, height: h } = stage;
  const defaults = anchors(stage, preset.id);
  const occupied: HandheldBox[] = [
    { left: 0, top: 0, width: 58, height: 102 },
    { left: Math.floor(w * 0.35), top: h - 42, width: Math.ceil(w * 0.30), height: 42 },
  ];
  const score = (id: HandheldControlId) => {
    const adjustment = preset.widgets[id];
    if (id === 'aim-pad') return 2;
    return adjustment?.xPct !== undefined || adjustment?.yPct !== undefined || adjustment?.scale !== undefined ? 1 : 0;
  };
  const result = new Map<HandheldControlId, HandheldWidget>();
  for (const id of [...HANDHELD_CONTROLS].sort((a, b) => score(a) - score(b))) {
    const anchor = defaults[id];
    const edit = preset.widgets[id];
    const scale = edit?.scale ?? 1;
    const width = clamp(Math.round(anchor.width * scale), HANDHELD_MIN_HIT, w - 2 * SIDE);
    const height = clamp(Math.round(anchor.height * scale), HANDHELD_MIN_HIT, h - TOP - SIDE);
    const cx = edit?.xPct === undefined ? anchor.x : edit.xPct * w;
    const cy = edit?.yPct === undefined ? anchor.y : edit.yPct * h;
    const wanted = { left: Math.round(cx - width / 2), top: Math.round(cy - height / 2), width, height };
    const box = id === 'aim-pad' ? placeAim(wanted, stage, occupied) : place(wanted, stage, occupied);
    occupied.push(box);
    result.set(id, { id, ...box, visible: edit?.visible ?? true, opacity: edit?.opacity ?? 0.9 });
  }
  // Paint the aiming surface first. The editor and live controls share identical hit boxes.
  return HANDHELD_CONTROLS.map((id) => result.get(id)!);
}

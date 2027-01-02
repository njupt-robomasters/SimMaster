import type { RobotControllerActionSpec } from '@/contracts';
import { AIM_SENSITIVITY_DEFAULT, STICK_DEADZONE_DEFAULT } from './touchGeometry';

export const HANDHELD_CONTROLS = [
  'aim-pad', 'move-stick', 'btn-fire', 'btn-spin', 'btn-camera',
] as const;

export type HandheldCoreControlId = typeof HANDHELD_CONTROLS[number];
export type HandheldActionControlId = `action:${string}`;
export type HandheldControlId = HandheldCoreControlId | HandheldActionControlId;
export type HandheldPresetId = 'two' | 'three';

export const ACTION_CONTROL_PREFIX = 'action:';
const CORE_CONTROL_SET = new Set<string>(HANDHELD_CONTROLS);
const ACTION_CONTROL_ID_RE = /^action:[A-Za-z][A-Za-z0-9_-]{0,47}$/;

export function toHandheldActionId(actionId: string): HandheldActionControlId {
  return `${ACTION_CONTROL_PREFIX}${actionId}`;
}

export function parseHandheldActionId(id: string): string | null {
  return id.startsWith(ACTION_CONTROL_PREFIX) && id.length > ACTION_CONTROL_PREFIX.length
    ? id.slice(ACTION_CONTROL_PREFIX.length)
    : null;
}

export function isValidHandheldControlId(id: string): id is HandheldControlId {
  return CORE_CONTROL_SET.has(id) || ACTION_CONTROL_ID_RE.test(id);
}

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
  action?: RobotControllerActionSpec;
}

export function defaultHandheldPreset(id: HandheldPresetId): HandheldPreset {
  return { id, widgets: {}, aimSensitivity: AIM_SENSITIVITY_DEFAULT, stickDeadzone: STICK_DEADZONE_DEFAULT };
}

export const HANDHELD_MIN_HIT = 44;
/** Short-edge cutoff matching `PhoneViewport.ts` (`phoneShortEdge = 540`). */
export const TABLET_STAGE_SHORT_EDGE_PX = 540;
const SIDE = 8;
const TOP = 56;
const GAP = 5;
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));

export function isTabletStage({ width, height }: StageSize): boolean {
  return Math.min(width, height) > TABLET_STAGE_SHORT_EDGE_PX;
}

interface AnchorRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Reserved HUD regions: phone uses direct P/O(I)/H/F strip + bottom vitals; tablet clears desktop scoreboard, HP bar & minimap. */
export function reservedHudRegions(stage: StageSize): HandheldBox[] {
  const { width: w, height: h } = stage;
  if (isTabletStage(stage)) {
    return [
      { left: Math.floor(w * 0.16), top: 0, width: Math.ceil(w * 0.68), height: Math.round(h * 0.18) },
      { left: 0, top: Math.round(h * 0.78), width: Math.round(w * 0.28), height: Math.ceil(h * 0.22) },
      { left: Math.round(w * 0.76), top: Math.round(h * 0.72), width: Math.ceil(w * 0.24), height: Math.ceil(h * 0.28) },
    ];
  }
  return [
    { left: 0, top: 0, width: 202, height: 102 },
    { left: Math.floor(w * 0.33), top: h - 60, width: Math.ceil(w * 0.34), height: 60 },
  ];
}

/** Anchor to safe edges for phone or tablet stages. Units are logical CSS pixels. */
function coreAnchors(stage: StageSize, preset: HandheldPresetId): Record<HandheldCoreControlId, AnchorRect> {
  const { width: w, height: h } = stage;
  const three = preset === 'three';

  if (isTabletStage(stage)) {
    const unit = clamp(Math.min(w / 1024, (h - TOP) / 680), 0.85, 1.2);
    const round = (x: number, y: number, size: number) => ({ x, y, width: size * unit, height: size * unit });
    const aimStart = Math.max(220, Math.round(w * 0.24));
    const aimEnd = Math.min(w - 200, Math.round(w * 0.76));
    const aimTop = Math.round(h * 0.20);
    const aimBottom = Math.round(h * 0.70);
    return {
      'aim-pad': {
        x: (aimStart + aimEnd) / 2,
        y: (aimTop + aimBottom) / 2,
        width: Math.max(HANDHELD_MIN_HIT, aimEnd - aimStart),
        height: Math.max(HANDHELD_MIN_HIT, aimBottom - aimTop),
      },
      'move-stick': round(108 * unit, Math.round(h * 0.58), 140),
      'btn-spin': three
        ? round(54 * unit, Math.round(h * 0.28), 56)
        : round(54 * unit, Math.round(h * 0.40), 56),
      'btn-camera': round(w - 44 * unit, TOP + 62 * unit, 52),
      'btn-fire': {
        x: w - 102 * unit,
        y: Math.round(h * 0.58),
        width: 158 * unit,
        height: 76 * unit,
      },
    };
  }

  const unit = clamp(Math.min(w / 795, (h - TOP) / 326), 0.74, 1.12);
  const round = (x: number, y: number, size: number) => ({ x, y, width: size * unit, height: size * unit });
  const aimStart = Math.max(212, 218 * unit);
  const aimEnd = w - Math.max(126, 168 * unit);
  const aimBottom = h - 66;
  return {
    'aim-pad': {
      x: (aimStart + aimEnd) / 2,
      y: (62 + aimBottom) / 2,
      width: Math.max(HANDHELD_MIN_HIT, aimEnd - aimStart),
      height: Math.max(HANDHELD_MIN_HIT, aimBottom - 62),
    },
    'move-stick': round(84 * unit, h - 80 * unit, 132),
    'btn-spin': three
      ? round(42 * unit, TOP + 74 * unit, 52)
      : round(42 * unit, h - 186 * unit, 52),
    'btn-camera': round(w - 36 * unit, TOP + 30 * unit, 48),
    'btn-fire': three
      ? { x: w - 82 * unit, y: h - 52 * unit, width: 144 * unit, height: 70 * unit }
      : { x: w - 84 * unit, y: h - 48 * unit, width: 148 * unit, height: 72 * unit },
  };
}

function actionAnchor(index: number, stage: StageSize, _preset: HandheldPresetId): AnchorRect {
  const { width: w, height: h } = stage;
  if (isTabletStage(stage)) {
    const unit = clamp(Math.min(w / 1024, (h - TOP) / 680), 0.85, 1.2);
    const size = 54 * unit;
    const slots: ReadonlyArray<readonly [number, number]> = [
      [w - 44 * unit, Math.round(h * 0.44)],
      [w - 112 * unit, Math.round(h * 0.44)],
      [w - 44 * unit, Math.round(h * 0.34)],
      [w - 112 * unit, Math.round(h * 0.34)],
      [Math.round(w * 0.36), Math.round(h * 0.84)],
      [Math.round(w * 0.45), Math.round(h * 0.84)],
      [Math.round(w * 0.54), Math.round(h * 0.84)],
      [Math.round(w * 0.63), Math.round(h * 0.84)],
    ];
    const slot = slots[index];
    if (slot) return { x: slot[0], y: slot[1], width: size, height: size };
    const extra = index - slots.length;
    return {
      x: w - (44 + (extra % 2) * 68) * unit,
      y: Math.round(h * 0.25) - Math.floor(extra / 2) * 60 * unit,
      width: size,
      height: size,
    };
  }

  const unit = clamp(Math.min(w / 795, (h - TOP) / 326), 0.74, 1.12);
  const size = 50 * unit;
  const slots: ReadonlyArray<readonly [number, number]> = [
    [w - 36 * unit, h - 134 * unit],
    [w - 98 * unit, h - 134 * unit],
    [w - 36 * unit, h - 194 * unit],
    [w - 98 * unit, h - 194 * unit],
    [176 * unit, h - 56 * unit],
    [176 * unit, h - 118 * unit],
    [106 * unit, h - 186 * unit],
    [w - 98 * unit, TOP + 30 * unit],
  ];
  const slot = slots[index];
  if (slot) return { x: slot[0], y: slot[1], width: size, height: size };
  const extra = index - slots.length;
  return {
    x: w - (36 + (extra % 2) * 62) * unit,
    y: h - (248 + Math.floor(extra / 2) * 56) * unit,
    width: size,
    height: size,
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

export function resolveHandheldLayout(
  preset: HandheldPreset,
  stage: StageSize,
  robotActions: readonly RobotControllerActionSpec[] = [],
): HandheldWidget[] {
  const { width: w, height: h } = stage;
  const defaults = coreAnchors(stage, preset.id);
  const anchorMap = new Map<HandheldControlId, AnchorRect>(
    HANDHELD_CONTROLS.map((id) => [id, defaults[id]]),
  );
  const actionMap = new Map<HandheldControlId, RobotControllerActionSpec>();
  const orderedIds: HandheldControlId[] = [...HANDHELD_CONTROLS];
  for (let i = 0; i < robotActions.length; i++) {
    const action = robotActions[i];
    const id = toHandheldActionId(action.id);
    if (anchorMap.has(id)) continue;
    anchorMap.set(id, actionAnchor(i, stage, preset.id));
    actionMap.set(id, action);
    orderedIds.push(id);
  }

  const occupied: HandheldBox[] = reservedHudRegions(stage);
  const score = (id: HandheldControlId) => {
    const adjustment = preset.widgets[id];
    if (id === 'aim-pad') return 2;
    return adjustment?.xPct !== undefined || adjustment?.yPct !== undefined || adjustment?.scale !== undefined ? 1 : 0;
  };
  const result = new Map<HandheldControlId, HandheldWidget>();
  for (const id of [...orderedIds].sort((a, b) => score(a) - score(b))) {
    const anchor = anchorMap.get(id)!;
    const edit = preset.widgets[id];
    const visible = edit?.visible ?? true;
    const scale = edit?.scale ?? 1;
    const width = clamp(Math.round(anchor.width * scale), HANDHELD_MIN_HIT, w - 2 * SIDE);
    const height = clamp(Math.round(anchor.height * scale), HANDHELD_MIN_HIT, h - TOP - SIDE);
    const cx = edit?.xPct === undefined ? anchor.x : edit.xPct * w;
    const cy = edit?.yPct === undefined ? anchor.y : edit.yPct * h;
    const wanted = { left: Math.round(cx - width / 2), top: Math.round(cy - height / 2), width, height };
    // Hidden widgets must never occupy collision space or shrink `aim-pad`.
    const box = !visible
      ? place(wanted, stage, [])
      : id === 'aim-pad'
        ? placeAim(wanted, stage, occupied)
        : place(wanted, stage, occupied);
    if (visible) occupied.push(box);
    const action = actionMap.get(id);
    result.set(id, {
      id,
      ...box,
      visible,
      opacity: edit?.opacity ?? 0.9,
      ...(action ? { action } : {}),
    });
  }
  // Paint the aiming surface first. The editor and live controls share identical hit boxes.
  return orderedIds.map((id) => result.get(id)!);
}

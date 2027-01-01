import type { Vt13ControlState } from '@/store/types';

export const SVG_WIDTH = 432;
export const SVG_HEIGHT = 288;
export const STICK_CENTERS = {
  left: { x: 120, y: 100, r: 39 },
  right: { x: 312, y: 100, r: 39 },
};
export const WHEEL_CENTER_X = 92;
const WHEEL_HALF_SPAN = 40;
export const MODE_X = { C: 184, N: 216, S: 248 };

export type Axis = keyof typeof STICK_CENTERS | 'wheel';

export function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function round2(v: number): number {
  const n = Number(v.toFixed(2));
  return Object.is(n, -0) ? 0 : n;
}

export function wheelValue(v: number): number {
  return round2(clamp(v, -1, 1));
}

export function centerAxis(axis: Axis): Partial<Vt13ControlState> {
  if (axis === 'wheel') return { wheel: 0 };
  return axis === 'left' ? { leftX: 0, leftY: 0 } : { rightX: 0, rightY: 0 };
}

/** SVG coordinates, with the sticks restricted to a unit disk and positive Y pointing up. */
export function axisAt(axis: Axis, x: number, y: number): Partial<Vt13ControlState> {
  if (axis === 'wheel') return { wheel: wheelValue((x - WHEEL_CENTER_X) / WHEEL_HALF_SPAN) };

  const center = STICK_CENTERS[axis];
  let dx = (x - center.x) / center.r;
  let dy = (y - center.y) / center.r;
  const mag = Math.hypot(dx, dy);
  if (mag > 1) {
    dx /= mag;
    dy /= mag;
  }
  return axis === 'left'
    ? { leftX: round2(dx), leftY: round2(-dy) }
    : { rightX: round2(dx), rightY: round2(-dy) };
}

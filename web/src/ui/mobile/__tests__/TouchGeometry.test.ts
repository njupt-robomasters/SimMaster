import { describe, expect, it } from 'vitest';
import type { RobotControllerActionSpec } from '@/contracts';
import {
  HANDHELD_CONTROLS,
  defaultHandheldPreset,
  isTabletStage,
  reservedHudRegions,
  resolveHandheldLayout,
  type HandheldBox,
} from '../handheldLayout';
import { WIDGET_SCALE_MAX, computeStickOutput } from '../touchGeometry';

function rectsOverlap(a: HandheldBox, b: HandheldBox): boolean {
  return a.left < b.left + b.width && a.left + a.width > b.left && a.top < b.top + b.height && a.top + a.height > b.top;
}

const SAMPLE_ACTIONS: readonly RobotControllerActionSpec[] = [
  { id: 'jump', label: '跳跃', kind: 'momentary', defaultKey: 'Space', mobileIcon: 'jump' },
  { id: 'leg_low', label: '低腿', kind: 'trigger', defaultKey: 'KeyZ', mobileIcon: 'leg-low', group: 'stance' },
  { id: 'leg_mid', label: '中腿', kind: 'trigger', defaultKey: 'KeyX', mobileIcon: 'leg-mid', group: 'stance' },
  { id: 'leg_high', label: '高腿', kind: 'trigger', defaultKey: 'KeyC', mobileIcon: 'leg-high', group: 'stance' },
];

describe('Unified Touch Geometry — Phone & Tablet Bounds, HUD Non-Overlap & Stick Math', () => {
  const RESOLUTIONS: ReadonlyArray<{ label: string; width: number; height: number; tablet: boolean }> = [
    { label: 'Compact Phone 740x360', width: 740, height: 360, tablet: false },
    { label: 'Phone Landscape 844x390', width: 844, height: 390, tablet: false },
    { label: 'Tablet 1024x768', width: 1024, height: 768, tablet: true },
    { label: 'Large Tablet 1180x820', width: 1180, height: 820, tablet: true },
  ];

  it('selects phone vs tablet anchor profiles strictly by short edge (>540px) and keeps all widgets separated & in-bounds', () => {
    for (const res of RESOLUTIONS) {
      expect(isTabletStage(res)).toBe(res.tablet);
      const reserved = reservedHudRegions(res);

      for (const presetId of ['two', 'three'] as const) {
        const widgets = resolveHandheldLayout(defaultHandheldPreset(presetId), res, SAMPLE_ACTIONS);
        expect(widgets.some((w) => (w.id as string) === 'btn-cap')).toBe(false);
        expect(widgets).toHaveLength(HANDHELD_CONTROLS.length + SAMPLE_ACTIONS.length);

        const placed: HandheldBox[] = [...reserved];
        for (const w of widgets) {
          expect(w.left, `${presetId} ${w.id} @ ${res.label}`).toBeGreaterThanOrEqual(8);
          expect(w.top, `${presetId} ${w.id} @ ${res.label}`).toBeGreaterThanOrEqual(52);
          expect(w.left + w.width, `${presetId} ${w.id} @ ${res.label}`).toBeLessThanOrEqual(res.width - 8);
          expect(w.top + w.height, `${presetId} ${w.id} @ ${res.label}`).toBeLessThanOrEqual(res.height - 8);
          for (const other of placed) {
            expect(rectsOverlap(w, other), `${presetId} ${w.id} overlaps @ ${res.label}`).toBe(false);
          }
          placed.push(w);
        }
      }
    }
  });

  it('never lets extreme corner + max-scale (1.5x) widgets escape bounds across phone and tablet stages', () => {
    const corners = [
      { xPct: 0.0, yPct: 0.0 },
      { xPct: 1.0, yPct: 0.0 },
      { xPct: 0.0, yPct: 1.0 },
      { xPct: 1.0, yPct: 1.0 },
    ];

    for (const corner of corners) {
      const preset = defaultHandheldPreset('two');
      preset.widgets['move-stick'] = { ...corner, scale: WIDGET_SCALE_MAX };
      preset.widgets['btn-fire'] = { ...corner, scale: WIDGET_SCALE_MAX };
      preset.widgets['aim-pad'] = { ...corner, scale: WIDGET_SCALE_MAX };

      for (const res of RESOLUTIONS) {
        const widgets = resolveHandheldLayout(preset, res, SAMPLE_ACTIONS);
        for (const w of widgets) {
          expect(w.left).toBeGreaterThanOrEqual(0);
          expect(w.top).toBeGreaterThanOrEqual(0);
          expect(w.left + w.width).toBeLessThanOrEqual(res.width);
          expect(w.top + w.height).toBeLessThanOrEqual(res.height);
        }
      }
    }
  });

  it('computes accurate stick deadzone, proportional rescaling, and smooth radius clamping', () => {
    const dead = computeStickOutput(3, -4, 50, 0.12);
    expect(dead.inDeadzone).toBe(true);
    expect(dead.vx).toBe(0);
    expect(dead.vy).toBe(0);
    expect(dead.magnitude).toBe(0);

    const mid = computeStickOutput(28, 0, 50, 0.12);
    expect(mid.inDeadzone).toBe(false);
    expect(mid.vx).toBeCloseTo((28 / 50 - 0.12) / (1 - 0.12), 5);
    expect(mid.vy).toBeCloseTo(0, 5);

    const clamped = computeStickOutput(300, -400, 50, 0.12);
    expect(Math.hypot(clamped.clampedDx, clamped.clampedDy)).toBeCloseTo(50, 4);
    expect(Math.hypot(clamped.vx, clamped.vy)).toBeCloseTo(1, 5);
    expect(clamped.vx).toBeCloseTo(0.6, 4);
    expect(clamped.vy).toBeCloseTo(0.8, 4);
  });
});

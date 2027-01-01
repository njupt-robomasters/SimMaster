import { describe, expect, it } from 'vitest';
import {
  ALL_MOBILE_CONTROL_IDS,
  WIDGET_SCALE_MAX,
  computeStickOutput,
  resolveWidgetViewportRect,
  type MobileTouchControlId,
} from '../touchGeometry';
import { MobileTouchLayoutStore } from '../MobileTouchLayoutConfig';
import { createMemoryStorage } from './touchFixtures';

function rectsOverlap(
  a: { left: number; top: number; right: number; bottom: number },
  b: { left: number; top: number; right: number; bottom: number },
): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

describe('Viewport Boundary Safety & HUD Non-Overlap Across Landscape Resolutions', () => {
  const RESOLUTIONS: ReadonlyArray<{ label: string; width: number; height: number }> = [
    { label: 'iPhone Landscape 844x390', width: 844, height: 390 },
    { label: 'Tablet Landscape 1024x768', width: 1024, height: 768 },
    { label: 'Compact Phone Landscape 740x360', width: 740, height: 360 },
  ];

  it('keeps EVERY widget strictly inside screen bounds for all 3 presets across 844x390, 1024x768, and 740x360 (including safe-area insets)', () => {
    const store = new MobileTouchLayoutStore(createMemoryStorage());

    for (const preset of store.getPresets()) {
      for (const res of RESOLUTIONS) {
        for (const id of ALL_MOBILE_CONTROL_IDS) {
          const rect = resolveWidgetViewportRect(preset.widgets[id], res.width, res.height);
          expect(rect.left, `${preset.id} ${id} @ ${res.label} left`).toBeGreaterThanOrEqual(0);
          expect(rect.top, `${preset.id} ${id} @ ${res.label} top`).toBeGreaterThanOrEqual(0);
          expect(rect.right, `${preset.id} ${id} @ ${res.label} right`).toBeLessThanOrEqual(
            res.width,
          );
          expect(rect.bottom, `${preset.id} ${id} @ ${res.label} bottom`).toBeLessThanOrEqual(
            res.height,
          );

          // Also verify with notched phone safe-area insets (e.g. iOS landscape)
          const safeInsets = { top: 8, right: 44, bottom: 21, left: 44 };
          const insetRect = resolveWidgetViewportRect(
            preset.widgets[id],
            res.width,
            res.height,
            safeInsets,
          );
          expect(insetRect.left).toBeGreaterThanOrEqual(safeInsets.left);
          expect(insetRect.right).toBeLessThanOrEqual(res.width - safeInsets.right);
          expect(insetRect.top).toBeGreaterThanOrEqual(safeInsets.top);
          expect(insetRect.bottom).toBeLessThanOrEqual(res.height - safeInsets.bottom);
        }
      }
    }
  });

  it('never lets extreme corner + max-scale (1.5x) widgets escape when moving from 1024x768 to 740x360', () => {
    const store = new MobileTouchLayoutStore(createMemoryStorage());
    const corners: Array<{ xPct: number; yPct: number }> = [
      { xPct: 0.0, yPct: 0.0 },
      { xPct: 1.0, yPct: 0.0 },
      { xPct: 0.0, yPct: 1.0 },
      { xPct: 1.0, yPct: 1.0 },
    ];

    for (const corner of corners) {
      store.updateWidget('move-stick', { ...corner, scale: WIDGET_SCALE_MAX });
      store.updateWidget('btn-fire', { ...corner, scale: WIDGET_SCALE_MAX });
      store.updateWidget('aim-pad', { ...corner, scale: WIDGET_SCALE_MAX });

      for (const res of RESOLUTIONS) {
        for (const id of ['move-stick', 'btn-fire', 'aim-pad'] as const) {
          const rect = resolveWidgetViewportRect(
            store.getActivePreset().widgets[id],
            res.width,
            res.height,
          );
          expect(rect.left).toBeGreaterThanOrEqual(0);
          expect(rect.top).toBeGreaterThanOrEqual(0);
          expect(rect.right).toBeLessThanOrEqual(res.width);
          expect(rect.bottom).toBeLessThanOrEqual(res.height);
        }
      }
    }
  });

  it('avoids overlapping Top Scoreboard, Bottom-Left HP Bar, and pairwise action buttons on all built-in presets', () => {
    const store = new MobileTouchLayoutStore(createMemoryStorage());
    const nonPadButtons = ALL_MOBILE_CONTROL_IDS.filter((id) => id !== 'aim-pad');

    for (const preset of store.getPresets()) {
      for (const res of RESOLUTIONS) {
        const topScoreboardZone = {
          left: res.width * 0.28,
          right: res.width * 0.72,
          top: 0,
          bottom: res.height * 0.16,
        };
        const bottomLeftHpZone = {
          left: 0,
          right: res.width * 0.25,
          top: res.height * 0.74,
          bottom: res.height * 0.92,
        };

        const rects = new Map<MobileTouchControlId, ReturnType<typeof resolveWidgetViewportRect>>();
        for (const id of ALL_MOBILE_CONTROL_IDS) {
          const r = resolveWidgetViewportRect(preset.widgets[id], res.width, res.height);
          rects.set(id, r);
          expect(
            rectsOverlap(r, topScoreboardZone),
            `${preset.id} ${id} @ ${res.label} must not overlap Top Scoreboard`,
          ).toBe(false);
          expect(
            rectsOverlap(r, bottomLeftHpZone),
            `${preset.id} ${id} @ ${res.label} must not overlap Bottom-Left HP Bar`,
          ).toBe(false);
        }

        // Pairwise non-overlap among all non-pad controls
        for (let i = 0; i < nonPadButtons.length; i += 1) {
          for (let j = i + 1; j < nonPadButtons.length; j += 1) {
            const aId = nonPadButtons[i];
            const bId = nonPadButtons[j];
            expect(
              rectsOverlap(rects.get(aId)!, rects.get(bId)!),
              `${preset.id}: ${aId} & ${bId} overlap @ ${res.label}`,
            ).toBe(false);
          }
        }
      }
    }
  });

  it('computes accurate stick deadzone, proportional rescaling, and smooth radius clamping', () => {
    // Inside 12% deadzone -> exact 0 output
    const dead = computeStickOutput(3, -4, 50, 0.12);
    expect(dead.inDeadzone).toBe(true);
    expect(dead.vx).toBe(0);
    expect(dead.vy).toBe(0);
    expect(dead.magnitude).toBe(0);

    // Mid deflection -> smooth proportional vx/vy
    const mid = computeStickOutput(28, 0, 50, 0.12);
    expect(mid.inDeadzone).toBe(false);
    expect(mid.vx).toBeCloseTo((28 / 50 - 0.12) / (1 - 0.12), 5);
    expect(mid.vy).toBeCloseTo(0, 5);

    // Extreme over-drag past max radius -> smoothly clamped to unit circle
    const clamped = computeStickOutput(300, -400, 50, 0.12);
    expect(Math.hypot(clamped.clampedDx, clamped.clampedDy)).toBeCloseTo(50, 4);
    expect(Math.hypot(clamped.vx, clamped.vy)).toBeCloseTo(1, 5);
    expect(clamped.vx).toBeCloseTo(0.6, 4);
    expect(clamped.vy).toBeCloseTo(0.8, 4);
  });
});

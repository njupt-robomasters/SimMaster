import { describe, expect, it } from 'vitest';
import {
  HANDHELD_CONTROLS, defaultHandheldPreset, resolveHandheldLayout,
  type HandheldBox, type StageSize,
} from '../handheldLayout';
import { HANDHELD_LAYOUT_KEY, HandheldLayoutStore, activeHandheldPreset } from '../handheldLayoutStore';
import { TOUCH_LAYOUT_STORAGE_KEY } from '../touchLayoutStorage';
import { createMemoryStorage } from './touchFixtures';

const viewports = [
  [844, 390], [915, 412], [667, 375], [740, 360], [568, 320], [960, 540],
  [844 - 2 * 47, 390 - 21], [915 - 2 * 56, 412 - 21], [915 - 36 - 18, 412 - 12],
];
const sizeOf = ([width, height]: number[]): StageSize => ({ width, height });

function intersects(a: HandheldBox, b: HandheldBox) {
  return a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height;
}

describe.each(['two', 'three'] as const)('%s-finger safe-area layout', (id) => {
  it.each(viewports)('keeps all widgets separated inside %dx%d including reserved HUD regions', (width, height) => {
    const preset = defaultHandheldPreset(id);
    const widgets = resolveHandheldLayout(preset, { width, height });
    expect(widgets).toHaveLength(HANDHELD_CONTROLS.length);
    const occupied: (HandheldBox & { id: string })[] = [
      { id: 'actions', top: 56, left: 8, width: 50, height: 46 },
      { id: 'vitals', top: height - 40, left: width * 0.35, width: width * 0.30, height: 40 },
    ];
    for (const widget of widgets) {
      expect(Math.min(widget.width, widget.height), widget.id).toBeGreaterThanOrEqual(44);
      expect(widget.left).toBeGreaterThanOrEqual(8);
      expect(widget.top).toBeGreaterThanOrEqual(52);
      expect(widget.left + widget.width).toBeLessThanOrEqual(width - 8);
      expect(widget.top + widget.height).toBeLessThanOrEqual(height - 8);
      for (const other of occupied) {
        expect(intersects(widget, other), widget.id + ' vs. ' + other.id).toBe(false);
      }
      occupied.push(widget);
    }
    const aim = widgets.find((widget) => widget.id === 'aim-pad')!;
    expect(aim.width).toBeGreaterThan(140);
    expect(aim.height).toBeGreaterThan(160);
    expect(aim.left + aim.width / 2).toBeGreaterThan(width / 2);
  });

  it('keeps a dragged, enlarged trigger off the opposite one after switching phone sizes', () => {
    const preset = defaultHandheldPreset(id);
    preset.widgets['btn-fire'] = { xPct: 0.02, yPct: 0.15, scale: 1.5 };
    preset.widgets['btn-fire-left'] = { xPct: 0.02, yPct: 0.15, scale: 1.5 };
    for (const viewport of viewports.map(sizeOf)) {
      const keys = resolveHandheldLayout(preset, viewport).filter(({ id }) => id !== 'aim-pad');
      for (const key of keys) {
        for (const other of keys) {
          if (key !== other) expect(intersects(key, other), key.id + ' vs. ' + other.id).toBe(false);
        }
      }
    }
  });

  it('retains a free thumb-sized centre even if the swipe area is enlarged over other controls', () => {
    const preset = defaultHandheldPreset(id);
    for (const viewport of viewports.map(sizeOf)) {
      for (const [xPct, yPct] of [[0, 0], [1, 0], [0, 1], [1, 1], [0.7, 0.4]]) {
        preset.widgets['aim-pad'] = { xPct, yPct, scale: 1.5 };
        const [pad, ...buttons] = resolveHandheldLayout(preset, viewport);
        expect(pad.id).toBe('aim-pad');
        const focus = { left: pad.left + pad.width / 2 - 22, top: pad.top + pad.height / 2 - 22, width: 44, height: 44 };
        expect(Math.min(pad.width, pad.height)).toBeGreaterThanOrEqual(44);
        expect(buttons.some((button) => intersects(focus, button))).toBe(false);
      }
    }
  });

  it('keeps controls reachable when oversized custom keys compete for the same space on a small screen', () => {
    const preset = defaultHandheldPreset(id);
    for (const key of HANDHELD_CONTROLS) preset.widgets[key] = { xPct: 0.5, yPct: 0.5, scale: 1.5 };
    for (const width of [568, 640]) {
      const [, ...buttons] = resolveHandheldLayout(preset, { width, height: 320 });
      for (const button of buttons) {
        expect(button.width).toBeGreaterThanOrEqual(44);
        expect(buttons.some((other) => other !== button && intersects(button, other))).toBe(false);
      }
    }
  });
});

it('moves the auxiliary trigger above the movement hand in the three-finger preset', () => {
  const trigger = (id: 'two' | 'three') =>
    resolveHandheldLayout(defaultHandheldPreset(id), { width: 844, height: 390 }).find((w) => w.id === 'btn-fire-left')!;
  expect(trigger('three').top).toBeLessThan(trigger('two').top);
  expect(trigger('three').width).toBeGreaterThan(trigger('two').width);
});

it('sanitizes only phone adjustments and preserves the separate tablet key exactly', () => {
  const storage = createMemoryStorage();
  storage.setItem(TOUCH_LAYOUT_STORAGE_KEY, 'existing-tablet');
  storage.setItem(HANDHELD_LAYOUT_KEY, JSON.stringify({
    version: 1, activePresetId: 'three',
    presets: [{ id: 'three', stickDeadzone: 9, aimSensitivity: 0, widgets: {
      'btn-fire-left': { scale: -8, opacity: 7, xPct: 'oops', yPct: -10, visible: false },
      'btn-supply': { visible: true },
    } }],
  }));
  const store = new HandheldLayoutStore(storage);
  const three = activeHandheldPreset(store.getState());
  expect(three).toMatchObject({ id: 'three', stickDeadzone: 0.3, aimSensitivity: 0.35 });
  expect(three.widgets['btn-fire-left']).toMatchObject({ scale: 0.7, opacity: 1, xPct: undefined, yPct: 0, visible: false });
  expect(Object.keys(three.widgets)).toEqual(['btn-fire-left']);
  expect(store.getState().presets[0]).toEqual(defaultHandheldPreset('two'));
  store.save(store.getState());
  expect(new HandheldLayoutStore(storage).getState()).toEqual(store.getState());
  expect(storage.getItem(TOUCH_LAYOUT_STORAGE_KEY)).toBe('existing-tablet');
  storage.setItem(HANDHELD_LAYOUT_KEY, '{');
  expect(activeHandheldPreset(new HandheldLayoutStore(storage).getState())).toEqual(defaultHandheldPreset('two'));
});

it('keeps the session configuration usable with unavailable persistent storage', () => {
  const storage = { getItem: () => { throw Error('blocked'); }, setItem: () => { throw Error('blocked'); } };
  const store = new HandheldLayoutStore(storage);
  store.save({ ...store.getState(), activePresetId: 'three' });
  expect(activeHandheldPreset(store.getState()).id).toBe('three');
});

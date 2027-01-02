import { describe, expect, it } from 'vitest';
import type { RobotControllerActionSpec } from '@/contracts';
import {
  HANDHELD_CONTROLS, defaultHandheldPreset, reservedHudRegions, resolveHandheldLayout,
  toHandheldActionId, type HandheldBox, type StageSize,
} from '../handheldLayout';
import { HANDHELD_LAYOUT_KEY, HandheldLayoutStore, activeHandheldPreset } from '../handheldLayoutStore';
import { createMemoryStorage } from './touchFixtures';

const viewports = [
  [844, 390], [915, 412], [667, 375], [740, 360], [568, 320], [960, 540],
  [844 - 2 * 47, 390 - 21], [915 - 2 * 56, 412 - 21], [915 - 36 - 18, 412 - 12],
];
const sizeOf = ([width, height]: number[]): StageSize => ({ width, height });

const FOUR_ACTIONS: readonly RobotControllerActionSpec[] = [
  { id: 'jump', label: { 'zh-CN': '跳跃', 'en-US': 'Jump' }, kind: 'momentary', defaultKey: 'Space', mobileIcon: 'jump' },
  { id: 'leg_low', label: { 'zh-CN': '低腿', 'en-US': 'Low' }, kind: 'trigger', defaultKey: 'KeyZ', mobileIcon: 'leg-low', group: 'stance' },
  { id: 'leg_mid', label: { 'zh-CN': '中腿', 'en-US': 'Mid' }, kind: 'trigger', defaultKey: 'KeyX', mobileIcon: 'leg-mid', group: 'stance', initialActive: true },
  { id: 'leg_high', label: { 'zh-CN': '高腿', 'en-US': 'High' }, kind: 'trigger', defaultKey: 'KeyC', mobileIcon: 'leg-high', group: 'stance' },
];

const EIGHT_ACTIONS: readonly RobotControllerActionSpec[] = [
  ...FOUR_ACTIONS,
  { id: 'fold', label: { 'zh-CN': '折叠', 'en-US': 'Fold' }, activeLabel: { 'zh-CN': '展开', 'en-US': 'Unfold' }, kind: 'toggle', defaultKey: 'KeyR', mobileIcon: 'fold' },
  { id: 'boost', label: '冲刺', kind: 'momentary', defaultKey: 'KeyV', mobileIcon: 'boost' },
  { id: 'shield', label: '护盾', kind: 'toggle', defaultKey: 'KeyB', mobileIcon: 'shield' },
  { id: 'flip_arm', label: '翻臂', kind: 'trigger', defaultKey: 'KeyG' },
];

function intersects(a: HandheldBox, b: HandheldBox) {
  return a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height;
}

describe.each(['two', 'three'] as const)('%s-finger safe-area layout', (id) => {
  it.each(viewports)('keeps core and dynamic action widgets separated inside %dx%d including reserved HUD regions', (width, height) => {
    for (const actions of [[], FOUR_ACTIONS, EIGHT_ACTIONS] as const) {
      const preset = defaultHandheldPreset(id);
      const widgets = resolveHandheldLayout(preset, { width, height }, actions);
      expect(widgets).toHaveLength(HANDHELD_CONTROLS.length + actions.length);
      const occupied: (HandheldBox & { id: string })[] = reservedHudRegions({ width, height }).map((box, i) => ({
        ...box,
        id: i === 0 ? 'referee-strip' : 'vitals',
      }));
      for (const widget of widgets) {
        expect(Math.min(widget.width, widget.height), `${widget.id}@${actions.length}`).toBeGreaterThanOrEqual(44);
        expect(widget.left).toBeGreaterThanOrEqual(8);
        expect(widget.top).toBeGreaterThanOrEqual(52);
        expect(widget.left + widget.width).toBeLessThanOrEqual(width - 8);
        expect(widget.top + widget.height).toBeLessThanOrEqual(height - 8);
        for (const other of occupied) {
          expect(intersects(widget, other), `${widget.id} vs. ${other.id} (${actions.length} actions)`).toBe(false);
        }
        occupied.push(widget);
      }
      const aim = widgets.find((widget) => widget.id === 'aim-pad')!;
      expect(aim.width).toBeGreaterThan(130);
      expect(aim.height).toBeGreaterThan(150);
    }
  });

  it('keeps dragged, enlarged triggers and dynamic actions separated across phone sizes', () => {
    const preset = defaultHandheldPreset(id);
    preset.widgets['btn-fire'] = { xPct: 0.02, yPct: 0.15, scale: 1.5 };
    preset.widgets[toHandheldActionId('jump')] = { xPct: 0.02, yPct: 0.15, scale: 1.5 };
    for (const viewport of viewports.map(sizeOf)) {
      const keys = resolveHandheldLayout(preset, viewport, FOUR_ACTIONS).filter(({ id: cid }) => cid !== 'aim-pad');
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
        const [pad, ...buttons] = resolveHandheldLayout(preset, viewport, FOUR_ACTIONS);
        expect(pad.id).toBe('aim-pad');
        const focus = { left: pad.left + pad.width / 2 - 22, top: pad.top + pad.height / 2 - 22, width: 44, height: 44 };
        expect(Math.min(pad.width, pad.height)).toBeGreaterThanOrEqual(44);
        expect(buttons.some((button) => intersects(focus, button))).toBe(false);
      }
    }
  });

  it('keeps controls reachable when oversized custom keys compete for the same space on a small screen', () => {
    const preset = defaultHandheldPreset(id);
    for (const key of [...HANDHELD_CONTROLS, ...FOUR_ACTIONS.map((a) => toHandheldActionId(a.id))]) {
      preset.widgets[key] = { xPct: 0.5, yPct: 0.5, scale: 1.5 };
    }
    for (const width of [568, 640]) {
      const [, ...buttons] = resolveHandheldLayout(preset, { width, height: 320 }, FOUR_ACTIONS);
      for (const button of buttons) {
        expect(button.width).toBeGreaterThanOrEqual(44);
        expect(buttons.some((other) => other !== button && intersects(button, other))).toBe(false);
      }
    }
  });
});

it('moves spin to the upper claw area in the three-finger preset', () => {
  const spin = (id: 'two' | 'three') =>
    resolveHandheldLayout(defaultHandheldPreset(id), { width: 844, height: 390 }).find((w) => w.id === 'btn-spin')!;
  expect(spin('three').top).toBeLessThan(spin('two').top);
});

it('sanitizes valid core and dynamic action keys while ignoring removed legacy widget IDs', () => {
  const storage = createMemoryStorage();
  storage.setItem(HANDHELD_LAYOUT_KEY, JSON.stringify({
    version: 1, activePresetId: 'three',
    presets: [{
      id: 'three', stickDeadzone: 9, aimSensitivity: 0,
      widgets: {
        'btn-fire': { scale: -8, opacity: 7, xPct: 'oops', yPct: -10, visible: false },
        'action:jump': { scale: 1.2, opacity: 0.75, xPct: 0.82, yPct: 0.55, visible: true },
        'btn-fire-left': { visible: true },
        'btn-cap': { visible: true },
        'btn-autoaim': { visible: true },
        'btn-jump': { visible: true },
        'btn-fold': { visible: true },
        'btn-stance': { visible: true },
        'btn-rune': { visible: true },
        'btn-supply': { visible: true },
      },
    }],
  }));
  const store = new HandheldLayoutStore(storage);
  const three = activeHandheldPreset(store.getState());
  expect(three).toMatchObject({ id: 'three', stickDeadzone: 0.3, aimSensitivity: 0.35 });
  expect(three.widgets['btn-fire']).toMatchObject({ scale: 0.7, opacity: 1, xPct: undefined, yPct: 0, visible: false });
  expect(three.widgets['action:jump']).toMatchObject({ scale: 1.2, opacity: 0.75, xPct: 0.82, yPct: 0.55, visible: true });
  expect(Object.keys(three.widgets).sort()).toEqual(['action:jump', 'btn-fire']);
  expect(store.getState().presets[0]).toEqual(defaultHandheldPreset('two'));
  store.save(store.getState());
  expect(new HandheldLayoutStore(storage).getState()).toEqual(store.getState());
  storage.setItem(HANDHELD_LAYOUT_KEY, '{');
  expect(activeHandheldPreset(new HandheldLayoutStore(storage).getState())).toEqual(defaultHandheldPreset('two'));
});

it('skips hidden widgets during collision resolution so they never block visible buttons or aim-pad', () => {
  const stage = { width: 844, height: 390 };
  const baseline = resolveHandheldLayout(defaultHandheldPreset('two'), stage, FOUR_ACTIONS);
  const spinDefault = baseline.find((w) => w.id === 'btn-spin')!;
  const jumpDefault = baseline.find((w) => w.id === 'action:jump')!;

  // Hide btn-spin and move action:jump directly over btn-spin's default coordinates
  const preset = defaultHandheldPreset('two');
  preset.widgets['btn-spin'] = { visible: false };
  preset.widgets[toHandheldActionId('jump')] = {
    xPct: (spinDefault.left + spinDefault.width / 2) / stage.width,
    yPct: (spinDefault.top + spinDefault.height / 2) / stage.height,
  };
  const resolved = resolveHandheldLayout(preset, stage, FOUR_ACTIONS);
  const movedJump = resolved.find((w) => w.id === 'action:jump')!;
  // action:jump lands directly on btn-spin's vacated center instead of being pushed aside
  expect(Math.abs((movedJump.left + movedJump.width / 2) - (spinDefault.left + spinDefault.width / 2))).toBeLessThanOrEqual(2);
  expect(Math.abs((movedJump.top + movedJump.height / 2) - (spinDefault.top + spinDefault.height / 2))).toBeLessThanOrEqual(2);
  expect(movedJump.left).not.toBe(jumpDefault.left);
});

it('keeps the session configuration usable with unavailable persistent storage', () => {
  const storage = { getItem: () => { throw Error('blocked'); }, setItem: () => { throw Error('blocked'); } };
  const store = new HandheldLayoutStore(storage);
  store.save({ ...store.getState(), activePresetId: 'three' });
  expect(activeHandheldPreset(store.getState()).id).toBe('three');
});

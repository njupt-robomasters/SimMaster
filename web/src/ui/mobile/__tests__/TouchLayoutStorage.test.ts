import { describe, expect, it } from 'vitest';
import { IDENTITY_STORAGE_KEY } from '@/identity';
import {
  AIM_SENSITIVITY_MAX,
  AIM_SENSITIVITY_MIN,
  STICK_DEADZONE_MAX,
  STICK_DEADZONE_MIN,
  WIDGET_OPACITY_MAX,
  WIDGET_OPACITY_MIN,
  WIDGET_SCALE_MAX,
  WIDGET_SCALE_MIN,
} from '../touchGeometry';
import { defaultHandheldPreset, toHandheldActionId } from '../handheldLayout';
import {
  HANDHELD_LAYOUT_KEY,
  HandheldLayoutStore,
  activeHandheldPreset,
  replaceHandheldPreset,
} from '../handheldLayoutStore';
import { createMemoryStorage } from './touchFixtures';

describe('HandheldLayoutStore — Single-Version Persistence, Clamping & Zero Legacy Migration', () => {
  it('initializes with two/three-finger presets on a non-identity key and never reads obsolete legacy keys', () => {
    const storage = createMemoryStorage();
    storage.setItem('simmaster.touchLayout', JSON.stringify({ version: 2, activePresetId: 'four-finger-pro', presets: [] }));
    storage.setItem('simmaster.touchLayouts.v1', JSON.stringify({ version: 1, activePresetId: 'claw-four-finger', presets: [] }));
    storage.setItem('simmaster.mobileTouchLayout.v2', JSON.stringify({ version: 2, activePresetId: 'four-finger-pro', presets: [] }));

    expect(HANDHELD_LAYOUT_KEY).not.toBe(IDENTITY_STORAGE_KEY);
    expect(HANDHELD_LAYOUT_KEY.toLowerCase()).not.toContain('identity');

    const store = new HandheldLayoutStore(storage);
    expect(store.getState().version).toBe(1);
    expect(store.getState().activePresetId).toBe('two');
    expect(store.getState().presets.map((p) => p.id)).toEqual(['two', 'three']);
    expect(storage.getItem(HANDHELD_LAYOUT_KEY)).toBeNull();
  });

  it('persists edits, clamps out-of-range fields, and strips deleted legacy widget IDs including btn-cap', () => {
    const storage = createMemoryStorage();
    const store1 = new HandheldLayoutStore(storage);
    const three = {
      ...defaultHandheldPreset('three'),
      aimSensitivity: 1.85,
      stickDeadzone: 0.22,
      widgets: {
        'btn-fire': { xPct: 0.85, yPct: 0.68, scale: 1.25, opacity: 0.72, visible: true },
        [toHandheldActionId('jump')]: { xPct: 0.9, yPct: 0.45, scale: 1.1, opacity: 0.8, visible: false },
      },
    };
    store1.save(replaceHandheldPreset({ ...store1.getState(), activePresetId: 'three' }, three));

    const store2 = new HandheldLayoutStore(storage);
    const restored = activeHandheldPreset(store2.getState());
    expect(restored.id).toBe('three');
    expect(restored.aimSensitivity).toBe(1.85);
    expect(restored.stickDeadzone).toBe(0.22);
    expect(restored.widgets['btn-fire']).toMatchObject({ xPct: 0.85, yPct: 0.68, scale: 1.25, opacity: 0.72, visible: true });
    expect(restored.widgets[toHandheldActionId('jump')]).toMatchObject({ visible: false });

    // Tampered out-of-bounds values & deleted btn-cap key are sanitized/dropped cleanly
    storage.setItem(HANDHELD_LAYOUT_KEY, JSON.stringify({
      version: 1,
      activePresetId: 'two',
      presets: [{
        id: 'two',
        aimSensitivity: 99,
        stickDeadzone: -5,
        widgets: {
          'btn-fire': { xPct: 3.5, yPct: -2, scale: 99, opacity: -1, visible: true },
          'btn-cap': { xPct: 0.2, yPct: 0.5, scale: 1, opacity: 1, visible: true },
        },
      }],
    }));
    const clamped = activeHandheldPreset(new HandheldLayoutStore(storage).getState());
    expect(clamped.aimSensitivity).toBe(AIM_SENSITIVITY_MAX);
    expect(clamped.stickDeadzone).toBe(STICK_DEADZONE_MIN);
    expect(clamped.widgets['btn-fire']).toMatchObject({
      xPct: 1,
      yPct: 0,
      scale: WIDGET_SCALE_MAX,
      opacity: WIDGET_OPACITY_MIN,
      visible: true,
    });
    expect('btn-cap' in clamped.widgets).toBe(false);

    // Lower bounds clamp too
    storage.setItem(HANDHELD_LAYOUT_KEY, JSON.stringify({
      version: 1,
      activePresetId: 'two',
      presets: [{
        id: 'two',
        aimSensitivity: -10,
        stickDeadzone: 10,
        widgets: { 'btn-fire': { scale: 0.1, opacity: 5 } },
      }],
    }));
    const clamped2 = activeHandheldPreset(new HandheldLayoutStore(storage).getState());
    expect(clamped2.aimSensitivity).toBe(AIM_SENSITIVITY_MIN);
    expect(clamped2.stickDeadzone).toBe(STICK_DEADZONE_MAX);
    expect(clamped2.widgets['btn-fire']).toMatchObject({
      scale: WIDGET_SCALE_MIN,
      opacity: WIDGET_OPACITY_MAX,
    });
  });

  it('recovers factory defaults cleanly on corrupt JSON or mismatched version without throwing', () => {
    const payloads = [
      '{corrupt json!!!',
      'null',
      '[]',
      JSON.stringify({ version: 2, activePresetId: 'three', presets: [{ id: 'three', widgets: {} }] }),
      JSON.stringify({ version: 99, activePresetId: 'three', presets: [] }),
    ];

    for (const raw of payloads) {
      const storage = createMemoryStorage();
      storage.setItem(HANDHELD_LAYOUT_KEY, raw);
      const store = new HandheldLayoutStore(storage);
      expect(store.getState().version).toBe(1);
      expect(store.getState().activePresetId).toBe('two');
      expect(activeHandheldPreset(store.getState())).toEqual(defaultHandheldPreset('two'));
    }
  });
});

import { describe, expect, it } from 'vitest';
import {
  ALL_TOUCH_CONTROL_IDS,
  BUILTIN_CLAW_PRESET_ID,
  BUILTIN_DEFAULT_PRESET_ID,
  TOUCH_LAYOUT_STORAGE_KEY,
  TouchLayoutStore,
  buildDefaultLandscapeWidgets,
  type StorageLike,
} from '@/ui/mobile/TouchLayoutStore';

function createMemoryStorage(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem(key: string) {
      return data.has(key) ? data.get(key)! : null;
    },
    setItem(key: string, value: string) {
      data.set(key, value);
    },
    removeItem(key: string) {
      data.delete(key);
    },
  };
}

describe('TouchLayoutStore', () => {
  it('initializes with ergonomic landscape and claw presets containing all 11 widgets', () => {
    const storage = createMemoryStorage();
    const store = new TouchLayoutStore(storage);

    expect(store.getPresets().map((p) => p.id)).toEqual([
      BUILTIN_DEFAULT_PRESET_ID,
      BUILTIN_CLAW_PRESET_ID,
    ]);
    const active = store.getActivePreset();
    for (const id of ALL_TOUCH_CONTROL_IDS) {
      const w = active.widgets[id];
      expect(w).toBeDefined();
      expect(w.xPct).toBeGreaterThanOrEqual(0.04);
      expect(w.xPct).toBeLessThanOrEqual(0.96);
      expect(w.yPct).toBeGreaterThanOrEqual(0.06);
      expect(w.yPct).toBeLessThanOrEqual(0.94);
      expect(w.scale).toBeGreaterThanOrEqual(0.5);
      expect(w.scale).toBeLessThanOrEqual(2.0);
      expect(w.opacity).toBeGreaterThanOrEqual(0.15);
      expect(w.opacity).toBeLessThanOrEqual(1.0);
    }
  });

  it('persists drag, scale clamping, opacity clamping, visibility, and presets in localStorage key', () => {
    const storage = createMemoryStorage();
    const store1 = new TouchLayoutStore(storage);

    store1.updateWidget('btn-fire', {
      xPct: 1.5,
      yPct: -0.2,
      scale: 3.5,
      opacity: 0.02,
      visible: false,
    });

    const custom = store1.createPreset('竞技三指', true);
    store1.updateWidget('move-stick', { xPct: 0.22, yPct: 0.68, scale: 1.25, opacity: 0.72 });

    expect(storage.data.has(TOUCH_LAYOUT_STORAGE_KEY)).toBe(true);

    const store2 = new TouchLayoutStore(storage);
    expect(store2.getActivePreset().id).toBe(custom.id);
    expect(store2.getActivePreset().name).toBe('竞技三指');

    const fire = store2.getActivePreset().widgets['btn-fire'];
    expect(fire.xPct).toBe(0.96);
    expect(fire.yPct).toBe(0.06);
    expect(fire.scale).toBe(2.0);
    expect(fire.opacity).toBe(0.15);
    expect(fire.visible).toBe(false);

    const stick = store2.getActivePreset().widgets['move-stick'];
    expect(stick.xPct).toBe(0.22);
    expect(stick.yPct).toBe(0.68);
    expect(stick.scale).toBe(1.25);
    expect(stick.opacity).toBe(0.72);

    expect(store2.renamePreset(custom.id, '大赛专用')).toBe(true);
    expect(store2.getActivePreset().name).toBe('大赛专用');
    expect(store2.deletePreset(BUILTIN_DEFAULT_PRESET_ID)).toBe(false);
    expect(store2.deletePreset(custom.id)).toBe(true);
    expect(store2.getActivePreset().id).toBe(BUILTIN_DEFAULT_PRESET_ID);
  });

  it('resets active preset back to factory defaults cleanly', () => {
    const storage = createMemoryStorage();
    const store = new TouchLayoutStore(storage);
    const factory = buildDefaultLandscapeWidgets();

    store.updateWidget('aim-pad', { xPct: 0.5, yPct: 0.3, scale: 1.8, opacity: 0.2, visible: false });
    store.resetActivePresetToDefault();

    expect(store.getActivePreset().widgets['aim-pad']).toEqual(factory['aim-pad']);
  });
});

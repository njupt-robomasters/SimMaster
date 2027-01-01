import { describe, expect, it } from 'vitest';
import { IDENTITY_STORAGE_KEY } from '@/identity';
import {
  AIM_SENSITIVITY_MAX,
  AIM_SENSITIVITY_MIN,
  ALL_MOBILE_CONTROL_IDS,
  BUILTIN_CLASSIC_PRESET_ID,
  BUILTIN_COMPACT_PRESET_ID,
  BUILTIN_FOUR_FINGER_PRESET_ID,
  MOBILE_TOUCH_LAYOUT_SCHEMA_VERSION,
  MOBILE_TOUCH_LAYOUT_STORAGE_KEY,
  MOBILE_TOUCH_LAYOUT_VERSION,
  MobileTouchLayoutStore,
  WIDGET_OPACITY_MAX,
  WIDGET_OPACITY_MIN,
  WIDGET_SCALE_MAX,
  WIDGET_SCALE_MIN,
  WIDGET_XPCT_MAX,
  WIDGET_XPCT_MIN,
  WIDGET_YPCT_MAX,
  WIDGET_YPCT_MIN,
  buildClassicTwoFingerWidgets,
} from '../MobileTouchLayoutConfig';
import { TOUCH_LAYOUT_STORAGE_KEY, TouchLayoutStore } from '../TouchLayoutStore';
import { createMemoryStorage } from './touchFixtures';

describe('MobileTouchLayoutStore — Presets, Clamping, Persistence & Corrupt Recovery', () => {
  it('initializes with 3 built-in presets (经典双指 / 四指进阶 / 小屏紧凑) and uses a non-identity storage key', () => {
    const storage = createMemoryStorage();
    const store = new MobileTouchLayoutStore(storage);

    expect(MOBILE_TOUCH_LAYOUT_STORAGE_KEY).toBe('simmaster.touchLayout');
    expect(TOUCH_LAYOUT_STORAGE_KEY).toBe('simmaster.touchLayout');
    expect(MOBILE_TOUCH_LAYOUT_STORAGE_KEY).not.toBe(IDENTITY_STORAGE_KEY);
    expect(MOBILE_TOUCH_LAYOUT_STORAGE_KEY.toLowerCase()).not.toContain('identity');

    const presets = store.getPresets();
    expect(presets.map((p) => p.id)).toEqual([
      BUILTIN_CLASSIC_PRESET_ID,
      BUILTIN_FOUR_FINGER_PRESET_ID,
      BUILTIN_COMPACT_PRESET_ID,
    ]);
    expect(presets.map((p) => p.name)).toEqual(['经典双指', '四指进阶', '小屏紧凑']);

    for (const preset of presets) {
      for (const id of ALL_MOBILE_CONTROL_IDS) {
        const w = preset.widgets[id];
        expect(w).toBeDefined();
        expect(w.xPct).toBeGreaterThanOrEqual(WIDGET_XPCT_MIN);
        expect(w.xPct).toBeLessThanOrEqual(WIDGET_XPCT_MAX);
        expect(w.yPct).toBeGreaterThanOrEqual(WIDGET_YPCT_MIN);
        expect(w.yPct).toBeLessThanOrEqual(WIDGET_YPCT_MAX);
        expect(w.scale).toBeGreaterThanOrEqual(WIDGET_SCALE_MIN);
        expect(w.scale).toBeLessThanOrEqual(WIDGET_SCALE_MAX);
        expect(w.opacity).toBeGreaterThanOrEqual(WIDGET_OPACITY_MIN);
        expect(w.opacity).toBeLessThanOrEqual(WIDGET_OPACITY_MAX);
      }
    }
  });

  it('switches presets, clamps out-of-bounds drag/scale/opacity/sensitivity, persists and restores cleanly', () => {
    const storage = createMemoryStorage();
    const store1 = new MobileTouchLayoutStore(storage);

    expect(store1.selectPreset(BUILTIN_FOUR_FINGER_PRESET_ID)).toBe(true);
    expect(store1.getActivePreset().name).toBe('四指进阶');

    store1.updateWidget('btn-fire', {
      xPct: 3.2,
      yPct: -0.9,
      scale: 2.8,
      opacity: 0.01,
      visible: false,
    });
    store1.updateWidget('btn-remote', {
      xPct: -4.5,
      yPct: 9.9,
      scale: 0.2,
      opacity: 4.0,
      visible: true,
    });
    store1.setAimSensitivity(9.5);
    store1.setSnapToGrid(false);

    expect(storage.data.has(MOBILE_TOUCH_LAYOUT_STORAGE_KEY)).toBe(true);

    // Reload into a brand-new store instance from the same storage
    const store2 = new MobileTouchLayoutStore(storage);
    expect(store2.getActivePreset().id).toBe(BUILTIN_FOUR_FINGER_PRESET_ID);
    expect(store2.getAimSensitivity()).toBe(AIM_SENSITIVITY_MAX);
    expect(store2.getSnapToGrid()).toBe(false);

    const fire = store2.getActivePreset().widgets['btn-fire'];
    expect(fire.xPct).toBe(WIDGET_XPCT_MAX);
    expect(fire.yPct).toBe(WIDGET_YPCT_MIN);
    expect(fire.scale).toBe(WIDGET_SCALE_MAX);
    expect(fire.opacity).toBe(WIDGET_OPACITY_MIN);
    expect(fire.visible).toBe(false);

    const remote = store2.getActivePreset().widgets['btn-remote'];
    expect(remote.xPct).toBe(WIDGET_XPCT_MIN);
    expect(remote.yPct).toBe(WIDGET_YPCT_MAX);
    expect(remote.scale).toBe(WIDGET_SCALE_MIN);
    expect(remote.opacity).toBe(WIDGET_OPACITY_MAX);

    store2.setAimSensitivity(-5);
    expect(store2.getAimSensitivity()).toBe(AIM_SENSITIVITY_MIN);

    // Switch to 小屏紧凑 and then back to classic and reset
    expect(store2.selectPreset(BUILTIN_COMPACT_PRESET_ID)).toBe(true);
    expect(store2.getActivePreset().name).toBe('小屏紧凑');

    store2.selectPreset(BUILTIN_CLASSIC_PRESET_ID);
    store2.updateWidget('aim-pad', { xPct: 0.5, yPct: 0.3, scale: 1.4, visible: false });
    store2.resetActivePresetToDefault();
    expect(store2.getActivePreset().widgets['aim-pad']).toEqual(
      buildClassicTwoFingerWidgets()['aim-pad'],
    );
  });

  it('safely recovers factory defaults on corrupt JSON, invalid types, or mismatched schema version', () => {
    const corruptPayloads = [
      '{corrupt json!!!',
      'null',
      '[]',
      '42',
      JSON.stringify({ version: 1, activePresetId: BUILTIN_CLASSIC_PRESET_ID, presets: [] }),
      JSON.stringify({
        version: MOBILE_TOUCH_LAYOUT_VERSION + 99,
        activePresetId: BUILTIN_CLASSIC_PRESET_ID,
        presets: [{ id: BUILTIN_CLASSIC_PRESET_ID, name: 'x', widgets: {} }],
      }),
      JSON.stringify({
        version: MOBILE_TOUCH_LAYOUT_VERSION,
        activePresetId: 'missing',
        presets: [],
      }),
    ];

    for (const raw of corruptPayloads) {
      const storage = createMemoryStorage();
      storage.setItem(MOBILE_TOUCH_LAYOUT_STORAGE_KEY, raw);
      const store = new MobileTouchLayoutStore(storage);
      expect(store.getState().version).toBe(MOBILE_TOUCH_LAYOUT_VERSION);
      expect(store.getActivePreset().id).toBe(BUILTIN_CLASSIC_PRESET_ID);
      expect(store.getPresets().map((p) => p.id)).toEqual([
        BUILTIN_CLASSIC_PRESET_ID,
        BUILTIN_FOUR_FINGER_PRESET_ID,
        BUILTIN_COMPACT_PRESET_ID,
      ]);
    }

    // Partially tampered valid-version payload gets sanitized and clamped without throwing
    const partialStorage = createMemoryStorage();
    partialStorage.setItem(
      MOBILE_TOUCH_LAYOUT_STORAGE_KEY,
      JSON.stringify({
        version: MOBILE_TOUCH_LAYOUT_VERSION,
        activePresetId: 'non-existent-id',
        aimSensitivity: Number.NaN,
        presets: [
          {
            id: BUILTIN_CLASSIC_PRESET_ID,
            name: 'tampered',
            widgets: {
              'btn-fire': {
                id: 'btn-fire',
                label: '',
                xPct: 99,
                yPct: -99,
                scale: 99,
                opacity: -5,
                visible: true,
              },
            },
          },
        ],
      }),
    );

    const sanitizedStore = new MobileTouchLayoutStore(partialStorage);
    expect(sanitizedStore.getActivePreset().id).toBe(BUILTIN_CLASSIC_PRESET_ID);
    expect(sanitizedStore.getPresets()).toHaveLength(3);
    const fire = sanitizedStore.getActivePreset().widgets['btn-fire'];
    expect(fire.xPct).toBe(WIDGET_XPCT_MAX);
    expect(fire.yPct).toBe(WIDGET_YPCT_MIN);
    expect(fire.scale).toBe(WIDGET_SCALE_MAX);
    expect(fire.opacity).toBe(WIDGET_OPACITY_MIN);
    expect(fire.label).toBe('开火');
  });

  it('silently migrates legacy simmaster.mobileTouchLayout.v2 and simmaster.touchLayouts.v1 into unified simmaster.touchLayout with schemaVersion', () => {
    // 1) Migrate legacy v2 key -> unified simmaster.touchLayout
    const storageV2 = createMemoryStorage();
    const legacyV2Widgets = buildClassicTwoFingerWidgets();
    legacyV2Widgets['btn-fire'] = { ...legacyV2Widgets['btn-fire'], xPct: 0.77, scale: 1.3 };
    storageV2.setItem(
      'simmaster.mobileTouchLayout.v2',
      JSON.stringify({
        version: 2,
        activePresetId: BUILTIN_FOUR_FINGER_PRESET_ID,
        aimSensitivity: 1.65,
        stickDeadzone: 0.18,
        snapToGrid: false,
        presets: [
          {
            id: BUILTIN_CLASSIC_PRESET_ID,
            name: '经典双指',
            widgets: legacyV2Widgets,
          },
        ],
      }),
    );

    const migratedV2 = new MobileTouchLayoutStore(storageV2);
    expect(migratedV2.getState().schemaVersion).toBe(MOBILE_TOUCH_LAYOUT_SCHEMA_VERSION);
    expect(migratedV2.getActivePreset().id).toBe(BUILTIN_FOUR_FINGER_PRESET_ID);
    expect(migratedV2.getAimSensitivity()).toBe(1.65);
    expect(migratedV2.getStickDeadzone()).toBe(0.18);
    expect(migratedV2.getSnapToGrid()).toBe(false);
    expect(
      migratedV2.getPresets().find((p) => p.id === BUILTIN_CLASSIC_PRESET_ID)?.widgets['btn-fire']
        .xPct,
    ).toBe(0.77);
    expect(storageV2.getItem('simmaster.touchLayout')).toBeTruthy();
    expect(storageV2.getItem('simmaster.mobileTouchLayout.v2')).toBeNull();

    // 2) Migrate legacy v1 key (`simmaster.touchLayouts.v1`) into MobileTouchLayoutStore
    const storageV1 = createMemoryStorage();
    storageV1.setItem(
      'simmaster.touchLayouts.v1',
      JSON.stringify({
        version: 1,
        activePresetId: 'default-landscape',
        presets: [
          {
            id: 'default-landscape',
            name: '默认横屏',
            widgets: {
              'btn-fire': {
                id: 'btn-fire',
                label: '开火',
                xPct: 0.82,
                yPct: 0.61,
                scale: 1.2,
                opacity: 0.9,
                visible: true,
              },
            },
          },
        ],
      }),
    );

    const migratedV1 = new MobileTouchLayoutStore(storageV1);
    expect(migratedV1.getState().schemaVersion).toBe(MOBILE_TOUCH_LAYOUT_SCHEMA_VERSION);
    expect(migratedV1.getActivePreset().id).toBe(BUILTIN_CLASSIC_PRESET_ID);
    expect(migratedV1.getActivePreset().widgets['btn-fire'].xPct).toBe(0.82);
    expect(storageV1.getItem('simmaster.touchLayout')).toBeTruthy();
    expect(storageV1.getItem('simmaster.touchLayouts.v1')).toBeNull();

    // 3) Legacy TouchLayoutStore also silently migrates simmaster.touchLayouts.v1 -> simmaster.touchLayout
    const legacyStoreStorage = createMemoryStorage();
    legacyStoreStorage.setItem(
      'simmaster.touchLayouts.v1',
      JSON.stringify({
        version: 1,
        activePresetId: 'custom-legacy',
        presets: [
          {
            id: 'custom-legacy',
            name: '旧版自定义',
            widgets: {},
          },
        ],
      }),
    );
    const legacyStore = new TouchLayoutStore(legacyStoreStorage);
    expect(legacyStore.getState().schemaVersion).toBe(1);
    expect(legacyStore.getActivePreset().id).toBe('custom-legacy');
    expect(legacyStoreStorage.getItem('simmaster.touchLayout')).toBeTruthy();
    expect(legacyStoreStorage.getItem('simmaster.touchLayouts.v1')).toBeNull();
  });

  it('prevents cross-store clobbering between MobileTouchLayoutStore (v2) and TouchLayoutStore (v1) sharing simmaster.touchLayout', () => {
    const storage = createMemoryStorage();

    // 1) MobileTouchLayoutStore saves a rich v2 payload with custom preset, v2-only controls, and sensitivity/deadzone
    const v2Store = new MobileTouchLayoutStore(storage);
    const customV2 = v2Store.createPreset('赛事四指定制', true);
    v2Store.setAimSensitivity(1.85);
    v2Store.setStickDeadzone(0.22);
    v2Store.setSnapToGrid(false);
    v2Store.updateWidget('btn-remote', { xPct: 0.21, yPct: 0.31, scale: 1.15, opacity: 0.95 });
    v2Store.updateWidget('btn-stance', { xPct: 0.48, yPct: 0.81, scale: 1.1, opacity: 0.9 });
    v2Store.updateWidget('btn-fire', { xPct: 0.84, yPct: 0.62, scale: 1.25 });

    const rawBeforeLegacyRead = storage.getItem(MOBILE_TOUCH_LAYOUT_STORAGE_KEY);
    expect(rawBeforeLegacyRead).toBeTruthy();

    // 2) Instantiating TouchLayoutStore against the same key MUST NOT wipe, reset, or downgrade storage
    const v1Reader = new TouchLayoutStore(storage);
    expect(storage.getItem(MOBILE_TOUCH_LAYOUT_STORAGE_KEY)).toBe(rawBeforeLegacyRead);
    expect(v1Reader.getActivePreset().id).toBe(customV2.id);
    expect(v1Reader.deletePreset(BUILTIN_CLASSIC_PRESET_ID)).toBe(false);
    expect(v1Reader.deletePreset(BUILTIN_FOUR_FINGER_PRESET_ID)).toBe(false);
    expect(v1Reader.deletePreset(BUILTIN_COMPACT_PRESET_ID)).toBe(false);

    // 3) Mutating via TouchLayoutStore MUST preserve schemaVersion=2, aimSensitivity, stickDeadzone,
    //    snapToGrid, v2-only widgets (btn-remote, btn-stance), and custom presets!
    v1Reader.updateWidget('btn-fire', { xPct: 0.79 });
    const rawAfterV1Edit = JSON.parse(storage.getItem(MOBILE_TOUCH_LAYOUT_STORAGE_KEY)!) as Record<
      string,
      unknown
    >;
    expect(rawAfterV1Edit.schemaVersion).toBe(MOBILE_TOUCH_LAYOUT_SCHEMA_VERSION);
    expect(rawAfterV1Edit.version).toBe(MOBILE_TOUCH_LAYOUT_VERSION);
    expect(rawAfterV1Edit.aimSensitivity).toBe(1.85);
    expect(rawAfterV1Edit.stickDeadzone).toBe(0.22);
    expect(rawAfterV1Edit.snapToGrid).toBe(false);

    // Reload into MobileTouchLayoutStore -> EVERY v2 setting & custom preset survives intact!
    const v2Reloaded = new MobileTouchLayoutStore(storage);
    expect(v2Reloaded.getState().schemaVersion).toBe(MOBILE_TOUCH_LAYOUT_SCHEMA_VERSION);
    expect(v2Reloaded.getActivePreset().id).toBe(customV2.id);
    expect(v2Reloaded.getActivePreset().name).toBe('赛事四指定制');
    expect(v2Reloaded.getAimSensitivity()).toBe(1.85);
    expect(v2Reloaded.getStickDeadzone()).toBe(0.22);
    expect(v2Reloaded.getSnapToGrid()).toBe(false);
    expect(v2Reloaded.getActivePreset().widgets['btn-remote'].xPct).toBe(0.21);
    expect(v2Reloaded.getActivePreset().widgets['btn-stance'].yPct).toBe(0.81);
    expect(v2Reloaded.getActivePreset().widgets['btn-fire'].xPct).toBe(0.79);
    expect(v2Reloaded.getPresets().map((p) => p.id)).toEqual([
      BUILTIN_CLASSIC_PRESET_ID,
      BUILTIN_FOUR_FINGER_PRESET_ID,
      BUILTIN_COMPACT_PRESET_ID,
      customV2.id,
    ]);

    // 4) Stale TouchLayoutStore constructed BEFORE v2 was written MUST NOT clobber v2 when mutated later
    const sharedStorage2 = createMemoryStorage();
    const staleV1 = new TouchLayoutStore(sharedStorage2);
    const activeV2 = new MobileTouchLayoutStore(sharedStorage2);
    activeV2.setAimSensitivity(1.7);
    activeV2.setStickDeadzone(0.19);
    activeV2.updateWidget('btn-remote', { xPct: 0.24 });
    const v2Custom2 = activeV2.createPreset('保底方案', true);

    staleV1.selectPreset('claw-four-finger');
    staleV1.resetAllToDefault();

    const verifiedV2 = new MobileTouchLayoutStore(sharedStorage2);
    expect(verifiedV2.getState().schemaVersion).toBe(MOBILE_TOUCH_LAYOUT_SCHEMA_VERSION);
    expect(verifiedV2.getAimSensitivity()).toBe(1.7);
    expect(verifiedV2.getStickDeadzone()).toBe(0.19);
    expect(verifiedV2.getPresets().some((p) => p.id === v2Custom2.id)).toBe(true);
    expect(
      verifiedV2.getPresets().find((p) => p.id === BUILTIN_CLASSIC_PRESET_ID)?.widgets['btn-remote']
        .xPct,
    ).toBe(0.24);

    // 5) Reverse direction: TouchLayoutStore saves v1 with custom preset -> MobileTouchLayoutStore upgrades cleanly
    const v1ToV2Storage = createMemoryStorage();
    const v1Writer = new TouchLayoutStore(v1ToV2Storage);
    v1Writer.updateWidget('btn-fire', { xPct: 0.81 });
    const v1Custom = v1Writer.createPreset('旧版三指', true);
    v1Writer.updateWidget('btn-jump', { xPct: 0.72 });

    const upgradedV2 = new MobileTouchLayoutStore(v1ToV2Storage);
    expect(upgradedV2.getState().schemaVersion).toBe(MOBILE_TOUCH_LAYOUT_SCHEMA_VERSION);
    expect(upgradedV2.getActivePreset().id).toBe(v1Custom.id);
    expect(upgradedV2.getActivePreset().name).toBe('旧版三指');
    expect(upgradedV2.getActivePreset().widgets['btn-jump'].xPct).toBe(0.72);
    expect(
      upgradedV2.getPresets().find((p) => p.id === BUILTIN_CLASSIC_PRESET_ID)?.widgets['btn-fire']
        .xPct,
    ).toBe(0.81);
    expect(upgradedV2.deletePreset(v1Custom.id)).toBe(true);
    expect(upgradedV2.getPresets().map((p) => p.id)).toEqual([
      BUILTIN_CLASSIC_PRESET_ID,
      BUILTIN_FOUR_FINGER_PRESET_ID,
      BUILTIN_COMPACT_PRESET_ID,
    ]);
  });

  it('preserves the migration source if the primary write fails and isolates custom keys', () => {
    const storage = createMemoryStorage();
    const legacy = new TouchLayoutStore(storage, 'simmaster.touchLayouts.v1');
    legacy.updateWidget('btn-fire', { xPct: 0.41 });
    const source = storage.getItem('simmaster.touchLayouts.v1');

    const restricted = new MobileTouchLayoutStore({
      ...storage,
      setItem: () => { throw new Error('Quota exceeded'); },
    });
    expect(restricted.getActivePreset().widgets['btn-fire'].xPct).toBe(0.41);
    expect(storage.getItem('simmaster.touchLayouts.v1')).toBe(source);
    expect(storage.getItem(TOUCH_LAYOUT_STORAGE_KEY)).toBeNull();

    const separate = new MobileTouchLayoutStore(storage, 'custom');
    expect(separate.getActivePreset().widgets['btn-fire'].xPct).toBe(0.89);
    separate.setAimSensitivity(1.25);
    expect(storage.getItem('simmaster.touchLayouts.v1')).toBe(source);
    expect(storage.getItem(TOUCH_LAYOUT_STORAGE_KEY)).toBeNull();
    expect(new MobileTouchLayoutStore(storage, 'custom').getAimSensitivity()).toBe(1.25);
  });

  it('patches legacy create, rename, reset and delete without erasing mobile-only fields', () => {
    const storage = createMemoryStorage();
    const mobile = new MobileTouchLayoutStore(storage);
    mobile.selectPreset(BUILTIN_COMPACT_PRESET_ID);
    mobile.updateWidget('btn-remote', { xPct: 0.34, opacity: 0.44 });
    mobile.setAimSensitivity(1.83);
    const legacy = new TouchLayoutStore(storage);
    const custom = legacy.createPreset('初稿');
    legacy.renamePreset(custom.id, '终稿');
    legacy.updateWidget('btn-fire', { xPct: 0.77 });
    mobile.reload();
    expect(mobile.getActivePreset().name).toBe('终稿');
    expect(mobile.getActivePreset().widgets['btn-fire'].xPct).toBe(0.77);
    expect(mobile.getActivePreset().widgets['btn-remote']).toMatchObject({ xPct: 0.34, opacity: 0.44 });

    legacy.resetActivePresetToDefault();
    mobile.reload();
    expect(mobile.getActivePreset().widgets['btn-fire'].xPct).toBe(0.89);
    expect(mobile.getActivePreset().widgets['btn-remote'].xPct).toBe(0.34);
    expect(legacy.deletePreset(custom.id)).toBe(true);
    mobile.reload();
    expect(mobile.getActivePreset().id).toBe(BUILTIN_CLASSIC_PRESET_ID);
    expect(mobile.getPresets().some((preset) => preset.id === custom.id)).toBe(false);
    expect(mobile.getAimSensitivity()).toBe(1.83);
  });
});

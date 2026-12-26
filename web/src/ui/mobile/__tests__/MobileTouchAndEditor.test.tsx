// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlayerActionKind } from '@/contracts';
import { DEFAULT_TOUCH_SENSITIVITY, InputAdapter } from '@/input';
import { IDENTITY_STORAGE_KEY } from '@/identity';
import {
  ALL_MOBILE_CONTROL_IDS,
  AIM_SENSITIVITY_MAX,
  AIM_SENSITIVITY_MIN,
  BUILTIN_CLASSIC_PRESET_ID,
  BUILTIN_COMPACT_PRESET_ID,
  BUILTIN_FOUR_FINGER_PRESET_ID,
  MOBILE_TOUCH_LAYOUT_SCHEMA_VERSION,
  MOBILE_TOUCH_LAYOUT_STORAGE_KEY,
  MOBILE_TOUCH_LAYOUT_VERSION,
  MobileTouchControls,
  MobileTouchLayoutStore,
  TOUCH_LAYOUT_STORAGE_KEY,
  TouchLayoutEditor,
  TouchLayoutStore,
  WIDGET_OPACITY_MAX,
  WIDGET_OPACITY_MIN,
  WIDGET_SCALE_MAX,
  WIDGET_SCALE_MIN,
  WIDGET_XPCT_MAX,
  WIDGET_XPCT_MIN,
  WIDGET_YPCT_MAX,
  WIDGET_YPCT_MIN,
  buildClassicTwoFingerWidgets,
  clampDragPctToViewport,
  computeStickOutput,
  resolveWidgetViewportRect,
  type MobileTouchControlId,
  type StorageLike,
} from '../index';

// React 19 act environment flag for jsdom
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

function dispatchPointer(
  target: Element,
  type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel' | 'lostpointercapture',
  init: { pointerId: number; clientX?: number; clientY?: number; pointerType?: string },
): void {
  const EventCtor =
    typeof window.PointerEvent === 'function' ? window.PointerEvent : window.MouseEvent;
  const ev = new EventCtor(type, {
    bubbles: true,
    cancelable: true,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
  });
  Object.defineProperty(ev, 'pointerId', { value: init.pointerId, configurable: true });
  Object.defineProperty(ev, 'pointerType', {
    value: init.pointerType ?? 'touch',
    configurable: true,
  });
  target.dispatchEvent(ev);
}

function mockElementRect(
  el: Element,
  rect: { left: number; top: number; width: number; height: number },
): void {
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      x: rect.left,
      y: rect.top,
      toJSON: () => ({}),
    }),
  });
}

function rectsOverlap(
  a: { left: number; top: number; right: number; bottom: number },
  b: { left: number; top: number; right: number; bottom: number },
): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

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
});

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

describe('MobileTouchControls & TouchLayoutEditor — DOM Multi-Touch Isolation & Interactive Editing', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('uses the safe inner viewport for gameplay and editing and drops stale gestures on rotation', () => {
    const observations: Array<{ stage: Element; resize: () => void }> = [];
    const disconnect = vi.fn();
    vi.stubGlobal('ResizeObserver', class {
      constructor(private callback: () => void) {}
      observe(stage: Element) { observations.push({ stage, resize: this.callback }); }
      disconnect = disconnect;
    });
    const adapter = new InputAdapter();
    const layoutStore = new MobileTouchLayoutStore(createMemoryStorage());
    layoutStore.updateWidget('btn-fire', { xPct: 1, yPct: 1 });
    act(() => root.render(<MobileTouchControls inputAdapter={adapter} layoutStore={layoutStore} />));
    const stick = container.querySelector('[data-touch-id="move-stick"]')!;
    const fire = container.querySelector('[data-touch-id="btn-fire"]')!;
    const { stage, resize } = observations[0];
    const inner = { left: 48, top: 0, width: 748, height: 369 };
    mockElementRect(stage, inner);
    act(() => resize());
    const x = fire.getAttribute('data-rect-left');
    expect(Number(fire.getAttribute('data-rect-right'))).toBeLessThanOrEqual(inner.width - 6);
    expect(Number(fire.getAttribute('data-rect-bottom'))).toBeLessThanOrEqual(inner.height - 6);
    act(() => {
      dispatchPointer(stick, 'pointerdown', { pointerId: 5 });
      dispatchPointer(stick, 'pointermove', { pointerId: 5, clientX: 500 });
    });
    expect(adapter.getTouchState().moveRight).toBeGreaterThan(0);
    mockElementRect(stage, { ...inner, width: 369, height: 748 });
    act(() => resize());
    expect(adapter.getTouchState().moveRight).toBe(0);
    expect(stick.getAttribute('data-stick-active')).toBe('false');
    expect(Number(fire.getAttribute('data-rect-right'))).toBeLessThanOrEqual(363);

    act(() => root.render(<TouchLayoutEditor layoutStore={layoutStore} open onClose={() => {}} />));
    expect(disconnect).toHaveBeenCalledOnce();
    mockElementRect(observations[1].stage, inner);
    act(() => observations[1].resize());
    const editFire = container.querySelector('[data-editor-widget-id="btn-fire"]')!;
    expect(editFire.getAttribute('data-rect-left')).toBe(x);
    act(() => {
      dispatchPointer(editFire, 'pointerdown', { pointerId: 9, clientX: 650, clientY: 310 });
      window.dispatchEvent(new Event('blur'));
      dispatchPointer(editFire, 'pointermove', { pointerId: 9, clientX: 112, clientY: 106 });
    });
    expect(editFire.getAttribute('data-rect-left')).toBe(x);
  });

  it.each(['blur', 'pagehide', 'visibilitychange'])('clears held actions, stick, pointer owners and rune timer on %s', (event) => {
    vi.useFakeTimers();
    const adapter = new InputAdapter();
    const trigger = vi.spyOn(adapter, 'triggerTouchAction');
    act(() => root.render(<MobileTouchControls inputAdapter={adapter} viewportSize={{ width: 844, height: 390 }} />));
    const stick = container.querySelector('[data-touch-id="move-stick"]')!;
    const aim = container.querySelector('[data-touch-id="aim-pad"]')!;
    const fire = container.querySelector('[data-touch-id="btn-fire"]')!;
    const rune = container.querySelector('[data-touch-id="btn-rune"]')!;
    const release = vi.fn();
    Object.assign(stick, { hasPointerCapture: () => true, releasePointerCapture: release });
    act(() => {
      dispatchPointer(stick, 'pointerdown', { pointerId: 1 });
      dispatchPointer(stick, 'pointermove', { pointerId: 1, clientX: 650 });
      dispatchPointer(aim, 'pointerdown', { pointerId: 2 });
      dispatchPointer(fire, 'pointerdown', { pointerId: 3 });
      dispatchPointer(rune, 'pointerdown', { pointerId: 4 });
    });
    expect(adapter.getTouchState().firePrimary).toBe(true);
    act(() => {
      if (event === 'visibilitychange') {
        const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
        document.dispatchEvent(new Event(event));
        hidden.mockRestore();
      } else {
        window.dispatchEvent(new Event(event));
      }
      vi.advanceTimersByTime(1200);
      dispatchPointer(stick, 'pointermove', { pointerId: 1, clientX: 750 });
    });
    expect(trigger).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledWith(1);
    expect(stick.getAttribute('data-stick-active')).toBe('false');
    expect(aim.getAttribute('data-aim-active')).toBe('false');
    expect(fire.getAttribute('aria-pressed')).toBe('false');
    expect(adapter.getTouchState()).toMatchObject({ moveRight: 0, moveForward: 0, firePrimary: false });
    act(() => dispatchPointer(stick, 'pointerdown', { pointerId: 9 }));
    expect(stick.getAttribute('data-stick-active')).toBe('true');
    act(() => dispatchPointer(stick, 'lostpointercapture', { pointerId: 9 }));
    expect(stick.getAttribute('data-stick-active')).toBe('false');
  });

  it('releases only the lifted finger when a browser loses capture outside the widget', () => {
    const adapter = new InputAdapter();
    act(() => root.render(<MobileTouchControls inputAdapter={adapter} />));
    const stick = container.querySelector('[data-touch-id="move-stick"]')!;
    const fire = container.querySelector('[data-touch-id="btn-fire"]')!;
    act(() => {
      dispatchPointer(stick, 'pointerdown', { pointerId: 1 });
      dispatchPointer(stick, 'pointermove', { pointerId: 1, clientX: 700 });
      dispatchPointer(fire, 'pointerdown', { pointerId: 2 });
      dispatchPointer(document.body, 'pointercancel', { pointerId: 2 });
    });
    expect(adapter.getTouchState().firePrimary).toBe(false);
    expect(adapter.getTouchState().moveRight).toBeGreaterThan(0);
    act(() => dispatchPointer(document.body, 'pointerup', { pointerId: 1 }));
    expect(adapter.getTouchState().moveRight).toBe(0);
    expect(stick.getAttribute('data-stick-active')).toBe('false');
  });

  it('strictly isolates multi-touch pointerIds across stick, aim pad, fire, and auto-aim simultaneously', () => {
    const storage = createMemoryStorage();
    const layoutStore = new MobileTouchLayoutStore(storage);
    layoutStore.setAimSensitivity(1.5);
    const adapter = new InputAdapter({ touchSensitivity: DEFAULT_TOUCH_SENSITIVITY });

    act(() => {
      root.render(
        <MobileTouchControls
          inputAdapter={adapter}
          layoutStore={layoutStore}
          stickMode="fixed"
          viewportSize={{ width: 844, height: 390 }}
          robotCapabilities={{ canJump: true, hasFold: false, hasLegs: true }}
        />,
      );
    });

    const stickEl = container.querySelector('[data-touch-id="move-stick"]')!;
    const aimEl = container.querySelector('[data-touch-id="aim-pad"]')!;
    const fireEl = container.querySelector('[data-touch-id="btn-fire"]')!;
    const autoAimEl = container.querySelector('[data-touch-id="btn-autoaim"]')!;

    expect(stickEl).toBeTruthy();
    expect(aimEl).toBeTruthy();
    expect(fireEl).toBeTruthy();
    expect(autoAimEl).toBeTruthy();

    mockElementRect(stickEl, { left: 40, top: 140, width: 120, height: 120 });

    // Finger 1 (id=1): Move stick top-right (exceeding radius -> clamped)
    act(() => {
      dispatchPointer(stickEl, 'pointerdown', { pointerId: 1, clientX: 100, clientY: 200 });
      dispatchPointer(stickEl, 'pointermove', { pointerId: 1, clientX: 220, clientY: 80 });
    });
    expect(stickEl.querySelector('[data-stick-direction-ring="active"]')).toBeTruthy();

    // Finger 2 (id=2): Swipe right aim pad by (+20, -10) with 1.5x sensitivity
    act(() => {
      dispatchPointer(aimEl, 'pointerdown', { pointerId: 2, clientX: 500, clientY: 200 });
      dispatchPointer(aimEl, 'pointermove', { pointerId: 2, clientX: 520, clientY: 190 });
    });

    // Finger 3 (id=3): Hold Fire; Finger 4 (id=4): Hold Auto-Aim
    act(() => {
      dispatchPointer(fireEl, 'pointerdown', { pointerId: 3 });
      dispatchPointer(autoAimEl, 'pointerdown', { pointerId: 4 });
    });

    // Stray pointerId=99 tries to interfere with stick, aim, and fire -> MUST BE IGNORED
    act(() => {
      dispatchPointer(stickEl, 'pointerup', { pointerId: 99, clientX: 100, clientY: 200 });
      dispatchPointer(aimEl, 'pointermove', { pointerId: 99, clientX: 900, clientY: 900 });
      dispatchPointer(fireEl, 'pointerup', { pointerId: 99 });
    });

    const frameAllActive = adapter.poll(1 / 60, 16);
    expect(frameAllActive.moveRight).toBeCloseTo(Math.SQRT1_2, 2);
    expect(frameAllActive.moveForward).toBeCloseTo(Math.SQRT1_2, 2);
    expect(frameAllActive.firePrimary).toBe(true);
    expect(frameAllActive.fireSecondary).toBe(true);
    expect(frameAllActive.gimbalYawDeltaRad).toBeCloseTo(
      20 * 1.5 * DEFAULT_TOUCH_SENSITIVITY,
      6,
    );
    expect(frameAllActive.gimbalPitchDeltaRad).toBeCloseTo(
      10 * 1.5 * DEFAULT_TOUCH_SENSITIVITY,
      6,
    );

    // Release Finger 3 (fire) ONLY -> stick & auto-aim remain active
    act(() => {
      dispatchPointer(fireEl, 'pointerup', { pointerId: 3 });
    });
    const afterFireRelease = adapter.poll(1 / 60, 32);
    expect(afterFireRelease.firePrimary).toBe(false);
    expect(afterFireRelease.fireSecondary).toBe(true);
    expect(afterFireRelease.moveForward).toBeGreaterThan(0.5);

    // Release Finger 1 (stick) -> stick self-centers back to exact (0, 0)
    act(() => {
      dispatchPointer(stickEl, 'pointerup', { pointerId: 1 });
      dispatchPointer(aimEl, 'pointerup', { pointerId: 2 });
      dispatchPointer(autoAimEl, 'pointerup', { pointerId: 4 });
    });
    const idle = adapter.poll(1 / 60, 48);
    expect(idle.moveForward).toBe(0);
    expect(idle.moveRight).toBe(0);
    expect(idle.firePrimary).toBe(false);
    expect(idle.fireSecondary).toBe(false);
    expect(stickEl.querySelector('[data-stick-direction-ring="active"]')).toBeNull();
  });

  it('supports capability-adaptive jump/fold, high/mid/low leg stance, spin, cap, supply O, remote H, and 1s rune hold F', () => {
    vi.useFakeTimers();
    const actions: PlayerActionKind[] = [];
    const adapter = new InputAdapter({
      callbacks: { onAction: (a) => actions.push(a) },
    });
    const layoutStore = new MobileTouchLayoutStore(createMemoryStorage());

    // 1. Wheel-legged capability: Jump + Leg Stance visible, Fold hidden
    act(() => {
      root.render(
        <MobileTouchControls
          inputAdapter={adapter}
          layoutStore={layoutStore}
          viewportSize={{ width: 844, height: 390 }}
          robotCapabilities={{ canJump: true, hasFold: false, hasLegs: true }}
        />,
      );
    });

    const jumpBtn = container.querySelector('[data-touch-id="btn-jump"]')!;
    expect(jumpBtn.getAttribute('aria-label')).toBe('跳跃');
    expect(container.querySelector('[data-touch-id="btn-fold"]')).toBeNull();
    expect(container.querySelector('[data-touch-id="btn-stance"]')).toBeTruthy();

    // Test High / Mid / Low leg stance buttons
    act(() => {
      dispatchPointer(container.querySelector('[data-stance="high"]')!, 'pointerdown', {
        pointerId: 10,
      });
    });
    expect(adapter.poll(1 / 60, 16).legStance).toBe('high');

    act(() => {
      dispatchPointer(container.querySelector('[data-stance="low"]')!, 'pointerdown', {
        pointerId: 11,
      });
    });
    expect(adapter.poll(1 / 60, 32).legStance).toBe('low');

    // Test Spin Top toggle, Supply O, Remote H, Camera cycle
    act(() => {
      dispatchPointer(container.querySelector('[data-touch-id="btn-spin"]')!, 'pointerdown', {
        pointerId: 12,
      });
      dispatchPointer(container.querySelector('[data-touch-id="btn-supply"]')!, 'pointerdown', {
        pointerId: 13,
      });
      dispatchPointer(container.querySelector('[data-touch-id="btn-remote"]')!, 'pointerdown', {
        pointerId: 14,
      });
      dispatchPointer(container.querySelector('[data-touch-id="btn-camera"]')!, 'pointerdown', {
        pointerId: 15,
      });
    });
    expect(adapter.poll(1 / 60, 48).spinTop).toBe(true);
    expect(actions).toEqual(['buy-ammo', 'buy-hp']);
    expect(adapter.getCameraMode()).toBe(2);

    // Test Power Rune 1s hold (early release cancels; 1000ms hold triggers once)
    const runeBtn = container.querySelector('[data-touch-id="btn-rune"]')!;
    act(() => {
      dispatchPointer(runeBtn, 'pointerdown', { pointerId: 16 });
      vi.advanceTimersByTime(450);
      dispatchPointer(runeBtn, 'pointerup', { pointerId: 16 });
    });
    expect(actions).not.toContain('trigger-power-rune');

    act(() => {
      dispatchPointer(runeBtn, 'pointerdown', { pointerId: 17 });
      vi.advanceTimersByTime(1100);
      dispatchPointer(runeBtn, 'pointerup', { pointerId: 17 });
    });
    expect(actions.filter((a) => a === 'trigger-power-rune')).toHaveLength(1);

    // 2. Folding capability (canJump=false, hasFold=true, hasLegs=false):
    //    btn-jump adapts text to 折叠 -> toggles to 展开, btn-stance hides
    act(() => {
      root.render(
        <MobileTouchControls
          inputAdapter={adapter}
          layoutStore={layoutStore}
          viewportSize={{ width: 844, height: 390 }}
          robotCapabilities={{ canJump: false, hasFold: true, hasLegs: false }}
        />,
      );
    });

    const adaptedFoldBtn = container.querySelector('[data-touch-id="btn-jump"]')!;
    expect(adaptedFoldBtn.getAttribute('aria-label')).toBe('折叠');
    expect(container.querySelector('[data-touch-id="btn-stance"]')).toBeNull();

    act(() => {
      dispatchPointer(adaptedFoldBtn, 'pointerdown', { pointerId: 18 });
    });
    expect(adaptedFoldBtn.getAttribute('aria-label')).toBe('展开');
    expect(adapter.getTouchState().crouchOrFold).toBe(true);
  });

  it('supports TouchLayoutEditor drag clamping, preset switching, visibility toggle, scale/sensitivity tuning & reset', () => {
    const storage = createMemoryStorage();
    const layoutStore = new MobileTouchLayoutStore(storage);
    const onClose = vi.fn();

    act(() => {
      root.render(
        <TouchLayoutEditor
          open
          onClose={onClose}
          layoutStore={layoutStore}
          viewportSize={{ width: 740, height: 360 }}
        />,
      );
    });

    // Switch preset via 1-click pill -> 四指进阶
    const fourFingerBtn = container.querySelector(
      `[data-preset-id="${BUILTIN_FOUR_FINGER_PRESET_ID}"]`,
    )!;
    act(() => {
      fourFingerBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(layoutStore.getActivePreset().id).toBe(BUILTIN_FOUR_FINGER_PRESET_ID);

    // Switch preset via 1-click pill -> 小屏紧凑
    const compactBtn = container.querySelector(
      `[data-preset-id="${BUILTIN_COMPACT_PRESET_ID}"]`,
    )!;
    act(() => {
      compactBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(layoutStore.getActivePreset().id).toBe(BUILTIN_COMPACT_PRESET_ID);

    // Drag fire button violently off the top-right edge -> stays strictly clamped inside 740x360!
    const fireWidget = container.querySelector('[data-editor-widget-id="btn-fire"]')!;
    const initialRect = resolveWidgetViewportRect(
      layoutStore.getActivePreset().widgets['btn-fire'],
      740,
      360,
    );

    act(() => {
      dispatchPointer(fireWidget, 'pointerdown', {
        pointerId: 5,
        clientX: initialRect.cx,
        clientY: initialRect.cy,
      });
      dispatchPointer(fireWidget, 'pointermove', {
        pointerId: 5,
        clientX: 4000,
        clientY: -2000,
      });
      dispatchPointer(fireWidget, 'pointerup', { pointerId: 5 });
    });

    const clampedRect = resolveWidgetViewportRect(
      layoutStore.getActivePreset().widgets['btn-fire'],
      740,
      360,
    );
    expect(clampedRect.left).toBeGreaterThanOrEqual(0);
    expect(clampedRect.top).toBeGreaterThanOrEqual(0);
    expect(clampedRect.right).toBeLessThanOrEqual(740);
    expect(clampedRect.bottom).toBeLessThanOrEqual(360);

    // Verify helper clamps drag percentages consistently for 844x390 too
    const clampedDrag = clampDragPctToViewport('move-stick', -2, 5, 1.5, 844, 390, true);
    const checkRect = resolveWidgetViewportRect(
      {
        ...layoutStore.getActivePreset().widgets['move-stick'],
        xPct: clampedDrag.xPct,
        yPct: clampedDrag.yPct,
        scale: 1.5,
      },
      844,
      390,
    );
    expect(checkRect.left).toBeGreaterThanOrEqual(0);
    expect(checkRect.bottom).toBeLessThanOrEqual(390);

    // Hide the selected fire button via toggle button
    const toggleVisBtn = container.querySelector('[data-action="toggle-visible"]')!;
    act(() => {
      toggleVisBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(layoutStore.getActivePreset().widgets['btn-fire'].visible).toBe(false);

    // Toggle snap-to-grid off
    const snapBtn = container.querySelector('[data-action="toggle-snap"]')!;
    act(() => {
      snapBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(layoutStore.getSnapToGrid()).toBe(false);

    // Reset default restores visibility and coordinates cleanly
    const resetBtn = container.querySelector('[data-action="reset-default"]')!;
    act(() => {
      resetBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(layoutStore.getActivePreset().widgets['btn-fire'].visible).toBe(true);

    // Clicking 完成 closes editor
    const doneBtn = container.querySelector('[data-action="done"]')!;
    act(() => {
      doneBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Escape key also closes editor cleanly
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('updates widget scale (0.7x-1.5x), opacity, and aim sensitivity via editor range sliders and keeps rendered DOM rects in-bounds on 844x390, 1024x768, and 740x360', () => {
    const storage = createMemoryStorage();
    const layoutStore = new MobileTouchLayoutStore(storage);
    const adapter = new InputAdapter();

    act(() => {
      root.render(
        <TouchLayoutEditor
          open
          onClose={() => {}}
          layoutStore={layoutStore}
          viewportSize={{ width: 844, height: 390 }}
        />,
      );
    });

    const setRangeValue = (input: HTMLInputElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    };

    const scaleInput = container.querySelector('input[aria-label="按键大小"]') as HTMLInputElement;
    const opacityInput = container.querySelector('input[aria-label="按键透明度"]') as HTMLInputElement;
    const sensInput = container.querySelector('input[aria-label="瞄准灵敏度"]') as HTMLInputElement;

    act(() => {
      setRangeValue(scaleInput, '1.45');
      setRangeValue(opacityInput, '0.65');
      setRangeValue(sensInput, '1.85');
    });

    expect(layoutStore.getActivePreset().widgets['btn-fire'].scale).toBeCloseTo(1.45, 2);
    expect(layoutStore.getActivePreset().widgets['btn-fire'].opacity).toBeCloseTo(0.65, 2);
    expect(layoutStore.getAimSensitivity()).toBeCloseTo(1.85, 2);

    // Push multiple controls to extreme corners at 1.5x scale, then mount MobileTouchControls across 3 landscape sizes
    act(() => {
      layoutStore.updateWidget('btn-fire', { xPct: 1, yPct: 1, scale: 1.5 });
      layoutStore.updateWidget('move-stick', { xPct: 0, yPct: 1, scale: 1.5 });
      layoutStore.updateWidget('aim-pad', { xPct: 1, yPct: 0, scale: 1.5 });
    });

    for (const vp of [
      { width: 844, height: 390 },
      { width: 1024, height: 768 },
      { width: 740, height: 360 },
    ]) {
      act(() => {
        root.render(
          <MobileTouchControls
            inputAdapter={adapter}
            layoutStore={layoutStore}
            viewportSize={vp}
            robotCapabilities={{ canJump: true, hasFold: true, hasLegs: true }}
          />,
        );
      });

      const rendered = container.querySelectorAll('[data-touch-id]');
      expect(rendered.length).toBe(ALL_MOBILE_CONTROL_IDS.length);
      for (const el of Array.from(rendered)) {
        const left = Number(el.getAttribute('data-rect-left'));
        const top = Number(el.getAttribute('data-rect-top'));
        const right = Number(el.getAttribute('data-rect-right'));
        const bottom = Number(el.getAttribute('data-rect-bottom'));
        expect(left).toBeGreaterThanOrEqual(0);
        expect(top).toBeGreaterThanOrEqual(0);
        expect(right).toBeLessThanOrEqual(vp.width);
        expect(bottom).toBeLessThanOrEqual(vp.height);
      }
    }
  });
});

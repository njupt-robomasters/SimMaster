import { useSyncExternalStore } from 'react';
import type {
  TouchControlId,
  TouchLayoutPreset,
  TouchWidgetLayout,
} from '@/contracts';

export const TOUCH_LAYOUT_STORAGE_KEY = 'simmaster.touchLayout';
export const LEGACY_TOUCH_LAYOUT_STORAGE_KEYS = [
  'simmaster.touchLayouts.v1',
  'simmaster.mobileTouchLayout.v2',
] as const;
export const TOUCH_LAYOUT_SCHEMA_VERSION = 1 as const;

export const ALL_TOUCH_CONTROL_IDS: readonly TouchControlId[] = [
  'move-stick',
  'aim-pad',
  'btn-fire',
  'btn-autoaim',
  'btn-spin',
  'btn-jump',
  'btn-fold',
  'btn-cap',
  'btn-supply',
  'btn-rune',
  'btn-camera',
];

export const TOUCH_WIDGET_BASE_SIZES: Readonly<
  Record<TouchControlId, { width: number; height: number; shape: 'stick' | 'pad' | 'button' }>
> = {
  'move-stick': { width: 136, height: 136, shape: 'stick' },
  'aim-pad': { width: 156, height: 156, shape: 'pad' },
  'btn-fire': { width: 78, height: 78, shape: 'button' },
  'btn-autoaim': { width: 60, height: 60, shape: 'button' },
  'btn-spin': { width: 58, height: 58, shape: 'button' },
  'btn-jump': { width: 58, height: 58, shape: 'button' },
  'btn-fold': { width: 54, height: 54, shape: 'button' },
  'btn-cap': { width: 58, height: 58, shape: 'button' },
  'btn-supply': { width: 52, height: 52, shape: 'button' },
  'btn-rune': { width: 52, height: 52, shape: 'button' },
  'btn-camera': { width: 50, height: 50, shape: 'button' },
};

export const BUILTIN_DEFAULT_PRESET_ID = 'default-landscape';
export const BUILTIN_CLAW_PRESET_ID = 'claw-four-finger';

export function buildDefaultLandscapeWidgets(): Record<TouchControlId, TouchWidgetLayout> {
  return {
    'move-stick': {
      id: 'move-stick',
      label: '移动摇杆',
      xPct: 0.14,
      yPct: 0.72,
      scale: 1.0,
      opacity: 0.82,
      visible: true,
    },
    'aim-pad': {
      id: 'aim-pad',
      label: '瞄准触控区',
      xPct: 0.76,
      yPct: 0.62,
      scale: 1.0,
      opacity: 0.55,
      visible: true,
    },
    'btn-fire': {
      id: 'btn-fire',
      label: '开火',
      xPct: 0.89,
      yPct: 0.74,
      scale: 1.05,
      opacity: 0.9,
      visible: true,
    },
    'btn-autoaim': {
      id: 'btn-autoaim',
      label: '自瞄',
      xPct: 0.89,
      yPct: 0.53,
      scale: 0.95,
      opacity: 0.85,
      visible: true,
    },
    'btn-spin': {
      id: 'btn-spin',
      label: '小陀螺',
      xPct: 0.71,
      yPct: 0.86,
      scale: 0.95,
      opacity: 0.85,
      visible: true,
    },
    'btn-jump': {
      id: 'btn-jump',
      label: '跳跃',
      xPct: 0.81,
      yPct: 0.86,
      scale: 0.95,
      opacity: 0.85,
      visible: true,
    },
    'btn-fold': {
      id: 'btn-fold',
      label: '折叠',
      xPct: 0.62,
      yPct: 0.86,
      scale: 0.9,
      opacity: 0.82,
      visible: true,
    },
    'btn-cap': {
      id: 'btn-cap',
      label: '超电',
      xPct: 0.27,
      yPct: 0.85,
      scale: 0.95,
      opacity: 0.85,
      visible: true,
    },
    'btn-supply': {
      id: 'btn-supply',
      label: '补给',
      xPct: 0.10,
      yPct: 0.42,
      scale: 0.9,
      opacity: 0.8,
      visible: true,
    },
    'btn-rune': {
      id: 'btn-rune',
      label: '神符',
      xPct: 0.19,
      yPct: 0.44,
      scale: 0.9,
      opacity: 0.8,
      visible: true,
    },
    'btn-camera': {
      id: 'btn-camera',
      label: '视角',
      xPct: 0.90,
      yPct: 0.34,
      scale: 0.9,
      opacity: 0.82,
      visible: true,
    },
  };
}

export function buildFourFingerClawWidgets(): Record<TouchControlId, TouchWidgetLayout> {
  const base = buildDefaultLandscapeWidgets();
  return {
    ...base,
    'move-stick': { ...base['move-stick'], xPct: 0.15, yPct: 0.74, scale: 0.95 },
    'btn-fire': { ...base['btn-fire'], xPct: 0.14, yPct: 0.28, scale: 1.05, opacity: 0.92 },
    'btn-autoaim': { ...base['btn-autoaim'], xPct: 0.86, yPct: 0.28, scale: 1.0, opacity: 0.9 },
    'aim-pad': { ...base['aim-pad'], xPct: 0.80, yPct: 0.68, scale: 1.1, opacity: 0.5 },
    'btn-spin': { ...base['btn-spin'], xPct: 0.66, yPct: 0.86, scale: 0.95 },
    'btn-jump': { ...base['btn-jump'], xPct: 0.90, yPct: 0.54, scale: 0.95 },
    'btn-cap': { ...base['btn-cap'], xPct: 0.27, yPct: 0.78, scale: 0.95 },
    'btn-camera': { ...base['btn-camera'], xPct: 0.74, yPct: 0.24, scale: 0.85 },
  };
}

export function createDefaultPresets(): TouchLayoutPreset[] {
  return [
    {
      id: BUILTIN_DEFAULT_PRESET_ID,
      name: '默认横屏',
      widgets: buildDefaultLandscapeWidgets(),
    },
    {
      id: BUILTIN_CLAW_PRESET_ID,
      name: '四指爪式',
      widgets: buildFourFingerClawWidgets(),
    },
  ];
}

export function clonePreset(preset: TouchLayoutPreset, newId?: string, newName?: string): TouchLayoutPreset {
  const widgets = {} as Record<TouchControlId, TouchWidgetLayout>;
  for (const id of ALL_TOUCH_CONTROL_IDS) {
    widgets[id] = { ...preset.widgets[id] };
  }
  return {
    id: newId ?? preset.id,
    name: newName ?? preset.name,
    widgets,
  };
}

export function clampWidgetLayout(widget: TouchWidgetLayout): TouchWidgetLayout {
  const clamp = (v: number, lo: number, hi: number, fallback: number) =>
    Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : fallback;
  return {
    id: widget.id,
    label: String(widget.label || widget.id),
    xPct: clamp(widget.xPct, 0.04, 0.96, 0.5),
    yPct: clamp(widget.yPct, 0.06, 0.94, 0.5),
    scale: clamp(widget.scale, 0.5, 2.0, 1.0),
    opacity: clamp(widget.opacity, 0.15, 1.0, 0.85),
    visible: Boolean(widget.visible),
  };
}

export interface PersistedTouchLayoutsState {
  schemaVersion: typeof TOUCH_LAYOUT_SCHEMA_VERSION;
  version: 1;
  activePresetId: string;
  presets: TouchLayoutPreset[];
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

function getDefaultStorage(): StorageLike | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    // Storage access blocked (private mode / sandbox)
  }
  return null;
}

function normalizePreset(raw: unknown, fallbackWidgets: Record<TouchControlId, TouchWidgetLayout>): TouchLayoutPreset | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === 'string' && obj.id.trim().length > 0 ? obj.id.trim() : null;
  const name = typeof obj.name === 'string' && obj.name.trim().length > 0 ? obj.name.trim() : null;
  if (!id || !name) return null;

  const rawWidgets = (obj.widgets && typeof obj.widgets === 'object'
    ? obj.widgets
    : {}) as Record<string, unknown>;
  const widgets = {} as Record<TouchControlId, TouchWidgetLayout>;
  for (const cid of ALL_TOUCH_CONTROL_IDS) {
    const candidate = rawWidgets[cid];
    if (candidate && typeof candidate === 'object') {
      const w = candidate as Partial<TouchWidgetLayout>;
      const fb = fallbackWidgets[cid];
      widgets[cid] = clampWidgetLayout({
        id: cid,
        label: typeof w.label === 'string' && w.label.trim() ? w.label : fb.label,
        xPct: typeof w.xPct === 'number' ? w.xPct : fb.xPct,
        yPct: typeof w.yPct === 'number' ? w.yPct : fb.yPct,
        scale: typeof w.scale === 'number' ? w.scale : fb.scale,
        opacity: typeof w.opacity === 'number' ? w.opacity : fb.opacity,
        visible: typeof w.visible === 'boolean' ? w.visible : fb.visible,
      });
    } else {
      widgets[cid] = { ...fallbackWidgets[cid] };
    }
  }
  return { id, name, widgets };
}

function createInitialState(): PersistedTouchLayoutsState {
  return {
    schemaVersion: TOUCH_LAYOUT_SCHEMA_VERSION,
    version: 1,
    activePresetId: BUILTIN_DEFAULT_PRESET_ID,
    presets: createDefaultPresets(),
  };
}

const V2_BUILTIN_PRESET_IDS: readonly string[] = [
  'classic-two-finger',
  'four-finger-pro',
  'compact-small',
];

function mapLegacyPresetIdToV2(id: string): string {
  if (id === BUILTIN_DEFAULT_PRESET_ID) return 'classic-two-finger';
  if (id === BUILTIN_CLAW_PRESET_ID) return 'four-finger-pro';
  return id;
}

type TouchLayoutStorageMutation =
  | { type: 'selectPreset'; presetId: string }
  | { type: 'updateWidget'; presetId: string; widgetId: TouchControlId; widget: TouchWidgetLayout }
  | { type: 'createPreset'; preset: TouchLayoutPreset }
  | { type: 'renamePreset'; presetId: string; newName: string }
  | { type: 'deletePreset'; presetId: string; nextActivePresetId: string }
  | { type: 'resetActivePreset'; presetId: string; widgets: Record<TouchControlId, TouchWidgetLayout> }
  | { type: 'resetAll' };

interface V2PresetLike {
  id: string;
  name: string;
  widgets: Record<string, unknown>;
}

interface V2EnvelopeLike extends Record<string, unknown> {
  schemaVersion?: number;
  version?: number;
  activePresetId?: string;
  presets: V2PresetLike[];
}

function parseV2Envelope(rawStr: string | null): V2EnvelopeLike | null {
  if (!rawStr) return null;
  try {
    const parsed = JSON.parse(rawStr) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    const schemaVer = typeof obj.schemaVersion === 'number' ? obj.schemaVersion : null;
    const ver = typeof obj.version === 'number' ? obj.version : null;
    const effective = schemaVer ?? ver;
    if (effective === null || effective < 2) return null;
    if (schemaVer !== null && ver !== null && schemaVer !== ver) return null;
    if (!Array.isArray(obj.presets) || obj.presets.length === 0) return null;
    return obj as V2EnvelopeLike;
  } catch {
    return null;
  }
}

export class TouchLayoutStore {
  private readonly storageKey: string;
  private storage: StorageLike | null;
  private state: PersistedTouchLayoutsState;
  private readonly listeners = new Set<() => void>();

  constructor(storage?: StorageLike | null, storageKey: string = TOUCH_LAYOUT_STORAGE_KEY) {
    this.storageKey = storageKey;
    this.storage = storage === undefined ? getDefaultStorage() : storage;
    this.state = this.loadFromStorage();
  }

  public getState(): PersistedTouchLayoutsState {
    return this.state;
  }

  public getActivePreset(): TouchLayoutPreset {
    return (
      this.state.presets.find((p) => p.id === this.state.activePresetId) ??
      this.state.presets[0] ??
      createDefaultPresets()[0]
    );
  }

  public getPresets(): readonly TouchLayoutPreset[] {
    return this.state.presets;
  }

  public subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  public selectPreset(presetId: string): boolean {
    if (!this.state.presets.some((p) => p.id === presetId)) return false;
    this.setState({ ...this.state, activePresetId: presetId }, { type: 'selectPreset', presetId });
    return true;
  }

  public updateWidget(id: TouchControlId, patch: Partial<Omit<TouchWidgetLayout, 'id'>>): void {
    const active = this.getActivePreset();
    const updatedWidget = clampWidgetLayout({ ...active.widgets[id], ...patch, id });
    const nextPresets = this.state.presets.map((p) =>
      p.id === active.id
        ? { ...p, widgets: { ...p.widgets, [id]: updatedWidget } }
        : p,
    );
    this.setState(
      { ...this.state, presets: nextPresets },
      { type: 'updateWidget', presetId: active.id, widgetId: id, widget: updatedWidget },
    );
  }

  public createPreset(name: string, copyFromActive = true): TouchLayoutPreset {
    const trimmed = name.trim() || `自定义方案 ${this.state.presets.length + 1}`;
    const base = copyFromActive ? this.getActivePreset() : createDefaultPresets()[0];
    const id = `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const nextPreset = clonePreset(base, id, trimmed);
    this.setState(
      {
        ...this.state,
        activePresetId: id,
        presets: [...this.state.presets, nextPreset],
      },
      { type: 'createPreset', preset: nextPreset },
    );
    return nextPreset;
  }

  public renamePreset(presetId: string, newName: string): boolean {
    const trimmed = newName.trim();
    if (!trimmed) return false;
    let found = false;
    const nextPresets = this.state.presets.map((p) => {
      if (p.id !== presetId) return p;
      found = true;
      return { ...p, name: trimmed };
    });
    if (!found) return false;
    this.setState(
      { ...this.state, presets: nextPresets },
      { type: 'renamePreset', presetId, newName: trimmed },
    );
    return true;
  }

  public deletePreset(presetId: string): boolean {
    if (this.state.presets.length <= 1) return false;
    if (presetId === BUILTIN_DEFAULT_PRESET_ID || V2_BUILTIN_PRESET_IDS.includes(presetId)) {
      return false;
    }
    const nextPresets = this.state.presets.filter((p) => p.id !== presetId);
    if (nextPresets.length === this.state.presets.length) return false;
    const nextActive =
      this.state.activePresetId === presetId ? nextPresets[0].id : this.state.activePresetId;
    this.setState(
      { ...this.state, activePresetId: nextActive, presets: nextPresets },
      { type: 'deletePreset', presetId, nextActivePresetId: nextActive },
    );
    return true;
  }

  public isBuiltinPreset(presetId: string): boolean {
    return (
      presetId === BUILTIN_DEFAULT_PRESET_ID ||
      presetId === BUILTIN_CLAW_PRESET_ID ||
      V2_BUILTIN_PRESET_IDS.includes(presetId)
    );
  }

  public resetActivePresetToDefault(): void {
    const active = this.getActivePreset();
    const defaults = createDefaultPresets();
    const factory =
      defaults.find((p) => p.id === active.id) ?? defaults[0];
    const resetWidgets = clonePreset(factory).widgets;
    const nextPresets = this.state.presets.map((p) =>
      p.id === active.id ? { ...p, widgets: resetWidgets } : p,
    );
    this.setState(
      { ...this.state, presets: nextPresets },
      { type: 'resetActivePreset', presetId: active.id, widgets: resetWidgets },
    );
  }

  public resetAllToDefault(): void {
    this.setState(createInitialState(), { type: 'resetAll' });
  }

  public reload(): void {
    this.state = this.loadFromStorage();
    this.notify();
  }

  private loadFromStorage(): PersistedTouchLayoutsState {
    if (!this.storage) return createInitialState();
    let rawStr: string | null = null;
    let migratedFromLegacyKey: string | null = null;

    try {
      rawStr = this.storage.getItem(this.storageKey);
      if (!rawStr && this.storageKey === TOUCH_LAYOUT_STORAGE_KEY) {
        // Prefer v2 payload over v1 when both legacy keys exist, and avoid clobbering v2 with v1
        const legacyV2 = this.storage.getItem('simmaster.mobileTouchLayout.v2');
        if (legacyV2) {
          rawStr = legacyV2;
        } else {
          const legacyV1 = this.storage.getItem('simmaster.touchLayouts.v1');
          if (legacyV1) {
            rawStr = legacyV1;
            migratedFromLegacyKey = 'simmaster.touchLayouts.v1';
          }
        }
      }
    } catch {
      return createInitialState();
    }
    if (!rawStr) return createInitialState();
    try {
      const parsed = JSON.parse(rawStr) as Partial<PersistedTouchLayoutsState>;
      const defaults = createDefaultPresets();
      const defaultWidgets = defaults[0].widgets;
      const list = Array.isArray(parsed.presets) ? parsed.presets : [];
      const presets: TouchLayoutPreset[] = [];
      const seen = new Set<string>();
      for (const item of list) {
        const normalized = normalizePreset(item, defaultWidgets);
        if (normalized && !seen.has(normalized.id)) {
          seen.add(normalized.id);
          presets.push(normalized);
        }
      }
      if (presets.length === 0) return createInitialState();
      const activePresetId =
        typeof parsed.activePresetId === 'string' && seen.has(parsed.activePresetId)
          ? parsed.activePresetId
          : presets[0].id;
      const loaded: PersistedTouchLayoutsState = {
        schemaVersion: TOUCH_LAYOUT_SCHEMA_VERSION,
        version: 1,
        activePresetId,
        presets,
      };
      if (migratedFromLegacyKey) {
        try {
          this.storage.setItem(this.storageKey, JSON.stringify(loaded));
          this.storage.removeItem?.(migratedFromLegacyKey);
        } catch {
          // Ignore storage write errors during silent migration
        }
      }
      return loaded;
    } catch {
      return createInitialState();
    }
  }

  private setState(
    next: PersistedTouchLayoutsState,
    mutation?: TouchLayoutStorageMutation,
  ): void {
    this.state = next;
    this.saveToStorage(mutation);
    this.notify();
  }

  private readLiveV2Envelope(): { envelope: V2EnvelopeLike; fromLegacyV2Key: boolean } | null {
    if (!this.storage) return null;
    try {
      const primary = parseV2Envelope(this.storage.getItem(this.storageKey));
      if (primary) return { envelope: primary, fromLegacyV2Key: false };
      if (this.storageKey === TOUCH_LAYOUT_STORAGE_KEY) {
        const legacy = parseV2Envelope(this.storage.getItem('simmaster.mobileTouchLayout.v2'));
        if (legacy) return { envelope: legacy, fromLegacyV2Key: true };
      }
    } catch {
      // Ignore storage read failures
    }
    return null;
  }

  private saveToStorage(mutation?: TouchLayoutStorageMutation): void {
    if (!this.storage) return;
    try {
      // Never downgrade or clobber a schemaVersion >= 2 payload owned by MobileTouchLayoutStore.
      // When v2 data exists under the shared storage key, patch ONLY the targeted preset/widget
      // inside the v2 envelope while preserving schemaVersion, aimSensitivity, stickDeadzone,
      // snapToGrid, v2-only widgets (btn-remote, btn-stance), and all v2/custom presets.
      const liveV2 = this.readLiveV2Envelope();
      if (liveV2) {
        const { envelope, fromLegacyV2Key } = liveV2;
        const v2Presets: V2PresetLike[] = envelope.presets
          .filter((p): p is V2PresetLike => Boolean(p && typeof p === 'object' && typeof p.id === 'string'))
          .map((p) => ({
            ...p,
            widgets:
              p.widgets && typeof p.widgets === 'object'
                ? { ...(p.widgets as Record<string, unknown>) }
                : {},
          }));

        const findPresetIndex = (rawId: string): number => {
          const direct = v2Presets.findIndex((p) => p.id === rawId);
          if (direct >= 0) return direct;
          const mapped = mapLegacyPresetIdToV2(rawId);
          return v2Presets.findIndex((p) => p.id === mapped);
        };

        let nextActiveId =
          typeof envelope.activePresetId === 'string'
            ? envelope.activePresetId
            : v2Presets[0]?.id ?? 'classic-two-finger';

        if (mutation) {
          switch (mutation.type) {
            case 'selectPreset': {
              const idx = findPresetIndex(mutation.presetId);
              if (idx >= 0) nextActiveId = v2Presets[idx].id;
              break;
            }
            case 'updateWidget': {
              const idx = findPresetIndex(mutation.presetId);
              if (idx >= 0) {
                v2Presets[idx].widgets[mutation.widgetId] = { ...mutation.widget };
              }
              break;
            }
            case 'createPreset': {
              const activeIdx = findPresetIndex(nextActiveId);
              const baseV2Widgets = activeIdx >= 0 ? v2Presets[activeIdx].widgets : {};
              v2Presets.push({
                id: mutation.preset.id,
                name: mutation.preset.name,
                widgets: {
                  ...baseV2Widgets,
                  ...mutation.preset.widgets,
                },
              });
              nextActiveId = mutation.preset.id;
              break;
            }
            case 'renamePreset': {
              const idx = findPresetIndex(mutation.presetId);
              if (idx >= 0 && !V2_BUILTIN_PRESET_IDS.includes(v2Presets[idx].id)) {
                v2Presets[idx].name = mutation.newName;
              }
              break;
            }
            case 'deletePreset': {
              const idx = findPresetIndex(mutation.presetId);
              if (
                idx >= 0 &&
                v2Presets.length > 1 &&
                !V2_BUILTIN_PRESET_IDS.includes(v2Presets[idx].id)
              ) {
                const removedId = v2Presets[idx].id;
                v2Presets.splice(idx, 1);
                if (nextActiveId === removedId) {
                  const fallbackIdx = findPresetIndex(mutation.nextActivePresetId);
                  nextActiveId = fallbackIdx >= 0 ? v2Presets[fallbackIdx].id : v2Presets[0].id;
                }
              }
              break;
            }
            case 'resetActivePreset': {
              const idx = findPresetIndex(mutation.presetId);
              if (idx >= 0) {
                v2Presets[idx].widgets = {
                  ...v2Presets[idx].widgets,
                  ...mutation.widgets,
                };
              }
              break;
            }
            case 'resetAll': {
              // Preserve the v2 schema and v2-only fields intact rather than downgrading to v1.
              break;
            }
          }
        }

        const merged: V2EnvelopeLike = {
          ...envelope,
          schemaVersion: typeof envelope.schemaVersion === 'number' ? envelope.schemaVersion : 2,
          version: typeof envelope.version === 'number' ? envelope.version : 2,
          activePresetId: nextActiveId,
          presets: v2Presets,
        };
        this.storage.setItem(this.storageKey, JSON.stringify(merged));
        if (fromLegacyV2Key) {
          this.storage.removeItem?.('simmaster.mobileTouchLayout.v2');
        }
        return;
      }

      this.storage.setItem(this.storageKey, JSON.stringify(this.state));
    } catch {
      // Ignore storage quota errors
    }
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

export const touchLayoutStore = new TouchLayoutStore();

export function useTouchLayout(store: TouchLayoutStore = touchLayoutStore) {
  const state = useSyncExternalStore(
    store.subscribe,
    () => store.getState(),
    () => store.getState(),
  );
  const activePreset =
    state.presets.find((p) => p.id === state.activePresetId) ?? state.presets[0];
  return {
    state,
    activePreset,
    presets: state.presets,
    selectPreset: (id: string) => store.selectPreset(id),
    updateWidget: (id: TouchControlId, patch: Partial<Omit<TouchWidgetLayout, 'id'>>) =>
      store.updateWidget(id, patch),
    createPreset: (name: string, copyFromActive?: boolean) =>
      store.createPreset(name, copyFromActive),
    renamePreset: (id: string, name: string) => store.renamePreset(id, name),
    deletePreset: (id: string) => store.deletePreset(id),
    resetActivePresetToDefault: () => store.resetActivePresetToDefault(),
    resetAllToDefault: () => store.resetAllToDefault(),
    isBuiltinPreset: (id: string) => store.isBuiltinPreset(id),
  };
}

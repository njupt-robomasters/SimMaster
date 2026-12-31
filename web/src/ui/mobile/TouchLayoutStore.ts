import { useSyncExternalStore } from 'react';
import type {
  TouchControlId,
  TouchLayoutPreset,
  TouchWidgetLayout,
} from '@/contracts';
import {
  BUILTIN_CLAW_PRESET_ID,
  BUILTIN_DEFAULT_PRESET_ID,
  BUILTIN_MOBILE_PRESET_IDS,
  clampWidgetLayout,
  clonePreset,
  createDefaultPresets,
} from './touchPresets';
import { TOUCH_LAYOUT_STORAGE_KEY, getDefaultStorage, type StorageLike } from './touchLayoutStorage';
import {
  createInitialLegacyLayout,
  loadLegacyLayout,
  saveLegacyLayout,
  type PersistedTouchLayoutsState,
  type TouchLayoutStorageMutation,
} from './legacyLayoutStorage';

export {
  ALL_TOUCH_CONTROL_IDS,
  BUILTIN_CLAW_PRESET_ID,
  BUILTIN_DEFAULT_PRESET_ID,
  TOUCH_WIDGET_BASE_SIZES,
  buildDefaultLandscapeWidgets,
  buildFourFingerClawWidgets,
  clampWidgetLayout,
  clonePreset,
  createDefaultPresets,
} from './touchPresets';
export { TOUCH_LAYOUT_STORAGE_KEY, TOUCH_LAYOUT_SCHEMA_VERSION, type StorageLike } from './touchLayoutStorage';
export {
  LEGACY_TOUCH_LAYOUT_STORAGE_KEYS,
  type PersistedTouchLayoutsState,
} from './legacyLayoutStorage';

export class TouchLayoutStore {
  private readonly storageKey: string;
  private readonly storage: StorageLike | null;
  private state: PersistedTouchLayoutsState;
  private readonly listeners = new Set<() => void>();

  constructor(storage?: StorageLike | null, storageKey: string = TOUCH_LAYOUT_STORAGE_KEY) {
    this.storageKey = storageKey;
    this.storage = storage === undefined ? getDefaultStorage() : storage;
    this.state = loadLegacyLayout(this.storage, this.storageKey);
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
    if (presetId === BUILTIN_DEFAULT_PRESET_ID || BUILTIN_MOBILE_PRESET_IDS.includes(presetId)) {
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
      BUILTIN_MOBILE_PRESET_IDS.includes(presetId)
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
    this.setState(createInitialLegacyLayout(), { type: 'resetAll' });
  }

  public reload(): void {
    this.state = loadLegacyLayout(this.storage, this.storageKey);
    this.notify();
  }

  private setState(next: PersistedTouchLayoutsState, mutation: TouchLayoutStorageMutation): void {
    this.state = next;
    saveLegacyLayout(this.storage, this.storageKey, next, mutation);
    this.notify();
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

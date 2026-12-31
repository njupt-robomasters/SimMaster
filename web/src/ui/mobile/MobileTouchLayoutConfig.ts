import { useSyncExternalStore } from 'react';
import {
  AIM_SENSITIVITY_DEFAULT,
  STICK_DEADZONE_DEFAULT,
  clampAimSensitivity,
  clampMobileWidgetLayout,
  clampStickDeadzone,
  type MobileTouchControlId,
  type MobileTouchWidgetLayout,
} from './touchGeometry';
import {
  BUILTIN_MOBILE_PRESET_IDS,
  cloneMobilePreset,
  createBuiltinMobilePresets,
  type MobileTouchLayoutPreset,
} from './touchPresets';
import { getDefaultStorage, writeLayout, type StorageLike } from './touchLayoutStorage';
import {
  MOBILE_TOUCH_LAYOUT_STORAGE_KEY,
  createInitialMobileLayoutState,
  loadMobileLayout,
  type PersistedMobileTouchLayoutState,
} from './mobileLayoutStorage';

export * from './touchGeometry';
export {
  BUILTIN_CLASSIC_PRESET_ID,
  BUILTIN_COMPACT_PRESET_ID,
  BUILTIN_FOUR_FINGER_PRESET_ID,
  BUILTIN_MOBILE_PRESET_IDS,
  buildClassicTwoFingerWidgets,
  buildCompactSmallWidgets,
  buildFourFingerProWidgets,
  cloneMobilePreset,
  createBuiltinMobilePresets,
  type MobileTouchLayoutPreset,
} from './touchPresets';
export {
  LEGACY_MOBILE_TOUCH_LAYOUT_STORAGE_KEYS,
  MOBILE_TOUCH_LAYOUT_SCHEMA_VERSION,
} from './touchLayoutStorage';
export {
  MOBILE_TOUCH_LAYOUT_STORAGE_KEY,
  MOBILE_TOUCH_LAYOUT_VERSION,
  createInitialMobileLayoutState,
  type PersistedMobileTouchLayoutState,
} from './mobileLayoutStorage';

export class MobileTouchLayoutStore {
  private readonly storageKey: string;
  private readonly storage: StorageLike | null;
  private state: PersistedMobileTouchLayoutState;
  private readonly listeners = new Set<() => void>();

  constructor(
    storage?: StorageLike | null,
    storageKey: string = MOBILE_TOUCH_LAYOUT_STORAGE_KEY,
  ) {
    this.storageKey = storageKey;
    this.storage = storage === undefined ? getDefaultStorage() : storage;
    this.state = loadMobileLayout(this.storage, this.storageKey);
  }

  public getState(): PersistedMobileTouchLayoutState {
    return this.state;
  }

  public getPresets(): readonly MobileTouchLayoutPreset[] {
    return this.state.presets;
  }

  public getActivePreset(): MobileTouchLayoutPreset {
    return (
      this.state.presets.find((p) => p.id === this.state.activePresetId) ??
      this.state.presets[0] ??
      createBuiltinMobilePresets()[0]
    );
  }

  public getAimSensitivity(): number {
    return this.state.aimSensitivity;
  }

  public getStickDeadzone(): number {
    return this.state.stickDeadzone;
  }

  public getSnapToGrid(): boolean {
    return this.state.snapToGrid;
  }

  public subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  public selectPreset(presetId: string): boolean {
    if (!this.state.presets.some((p) => p.id === presetId)) return false;
    this.setState({ ...this.state, activePresetId: presetId });
    return true;
  }

  public updateWidget(
    id: MobileTouchControlId,
    patch: Partial<Omit<MobileTouchWidgetLayout, 'id'>>,
  ): void {
    const active = this.getActivePreset();
    const updated = clampMobileWidgetLayout({ ...active.widgets[id], ...patch, id });
    const nextPresets = this.state.presets.map((preset) =>
      preset.id === active.id
        ? { ...preset, widgets: { ...preset.widgets, [id]: updated } }
        : preset,
    );
    this.setState({ ...this.state, presets: nextPresets });
  }

  public setAimSensitivity(value: number): void {
    this.setState({
      ...this.state,
      aimSensitivity: clampAimSensitivity(value),
    });
  }

  public setStickDeadzone(value: number): void {
    this.setState({
      ...this.state,
      stickDeadzone: clampStickDeadzone(value),
    });
  }

  public setSnapToGrid(enabled: boolean): void {
    this.setState({
      ...this.state,
      snapToGrid: Boolean(enabled),
    });
  }

  public createPreset(name: string, copyFromActive = true): MobileTouchLayoutPreset {
    const trimmed = name.trim() || `自定义方案 ${this.state.presets.length + 1}`;
    const source = copyFromActive ? this.getActivePreset() : createBuiltinMobilePresets()[0];
    const id = `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const nextPreset = cloneMobilePreset(source, id, trimmed);
    this.setState({
      ...this.state,
      activePresetId: id,
      presets: [...this.state.presets, nextPreset],
    });
    return nextPreset;
  }

  public deletePreset(presetId: string): boolean {
    if (this.isBuiltinPreset(presetId)) return false;
    const nextPresets = this.state.presets.filter((p) => p.id !== presetId);
    if (nextPresets.length === this.state.presets.length || nextPresets.length === 0) return false;
    const nextActive =
      this.state.activePresetId === presetId ? nextPresets[0].id : this.state.activePresetId;
    this.setState({ ...this.state, activePresetId: nextActive, presets: nextPresets });
    return true;
  }

  public isBuiltinPreset(presetId: string): boolean {
    return BUILTIN_MOBILE_PRESET_IDS.includes(presetId);
  }

  public resetActivePresetToDefault(): void {
    const active = this.getActivePreset();
    const builtins = createBuiltinMobilePresets();
    const factory = builtins.find((p) => p.id === active.id) ?? builtins[0];
    const resetWidgets = cloneMobilePreset(factory).widgets;
    const nextPresets = this.state.presets.map((preset) =>
      preset.id === active.id ? { ...preset, widgets: resetWidgets } : preset,
    );
    this.setState({
      ...this.state,
      aimSensitivity: AIM_SENSITIVITY_DEFAULT,
      stickDeadzone: STICK_DEADZONE_DEFAULT,
      presets: nextPresets,
    });
  }

  public resetAllToDefault(): void {
    this.setState(createInitialMobileLayoutState());
  }

  public reload(): void {
    this.state = loadMobileLayout(this.storage, this.storageKey);
    this.notify();
  }

  private setState(next: PersistedMobileTouchLayoutState): void {
    this.state = next;
    writeLayout(this.storage, this.storageKey, next);
    this.notify();
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }
}

export const mobileTouchLayoutStore = new MobileTouchLayoutStore();

export function useMobileTouchLayout(store: MobileTouchLayoutStore = mobileTouchLayoutStore) {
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
    aimSensitivity: state.aimSensitivity,
    stickDeadzone: state.stickDeadzone,
    snapToGrid: state.snapToGrid,
    selectPreset: (id: string) => store.selectPreset(id),
    updateWidget: (
      id: MobileTouchControlId,
      patch: Partial<Omit<MobileTouchWidgetLayout, 'id'>>,
    ) => store.updateWidget(id, patch),
    setAimSensitivity: (value: number) => store.setAimSensitivity(value),
    setStickDeadzone: (value: number) => store.setStickDeadzone(value),
    setSnapToGrid: (enabled: boolean) => store.setSnapToGrid(enabled),
    createPreset: (name: string, copyFromActive?: boolean) =>
      store.createPreset(name, copyFromActive),
    deletePreset: (id: string) => store.deletePreset(id),
    resetActivePresetToDefault: () => store.resetActivePresetToDefault(),
    resetAllToDefault: () => store.resetAllToDefault(),
    isBuiltinPreset: (id: string) => store.isBuiltinPreset(id),
  };
}

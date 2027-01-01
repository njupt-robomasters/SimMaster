import {
  AIM_SENSITIVITY_DEFAULT,
  ALL_MOBILE_CONTROL_IDS,
  STICK_DEADZONE_DEFAULT,
  clampAimSensitivity,
  clampMobileWidgetLayout,
  clampStickDeadzone,
} from './touchGeometry';
import {
  BUILTIN_CLASSIC_PRESET_ID,
  createBuiltinMobilePresets,
  mapLegacyPresetId,
  type MobileTouchLayoutPreset,
} from './touchPresets';
import {
  LEGACY_MOBILE_TOUCH_LAYOUT_STORAGE_KEYS,
  LEGACY_V1_KEY,
  MOBILE_TOUCH_LAYOUT_SCHEMA_VERSION,
  TOUCH_LAYOUT_SCHEMA_VERSION,
  TOUCH_LAYOUT_STORAGE_KEY,
  layoutVersion,
  readLayout,
  readPreset,
  restoreWidgets,
  writeLayout,
  type StorageLike,
  type StoredLayout,
} from './touchLayoutStorage';

export const MOBILE_TOUCH_LAYOUT_STORAGE_KEY = TOUCH_LAYOUT_STORAGE_KEY;
export const MOBILE_TOUCH_LAYOUT_VERSION = MOBILE_TOUCH_LAYOUT_SCHEMA_VERSION;

export interface PersistedMobileTouchLayoutState {
  schemaVersion: typeof MOBILE_TOUCH_LAYOUT_SCHEMA_VERSION;
  version: typeof MOBILE_TOUCH_LAYOUT_VERSION;
  activePresetId: string;
  aimSensitivity: number;
  stickDeadzone: number;
  snapToGrid: boolean;
  presets: MobileTouchLayoutPreset[];
}

export function createInitialMobileLayoutState(): PersistedMobileTouchLayoutState {
  return {
    schemaVersion: MOBILE_TOUCH_LAYOUT_SCHEMA_VERSION,
    version: MOBILE_TOUCH_LAYOUT_VERSION,
    activePresetId: BUILTIN_CLASSIC_PRESET_ID,
    aimSensitivity: AIM_SENSITIVITY_DEFAULT,
    stickDeadzone: STICK_DEADZONE_DEFAULT,
    snapToGrid: true,
    presets: createBuiltinMobilePresets(),
  };
}

function restoreMobileLayout(layout: StoredLayout, upgrade: boolean): PersistedMobileTouchLayoutState {
  const defaults = createInitialMobileLayoutState();
  const builtins = new Map(defaults.presets.map((preset) => [preset.id, preset]));
  const stored = new Map<string, MobileTouchLayoutPreset>();
  const resolveId = (id: string) => upgrade ? mapLegacyPresetId(id) : id;
  for (const item of layout.presets) {
    const preset = readPreset(item);
    if (!preset) continue;
    const id = resolveId(preset.id);
    if (stored.has(id)) continue;
    const fallback = builtins.get(id) ?? defaults.presets[0];
    const widgets = restoreWidgets(
      ALL_MOBILE_CONTROL_IDS, preset.widgets, fallback.widgets, clampMobileWidgetLayout,
    );
    stored.set(id, { id, name: preset.name, widgets });
  }

  // Built-in names and order are fixed. Keep edited widgets and append custom presets in order.
  const presets = defaults.presets.map((preset) => {
    const saved = stored.get(preset.id);
    return saved ? { ...preset, widgets: saved.widgets } : preset;
  });
  for (const preset of stored.values()) {
    if (!builtins.has(preset.id)) presets.push(preset);
  }

  const activeId = typeof layout.activePresetId === 'string' ? resolveId(layout.activePresetId) : '';
  return {
    ...defaults,
    activePresetId: presets.some((preset) => preset.id === activeId) ? activeId : defaults.activePresetId,
    aimSensitivity: clampAimSensitivity(
      typeof layout.aimSensitivity === 'number' ? layout.aimSensitivity : defaults.aimSensitivity,
    ),
    stickDeadzone: clampStickDeadzone(
      typeof layout.stickDeadzone === 'number' ? layout.stickDeadzone : defaults.stickDeadzone,
    ),
    snapToGrid: typeof layout.snapToGrid === 'boolean' ? layout.snapToGrid : defaults.snapToGrid,
    presets,
  };
}

export function loadMobileLayout(
  storage: StorageLike | null,
  key: string,
): PersistedMobileTouchLayoutState {
  if (!storage) return createInitialMobileLayoutState();
  const record = readLayout(storage, key);
  if (!record) return createInitialMobileLayoutState();

  const { layout, sourceKey } = record;
  const version = layoutVersion(layout);
  if (version !== TOUCH_LAYOUT_SCHEMA_VERSION && version !== MOBILE_TOUCH_LAYOUT_SCHEMA_VERSION) {
    return createInitialMobileLayoutState();
  }
  const upgrade = version === TOUCH_LAYOUT_SCHEMA_VERSION || (sourceKey !== key && sourceKey === LEGACY_V1_KEY);
  const loaded = restoreMobileLayout(layout, upgrade);
  const shared = key === MOBILE_TOUCH_LAYOUT_STORAGE_KEY;
  if (sourceKey !== key || upgrade) {
    writeLayout(storage, key, loaded, shared ? LEGACY_MOBILE_TOUCH_LAYOUT_STORAGE_KEYS : []);
  } else if (shared) {
    try {
      for (const legacyKey of LEGACY_MOBILE_TOUCH_LAYOUT_STORAGE_KEYS) {
        if (storage.getItem(legacyKey) !== null) storage.removeItem?.(legacyKey);
      }
    } catch {
      // Stale keys do not affect a valid primary layout.
    }
  }
  return loaded;
}

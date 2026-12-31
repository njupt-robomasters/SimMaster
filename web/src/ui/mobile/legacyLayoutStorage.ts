import type { TouchControlId, TouchLayoutPreset, TouchWidgetLayout } from '@/contracts';
import {
  ALL_TOUCH_CONTROL_IDS,
  BUILTIN_CLASSIC_PRESET_ID,
  BUILTIN_DEFAULT_PRESET_ID,
  BUILTIN_MOBILE_PRESET_IDS,
  clampWidgetLayout,
  createDefaultPresets,
  mapLegacyPresetId,
} from './touchPresets';
import {
  LEGACY_V1_KEY,
  LEGACY_V2_KEY,
  MOBILE_TOUCH_LAYOUT_SCHEMA_VERSION,
  TOUCH_LAYOUT_SCHEMA_VERSION,
  TOUCH_LAYOUT_STORAGE_KEY,
  isRecord,
  layoutVersion,
  parseLayout,
  readLayout,
  readPreset,
  restoreWidgets,
  writeLayout,
  type StorageLike,
  type StoredLayout,
} from './touchLayoutStorage';

export const LEGACY_TOUCH_LAYOUT_STORAGE_KEYS = [LEGACY_V1_KEY, LEGACY_V2_KEY] as const;

export interface PersistedTouchLayoutsState {
  schemaVersion: typeof TOUCH_LAYOUT_SCHEMA_VERSION;
  version: typeof TOUCH_LAYOUT_SCHEMA_VERSION;
  activePresetId: string;
  presets: TouchLayoutPreset[];
}

export type TouchLayoutStorageMutation =
  | { type: 'selectPreset'; presetId: string }
  | { type: 'updateWidget'; presetId: string; widgetId: TouchControlId; widget: TouchWidgetLayout }
  | { type: 'createPreset'; preset: TouchLayoutPreset }
  | { type: 'renamePreset'; presetId: string; newName: string }
  | { type: 'deletePreset'; presetId: string; nextActivePresetId: string }
  | { type: 'resetActivePreset'; presetId: string; widgets: Record<TouchControlId, TouchWidgetLayout> }
  | { type: 'resetAll' };

export function createInitialLegacyLayout(): PersistedTouchLayoutsState {
  return {
    schemaVersion: TOUCH_LAYOUT_SCHEMA_VERSION,
    version: TOUCH_LAYOUT_SCHEMA_VERSION,
    activePresetId: BUILTIN_DEFAULT_PRESET_ID,
    presets: createDefaultPresets(),
  };
}

export function loadLegacyLayout(storage: StorageLike | null, key: string): PersistedTouchLayoutsState {
  const defaults = createInitialLegacyLayout();
  const record = storage && readLayout(storage, key);
  if (!record) return defaults;
  const { layout, sourceKey } = record;
  const seen = new Set<string>();
  const presets: TouchLayoutPreset[] = [];
  for (const item of layout.presets) {
    const preset = readPreset(item);
    if (!preset || seen.has(preset.id)) continue;
    seen.add(preset.id);
    const widgets = restoreWidgets(
      ALL_TOUCH_CONTROL_IDS, preset.widgets, defaults.presets[0].widgets, clampWidgetLayout,
    );
    presets.push({ ...preset, widgets });
  }
  if (!presets.length) return defaults;
  const activePresetId = typeof layout.activePresetId === 'string' && seen.has(layout.activePresetId)
    ? layout.activePresetId
    : presets[0].id;
  const loaded = { ...defaults, activePresetId, presets };
  if (sourceKey !== key && sourceKey === LEGACY_V1_KEY) {
    writeLayout(storage, key, loaded, [sourceKey]);
  }
  return loaded;
}

function readLiveMobileLayout(storage: StorageLike, key: string) {
  // This store may predate a mobile write. Read the latest envelope on every mutation.
  const keys = key === TOUCH_LAYOUT_STORAGE_KEY ? [key, LEGACY_V2_KEY] : [key];
  try {
    for (const sourceKey of keys) {
      const layout = parseLayout(storage.getItem(sourceKey));
      if (layout && (layoutVersion(layout) ?? 0) >= MOBILE_TOUCH_LAYOUT_SCHEMA_VERSION) {
        return { layout, sourceKey };
      }
    }
  } catch {
    return null;
  }
  return null;
}

interface MobilePresetRecord extends Record<string, unknown> {
  id: string;
  widgets: Record<string, unknown>;
}

// Patch only the requested v1 change. Mobile tuning, additional widgets and unknown fields survive.
function applyLegacyChange(layout: StoredLayout, change: TouchLayoutStorageMutation): StoredLayout {
  const presets: MobilePresetRecord[] = [];
  for (const item of layout.presets) {
    if (!isRecord(item) || typeof item.id !== 'string') continue;
    const widgets = isRecord(item.widgets) ? { ...item.widgets } : {};
    presets.push({ ...item, id: item.id, widgets });
  }
  const find = (id: string) => presets.find((preset) => preset.id === id)
    ?? presets.find((preset) => preset.id === mapLegacyPresetId(id));
  let activePresetId = typeof layout.activePresetId === 'string'
    ? layout.activePresetId
    : presets[0]?.id ?? BUILTIN_CLASSIC_PRESET_ID;

  const target = 'presetId' in change ? find(change.presetId) : undefined;
  switch (change.type) {
    case 'selectPreset':
      if (target) activePresetId = target.id;
      break;
    case 'updateWidget':
      if (target) target.widgets[change.widgetId] = { ...change.widget };
      break;
    case 'createPreset': {
      const base = find(activePresetId);
      presets.push({
        id: change.preset.id,
        name: change.preset.name,
        widgets: { ...base?.widgets, ...change.preset.widgets },
      });
      activePresetId = change.preset.id;
      break;
    }
    case 'renamePreset':
      if (target && !BUILTIN_MOBILE_PRESET_IDS.includes(target.id)) target.name = change.newName;
      break;
    case 'deletePreset':
      if (target && presets.length > 1 && !BUILTIN_MOBILE_PRESET_IDS.includes(target.id)) {
        presets.splice(presets.indexOf(target), 1);
        if (activePresetId === target.id) {
          activePresetId = find(change.nextActivePresetId)?.id ?? presets[0].id;
        }
      }
      break;
    case 'resetActivePreset':
      if (target) target.widgets = { ...target.widgets, ...change.widgets };
      break;
    case 'resetAll':
      // A legacy reset only resets its local view when the newer store owns the key.
      break;
  }
  return {
    ...layout,
    schemaVersion: typeof layout.schemaVersion === 'number' ? layout.schemaVersion : MOBILE_TOUCH_LAYOUT_SCHEMA_VERSION,
    version: typeof layout.version === 'number' ? layout.version : MOBILE_TOUCH_LAYOUT_SCHEMA_VERSION,
    activePresetId,
    presets,
  };
}

export function saveLegacyLayout(
  storage: StorageLike | null,
  key: string,
  state: PersistedTouchLayoutsState,
  change: TouchLayoutStorageMutation,
): void {
  if (!storage) return;
  const live = readLiveMobileLayout(storage, key);
  if (!live) {
    writeLayout(storage, key, state);
    return;
  }
  const merged = applyLegacyChange(live.layout, change);
  writeLayout(storage, key, merged, live.sourceKey === key ? [] : [live.sourceKey]);
}

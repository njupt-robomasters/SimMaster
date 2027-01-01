import type { MobileTouchControlId, MobileTouchWidgetLayout } from './touchGeometry';

export const TOUCH_LAYOUT_STORAGE_KEY = 'simmaster.touchLayout';
export const LEGACY_V1_KEY = 'simmaster.touchLayouts.v1';
export const LEGACY_V2_KEY = 'simmaster.mobileTouchLayout.v2';
export const LEGACY_MOBILE_TOUCH_LAYOUT_STORAGE_KEYS = [LEGACY_V2_KEY, LEGACY_V1_KEY] as const;
export const TOUCH_LAYOUT_SCHEMA_VERSION = 1 as const;
export const MOBILE_TOUCH_LAYOUT_SCHEMA_VERSION = 2 as const;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export function getDefaultStorage(): StorageLike | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage ?? null;
  } catch {
    // Browsers may block access to localStorage.
    return null;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

export interface StoredLayout extends Record<string, unknown> {
  presets: unknown[];
}

export function parseLayout(raw: string | null): StoredLayout | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value) || !Array.isArray(value.presets) || !value.presets.length) return null;
    return { ...value, presets: value.presets };
  } catch {
    return null;
  }
}

export function layoutVersion(layout: StoredLayout): number | null {
  const schema = typeof layout.schemaVersion === 'number' ? layout.schemaVersion : null;
  const version = typeof layout.version === 'number' ? layout.version : null;
  if (schema !== null && version !== null && schema !== version) return null;
  return schema ?? version;
}

// Both stores prefer the newer legacy key, but only the mobile store migrates it on read.
export function readLayout(storage: StorageLike, key: string) {
  try {
    let raw = storage.getItem(key);
    let sourceKey = key;
    if (!raw && key === TOUCH_LAYOUT_STORAGE_KEY) {
      for (const legacyKey of LEGACY_MOBILE_TOUCH_LAYOUT_STORAGE_KEYS) {
        raw = storage.getItem(legacyKey);
        if (raw) {
          sourceKey = legacyKey;
          break;
        }
      }
    }
    const layout = parseLayout(raw);
    return layout ? { layout, sourceKey } : null;
  } catch {
    return null;
  }
}

export function writeLayout(
  storage: StorageLike | null,
  key: string,
  layout: Pick<StoredLayout, 'presets'>,
  obsoleteKeys: readonly string[] = [],
): void {
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify(layout));
    // Never remove the source of a migration before the new layout is stored.
    for (const obsolete of obsoleteKeys) storage.removeItem?.(obsolete);
  } catch {
    // A restricted or full storage must leave the in-memory layout usable.
  }
}

export function readPreset(value: unknown) {
  if (!isRecord(value)) return null;
  const id = typeof value.id === 'string' ? value.id.trim() : '';
  const name = typeof value.name === 'string' ? value.name.trim() : '';
  if (!id || !name) return null;
  return { id, name, widgets: isRecord(value.widgets) ? value.widgets : {} };
}

type Widget<Id extends MobileTouchControlId> = Omit<MobileTouchWidgetLayout, 'id'> & { id: Id };

export function restoreWidgets<Id extends MobileTouchControlId>(
  ids: readonly Id[],
  raw: Record<string, unknown>,
  defaults: Record<Id, Widget<Id>>,
  clamp: (widget: Widget<Id>) => Widget<Id>,
): Record<Id, Widget<Id>> {
  const widgets = {} as Record<Id, Widget<Id>>;
  for (const id of ids) {
    const fallback = defaults[id];
    const item = raw[id];
    if (!isRecord(item)) {
      widgets[id] = { ...fallback };
      continue;
    }
    widgets[id] = clamp({
      id,
      label: typeof item.label === 'string' && item.label.trim() ? item.label : fallback.label,
      xPct: typeof item.xPct === 'number' ? item.xPct : fallback.xPct,
      yPct: typeof item.yPct === 'number' ? item.yPct : fallback.yPct,
      scale: typeof item.scale === 'number' ? item.scale : fallback.scale,
      opacity: typeof item.opacity === 'number' ? item.opacity : fallback.opacity,
      visible: typeof item.visible === 'boolean' ? item.visible : fallback.visible,
    });
  }
  return widgets;
}

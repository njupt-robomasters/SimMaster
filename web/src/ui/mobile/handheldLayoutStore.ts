import {
  clampAimSensitivity, clampStickDeadzone,
  WIDGET_OPACITY_MIN, WIDGET_OPACITY_MAX, WIDGET_SCALE_MIN, WIDGET_SCALE_MAX,
} from './touchGeometry';
import { getDefaultStorage, isRecord, layoutVersion, readLayout, writeLayout, type StorageLike } from './touchLayoutStorage';
import {
  defaultHandheldPreset, isValidHandheldControlId,
  type HandheldAdjustment, type HandheldPreset, type HandheldPresetId,
} from './handheldLayout';

export const HANDHELD_LAYOUT_KEY = 'simmaster.handheldTouchLayout.v1';

export interface HandheldLayout {
  version: 1;
  activePresetId: HandheldPresetId;
  presets: [HandheldPreset, HandheldPreset];
}

export function activeHandheldPreset(layout: HandheldLayout): HandheldPreset {
  return layout.presets[layout.activePresetId === 'three' ? 1 : 0];
}

export function replaceHandheldPreset(layout: HandheldLayout, preset: HandheldPreset): HandheldLayout {
  const [two, three] = layout.presets;
  return { ...layout, presets: preset.id === 'two' ? [preset, three] : [two, preset] };
}

function numberInRange(value: unknown, min: number, max: number) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : undefined;
}

function readPreset(id: HandheldPresetId, presets: unknown[]): HandheldPreset {
  const preset = defaultHandheldPreset(id);
  const data = presets.find((item) => isRecord(item) && item.id === id);
  if (!isRecord(data)) return preset;
  if (typeof data.aimSensitivity === 'number') preset.aimSensitivity = clampAimSensitivity(data.aimSensitivity);
  if (typeof data.stickDeadzone === 'number') preset.stickDeadzone = clampStickDeadzone(data.stickDeadzone);
  if (!isRecord(data.widgets)) return preset;

  // Keep valid core controls and dynamic `action:<id>` overrides; silently drop stale legacy keys.
  for (const [key, item] of Object.entries(data.widgets)) {
    if (!isValidHandheldControlId(key) || !isRecord(item)) continue;
    const adjustment: HandheldAdjustment = {
      xPct: numberInRange(item.xPct, 0, 1),
      yPct: numberInRange(item.yPct, 0, 1),
      scale: numberInRange(item.scale, WIDGET_SCALE_MIN, WIDGET_SCALE_MAX),
      opacity: numberInRange(item.opacity, WIDGET_OPACITY_MIN, WIDGET_OPACITY_MAX),
      visible: typeof item.visible === 'boolean' ? item.visible : undefined,
    };
    preset.widgets[key] = adjustment;
  }
  return preset;
}

function loadHandheldLayout(storage: StorageLike | null): HandheldLayout {
  const saved = storage && readLayout(storage, HANDHELD_LAYOUT_KEY)?.layout;
  const layout = saved && layoutVersion(saved) === 1 ? saved : undefined;
  const presets = layout?.presets ?? [];
  return {
    version: 1,
    activePresetId: layout?.activePresetId === 'three' ? 'three' : 'two',
    presets: [readPreset('two', presets), readPreset('three', presets)],
  };
}

/** Phone presets use safe-area coordinates and never replace a tablet's independent layout. */
export class HandheldLayoutStore {
  private state: HandheldLayout;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly storage = getDefaultStorage()) {
    this.state = loadHandheldLayout(storage);
  }

  public readonly getState = () => this.state;
  public readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  public save(layout: HandheldLayout): void {
    this.state = layout;
    writeLayout(this.storage, HANDHELD_LAYOUT_KEY, layout);
    for (const listener of this.listeners) listener();
  }
}

export const handheldLayoutStore = new HandheldLayoutStore();

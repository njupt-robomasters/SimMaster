export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export function getDefaultStorage(): StorageLike | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage ?? null;
  } catch {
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
  return typeof layout.version === 'number' ? layout.version : null;
}

export function readLayout(storage: StorageLike, key: string): StoredLayout | null {
  try {
    return parseLayout(storage.getItem(key));
  } catch {
    return null;
  }
}

export function writeLayout(
  storage: StorageLike | null,
  key: string,
  layout: Pick<StoredLayout, 'presets'>,
): void {
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify(layout));
  } catch { /* intentionally ignored: a restricted or full storage leaves the in-memory layout usable */ }
}

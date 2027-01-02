import type { LogLevel } from '@/contracts';

export const LOG_LEVEL_STORAGE_KEY = 'simmaster.log.level';
export const LEGACY_LOG_LEVEL_STORAGE_KEY = 'simmaster.log.level.v1';
export const LOG_RETENTION_DAYS_STORAGE_KEY = 'simmaster.log.retentionDays';
export const LOG_MAX_BYTES_STORAGE_KEY = 'simmaster.log.maxBytes';

export const LOG_RETENTION_DAYS_MIN = 1;
export const LOG_RETENTION_DAYS_MAX = 365;
export const DEFAULT_LOG_RETENTION_DAYS = 7;

export const LOG_MAX_MB_MIN = 1;
export const LOG_MAX_MB_MAX = 1024;
export const DEFAULT_LOG_MAX_MB = 10;
export const DEFAULT_LOG_MAX_BYTES = DEFAULT_LOG_MAX_MB * 1024 * 1024;

export function clampLogRetentionDays(days: number): number {
  if (!Number.isFinite(days)) return DEFAULT_LOG_RETENTION_DAYS;
  return Math.min(LOG_RETENTION_DAYS_MAX, Math.max(LOG_RETENTION_DAYS_MIN, Math.round(days)));
}

export function clampLogMaxMb(mb: number): number {
  if (!Number.isFinite(mb)) return DEFAULT_LOG_MAX_MB;
  return Math.min(LOG_MAX_MB_MAX, Math.max(LOG_MAX_MB_MIN, Math.round(mb)));
}

function isValidLogLevel(value: unknown): value is LogLevel {
  return value === 'Error' || value === 'Warn' || value === 'Info' || value === 'Debug';
}

function readPersistedLevel(key: string): LogLevel | null {
  try {
    if (typeof globalThis.localStorage === 'undefined') return null;
    const raw = globalThis.localStorage.getItem(key);
    if (isValidLogLevel(raw)) return raw;
    if (key === LOG_LEVEL_STORAGE_KEY) {
      const legacy = globalThis.localStorage.getItem(LEGACY_LOG_LEVEL_STORAGE_KEY);
      if (isValidLogLevel(legacy)) {
        try {
          globalThis.localStorage.setItem(LOG_LEVEL_STORAGE_KEY, legacy);
          globalThis.localStorage.removeItem(LEGACY_LOG_LEVEL_STORAGE_KEY);
        } catch {
          // Ignore storage write failure during silent migration.
        }
        return legacy;
      }
    }
    return null;
  } catch {
    return null;
  }
}

function readPersistedPositiveInt(key: string): number | null {
  try {
    if (typeof globalThis.localStorage === 'undefined') return null;
    const raw = globalThis.localStorage.getItem(key);
    if (!raw) return null;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

export interface LogPolicyOptions {
  initialLevel?: LogLevel;
  maxBytes?: number;
  retentionDays?: number;
  /** Persist selected log level & policy in localStorage when available. */
  persistLevel?: boolean;
  levelStorageKey?: string;
}

/** Filter and retention settings shared by capture, storage and export. */
export class LogPolicy {
  private readonly persistLevel: boolean;
  private readonly levelStorageKey: string;
  level: LogLevel;
  maxBytes: number;
  retentionDays: number;

  constructor(options: LogPolicyOptions) {
    this.persistLevel = options.persistLevel ?? true;
    this.levelStorageKey = options.levelStorageKey ?? LOG_LEVEL_STORAGE_KEY;

    const persisted = this.persistLevel ? readPersistedLevel(this.levelStorageKey) : null;
    const persistedMaxBytes = this.persistLevel
      ? readPersistedPositiveInt(LOG_MAX_BYTES_STORAGE_KEY)
      : null;
    const persistedRetentionDays = this.persistLevel
      ? readPersistedPositiveInt(LOG_RETENTION_DAYS_STORAGE_KEY)
      : null;
    this.level = options.initialLevel ?? persisted ?? 'Info';
    this.maxBytes = options.maxBytes ?? persistedMaxBytes ?? DEFAULT_LOG_MAX_BYTES;
    this.retentionDays = clampLogRetentionDays(
      options.retentionDays ?? persistedRetentionDays ?? DEFAULT_LOG_RETENTION_DAYS,
    );
  }

  setLevel(level: LogLevel): void {
    this.level = level;
    if (this.persistLevel) {
      try {
        if (typeof globalThis.localStorage !== 'undefined') {
          globalThis.localStorage.setItem(this.levelStorageKey, level);
        }
      } catch {
        // Ignore storage quota/privacy failures.
      }
    }
  }

  setRetention(maxBytes: number, retentionDays: number): void {
    this.maxBytes = Math.max(0, maxBytes);
    this.retentionDays = clampLogRetentionDays(retentionDays);
    if (this.persistLevel) {
      try {
        if (typeof globalThis.localStorage !== 'undefined') {
          globalThis.localStorage.setItem(LOG_MAX_BYTES_STORAGE_KEY, String(this.maxBytes));
          globalThis.localStorage.setItem(
            LOG_RETENTION_DAYS_STORAGE_KEY,
            String(this.retentionDays),
          );
        }
      } catch {
        // Ignore storage quota/privacy failures.
      }
    }
  }
}

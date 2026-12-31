import {
  LOG_LEVEL_WEIGHT,
  type AssetCacheSummary,
  type DiagnosticEnvironmentInfo,
  type DiagnosticRuntimeState,
  type EngineLogsBundleResp,
  type LogLevel,
  type LogRecord,
  type LogStorageStats,
} from '@/contracts';
import { APP_BUILD_VERSION, GIT_SHA } from '@/version';
import { buildDiagnosticBundle, type DiagnosticExportResult, type ExportDiagnosticOptions } from './DiagnosticBundle';
export type { DiagnosticExportResult, ExportDiagnosticOptions } from './DiagnosticBundle';
import { DiagnosticSamples } from './DiagnosticSamples';
import {
  type DiagnosticCache, MAX_SINGLE_CONTEXT_CHARS, formatLogLine, redactSensitiveData,
  redactStringValue, serializeContext, truncateText,
} from './DiagnosticFormatting';
export { formatEnvironmentBanner, formatFileTimestamp, formatLogEventJsonLine, formatLogLine, formatLogTimestamp, redactSensitiveData } from './DiagnosticFormatting';
import { estimateLogRecordBytes, LogStore } from './logDb';

export interface OfflineLoggerOptions {
  buildVersion?: string;
  initialLevel?: LogLevel;
  maxBytes?: number;
  retentionDays?: number;
  flushIntervalMs?: number;
  maxBatchSize?: number;
  dbName?: string;
  forceMemory?: boolean;
  /** Persist selected log level & policy in localStorage when available. */
  persistLevel?: boolean;
  levelStorageKey?: string;
  /** Mirror Error/Warn lines to console (default: true). */
  mirrorConsole?: boolean;
  /** Optional provider for current asset cache summary in diagnostic export. */
  getAssetCacheSummary?: () => Promise<AssetCacheSummary>;
  /** Optional provider for current sanitized runtime snapshot in diagnostic export. */
  getRuntimeState?: () => DiagnosticRuntimeState | null | Promise<DiagnosticRuntimeState | null>;
  /** Initial environment metadata overrides. */
  environment?: Partial<Omit<DiagnosticEnvironmentInfo, 'sessionId'>>;
  /** Custom clock for deterministic tests. */
  now?: () => number;
}

export interface LogWriteOptions {
  fatal?: boolean;
  context?: unknown;
  contextJson?: string;
  timestampMs?: number;
}

type LogListener = (record: LogRecord) => void;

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

const DEFAULT_FLUSH_INTERVAL_MS = 250;
const DEFAULT_MAX_BATCH_SIZE = 50;
const DEFAULT_LEVEL_STORAGE_KEY = LOG_LEVEL_STORAGE_KEY;
const PRUNE_BYTES_THRESHOLD = 256 * 1024;
const MAX_SINGLE_MESSAGE_CHARS = 32_768;

export function clampLogRetentionDays(days: number): number {
  if (!Number.isFinite(days)) return DEFAULT_LOG_RETENTION_DAYS;
  return Math.min(LOG_RETENTION_DAYS_MAX, Math.max(LOG_RETENTION_DAYS_MIN, Math.round(days)));
}

export function clampLogMaxMb(mb: number): number {
  if (!Number.isFinite(mb)) return DEFAULT_LOG_MAX_MB;
  return Math.min(LOG_MAX_MB_MAX, Math.max(LOG_MAX_MB_MIN, Math.round(mb)));
}

function createSessionId(): string {
  try {
    if (typeof globalThis.crypto !== 'undefined' && typeof globalThis.crypto.randomUUID === 'function') {
      return globalThis.crypto.randomUUID();
    }
  } catch {
    // Fallback below.
  }
  return `sess-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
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

function detectPlatform(): string {
  if (typeof navigator === 'undefined') return 'node';
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  return nav.userAgentData?.platform || navigator.platform || 'unknown';
}

function detectUserAgent(): string {
  if (typeof navigator === 'undefined') return 'node';
  return navigator.userAgent || 'unknown';
}

function detectSecureContext(): boolean {
  try {
    return typeof globalThis.isSecureContext === 'boolean' ? globalThis.isSecureContext : false;
  } catch {
    return false;
  }
}

export class OfflineLogger {
  readonly sessionId: string;
  readonly samples = new DiagnosticSamples();
  getPrivateLabels?: () => Array<{ displayName: string; uid?: string }>;

  private readonly store: LogStore;
  private readonly flushIntervalMs: number;
  private readonly maxBatchSize: number;
  private readonly persistLevel: boolean;
  private readonly levelStorageKey: string;
  private readonly mirrorConsole: boolean;
  private getAssetCacheSummary?: () => Promise<AssetCacheSummary>;
  private getRuntimeState?: () =>
    | DiagnosticRuntimeState
    | null
    | Promise<DiagnosticRuntimeState | null>;
  private readonly now: () => number;

  private minLevel: LogLevel;
  private maxBytes: number;
  private retentionDays: number;
  private env: DiagnosticEnvironmentInfo;

  private pending: LogRecord[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushChain: Promise<void> = Promise.resolve();
  private bytesSincePrune = 0;
  private bannerWritten = false;
  private uninstallHooks: (() => void) | null = null;
  private readonly listeners = new Set<LogListener>();

  constructor(options: OfflineLoggerOptions = {}) {
    this.sessionId = createSessionId();
    this.store = new LogStore({
      dbName: options.dbName,
      forceMemory: options.forceMemory,
    });
    this.flushIntervalMs = Math.max(10, options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS);
    this.maxBatchSize = Math.max(1, options.maxBatchSize ?? DEFAULT_MAX_BATCH_SIZE);
    this.persistLevel = options.persistLevel ?? true;
    this.levelStorageKey = options.levelStorageKey ?? DEFAULT_LEVEL_STORAGE_KEY;
    this.mirrorConsole = options.mirrorConsole ?? true;
    this.getAssetCacheSummary = options.getAssetCacheSummary;
    this.getRuntimeState = options.getRuntimeState;
    this.now = options.now ?? (() => Date.now());

    const persisted = this.persistLevel ? readPersistedLevel(this.levelStorageKey) : null;
    const persistedMaxBytes = this.persistLevel
      ? readPersistedPositiveInt(LOG_MAX_BYTES_STORAGE_KEY)
      : null;
    const persistedRetentionDays = this.persistLevel
      ? readPersistedPositiveInt(LOG_RETENTION_DAYS_STORAGE_KEY)
      : null;
    this.minLevel = options.initialLevel ?? persisted ?? 'Info';
    this.maxBytes = options.maxBytes ?? persistedMaxBytes ?? DEFAULT_LOG_MAX_BYTES;
    this.retentionDays =
      options.retentionDays ?? persistedRetentionDays ?? DEFAULT_LOG_RETENTION_DAYS;

    this.env = {
      buildVersion: options.buildVersion ?? APP_BUILD_VERSION,
      bootId: this.sessionId,
      gitSha: GIT_SHA,
      protocolVersion: options.environment?.protocolVersion ?? 'n/a',
      manifestVersion: options.environment?.manifestVersion ?? 'n/a',
      sampledAtIso: new Date(this.now()).toISOString(),
      sessionId: this.sessionId,
      userAgent: options.environment?.userAgent ?? detectUserAgent(),
      platform: options.environment?.platform ?? detectPlatform(),
      isSecureContext: options.environment?.isSecureContext ?? detectSecureContext(),
      renderBackend: options.environment?.renderBackend ?? 'pending',
      gpuName: options.environment?.gpuName ?? 'pending',
      sessionMode: options.environment?.sessionMode ?? 'standalone',
      connectionPath: options.environment?.connectionPath ?? 'n/a',
      cachedBundlesCount: options.environment?.cachedBundlesCount ?? 0,
    };
  }

  async init(): Promise<void> {
    await this.store.init();
    await this.pruneNow();
    this.ensureSessionBanner();
    await this.flush();
  }

  getLevel(): LogLevel {
    return this.minLevel;
  }

  setLevel(level: LogLevel): void {
    this.minLevel = level;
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

  getMaxBytes(): number {
    return this.maxBytes;
  }

  getRetentionDays(): number {
    return this.retentionDays;
  }

  setRetentionPolicy(maxBytes: number, retentionDays: number): Promise<number> {
    this.maxBytes = Math.max(0, maxBytes);
    this.retentionDays = Math.max(0, retentionDays);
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
    return this.pruneNow();
  }

  setRetentionDays(retentionDays: number): Promise<number> {
    return this.setRetentionPolicy(this.maxBytes, retentionDays);
  }

  setMaxBytes(maxBytes: number): Promise<number> {
    return this.setRetentionPolicy(maxBytes, this.retentionDays);
  }

  getEnvironment(): DiagnosticEnvironmentInfo {
    return { ...this.env };
  }

  updateEnvironment(partial: Partial<Omit<DiagnosticEnvironmentInfo, 'sessionId'>>): void {
    this.env = { ...this.env, ...partial };
  }

  setAssetCacheSummaryProvider(provider?: () => Promise<AssetCacheSummary>): void {
    this.getAssetCacheSummary = provider;
  }

  setRuntimeStateProvider(
    provider?: () => DiagnosticRuntimeState | null | Promise<DiagnosticRuntimeState | null>,
  ): void {
    this.getRuntimeState = provider;
  }

  onRecord(listener: LogListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  debug(category: string, message: string, context?: unknown): void {
    this.log('Debug', category, message, { context });
  }

  info(category: string, message: string, context?: unknown): void {
    this.log('Info', category, message, { context });
  }

  warn(category: string, message: string, context?: unknown): void {
    this.log('Warn', category, message, { context });
  }

  error(category: string, message: string, context?: unknown): void {
    this.log('Error', category, message, { context });
  }

  fatal(category: string, message: string, context?: unknown): void {
    this.log('Error', category, message, { fatal: true, context });
  }

  /**
   * Logs a key user-initiated milestone at `Info` level under category `USER`,
   * redacting sensitive fields (password, privateKey, pem, token, secret, etc.).
   */
  userAction(action: string, detail?: Record<string, unknown>): void {
    let cleaned: Record<string, unknown> | undefined;
    if (detail && typeof detail === 'object') {
      const redacted = redactSensitiveData(detail);
      if (redacted && typeof redacted === 'object' && Object.keys(redacted).length > 0) {
        cleaned = redacted;
      }
    }
    this.log('Info', 'USER', action, cleaned ? { context: cleaned } : {});
  }

  log(level: LogLevel, category: string, message: string, options: LogWriteOptions = {}): void {
    const isFatal = Boolean(options.fatal);
    const effectiveLevel: LogLevel = isFatal ? 'Error' : level;

    // Respect configured log level (fatal records are always preserved).
    if (!isFatal && LOG_LEVEL_WEIGHT[effectiveLevel] > LOG_LEVEL_WEIGHT[this.minLevel]) {
      return;
    }

    this.ensureSessionBanner();

    const rawContext =
      options.contextJson !== undefined
        ? truncateText(redactStringValue(options.contextJson), MAX_SINGLE_CONTEXT_CHARS)
        : serializeContext(options.context);

    const record: LogRecord = {
      timestampMs: options.timestampMs ?? this.now(),
      level: effectiveLevel,
      ...(isFatal ? { fatal: true } : {}),
      category,
      message: truncateText(redactStringValue(String(message ?? '')), MAX_SINGLE_MESSAGE_CHARS),
      contextJson: rawContext,
      sessionId: this.sessionId,
    };

    if (effectiveLevel === 'Error' || (effectiveLevel === 'Warn' && /RENDER|GPU|WebGL/i.test(category))) {
      this.samples.recordFault(record.timestampMs, category);
    }
    this.enqueue(record);

    if (this.mirrorConsole && typeof console !== 'undefined') {
      const formatted = formatLogLine(record);
      if (effectiveLevel === 'Error') {
        console.error(formatted);
      } else if (effectiveLevel === 'Warn') {
        console.warn(formatted);
      }
    }

    if (effectiveLevel === 'Error' || isFatal || this.pending.length >= this.maxBatchSize) {
      void this.flush();
    } else {
      this.scheduleFlush();
    }
  }

  private ensureSessionBanner(): void {
    if (this.bannerWritten) return;
    this.bannerWritten = true;
    const versionLabel = /^\d+\.\d+\./.test(this.env.buildVersion) ? `v${this.env.buildVersion}` : this.env.buildVersion;
    const bannerRecord: LogRecord = {
      timestampMs: this.now(),
      level: 'Info',
      category: 'Session',
      message:
        `Started ${versionLabel} | platform=${this.env.platform} ` +
        `secure=${this.env.isSecureContext} render=${this.env.renderBackend} ` +
        `gpu=${this.env.gpuName} mode=${this.env.sessionMode} path=${this.env.connectionPath}`,
      sessionId: this.sessionId,
    };
    this.enqueue(bannerRecord);
    this.scheduleFlush();
  }

  private enqueue(record: LogRecord): void {
    this.pending.push(record);
    this.bytesSincePrune += estimateLogRecordBytes(record);
    for (const listener of this.listeners) {
      try {
        listener(record);
      } catch {
        // Listener errors must never disrupt logging.
      }
    }
  }

  private scheduleFlush(): void {
    if (this.flushTimer !== null) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, this.flushIntervalMs);
  }

  flush(): Promise<void> {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }

    if (this.pending.length === 0) {
      return this.flushChain;
    }

    const batch = this.pending.splice(0, this.pending.length);
    const pruneThreshold =
      this.maxBytes > 0
        ? Math.min(PRUNE_BYTES_THRESHOLD, Math.max(4096, Math.floor(this.maxBytes * 0.25)))
        : PRUNE_BYTES_THRESHOLD;
    const shouldPrune = this.bytesSincePrune >= pruneThreshold;
    if (shouldPrune) {
      this.bytesSincePrune = 0;
    }

    this.flushChain = this.flushChain
      .then(async () => {
        await this.store.appendBatch(batch);
        if (shouldPrune) {
          await this.store.prune(this.maxBytes, this.retentionDays, this.now());
        }
      })
      .catch(() => {
        // Logger must never throw unhandled rejections into app flow.
      });

    return this.flushChain;
  }

  async pruneNow(): Promise<number> {
    await this.flush();
    const result = await this.store.prune(this.maxBytes, this.retentionDays, this.now());
    return result.removed;
  }

  async getRecords(): Promise<LogRecord[]> {
    await this.flush();
    return this.store.getAllOrdered();
  }

  async getStats(): Promise<LogStorageStats> {
    await this.flush();
    return this.store.getStats(this.maxBytes, this.retentionDays, this.minLevel);
  }

  async clear(): Promise<void> {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.pending = [];
    this.bytesSincePrune = 0;
    await this.flushChain;
    await this.store.clear();
  }

  /**
   * Installs global crash and WebGL context loss handlers. Idempotent; returns an uninstall function.
   */
  installGlobalErrorHooks(): () => void {
    if (this.uninstallHooks) {
      return this.uninstallHooks;
    }
    if (typeof globalThis.addEventListener !== 'function') {
      return () => {};
    }

    const onError = (event: Event) => {
      const errEvent = event as ErrorEvent;
      const err = errEvent.error;
      const msg = errEvent.message || (err instanceof Error ? err.message : 'Uncaught window error');
      const location =
        errEvent.filename ? ` (${errEvent.filename}:${errEvent.lineno}:${errEvent.colno})` : '';
      this.fatal('WindowError', `${msg}${location}`, err instanceof Error ? err : undefined);
    };

    const onUnhandledRejection = (event: Event) => {
      const rej = event as PromiseRejectionEvent;
      const reason = rej.reason;
      const msg = reason instanceof Error ? reason.message : String(reason);
      this.error(
        'UnhandledRejection',
        msg,
        reason instanceof Error ? reason : { reason: String(reason) },
      );
    };

    const onWebGlContextLost = (event: Event) => {
      const target = event.target as HTMLElement | null;
      const label = target?.id || target?.tagName || 'canvas';
      const message = `WebGL context lost on ${label}`;
      if (!event.cancelable) this.fatal('WebGL', message);
      else {
        // Capture runs before the canvas can opt into context recovery.
        setTimeout(() => {
          if (event.defaultPrevented) this.warn('WebGL', message);
          else this.fatal('WebGL', message);
        }, 0);
      }
    };

    const onPageHide = () => {
      void this.flush();
    };

    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        void this.flush();
      }
    };

    globalThis.addEventListener('error', onError);
    globalThis.addEventListener('unhandledrejection', onUnhandledRejection);
    globalThis.addEventListener('webglcontextlost', onWebGlContextLost, true);
    globalThis.addEventListener('pagehide', onPageHide);
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    const uninstall = () => {
      globalThis.removeEventListener('error', onError);
      globalThis.removeEventListener('unhandledrejection', onUnhandledRejection);
      globalThis.removeEventListener('webglcontextlost', onWebGlContextLost, true);
      globalThis.removeEventListener('pagehide', onPageHide);
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      if (this.uninstallHooks === uninstall) {
        this.uninstallHooks = null;
      }
    };

    this.uninstallHooks = uninstall;
    return uninstall;
  }

  /**
   * Builds a timestamped AI-friendly `.zip` diagnostic bundle using `fflate.zipSync`:
   * - `summary.md` (environment, sanitized runtime state, error/warn summary, recent user actions)
   * - `events.jsonl` (structured NDJSON frontend log stream)
   * - `logs/frontend.log` (+ `logs/engine.log`, `logs/render.log`, `logs/mcu.log`, `logs/desktop.log` when attached)
   * - `state/environment.json`, `state/runtime-state.json`, `state/asset-cache.json`
   */
  async exportDiagnosticBundle(
    localEngineLogs?: EngineLogsBundleResp | null,
    options: ExportDiagnosticOptions = {},
  ): Promise<DiagnosticExportResult> {
    await this.flush();
    const nowMs = this.now();
    const [rawRecords, stats] = await Promise.all([
      this.store.getAllOrdered(),
      this.store.getStats(this.maxBytes, this.retentionDays, this.minLevel),
    ]);

    let assetCache: DiagnosticCache;
    if (options.assetCacheSummary) {
      assetCache = { ...options.assetCacheSummary, status: 'ok' };
    } else if (this.getAssetCacheSummary) {
      try {
        assetCache = { ...await this.getAssetCacheSummary(), status: 'ok' };
      } catch {
        assetCache = { status: 'error' };
      }
    } else {
      assetCache = { status: 'unavailable' };
    }

    let rawRuntimeState: DiagnosticRuntimeState | null = null;
    if (options.runtimeState !== undefined) {
      rawRuntimeState = options.runtimeState;
    } else if (this.getRuntimeState) {
      try {
        rawRuntimeState = await this.getRuntimeState();
      } catch {
        rawRuntimeState = null;
      }
    }

    return buildDiagnosticBundle({
      records: rawRecords, stats, samples: this.samples.snapshot(), env: this.env,
      labels: this.getPrivateLabels?.(), cache: assetCache, runtimeState: rawRuntimeState,
      engine: localEngineLogs, nowMs, autoDownload: options.autoDownload,
    });
  }

  dispose(): void {
    this.uninstallHooks?.();
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.listeners.clear();
    this.store.dispose();
  }
}

export const offlineLogger = new OfflineLogger();

export function logUserAction(action: string, detail?: Record<string, unknown>): void {
  offlineLogger.userAction(action, detail);
}

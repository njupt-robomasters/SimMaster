import { strToU8, zipSync } from 'fflate';
import {
  LOG_LEVEL_WEIGHT,
  type AssetCacheSummary,
  type DiagnosticEnvironmentInfo,
  type EngineLogsBundleResp,
  type LogLevel,
  type LogRecord,
  type LogStorageStats,
} from '@/contracts';
import { estimateLogRecordBytes, LogStore } from './logDb';

export interface OfflineLoggerOptions {
  appVersion?: string;
  initialLevel?: LogLevel;
  maxBytes?: number;
  retentionDays?: number;
  flushIntervalMs?: number;
  maxBatchSize?: number;
  dbName?: string;
  forceMemory?: boolean;
  /** Persist selected log level in localStorage when available. */
  persistLevel?: boolean;
  levelStorageKey?: string;
  /** Mirror Error/Warn lines to console (default: true). */
  mirrorConsole?: boolean;
  /** Optional provider for current asset cache summary in diagnostic export. */
  getAssetCacheSummary?: () => Promise<AssetCacheSummary>;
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

export interface ExportDiagnosticOptions {
  autoDownload?: boolean;
  assetCacheSummary?: AssetCacheSummary;
}

export interface DiagnosticExportResult {
  fileName: string;
  zipBytes: Uint8Array;
  blob: Blob;
  includedFiles: string[];
  recordCount: number;
}

type LogListener = (record: LogRecord) => void;

export const LOG_LEVEL_STORAGE_KEY = 'simmaster.log.level';
export const LEGACY_LOG_LEVEL_STORAGE_KEY = 'simmaster.log.level.v1';
export const LOG_RETENTION_DAYS_STORAGE_KEY = 'simmaster.log.retentionDays';
export const LOG_MAX_BYTES_STORAGE_KEY = 'simmaster.log.maxBytes';
export const LOG_RETENTION_DAY_OPTIONS = [1, 3, 7, 30] as const;
export const LOG_MAX_BYTES_OPTIONS = [
  5 * 1024 * 1024,
  20 * 1024 * 1024,
  50 * 1024 * 1024,
  100 * 1024 * 1024,
] as const;

const DEFAULT_APP_VERSION = '0.13.0';
const DEFAULT_MAX_BYTES = 20 * 1024 * 1024; // 20 MB
const DEFAULT_RETENTION_DAYS = 7;
const DEFAULT_FLUSH_INTERVAL_MS = 250;
const DEFAULT_MAX_BATCH_SIZE = 50;
const DEFAULT_LEVEL_STORAGE_KEY = LOG_LEVEL_STORAGE_KEY;
const PRUNE_BYTES_THRESHOLD = 256 * 1024;
const MAX_SINGLE_CONTEXT_CHARS = 65_536;
const MAX_SINGLE_MESSAGE_CHARS = 32_768;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function pad3(n: number): string {
  return String(n).padStart(3, '0');
}

export function formatLogTimestamp(timestampMs: number): string {
  const safeMs = Number.isFinite(timestampMs) ? timestampMs : 0;
  const d = new Date(safeMs);
  return (
    `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ` +
    `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}.${pad3(d.getMilliseconds())}`
  );
}

export function formatFileTimestamp(timestampMs: number): string {
  const safeMs = Number.isFinite(timestampMs) ? timestampMs : Date.now();
  const d = new Date(safeMs);
  return (
    `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-` +
    `${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`
  );
}

export function formatLogLine(record: LogRecord): string {
  const ts = formatLogTimestamp(record?.timestampMs ?? 0);
  const levelTag = typeof record?.level === 'string' ? record.level.toUpperCase() : 'INFO';
  const fatalTag = record?.fatal ? '[FATAL]' : '';
  const category = typeof record?.category === 'string' ? record.category : 'Unknown';
  const message = typeof record?.message === 'string' ? record.message : '';
  const ctxSuffix = record?.contextJson ? ` | ctx=${record.contextJson}` : '';
  return `[${ts}][${levelTag}]${fatalTag}[SimMaster.Web] [${category}] ${message}${ctxSuffix}`;
}

export function formatEnvironmentBanner(env: DiagnosticEnvironmentInfo): string {
  return [
    '========================================================================',
    `SimMaster.Web v${env.appVersion} Diagnostic Log`,
    `session=${env.sessionId}`,
    `platform=${env.platform} secureContext=${env.isSecureContext}`,
    `userAgent=${env.userAgent}`,
    `renderBackend=${env.renderBackend} gpu=${env.gpuName}`,
    `sessionMode=${env.sessionMode} webrtcPath=${env.webrtcPath} cachedBundles=${env.cachedBundlesCount}`,
    '========================================================================',
  ].join('\n');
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

function safeJsonStringify(value: unknown, space?: number): string {
  const seen = new WeakSet<object>();
  return JSON.stringify(
    value,
    (_key, val: unknown) => {
      if (typeof val === 'bigint') return val.toString();
      if (val instanceof Error) {
        return { name: val.name, message: val.message, stack: val.stack };
      }
      if (val && typeof val === 'object') {
        if (seen.has(val)) return '[Circular]';
        seen.add(val);
      }
      return val;
    },
    space,
  );
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…[truncated ${text.length - maxChars} chars]`;
}

function serializeContext(context: unknown): string | undefined {
  if (context === undefined) return undefined;
  if (typeof context === 'string') return truncateText(context, MAX_SINGLE_CONTEXT_CHARS);
  if (context instanceof Error) {
    return truncateText(
      safeJsonStringify({
        name: context.name,
        message: context.message,
        stack: context.stack,
      }),
      MAX_SINGLE_CONTEXT_CHARS,
    );
  }
  try {
    const json = safeJsonStringify(context);
    return json !== undefined ? truncateText(json, MAX_SINGLE_CONTEXT_CHARS) : undefined;
  } catch {
    return truncateText(String(context), MAX_SINGLE_CONTEXT_CHARS);
  }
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

function triggerBrowserDownload(blob: Blob, fileName: string): boolean {
  if (
    typeof document === 'undefined' ||
    typeof URL === 'undefined' ||
    typeof URL.createObjectURL !== 'function'
  ) {
    return false;
  }
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body?.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 5_000);
  return true;
}

export class OfflineLogger {
  readonly sessionId: string;

  private readonly store: LogStore;
  private readonly flushIntervalMs: number;
  private readonly maxBatchSize: number;
  private readonly persistLevel: boolean;
  private readonly levelStorageKey: string;
  private readonly mirrorConsole: boolean;
  private getAssetCacheSummary?: () => Promise<AssetCacheSummary>;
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
    this.now = options.now ?? (() => Date.now());

    const persisted = this.persistLevel ? readPersistedLevel(this.levelStorageKey) : null;
    const persistedMaxBytes = this.persistLevel
      ? readPersistedPositiveInt(LOG_MAX_BYTES_STORAGE_KEY)
      : null;
    const persistedRetentionDays = this.persistLevel
      ? readPersistedPositiveInt(LOG_RETENTION_DAYS_STORAGE_KEY)
      : null;
    this.minLevel = options.initialLevel ?? persisted ?? 'Info';
    this.maxBytes = options.maxBytes ?? persistedMaxBytes ?? DEFAULT_MAX_BYTES;
    this.retentionDays = options.retentionDays ?? persistedRetentionDays ?? DEFAULT_RETENTION_DAYS;

    this.env = {
      appVersion: options.appVersion ?? DEFAULT_APP_VERSION,
      sessionId: this.sessionId,
      userAgent: options.environment?.userAgent ?? detectUserAgent(),
      platform: options.environment?.platform ?? detectPlatform(),
      isSecureContext: options.environment?.isSecureContext ?? detectSecureContext(),
      renderBackend: options.environment?.renderBackend ?? 'pending',
      gpuName: options.environment?.gpuName ?? 'pending',
      sessionMode: options.environment?.sessionMode ?? 'standalone',
      webrtcPath: options.environment?.webrtcPath ?? 'none',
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

  setAssetCacheSummaryProvider(provider: () => Promise<AssetCacheSummary>): void {
    this.getAssetCacheSummary = provider;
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
        ? truncateText(options.contextJson, MAX_SINGLE_CONTEXT_CHARS)
        : serializeContext(options.context);

    const record: LogRecord = {
      timestampMs: options.timestampMs ?? this.now(),
      level: effectiveLevel,
      ...(isFatal ? { fatal: true } : {}),
      category,
      message: truncateText(String(message ?? ''), MAX_SINGLE_MESSAGE_CHARS),
      contextJson: rawContext,
      sessionId: this.sessionId,
    };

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
    const bannerRecord: LogRecord = {
      timestampMs: this.now(),
      level: 'Info',
      category: 'Session',
      message:
        `Started v${this.env.appVersion} | platform=${this.env.platform} ` +
        `secure=${this.env.isSecureContext} render=${this.env.renderBackend} ` +
        `gpu=${this.env.gpuName} mode=${this.env.sessionMode} webrtc=${this.env.webrtcPath}`,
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
      this.error('UnhandledRejection', msg, reason instanceof Error ? reason : { reason: String(reason) });
    };

    const onWebGlContextLost = (event: Event) => {
      const target = event.target as HTMLElement | null;
      const label = target?.id || target?.tagName || 'canvas';
      this.fatal('WebGL', `WebGL context lost on ${label}`);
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
   * Builds a timestamped `.zip` diagnostic bundle using `fflate.zipSync`.
   * Pure Web includes `frontend.log`, `environment.json`, `asset-cache.json`.
   * When `localEngineLogs` is supplied, also merges `engine.log`, `renode.log`, `simrender.log`.
   */
  async exportDiagnosticBundle(
    localEngineLogs?: EngineLogsBundleResp | null,
    options: ExportDiagnosticOptions = {},
  ): Promise<DiagnosticExportResult> {
    await this.flush();
    const nowMs = this.now();
    const [records, stats] = await Promise.all([
      this.store.getAllOrdered(),
      this.store.getStats(this.maxBytes, this.retentionDays, this.minLevel),
    ]);

    let assetCache: AssetCacheSummary;
    if (options.assetCacheSummary) {
      assetCache = options.assetCacheSummary;
    } else if (this.getAssetCacheSummary) {
      try {
        assetCache = await this.getAssetCacheSummary();
      } catch {
        assetCache = { totalCachedBytes: 0, totalCachedFiles: 0, bundles: [] };
      }
    } else {
      assetCache = { totalCachedBytes: 0, totalCachedFiles: 0, bundles: [] };
    }

    const envSnapshot: DiagnosticEnvironmentInfo = {
      ...this.env,
      cachedBundlesCount:
        assetCache.bundles.filter((b) => b.isComplete && b.totalFiles > 0).length ||
        this.env.cachedBundlesCount,
    };

    const banner = formatEnvironmentBanner(envSnapshot);
    const lines = records.map(formatLogLine);
    const frontendLogText = [banner, ...lines].join('\n') + '\n';

    const environmentJson = safeJsonStringify(
      {
        ...envSnapshot,
        exportedAtIso: new Date(Number.isFinite(nowMs) ? nowMs : Date.now()).toISOString(),
        logLevel: this.minLevel,
        storageStats: stats,
        localEngineAttached: Boolean(localEngineLogs),
        localEngineGeneratedAtIso: localEngineLogs?.generatedAtIso ?? null,
      },
      2,
    );

    const assetCacheJson = safeJsonStringify(assetCache, 2);

    const files: Record<string, Uint8Array> = {
      'frontend.log': strToU8(frontendLogText),
      'environment.json': strToU8(environmentJson),
      'asset-cache.json': strToU8(assetCacheJson),
    };

    if (localEngineLogs) {
      files['engine.log'] = strToU8(
        typeof localEngineLogs.engineLogText === 'string' ? localEngineLogs.engineLogText : '',
      );
      files['renode.log'] = strToU8(
        typeof localEngineLogs.renodeLogText === 'string' ? localEngineLogs.renodeLogText : '',
      );
      files['simrender.log'] = strToU8(
        typeof localEngineLogs.simRenderLogText === 'string'
          ? localEngineLogs.simRenderLogText
          : '',
      );
    }

    const zipBytes = zipSync(files, { level: 6 });
    const fileName = `simmaster-diag-${formatFileTimestamp(nowMs)}.zip`;
    const blob = new Blob([zipBytes], { type: 'application/zip' });

    if (options.autoDownload !== false) {
      triggerBrowserDownload(blob, fileName);
    }

    return {
      fileName,
      zipBytes,
      blob,
      includedFiles: Object.keys(files),
      recordCount: records.length,
    };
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

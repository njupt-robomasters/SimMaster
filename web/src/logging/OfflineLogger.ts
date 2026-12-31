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
import { DiagnosticSamples } from './DiagnosticSamples';
import {
  type DiagnosticCache, MAX_SINGLE_CONTEXT_CHARS, formatLogLine, redactSensitiveData,
  redactStringValue, serializeContext, truncateText,
} from './DiagnosticFormatting';
import { BrowserLogHooks } from './BrowserLogHooks';
import { LogStore } from './logDb';
import { LogPolicy, type LogPolicyOptions } from './LogPolicy';
import { LogWriteBuffer, type LogBufferOptions } from './LogWriteBuffer';

export type { DiagnosticExportResult, ExportDiagnosticOptions } from './DiagnosticBundle';
export { formatEnvironmentBanner, formatFileTimestamp, formatLogEventJsonLine, formatLogLine, formatLogTimestamp, redactSensitiveData } from './DiagnosticFormatting';
export {
  clampLogMaxMb,
  clampLogRetentionDays,
  DEFAULT_LOG_MAX_BYTES,
  DEFAULT_LOG_MAX_MB,
  DEFAULT_LOG_RETENTION_DAYS,
  LEGACY_LOG_LEVEL_STORAGE_KEY,
  LOG_LEVEL_STORAGE_KEY,
  LOG_MAX_BYTES_STORAGE_KEY,
  LOG_MAX_MB_MAX,
  LOG_MAX_MB_MIN,
  LOG_RETENTION_DAYS_MAX,
  LOG_RETENTION_DAYS_MIN,
  LOG_RETENTION_DAYS_STORAGE_KEY,
} from './LogPolicy';

export interface OfflineLoggerOptions extends LogPolicyOptions, LogBufferOptions {
  buildVersion?: string;
  dbName?: string;
  forceMemory?: boolean;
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

const MAX_SINGLE_MESSAGE_CHARS = 32_768;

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
  private readonly policy: LogPolicy;
  private readonly buffer: LogWriteBuffer;
  private readonly hooks = new BrowserLogHooks();
  private readonly mirrorConsole: boolean;
  private getAssetCacheSummary?: () => Promise<AssetCacheSummary>;
  private getRuntimeState?: () =>
    | DiagnosticRuntimeState
    | null
    | Promise<DiagnosticRuntimeState | null>;
  private readonly now: () => number;
  private env: DiagnosticEnvironmentInfo;
  private bannerWritten = false;
  private readonly listeners = new Set<LogListener>();

  constructor(options: OfflineLoggerOptions = {}) {
    this.sessionId = createSessionId();
    this.store = new LogStore({
      dbName: options.dbName,
      forceMemory: options.forceMemory,
    });
    this.mirrorConsole = options.mirrorConsole ?? true;
    this.getAssetCacheSummary = options.getAssetCacheSummary;
    this.getRuntimeState = options.getRuntimeState;
    this.now = options.now ?? (() => Date.now());
    this.policy = new LogPolicy(options);
    this.buffer = new LogWriteBuffer(this.store, this.policy, () => this.now(), options);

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
    return this.policy.level;
  }

  setLevel(level: LogLevel): void {
    this.policy.setLevel(level);
  }

  getMaxBytes(): number {
    return this.policy.maxBytes;
  }

  getRetentionDays(): number {
    return this.policy.retentionDays;
  }

  setRetentionPolicy(maxBytes: number, retentionDays: number): Promise<number> {
    this.policy.setRetention(maxBytes, retentionDays);
    return this.pruneNow();
  }

  setRetentionDays(retentionDays: number): Promise<number> {
    return this.setRetentionPolicy(this.policy.maxBytes, retentionDays);
  }

  setMaxBytes(maxBytes: number): Promise<number> {
    return this.setRetentionPolicy(maxBytes, this.policy.retentionDays);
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
    if (!isFatal && LOG_LEVEL_WEIGHT[effectiveLevel] > LOG_LEVEL_WEIGHT[this.policy.level]) {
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

    if (effectiveLevel === 'Error' || isFatal || this.buffer.full) {
      void this.flush();
    } else {
      this.buffer.scheduleFlush();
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
    this.buffer.scheduleFlush();
  }

  private enqueue(record: LogRecord): void {
    this.buffer.enqueue(record);
    for (const listener of this.listeners) {
      try {
        listener(record);
      } catch {
        // Listener errors must never disrupt logging.
      }
    }
  }

  flush(): Promise<void> {
    return this.buffer.flush();
  }

  async pruneNow(): Promise<number> {
    await this.flush();
    const result = await this.store.prune(this.policy.maxBytes, this.policy.retentionDays, this.now());
    return result.removed;
  }

  async getRecords(): Promise<LogRecord[]> {
    await this.flush();
    return this.store.getAllOrdered();
  }

  async getStats(): Promise<LogStorageStats> {
    await this.flush();
    return this.store.getStats(this.policy.maxBytes, this.policy.retentionDays, this.policy.level);
  }

  clear(): Promise<void> {
    return this.buffer.clear();
  }

  /**
   * Installs global crash and WebGL context loss handlers. Idempotent; returns an uninstall function.
   */
  installGlobalErrorHooks(): () => void {
    return this.hooks.install(this);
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
      this.store.getStats(this.policy.maxBytes, this.policy.retentionDays, this.policy.level),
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
    this.hooks.dispose();
    this.buffer.cancelScheduledFlush();
    this.listeners.clear();
    this.store.dispose();
  }
}

export const offlineLogger = new OfflineLogger();

export function logUserAction(action: string, detail?: Record<string, unknown>): void {
  offlineLogger.userAction(action, detail);
}

import { strToU8, zipSync } from 'fflate';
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
import { APP_BUILD_VERSION, formatCompactBrowserVersion } from '@/version';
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

export interface ExportDiagnosticOptions {
  autoDownload?: boolean;
  assetCacheSummary?: AssetCacheSummary;
  runtimeState?: DiagnosticRuntimeState | null;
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
const MAX_SINGLE_CONTEXT_CHARS = 65_536;
const MAX_SINGLE_MESSAGE_CHARS = 32_768;
const SUMMARY_MAX_RECENT_ISSUES = 20;
const SUMMARY_MAX_USER_ACTIONS = 30;
const REDACTED_MARKER = '[REDACTED]';

const SAFE_KEY_NAMES = new Set([
  'haspassword',
  'passwordrequired',
  'hassecret',
]);

const SENSITIVE_KEY_RE =
  /(password|passwd|pwd|secret|token|private[-_]?key|identity[-_]?code|pem|credential|authorization|api[-_]?key|cookie)/i;

const PEM_BLOCK_RE = /-----BEGIN [A-Z0-9 ]+-----/i;

export function clampLogRetentionDays(days: number): number {
  if (!Number.isFinite(days)) return DEFAULT_LOG_RETENTION_DAYS;
  return Math.min(LOG_RETENTION_DAYS_MAX, Math.max(LOG_RETENTION_DAYS_MIN, Math.round(days)));
}

export function clampLogMaxMb(mb: number): number {
  if (!Number.isFinite(mb)) return DEFAULT_LOG_MAX_MB;
  return Math.min(LOG_MAX_MB_MAX, Math.max(LOG_MAX_MB_MIN, Math.round(mb)));
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function pad3(n: number): string {
  return String(n).padStart(3, '0');
}

function formatLevelPadded(level: unknown): string {
  switch (level) {
    case 'Error':
      return 'ERROR';
    case 'Warn':
      return 'WARN ';
    case 'Info':
      return 'INFO ';
    case 'Debug':
      return 'DEBUG';
    default:
      return 'INFO ';
  }
}

function formatCompactBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function escapeMdCell(value: unknown): string {
  const text = String(value ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
  return text.trim() || '—';
}

function isSensitiveKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (SAFE_KEY_NAMES.has(lower)) return false;
  return SENSITIVE_KEY_RE.test(key);
}

function redactStringValue(text: string): string {
  if (PEM_BLOCK_RE.test(text)) return REDACTED_MARKER;
  return text;
}

function redactInner(value: unknown, ancestors: Set<object>, depth: number): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactStringValue(value);
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value !== 'object') return String(value);

  if (depth > 8) return '[MaxDepth]';

  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactStringValue(value.message),
      ...(value.stack ? { stack: redactStringValue(value.stack) } : {}),
    };
  }

  if (ancestors.has(value)) return '[Circular]';
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactInner(item, ancestors, depth + 1));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      if (isSensitiveKey(k)) {
        out[k] = REDACTED_MARKER;
      } else {
        out[k] = redactInner(v, ancestors, depth + 1);
      }
    }
    return out;
  } finally {
    ancestors.delete(value);
  }
}

export function redactSensitiveData<T>(value: T): T {
  return redactInner(value, new Set<object>(), 0) as T;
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
  const levelTag = formatLevelPadded(record?.level);
  const fatalTag = record?.fatal ? ' [FATAL]' : '';
  const category =
    typeof record?.category === 'string' && record.category.length > 0 ? record.category : 'Unknown';
  const message = typeof record?.message === 'string' ? record.message : '';
  const ctxSuffix = record?.contextJson ? ` | ${record.contextJson}` : '';
  return `${ts} ${levelTag}${fatalTag} [${category}] ${message}${ctxSuffix}`;
}

export function formatLogEventJsonLine(record: LogRecord): string {
  const safeMs = Number.isFinite(record?.timestampMs) ? record.timestampMs : 0;
  const lvl = typeof record?.level === 'string' ? record.level.toUpperCase() : 'INFO';
  const cat =
    typeof record?.category === 'string' && record.category.length > 0 ? record.category : 'Unknown';
  const msg = typeof record?.message === 'string' ? redactStringValue(record.message) : '';

  let ctx: unknown = undefined;
  if (record?.contextJson) {
    try {
      ctx = redactSensitiveData(JSON.parse(record.contextJson));
    } catch {
      ctx = redactStringValue(record.contextJson);
    }
  }

  const entry: Record<string, unknown> = {
    ts: new Date(safeMs).toISOString(),
    lvl,
    ...(record?.fatal ? { fatal: true } : {}),
    cat,
    msg,
    ...(ctx !== undefined ? { ctx } : {}),
  };
  return safeJsonStringify(entry);
}

export function formatEnvironmentBanner(env: DiagnosticEnvironmentInfo): string {
  const versionLabel = env.appVersion.startsWith('v') ? env.appVersion : `v${env.appVersion}`;
  return [
    '========================================================================',
    `SimMaster ${versionLabel} Diagnostic Log`,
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
  const sanitized = redactSensitiveData(context);
  if (typeof sanitized === 'string') return truncateText(sanitized, MAX_SINGLE_CONTEXT_CHARS);
  try {
    const json = safeJsonStringify(sanitized);
    return json !== undefined ? truncateText(json, MAX_SINGLE_CONTEXT_CHARS) : undefined;
  } catch {
    return truncateText(String(sanitized), MAX_SINGLE_CONTEXT_CHARS);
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

function buildDiagnosticSummaryMarkdown(params: {
  exportedAtIso: string;
  env: DiagnosticEnvironmentInfo;
  stats: LogStorageStats;
  assetCache: AssetCacheSummary;
  runtimeState: DiagnosticRuntimeState | null;
  records: LogRecord[];
  includedFiles: string[];
  localEngineAttached: boolean;
}): string {
  const {
    exportedAtIso,
    env,
    stats,
    assetCache,
    runtimeState,
    records,
    includedFiles,
    localEngineAttached,
  } = params;

  const versionLabel = env.appVersion.startsWith('v') ? env.appVersion : `v${env.appVersion}`;
  const browserSummary = formatCompactBrowserVersion(env.userAgent);
  const maxMbDisplay =
    stats.maxBytes > 0 ? `${(stats.maxBytes / (1024 * 1024)).toFixed(stats.maxBytes % (1024 * 1024) === 0 ? 0 : 1)} MB` : 'Unlimited';

  const issues = records.filter((r) => r.fatal || r.level === 'Error' || r.level === 'Warn');
  const fatalCount = records.filter((r) => Boolean(r.fatal)).length;
  const errorCount = records.filter((r) => !r.fatal && r.level === 'Error').length;
  const warnCount = records.filter((r) => r.level === 'Warn').length;

  const categoryCounts = new Map<string, { fatal: number; error: number; warn: number }>();
  for (const r of issues) {
    const cat = r.category || 'Unknown';
    const entry = categoryCounts.get(cat) ?? { fatal: 0, error: 0, warn: 0 };
    if (r.fatal) entry.fatal += 1;
    else if (r.level === 'Error') entry.error += 1;
    else if (r.level === 'Warn') entry.warn += 1;
    categoryCounts.set(cat, entry);
  }
  const sortedCategories = Array.from(categoryCounts.entries()).sort((a, b) => {
    const scoreA = a[1].fatal * 1000 + a[1].error * 100 + a[1].warn;
    const scoreB = b[1].fatal * 1000 + b[1].error * 100 + b[1].warn;
    return scoreB - scoreA || a[0].localeCompare(b[0]);
  });

  const recentIssues = issues.slice(-SUMMARY_MAX_RECENT_ISSUES);
  const userActions = records.filter((r) => r.category === 'USER').slice(-SUMMARY_MAX_USER_ACTIONS);

  const lines: string[] = [
    '# SimMaster Diagnostic Summary',
    '',
    `- **Exported At**: ${exportedAtIso}`,
    `- **Session ID**: \`${env.sessionId}\``,
    `- **Local Engine Logs**: ${localEngineAttached ? 'Attached' : 'Not attached'}`,
    '',
    '## Environment',
    '',
    '| Field | Value |',
    '| --- | --- |',
    `| App Version | ${escapeMdCell(versionLabel)} |`,
    `| Platform | ${escapeMdCell(env.platform)} |`,
    `| Browser / Runtime | ${escapeMdCell(`${browserSummary} (${env.userAgent})`)} |`,
    `| GPU | ${escapeMdCell(env.gpuName)} |`,
    `| Render Backend | ${escapeMdCell(env.renderBackend)} |`,
    `| Session Mode | ${escapeMdCell(env.sessionMode)} |`,
    `| WebRTC Path | ${escapeMdCell(env.webrtcPath)} |`,
    `| Secure Context | ${env.isSecureContext ? 'true' : 'false'} |`,
    `| Log Level | ${escapeMdCell(stats.currentLevel)} |`,
    `| Log Policy | ${escapeMdCell(`${stats.retentionDays}d / ${maxMbDisplay} (${formatCompactBytes(stats.estimatedBytes)} used, ${stats.totalRecords} records)`)} |`,
    `| Asset Cache | ${escapeMdCell(`${env.cachedBundlesCount} bundles · ${assetCache.totalCachedFiles} files · ${formatCompactBytes(assetCache.totalCachedBytes)}`)} |`,
    '',
    '## Runtime Snapshot',
    '',
  ];

  if (runtimeState) {
    const roomSummary = runtimeState.room
      ? `code=${runtimeState.room.roomCode ?? '—'} (${runtimeState.room.memberCount ?? 0}/${runtimeState.room.maxMembers ?? 0} members${runtimeState.room.format ? `, ${runtimeState.room.format}` : ''}${runtimeState.room.hasPassword ? ', password-protected' : ''})`
      : 'None (Solo)';
    const robotSummary =
      runtimeState.selectedTeam === 'spectator' || !runtimeState.selectedRobotId
        ? `spectator (profile=${runtimeState.selectedProfileId ?? '—'}, control=${runtimeState.controlSource ?? '—'})`
        : `${runtimeState.selectedTeam ?? '—'}#${runtimeState.selectedRobotId} (${runtimeState.selectedProfileId ?? '—'}, control=${runtimeState.controlSource ?? '—'})`;
    const matchSummary =
      runtimeState.matchStage !== undefined && runtimeState.matchStage !== null
        ? `${runtimeState.matchStage}${typeof runtimeState.matchTimeRemainingSec === 'number' ? ` (${Math.max(0, Math.round(runtimeState.matchTimeRemainingSec))}s left)` : ''}`
        : '—';

    lines.push(
      '| Field | Value |',
      '| --- | --- |',
      `| Screen | ${escapeMdCell(runtimeState.screen ?? '—')} |`,
      `| Arena / Venue | ${escapeMdCell(`${runtimeState.arenaId ?? '—'} / ${runtimeState.venueId ?? '—'}`)} |`,
      `| Robot / Control | ${escapeMdCell(robotSummary)} |`,
      `| Camera Mode | ${escapeMdCell(runtimeState.cameraMode ?? '—')} |`,
      `| Match Stage | ${escapeMdCell(matchSummary)} |`,
      `| Room | ${escapeMdCell(roomSummary)} |`,
      `| Render Preset | ${escapeMdCell(runtimeState.renderPreset ?? '—')} |`,
      `| MCU / Sensors | ${escapeMdCell(`mcu=${runtimeState.mcuPhase ?? 'idle'}, sensors=${runtimeState.sensorsEnabled ? 'on' : 'off'}`)} |`,
      `| Physics Error | ${escapeMdCell(runtimeState.physicsError || 'None')} |`,
      '',
    );
  } else {
    lines.push('_Runtime snapshot unavailable._', '');
  }

  lines.push(
    '## Error & Warning Summary',
    '',
    `Total: **${fatalCount} Fatal**, **${errorCount} Error**, **${warnCount} Warn** (out of ${records.length} frontend log records)`,
    '',
  );

  if (sortedCategories.length > 0) {
    lines.push('| Category | Fatal | Error | Warn |', '| --- | ---: | ---: | ---: |');
    for (const [cat, counts] of sortedCategories) {
      lines.push(`| ${escapeMdCell(cat)} | ${counts.fatal} | ${counts.error} | ${counts.warn} |`);
    }
    lines.push(
      '',
      `### Recent Errors & Warnings (Last ${recentIssues.length})`,
      '',
      '```log',
      ...recentIssues.map(formatLogLine),
      '```',
      '',
    );
  } else {
    lines.push('_No errors or warnings recorded._', '');
  }

  lines.push(`## Recent User Actions (Last ${userActions.length})`, '');
  if (userActions.length > 0) {
    lines.push('```log', ...userActions.map(formatLogLine), '```', '');
  } else {
    lines.push('_No user actions recorded._', '');
  }

  lines.push('## Bundle Contents', '');
  for (const file of includedFiles) {
    lines.push(`- \`${file}\``);
  }
  lines.push('');

  return lines.join('\n');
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
      appVersion: options.appVersion ?? APP_BUILD_VERSION,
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

  setRuntimeStateProvider(
    provider: () => DiagnosticRuntimeState | null | Promise<DiagnosticRuntimeState | null>,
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
    const versionLabel = this.env.appVersion.startsWith('v')
      ? this.env.appVersion
      : `v${this.env.appVersion}`;
    const bannerRecord: LogRecord = {
      timestampMs: this.now(),
      level: 'Info',
      category: 'Session',
      message:
        `Started ${versionLabel} | platform=${this.env.platform} ` +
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
      this.error(
        'UnhandledRejection',
        msg,
        reason instanceof Error ? reason : { reason: String(reason) },
      );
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
   * Builds a timestamped AI-friendly `.zip` diagnostic bundle using `fflate.zipSync`:
   * - `summary.md` (environment, sanitized runtime state, error/warn summary, recent user actions)
   * - `events.jsonl` (structured NDJSON frontend log stream)
   * - `logs/frontend.log` (+ `logs/engine.log`, `logs/render.log`, `logs/renode.log`, `logs/desktop.log` when attached)
   * - `state/environment.json`, `state/runtime-state.json`, `state/asset-cache.json`
   */
  async exportDiagnosticBundle(
    localEngineLogs?: EngineLogsBundleResp | null,
    options: ExportDiagnosticOptions = {},
  ): Promise<DiagnosticExportResult> {
    await this.flush();
    const nowMs = this.now();
    const exportedAtIso = new Date(Number.isFinite(nowMs) ? nowMs : Date.now()).toISOString();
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
    const sanitizedRuntimeState: DiagnosticRuntimeState | null = rawRuntimeState
      ? redactSensitiveData(rawRuntimeState)
      : null;

    const envSnapshot: DiagnosticEnvironmentInfo = {
      ...this.env,
      cachedBundlesCount:
        assetCache.bundles.filter((b) => b.isComplete && b.totalFiles > 0).length ||
        this.env.cachedBundlesCount,
    };

    const banner = formatEnvironmentBanner(envSnapshot);
    const lines = records.map(formatLogLine);
    const frontendLogText = [banner, ...lines].join('\n') + '\n';
    const eventsJsonl =
      records.length > 0 ? records.map(formatLogEventJsonLine).join('\n') + '\n' : '';

    const environmentJson = safeJsonStringify(
      {
        ...envSnapshot,
        browser: formatCompactBrowserVersion(envSnapshot.userAgent),
        exportedAtIso,
        logLevel: this.minLevel,
        storageStats: stats,
        localEngineAttached: Boolean(localEngineLogs),
        localEngineGeneratedAtIso: localEngineLogs?.generatedAtIso ?? null,
      },
      2,
    );

    const runtimeStateJson = safeJsonStringify(
      {
        capturedAtIso: exportedAtIso,
        state: sanitizedRuntimeState,
      },
      2,
    );

    const assetCacheJson = safeJsonStringify(assetCache, 2);

    const fileEntries: Array<[string, string]> = [
      ['events.jsonl', eventsJsonl],
      ['logs/frontend.log', frontendLogText],
    ];

    if (localEngineLogs) {
      fileEntries.push(
        [
          'logs/engine.log',
          typeof localEngineLogs.engineLogText === 'string' ? localEngineLogs.engineLogText : '',
        ],
        [
          'logs/render.log',
          typeof localEngineLogs.renderLogText === 'string' ? localEngineLogs.renderLogText : '',
        ],
        [
          'logs/renode.log',
          typeof localEngineLogs.renodeLogText === 'string' ? localEngineLogs.renodeLogText : '',
        ],
      );
      if (typeof localEngineLogs.desktopLogText === 'string' && localEngineLogs.desktopLogText.length > 0) {
        fileEntries.push(['logs/desktop.log', localEngineLogs.desktopLogText]);
      }
    }

    fileEntries.push(
      ['state/environment.json', environmentJson],
      ['state/runtime-state.json', runtimeStateJson],
      ['state/asset-cache.json', assetCacheJson],
    );

    const includedFiles = ['summary.md', ...fileEntries.map(([name]) => name)];
    const summaryMd = buildDiagnosticSummaryMarkdown({
      exportedAtIso,
      env: envSnapshot,
      stats,
      assetCache,
      runtimeState: sanitizedRuntimeState,
      records,
      includedFiles,
      localEngineAttached: Boolean(localEngineLogs),
    });

    const files: Record<string, Uint8Array> = {
      'summary.md': strToU8(summaryMd),
    };
    for (const [name, content] of fileEntries) {
      files[name] = strToU8(content);
    }

    const zipBytes = zipSync(files, { level: 6 });
    const fileName = `SimMaster-diag-${formatFileTimestamp(nowMs)}.zip`;
    const blob = new Blob([zipBytes], { type: 'application/zip' });

    if (options.autoDownload !== false) {
      triggerBrowserDownload(blob, fileName);
    }

    return {
      fileName,
      zipBytes,
      blob,
      includedFiles,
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

export function logUserAction(action: string, detail?: Record<string, unknown>): void {
  offlineLogger.userAction(action, detail);
}

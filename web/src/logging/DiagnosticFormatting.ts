import type { AssetCacheSummary, DiagnosticEnvironmentInfo, LogRecord } from '@/contracts';
import { redactSensitiveData, redactStringValue } from './DiagnosticSecrets';

export { redactSensitiveData, redactStringValue } from './DiagnosticSecrets';

export type DiagnosticCache = ({status: 'ok'} & AssetCacheSummary) | {status: 'unavailable' | 'error'};

export const MAX_SINGLE_CONTEXT_CHARS = 65_536;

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

export function formatCompactBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function escapeMdCell(value: unknown): string {
  const text = String(value ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|').replace(/</g, '&lt;');
  return text.trim() || '—';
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

export function formatLogEventJsonLine(record: LogRecord, preRedacted = false): string {
  const safeMs = Number.isFinite(record?.timestampMs) ? record.timestampMs : 0;
  const lvl = typeof record?.level === 'string' ? record.level.toUpperCase() : 'INFO';
  const cat =
    typeof record?.category === 'string' && record.category.length > 0 ? record.category : 'Unknown';
  const msg = typeof record?.message === 'string'
    ? (preRedacted ? record.message : redactStringValue(record.message))
    : '';

  let ctx: unknown = undefined;
  if (record?.contextJson) {
    try {
      const parsed = JSON.parse(record.contextJson);
      ctx = preRedacted ? parsed : redactSensitiveData(parsed);
    } catch {
      ctx = preRedacted ? record.contextJson : redactStringValue(record.contextJson);
    }
  }

  const entry: Record<string, unknown> = {
    ts: new Date(safeMs).toISOString(),
    bootId: record.sessionId,
    lvl,
    ...(record?.fatal ? { fatal: true } : {}),
    cat,
    msg,
    ...(ctx !== undefined ? { ctx } : {}),
  };
  return safeJsonStringify(entry);
}

export function formatEnvironmentBanner(env: DiagnosticEnvironmentInfo): string {
  const versionLabel = /^\d+\.\d+\./.test(env.buildVersion) ? `v${env.buildVersion}` : env.buildVersion;
  return [
    '========================================================================',
    `SimMaster ${versionLabel} Diagnostic Log`,
    `session=${env.sessionId}`,
    `platform=${env.platform} secureContext=${env.isSecureContext}`,
    `userAgent=${env.userAgent}`,
    `renderBackend=${env.renderBackend} gpu=${env.gpuName}`,
    `sessionMode=${env.sessionMode} connectionPath=${env.connectionPath} cachedBundles=${env.cachedBundlesCount}`,
    '========================================================================',
  ].join('\n');
}

export function safeJsonStringify(value: unknown, space?: number): string {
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

export function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…[truncated ${text.length - maxChars} chars]`;
}

export function serializeContext(context: unknown): string | undefined {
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

export function redactContextJson(text: string): string | undefined {
  try {
    return serializeContext(JSON.parse(text));
  } catch {
    return truncateText(redactStringValue(text), MAX_SINGLE_CONTEXT_CHARS);
  }
}

/** Stack lines and arbitrary messages may themselves contain Markdown fences. */
export function logBlock(text: string): string {
  let width = 3;
  for (const match of text.matchAll(/`+/g)) width = Math.max(width, match[0].length + 1);
  const fence = '`'.repeat(width);
  return [fence + 'log', text, fence].join('\n');
}

export function contextValue(context?: string): unknown {
  if (!context) return null;
  try { return JSON.parse(context); } catch { return context; }
}

/** Render stored stacks with real newlines, while retaining every other context field. */
export function formatErrorContext(context?: string): string {
  if (!context) return '';
  const value = contextValue(context);
  if (typeof value === 'string') return value;
  const stacks: string[] = [];
  const body = JSON.stringify(value, (key, entry) => {
    if (key === 'stack' && typeof entry === 'string') {
      stacks.push(entry);
      return 'Stack ' + stacks.length;
    }
    return entry;
  }, 2);
  return [body, ...stacks.map((stack, i) => 'Stack ' + (i + 1) + '\n' + stack)].join('\n\n');
}

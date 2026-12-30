import type { AssetCacheSummary, DiagnosticEnvironmentInfo, DiagnosticRuntimeState, LogRecord, LogStorageStats } from '@/contracts';
import { formatCompactBrowserVersion } from '@/version';

export type DiagnosticCache = ({status: 'ok'} & AssetCacheSummary) | {status: 'unavailable' | 'error'};

export const MAX_SINGLE_CONTEXT_CHARS = 65_536;
const SUMMARY_MAX_RECENT_ISSUES = 20;
const SUMMARY_MAX_USER_ACTIONS = 30;
const REDACTED_MARKER = '[REDACTED]';

const SAFE_KEY_NAMES = new Set([
  'haspassword',
  'passwordrequired',
  'hassecret',
]);

const SENSITIVE_KEY_RE =
  /(password|passwd|pwd|secret|token|private[ _-]?key|identity[ _-]?code|pem|credential|authorization|sec-websocket-protocol|x-simmaster-client|asset[ _-]?session|^auth$|配对口令|api[ _-]?key|cookie|ticket|pairing[ _-]?(?:code|passphrase)|session[-_]?token|sdp|turn[ _-]?key|ice[ _-]?pwd)/i;

const PEM_BLOCK_RE = /-----BEGIN [A-Z0-9 ]+-----/i;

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

export function redactStringValue(text: string): string {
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
    `sessionMode=${env.sessionMode} webrtcPath=${env.webrtcPath} cachedBundles=${env.cachedBundlesCount}`,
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

export function buildDiagnosticSummaryMarkdown(params: {
  exportedAtIso: string;
  env: DiagnosticEnvironmentInfo;
  stats: LogStorageStats;
  assetCache: DiagnosticCache;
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
    `| Build Version | ${escapeMdCell(env.buildVersion)} |`,
    `| Manifest Version | ${escapeMdCell(env.manifestVersion)} |`,
    `| Protocol Version | ${escapeMdCell(env.protocolVersion)} |`,
    `| Git SHA | ${escapeMdCell(env.gitSha)} |`,
    `| Boot ID | ${escapeMdCell(env.bootId)} |`,
    `| Sampled At | ${escapeMdCell(env.sampledAtIso)} |`,
    `| Platform | ${escapeMdCell(env.platform)} |`,
    `| Browser / Runtime | ${escapeMdCell(`${browserSummary} (${env.userAgent})`)} |`,
    `| GPU | ${escapeMdCell(env.gpuName)} |`,
    `| Render Backend | ${escapeMdCell(env.renderBackend)} |`,
    `| Session Mode | ${escapeMdCell(env.sessionMode)} |`,
    `| WebRTC Path | ${escapeMdCell(env.webrtcPath)} |`,
    `| Secure Context | ${env.isSecureContext ? 'true' : 'false'} |`,
    `| Log Level | ${escapeMdCell(stats.currentLevel)} |`,
    `| Log Policy | ${escapeMdCell(`${stats.retentionDays}d / ${maxMbDisplay} (${formatCompactBytes(stats.estimatedBytes)} used, ${stats.totalRecords} records)`)} |`,
    assetCache.status === 'ok'
      ? `| Asset Cache | ${env.cachedBundlesCount} bundles · ${assetCache.totalCachedFiles} files · ${formatCompactBytes(assetCache.totalCachedBytes)} |`
      : `| Asset Cache | ${assetCache.status} |`,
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

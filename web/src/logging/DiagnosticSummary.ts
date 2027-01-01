import type { DiagnosticEnvironmentInfo, DiagnosticRuntimeState, LogRecord, LogStorageStats } from '@/contracts';
import type { LogReadSource } from './logDb';
import { formatCompactBrowserVersion } from '@/version';
import {
  type DiagnosticCache, escapeMdCell, formatCompactBytes, formatLogLine, logBlock, truncateText,
} from './DiagnosticFormatting';
import { eventDetail, eventTime, evidence, isError, issueReport } from './DiagnosticIssues';
import type { DiagnosticEvent, NativeCapture } from './DiagnosticNative';
import { lifecycleTimeline } from './DiagnosticTimeline';

const SUMMARY_MAX_RECENT_ISSUES = 20;
const SUMMARY_MAX_USER_ACTIONS = 30;

function renderRows(render: DiagnosticRuntimeState['render']): string[] {
  if (!render) return [];
  const readings = [
    render.fps > 0 && Math.round(render.fps) + ' FPS',
    render.frameTimeMs > 0 && render.frameTimeMs.toFixed(2) + ' ms/frame',
    render.renderWorkMs != null && render.renderWorkMs.toFixed(2) + ' ms work',
    render.gpuUtilizationPct != null && render.gpuUtilizationPct.toFixed(1) + '% GPU',
  ].filter(Boolean);
  const rows = [
    `| Last renderer report | ${escapeMdCell(render.backendBadge)} · ${escapeMdCell(render.backendId)} · ${escapeMdCell(render.gpuName)} · revision ${render.contextRevision} |`,
  ];
  if (readings.length) rows.push(`| Last frame | ${readings.join(' · ')} |`);
  if (render.adapterFallback != null) rows.push(`| Adapter fallback | ${render.adapterFallback ? 'yes' : 'no'} |`);
  if (render.rayFallback) rows.push(`| Ray tracing fallback | ${render.rayFallback} |`);
  return rows;
}

function captureDetails(capture: NativeCapture): string[] {
  const lines = ['## Native Log Capture', ''];
  const reasons = {
    disconnected: 'No engine was connected at export.',
    paired: 'Paired clients cannot collect logs from the engine host.',
    timeout: 'The local engine did not respond before the collection deadline.',
    failed: 'The local engine log request failed. Frontend records are still included.',
    empty: 'The engine responded with no log records.',
    unavailable: 'No native capture was supplied.',
    partial: 'Some records were omitted or I/O failures were reported.',
    available: 'Native capture received.',
  };
  lines.push(reasons[capture.status], '');
  if (capture.generatedAtIso) lines.push('Captured ' + capture.generatedAtIso, '');
  if (capture.desktopReadErrors) lines.push(`Desktop file read failures — ${capture.desktopReadErrors}`, '');
  if (capture.engineWriteErrors) lines.push(`Engine file write failures — ${capture.engineWriteErrors}`, '');
  if (capture.sources.length) {
    lines.push('| Source | State | Parsed | Fully redacted | Truncated |', '| --- | --- | ---: | ---: | --- |');
    for (const s of capture.sources) {
      lines.push(`| ${s.source} | ${s.state} | ${s.entries} | ${s.redacted} | ${s.truncated ? 'yes' : 'no'} |`);
    }
    lines.push('', 'Native counts use recognizable timestamped records. Untagged text remains in the source files.', '');
  }
  return lines;
}

export function buildDiagnosticSummaryMarkdown(params: {
  exportedAtIso: string;
  env: DiagnosticEnvironmentInfo;
  stats: LogStorageStats;
  source: LogReadSource;
  assetCache: DiagnosticCache;
  runtimeState: DiagnosticRuntimeState | null;
  records: LogRecord[];
  includedFiles: string[];
  capture: NativeCapture;
  nativeEvents: DiagnosticEvent[];
}): string {
  const { exportedAtIso, env, stats, source, assetCache, runtimeState, records, includedFiles, capture, nativeEvents } = params;
  const current: LogRecord[] = [];
  const events: DiagnosticEvent[] = [];
  let previousErrors = 0;
  const previousFirst = new Map<string, DiagnosticEvent>();
  let latestFailingBoot: string | undefined;
  for (const [index, record] of records.entries()) {
    const event: DiagnosticEvent = {
      source: 'frontend', line: index + 1, ...record,
      timestampMs: Number.isFinite(record.timestampMs) ? record.timestampMs : null,
    };
    if (record.sessionId === env.sessionId) {
      current.push(record);
      events.push(event);
    } else if (isError(event)) {
      ++previousErrors;
      latestFailingBoot = record.sessionId;
      if (!previousFirst.has(record.sessionId)) previousFirst.set(record.sessionId, event);
    }
  }
  for (const event of nativeEvents) events.push(event);
  events.sort((a, b) => (a.timestampMs ?? Infinity) - (b.timestampMs ?? Infinity));
  const issues = issueReport(events);
  const prior = latestFailingBoot ? previousFirst.get(latestFailingBoot) : undefined;
  const recentIssues = current.filter(r => r.fatal || r.level === 'Warn' || r.level === 'Error').slice(-SUMMARY_MAX_RECENT_ISSUES);
  const userActions = current.filter(r => r.category === 'USER').slice(-SUMMARY_MAX_USER_ACTIONS);
  const browserSummary = formatCompactBrowserVersion(env.userAgent);
  const maxMbDisplay =
    stats.maxBytes > 0 ? `${(stats.maxBytes / (1024 * 1024)).toFixed(stats.maxBytes % (1024 * 1024) === 0 ? 0 : 1)} MB` : 'Unlimited';

  const zone = -new Date(exportedAtIso).getTimezoneOffset();
  const hours = String(Math.floor(Math.abs(zone) / 60)).padStart(2, '0');
  const minutes = String(Math.abs(zone) % 60).padStart(2, '0');
  const offset = `UTC${zone >= 0 ? '+' : '-'}${hours}:${minutes}`;
  const lines = [
    '# SimMaster Diagnostic Summary',
    '',
    `**${escapeMdCell(env.renderBackend)}** · ${escapeMdCell(env.gpuName)} · ${escapeMdCell(env.platform)} · ${escapeMdCell(browserSummary)}`,
    '',
    `${issues.counts} from ${current.length} current frontend records and ${nativeEvents.length} parsed native records.`,
    '',
    ...(issues.first ? [
      `**First error** · ${eventTime(issues.first)} · ${evidence(issues.first)} · ${escapeMdCell(truncateText(issues.first.message.split('\n', 1)[0], 180))}`,
      '',
    ] : []),
    `- **Exported At** ${exportedAtIso}`,
    `- **Session ID** \`${env.sessionId}\``,
    ...(source === 'read-error' ? ['- **IndexedDB read failed** · Only in-memory records could be included.'] : []),
    ...(stats.currentLevel === 'Error' || stats.currentLevel === 'Warn'
      ? ['- **Log filtering** · Info-level lifecycle events may be missing.'] : []),
    `- **Local Engine Logs** ${capture.status}`,
    `- **Earlier frontend sessions** ${records.length - current.length} records, ${previousErrors} errors excluded above`,
    ...(prior ? [`- **Earlier boot with errors** ${escapeMdCell(latestFailingBoot)} · ${evidence(prior)}`] : []),
    '',
    `The timeline uses device time (${offset} at export). Native files may include events from before this frontend session.`,
    'Aliases such as `[anon-N]` identify the same label or ID across this ZIP only. `[path]` hides a local directory and `[REDACTED]` hides private material.',
    '',
    '[First error](#first-error) · [Frequent errors](#frequent-errors--warnings) · [Timeline](#lifecycle-timeline) · [Native capture](#native-log-capture)',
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
    ...(capture.graphics ? [
      `| Native GPU | ${escapeMdCell(capture.graphics.gpu)} |`,
      `| Native driver | ${escapeMdCell(capture.graphics.driver)} |`,
    ] : []),
    `| Render Backend | ${escapeMdCell(env.renderBackend)} |`,
    `| Session Mode | ${escapeMdCell(env.sessionMode)} |`,
    `| Connection Path | ${escapeMdCell(env.connectionPath)} |`,
    `| Secure Context | ${env.isSecureContext ? 'true' : 'false'} |`,
    `| Frontend storage | ${source} |`,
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
      ? `code=${runtimeState.room.roomCode ?? '—'} (${runtimeState.room.memberCount ?? 0} members${runtimeState.room.format ? `, ${runtimeState.room.format}` : ''}${runtimeState.room.hasPassword ? ', password-protected' : ''})`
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
      `| Selected backend | ${escapeMdCell(runtimeState.activeRenderBackendId)} |`,
      ...renderRows(runtimeState.render),
      ...(runtimeState.localEngineConnected != null
        ? [`| Engine | ${runtimeState.localEngineConnected ? 'connected' : 'disconnected'} |`] : []),
      ...(runtimeState.isElectronShell != null
        ? [`| Shell | ${runtimeState.isElectronShell ? 'desktop' : 'browser'} |`] : []),
      `| MCU / Sensors | ${escapeMdCell(`mcu=${runtimeState.mcuPhase ?? 'idle'}, sensors=${runtimeState.sensorsEnabled ? 'on' : 'off'}`)} |`,
      `| Physics Error | ${escapeMdCell(runtimeState.physicsError || 'None')} |`,
      '',
    );
  } else {
    lines.push('_Runtime snapshot unavailable._', '');
  }

  lines.push(...issues.lines, ...lifecycleTimeline(events, issues.first), ...captureDetails(capture));
  if (prior) {
    lines.push('## Previous Frontend Failure', '',
      `First error from earlier boot ${escapeMdCell(latestFailingBoot)} · ${evidence(prior)}`,
      '', eventDetail(prior), '');
  }
  if (recentIssues.length) {
    lines.push(
      `## Recent Errors & Warnings (Last ${recentIssues.length}) · Current frontend`, '',
      logBlock(recentIssues.map(formatLogLine).join('\n')), '',
    );
  }
  if (userActions.length) {
    lines.push(
      `## Recent User Actions (Last ${userActions.length})`, '',
      logBlock(userActions.map(formatLogLine).join('\n')), '',
    );
  }

  lines.push('## Bundle Contents', '');
  for (const file of includedFiles) {
    lines.push(`- \`${file}\``);
  }
  lines.push('');

  return lines.join('\n');
}

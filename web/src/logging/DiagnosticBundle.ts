import { strToU8, zipSync } from 'fflate';
import type { DiagnosticEnvironmentInfo, DiagnosticRuntimeState, EngineLogsBundleResp, AssetCacheSummary, LogRecord, LogStorageStats } from '@/contracts';
import { formatCompactBrowserVersion } from '@/version';
import { DiagnosticPrivacy } from './DiagnosticPrivacy';
import {
  type DiagnosticCache, buildDiagnosticSummaryMarkdown, formatEnvironmentBanner,
  formatFileTimestamp, formatLogEventJsonLine, formatLogLine, redactSensitiveData,
  safeJsonStringify,
} from './DiagnosticFormatting';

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

interface DiagnosticInput {
  records: LogRecord[];
  stats: LogStorageStats;
  samples: unknown;
  env: DiagnosticEnvironmentInfo;
  labels?: unknown;
  cache: DiagnosticCache;
  runtimeState: DiagnosticRuntimeState | null;
  engine?: EngineLogsBundleResp | null;
  nowMs: number;
  autoDownload?: boolean;
}

export function buildDiagnosticBundle({
  records: rawRecords, stats, samples, env, labels, cache: assetCache, runtimeState,
  engine: localEngineLogs, nowMs, autoDownload,
}: DiagnosticInput): DiagnosticExportResult {
  const exportedAtIso = new Date(Number.isFinite(nowMs) ? nowMs : Date.now()).toISOString();
  const privacy = new DiagnosticPrivacy();
  const runtime = redactSensitiveData(runtimeState);
  privacy.index(rawRecords, [runtime, labels, localEngineLogs, env, assetCache]);
  const sanitizedRuntimeState = privacy.value(runtime);
  const records = rawRecords.map(record => privacy.record(record));

  const envSnapshot: DiagnosticEnvironmentInfo = {
    ...env,
    renderBackend: privacy.text(env.renderBackend),
    gpuName: privacy.text(env.gpuName),
    userAgent: privacy.text(env.userAgent),
    platform: privacy.text(env.platform),
    sampledAtIso: exportedAtIso,
    connectionPath: runtime?.room ? privacy.text(env.connectionPath) : 'n/a',
    cachedBundlesCount: assetCache.status === 'ok'
      ? assetCache.bundles.filter((b) => b.isComplete && b.totalFiles > 0).length
      : null,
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
      logLevel: stats.currentLevel,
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

  const assetCacheJson = safeJsonStringify({
    ...assetCache,
    ...(assetCache.status === 'ok' && {
      bundles: assetCache.bundles.map(bundle => ({ ...bundle, bundleId: privacy.text(bundle.bundleId) })),
    }),
    sampledAtIso: exportedAtIso,
  }, 2);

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
        'logs/mcu.log',
        typeof localEngineLogs.mcuLogText === 'string' ? localEngineLogs.mcuLogText : '',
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
    ['state/samples.json', safeJsonStringify(privacy.value(samples, false), 2)],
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
    files[name] = strToU8(name.startsWith('logs/') && name !== 'logs/frontend.log'
      ? privacy.text(content) : content);
  }

  const zipBytes = zipSync(files, { level: 6 });
  const fileName = `SimMaster-diag-${formatFileTimestamp(nowMs)}.zip`;
  const blob = new Blob([zipBytes], { type: 'application/zip' });

  if (autoDownload !== false) {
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

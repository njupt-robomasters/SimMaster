import { strToU8, zipSync } from 'fflate';
import type { DiagnosticEnvironmentInfo, DiagnosticRuntimeState, EngineLogsBundleResp, AssetCacheSummary, LogRecord, LogStorageStats } from '@/contracts';
import { formatCompactBrowserVersion } from '@/version';
import type { LogReadSource } from './logDb';
import { DiagnosticPrivacy } from './DiagnosticPrivacy';
import { captureNativeLogs, type EngineCollectionFailure } from './DiagnosticNative';
import { buildDiagnosticSummaryMarkdown } from './DiagnosticSummary';
import {
  type DiagnosticCache, formatEnvironmentBanner,
  formatFileTimestamp, formatLogEventJsonLine, formatLogLine, redactSensitiveData,
  safeJsonStringify,
} from './DiagnosticFormatting';

export interface ExportDiagnosticOptions {
  autoDownload?: boolean;
  engineStatus?: EngineCollectionFailure;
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
  source: LogReadSource;
  samples: unknown;
  env: DiagnosticEnvironmentInfo;
  labels?: unknown;
  cache: DiagnosticCache;
  runtimeState: DiagnosticRuntimeState | null;
  engine?: EngineLogsBundleResp | null;
  nowMs: number;
  autoDownload?: boolean;
  engineStatus?: EngineCollectionFailure;
}

export function buildDiagnosticBundle({
  records: rawRecords, stats, source, samples, env, labels, cache, runtimeState,
  engine: localEngineLogs, engineStatus, nowMs, autoDownload,
}: DiagnosticInput): DiagnosticExportResult {
  const exportedAtIso = new Date(Number.isFinite(nowMs) ? nowMs : Date.now()).toISOString();
  const privacy = new DiagnosticPrivacy();
  const runtime = redactSensitiveData(runtimeState);
  privacy.index(rawRecords, [runtime, labels, localEngineLogs, env, cache, samples]);
  const assetCache = privacy.value(redactSensitiveData(cache), false, false, true);
  const native = captureNativeLogs(localEngineLogs, engineStatus, privacy);
  const sanitizedRuntimeState = privacy.value(runtime, true, false, true);
  const records = rawRecords.map(record => privacy.record(record));

  const envSnapshot: DiagnosticEnvironmentInfo = {
    ...privacy.value(redactSensitiveData(env), false, false, true),
    sampledAtIso: exportedAtIso,
    connectionPath: runtime?.room ? privacy.text(env.connectionPath) : 'n/a',
    cachedBundlesCount: assetCache.status === 'ok'
      ? assetCache.bundles.filter((b) => b.isComplete && b.totalFiles > 0).length
      : null,
  };

  const banner = formatEnvironmentBanner(envSnapshot);
  const lines = records.map(formatLogLine);
  const frontendLogText = [banner, ...lines].join('\n') + '\n';
  // Records have already passed through `privacy.record` (secret + alias redaction).
  const eventsJsonl =
    records.length > 0 ? records.map((rec) => formatLogEventJsonLine(rec, true)).join('\n') + '\n' : '';

  const environmentJson = safeJsonStringify(
    {
      ...envSnapshot,
      browser: formatCompactBrowserVersion(envSnapshot.userAgent),
      exportedAtIso,
      logLevel: stats.currentLevel,
      storageStats: stats,
      frontendStorage: source,
      localEngineAttached: native.capture.sources.some(s => s.state !== 'empty'),
      localEngineGeneratedAtIso: native.capture.generatedAtIso,
      nativeCapture: native.capture,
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

  const assetCacheJson = safeJsonStringify({ ...assetCache, sampledAtIso: exportedAtIso }, 2);

  const fileEntries: Array<[string, string]> = [
    ['events.jsonl', eventsJsonl],
    ['logs/frontend.log', frontendLogText],
    ...native.files,
    ['state/environment.json', environmentJson],
    ['state/runtime-state.json', runtimeStateJson],
    ['state/asset-cache.json', assetCacheJson],
    ['state/samples.json', safeJsonStringify(privacy.value(redactSensitiveData(samples), false, false, true), 2)],
  ];

  const includedFiles = ['SUMMARY.md', ...fileEntries.map(([name]) => name)];
  const summaryMd = buildDiagnosticSummaryMarkdown({
    exportedAtIso,
    env: envSnapshot,
    stats, source,
    assetCache,
    runtimeState: sanitizedRuntimeState,
    records,
    includedFiles,
    capture: native.capture, nativeEvents: native.events,
  });

  const files: Record<string, Uint8Array> = {
    'SUMMARY.md': strToU8(summaryMd),
  };
  for (const [name, content] of fileEntries) {
    files[name] = strToU8(content);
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

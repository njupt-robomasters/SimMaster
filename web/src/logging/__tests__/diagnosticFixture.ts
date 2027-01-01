import { strFromU8, unzipSync } from 'fflate';
import { afterEach, vi } from 'vitest';
import type { EngineLogsBundleResp } from '@/contracts';
import { OfflineLogger, type ExportDiagnosticOptions } from '../OfflineLogger';

export const START = new Date(2027, 0, 1, 12).getTime();
const active: OfflineLogger[] = [];

export function createLog() {
  let now = START;
  const logger = new OfflineLogger({
    forceMemory: true, persistLevel: false, mirrorConsole: false, now: () => ++now,
    environment: { renderBackend: 'WebGPU', gpuName: 'Test GPU', userAgent: 'Chrome/134.0' },
  });
  active.push(logger);
  return logger;
}

afterEach(() => {
  for (const logger of active.splice(0)) logger.dispose();
  vi.restoreAllMocks();
});

export async function captureZip(
  logger: OfflineLogger, native?: Partial<EngineLogsBundleResp>, options: ExportDiagnosticOptions = {},
) {
  const bundle = await logger.exportDiagnosticBundle(native && {
    engineLogText: '', mcuLogText: '', renderLogText: '',
    generatedAtIso: new Date(START).toISOString(), ...native,
  }, { ...options, autoDownload: false });
  const zip = unzipSync(bundle.zipBytes);
  const files = Object.fromEntries(Object.entries(zip).map(([path, content]) => [path, strFromU8(content)]));
  const events = files['events.jsonl'].split('\n').filter(Boolean).map(line => JSON.parse(line));
  return {
    files, events, summary: files['SUMMARY.md'], recordCount: bundle.recordCount,
    env: JSON.parse(files['state/environment.json']),
    runtime: JSON.parse(files['state/runtime-state.json']).state,
  };
}

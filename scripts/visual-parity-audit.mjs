#!/usr/bin/env node
/** Compare the built web app against 1280×720 native reference captures. */
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { parseCliArgs, printHelp, REPO_ROOT } from './parity/options.mjs';
import { findChrome, withBrowser } from './parity/browser.mjs';
import { runScenarios } from './parity/scenarios.mjs';
import { buildReport, createRecorder, createTelemetry, runStitcher, writeReport } from './parity/report.mjs';

async function audit(opts) {
  const chromePath = findChrome();
  console.log(`[parity] Mode: ${opts.mode} · Output: ${opts.outDir}`);
  const { scenes, captures, telemetry, serverErrors } = await withBrowser(opts, chromePath, async (cdp, server) => {
    const telemetry = createTelemetry(server.baseUrl);
    cdp.onEvent(telemetry.onEvent);
    const { recordCapture, captures } = createRecorder(cdp, opts.outDir);
    const scenes = await runScenarios(cdp, recordCapture, server.baseUrl, opts);
    return { scenes, captures, telemetry, serverErrors: server.serverErrors };
  });

  const result = { ...scenes, captures, telemetry: telemetry.finish(serverErrors) };
  const stitch = opts.stitch ? await runStitcher(opts, result) : null;
  const report = buildReport(opts, chromePath, result, stitch);
  await writeReport(report);
  if (!report.passed) process.exitCode = 1;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) return printHelp();
  if (!existsSync(path.join(opts.distDir, 'index.html'))) {
    throw Error(`No index.html in ${opts.distDir}. Build the web app or pass --dist <dir>.`);
  }
  await mkdir(opts.outDir, { recursive: true });
  const tmp = path.join(REPO_ROOT, 'tmp', 'visual-parity-audit');
  await mkdir(tmp, { recursive: true });
  const directory = await mkdtemp(path.join(tmp, 'run-'));
  const stop = new AbortController();
  const interrupt = () => stop.abort(Error('Visual audit interrupted'));
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(5 * 60_000)]);
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    await audit({ ...opts, directory, signal });
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    if (!opts.keepProfile) await rm(directory, { recursive: true, force: true, maxRetries: 5 });
  }
}

main().catch(error => {
  console.error('[parity] FATAL:', error);
  process.exitCode = 1;
});

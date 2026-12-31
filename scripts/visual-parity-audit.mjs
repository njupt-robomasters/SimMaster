#!/usr/bin/env node
/** Compare the built web app against 1280×720 native reference captures. */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { parseCliArgs, printHelp } from './parity/options.mjs';
import { findChrome, withBrowser } from './parity/browser.mjs';
import { runScenarios } from './parity/scenarios.mjs';
import { buildReport, createRecorder, createTelemetry, runStitcher, writeReport } from './parity/report.mjs';

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  if (!fs.existsSync(opts.distDir) || !fs.existsSync(path.join(opts.distDir, 'index.html'))) {
    throw new Error(
      `Dist directory missing or has no index.html: ${opts.distDir}\n` +
        'Build the web app first or pass --dist <dir>.'
    );
  }

  const chromePath = findChrome();
  await fsp.mkdir(opts.outDir, { recursive: true });

  // Clean stale web PNGs in outDir from previous runs so sheets only include this audit's shots
  for (const existing of await fsp.readdir(opts.outDir)) {
    if (existing.endsWith('.png')) {
      await fsp.rm(path.join(opts.outDir, existing), { force: true });
    }
  }

  const { scenes, captures, telemetry, serverErrors } = await withBrowser(opts, chromePath, async (cdp, server) => {
    const telemetry = createTelemetry(server.baseUrl);
    cdp.onEvent(telemetry.onEvent);
    const { recordCapture, captures } = createRecorder(cdp, opts.outDir);
    const scenes = await runScenarios(cdp, recordCapture, server.baseUrl, opts);
    return { scenes, captures, telemetry, serverErrors: server.serverErrors };
  });

  const result = { ...scenes, captures, telemetry: telemetry.finish(serverErrors) };
  // Run Pillow side-by-side stitcher
  let stitchResult = null;
  if (opts.stitch) {
    console.log('[parity] Stitching Native-vs-Web side-by-side sheets...');
    stitchResult = await runStitcher(opts.nativeDir, opts.outDir);
  }
  const report = buildReport(opts, chromePath, result, stitchResult);
  await writeReport(report);
  if (!report.passed) process.exitCode = 1;
}

main().catch((err) => {
  console.error('[parity] FATAL:', err);
  process.exit(1);
});

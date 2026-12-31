import fsp from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { REPO_ROOT, VIEWPORT } from './options.mjs';
import { getDiagState } from './page.mjs';

const STITCH_SCRIPT = path.join(REPO_ROOT, 'scripts/stitch-parity-sheets.py');

function formatRemoteArg(arg) {
  if (!arg) return '';
  if (arg.value !== undefined) return typeof arg.value === 'string' ? arg.value : JSON.stringify(arg.value);
  if (arg.description) return arg.description;
  return arg.type || '';
}

export function createTelemetry(baseUrl) {
  const consoleErrors = [];
  const pageErrors = [];
  const failedRequests = [];
  const ignoredExternalNetworkEvents = [];
  const pendingRequests = new Map();

  function onEvent({ method, params }) {
    if (method === 'Runtime.consoleAPICalled' && params.type === 'error') {
      const text = (params.args || []).map(formatRemoteArg).join(' ');
      consoleErrors.push({ source: 'console.error', text, timestamp: params.timestamp });
    } else if (method === 'Log.entryAdded' && params.entry?.level === 'error') {
      const url = params.entry.url || '';
      const isOwnOrigin = !url || url.startsWith(baseUrl);
      if (isOwnOrigin) {
        consoleErrors.push({
          source: `log.${params.entry.source || 'browser'}`,
          text: params.entry.text,
          url,
        });
      } else {
        ignoredExternalNetworkEvents.push({
          kind: 'log.error',
          url,
          text: params.entry.text,
        });
      }
    } else if (method === 'Runtime.exceptionThrown') {
      const d = params.exceptionDetails || {};
      pageErrors.push({
        text: d.exception?.description || d.text || 'Unhandled exception',
        url: d.url || null,
        line: d.lineNumber ?? null,
        column: d.columnNumber ?? null,
      });
    } else if (method === 'Network.requestWillBeSent') {
      pendingRequests.set(params.requestId, params.request?.url || '');
    } else if (method === 'Network.responseReceived') {
      const url = params.response?.url || pendingRequests.get(params.requestId) || '';
      const status = params.response?.status || 0;
      if (status >= 400 && !url.startsWith('data:') && !url.startsWith('blob:')) {
        const item = { url, status, statusText: params.response?.statusText || '', type: params.type || '' };
        if (url.startsWith(baseUrl)) {
          failedRequests.push(item);
        } else {
          ignoredExternalNetworkEvents.push({ kind: 'http-error', ...item });
        }
      }
    } else if (method === 'Network.loadingFailed') {
      const url = pendingRequests.get(params.requestId) || '';
      if (params.canceled || params.errorText === 'net::ERR_ABORTED') return;
      if (!url || url.startsWith('data:') || url.startsWith('blob:')) return;
      const item = { url, status: 0, errorText: params.errorText || 'loadingFailed', type: params.type || '' };
      if (url.startsWith(baseUrl)) {
        failedRequests.push(item);
      } else {
        ignoredExternalNetworkEvents.push({ kind: 'loading-failed', ...item });
      }
    }
  }

  function finish(serverErrors) {
    // Merge any server-side 404/500 errors not already captured by CDP Network
    for (const se of serverErrors) {
      const fullUrl = `${baseUrl}${se.url}`;
      if (!failedRequests.some((f) => f.url === fullUrl && f.status === se.status)) {
        failedRequests.push({ url: fullUrl, status: se.status, source: se.source });
      }
    }
    return { consoleErrors, pageErrors, failedRequests, ignoredExternalNetworkEvents };
  }
  return { onEvent, finish };
}

export function createRecorder(cdp, outDir) {
  const captures = [];
  const recordCapture = async (id, fileName, actionFn) => {
    const t0 = Date.now();
    try {
      const notes = (await actionFn()) || {};
      const outFile = path.join(outDir, fileName);
      const bytes = await cdp.screenshot(outFile);
      const st = await getDiagState(cdp);
      const rec = {
        id,
        file: fileName,
        ok: true,
        status: notes.status || 'captured',
        bytes,
        durationMs: Date.now() - t0,
        notes,
        stateSummary: st
          ? {
              screen: st.screen,
              arenaId: st.arenaId,
              selectedRobotId: st.selectedRobotId ?? null,
              backendBadge: st.renderStats?.backendBadge ?? null,
              fps: st.renderStats?.fps ?? null,
              openOverlays: st.openOverlays ?? null,
            }
          : null,
      };
      captures.push(rec);
      console.log(`[parity] SHOT ${fileName} (${Math.round(bytes / 1024)} KB, ${rec.durationMs}ms, status=${rec.status})`);
      return rec;
    } catch (err) {
      const rec = {
        id,
        file: fileName,
        ok: false,
        status: 'error',
        durationMs: Date.now() - t0,
        error: err instanceof Error ? err.message : String(err),
      };
      captures.push(rec);
      console.error(`[parity] FAIL ${fileName}: ${rec.error}`);
      return rec;
    }
  };
  return { captures, recordCapture };
}

export async function runStitcher(nativeDir, outDir) {
  const sheetsDir = path.join(outDir, 'sheets');
  const pythonBin = process.env.PYTHON || 'python';
  const args = [STITCH_SCRIPT, '--native', nativeDir, '--web', outDir, '--out', sheetsDir];

  return new Promise((resolve) => {
    const child = spawn(pythonBin, args, {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      const s = d.toString('utf8');
      stdout += s;
      process.stdout.write(s);
    });
    child.stderr.on('data', (d) => {
      const s = d.toString('utf8');
      stderr += s;
      process.stderr.write(s);
    });
    child.on('error', (err) => {
      resolve({ ok: false, exitCode: -1, error: err.message, sheetsDir, stdout, stderr });
    });
    child.on('exit', async (code) => {
      let summary = null;
      try {
        const raw = await fsp.readFile(path.join(sheetsDir, 'summary.json'), 'utf8');
        summary = JSON.parse(raw);
      } catch {
        // ignore
      }
      resolve({ ok: code === 0, exitCode: code, sheetsDir, summary, stdout, stderr });
    });
  });
}

export function buildReport(opts, chromePath, result, stitchResult) {
  const { renderBackend, stage1Stability, refreshRestoration, captures, telemetry } = result;
  const { consoleErrors, pageErrors, failedRequests, ignoredExternalNetworkEvents } = telemetry;

  const blankFailures = stitchResult?.summary?.totals?.blank_failures ?? 0;
  const fallbackCount = captures.filter((c) => c.status === 'fallback').length;
  const captureErrors = captures.filter((c) => !c.ok).length;

  const corePassed =
    pageErrors.length === 0 &&
    failedRequests.length === 0 &&
    captureErrors === 0 &&
    blankFailures === 0 &&
    (stage1Stability ? stage1Stability.passed : true);

  const strictPassed =
    corePassed &&
    consoleErrors.length === 0 &&
    fallbackCount === 0 &&
    (refreshRestoration ? refreshRestoration.passed : true);

  return {
    timestamp: new Date().toISOString(),
    mode: opts.mode,
    distDir: opts.distDir,
    outDir: opts.outDir,
    nativeDir: opts.nativeDir,
    chromeExecutable: chromePath,
    viewport: VIEWPORT,
    renderBackend,
    captures,
    stage1Stability,
    refreshRestoration,
    counts: {
      capturesTotal: captures.length,
      captureErrors,
      fallbackViews: fallbackCount,
      consoleErrors: consoleErrors.length,
      pageErrors: pageErrors.length,
      failedRequests: failedRequests.length,
      ignoredExternalNetworkEvents: ignoredExternalNetworkEvents.length,
      blankCanvasFailures: blankFailures,
    },
    consoleErrors,
    pageErrors,
    failedRequests,
    ignoredExternalNetworkEvents,
    stitch: stitchResult
      ? {
          ok: stitchResult.ok,
          sheetsDir: stitchResult.sheetsDir,
          totals: stitchResult.summary?.totals ?? null,
          contactSheets: stitchResult.summary?.contact_sheets ?? [],
        }
      : null,
    passed: opts.strict ? strictPassed : corePassed,
    strictPassed,
  };
}

export async function writeReport(report) {
  const { captures, renderBackend, stage1Stability, refreshRestoration, counts, stitch } = report;
  const reportPath = path.join(report.outDir, 'report.json');
  await fsp.writeFile(reportPath, JSON.stringify(report, null, 2), 'utf8');

  console.log('\n=== SimMaster Visual Parity Audit Summary ===');
  console.log(`  Mode:             ${report.mode}`);
  console.log(`  Backend / GPU:    ${renderBackend?.backendBadge ?? 'n/a'} / ${renderBackend?.gpuName ?? 'n/a'}`);
  console.log(`  Measured FPS:     ${renderBackend?.measuredFps ?? 'n/a'} fps`);
  console.log(`  Captures:         ${captures.length} total (${counts.captureErrors} errors, ${counts.fallbackViews} fallbacks)`);
  console.log(`  Console/Page Err: ${counts.consoleErrors} console.error, ${counts.pageErrors} pageerror`);
  console.log(`  Failed HTTP >=400:${counts.failedRequests}`);
  if (stage1Stability) {
    console.log(`  Stability (2s):   ${stage1Stability.passed ? 'PASS' : 'FAIL'} (idle ${stage1Stability.idleMeasuredFps} fps)`);
  }
  if (refreshRestoration) {
    console.log(
      `  Refresh Restore:  ${refreshRestoration.passed ? 'PASS' : 'FAIL'} ` +
        `(arenaRestored=${refreshRestoration.arenaRestored}, splashSkipped=${refreshRestoration.splashSkipped})`
    );
  }
  if (stitch?.totals) {
    const t = stitch.totals;
    console.log(`  Stitched Sheets:  ${t.pairs} pairs, ${t.contact_sheets} 2x2 sheets -> ${stitch.sheetsDir}`);
  }
  console.log(`  Report:           ${reportPath}`);
}

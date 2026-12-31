import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';

import { parseCliArgs, REPO_ROOT } from '../parity/options.mjs';
import { evaluateStability } from '../parity/checks.mjs';
import { buildReport, createRecorder, createTelemetry } from '../parity/report.mjs';

const baseUrl = 'http://127.0.0.1:3412';

test('parity CLI accepts both path syntaxes, case-insensitive modes and existing flags', () => {
  const defaults = parseCliArgs([]);
  assert.equal(defaults.mode, 'stage1');
  assert.equal(defaults.distDir, path.join(REPO_ROOT, 'tmp/preview/web'));
  assert.equal(defaults.outDir, path.join(REPO_ROOT, 'tmp/parity-diff'));
  assert.equal(defaults.nativeDir, path.join(REPO_ROOT, 'tmp/native-ref'));
  assert.equal(defaults.stitch, true);
  assert.equal(defaults.strict, false);
  assert.equal(defaults.keepProfile, false);
  assert.equal(parseCliArgs(['-h']).help, true);
  assert.equal(parseCliArgs(['--help']).help, true);
  const opts = parseCliArgs([
    '--mode=FULL', '--dist', 'build/web', '--native=tmp/原版 对比', '--out', 'tmp/web 对比',
    '--no-stitch', '--strict', '--keep-profile',
  ]);
  assert.equal(opts.mode, 'full');
  assert.equal(opts.distDir, path.resolve('build/web'));
  assert.equal(opts.outDir, path.resolve('tmp/web 对比'));
  assert.equal(opts.nativeDir, path.resolve('tmp/原版 对比'));
  assert.equal(opts.stitch, false);
  assert.equal(opts.strict, true);
  assert.equal(opts.keepProfile, true);
  assert.throws(() => parseCliArgs(['--mode', 'short']), /Invalid --mode/);
  assert.throws(() => parseCliArgs(['--out']));
  assert.throws(() => parseCliArgs(['--unknown']));
});

test('parity telemetry separates page, console and HTTP errors and merges server failures once', () => {
  const { onEvent, finish } = createTelemetry(baseUrl);
  const emit = (method, params) => onEvent({ method, params });
  emit('Runtime.consoleAPICalled', { type: 'error', args: [{ value: 'error' }, { value: 42 }] });
  emit('Runtime.exceptionThrown', { exceptionDetails: { text: 'Exception', lineNumber: 0 } });
  emit('Network.responseReceived', { response: { url: baseUrl + '/404', status: 404 } });
  emit('Network.responseReceived', { response: { url: 'https://example.invalid/', status: 500 } });
  emit('Network.requestWillBeSent', { requestId: 'net', request: { url: baseUrl + '/failed' } });
  emit('Network.loadingFailed', { requestId: 'net', errorText: 'Network error' });
  emit('Network.requestWillBeSent', { requestId: 'aborted', request: { url: baseUrl + '/ignored' } });
  emit('Network.loadingFailed', { requestId: 'aborted', canceled: true });
  const result = finish([{ url: '/404', status: 404 }, { url: '/500', status: 500, source: 'static-server' }]);
  assert.deepEqual(result.consoleErrors.map(e => e.text), ['error 42']);
  assert.deepEqual(result.pageErrors.map(e => [e.text, e.line]), [['Exception', 0]]);
  assert.deepEqual(result.ignoredExternalNetworkEvents.map(e => e.kind), ['http-error']);
  assert.deepEqual(result.failedRequests.map(e => e.status), [404, 0, 500]);
});

test('capture errors are recorded without skipping later screenshots', async (t) => {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  const paths = [];
  const cdp = {
    async screenshot(file) { paths.push(file); return 123; },
    async eval() { return { screen: 'arena', selectedRobotId: 3, renderStats: { fps: 60 } }; },
  };
  const { recordCapture, captures } = createRecorder(cdp, 'shots');
  await recordCapture('fail', 'fail.png', async () => { throw new Error('not ready'); });
  await recordCapture('ok', 'ok.png', async () => ({ status: 'fallback' }));
  assert.deepEqual(paths, [path.join('shots', 'ok.png')]);
  assert.equal(captures[0].error, 'not ready');
  assert.equal(captures[0].ok, false);
  assert.equal(captures[1].ok, true);
  assert.equal(captures[1].status, 'fallback');
  assert.equal(captures[1].bytes, 123);
  assert.equal(captures[1].stateSummary.fps, 60);
});

test('report preserves normal and strict verdicts and fails on blank canvases', () => {
  const opts = parseCliArgs(['--no-stitch']);
  const result = {
    captures: [{ ok: true, status: 'captured' }],
    telemetry: createTelemetry(baseUrl).finish([]),
    stage1Stability: { passed: true },
    refreshRestoration: null,
  };
  const report = (changes, strict = false, stitch = null) =>
    buildReport({ ...opts, strict }, 'test', { ...result, ...changes }, stitch);
  const ok = report({});
  assert.deepEqual(ok.viewport, { width: 1280, height: 720 });
  assert.equal(ok.passed, true);
  assert.equal(ok.strictPassed, true);
  assert.equal(ok.stitch, null);
  const strictOnly = [
    { captures: [{ ok: true, status: 'fallback' }] },
    { refreshRestoration: { passed: false } },
    { telemetry: { ...result.telemetry, consoleErrors: [{}] } },
  ];
  for (const change of strictOnly) {
    assert.equal(report(change).passed, true);
    assert.equal(report(change).strictPassed, false);
    assert.equal(report(change, true).passed, false);
  }
  for (const change of [
    { stage1Stability: { passed: false } }, { captures: [{ ok: false, status: 'error' }] },
    { telemetry: { ...result.telemetry, pageErrors: [{}] } },
    { telemetry: { ...result.telemetry, failedRequests: [{}] } },
  ]) assert.equal(report(change).passed, false);
  const blank = report({}, false, { ok: true, summary: { totals: { blank_failures: 2 } } });
  assert.equal(blank.passed, false);
  assert.equal(blank.counts.blankCanvasFailures, 2);
});

test('physics verdict measures displacement from idle end and detects invalid positions, HP and frozen frames', () => {
  const pose = { x: 1, y: 0, z: 0.1, upZ: 1 };
  const start = { phase: 'idle-start', pose: { ...pose, x: 0 } };
  const idle = { phase: 'idle-end', pose };
  const drive = { phase: 'drive-end', pose: { ...pose, x: 4, y: 4 }, hp: 100, screen: 'arena' };
  const check = (end, frames = 120) => evaluateStability([start, idle, { ...drive, ...end }],
    { fps: frames / 2, elapsedMs: 2000, frames }, true);
  assert.equal(check({}).passed, true);
  assert.equal(check({}).poseMovedMeters, 5);
  assert.equal(check({}, 9).passed, false);
  assert.equal(check({ hp: 0 }).passed, false);
  assert.equal(check({ screen: 'menu' }).passed, false);
  for (const invalid of [{ x: NaN }, { y: 55 }, { z: -2 }, { upZ: 0.2 }]) {
    const result = check({ pose: { ...pose, ...invalid } });
    assert.equal(result.passed, false);
    assert.equal(result.poseStable, false);
  }
});

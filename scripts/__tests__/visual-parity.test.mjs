import assert from 'node:assert/strict';
import processes from 'node:child_process';
import { EventEmitter, getEventListeners } from 'node:events';
import { readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import timers from 'node:timers/promises';
import { Script } from 'node:vm';

import { parseCliArgs, REPO_ROOT } from '../parity/options.mjs';
import { chromeArgs } from '../parity/browser.mjs';
import { CdpClient } from '../parity/cdp.mjs';
import { captureSettings } from '../parity/overlays.mjs';
import { withProcess } from '../parity/process.mjs';
import { runScenarios } from '../parity/scenarios.mjs';
import { evaluateRefresh, evaluateStability } from '../parity/checks.mjs';
import { buildReport, createRecorder, createTelemetry, screenshotName } from '../parity/report.mjs';

const baseUrl = 'http://127.0.0.1:3412';

test('parity CLI accepts both path syntaxes, case-insensitive modes and existing flags', () => {
  const defaults = parseCliArgs([]);
  assert.equal(defaults.mode, 'stage1');
  assert.equal(defaults.distDir, path.join(REPO_ROOT, 'build/web'));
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
  await recordCapture('fail-example', async () => { throw new Error('not ready'); });
  await recordCapture('ok-example', async () => ({ status: 'fallback' }));
  assert.deepEqual(paths, [path.join('shots', 'ok-web-example.png')]);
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

test('Chrome uses a muted, headless profile and a pipe instead of a listening debug socket', () => {
  const profile = path.resolve('tmp', 'visual-parity-audit', 'test profile');
  const args = chromeArgs(profile);
  for (const arg of [
    '--headless=new', '--mute-audio', '--user-data-dir=' + profile, '--remote-debugging-pipe',
    '--disable-background-networking', '--window-size=1280,720',
  ]) assert.ok(args.includes(arg), arg);
  assert.equal(args.some(arg => arg.startsWith('--remote-debugging-port')), false);
});

test('audit cleanup stops its process tree once and releases listeners on success, errors and cancellation', async t => {
  let child;
  const pid = 99999999;
  const directory = path.resolve('tmp', 'visual-parity-audit', 'test');
  const spawn = t.mock.method(processes, 'spawn', file => {
    child = Object.assign(new EventEmitter(), { pid, exitCode: null, signalCode: null });
    queueMicrotask(() => {
      if (file === 'missing') {
        child.pid = undefined;
        // Real Node spawn ENOENT emits only 'error' and NEVER emits 'close'.
        child.emit('error', Error('missing executable'));
      } else child.emit('spawn');
    });
    return child;
  });
  const taskkill = t.mock.method(processes, 'spawnSync', () => {
    child.emit('close', null);
    return { status: 0 };
  });
  const kill = t.mock.method(process, 'kill', () => child.emit('close', null));
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); taskkill.mock.restore(); syncBuiltinESMExports(); });
  const exitListeners = process.listenerCount('exit');
  for (const action of ['succeed', 'fail', 'cancel', 'missing']) {
    const controller = new AbortController();
    const signal = controller.signal;
    const result = withProcess(action, [], { directory, signal }, async (_, closed) => {
      if (action === 'fail') throw Error('scenario failed');
      if (action === 'cancel') {
        controller.abort(Error('audit cancelled'));
        await closed;
      }
      return 42;
    });
    if (action === 'succeed') assert.equal(await result, 42);
    else await assert.rejects(result, new RegExp(action));
    const options = spawn.mock.calls.at(-1).arguments[2];
    assert.equal(options.cwd, directory);
    assert.equal(options.env.TMPDIR, directory);
    assert.equal(options.detached, process.platform !== 'win32');
    assert.equal(getEventListeners(signal, 'abort').length, 0);
    assert.equal(process.listenerCount('exit'), exitListeners);
  }
  const windows = process.platform === 'win32';
  const calls = windows ? taskkill.mock.calls : kill.mock.calls;
  assert.equal(calls.length, 3);
  for (const call of calls) {
    assert.deepEqual(call.arguments.slice(0, 2), windows
      ? ['taskkill', ['/PID', String(pid), '/T', '/F']] : [-pid, 'SIGKILL']);
  }
});

function mockPipe(t) {
  const input = new PassThrough();
  const output = new PassThrough();
  t.after(() => { input.destroy(); output.destroy(); });
  const requests = [];
  input.on('data', chunk => requests.push(JSON.parse(chunk.toString().slice(0, -1))));
  const cdp = new CdpClient(input, output);
  return { requests, output, cdp };
}

test('CDP pipe routes out-of-order replies and fragmented Unicode browser events without losing bytes', async t => {
  const { requests, output, cdp } = mockPipe(t);
  const events = [];
  cdp.onEvent(event => events.push(event));
  const first = cdp.send('Page.enable');
  const second = cdp.send('Runtime.enable');
  assert.deepEqual(requests.map(x => x.method), ['Page.enable', 'Runtime.enable']);
  const event = { method: 'Log.entryAdded', params: { text: '场地道具' } };
  const payload = Buffer.from(JSON.stringify({ id: 2, result: { ok: true } }) + '\0' +
    JSON.stringify(event) + '\0' + JSON.stringify({ id: 1, result: { ok: false } }) + '\0');
  const split = payload.indexOf('场') + 1;
  output.write(payload.subarray(0, split));
  output.write(payload.subarray(split));
  assert.deepEqual(await Promise.all([first, second]), [{ ok: false }, { ok: true }]);
  assert.deepEqual(events, [event]);

  const evaluation = cdp.eval('missing()');
  output.write(JSON.stringify({ id: 3, result: { exceptionDetails: { text: 'not defined' } } }) + '\0');
  await assert.rejects(evaluation, /not defined/);
  assert.equal(cdp.closed, false);
});

test('CDP rejects every pending call on disconnect, malformed responses and command deadlines', async t => {
  for (const reason of ['close', 'invalid', 'timeout']) {
    const { cdp, output } = mockPipe(t);
    const calls = [cdp.send('Page.enable', {}, 20), cdp.send('Runtime.enable')];
    if (reason === 'close') output.destroy();
    if (reason === 'invalid') output.write('not JSON\0');
    const results = await Promise.allSettled(calls);
    assert.ok(results.every(r => r.status === 'rejected'));
    assert.equal(results[0].reason, results[1].reason);
    if (reason === 'timeout') assert.match(results[0].reason.message, /timeout.*Page.enable/);
    assert.ok(cdp.closed);
    await assert.rejects(cdp.send('Page.reload'), results[0].reason);
  }
});

test('telemetry compares exact origins and retires request IDs after completion', () => {
  const { onEvent, finish } = createTelemetry(baseUrl);
  onEvent({ method: 'Log.entryAdded', params: { entry: { level: 'error', url: baseUrl + '0/other' } } });
  onEvent({ method: 'Network.requestWillBeSent', params: { requestId: 1, request: { url: baseUrl + '/ok' } } });
  onEvent({ method: 'Network.loadingFinished', params: { requestId: 1 } });
  onEvent({ method: 'Network.loadingFailed', params: { requestId: 1 } });
  const result = finish([]);
  assert.equal(result.consoleErrors.length, 0);
  assert.equal(result.ignoredExternalNetworkEvents.length, 1);
  assert.equal(result.failedRequests.length, 0);
});

test('a missing pose, unchanged displacement or unchanged frame cannot pass the drive check', () => {
  const pose = { x: 1, y: 2, z: 0.1, upZ: 1 };
  const idle = { phase: 'idle-end', pose };
  const end = { phase: 'drive-end', hp: 200, screen: 'arena', pose: { ...pose, y: 4 } };
  const raf = { frames: 120, elapsedMs: 2000, fps: 60 };
  assert.equal(evaluateStability([idle, end], raf, false).passed, false);
  for (const value of [pose, null, { ...pose, x: null }, { ...pose, upZ: null }]) {
    assert.equal(evaluateStability([idle, { ...end, pose: value }], raf, true).passed, false);
  }
});

test('refresh requires the same arena, a new rendered document and no splash/menu transients', () => {
  const pre = { screen: 'arena', arenaId: 'rmuc2027_7v7', url: baseUrl };
  const post = { ...pre, ready: true, splashSeen: false, menuSeen: false };
  const ok = evaluateRefresh(pre, post, 'arena');
  assert.equal(ok.passed, true);
  assert.deepEqual(ok.reasons, []);
  for (const change of [
    { arenaId: 'lab_flat' }, { screen: 'menu' }, { ready: false }, { splashSeen: true }, { menuSeen: true },
  ]) {
    const result = evaluateRefresh(pre, { ...post, ...change }, 'arena');
    assert.equal(result.passed, false);
    assert.ok(result.reasons.length > 0);
  }
  assert.equal(evaluateRefresh(pre, null, null).passed, false);
});

test('stitching is optional but a requested stitch failure fails the audit', () => {
  const opts = parseCliArgs([]);
  const result = {
    captures: [{ ok: true, status: 'captured' }],
    telemetry: createTelemetry(baseUrl).finish([]), stage1Stability: { passed: true },
  };
  const failed = buildReport(opts, 'test', result, { ok: false, error: 'Missing Pillow' });
  assert.equal(failed.passed, false);
  assert.equal(failed.stitch.error, 'Missing Pillow');
  assert.equal(buildReport({ ...opts, stitch: false }, 'test', result, null).passed, true);
});

function skipDelays(t) {
  // Advance scenario delays without starting a browser, navigating, creating files or opening sockets.
  const sleep = t.mock.method(timers, 'setTimeout', async () => {});
  syncBuiltinESMExports();
  t.after(() => { sleep.mock.restore(); syncBuiltinESMExports(); });
}

test('audio capture verifies the actual SFX change and restores settings even after a failed screenshot', async t => {
  skipDelays(t);
  for (const initial of [75, 100, 0]) {
    let sfx = initial;
    const cdp = {
      async eval(expression) {
        if (expression.includes('valueAsNumber')) return { sfx, bgm: 35 };
        return { x: 50, y: 50, openOverlays: { settings: true } };
      },
      async send() {},
      async pressKey(key) {
        if (initial === 0) return; // A non-responsive control must produce a fallback.
        if (key === 'ArrowLeft') sfx--;
        if (key === 'ArrowRight') sfx++;
      },
    };
    const capture = async (id, action) => {
      const notes = await action();
      if (id !== '08b-settings-tab1-audio') return;
      assert.equal(notes.status, initial === 0 ? 'fallback' : 'captured');
      assert.equal(notes.before.sfx, initial);
      assert.equal(notes.during.sfx, initial === 100 ? 99 : initial === 0 ? 0 : 76);
      assert.equal(notes.during.bgm, 35);
      throw Error('screenshot failed');
    };
    await assert.rejects(captureSettings(cdp, capture, 'button'), /screenshot failed/);
    assert.equal(sfx, initial);
  }
});

test('both audit modes schedule every intended PNG using the stitcher contract', async t => {
  skipDelays(t);
  t.mock.method(console, 'log', () => {});
  // Keep the Node-only audit checks independent of the optional Pillow installation.
  const catalog = readFileSync(path.join(REPO_ROOT, 'scripts/parity/sheet_pairs.py'), 'utf8');
  const views = Array.from(
    catalog.matchAll(/view_id="([^"]+)"[\s\S]*?web_candidates=\(\s*"([^"]+)"/g), m => [m[1], m[2]],
  );
  assert.equal(views.length, 22);
  const pairs = new Map(views);
  assert.equal(pairs.size, views.length, 'duplicate stitcher view ID');
  assert.equal(new Set(pairs.values()).size, views.length, 'duplicate primary Web screenshot');
  for (const mode of ['stage1', 'full']) {
    const ids = [];
    const refresh = [];
    let hoveredRobot = false;
    let cameraMode = 3;
    const cdp = {
      async eval(expression) {
        new Script(expression);
        if (expression.includes('valueAsNumber')) return null;
        if (expression.includes('data-hover-robot-id') && expression.includes('data-hover-seat-status')) {
          hoveredRobot = expression.includes('data-hover-robot-id=\\"3\\"');
          return true;
        }
        const camera = expression.match(/\.setCameraMode\((\d+)\)/);
        if (camera) cameraMode = Number(camera[1]);
        return {
          ready: true, cameraMode, previewAimbotCamera: true, selectedRobotId: 3,
          screen: 'arena', arenaId: 'rmuc2027_7v7', openOverlays: {}, x: 25, y: 25,
        };
      },
      async send(_, params) { if (params.source) new Script(params.source); },
      async pressKey() {},
      async dispatchKey() {},
      async screenshotBuffer() { return Buffer.alloc(0); },
      async screenshot(file) { refresh.push(path.basename(file)); },
    };
    const capture = async (id, action) => {
      ids.push(id);
      assert.equal(screenshotName(id), pairs.get(id));
      await action();
    };
    await runScenarios(cdp, capture, baseUrl, { mode, outDir: 'unused' });
    assert.equal(new Set(ids).size, ids.length);
    if (mode === 'stage1') {
      assert.equal(hoveredRobot, false);
      assert.deepEqual(ids, [
        '06-arena-lab-flat', '04-arena-7v7-broadcast', '05-arena-7v7-tpv', '05b-arena-7v7-fpv', '06b-aimbot-low-exp',
      ]);
      assert.deepEqual(refresh, []);
    } else {
      assert.equal(hoveredRobot, true);
      assert.deepEqual(new Set([...ids, '18-refresh-restored']), new Set(pairs.keys()));
      assert.deepEqual(refresh, [pairs.get('18-refresh-restored')]);
    }
  }
});

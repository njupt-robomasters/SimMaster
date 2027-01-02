import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { numericVersion, resolveNativeBuildVersion } from '../../backend/common/build_version.mjs';
import { inspectEnvironment as inspectDoctorEnv } from '../doctor.mjs';
import { runContractSuite } from '../engine-contract.mjs';
import {
  buildSetupEnvironment,
  detectLauncherRid,
  planTestSteps,
  splitBuildArgs,
} from '../launcher.mjs';
import { numericVersionTuple, resolveBuildVersionInfo } from '../lib/build-version.mjs';
import { connectEngineWs, createEngineSession, waitForWebSocketOpen } from '../lib/engine-client.mjs';
import { connectOpenOcdTcl } from '../lib/openocd-tcl.mjs';
import { collectMacSigningTargets } from '../macos-bundle.mjs';
import { createPreviewServer, parseArgs as parsePreviewArgs } from '../preview-server.mjs';
import { verifyHandshake } from '../verify-engine-package.mjs';
import { createAssetsOverlay } from '../verify-mcu-timers.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');

test('single-source build version aligns archive, web and native generators onto <sha>[-dirty] / v*', () => {
  const info = resolveBuildVersionInfo('0.1.0', {
    env: {},
    gitInfo: { isDirty: false, exactVTag: null, shortSha: '442339e9' },
  });
  assert.equal(info.releaseVersion, '442339e9');
  assert.equal(info.webBuildVersion, '442339e9');
  assert.equal(info.expectedWebStampVersion, '442339e9');

  const dirtyInfo = resolveBuildVersionInfo('0.1.0', {
    env: {},
    gitInfo: { isDirty: true, exactVTag: null, shortSha: '442339e9' },
  });
  assert.equal(dirtyInfo.releaseVersion, '442339e9-dirty');
  assert.equal(dirtyInfo.webBuildVersion, '442339e9-dirty');

  const tagInfo = resolveBuildVersionInfo('0.1.0', {
    env: { SIMMASTER_BUILD_VERSION: 'v0.15.0' },
    gitInfo: { isDirty: true, exactVTag: null, shortSha: '442339e9' },
  });
  assert.equal(tagInfo.isTagBuild, true);
  assert.equal(tagInfo.releaseVersion, 'v0.15.0');

  // Native generator shares the exact same <sha>[-dirty] / v* format and honors SIMMASTER_BUILD_VERSION
  const nativeUnset = resolveNativeBuildVersion({ repoRoot: REPO_ROOT, env: {} });
  assert.match(nativeUnset, /^(?:v\S+|[0-9a-f]{6,40}(?:-dirty)?)$/);
  assert.equal(
    resolveNativeBuildVersion({ repoRoot: REPO_ROOT, env: { SIMMASTER_BUILD_VERSION: '442339e9' } }),
    '442339e9',
  );
  assert.deepEqual(numericVersionTuple('v1.2.3-rc.1', REPO_ROOT), [1, 2, 3, 0]);
  assert.equal(numericVersion('442339e9', REPO_ROOT), numericVersionTuple('442339e9', REPO_ROOT).join(','));
  assert.throws(() => numericVersionTuple('v70000.0.0', REPO_ROOT), /VERSIONINFO/);
});

test('.npmrc does not hardcode China npmmirror and dead verify-e2e scripts are deleted', () => {
  const npmrc = fs.readFileSync(path.join(REPO_ROOT, '.npmrc'), 'utf8');
  const activeLines = npmrc.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  assert.equal(activeLines.some((l) => /npmmirror|electron_mirror/i.test(l)), false);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'scripts', 'verify-e2e.mjs')), false);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'scripts', 'verify-e2e-engine.mjs')), false);
});

test('launcher.mjs routes build args cleanly, clears ELECTRON_SKIP_BINARY_DOWNLOAD on desktop/all, and includes render in test all', () => {
  assert.equal(detectLauncherRid('win32', 'x64'), 'windows-x64');
  assert.equal(detectLauncherRid('linux', 'x64'), 'linux-x64');
  assert.equal(detectLauncherRid('darwin', 'arm64'), 'macos-arm64');
  assert.equal(detectLauncherRid('darwin', 'x64'), null);
  assert.equal(detectLauncherRid('linux', 'arm64'), null);

  const split = splitBuildArgs(['--rid', 'linux-x64', '--all', '--version', 'v1.2.3', '--configuration', 'Release'], 'all');
  assert.deepEqual(split.engineArgs, ['--rid', 'linux-x64', '--configuration', 'Release']);
  assert.deepEqual(split.packageArgs, ['--rid', 'linux-x64', '--all', '--version', 'v1.2.3']);
  assert.throws(() => splitBuildArgs(['--rid'], 'all'), /requires a RID/);
  assert.throws(() => splitBuildArgs(['--web-only'], 'desktop'), /incompatible with "build desktop"/);

  const allSteps = planTestSteps('all', [], REPO_ROOT);
  assert.ok(allSteps.some((s) => s.tool === 'node' && s.args[0] === 'scripts/build-engine.mjs' && s.args.includes('--test')));
  assert.ok(allSteps.some((s) => s.tool === 'node' && s.args[0] === 'scripts/build-render.mjs' && s.args.includes('--test')));

  // setup desktop & setup all explicitly clear ELECTRON_SKIP_BINARY_DOWNLOAD and opt into China mirror only on demand
  const dirtyEnv = { ELECTRON_SKIP_BINARY_DOWNLOAD: '1', PATH: process.env.PATH };
  const desktopDefault = buildSetupEnvironment('desktop', dirtyEnv, []);
  assert.equal('ELECTRON_SKIP_BINARY_DOWNLOAD' in desktopDefault.env, false);
  assert.equal(desktopDefault.env.ELECTRON_MIRROR, undefined);

  const desktopMirror = buildSetupEnvironment('all', dirtyEnv, ['--china-mirror']);
  assert.equal('ELECTRON_SKIP_BINARY_DOWNLOAD' in desktopMirror.env, false);
  assert.match(desktopMirror.env.ELECTRON_MIRROR, /npmmirror/);
  assert.ok(desktopMirror.pnpmArgs.some((a) => a.startsWith('--config.electron_mirror=')));
});

test('preview-server blocks traversal, aligns HEAD/GET on loopback, handles /__health?q, rejects bad args and drops legacy PREVIEW_DIR', async (t) => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-preview-sec-'));
  t.after(() => fsp.rm(tmpRoot, { recursive: true, force: true }));
  const webDir = path.join(tmpRoot, 'web');
  const assetsDir = path.join(tmpRoot, 'assets');
  await fsp.mkdir(webDir, { recursive: true });
  await fsp.mkdir(assetsDir, { recursive: true });
  await fsp.writeFile(path.join(tmpRoot, 'secret.txt'), 'TOP-SECRET');
  const bigJs = 'console.log("hello");\n'.repeat(200);
  await fsp.writeFile(path.join(webDir, 'index.html'), '<h1>ok</h1>');
  await fsp.writeFile(path.join(webDir, 'app.js'), bigJs);

  // Legacy PREVIEW_DIR must be ignored; only SIMMASTER_PREVIEW_DIR works.
  const ignoredLegacy = parsePreviewArgs([], { env: { PREVIEW_DIR: webDir }, repoRoot: tmpRoot });
  assert.notEqual(ignoredLegacy.source, 'env');
  assert.equal(ignoredLegacy.webDirSource, 'default-missing');
  const validEnv = parsePreviewArgs([], { env: { SIMMASTER_PREVIEW_DIR: webDir }, repoRoot: tmpRoot });
  assert.equal(validEnv.webDir, webDir);
  assert.equal(validEnv.webDirSource, 'env');

  // Invalid CLI flags and invalid ports are rejected explicitly.
  assert.throws(() => parsePreviewArgs(['--por', '8080']), /Unknown option/);
  assert.throws(() => parsePreviewArgs(['--port', 'abc']), /Invalid port/);
  assert.throws(() => parsePreviewArgs(['--port', '70000']), /Port out of range/);
  assert.throws(() => parsePreviewArgs(['--dir']), /requires a value/);

  const server = createPreviewServer({ webDir, fallbackAssetsDir: assetsDir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  // /__health with query string returns 200
  const health = await fetch(`${base}/__health?t=123`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);

  // Traversal attempts return 404 (never serve secret.txt outside webDir)
  for (const probe of ['/../secret.txt', '/%2e%2e/secret.txt', '/assets/%2e%2e/secret.txt', '/..%5csecret.txt']) {
    const res = await fetch(base + probe);
    assert.equal(res.status, 404, probe);
  }

  // Loopback GET and HEAD return matching headers with zero uncached live Brotli
  const getRes = await fetch(`${base}/app.js`, { headers: { 'Accept-Encoding': 'br, gzip' } });
  const headRes = await fetch(`${base}/app.js`, { method: 'HEAD', headers: { 'Accept-Encoding': 'br, gzip' } });
  assert.equal(getRes.status, 200);
  assert.equal(headRes.status, 200);
  assert.equal(getRes.headers.get('content-encoding'), null);
  assert.equal(headRes.headers.get('content-encoding'), null);
  assert.equal(getRes.headers.get('content-length'), String(Buffer.byteLength(bigJs)));
  assert.equal(headRes.headers.get('content-length'), getRes.headers.get('content-length'));
});

test('macOS inside-out signing targets never touch Contents/Resources/engine/ or openocd_proxy/', async (t) => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-macsign-'));
  t.after(() => fsp.rm(tmpRoot, { recursive: true, force: true }));
  const bundle = path.join(tmpRoot, 'SimMaster.app');
  const contents = path.join(bundle, 'Contents');
  const resources = path.join(contents, 'Resources');
  const app = path.join(resources, 'app');
  const engine = path.join(resources, 'engine');
  const proxy = path.join(tmpRoot, 'openocd_proxy');
  const put = async (rel, mode = 0o644) => {
    const full = path.join(bundle, rel);
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, 'bin', { mode });
    return full;
  };
  const koffi = await put('Contents/Resources/app/node_modules/koffi/build/koffi/darwin_arm64/koffi.node');
  const ffmpeg = await put('Contents/Frameworks/Electron Framework.framework/Libraries/libffmpeg.dylib');
  const helperApp = path.join(bundle, 'Contents/Frameworks/SimMaster Helper.app');
  await fsp.mkdir(path.join(helperApp, 'Contents/MacOS'), { recursive: true });
  await put('Contents/Resources/engine/SimMaster.Engine', 0o755);
  await put('Contents/Resources/engine/runtime/libmujoco.dylib', 0o755);
  await put('Contents/Resources/engine/SimMaster Engine.app/Contents/MacOS/SimMaster Engine', 0o755);
  await fsp.mkdir(path.join(proxy, 'bin'), { recursive: true });
  await fsp.writeFile(path.join(proxy, 'bin', 'openocd'), 'bin', { mode: 0o755 });

  const targets = collectMacSigningTargets({ bundle, contents, resources, app, engine, proxy });
  assert.equal(targets.at(-1), bundle);
  assert.ok(targets.indexOf(koffi) < targets.indexOf(bundle));
  assert.ok(targets.indexOf(ffmpeg) < targets.indexOf(path.join(bundle, 'Contents/Frameworks/Electron Framework.framework')));
  assert.ok(targets.indexOf(helperApp) < targets.indexOf(bundle));
  assert.equal(
    targets.some((entry) => entry.includes(`${path.sep}engine${path.sep}`) || entry.endsWith(`${path.sep}engine`)),
    false,
    'Signing must never re-sign nested Contents/Resources/engine binaries',
  );
  assert.equal(
    targets.some((entry) => entry.includes('openocd_proxy')),
    false,
    'Signing must never re-sign decoupled openocd_proxy binaries',
  );
});

test('OpenOCD FastTcl survives idle pauses longer than commandTimeoutMs and tolerates unsolicited frames', async (t) => {
  const server = net.createServer((sock) => {
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\x1a')) !== -1) {
        const cmd = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (cmd === 'hang') continue;
        sock.write(`ok:${cmd}\x1a`);
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();

  const tcl = await connectOpenOcdTcl(port, { commandTimeoutMs: 120 });
  t.after(() => tcl.close());
  assert.equal(await tcl.command('poll'), 'ok:poll');
  // Stay idle LONGER than commandTimeoutMs (simulates long GDB breakpoint session)
  await delay(220);
  assert.equal(await tcl.command('resume'), 'ok:resume');
  // Hung in-flight command still times out properly
  await assert.rejects(tcl.command('hang', 60), /timed out/);
});

test('verify-mcu-timers overlay links untouched assets and isolates only target ecu.json', async (t) => {
  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-overlay-'));
  t.after(() => fsp.rm(tmpRoot, { recursive: true, force: true }));
  const src = path.join(tmpRoot, 'src-assets');
  const dst = path.join(tmpRoot, 'dst-assets');
  await fsp.mkdir(path.join(src, 'arenas', 'rmuc2027_7v7'), { recursive: true });
  await fsp.mkdir(path.join(src, 'robots', 'wheel_leg', 'local', 'firmware'), { recursive: true });
  await fsp.mkdir(path.join(src, 'robots', 'tunnel_sentry', 'local'), { recursive: true });
  await fsp.writeFile(path.join(src, 'arenas', 'rmuc2027_7v7', 'field.glb'), 'GLB');
  await fsp.writeFile(path.join(src, 'robots', 'wheel_leg', 'local', 'ecu.json'), '{"boards":[{"id":"a"}]}');
  await fsp.writeFile(path.join(src, 'robots', 'wheel_leg', 'local', 'firmware', 'a.elf'), 'ELF');
  await fsp.writeFile(path.join(src, 'robots', 'tunnel_sentry', 'local', 'ecu.json'), '{"boards":[{"id":"b"}]}');

  createAssetsOverlay(src, dst, ['wheel_leg']);
  assert.equal(fs.lstatSync(path.join(dst, 'arenas')).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(path.join(dst, 'robots', 'tunnel_sentry')).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(path.join(dst, 'robots', 'wheel_leg', 'local', 'ecu.json')).isFile(), true);
  assert.equal(fs.lstatSync(path.join(dst, 'robots', 'wheel_leg', 'local', 'firmware')).isSymbolicLink(), true);

  // Modifying overlay ecu.json must NOT mutate the source ecu.json
  await fsp.writeFile(path.join(dst, 'robots', 'wheel_leg', 'local', 'ecu.json'), '{"boards":[{"id":"modified"}]}');
  assert.equal(
    await fsp.readFile(path.join(src, 'robots', 'wheel_leg', 'local', 'ecu.json'), 'utf8'),
    '{"boards":[{"id":"a"}]}',
  );
});

test('engine-contract validates CLI argument and cleans contract-* temp dir in finally even on error', async (t) => {
  await assert.rejects(runContractSuite(undefined), /Usage:/);
  const tmpParent = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-contract-clean-'));
  t.after(() => fsp.rm(tmpParent, { recursive: true, force: true }));
  await assert.rejects(runContractSuite(path.join(tmpParent, 'nonexistent-engine'), { parentDir: tmpParent }));
  assert.deepEqual(await fsp.readdir(tmpParent), []);
});

test('doctor excludes web from readyScopes when web/node_modules is missing and ci-check rejects empty step selection', async (t) => {
  const emptyRepo = await fsp.mkdtemp(path.join(os.tmpdir(), 'simmaster-doctor-empty-'));
  t.after(() => fsp.rm(emptyRepo, { recursive: true, force: true }));
  const report = inspectDoctorEnv({ repoRoot: emptyRepo });
  assert.equal(report.readyScopes.includes('web'), false);
  assert.equal(report.readyScopes.includes('desktop'), false);

  assert.throws(
    () => execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'ci-check.mjs'), 'render', '--fast'], {
      stdio: 'pipe',
      windowsHide: true,
    }),
    (err) => err && err.status === 2 && /No CI steps selected/.test(String(err.stderr)),
  );
});

test('engine-client returns string token, fails fast on WS rejection, and verifyHandshake/mcu-debug-client use valid auth subprotocol', async (t) => {
  const tokenHex = 'a1b2c3d4'.repeat(8);
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (String(url).endsWith('/v1/session')) {
      return Response.json({ token: tokenHex, engineApiVersion: 2, protocolRegistered: false });
    }
    throw new Error('Unexpected fetch URL: ' + url);
  });

  const issuedToken = await createEngineSession('http://127.0.0.1:41234', { timeoutMs: 2000 });
  assert.equal(typeof issuedToken, 'string');
  assert.equal(issuedToken, tokenHex);

  await assert.rejects(
    connectEngineWs({ endpoint: 'http://127.0.0.1:41234', token: undefined, clientId: 'test' }),
    /non-empty session token/,
  );

  // waitForWebSocketOpen rejects immediately on close/error instead of hanging until timeoutMs
  const failingWs = new EventTarget();
  failingWs.readyState = WebSocket.CONNECTING;
  failingWs.close = () => { failingWs.readyState = WebSocket.CLOSED; };
  const startMs = Date.now();
  queueMicrotask(() => {
    failingWs.readyState = WebSocket.CLOSED;
    failingWs.dispatchEvent(Object.assign(new Event('close'), { code: 1006, reason: 'auth rejected' }));
  });
  await assert.rejects(waitForWebSocketOpen(failingWs, 10000), /closed before opening/);
  assert.ok(Date.now() - startMs < 2000, 'waitForWebSocketOpen must reject immediately on close');

  // verifyHandshake sends the real 64-hex token in subprotocol and completes engine.hello -> engine.welcome
  const OriginalWebSocket = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = OriginalWebSocket; });
  const observedProtocols = [];
  globalThis.WebSocket = class MockEngineWs extends EventTarget {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    constructor(url, protocols) {
      super();
      assert.equal(url, 'ws://127.0.0.1:41234/ws');
      observedProtocols.push(protocols);
      this.protocol = protocols[0];
      this.readyState = MockEngineWs.CONNECTING;
      queueMicrotask(() => {
        this.readyState = MockEngineWs.OPEN;
        this.dispatchEvent(new Event('open'));
      });
    }
    send(raw) {
      const msg = JSON.parse(raw);
      assert.equal(msg.type, 'engine.hello');
      assert.equal(msg.payload.token, tokenHex);
      queueMicrotask(() => {
        this.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({
            id: msg.id,
            type: 'engine.welcome',
            payload: {
              hostMode: 'standalone',
              enginePid: 9876,
              assetsLocal: false,
              assetsOverridden: false,
              capabilities: {
                availableMcuBackends: ['qemu'],
                canUseOpenOcd: true,
                canUseNativeRender: true,
                availableRenderBackends: ['three-webgpu', 'three-webgl2', 'render-shm'],
              },
            },
          }),
        }));
      });
    }
    close() {
      this.readyState = MockEngineWs.CLOSED;
      queueMicrotask(() => this.dispatchEvent(new Event('close')));
    }
  };

  await verifyHandshake('http://127.0.0.1:41234', { pid: 9876, protocolVersion: 1, engineVersion: '442339e9' });
  assert.deepEqual(observedProtocols, [['simmaster', 'auth.' + tokenHex]]);

  // Regression guard: neither mcu-debug-client nor verify-engine-package may destructure `{ token }` from createEngineSession
  for (const rel of ['scripts/mcu-debug-client.mjs', 'scripts/verify-engine-package.mjs']) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.doesNotMatch(src, /\{\s*token\s*\}\s*=\s*await\s+createEngineSession/, rel + ' must not destructure string token');
  }
});

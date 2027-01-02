'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');

const source = name => fs.readFileSync(path.resolve(__dirname, '../src', name + '.cjs'), 'utf8');

test('desktop entry points keep graphics, shutdown and IPC contracts', () => {
  for (const name of ['main', 'preload', 'config', 'logger']) {
    execFileSync(process.execPath, ['--check', path.resolve(__dirname, '../src', name + '.cjs')], { stdio: 'pipe' });
  }
  const mainSrc = source('main');
  const preloadSrc = source('preload');
  const configSrc = source('config');
  const engineSrc = source('embedded-engine');
  const windowSrc = source('desktop-window');
  const updateSrc = source('desktop-updates');
  assert.doesNotMatch(mainSrc, /['"]\.\.['"],\s*['"]SimMaster['"]/);
  assert.match(mainSrc, /require\('\.\/logger\.cjs'\)/);
  assert.match(mainSrc, /createDesktopLogger\(\{\s*logDir\s*\}\)/);
  assert.match(engineSrc, /const ENGINE_GRACEFUL_SHUTDOWN_TIMEOUT_MS = 4000;/);
  assert.match(mainSrc, /resolvePlatformGpu\(\{\s*platform:\s*process\.platform,\s*graphicsFlags\s*\}\)/);
  assert.match(mainSrc, /applyGpuEnv\(process\.env, process\.platform, gpuPlatform\)/);
  assert.match(mainSrc, /needsLinuxGpuReexec\(process\.env, desiredGpuEnv, MANAGED_GPU_ENV_KEYS\)/);
  assert.match(engineSrc, /env: engineEnvironment\(process\.env\)/);
  assert.doesNotMatch(mainSrc, /if\s*\(\s*process\.env\[key\]\s*===\s*undefined\s*\)/);
  assert.doesNotMatch(configSrc, /--background-engine|backgroundEngine/);
  assert.doesNotMatch(engineSrc, /process\.kill\(pid,\s*'SIGTERM'\)[\s\S]{0,120}process\.kill\(pid,\s*'SIGKILL'\)/);
  for (const source of [mainSrc, preloadSrc]) {
    assert.doesNotMatch(source, /simmaster:(render-frame-state|render-configure|render-ray-fallback|shm-frame|open-shm|close-shm)/);
  }
  assert.doesNotMatch(mainSrc, /NativeSharedFramebufferReader/);
  assert.match(preloadSrc, /convertToRgba:\s*false/);
  assert.match(windowSrc, /contextIsolation:\s*true/);
  assert.match(windowSrc, /nodeIntegration:\s*false/);
  assert.match(windowSrc, /sandbox:\s*false/);
  assert.match(updateSrc, /stripUpdatedFromArgs\(buildRelaunchArgs\(argv\)\)/);
  assert.match(engineSrc, /detached:\s*process\.platform === 'linux'/);
  assert.match(engineSrc, /process\.kill\(-pid,\s*'SIGKILL'\)/);
  assert.doesNotMatch(mainSrc, /lastRenderFrameState/);
  assert.doesNotMatch(windowSrc, /path\.join\(resourcesPath,\s*'app',\s*'resources'\)/);
  assert.match(windowSrc, /resolveWindowIconPath/);
  assert.doesNotMatch(mainSrc, /simmaster:incoming-handoff|simmaster:handoff-ack|pendingIncomingHandoffs/);
  assert.doesNotMatch(preloadSrc, /sendHandoffAck|onIncomingHandoff|simmaster:incoming-handoff|simmaster:handoff-ack/);
  assert.match(preloadSrc, /hasDirectRenderShm:/);
  assert.match(preloadSrc, /openDirectRenderShm/);
  assert.match(preloadSrc, /closeDirectRenderShm/);
  assert.match(preloadSrc, /pollRenderFrame/);
  assert.match(mainSrc, /appendSwitch\('force_high_performance_gpu'\)/);
  for (const source of [mainSrc, preloadSrc]) {
    assert.doesNotMatch(source, /simmaster:(get|set)-gpu-preference/);
    assert.match(source, /simmaster:webgpu-attempt/);
  }
  assert.doesNotMatch(preloadSrc, /sendRenderFrameState|configureRender|onRenderRayFallback|notifyRenderRayFallback/);
});

test('desktop and preload keep release update controls and plain simmaster://launch', () => {
  const mainSrc = source('main');
  const preloadSrc = source('preload');
  const updateSrc = source('desktop-updates');
  // Updater wiring & startup cleanup / release check
  assert.match(updateSrc, /require\('\.\/updater\.cjs'\)/);
  assert.match(updateSrc, /cleanupUpdateBackup\(installDir\)/);
  assert.match(updateSrc, /checkForReleaseUpdate\(/);
  assert.match(updateSrc, /downloadAndStageUpdate\(/);
  assert.match(updateSrc, /launchDetachedSwapUpdater\(/);
  assert.match(mainSrc, /simmaster:get-update-state/);
  assert.match(mainSrc, /simmaster:check-for-updates/);
  assert.match(mainSrc, /simmaster:download-and-install-update/);
  assert.match(mainSrc, /simmaster:open-manual-download/);
  assert.match(mainSrc, /simmaster:update-state/);

  // Silent background-engine mode removed so waking Desktop always shows/focuses UI
  assert.doesNotMatch(mainSrc, /Launched in silent --background-engine mode/);
  assert.doesNotMatch(mainSrc, /let silentBg = args\.backgroundEngine/);
  assert.doesNotMatch(mainSrc, /const triggeredSilent/);
  assert.doesNotMatch(mainSrc, /launchedSilentBg/);
  assert.match(updateSrc, /if \(!staged\.ok\)/);

  // Preload exposes complete updater API on window.simmasterDesktop
  for (const method of [
    'getUpdateState',
    'checkForUpdates',
    'downloadAndInstallUpdate',
    'openManualDownload',
    'onUpdateState',
  ]) {
    assert.match(preloadSrc, new RegExp(`${method}:`), `preload should expose ${method}`);
  }
});

// Exercise the two packaged entry points together without a Chromium process,
// OS protocol registration, or a native engine. Only the host APIs are doubles.
test('main and preload replay links and the private endpoint from a portable package layout', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), '桌面 启动 ')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const resourcesPath = path.join(root, 'resources');
  const appDir = path.join(resourcesPath, 'app');
  const srcDir = path.join(appDir, 'src');
  const profile = path.join(root, 'user_data');
  const index = path.join(appDir, 'web', 'index.html');
  const icon = path.join(appDir, 'icons', 'icon.png');
  const enginePath = path.join(resourcesPath, 'engine', process.platform === 'win32' ? 'SimMaster.Engine.exe' : 'SimMaster.Engine');
  fs.cpSync(path.join(__dirname, '../src'), srcDir, { recursive: true, filter: file => !file.endsWith('.d.ts') });
  fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({ version: '0.1.0', main: 'src/main.cjs' }));
  for (const file of [index, icon, enginePath]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
  }

  const paths = new Map();
  const switches = new Map();
  const handlers = new Map();
  const logs = [];
  let win;
  let bridge;
  let launches = 0;
  let quits = 0;
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(), exitCode: null,
    stdin: { end: () => child.emit('exit', 0, null) },
  });
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true,
    getVersion: () => '0.1.0',
    setPath: (key, value) => paths.set(key, value),
    getPath: key => paths.get(key) || root,
    setAppLogsPath: dir => paths.set('logs', dir),
    commandLine: {
      appendSwitch: (key, value) => switches.set(key, value),
      getSwitchValue: () => '',
      hasSwitch: name => name === 'no-zygote',
    },
    requestSingleInstanceLock() {
      assert.equal(paths.get('userData'), profile);
      assert.equal(paths.get('sessionData'), profile);
      assert.equal(paths.get('logs'), path.join(profile, 'logs'));
      assert.equal(switches.get('disk-cache-dir'), path.join(profile, 'cache', 'chromium'));
      return true;
    },
    whenReady: () => Promise.resolve(),
    isReady: () => true,
    getGPUInfo: async () => ({ gpuDevice: [] }),
    getGPUFeatureStatus: () => ({}),
    quit: () => { quits++; },
  });
  const ipcMain = Object.assign(new EventEmitter(), {
    handle: (channel, callback) => handlers.set(channel, callback),
  });
  const mainFrameEvent = () => ({ sender: win.webContents, senderFrame: win.webContents.mainFrame });
  const ipcRenderer = Object.assign(new EventEmitter(), {
    invoke: (channel, ...args) => handlers.get(channel)(mainFrameEvent(), ...args),
    send: (channel, ...args) => ipcMain.emit(channel, mainFrameEvent(), ...args),
    sendSync(channel, ...args) {
      const event = mainFrameEvent();
      ipcMain.emit(channel, event, ...args);
      return event.returnValue;
    },
  });
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      win = this;
      this.options = options;
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: {},
        isOffscreen: () => options.webPreferences.offscreen,
        setFrameRate: hz => { this.hz = hz; },
        setWindowOpenHandler: handler => { this.openWindow = handler; },
        send: (channel, value) => ipcRenderer.emit(channel, {}, value),
      });
    }
    isDestroyed() { return false; }
    async loadURL(url) { this.url = url; }
  }
  const electron = {
    app, BrowserWindow, ipcMain, ipcRenderer,
    screen: { getPrimaryDisplay: () => ({ displayFrequency: 120 }) },
    contextBridge: { exposeInMainWorld(name, api) {
      assert.equal(name, 'simmasterDesktop');
      bridge = api;
    } },
  };
  const host = Object.assign(new EventEmitter(), {
    argv: ['SimMaster', '--headless=new', '--mute-audio', '--config-dir', profile,
      'simmaster://launch', 'simmaster://join?code=123456'],
    env: { USER: 'test' }, platform: process.platform, resourcesPath,
    execPath: path.join(root, 'SimMaster'),
    stdout: { write: line => logs.push(line) },
    stderr: { write: line => logs.push(line) },
  });
  function loadEntry(file) {
    const filename = path.join(srcDir, file);
    const load = createRequire(filename);
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
      __dirname: srcDir, process: host, setTimeout, clearTimeout, setImmediate,
      require(id) {
        if (id === 'electron') return electron;
        if (id === './platform/index.cjs') return {
          ...load(id),
          resolvePlatformGpu: () => ({ platform: host.platform, env: {}, switches: [], warnings: [], probe: undefined }),
        };
        if (id === './embedded-engine.cjs') return {
          createEmbeddedEngine: opts => load(id).createEmbeddedEngine({
            ...opts,
            spawnImpl(command, args) {
              assert.equal(command, enginePath);
              assert.equal(args.at(-1), path.join(appDir, 'web', 'assets'));
              launches++;
              return child;
            },
          }),
        };
        return load(id);
      },
    }, { filename });
  }

  loadEntry('main.cjs');
  await new Promise(setImmediate);
  assert.equal(launches, 1);
  assert.equal(win.url, pathToFileURL(index).href);
  assert.equal(win.options.icon, icon);
  assert.equal(win.options.show, false);
  assert.equal(win.options.webPreferences.preload, path.join(srcDir, 'preload.cjs'));
  assert.equal(win.hz, 120);
  assert.equal(switches.get('disable-features'), 'UseEcoQoSForBackgroundProcess');
  for (const flag of ['disable-renderer-backgrounding', 'disable-background-timer-throttling',
    'disable-backgrounding-occluded-windows']) assert.ok(switches.has(flag));

  child.stdout.emit('data', 'listening on http://127.0.0.1:31234\n');
  app.emit('second-instance', {}, ['simmaster://join?code=654321']);
  loadEntry('preload.cjs');
  const links = [], endpoints = [], states = [];
  bridge.onDeepLink(link => links.push(link.code));
  bridge.onEngineEndpoint(endpoint => endpoints.push(endpoint));
  bridge.onUpdateState(state => states.push(state));
  assert.deepEqual(links, []);
  bridge.notifyRendererReady();
  assert.deepEqual(links, ['123456', '654321']);
  assert.equal(launches, 1);
  assert.equal(endpoints.length, 1);
  assert.equal(endpoints[0].port, 31234);
  assert.match(endpoints[0].token, /^[0-9a-f]{64}$/);
  assert.deepEqual(await bridge.getEngineEndpoint(), endpoints[0]);
  assert.ok(!logs.join('').includes(endpoints[0].token));
  assert.deepEqual(await bridge.getUpdateState(), states[0]);
  assert.equal(states[0].status, 'idle');
  const foreign = { ...mainFrameEvent(), senderFrame: {} };
  await assert.rejects(handlers.get('simmaster:get-engine-endpoint')(foreign), /Private engine endpoint/);

  win.webContents.emit('did-start-loading');
  app.emit('open-url', { preventDefault() {} }, 'simmaster://join?code=112233');
  assert.equal(links.length, 2);
  bridge.notifyRendererReady();
  assert.deepEqual(links, ['123456', '654321', '112233']);
  assert.equal(endpoints.length, 2);
  assert.equal(endpoints[1].token, endpoints[0].token);
  assert.equal(states.length, 2);

  let prevented = 0;
  app.emit('before-quit', { preventDefault() { prevented++; } });
  await new Promise(setImmediate);
  assert.equal(prevented, 1);
  assert.equal(quits, 1);
  assert.ok(fs.existsSync(path.join(profile, 'desktop-config.json')));
});

test('dev mode falls back missing build/web/assets/* file:// requests to repo assets/* safely', async t => {
  const {
    resolveDevAssetFallbackUrl,
    registerDevAssetsFallback,
  } = require('../src/desktop-window.cjs');

  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), '桌面 开发 ')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const buildWebDir = path.join(root, 'build', 'web');
  const buildAssetsDir = path.join(buildWebDir, 'assets');
  const repoAssetsDir = path.join(root, 'assets');
  const outsideSecret = path.join(root, 'secret.txt');
  fs.mkdirSync(buildAssetsDir, { recursive: true });
  fs.mkdirSync(path.join(repoAssetsDir, 'robots', 'tunnel_sentry', 'local'), { recursive: true });
  fs.writeFileSync(path.join(buildWebDir, 'index.html'), '<!doctype html>');
  fs.writeFileSync(path.join(buildAssetsDir, 'App-chunk.js'), 'export {};');
  fs.writeFileSync(path.join(repoAssetsDir, 'manifest.json'), '{"schemaVersion":1,"files":[]}');
  fs.writeFileSync(path.join(repoAssetsDir, 'robots', 'tunnel_sentry', 'local', 'ecu.json'), '{}');
  fs.writeFileSync(outsideSecret, 'do-not-leak');

  const symlinkEscape = path.join(repoAssetsDir, 'escape.txt');
  try {
    fs.symlinkSync(outsideSecret, symlinkEscape);
  } catch {
    // Symlink creation may require elevation on Windows; skip symlink sub-check if unavailable.
  }

  // Missing manifest & versioned asset query fall back to <repoRoot>/assets
  assert.equal(
    resolveDevAssetFallbackUrl(pathToFileURL(path.join(buildAssetsDir, 'manifest.json')).href, {
      buildAssetsDir, repoAssetsDir,
    }),
    pathToFileURL(path.join(repoAssetsDir, 'manifest.json')).href,
  );
  assert.equal(
    resolveDevAssetFallbackUrl(
      `${pathToFileURL(path.join(buildAssetsDir, 'robots', 'tunnel_sentry', 'local', 'ecu.json')).href}?v=abcdef12`,
      { buildAssetsDir, repoAssetsDir },
    ),
    pathToFileURL(path.join(repoAssetsDir, 'robots', 'tunnel_sentry', 'local', 'ecu.json')).href,
  );

  // Existing Vite chunk in build/web/assets must NOT be overridden
  assert.equal(
    resolveDevAssetFallbackUrl(pathToFileURL(path.join(buildAssetsDir, 'App-chunk.js')).href, {
      buildAssetsDir, repoAssetsDir,
    }),
    null,
  );

  // Non-existent file, non-file URL, path traversal, and symlink escape are rejected
  assert.equal(
    resolveDevAssetFallbackUrl(pathToFileURL(path.join(buildAssetsDir, 'missing.json')).href, {
      buildAssetsDir, repoAssetsDir,
    }),
    null,
  );
  assert.equal(
    resolveDevAssetFallbackUrl('https://example.com/assets/manifest.json', { buildAssetsDir, repoAssetsDir }),
    null,
  );
  assert.equal(
    resolveDevAssetFallbackUrl(`${pathToFileURL(buildAssetsDir).href}/..%2f..%2fsecret.txt`, {
      buildAssetsDir, repoAssetsDir,
    }),
    null,
  );
  if (fs.existsSync(symlinkEscape)) {
    assert.equal(
      resolveDevAssetFallbackUrl(pathToFileURL(path.join(buildAssetsDir, 'escape.txt')).href, {
        buildAssetsDir, repoAssetsDir,
      }),
      null,
    );
  }

  const roots = {
    desktopRoot: path.join(root, 'desktop'),
    repoRoot: root,
    resourcesPath: path.join(root, 'electron', 'resources'),
  };

  // Packaged builds and explicit --url dev servers do NOT register the file:// fallback
  let registered = null;
  const fetchCalls = [];
  const makeElectron = (isPackaged) => ({
    app: { isPackaged },
    net: {
      fetch: async (input, init) => {
        fetchCalls.push({ input, init });
        return { ok: true };
      },
    },
    session: {
      defaultSession: {
        protocol: {
          isProtocolHandled: scheme => registered === scheme,
          handle: (scheme, handler) => {
            registered = scheme;
            makeElectron.handler = handler;
          },
        },
      },
    },
  });

  assert.equal(registerDevAssetsFallback({ electron: makeElectron(true), roots, cli: { url: null } }), false);
  assert.equal(registered, null);
  assert.equal(
    registerDevAssetsFallback({ electron: makeElectron(false), roots, cli: { url: 'http://127.0.0.1:5173/' } }),
    false,
  );
  assert.equal(registered, null);

  // Unpackaged dev mode loading build/web/index.html registers the fallback once
  const logs = [];
  const devElectron = makeElectron(false);
  assert.equal(
    registerDevAssetsFallback({
      electron: devElectron,
      roots,
      cli: { url: null },
      log: (level, msg) => logs.push(`${level}:${msg}`),
    }),
    true,
  );
  assert.equal(registered, 'file');
  assert.equal(logs.length, 1);
  // Idempotent on second call
  assert.equal(registerDevAssetsFallback({ electron: devElectron, roots, cli: { url: null } }), false);

  // Rewrites missing asset to repo assets with bypassCustomProtocolHandlers: true
  const manifestReq = {
    url: `${pathToFileURL(path.join(buildAssetsDir, 'manifest.json')).href}?v=12345678`,
    method: 'GET',
    headers: { accept: 'application/json' },
  };
  await makeElectron.handler(manifestReq);
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].input, pathToFileURL(path.join(repoAssetsDir, 'manifest.json')).href);
  assert.equal(fetchCalls[0].init.bypassCustomProtocolHandlers, true);
  assert.equal(fetchCalls[0].init.method, 'GET');

  // Passes existing Vite chunks straight through with bypassCustomProtocolHandlers: true
  const chunkReq = {
    url: pathToFileURL(path.join(buildAssetsDir, 'App-chunk.js')).href,
    method: 'GET',
    headers: {},
  };
  await makeElectron.handler(chunkReq);
  assert.equal(fetchCalls.length, 2);
  assert.equal(fetchCalls[1].input, chunkReq);
  assert.equal(fetchCalls[1].init.bypassCustomProtocolHandlers, true);
});

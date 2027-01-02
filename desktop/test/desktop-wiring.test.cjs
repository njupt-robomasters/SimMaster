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

test('desktop entry points pass syntax check and keep core security and architecture invariants', () => {
  for (const name of ['main', 'preload', 'config', 'logger', 'embedded-engine', 'desktop-window']) {
    execFileSync(process.execPath, ['--check', path.resolve(__dirname, '../src', name + '.cjs')], { stdio: 'pipe' });
  }
  const mainSrc = source('main');
  const preloadSrc = source('preload');
  const engineSrc = source('embedded-engine');
  const windowSrc = source('desktop-window');

  assert.match(windowSrc, /contextIsolation:\s*true/);
  assert.match(windowSrc, /nodeIntegration:\s*false/);
  assert.match(windowSrc, /sandbox:\s*false/);
  assert.match(windowSrc, /will-frame-navigate/);
  assert.doesNotMatch(windowSrc, /simmaster:key-intercept/);
  assert.doesNotMatch(preloadSrc, /simmaster:key-intercept|onKeyIntercept/);
  assert.match(engineSrc, /detached:\s*process\.platform !== 'win32'/);
  assert.match(engineSrc, /--session-token-stdin/);
  assert.doesNotMatch(engineSrc, /'--session-token',/);
  assert.match(preloadSrc, /webUtils/);
  assert.match(mainSrc, /appendSwitch\('force_high_performance_gpu'\)/);
  assert.match(mainSrc, /resolveInstallRoot/);
});

// Exercise the two packaged entry points together without a Chromium process,
// OS protocol registration, or a native engine. Only the host APIs are doubles.
test('main and preload replay links, guard all 13 IPC channels, handle macOS pre-ready open-url, and survive quit config write errors', async t => {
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
  const stdinChunks = [];
  let win;
  let bridge;
  let launches = 0;
  let quits = 0;
  let appReady = false;
  let resolveReady;
  const readyPromise = new Promise(resolve => { resolveReady = resolve; });
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    exitCode: null,
    signalCode: null,
    stdin: {
      on() {},
      write(chunk) { stdinChunks.push(String(chunk)); },
      end: () => {
        child.exitCode = 0;
        child.emit('exit', 0, null);
      },
    },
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
    whenReady: () => readyPromise,
    isReady: () => appReady,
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
  let createdWindows = 0;
  class BrowserWindow extends EventEmitter {
    constructor(options) {
      super();
      assert.equal(appReady, true, 'BrowserWindow must never be created before app.isReady()');
      createdWindows += 1;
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
    webUtils: { getPathForFile: f => f?.path || '' },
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
  let failSaveConfig = false;
  function loadEntry(file) {
    const filename = path.join(srcDir, file);
    const load = createRequire(filename);
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
      __dirname: srcDir, process: host, setTimeout, clearTimeout, setImmediate,
      require(id) {
        if (id === 'electron') return electron;
        if (id === './config.cjs') {
          const real = load(id);
          return {
            ...real,
            saveDesktopConfig(dir, cfg) {
              if (failSaveConfig) throw new Error('EPERM: config locked');
              return real.saveDesktopConfig(dir, cfg);
            },
          };
        }
        if (id === './platform/index.cjs') return {
          ...load(id),
          resolvePlatformGpu: () => ({ platform: host.platform, env: {}, switches: [], warnings: [], probe: undefined }),
        };
        if (id === './embedded-engine.cjs') return {
          createEmbeddedEngine: opts => load(id).createEmbeddedEngine({
            ...opts,
            spawnImpl(command, args) {
              assert.equal(command, enginePath);
              assert.ok(args.includes('--session-token-stdin'));
              assert.ok(!args.includes('--session-token'));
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

  // macOS cold-start open-url BEFORE app.whenReady() must NOT create BrowserWindow or crash.
  app.emit('open-url', { preventDefault() {} }, 'simmaster://launch');
  app.emit('open-url', { preventDefault() {} }, 'simmaster://join?code=778899');
  assert.equal(createdWindows, 0);

  // Now complete Electron ready transition.
  appReady = true;
  resolveReady();
  await new Promise(setImmediate);

  assert.equal(createdWindows, 1);
  assert.equal(launches, 1);
  assert.equal(stdinChunks.length, 1);
  assert.match(stdinChunks[0], /^[0-9a-f]{64}\n$/);
  const expectedToken = stdinChunks[0].trim();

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
  assert.deepEqual(links, ['123456', '778899', '654321']);
  assert.equal(launches, 1);
  assert.equal(endpoints.length, 1);
  assert.equal(endpoints[0].port, 31234);
  assert.equal(endpoints[0].token, expectedToken);
  assert.deepEqual(await bridge.getEngineEndpoint(), endpoints[0]);
  assert.ok(!logs.join('').includes(endpoints[0].token));
  assert.deepEqual(await bridge.getUpdateState(), states[0]);
  assert.equal(states[0].status, 'idle');

  // Verify ALL 13 IPC handlers in main.cjs reject non-main-frame callers!
  const foreign = { ...mainFrameEvent(), senderFrame: {} };
  const handleChannels = [
    'simmaster:toggle-fullscreen',
    'simmaster:protocol-status',
    'simmaster:get-engine-endpoint',
    'simmaster:clear-cache',
    'simmaster:getSystemUsername',
    'simmaster:get-update-state',
    'simmaster:check-for-updates',
    'simmaster:download-and-install-update',
    'simmaster:open-manual-download',
  ];
  assert.equal(handlers.size, handleChannels.length);
  for (const channel of handleChannels) {
    await assert.rejects(
      async () => handlers.get(channel)(foreign),
      channel === 'simmaster:get-engine-endpoint' ? /Private engine endpoint/ : /Unauthorized IPC/,
      `IPC handle channel ${channel} must reject non-main-frame sender`,
    );
  }
  const webGpuStateForeign = { ...foreign, returnValue: 'untouched' };
  ipcMain.emit('simmaster:webgpu-state', webGpuStateForeign);
  assert.equal(webGpuStateForeign.returnValue, null);
  const webGpuAttemptForeign = { ...foreign, returnValue: 'untouched' };
  ipcMain.emit('simmaster:webgpu-attempt', webGpuAttemptForeign, 'begin', 1);
  assert.equal(webGpuAttemptForeign.returnValue, false);
  const usernameSyncForeign = { ...foreign, returnValue: 'untouched' };
  ipcMain.emit('simmaster:getSystemUsernameSync', usernameSyncForeign);
  assert.equal(usernameSyncForeign.returnValue, '');

  // Foreign renderer-ready must not replay private engine endpoint or queued links
  win.webContents.emit('did-start-loading');
  app.emit('open-url', { preventDefault() {} }, 'simmaster://join?code=112233');
  ipcMain.emit('simmaster:renderer-ready', foreign);
  assert.equal(links.length, 3);
  assert.equal(endpoints.length, 1);

  bridge.notifyRendererReady();
  assert.deepEqual(links, ['123456', '778899', '654321', '112233']);
  assert.equal(endpoints.length, 2);
  assert.equal(endpoints[1].token, endpoints[0].token);
  assert.equal(states.length, 2);

  // Even if saveDesktopConfig throws during quit, engine cleanup & app.quit still execute!
  failSaveConfig = true;
  let prevented = 0;
  app.emit('before-quit', { preventDefault() { prevented++; } });
  await new Promise(setImmediate);
  assert.equal(prevented, 1);
  assert.equal(quits, 1);
  assert.equal(child.exitCode, 0);

  // Second-instance while quitting must NOT restart the engine!
  app.emit('second-instance', {}, ['simmaster://launch']);
  assert.equal(launches, 1);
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
  assert.equal(
    resolveDevAssetFallbackUrl(pathToFileURL(path.join(buildAssetsDir, 'App-chunk.js')).href, {
      buildAssetsDir, repoAssetsDir,
    }),
    null,
  );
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
  assert.equal(registerDevAssetsFallback({ electron: devElectron, roots, cli: { url: null } }), false);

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

test('desktop window initial title and missing-bundle fallback page localize cleanly for en-US and zh-CN OS locales', () => {
  const {
    resolveDesktopLocale,
    getDesktopWindowCopy,
    createDesktopWindow,
    loadDesktopWindow,
  } = require('../src/desktop-window.cjs');

  assert.equal(resolveDesktopLocale({ getLocale: () => 'en-US' }, {}), 'en-US');
  assert.equal(resolveDesktopLocale({ getLocale: () => 'fr-FR' }, {}), 'en-US');
  assert.equal(resolveDesktopLocale({ getLocale: () => 'zh-CN' }, {}), 'zh-CN');
  assert.equal(resolveDesktopLocale({ getLocale: () => 'zh-TW' }, {}), 'zh-CN');
  assert.equal(resolveDesktopLocale(null, { LANG: 'en_US.UTF-8' }), 'en-US');
  assert.equal(resolveDesktopLocale(null, { LANG: 'zh_CN.UTF-8' }), 'zh-CN');

  const enCopy = getDesktopWindowCopy('en-US');
  assert.equal(enCopy.title, 'SimMaster Full-Stack RoboMaster Simulator');
  assert.doesNotMatch(enCopy.title, /[\u4e00-\u9fff]/);
  assert.doesNotMatch(enCopy.missingBundleBody, /[\u4e00-\u9fff]/);

  const zhCopy = getDesktopWindowCopy('zh-CN');
  assert.equal(zhCopy.title, 'SimMaster 机甲全栈模拟器');

  for (const locale of ['en-US', 'zh-CN']) {
    let capturedTitle = null;
    let loadedUrl = null;
    class FakeBrowserWindow extends EventEmitter {
      constructor(options) {
        super();
        capturedTitle = options.title;
        this.webContents = Object.assign(new EventEmitter(), {
          isOffscreen: () => false,
          setWindowOpenHandler() {},
        });
      }
      loadURL(url) {
        loadedUrl = url;
        return Promise.resolve();
      }
    }
    const win = createDesktopWindow({
      electron: {
        app: {
          isPackaged: false,
          getLocale: () => locale,
          commandLine: { getSwitchValue: () => '' },
        },
        BrowserWindow: FakeBrowserWindow,
        screen: { getPrimaryDisplay: () => ({ displayFrequency: 60 }) },
        shell: { openExternal: async () => {} },
      },
      cli: { headless: true, headlessCheck: false, url: null },
      roots: { desktopRoot: os.tmpdir(), repoRoot: os.tmpdir(), resourcesPath: os.tmpdir() },
      desktopConfig: { windowBounds: { width: 1280, height: 720 } },
    });

    const expected = getDesktopWindowCopy(locale);
    assert.equal(capturedTitle, expected.title);

    loadDesktopWindow(win, {
      roots: {
        desktopRoot: path.join(os.tmpdir(), 'simmaster-nonexistent-desktop-dir'),
        repoRoot: path.join(os.tmpdir(), 'simmaster-nonexistent-repo-dir'),
        resourcesPath: path.join(os.tmpdir(), 'simmaster-nonexistent-res-dir'),
      },
      cli: { url: null },
      log: () => {},
      onFailure: () => {},
    });
    assert.ok(loadedUrl && loadedUrl.startsWith('data:text/html;charset=utf-8,'));
    const html = decodeURIComponent(loadedUrl.slice('data:text/html;charset=utf-8,'.length));
    assert.ok(html.includes(`lang="${expected.lang}"`));
    assert.ok(html.includes(`<h2>${expected.title}</h2>`));
    assert.ok(html.includes(expected.missingBundleBody));
    if (locale === 'en-US') {
      assert.doesNotMatch(html, /[\u4e00-\u9fff]/);
    }
  }
});

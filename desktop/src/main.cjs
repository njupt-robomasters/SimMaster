'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, ipcMain, screen } = require('electron');

const {
  parseCliArgs,
  parseDeepLinkUrl,
  buildRelaunchArgs,
  parseEngineListeningPort,
  normalizeGpuPreference,
  buildGpuChromiumSwitches,
  applyGpuEnv,
  resolveEffectiveGpuPreference,
  normalizeGpuAdapters,
  loadDesktopConfig,
  saveDesktopConfig,
} = require('./config.cjs');
const { NativeSharedFramebufferReader } = require('./shm-bridge.cjs');

const PROTOCOL_SCHEME = 'simmaster';
const ENGINE_GRACEFUL_SHUTDOWN_TIMEOUT_MS = 4000;
const cli = parseCliArgs(process.argv.slice(1));

// Redirect Electron userData when automated tests pass --config-dir
const configDir = cli.configDir || app.getPath('userData');
const logDir = cli.logDir || path.join(configDir, 'logs');
if (cli.configDir) {
  app.setPath('userData', cli.configDir);
}

function appendLog(level, message) {
  const line = `[${new Date().toISOString()}] [${level}] ${message}\n`;
  if (level === 'ERROR') {
    process.stderr.write(line);
  } else {
    process.stdout.write(line);
  }
  try {
    fs.mkdirSync(logDir, { recursive: true });
    fs.appendFileSync(path.join(logDir, 'desktop.log'), line, 'utf8');
  } catch {
    // Ignore file logging failures in read-only locations
  }
}

// Load persisted GPU preference BEFORE app ready so Chromium GPU flags take effect
const desktopConfig = loadDesktopConfig(configDir);
let lastEnumeratedGpuAdapters = Array.isArray(desktopConfig.cachedGpuAdapters)
  ? desktopConfig.cachedGpuAdapters
  : [];
let effectiveGpuPreference = resolveEffectiveGpuPreference(
  desktopConfig,
  lastEnumeratedGpuAdapters,
);
const gpuSwitches = buildGpuChromiumSwitches(effectiveGpuPreference);
for (const sw of gpuSwitches) {
  app.commandLine.appendSwitch(sw);
}
// Disable Windows 11 EcoQoS & background tab/window throttling so desktop 3D simulation,
// WebRTC networking, and local engine telemetry stay responsive when switching to an IDE.
app.commandLine.appendSwitch('disable-features', 'UseEcoQoSForBackgroundProcess');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
// Always scrub managed GPU env keys first so stale values never leak across app.relaunch()
let gpuEnv = applyGpuEnv(process.env, effectiveGpuPreference, process.platform);

function makeEngineEndpoint(port, overrides = {}) {
  return {
    host: '127.0.0.1',
    port,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    healthUrl: `http://127.0.0.1:${port}/health`,
    pid: null,
    running: false,
    ready: false,
    executable: null,
    ...overrides,
  };
}

const isMac = process.platform === 'darwin';
let mainWindow = null;
let engineProcess = null;
const initialEnginePort = cli.enginePort ?? desktopConfig.lastEnginePort ?? 18740;
let engineEndpoint = makeEngineEndpoint(initialEnginePort);
let rendererReady = false;
const pendingDeepLinks = [];
const shmReader = new NativeSharedFramebufferReader();
let protocolStatus = {
  scheme: PROTOCOL_SCHEME,
  registered: false,
  platform: process.platform,
  supported: !isMac,
  error: null,
};
let isShuttingDown = false;
let isQuitting = false;
let launchedSilentBg = false;
let shutdownPromise = null;

// Collect initial deep links passed via CLI
for (const rawLink of cli.deepLinks) {
  const parsed = parseDeepLinkUrl(rawLink);
  if (parsed) pendingDeepLinks.push(parsed);
}

// Single-instance lock
const hasInstanceLock = app.requestSingleInstanceLock();
if (!hasInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, commandLine) => {
    const args = parseCliArgs(commandLine);
    let silentBg = args.backgroundEngine;
    for (const raw of args.deepLinks) {
      const parsed = parseDeepLinkUrl(raw);
      if (parsed) {
        if (parsed.backgroundEngine) silentBg = true;
        enqueueDeepLink(parsed);
      }
    }
    startEmbeddedEngineIfAvailable();
    if (silentBg) {
      return;
    }
    focusMainWindow();
  });
}

// macOS reserved URL handler
app.on('open-url', (event, rawUrl) => {
  event.preventDefault();
  const parsed = parseDeepLinkUrl(rawUrl);
  if (parsed) {
    enqueueDeepLink(parsed);
    focusMainWindow();
  }
});

function registerProtocolClient() {
  if (isMac) {
    // macOS protocol registration is configured through app bundle CFBundleURLTypes
    protocolStatus = {
      scheme: PROTOCOL_SCHEME,
      registered: false,
      platform: process.platform,
      supported: false,
      error: 'macOS handler uses bundle Info.plist registration.',
    };
    return protocolStatus;
  }
  try {
    let ok = false;
    if (process.defaultApp && process.argv.length >= 2) {
      ok = app.setAsDefaultProtocolClient(PROTOCOL_SCHEME, process.execPath, [
        path.resolve(process.argv[1]),
      ]);
    } else {
      ok = app.setAsDefaultProtocolClient(PROTOCOL_SCHEME);
    }
    protocolStatus = {
      scheme: PROTOCOL_SCHEME,
      registered: ok,
      platform: process.platform,
      supported: true,
      error: ok ? null : 'Protocol registration returned false.',
    };
    appendLog('INFO', `Protocol ${PROTOCOL_SCHEME}:// registration: ${ok}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    protocolStatus = {
      scheme: PROTOCOL_SCHEME,
      registered: false,
      platform: process.platform,
      supported: true,
      error: msg,
    };
    appendLog('WARN', `Protocol registration error: ${msg}`);
  }
  return protocolStatus;
}

function enqueueDeepLink(parsed) {
  if (rendererReady && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('simmaster:deep-link', parsed);
  } else {
    pendingDeepLinks.push(parsed);
  }
}

function flushPendingDeepLinks() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  while (pendingDeepLinks.length > 0) {
    const next = pendingDeepLinks.shift();
    mainWindow.webContents.send('simmaster:deep-link', next);
  }
}

function focusMainWindow() {
  launchedSilentBg = false;
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function resolveBundledRoots() {
  const desktopRoot = path.resolve(__dirname, '..');
  const repoRoot = path.resolve(desktopRoot, '..');
  const resourcesPath = process.resourcesPath || path.join(desktopRoot, 'resources');
  return { desktopRoot, repoRoot, resourcesPath };
}

function resolveSystemUsername() {
  try {
    const name = os.userInfo().username;
    if (typeof name === 'string' && name.trim()) {
      return name.trim();
    }
  } catch {
    // Fallback to environment variables when OS user info is unavailable
  }
  const envName = process.env.USERNAME || process.env.USER || process.env.LOGNAME || '';
  return typeof envName === 'string' ? envName.trim() : '';
}

function resolveWindowIconPath() {
  const { desktopRoot, resourcesPath } = resolveBundledRoots();
  const iconFiles = process.platform === 'win32'
    ? ['icon.ico', 'icon.png']
    : ['icon.png', 'icon.ico'];
  const candidateDirs = [
    path.join(resourcesPath, 'app', 'build'),
    path.join(desktopRoot, 'build'),
    path.resolve(__dirname, '..', 'build'),
  ];
  for (const dir of candidateDirs) {
    for (const file of iconFiles) {
      const candidate = path.join(dir, file);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

function detectHostRid() {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  if (process.platform === 'win32') return `win-${arch}`;
  if (process.platform === 'darwin') return `osx-${arch}`;
  return `linux-${arch}`;
}

function resolveWebEntryUrl() {
  if (cli.url) return cli.url;
  const { desktopRoot, repoRoot, resourcesPath } = resolveBundledRoots();
  const candidates = [
    path.join(resourcesPath, 'app', 'web', 'index.html'),
    path.join(desktopRoot, 'web', 'index.html'),
    path.join(repoRoot, 'web', 'dist', 'index.html'),
    path.join(repoRoot, 'tmp', 'preview', 'web', 'index.html'),
  ];
  for (const file of candidates) {
    if (fs.existsSync(file)) {
      return pathToFileURL(file).href;
    }
  }
  return null;
}

function resolveEngineLaunchSpec() {
  const { repoRoot, resourcesPath } = resolveBundledRoots();
  const hostRid = detectHostRid();
  const exeName = process.platform === 'win32' ? 'SimMaster.Engine.exe' : 'SimMaster.Engine';

  if (cli.enginePath && fs.existsSync(cli.enginePath)) {
    return cli.enginePath.endsWith('.dll')
      ? { command: resolveDotnetExecutable(repoRoot, resourcesPath), args: [cli.enginePath], cwd: path.dirname(cli.enginePath) }
      : { command: cli.enginePath, args: [], cwd: path.dirname(cli.enginePath) };
  }

  const exeCandidates = [
    path.join(resourcesPath, 'runtime', 'engine', exeName),
    path.join(repoRoot, 'backend', '.artifacts', 'publish', hostRid, exeName),
    path.join(repoRoot, 'backend', '.artifacts', hostRid, 'bin', 'SimMaster.Engine', 'release', exeName),
    path.join(repoRoot, 'backend', '.artifacts', hostRid, 'bin', 'SimMaster.Engine', 'debug', exeName),
  ];
  for (const exe of exeCandidates) {
    if (fs.existsSync(exe)) {
      return { command: exe, args: [], cwd: path.dirname(exe) };
    }
  }

  const dllCandidates = [
    path.join(resourcesPath, 'runtime', 'engine', 'SimMaster.Engine.dll'),
    path.join(repoRoot, 'backend', '.artifacts', 'publish', hostRid, 'SimMaster.Engine.dll'),
    path.join(repoRoot, 'backend', '.artifacts', hostRid, 'bin', 'SimMaster.Engine', 'release', 'SimMaster.Engine.dll'),
    path.join(repoRoot, 'backend', '.artifacts', hostRid, 'bin', 'SimMaster.Engine', 'debug', 'SimMaster.Engine.dll'),
  ];
  for (const dll of dllCandidates) {
    if (fs.existsSync(dll)) {
      const dotnet = resolveDotnetExecutable(repoRoot, resourcesPath);
      if (dotnet) {
        return { command: dotnet, args: [dll], cwd: path.dirname(dll) };
      }
    }
  }

  return null;
}

function resolveDotnetExecutable(repoRoot, resourcesPath) {
  const candidates = [
    path.join(resourcesPath, 'runtime', 'dotnet', process.platform === 'win32' ? 'dotnet.exe' : 'dotnet'),
    path.resolve(repoRoot, '..', 'SimMaster', 'tools', 'windows', 'dotnet', 'dotnet.exe'),
    path.resolve(repoRoot, '..', 'SimMaster', 'tools', 'linux', 'dotnet', 'dotnet'),
    'dotnet',
  ];
  for (const cand of candidates) {
    if (cand === 'dotnet' || fs.existsSync(cand)) return cand;
  }
  return null;
}

function startEmbeddedEngineIfAvailable() {
  if (cli.noEngine || engineProcess) return;
  const spec = resolveEngineLaunchSpec();
  if (!spec) {
    appendLog('INFO', 'SimMaster.Engine binary not found; running in standalone Web/Hybrid mode.');
    return;
  }

  const { resourcesPath } = resolveBundledRoots();
  const childArgs = [
    ...spec.args,
    '--exit-on-stdin-eof',
    '--config-dir', configDir,
    '--log-dir', logDir,
  ];
  // Only pass --port when explicitly requested on CLI; otherwise allow SimMaster.Engine
  // to bind 18740 with automatic 18740..18744 fallback if the default port is busy.
  if (cli.enginePort !== null) {
    childArgs.push('--port', String(cli.enginePort));
  }
  const renodeBin = process.platform === 'win32' ? 'renode.exe' : 'renode';
  const bundledRenodeDir = path.join(resourcesPath, 'runtime', 'renode');
  if (fs.existsSync(path.join(bundledRenodeDir, renodeBin))) {
    childArgs.push('--renode-dir', bundledRenodeDir);
  }
  const bundledWebDir = path.join(resourcesPath, 'app', 'web');
  if (fs.existsSync(path.join(bundledWebDir, 'index.html'))) {
    childArgs.push('--web-dist-dir', bundledWebDir);
  }
  const bundledAssetsDir = path.join(resourcesPath, 'app', 'web', 'assets');
  if (
    fs.existsSync(path.join(bundledAssetsDir, 'manifest.json')) ||
    fs.existsSync(path.join(bundledAssetsDir, 'arenas'))
  ) {
    childArgs.push('--assets-dir', bundledAssetsDir);
  }
  const simRenderBin = process.platform === 'win32' ? 'SimRender.exe' : 'SimRender';
  const bundledSimRenderPath = path.join(resourcesPath, 'runtime', 'render', simRenderBin);
  if (fs.existsSync(bundledSimRenderPath)) {
    childArgs.push('--simrender-path', bundledSimRenderPath);
  }
  try {
    appendLog('INFO', `Spawning SimMaster.Engine: ${spec.command} ${childArgs.join(' ')}`);
    const child = spawn(spec.command, childArgs, {
      cwd: spec.cwd,
      env: { ...process.env, ...gpuEnv },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    engineProcess = child;
    engineEndpoint = makeEngineEndpoint(cli.enginePort ?? initialEnginePort, {
      pid: child.pid || null,
      running: true,
      ready: false,
      executable: spec.command,
    });

    let stdoutBuffer = '';
    child.stdout?.on('data', (chunk) => {
      const text = String(chunk);
      stdoutBuffer += text;
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        appendLog('INFO', `[Engine] ${line}`);
        const boundPort = parseEngineListeningPort(line);
        if (boundPort !== null && engineProcess === child) {
          engineEndpoint = makeEngineEndpoint(boundPort, {
            pid: child.pid || null,
            running: true,
            ready: true,
            executable: spec.command,
          });
          desktopConfig.lastEnginePort = boundPort;
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('simmaster:engine-endpoint', engineEndpoint);
          }
        }
      }
    });
    child.stderr?.on('data', (chunk) => {
      appendLog('WARN', `[Engine] ${String(chunk).trimEnd()}`);
    });
    child.on('exit', (code, signal) => {
      appendLog('INFO', `SimMaster.Engine exited (code=${code}, signal=${signal})`);
      if (engineProcess === child) {
        engineProcess = null;
        engineEndpoint = { ...engineEndpoint, pid: null, running: false, ready: false };
      }
    });
    child.on('error', (err) => {
      appendLog('ERROR', `SimMaster.Engine spawn error: ${err.message}`);
      if (engineProcess === child) {
        engineProcess = null;
        engineEndpoint = { ...engineEndpoint, pid: null, running: false, ready: false };
      }
    });
  } catch (err) {
    appendLog('ERROR', `Failed to launch SimMaster.Engine: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function killEngineProcessSync(proc, { force = false } = {}) {
  if (!proc) return;
  const pid = proc.pid;
  try {
    proc.stdin?.end();
  } catch {
    // Ignore closed pipe
  }
  if (!pid || proc.exitCode !== null) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        timeout: 3000,
      });
    } else {
      try {
        process.kill(pid, force ? 'SIGKILL' : 'SIGTERM');
      } catch {
        // Already exited
      }
    }
  } catch (err) {
    appendLog('WARN', `Engine cleanup error: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function stopEmbeddedEngineSync() {
  if (!engineProcess) return;
  const proc = engineProcess;
  engineProcess = null;
  killEngineProcessSync(proc, { force: false });
  engineEndpoint = { ...engineEndpoint, pid: null, running: false, ready: false };
}

async function stopEmbeddedEngineGracefully(timeoutMs = ENGINE_GRACEFUL_SHUTDOWN_TIMEOUT_MS) {
  const proc = engineProcess;
  if (!proc) return;
  engineProcess = null;

  if (proc.exitCode === null) {
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        killEngineProcessSync(proc, { force: true });
        finish();
      }, timeoutMs);
      proc.once('exit', finish);
      try {
        proc.stdin?.end();
      } catch {
        // Ignore closed pipe
      }
      if (process.platform !== 'win32' && proc.pid) {
        try {
          process.kill(proc.pid, 'SIGTERM');
        } catch {
          finish();
        }
      }
    });
  }
  engineEndpoint = { ...engineEndpoint, pid: null, running: false, ready: false };
}

function cleanupResources() {
  if (isShuttingDown) return;
  isShuttingDown = true;
  shmReader.close();
  stopEmbeddedEngineSync();
}

function cleanupResourcesAsync(timeoutMs = ENGINE_GRACEFUL_SHUTDOWN_TIMEOUT_MS) {
  if (shutdownPromise) return shutdownPromise;
  isShuttingDown = true;
  shmReader.close();
  shutdownPromise = stopEmbeddedEngineGracefully(timeoutMs);
  return shutdownPromise;
}

function getTargetRefreshRate() {
  try {
    const primary = screen.getPrimaryDisplay();
    const freq = primary && primary.displayFrequency ? primary.displayFrequency : 60;
    return Math.max(30, Math.min(144, Math.round(freq)));
  } catch {
    return 60;
  }
}

function createMainWindow() {
  if (!cli.headlessCheck) {
    launchedSilentBg = false;
  }
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;

  const windowIcon = resolveWindowIconPath();
  const win = new BrowserWindow({
    width: desktopConfig.windowBounds.width,
    height: desktopConfig.windowBounds.height,
    minWidth: 800,
    minHeight: 540,
    backgroundColor: '#090d14',
    title: 'SimMaster 2027',
    ...(windowIcon ? { icon: windowIcon } : {}),
    autoHideMenuBar: true,
    show: !cli.headlessCheck,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  // Global key takeover inside the arena window
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;

    // F11 toggles fullscreen cleanly
    if (input.key === 'F11') {
      event.preventDefault();
      win.setFullScreen(!win.isFullScreen());
      win.webContents.send('simmaster:key-intercept', { key: 'F11', fullscreen: win.isFullScreen() });
      return;
    }

    // Ctrl+W / Cmd+W prevented to avoid accidental tab/window close during matches
    if ((input.control || input.meta) && String(input.key).toLowerCase() === 'w') {
      event.preventDefault();
      win.webContents.send('simmaster:key-intercept', { key: 'Ctrl+W', blocked: true });
      return;
    }

    // Prevent accidental reload in packaged mode
    if (app.isPackaged && (input.key === 'F5' || ((input.control || input.meta) && String(input.key).toLowerCase() === 'r'))) {
      event.preventDefault();
      return;
    }

    // Escape forwarded cleanly to game settings / cursor release
    if (input.key === 'Escape') {
      win.webContents.send('simmaster:key-intercept', { key: 'Escape' });
    }
  });

  win.on('resize', () => {
    if (win.isMaximized() || win.isFullScreen()) return;
    const [width, height] = win.getSize();
    desktopConfig.windowBounds = { width, height };
  });

  win.on('closed', () => {
    shmReader.close();
    saveDesktopConfig(configDir, desktopConfig);
    mainWindow = null;
    rendererReady = false;
  });

  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
    appendLog('ERROR', `Renderer failed to load (${errorCode} ${errorDescription}): ${validatedURL}`);
    if (cli.headlessCheck) {
      void cleanupResourcesAsync(ENGINE_GRACEFUL_SHUTDOWN_TIMEOUT_MS).finally(() => {
        app.exit(1);
      });
    }
  });

  win.webContents.on('did-start-loading', () => {
    rendererReady = false;
  });

  win.webContents.on('did-finish-load', () => {
    if (cli.headlessCheck) {
      appendLog('INFO', 'Headless desktop check passed; exiting cleanly.');
      setTimeout(() => {
        void cleanupResourcesAsync(ENGINE_GRACEFUL_SHUTDOWN_TIMEOUT_MS).finally(() => {
          app.exit(0);
        });
      }, 250);
    }
  });

  const entryUrl = resolveWebEntryUrl();
  if (entryUrl) {
    appendLog('INFO', `Loading renderer URL: ${entryUrl}`);
    win.loadURL(entryUrl).catch((err) => {
      appendLog('ERROR', `Failed to load renderer URL: ${err.message}`);
      if (cli.headlessCheck) {
        void cleanupResourcesAsync(ENGINE_GRACEFUL_SHUTDOWN_TIMEOUT_MS).finally(() => {
          app.exit(1);
        });
      }
    });
  } else {
    appendLog('WARN', 'No bundled web index.html found; loading diagnostic page.');
    const fallbackHtml =
      '<!doctype html><html><body style="background:#090d14;color:#e2e8f0;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><div><h2>SimMaster Desktop</h2><p>Web frontend bundle not found. Run web build or pass --url.</p></div></body></html>';
    win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(fallbackHtml)}`);
  }

  mainWindow = win;
  return win;
}

function registerIpcHandlers() {
  ipcMain.handle('simmaster:get-gpu-list', async () => {
    try {
      const info = await app.getGPUInfo('complete');
      const adapters = normalizeGpuAdapters(info);
      if (adapters.length > 0) {
        lastEnumeratedGpuAdapters = adapters;
        desktopConfig.cachedGpuAdapters = adapters;
        try {
          saveDesktopConfig(configDir, desktopConfig);
        } catch (saveErr) {
          appendLog('WARN', `Failed to cache GPU adapters: ${saveErr instanceof Error ? saveErr.message : String(saveErr)}`);
        }
      }
      return {
        preference: desktopConfig.gpuPreference,
        currentPreference: desktopConfig.gpuPreference,
        effectivePreference: resolveEffectiveGpuPreference(desktopConfig, adapters),
        selectedAdapterId: desktopConfig.selectedAdapterId,
        adapters,
      };
    } catch (err) {
      appendLog('WARN', `getGPUInfo failed: ${err instanceof Error ? err.message : String(err)}`);
      return {
        preference: desktopConfig.gpuPreference,
        currentPreference: desktopConfig.gpuPreference,
        effectivePreference: resolveEffectiveGpuPreference(desktopConfig, lastEnumeratedGpuAdapters),
        selectedAdapterId: desktopConfig.selectedAdapterId,
        adapters: [],
      };
    }
  });

  ipcMain.handle('simmaster:set-gpu-preference', async (_event, payload = {}) => {
    const nextPref = normalizeGpuPreference(payload.gpuPreference);
    const nextAdapter =
      typeof payload.selectedAdapterId === 'string' && payload.selectedAdapterId.trim()
        ? payload.selectedAdapterId.trim()
        : null;
    if (nextAdapter && lastEnumeratedGpuAdapters.length === 0) {
      try {
        const info = await app.getGPUInfo('complete');
        const enumerated = normalizeGpuAdapters(info);
        if (enumerated.length > 0) {
          lastEnumeratedGpuAdapters = enumerated;
        }
      } catch (err) {
        appendLog('WARN', `getGPUInfo during preference change failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    desktopConfig.gpuPreference = nextPref;
    desktopConfig.selectedAdapterId = nextAdapter;
    if (lastEnumeratedGpuAdapters.length > 0) {
      desktopConfig.cachedGpuAdapters = lastEnumeratedGpuAdapters;
    }
    const nextEffectivePref = resolveEffectiveGpuPreference(
      desktopConfig,
      lastEnumeratedGpuAdapters,
    );
    effectiveGpuPreference = nextEffectivePref;
    saveDesktopConfig(configDir, desktopConfig);
    appendLog(
      'INFO',
      `Saved GPU preference=${nextPref} adapter=${nextAdapter || 'auto'} effective=${nextEffectivePref}; relaunching.`,
    );

    setTimeout(() => {
      void cleanupResourcesAsync(ENGINE_GRACEFUL_SHUTDOWN_TIMEOUT_MS).finally(() => {
        gpuEnv = applyGpuEnv(process.env, nextEffectivePref, process.platform);
        app.relaunch({ args: buildRelaunchArgs(process.argv.slice(1)) });
        app.exit(0);
      });
    }, 80);
    return {
      ok: true,
      relaunching: true,
      gpuPreference: nextPref,
      effectiveGpuPreference: nextEffectivePref,
      selectedAdapterId: nextAdapter,
    };
  });

  ipcMain.handle('simmaster:open-shm', async (_event, payload = {}) => {
    const { shmName, width, height, slotBytes, options = {} } = payload;
    const ok = shmReader.open(shmName, Number(width), Number(height), Number(slotBytes), options);
    if (!ok) {
      return { ok: false, error: shmReader.lastError, status: shmReader.getStatus() };
    }
    const fps = Number(options.targetFps) || getTargetRefreshRate();
    shmReader.startFrameLoop((frame) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('simmaster:shm-frame', frame);
      }
    }, fps);
    return { ok: true, error: null, status: shmReader.getStatus(), targetFps: fps };
  });

  ipcMain.handle('simmaster:close-shm', async () => {
    shmReader.close();
    return { ok: true };
  });

  ipcMain.handle('simmaster:shm-status', async () => shmReader.getStatus());

  ipcMain.handle('simmaster:toggle-fullscreen', async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return { fullscreen: false };
    const next = !mainWindow.isFullScreen();
    mainWindow.setFullScreen(next);
    return { fullscreen: next };
  });

  ipcMain.handle('simmaster:protocol-status', async () => protocolStatus);

  ipcMain.handle('simmaster:get-engine-endpoint', async () => engineEndpoint);

  ipcMain.handle('simmaster:getSystemUsername', async () => resolveSystemUsername());

  ipcMain.on('simmaster:getSystemUsernameSync', (event) => {
    event.returnValue = resolveSystemUsername();
  });

  ipcMain.on('simmaster:renderer-ready', () => {
    rendererReady = true;
    flushPendingDeepLinks();
  });
}

if (hasInstanceLock) {
  app.whenReady().then(() => {
    if (!cli.headlessCheck) {
      registerProtocolClient();
    }
    registerIpcHandlers();
    startEmbeddedEngineIfAvailable();

    const triggeredSilent =
      cli.backgroundEngine || pendingDeepLinks.some((d) => d.backgroundEngine);
    launchedSilentBg = triggeredSilent;
    if (!triggeredSilent || cli.headlessCheck) {
      createMainWindow();
    } else {
      appendLog('INFO', 'Launched in silent --background-engine mode.');
    }

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createMainWindow();
      }
    });
  });

  app.on('before-quit', (event) => {
    saveDesktopConfig(configDir, desktopConfig);
    if (engineProcess && !isQuitting) {
      event.preventDefault();
      isQuitting = true;
      void cleanupResourcesAsync(ENGINE_GRACEFUL_SHUTDOWN_TIMEOUT_MS).finally(() => {
        app.quit();
      });
      return;
    }
    cleanupResources();
  });

  app.on('window-all-closed', () => {
    if (!isMac && !launchedSilentBg) {
      app.quit();
    }
  });

  const handleTerminationSignal = (signal) => {
    appendLog('INFO', `Received ${signal}; shutting down gracefully.`);
    if (isQuitting) return;
    isQuitting = true;
    saveDesktopConfig(configDir, desktopConfig);
    void cleanupResourcesAsync(ENGINE_GRACEFUL_SHUTDOWN_TIMEOUT_MS).finally(() => {
      app.quit();
    });
  };

  process.on('SIGINT', () => handleTerminationSignal('SIGINT'));
  process.on('SIGTERM', () => handleTerminationSignal('SIGTERM'));
}

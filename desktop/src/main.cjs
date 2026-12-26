'use strict';

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { app, BrowserWindow, ipcMain, screen, session, shell } = require('electron');

const {
  ELECTRON_SAFE_CLEAR_STORAGES,
  clearDesktopCaches,
} = require('./cache-cleaner.cjs');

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
  resolveWindowIconPath: resolveWindowIconPathFromRoots,
} = require('./config.cjs');
const { NativeSharedFramebufferReader } = require('./shm-bridge.cjs');
const {
  DEFAULT_GITHUB_REPO,
  checkForReleaseUpdate,
  downloadAndStageUpdate,
  launchDetachedSwapUpdater,
  parseUpdatedFromArg,
  cleanupUpdateBackup,
} = require('./updater.cjs');
const { createDesktopLogger } = require('./logger.cjs');

const DEFAULT_RELEASES_URL = `https://github.com/${DEFAULT_GITHUB_REPO}/releases`;

const PROTOCOL_SCHEME = 'simmaster';
const ENGINE_GRACEFUL_SHUTDOWN_TIMEOUT_MS = 4000;
const cli = parseCliArgs(process.argv.slice(1));

// Redirect Electron userData when automated tests pass --config-dir
const configDir = cli.configDir || app.getPath('userData');
const logDir = cli.logDir || path.join(configDir, 'logs');
const cacheDir = cli.cacheDir || path.join(configDir, 'cache');
if (cli.configDir) {
  app.setPath('userData', cli.configDir);
}

const desktopLogger = createDesktopLogger({ logDir });

function appendLog(level, message) {
  const line = desktopLogger.append(level, message);
  if (String(level || '').trim().toUpperCase() === 'ERROR') {
    process.stderr.write(line);
  } else {
    process.stdout.write(line);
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
const SHM_FRAME_ACK_WATCHDOG_MS = 250;
const SHM_MAX_IN_FLIGHT = 2;
const shmFrameSentTimes = [];
let lastShmFrame = null;
let lastRenderConfig = null;
let hasRenderFrameState = false;
let shmTargetFps = 60;
let protocolStatus = {
  scheme: PROTOCOL_SCHEME,
  registered: false,
  platform: process.platform,
  supported: !isMac,
  error: null,
};
let isShuttingDown = false;
let isQuitting = false;
let shutdownPromise = null;
const updatedFromVersion = parseUpdatedFromArg(process.argv.slice(1));
let startupUpdateCheckStarted = false;
let updateInstallInFlight = false;

function getCurrentAppVersion() {
  try {
    const v = typeof app.getVersion === 'function' ? app.getVersion() : '';
    if (typeof v === 'string' && v.trim()) return v.trim();
  } catch {
    // Fall back to package.json
  }
  try {
    const pkg = require('../package.json');
    if (pkg && typeof pkg.version === 'string' && pkg.version.trim()) {
      return pkg.version.trim();
    }
  } catch {
    // Fall back to default version
  }
  return '0.1.0';
}

function resolveInstallDir() {
  if (app.isPackaged) {
    return path.dirname(process.execPath);
  }
  return path.resolve(__dirname, '..');
}

function stripUpdatedFromArgs(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] || '');
    if (arg.startsWith('--updated-from=')) continue;
    if (arg === '--updated-from') {
      i += 1;
      continue;
    }
    out.push(arg);
  }
  return out;
}

let desktopUpdateState = {
  mode: 'desktop-release',
  status: 'idle',
  currentVersion: getCurrentAppVersion(),
  stage: 'idle',
  releaseUrl: DEFAULT_RELEASES_URL,
  updatedFromVersion,
};

function broadcastUpdateState(nextState) {
  desktopUpdateState = {
    ...desktopUpdateState,
    ...nextState,
    mode: 'desktop-release',
    currentVersion: nextState.currentVersion || getCurrentAppVersion(),
    updatedFromVersion,
  };
  if (rendererReady && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('simmaster:update-state', desktopUpdateState);
  }
  return desktopUpdateState;
}

async function runCheckForUpdates() {
  if (updateInstallInFlight) {
    return desktopUpdateState;
  }
  const currentVersion = getCurrentAppVersion();
  broadcastUpdateState({
    status: 'checking',
    currentVersion,
    stage: 'idle',
    errorMessage: null,
  });
  try {
    const result = await checkForReleaseUpdate({
      currentVersion,
      platform: process.platform,
      arch: process.arch,
    });
    return broadcastUpdateState({
      status: result.status,
      currentVersion: result.currentVersion || currentVersion,
      latestVersion: result.latestVersion,
      tagName: result.tagName,
      releaseUrl: result.releaseUrl || DEFAULT_RELEASES_URL,
      releaseNotes: result.releaseNotes,
      assetName: result.assetName ?? null,
      assetUrl: result.assetUrl ?? null,
      assetSizeBytes: result.assetSizeBytes ?? null,
      sha256Url: result.sha256Url ?? null,
      stage: 'idle',
      downloadedBytes: 0,
      totalBytes: result.assetSizeBytes ?? null,
      percent: null,
      bytesPerSec: null,
      errorMessage: null,
      fallbackManualPath: null,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    appendLog('WARN', `Release update check failed safely: ${msg}`);
    return broadcastUpdateState({
      status: 'offline',
      currentVersion,
      stage: 'idle',
      errorMessage: null,
    });
  }
}

function triggerStartupUpdateCheckOnce() {
  if (startupUpdateCheckStarted || cli.headless) return;
  startupUpdateCheckStarted = true;
  void runCheckForUpdates().catch(() => {});
}

async function runDownloadAndInstallUpdate() {
  if (updateInstallInFlight) {
    return { ok: false, error: 'Update already in progress', state: desktopUpdateState };
  }
  updateInstallInFlight = true;
  try {
    if (desktopUpdateState.status !== 'update-available' || !desktopUpdateState.assetUrl) {
      await runCheckForUpdates();
    }
    if (desktopUpdateState.status !== 'update-available' || !desktopUpdateState.assetUrl) {
      updateInstallInFlight = false;
      return {
        ok: false,
        error: 'No downloadable release archive available for this platform.',
        state: desktopUpdateState,
      };
    }

    const installDir = resolveInstallDir();
    const currentVersion = getCurrentAppVersion();
    let lastEmitMs = 0;
    let lastPhase = '';

    broadcastUpdateState({
      stage: 'downloading',
      downloadedBytes: 0,
      totalBytes: desktopUpdateState.assetSizeBytes ?? null,
      percent: 0,
      bytesPerSec: 0,
      errorMessage: null,
      fallbackManualPath: null,
    });

    const staged = await downloadAndStageUpdate({
      assetUrl: desktopUpdateState.assetUrl,
      sha256Url: desktopUpdateState.sha256Url,
      assetName: desktopUpdateState.assetName,
      releaseUrl: desktopUpdateState.releaseUrl,
      installDir,
      onProgress: (ev) => {
        const now = Date.now();
        const phase = ev.phase || 'downloading';
        const phaseChanged = phase !== lastPhase;
        const completed = ev.percent === 100;
        if (!phaseChanged && !completed && now - lastEmitMs < 80) {
          return;
        }
        lastEmitMs = now;
        lastPhase = phase;
        broadcastUpdateState({
          stage: phase,
          downloadedBytes: ev.downloadedBytes,
          totalBytes: ev.totalBytes,
          percent: ev.percent,
          bytesPerSec: ev.bytesPerSec,
        });
      },
    });

    if (!staged.ok && !staged.writable) {
      updateInstallInFlight = false;
      const state = broadcastUpdateState({
        stage: 'readonly-fallback',
        fallbackManualPath: staged.fallbackManualPath || null,
        releaseUrl:
          staged.manualDownloadUrl || desktopUpdateState.releaseUrl || DEFAULT_RELEASES_URL,
        errorMessage: staged.error || 'Install directory is not writable.',
      });
      return {
        ok: false,
        writable: false,
        fallbackManualPath: staged.fallbackManualPath || null,
        state,
      };
    }

    if (!staged.ok) {
      updateInstallInFlight = false;
      const fallbackUrl =
        staged.fallbackManualUrl ||
        staged.manualDownloadUrl ||
        desktopUpdateState.releaseUrl ||
        DEFAULT_RELEASES_URL;
      const errMsg = staged.error || 'Update verification failed; please download manually.';
      appendLog('WARN', `Auto-update refused (fail-closed): ${errMsg}`);
      const state = broadcastUpdateState({
        stage: 'error',
        releaseUrl: fallbackUrl,
        errorMessage: errMsg,
      });
      return {
        ok: false,
        sha256Verified: Boolean(staged.sha256Verified),
        fallbackManualUrl: fallbackUrl,
        error: errMsg,
        state,
      };
    }

    broadcastUpdateState({
      stage: 'restarting',
      percent: 100,
      bytesPerSec: 0,
      errorMessage: null,
    });

    const relaunchArgs = stripUpdatedFromArgs(buildRelaunchArgs(process.argv.slice(1)));
    const swap = launchDetachedSwapUpdater({
      installDir: staged.installDir,
      stagedDir: staged.stagedDir,
      exePath: process.execPath,
      parentPid: process.pid,
      platform: process.platform,
      currentVersion,
      relaunchArgs,
    });
    appendLog(
      'INFO',
      `Spawned detached swap updater (pid=${swap.pid ?? 'unknown'}): ${swap.scriptPath}`,
    );

    setTimeout(() => {
      saveDesktopConfig(configDir, desktopConfig);
      isQuitting = true;
      void cleanupResourcesAsync(ENGINE_GRACEFUL_SHUTDOWN_TIMEOUT_MS).finally(() => {
        app.quit();
      });
    }, 150);

    return {
      ok: true,
      restarting: true,
      swapPid: swap.pid,
      state: desktopUpdateState,
    };
  } catch (err) {
    updateInstallInFlight = false;
    const msg = err instanceof Error ? err.message : String(err);
    appendLog('ERROR', `Auto-update failed: ${msg}`);
    const state = broadcastUpdateState({
      stage: 'error',
      errorMessage: msg,
    });
    return { ok: false, error: msg, state };
  }
}

// Collect initial deep links passed via CLI (cold-start `simmaster://launch` opens home menu directly)
for (const rawLink of cli.deepLinks) {
  const parsed = parseDeepLinkUrl(rawLink);
  if (parsed && parsed.action !== 'launch') {
    pendingDeepLinks.push(parsed);
  }
}

// Single-instance lock
const hasInstanceLock = app.requestSingleInstanceLock();
if (!hasInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, commandLine) => {
    const args = parseCliArgs(commandLine);
    for (const raw of args.deepLinks) {
      const parsed = parseDeepLinkUrl(raw);
      if (parsed) {
        enqueueDeepLink(parsed);
      }
    }
    startEmbeddedEngineIfAvailable();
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
  if (parsed.action === 'launch') {
    focusMainWindow();
    return;
  }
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
  if (cli.headless) return;
  if (!mainWindow || mainWindow.isDestroyed()) {
    createMainWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  if (typeof mainWindow.moveTop === 'function') {
    mainWindow.moveTop();
  }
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
  return resolveWindowIconPathFromRoots({
    resourcesPath,
    desktopRoot,
    srcDir: __dirname,
    platform: process.platform,
  });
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
    path.join(repoRoot, 'build', 'web', 'index.html'),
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
    path.join(repoRoot, 'build', 'backend', hostRid, 'publish', exeName),
    path.join(repoRoot, 'build', 'backend', hostRid, 'bin', 'SimMaster.Engine', 'release', exeName),
    path.join(repoRoot, 'build', 'backend', hostRid, 'bin', 'SimMaster.Engine', 'debug', exeName),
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
    path.join(repoRoot, 'build', 'backend', hostRid, 'publish', 'SimMaster.Engine.dll'),
    path.join(repoRoot, 'build', 'backend', hostRid, 'bin', 'SimMaster.Engine', 'release', 'SimMaster.Engine.dll'),
    path.join(repoRoot, 'build', 'backend', hostRid, 'bin', 'SimMaster.Engine', 'debug', 'SimMaster.Engine.dll'),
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
    path.join(repoRoot, 'tools', 'windows', 'dotnet', 'dotnet.exe'),
    path.join(repoRoot, 'tools', 'linux', 'dotnet', 'dotnet'),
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
    '--cache-dir', cacheDir,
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
  const bundledAssetsDir = path.join(resourcesPath, 'app', 'web', 'assets');
  if (
    fs.existsSync(path.join(bundledAssetsDir, 'manifest.json')) ||
    fs.existsSync(path.join(bundledAssetsDir, 'arenas'))
  ) {
    childArgs.push('--assets-dir', bundledAssetsDir);
  }
  const renderBin = process.platform === 'win32' ? 'render.exe' : 'render';
  const bundledRenderPath = path.join(resourcesPath, 'runtime', 'render', renderBin);
  if (fs.existsSync(bundledRenderPath)) {
    childArgs.push('--render-path', bundledRenderPath);
  }
  try {
    appendLog('INFO', `Spawning SimMaster.Engine: ${spec.command} ${childArgs.join(' ')}`);
    const child = spawn(spec.command, childArgs, {
      cwd: spec.cwd,
      env: { ...process.env, ...gpuEnv },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform === 'linux',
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
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('simmaster:engine-endpoint', engineEndpoint);
        }
      }
    });
    child.on('error', (err) => {
      appendLog('ERROR', `SimMaster.Engine spawn error: ${err.message}`);
      if (engineProcess === child) {
        engineProcess = null;
        engineEndpoint = { ...engineEndpoint, pid: null, running: false, ready: false };
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('simmaster:engine-endpoint', engineEndpoint);
        }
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
      if (process.platform === 'linux' && force) {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // Already exited
          }
        }
      } else {
        try {
          process.kill(pid, force ? 'SIGKILL' : 'SIGTERM');
        } catch {
          // Already exited
        }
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

function requestEngineCacheClearAsync(timeoutMs = 6000) {
  const port = engineEndpoint && Number(engineEndpoint.port);
  if (!Number.isInteger(port) || port <= 0 || (!engineEndpoint.ready && !engineEndpoint.running)) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api/cache/clear',
        method: 'POST',
        timeout: timeoutMs,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            try {
              finish(JSON.parse(body));
              return;
            } catch {
              finish(null);
              return;
            }
          }
          finish(null);
        });
      },
    );
    req.on('timeout', () => {
      try {
        req.destroy();
      } catch {
        // Ignore destroy errors
      }
      finish(null);
    });
    req.on('error', () => finish(null));
    req.end();
  });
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

function requestEngineCacheClearAsync(timeoutMs = 6000) {
  const port = engineEndpoint && Number(engineEndpoint.port);
  if (!Number.isInteger(port) || port <= 0 || (!engineEndpoint.ready && !engineEndpoint.running)) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api/cache/clear',
        method: 'POST',
        timeout: timeoutMs,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            try {
              finish(JSON.parse(body));
              return;
            } catch {
              finish(null);
              return;
            }
          }
          finish(null);
        });
      },
    );
    req.on('timeout', () => {
      try {
        req.destroy();
      } catch {
        // Ignore destroy errors
      }
      finish(null);
    });
    req.on('error', () => finish(null));
    req.end();
  });
}

function resetShmIpcState() {
  shmFrameSentTimes.length = 0;
  lastShmFrame = null;
}

function pruneStaleShmInFlight(nowMs) {
  while (
    shmFrameSentTimes.length > 0 &&
    nowMs - shmFrameSentTimes[0] >= SHM_FRAME_ACK_WATCHDOG_MS
  ) {
    shmFrameSentTimes.shift();
  }
}

function canSendShmFrame() {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  pruneStaleShmInFlight(Date.now());
  return shmFrameSentTimes.length < SHM_MAX_IN_FLIGHT;
}

function sendShmFrameWithBackpressure(frame) {
  if (!frame || !mainWindow || mainWindow.isDestroyed()) return;
  lastShmFrame = frame;
  shmFrameSentTimes.push(Date.now());
  mainWindow.webContents.send('simmaster:shm-frame', frame);
}

function startShmFramePump(fps) {
  shmTargetFps = fps;
  shmReader.startFrameLoop(
    (frame) => {
      sendShmFrameWithBackpressure(frame);
    },
    fps,
    {
      canSend: canSendShmFrame,
    },
  );
}

function cleanupResources() {
  if (isShuttingDown) return;
  isShuttingDown = true;
  resetShmIpcState();
  shmReader.close();
  stopEmbeddedEngineSync();
}

function cleanupResourcesAsync(timeoutMs = ENGINE_GRACEFUL_SHUTDOWN_TIMEOUT_MS) {
  if (shutdownPromise) return shutdownPromise;
  isShuttingDown = true;
  resetShmIpcState();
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
    show: !cli.headless,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
      offscreen: cli.headless && !cli.headlessCheck,
    },
  });

  if (win.webContents.isOffscreen()) win.webContents.setFrameRate(getTargetRefreshRate());

  // Route target="_blank" external https:// links (e.g. open-source attribution URLs) to the system browser
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (typeof url === 'string' && /^https?:\/\//i.test(url.trim())) {
      void shell.openExternal(url.trim()).catch(() => {});
    }
    return { action: 'deny' };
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
    resetShmIpcState();
    hasRenderFrameState = false;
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
      return;
    }
    triggerStartupUpdateCheckOnce();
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
    const shouldRelaunch = payload.relaunch !== false;
    effectiveGpuPreference = nextEffectivePref;
    saveDesktopConfig(configDir, desktopConfig);
    appendLog(
      'INFO',
      `Saved GPU preference=${nextPref} adapter=${nextAdapter || 'auto'} effective=${nextEffectivePref}; ${shouldRelaunch ? 'relaunching.' : 'deferred restart.'}`,
    );

    if (shouldRelaunch) {
      setTimeout(() => {
        void cleanupResourcesAsync(ENGINE_GRACEFUL_SHUTDOWN_TIMEOUT_MS).finally(() => {
          gpuEnv = applyGpuEnv(process.env, nextEffectivePref, process.platform);
          app.relaunch({ args: stripUpdatedFromArgs(buildRelaunchArgs(process.argv.slice(1))) });
          isQuitting = true;
          app.quit();
        });
      }, 80);
    }
    return {
      ok: true,
      relaunching: shouldRelaunch,
      gpuPreference: nextPref,
      effectiveGpuPreference: nextEffectivePref,
      selectedAdapterId: nextAdapter,
    };
  });

  ipcMain.handle('simmaster:open-shm', async (_event, payload = {}) => {
    const { shmName, width, height, slotBytes, options = {} } = payload;
    const reqWidth = Number(width);
    const reqHeight = Number(height);
    const reqSlotBytes = Number(slotBytes);
    // Skip redundant main-process CPU BGRA->RGBA swizzle by default: RenderShmBackend
    // swizzles BGRA8 on the GPU via WebGL2 (`uSwapBR`) at zero CPU cost.
    const resolvedOptions = { convertToRgba: false, ...options };
    const fps = Number(resolvedOptions.targetFps) || shmTargetFps || getTargetRefreshRate();

    // Idempotent reopen guard: avoid tearing down & reallocating a multi-MB mapping when already open.
    if (
      shmReader.isOpen &&
      shmReader.name === shmName &&
      shmReader.width === reqWidth &&
      shmReader.height === reqHeight &&
      shmReader.slotBytes === reqSlotBytes
    ) {
      if (fps !== shmTargetFps) {
        startShmFramePump(fps);
      }
      return { ok: true, error: null, reused: true, status: shmReader.getStatus(), targetFps: shmTargetFps };
    }

    resetShmIpcState();
    const ok = shmReader.open(shmName, reqWidth, reqHeight, reqSlotBytes, resolvedOptions);
    if (!ok) {
      return { ok: false, error: shmReader.lastError, status: shmReader.getStatus() };
    }
    startShmFramePump(fps);
    return { ok: true, error: null, status: shmReader.getStatus(), targetFps: fps };
  });

  ipcMain.handle('simmaster:close-shm', async () => {
    resetShmIpcState();
    shmReader.close();
    return { ok: true };
  });

  ipcMain.on('simmaster:shm-frame-ack', () => {
    if (shmFrameSentTimes.length > 0) {
      shmFrameSentTimes.shift();
    }
    if (shmReader.isOpen && canSendShmFrame()) {
      setImmediate(() => {
        shmReader.pumpNow();
      });
    }
  });

  ipcMain.on('simmaster:shm-frame-replay', () => {
    shmFrameSentTimes.length = 0;
    if (lastShmFrame && mainWindow && !mainWindow.isDestroyed()) {
      sendShmFrameWithBackpressure(lastShmFrame);
    }
  });

  ipcMain.handle('simmaster:shm-status', async () => shmReader.getStatus());

  ipcMain.on('simmaster:render-frame-state', (_event, frame) => {
    if (!frame || typeof frame !== 'object') return;
    hasRenderFrameState = true;
  });

  ipcMain.handle('simmaster:render-configure', async (_event, cfg = {}) => {
    if (!cfg || typeof cfg !== 'object') {
      return { ok: false, error: 'Invalid render configuration payload.' };
    }
    lastRenderConfig = {
      width: Number(cfg.width) || 1280,
      height: Number(cfg.height) || 720,
      arenaId: typeof cfg.arenaId === 'string' ? cfg.arenaId : undefined,
      venueId: typeof cfg.venueId === 'string' ? cfg.venueId : undefined,
      quality: cfg.quality && typeof cfg.quality === 'object' ? cfg.quality : undefined,
    };

    const requestedMaxFps = Number(lastRenderConfig.quality?.maxFps);
    const desiredFps =
      Number.isFinite(requestedMaxFps) && requestedMaxFps >= 24
        ? Math.max(24, Math.min(144, Math.round(requestedMaxFps)))
        : getTargetRefreshRate();

    if (shmReader.isOpen && desiredFps !== shmTargetFps) {
      startShmFramePump(desiredFps);
    }

    return {
      ok: true,
      engineWsUrl: engineEndpoint.wsUrl,
      engineRunning: engineEndpoint.running,
      shmOpen: shmReader.isOpen,
      targetFps: desiredFps,
      hasFrameState: hasRenderFrameState,
      config: lastRenderConfig,
    };
  });

  ipcMain.on('simmaster:render-ray-fallback-notify', (_event, fallbackEvent) => {
    if (!fallbackEvent || typeof fallbackEvent !== 'object') return;
    appendLog('WARN', `[render] Hardware ray tracing fallback: ${fallbackEvent.reason || 'unknown'}`);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('simmaster:render-ray-fallback', fallbackEvent);
    }
  });

  ipcMain.handle('simmaster:toggle-fullscreen', async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return { fullscreen: false };
    const next = !mainWindow.isFullScreen();
    mainWindow.setFullScreen(next);
    return { fullscreen: next };
  });

  ipcMain.handle('simmaster:protocol-status', async () => protocolStatus);

  ipcMain.handle('simmaster:get-engine-endpoint', async () => engineEndpoint);

  ipcMain.handle('simmaster:clear-cache', async () => {
    return clearDesktopCaches({
      configDir,
      cacheDir,
      userDataDir: app.getPath('userData'),
      installDir: resolveInstallDir(),
      platform: process.platform,
      closeShm: () => {
        resetShmIpcState();
        shmReader.close();
      },
      requestEngineCacheClear: () => requestEngineCacheClearAsync(6000),
      clearSessionCaches: async (storages = ELECTRON_SAFE_CLEAR_STORAGES) => {
        const ses = session && session.defaultSession;
        if (!ses) return;
        await ses.clearCache();
        if (typeof ses.clearCodeCaches === 'function') {
          await ses.clearCodeCaches({});
        }
        // Strictly omit 'localstorage' & 'indexdb' so Ed25519 identity stays intact.
        await ses.clearStorageData({ storages: [...storages] });
      },
      logger: appendLog,
    });
  });

  ipcMain.handle('simmaster:getSystemUsername', async () => resolveSystemUsername());

  ipcMain.on('simmaster:getSystemUsernameSync', (event) => {
    event.returnValue = resolveSystemUsername();
  });

  ipcMain.handle('simmaster:get-update-state', async () => desktopUpdateState);

  ipcMain.handle('simmaster:check-for-updates', async () => runCheckForUpdates());

  ipcMain.handle('simmaster:download-and-install-update', async () =>
    runDownloadAndInstallUpdate(),
  );

  ipcMain.handle('simmaster:open-manual-download', async (_event, rawUrl) => {
    const candidate =
      typeof rawUrl === 'string' && rawUrl.trim()
        ? rawUrl.trim()
        : desktopUpdateState.releaseUrl || DEFAULT_RELEASES_URL;
    const safeUrl = /^https?:\/\//i.test(candidate) ? candidate : DEFAULT_RELEASES_URL;
    try {
      await shell.openExternal(safeUrl);
      return { ok: true, url: safeUrl };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      appendLog('WARN', `Failed to open manual download URL (${safeUrl}): ${msg}`);
      return { ok: false, url: safeUrl, error: msg };
    }
  });

  ipcMain.on('simmaster:renderer-ready', () => {
    rendererReady = true;
    flushPendingDeepLinks();
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('simmaster:update-state', desktopUpdateState);
      if (engineEndpoint.ready && engineEndpoint.port > 0) {
        mainWindow.webContents.send('simmaster:engine-endpoint', engineEndpoint);
      }
    }
    triggerStartupUpdateCheckOnce();
  });
}

if (hasInstanceLock) {
  app.whenReady().then(() => {
    if (!cli.headless) {
      registerProtocolClient();
    }
    registerIpcHandlers();
    startEmbeddedEngineIfAvailable();

    const installDir = resolveInstallDir();
    if (!cli.headless) void cleanupUpdateBackup(installDir)
      .then((res) => {
        if (updatedFromVersion || res.cleanedBackup || res.cleanedStaging) {
          appendLog(
            'INFO',
            `Startup update cleanup (updatedFrom=${updatedFromVersion || 'none'}): backup=${res.cleanedBackup}, staging=${res.cleanedStaging}`,
          );
        }
        if (res.errors.length > 0) {
          appendLog('WARN', `Startup update cleanup warnings: ${res.errors.join('; ')}`);
        }
      })
      .catch(() => {});

    createMainWindow();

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
    if (!isMac) {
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

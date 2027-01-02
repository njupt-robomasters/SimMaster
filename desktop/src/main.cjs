'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const electron = require('electron');
const { app, BrowserWindow, ipcMain, session, shell } = electron;

const {
  ELECTRON_SAFE_CLEAR_STORAGES,
  clearDesktopCaches,
} = require('./cache-cleaner.cjs');

const {
  MANAGED_GPU_ENV_KEYS,
  parseCliArgs,
  portableUserData,
  buildGpuEnv,
  applyGpuEnv,
  loadDesktopConfig,
  saveDesktopConfig,
} = require('./config.cjs');
const { createDesktopLogger } = require('./logger.cjs');
const {
  LINUX_GPU_REEXEC_ENV,
  needsLinuxGpuReexec,
  relaunchLinuxProcess,
} = require('./linux-gpu.cjs');
const { resolvePlatformGpu } = require('./platform/index.cjs');
const { createGpuHealth } = require('./gpu-health.cjs');
const { createRoomExitGate } = require('./room-exit.cjs');
const { createEmbeddedEngine } = require('./embedded-engine.cjs');
const { createDesktopProtocol } = require('./desktop-protocol.cjs');
const { createDesktopUpdates } = require('./desktop-updates.cjs');
const {
  createDesktopWindow,
  loadDesktopWindow,
  registerDevAssetsFallback,
} = require('./desktop-window.cjs');

const argv = process.argv.slice(1);
const cli = parseCliArgs(argv);
const desktopRoot = path.resolve(__dirname, '..');
const roots = {
  desktopRoot,
  repoRoot: path.resolve(desktopRoot, '..'),
  resourcesPath: process.resourcesPath || path.join(desktopRoot, 'resources'),
};
const installDir = app.isPackaged ? path.dirname(process.execPath) : desktopRoot;

// Set both paths before Electron opens the default session or takes its instance lock.
const configDir = portableUserData({
  executable: process.execPath, platform: process.platform, override: cli.configDir,
  appData: process.platform === 'darwin' ? app.getPath('appData') : null,
  version: require('../package.json').releaseVersion || app.getVersion(),
});
const logDir = cli.logDir || path.join(configDir, 'logs');
const cacheDir = cli.cacheDir || path.join(configDir, 'cache');
for (const dir of [configDir, logDir, cacheDir]) fs.mkdirSync(dir, { recursive: true });
app.setPath('userData', configDir);
app.setPath('sessionData', configDir);
app.setPath('crashDumps', path.join(logDir, 'crashes'));
app.setAppLogsPath(logDir);
app.commandLine.appendSwitch('disk-cache-dir', path.join(cacheDir, 'chromium'));

const desktopLogger = createDesktopLogger({ logDir });

for (const stream of [process.stdout, process.stderr]) {
  if (stream && typeof stream.on === 'function') {
    stream.on('error', (err) => {
      if (err && (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED')) return;
      throw err;
    });
  }
}

function safeStreamWrite(stream, line) {
  if (!stream || typeof stream.write !== 'function') return;
  if (stream.destroyed || stream.writable === false) return;
  try {
    stream.write(line);
  } catch (err) {
    if (!err || (err.code !== 'EPIPE' && err.code !== 'ERR_STREAM_DESTROYED')) throw err;
  }
}

function appendLog(level, message) {
  const line = desktopLogger.append(level, message);
  if (String(level || '').trim().toUpperCase() === 'ERROR') {
    safeStreamWrite(process.stderr, line);
  } else {
    safeStreamWrite(process.stdout, line);
  }
}

// Apply the Chromium power hint before app readiness. Native render selects its own device.
const desktopConfig = loadDesktopConfig(configDir);
const graphicsFlags = {
  ozone: app.commandLine.getSwitchValue('ozone-platform'),
  ozoneHint: app.commandLine.getSwitchValue('ozone-platform-hint'),
  gl: app.commandLine.getSwitchValue('use-gl'),
  angle: app.commandLine.getSwitchValue('use-angle'),
};
const gpuPlatform = resolvePlatformGpu({ platform: process.platform, graphicsFlags });
const desiredGpuEnv = buildGpuEnv(process.platform, gpuPlatform);
const shouldReexecForLinuxGpu = process.platform === 'linux' &&
  !app.commandLine.hasSwitch('no-zygote') &&
  needsLinuxGpuReexec(process.env, desiredGpuEnv, MANAGED_GPU_ENV_KEYS);
delete process.env[LINUX_GPU_REEXEC_ENV];
const gpuEnv = applyGpuEnv(process.env, process.platform, gpuPlatform);
const gpuSwitches = Array.isArray(gpuPlatform?.switches) ? gpuPlatform.switches : [];
if (!shouldReexecForLinuxGpu) {
  for (const [flag, value] of gpuSwitches) {
    if (value === undefined) app.commandLine.appendSwitch(flag);
    else app.commandLine.appendSwitch(flag, value);
  }
}
app.commandLine.appendSwitch('force_high_performance_gpu');
// Disable Windows 11 EcoQoS & background tab/window throttling so desktop 3D simulation,
// WebRTC networking, and local engine telemetry stay responsive when switching to an IDE.
app.commandLine.appendSwitch('disable-features', 'UseEcoQoSForBackgroundProcess');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

const isMac = process.platform === 'darwin';
let mainWindow = null;
let rendererReady = false;
let isShuttingDown = false;
let isQuitting = false;
let shutdownPromise = null;

const gpuHealth = createGpuHealth({
  app, configDir, config: desktopConfig, log: appendLog,
  reload() {
    const win = mainWindow;
    setImmediate(() => {
      if (win && !win.isDestroyed() && !isShuttingDown && !isQuitting) win.webContents.reload();
    });
  },
});
const roomExit = createRoomExitGate({ getWindow: () => mainWindow, ipcMain, log: appendLog });
const engine = createEmbeddedEngine({
  cli, roots, isPackaged: app.isPackaged, configDir, logDir, cacheDir, log: appendLog,
  notify: endpoint => sendToWindow('simmaster:engine-endpoint', endpoint),
});
const protocol = createDesktopProtocol({
  app, initialLinks: cli.deepLinks, log: appendLog, focus: focusMainWindow,
  deliver: link => rendererReady && sendToWindow('simmaster:deep-link', link),
});
const updates = createDesktopUpdates({
  app, argv, installDir, roomExit, headless: cli.headless, log: appendLog,
  publish: state => rendererReady && sendToWindow('simmaster:update-state', state),
  openExternal: url => shell.openExternal(url),
  onRestart: () => setTimeout(() => {
    saveDesktopConfig(configDir, desktopConfig);
    isQuitting = true;
    quitAfterCleanup();
  }, 150),
});

function sendToWindow(channel, data) {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  mainWindow.webContents.send(channel, data);
  return true;
}

// Single-instance lock
const hasInstanceLock = app.requestSingleInstanceLock();
if (!hasInstanceLock) {
  app.quit();
} else {
  for (const warning of gpuPlatform?.warnings || []) {
    appendLog('WARN', warning);
  }
  if (shouldReexecForLinuxGpu) {
    app.releaseSingleInstanceLock();
    process.env[LINUX_GPU_REEXEC_ENV] = '1';
    appendLog('INFO', 'Re-launching before Chromium GPU Zygote init for Linux GPU env ' + JSON.stringify(gpuEnv));
    if (cli.headless) {
      if (typeof app.commandLine.removeSwitch === 'function') {
        app.commandLine.removeSwitch('remote-debugging-port');
        app.commandLine.removeSwitch('remote-debugging-pipe');
        app.commandLine.removeSwitch('remote-debugging-address');
      }
      if (typeof app.disableHardwareAcceleration === 'function') {
        app.disableHardwareAcceleration();
      }
      const child = spawn(process.execPath, argv, {
        env: process.env,
        stdio: 'inherit',
      });
      const forward = (sig) => {
        if (child.exitCode === null && child.signalCode === null) {
          try { child.kill(sig); } catch { /* Already exited */ }
        }
      };
      process.on('SIGINT', () => forward('SIGINT'));
      process.on('SIGTERM', () => forward('SIGTERM'));
      child.on('error', () => app.exit(1));
      child.on('exit', (code, signal) => {
        app.exit(code ?? (signal ? 1 : 0));
      });
    } else {
      relaunchLinuxProcess({
        execPath: process.execPath,
        args: argv,
        env: process.env,
      });
      app.exit(0);
    }
  } else {
    app.on('second-instance', (_event, commandLine) => {
      const args = parseCliArgs(commandLine);
      for (const raw of args.deepLinks) protocol.receive(raw);
      engine.start();
      focusMainWindow();
    });
  }
}

// macOS reserved URL handler
app.on('open-url', (event, rawUrl) => {
  event.preventDefault();
  if (protocol.receive(rawUrl)) focusMainWindow();
});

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

function cleanupResources() {
  if (isShuttingDown) return;
  isShuttingDown = true;
  engine.stopSync();
}

function cleanupResourcesAsync() {
  if (shutdownPromise) return shutdownPromise;
  isShuttingDown = true;
  shutdownPromise = engine.stopGracefully();
  return shutdownPromise;
}

function quitAfterCleanup() {
  void cleanupResourcesAsync().finally(() => app.quit());
}

function handleLoadFailure() {
  if (cli.headlessCheck) void cleanupResourcesAsync().finally(() => app.exit(1));
}

function createMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;
  const win = createDesktopWindow({ electron, cli, roots, desktopConfig });

  win.on('close', (event) => {
    if (!isQuitting) roomExit.intercept(event, 'close', () => win.close());
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    gpuHealth.processGone('render-process-gone', details, isShuttingDown || isQuitting);
    roomExit.reset();
  });
  win.webContents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
    if (mainFrame && !inPlace) {
      gpuHealth.closeDocument();
      roomExit.reset();
    }
  });
  win.on('closed', () => {
    gpuHealth.closeDocument();
    roomExit.reset();
    saveDesktopConfig(configDir, desktopConfig);
    mainWindow = null;
    rendererReady = false;
  });

  win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
    appendLog('ERROR', `Renderer failed to load (${errorCode} ${errorDescription}): ${validatedURL}`);
    handleLoadFailure();
  });

  win.webContents.on('did-start-loading', () => {
    rendererReady = false;
  });

  win.webContents.on('did-finish-load', () => {
    if (cli.headlessCheck) {
      appendLog('INFO', 'Headless desktop check passed; exiting cleanly.');
      setTimeout(() => {
        void cleanupResourcesAsync().finally(() => app.exit(0));
      }, 250);
      return;
    }
    updates.checkAtStartup();
  });

  loadDesktopWindow(win, { roots, cli, log: appendLog, onFailure: handleLoadFailure });
  mainWindow = win;
  return win;
}

function registerIpcHandlers() {
  const fromMainFrame = event =>
    event.sender === mainWindow?.webContents && event.senderFrame === event.sender.mainFrame;
  ipcMain.on('simmaster:webgpu-state', event => {
    event.returnValue = fromMainFrame(event) ? {
      recovery: gpuHealth.recovery(),
    } : null;
  });
  ipcMain.on('simmaster:webgpu-attempt', (event, action, id) => {
    event.returnValue = fromMainFrame(event) && gpuHealth.attempt(action, id);
  });
  ipcMain.handle('simmaster:toggle-fullscreen', async () => {
    if (!mainWindow || mainWindow.isDestroyed()) return { fullscreen: false };
    const next = !mainWindow.isFullScreen();
    mainWindow.setFullScreen(next);
    return { fullscreen: next };
  });

  ipcMain.handle('simmaster:protocol-status', async () => protocol.status);

  ipcMain.handle('simmaster:get-engine-endpoint', async (event) => {
    if (!fromMainFrame(event)) {
      throw new Error('Private engine endpoint');
    }
    return engine.endpoint;
  });

  ipcMain.handle('simmaster:clear-cache', async () => {
    return clearDesktopCaches({
      configDir,
      cacheDir,
      userDataDir: app.getPath('userData'),
      installDir,
      platform: process.platform,
      requestEngineCacheClear: engine.clearCache,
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

  ipcMain.handle('simmaster:get-update-state', async () => updates.state);
  ipcMain.handle('simmaster:check-for-updates', () => updates.check());
  ipcMain.handle('simmaster:download-and-install-update', () => updates.install());
  ipcMain.handle('simmaster:open-manual-download', (_event, rawUrl) => updates.openManualDownload(rawUrl));

  ipcMain.on('simmaster:renderer-ready', () => {
    rendererReady = true;
    protocol.flush();
    sendToWindow('simmaster:update-state', updates.state);
    if (engine.endpoint.ready && engine.endpoint.port > 0) {
      sendToWindow('simmaster:engine-endpoint', engine.endpoint);
    }
    updates.checkAtStartup();
  });
}

if (hasInstanceLock && !shouldReexecForLinuxGpu) {
  app.on('child-process-gone', (_event, details) => {
    gpuHealth.processGone('child-process-gone', details, isShuttingDown || isQuitting);
  });
  app.on('gpu-info-update', () => { void gpuHealth.snapshot('gpu-info-update'); });
  app.whenReady().then(() => {
    appendLog('INFO', 'GPU startup ' + JSON.stringify({
      graphicsFlags,
      gpuEnv,
      gpuSwitches,
      gpuPlatform: gpuPlatform?.probe,
      recovery: gpuHealth.recovery(),
      platform: process.platform,
      session: process.env.XDG_SESSION_TYPE,
    }));
    void gpuHealth.snapshot('ready');
    if (!cli.headless) {
      protocol.register();
    }
    registerIpcHandlers();
    registerDevAssetsFallback({ electron, roots, cli, log: appendLog });
    engine.start();
    void updates.cleanup();
    createMainWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createMainWindow();
      }
    });
  });

  app.on('before-quit', (event) => {
    if (!isQuitting && roomExit.intercept(event, 'quit', () => app.quit())) return;
    saveDesktopConfig(configDir, desktopConfig);
    if (engine.running && !isQuitting) {
      event.preventDefault();
      isQuitting = true;
      quitAfterCleanup();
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
    quitAfterCleanup();
  };

  process.on('SIGINT', () => handleTerminationSignal('SIGINT'));
  process.on('SIGTERM', () => handleTerminationSignal('SIGTERM'));
}

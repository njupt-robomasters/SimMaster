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
  resolveInstallRoot,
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

const argv = process.argv.slice(1);
const cli = parseCliArgs(argv);
const desktopRoot = path.resolve(__dirname, '..');
const roots = {
  desktopRoot,
  repoRoot: path.resolve(desktopRoot, '..'),
  resourcesPath: process.resourcesPath || path.join(desktopRoot, 'resources'),
};
const installDir = resolveInstallRoot({
  executable: process.execPath,
  platform: process.platform,
  isPackaged: app.isPackaged,
  desktopRoot,
});

// Set profile paths before Electron opens the default session or acquires its instance lock.
let fallbackAppData = null;
try {
  fallbackAppData = app.getPath('appData');
} catch {
  fallbackAppData = null;
}
const configDir = portableUserData({
  executable: process.execPath,
  platform: process.platform,
  override: cli.configDir,
  appData: fallbackAppData,
  version: require('../package.json').releaseVersion || app.getVersion(),
});
const logDir = cli.logDir || path.join(configDir, 'logs');
const cacheDir = cli.cacheDir || path.join(configDir, 'cache');
for (const dir of [configDir, logDir, cacheDir]) {
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    // Continue; logger and config persistence tolerate non-writable explicit overrides.
  }
}
app.setPath('userData', configDir);
app.setPath('sessionData', configDir);
app.setPath('crashDumps', path.join(logDir, 'crashes'));
app.setAppLogsPath(logDir);
app.commandLine.appendSwitch('disk-cache-dir', path.join(cacheDir, 'chromium'));

// Acquire single-instance lock BEFORE running log rotation, D-Bus GPU probes, or engine setup.
const hasInstanceLock = app.requestSingleInstanceLock();
if (!hasInstanceLock) {
  app.quit();
} else {
  const desktopLogger = createDesktopLogger({ logDir });
  process.on('exit', () => desktopLogger.flushSync());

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

  for (const warning of gpuPlatform?.warnings || []) {
    appendLog('WARN', warning);
  }

  let primaryBooted = false;

  function applyChromiumRuntimeSwitches() {
    for (const [flag, value] of gpuSwitches) {
      if (value === undefined) app.commandLine.appendSwitch(flag);
      else app.commandLine.appendSwitch(flag, value);
    }
    app.commandLine.appendSwitch('force_high_performance_gpu');
    // Disable Windows 11 EcoQoS & background tab/window throttling so desktop 3D simulation,
    // WebRTC networking, and local engine telemetry stay responsive when switching to an IDE.
    app.commandLine.appendSwitch('disable-features', 'UseEcoQoSForBackgroundProcess');
    app.commandLine.appendSwitch('disable-renderer-backgrounding');
    app.commandLine.appendSwitch('disable-background-timer-throttling');
    app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
  }

  function safeSaveDesktopConfig() {
    try {
      saveDesktopConfig(configDir, desktopConfig);
    } catch (err) {
      appendLog('WARN', `Failed to save desktop config: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function bootPrimaryInstance() {
    if (primaryBooted) return;
    primaryBooted = true;
    applyChromiumRuntimeSwitches();

    const isMac = process.platform === 'darwin';
    let mainWindow = null;
    let rendererReady = false;
    let isShuttingDown = false;
    let isQuitting = false;
    let shutdownPromise = null;

    function sendToWindow(channel, data) {
      if (!mainWindow || mainWindow.isDestroyed()) return false;
      mainWindow.webContents.send(channel, data);
      return true;
    }

    function focusMainWindow() {
      if (cli.headless || isShuttingDown || isQuitting || !app.isReady()) return;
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
      app, initialLinks: cli.deepLinks, log: appendLog,
      deliver: link => rendererReady && sendToWindow('simmaster:deep-link', link),
    });
    const updates = createDesktopUpdates({
      app, argv, installDir, roomExit, headless: cli.headless, log: appendLog,
      publish: state => rendererReady && sendToWindow('simmaster:update-state', state),
      openExternal: url => shell.openExternal(url),
      onRestart: () => setTimeout(() => {
        safeSaveDesktopConfig();
        isQuitting = true;
        quitAfterCleanup();
      }, 150),
    });

    function cleanupResources() {
      if (isShuttingDown) return;
      isShuttingDown = true;
      engine.stopSync();
      desktopLogger.flushSync();
    }

    function cleanupResourcesAsync() {
      if (shutdownPromise) return shutdownPromise;
      isShuttingDown = true;
      shutdownPromise = engine.stopGracefully().finally(() => {
        desktopLogger.flushSync();
      });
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
      win.on('unresponsive', () => {
        roomExit.onUnresponsive();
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
        safeSaveDesktopConfig();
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
      const fromMainFrame = (event) =>
        Boolean(
          mainWindow &&
          !mainWindow.isDestroyed() &&
          event &&
          event.sender === mainWindow.webContents &&
          event.senderFrame === event.sender.mainFrame,
        );
      const handleMainFrame = (channel, handler, rejectMessage = `Unauthorized IPC on ${channel}`) => {
        ipcMain.handle(channel, (event, ...args) => {
          if (!fromMainFrame(event)) {
            throw new Error(rejectMessage);
          }
          return handler(event, ...args);
        });
      };

      ipcMain.on('simmaster:webgpu-state', (event) => {
        event.returnValue = fromMainFrame(event) ? { recovery: gpuHealth.recovery() } : null;
      });
      ipcMain.on('simmaster:webgpu-attempt', (event, action, id) => {
        event.returnValue = fromMainFrame(event) && gpuHealth.attempt(action, id);
      });
      handleMainFrame('simmaster:toggle-fullscreen', async () => {
        if (!mainWindow || mainWindow.isDestroyed()) return { fullscreen: false };
        const next = !mainWindow.isFullScreen();
        mainWindow.setFullScreen(next);
        return { fullscreen: next };
      });

      handleMainFrame('simmaster:protocol-status', async () => protocol.status);

      handleMainFrame('simmaster:get-engine-endpoint', async () => engine.endpoint, 'Private engine endpoint');

      handleMainFrame('simmaster:clear-cache', async () => {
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

      handleMainFrame('simmaster:getSystemUsername', async () => resolveSystemUsername());

      ipcMain.on('simmaster:getSystemUsernameSync', (event) => {
        event.returnValue = fromMainFrame(event) ? resolveSystemUsername() : '';
      });

      handleMainFrame('simmaster:get-update-state', async () => updates.state);
      handleMainFrame('simmaster:check-for-updates', () => updates.check());
      handleMainFrame('simmaster:download-and-install-update', () => updates.install());
      handleMainFrame('simmaster:open-manual-download', (_event, rawUrl) => updates.openManualDownload(rawUrl));

      ipcMain.on('simmaster:renderer-ready', (event) => {
        if (!fromMainFrame(event)) return;
        rendererReady = true;
        protocol.flush();
        sendToWindow('simmaster:update-state', updates.state);
        if (engine.endpoint.ready && engine.endpoint.port > 0) {
          sendToWindow('simmaster:engine-endpoint', engine.endpoint);
        }
        updates.checkAtStartup();
      });
    }

    app.on('second-instance', (_event, commandLine) => {
      if (isShuttingDown || isQuitting) return;
      const args = parseCliArgs(commandLine);
      for (const raw of args.deepLinks) protocol.receive(raw);
      if (app.isReady()) {
        engine.start();
        focusMainWindow();
      }
    });

    // macOS reserved URL handler (registered only inside primary instance; pre-ready events queue safely)
    app.on('open-url', (event, rawUrl) => {
      event.preventDefault();
      if (isShuttingDown || isQuitting) return;
      if (protocol.receive(rawUrl)) focusMainWindow();
    });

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
        if (!isShuttingDown && !isQuitting && BrowserWindow.getAllWindows().length === 0) {
          createMainWindow();
        }
      });
    });

    app.on('before-quit', (event) => {
      if (!isQuitting && roomExit.intercept(event, 'quit', () => app.quit())) return;
      safeSaveDesktopConfig();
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
      safeSaveDesktopConfig();
      quitAfterCleanup();
    };

    process.on('SIGINT', () => handleTerminationSignal('SIGINT'));
    process.on('SIGTERM', () => handleTerminationSignal('SIGTERM'));
  }

  if (shouldReexecForLinuxGpu) {
    app.releaseSingleInstanceLock();
    process.env[LINUX_GPU_REEXEC_ENV] = '1';
    appendLog('INFO', 'Re-launching before Chromium GPU Zygote init for Linux GPU env ' + JSON.stringify(gpuEnv));
    desktopLogger.flushSync();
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
      child.on('error', (err) => {
        appendLog('ERROR', `Linux headless GPU re-exec failed: ${err instanceof Error ? err.message : String(err)}`);
        desktopLogger.flushSync();
        app.exit(1);
      });
      child.on('exit', (code, signal) => {
        desktopLogger.flushSync();
        app.exit(code ?? (signal ? 1 : 0));
      });
    } else {
      let stderrFd = null;
      try {
        stderrFd = fs.openSync(path.join(logDir, 'reexec-stderr.log'), 'a', 0o600);
      } catch {
        stderrFd = null;
      }
      try {
        relaunchLinuxProcess({
          execPath: process.execPath,
          args: argv,
          env: process.env,
          stderrFd,
          onSpawn: () => {
            desktopLogger.flushSync();
            app.exit(0);
          },
          onError: (err) => {
            appendLog('ERROR', `Linux GPU re-exec failed; continuing in current process: ${err instanceof Error ? err.message : String(err)}`);
            if (!app.requestSingleInstanceLock()) {
              desktopLogger.flushSync();
              app.quit();
              return;
            }
            bootPrimaryInstance();
          },
        });
      } finally {
        if (stderrFd !== null) {
          try { fs.closeSync(stderrFd); } catch { /* ignore */ }
        }
      }
    }
  } else {
    bootPrimaryInstance();
  }
}

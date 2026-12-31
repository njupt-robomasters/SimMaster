'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { resolveWindowIconPath } = require('./config.cjs');

function resolveWebEntryUrl({ desktopRoot, repoRoot, resourcesPath }, devUrl) {
  if (devUrl) {
    const url = new URL(devUrl);
    if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
      throw new Error('Desktop development URL must be loopback');
    }
    return url.href;
  }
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

function getTargetRefreshRate(screen) {
  try {
    const primary = screen.getPrimaryDisplay();
    const freq = primary && primary.displayFrequency ? primary.displayFrequency : 60;
    return Math.max(30, Math.min(144, Math.round(freq)));
  } catch {
    return 60;
  }
}

function createDesktopWindow({ electron, cli, roots, desktopConfig }) {
  const { app, BrowserWindow, screen, shell } = electron;
  const windowIcon = resolveWindowIconPath({ ...roots, srcDir: __dirname, platform: process.platform });
  const win = new BrowserWindow({
    width: desktopConfig.windowBounds.width,
    height: desktopConfig.windowBounds.height,
    minWidth: 800,
    minHeight: 540,
    backgroundColor: '#090d14',
    title: 'SimMaster 机甲全栈模拟器',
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

  if (win.webContents.isOffscreen()) {
    // A remote or headless display can report 30 Hz even in a 60 FPS test.
    // This only controls Electron's offscreen clock, never the game's FPS cap.
    const hz = Number(app.commandLine.getSwitchValue('headless-fps'));
    win.webContents.setFrameRate(Number.isInteger(hz) && hz > 0 && hz <= 240 ? hz : getTargetRefreshRate(screen));
  }

  // Route target="_blank" external https:// links (e.g. open-source attribution URLs) to the system browser
  // Keep privileged preload and the embedded engine credential on the initial document.
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.on('will-redirect', (event) => event.preventDefault());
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
  return win;
}

function loadDesktopWindow(win, { roots, cli, log, onFailure }) {
  const entryUrl = resolveWebEntryUrl(roots, cli.url);
  if (entryUrl) {
    log('INFO', `Loading renderer URL: ${entryUrl}`);
    win.loadURL(entryUrl).catch((err) => {
      log('ERROR', `Failed to load renderer URL: ${err.message}`);
      onFailure();
    });
  } else {
    log('WARN', 'No bundled web index.html found; loading diagnostic page.');
    const fallbackHtml =
      '<!doctype html><html><body style="background:#090d14;color:#e2e8f0;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><div><h2>SimMaster 机甲全栈模拟器</h2><p>Web frontend bundle not found. Run web build or pass --url.</p></div></body></html>';
    win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(fallbackHtml)}`);
  }
}

module.exports = { createDesktopWindow, loadDesktopWindow };

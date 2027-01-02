'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { resolveWindowIconPath } = require('./config.cjs');

function isWithinDir(rootDir, targetPath, pathImpl = path) {
  const rel = pathImpl.relative(rootDir, targetPath);
  if (!rel || rel === '..' || rel.startsWith(`..${pathImpl.sep}`) || pathImpl.isAbsolute(rel)) {
    return null;
  }
  return rel;
}

function safeRealpath(targetPath, fsImpl = fs, pathImpl = path) {
  try {
    return fsImpl.realpathSync(targetPath);
  } catch {
    return pathImpl.resolve(targetPath);
  }
}

function isRegularFile(targetPath, fsImpl = fs) {
  try {
    return fsImpl.statSync(targetPath).isFile();
  } catch {
    return false;
  }
}

/**
 * In unpackaged dev mode, `build/web/assets/` only holds Vite's compiled JS/CSS
 * chunks while shared runtime assets (`manifest.json`, `arenas/`, `robots/`,
 * `i18n/`, etc.) stay in `<repoRoot>/assets/`. Resolve missing `file://` asset
 * requests under `build/web/assets/` to `<repoRoot>/assets/` without modifying
 * `build/web/`.
 */
function resolveDevAssetFallbackUrl(requestUrl, {
  buildAssetsDir,
  repoAssetsDir,
  fsImpl = fs,
  pathImpl = path,
}) {
  if (typeof requestUrl !== 'string' || !buildAssetsDir || !repoAssetsDir) return null;
  let parsed;
  try {
    parsed = new URL(requestUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'file:') return null;
  parsed.search = '';
  parsed.hash = '';
  let requestedPath;
  try {
    requestedPath = pathImpl.resolve(fileURLToPath(parsed));
  } catch {
    return null;
  }

  const resolvedBuildAssets = pathImpl.resolve(buildAssetsDir);
  const realBuildAssets = safeRealpath(resolvedBuildAssets, fsImpl, pathImpl);
  const rel = isWithinDir(resolvedBuildAssets, requestedPath, pathImpl) ??
    (realBuildAssets !== resolvedBuildAssets ? isWithinDir(realBuildAssets, requestedPath, pathImpl) : null);
  if (!rel) return null;
  if (isRegularFile(requestedPath, fsImpl)) return null;

  const resolvedRepoAssets = pathImpl.resolve(repoAssetsDir);
  const realRepoAssets = safeRealpath(resolvedRepoAssets, fsImpl, pathImpl);
  const candidate = pathImpl.resolve(resolvedRepoAssets, rel);
  if (!isWithinDir(resolvedRepoAssets, candidate, pathImpl)) return null;
  if (!isRegularFile(candidate, fsImpl)) return null;

  const realCandidate = safeRealpath(candidate, fsImpl, pathImpl);
  if (!isWithinDir(realRepoAssets, realCandidate, pathImpl)) return null;
  return pathToFileURL(realCandidate).href;
}

function registerDevAssetsFallback({
  electron,
  roots,
  cli,
  log,
  fsImpl = fs,
  pathImpl = path,
}) {
  if (electron?.app?.isPackaged || cli?.url) return false;
  const entryUrl = resolveWebEntryUrl(roots, cli?.url);
  const buildIndex = pathImpl.join(roots.repoRoot, 'build', 'web', 'index.html');
  if (entryUrl !== pathToFileURL(buildIndex).href) return false;

  const buildAssetsDir = pathImpl.join(roots.repoRoot, 'build', 'web', 'assets');
  const repoAssetsDir = pathImpl.join(roots.repoRoot, 'assets');
  if (isRegularFile(pathImpl.join(buildAssetsDir, 'manifest.json'), fsImpl)) return false;
  if (!isRegularFile(pathImpl.join(repoAssetsDir, 'manifest.json'), fsImpl)) return false;

  const defaultSession = electron?.session?.defaultSession;
  const proto = defaultSession?.protocol;
  const fetchFile = typeof electron?.net?.fetch === 'function'
    ? electron.net.fetch.bind(electron.net)
    : typeof defaultSession?.fetch === 'function'
      ? defaultSession.fetch.bind(defaultSession)
      : null;
  if (!proto || typeof proto.handle !== 'function' || !fetchFile) return false;
  if (typeof proto.isProtocolHandled === 'function' && proto.isProtocolHandled('file')) return false;

  proto.handle('file', (request) => {
    const fallbackUrl = resolveDevAssetFallbackUrl(request.url, {
      buildAssetsDir,
      repoAssetsDir,
      fsImpl,
      pathImpl,
    });
    if (fallbackUrl) {
      return fetchFile(fallbackUrl, {
        method: request.method,
        headers: request.headers,
        bypassCustomProtocolHandlers: true,
      });
    }
    return fetchFile(request, { bypassCustomProtocolHandlers: true });
  });
  if (typeof log === 'function') {
    log('INFO', `Enabled dev asset fallback: ${buildAssetsDir} -> ${repoAssetsDir}`);
  }
  return true;
}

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

const windowLocales = new WeakMap();

function resolveDesktopLocale(app, env = process.env) {
  let raw = '';
  try {
    if (app && typeof app.getLocale === 'function') {
      raw = String(app.getLocale() || '').trim();
    }
  } catch {
    // Ignore getLocale errors before/outside Electron app lifecycle
  }
  if (!raw && env) {
    raw = String(env.LC_ALL || env.LC_MESSAGES || env.LANG || '').trim();
  }
  if (!raw) {
    try {
      raw = String(Intl.DateTimeFormat().resolvedOptions().locale || '').trim();
    } catch {
      raw = '';
    }
  }
  return raw.toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US';
}

function getDesktopWindowCopy(locale) {
  if (locale === 'zh-CN') {
    return {
      lang: 'zh-CN',
      title: 'SimMaster 机甲全栈模拟器',
      missingBundleBody: '未找到 Web 前端构建产物，请先构建前端或通过 --url 指定地址。',
    };
  }
  return {
    lang: 'en-US',
    title: 'SimMaster Full-Stack RoboMaster Simulator',
    missingBundleBody: 'Web frontend bundle not found. Run web build or pass --url.',
  };
}

function buildMissingBundleFallbackHtml(locale) {
  const copy = getDesktopWindowCopy(locale);
  return `<!doctype html><html lang="${copy.lang}"><head><meta charset="utf-8"><title>${copy.title}</title></head><body style="background:#090d14;color:#e2e8f0;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><div><h2>${copy.title}</h2><p>${copy.missingBundleBody}</p></div></body></html>`;
}

function createDesktopWindow({ electron, cli, roots, desktopConfig }) {
  const { app, BrowserWindow, screen, shell } = electron;
  const locale = resolveDesktopLocale(app);
  const { title } = getDesktopWindowCopy(locale);
  const windowIcon = resolveWindowIconPath({ ...roots, srcDir: __dirname, platform: process.platform });
  const win = new BrowserWindow({
    width: desktopConfig.windowBounds.width,
    height: desktopConfig.windowBounds.height,
    minWidth: 800,
    minHeight: 540,
    backgroundColor: '#090d14',
    title,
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
  windowLocales.set(win, locale);

  if (win.webContents.isOffscreen()) {
    // A remote or headless display can report 30 Hz even in a 60 FPS test.
    // This only controls Electron's offscreen clock, never the game's FPS cap.
    const hz = Number(app.commandLine.getSwitchValue('headless-fps'));
    win.webContents.setFrameRate(Number.isInteger(hz) && hz > 0 && hz <= 240 ? hz : getTargetRefreshRate(screen));
  }

  // Route target="_blank" external https:// links (e.g. open-source attribution URLs) to the system browser.
  // Keep privileged preload and the embedded engine credential on the initial document.
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.on('will-redirect', (event) => event.preventDefault());
  win.webContents.on('will-frame-navigate', (event) => event.preventDefault());
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (typeof url === 'string') {
      try {
        const parsed = new URL(url.trim());
        if (parsed.protocol === 'https:') {
          void shell.openExternal(parsed.href).catch(() => {});
        }
      } catch {
        // Ignore malformed external URLs
      }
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
      return;
    }

    // Ctrl+W / Cmd+W prevented to avoid accidental tab/window close during matches
    if ((input.control || input.meta) && String(input.key).toLowerCase() === 'w') {
      event.preventDefault();
      return;
    }

    // Prevent accidental reload in packaged mode
    if (app.isPackaged && (input.key === 'F5' || ((input.control || input.meta) && String(input.key).toLowerCase() === 'r'))) {
      event.preventDefault();
    }
  });

  win.on('resize', () => {
    if (win.isMaximized() || win.isFullScreen()) return;
    const [width, height] = win.getSize();
    desktopConfig.windowBounds = { width, height };
  });
  return win;
}

function loadDesktopWindow(win, { roots, cli, log, onFailure, locale, app } = {}) {
  const entryUrl = resolveWebEntryUrl(roots, cli.url);
  if (entryUrl) {
    log('INFO', `Loading renderer URL: ${entryUrl}`);
    win.loadURL(entryUrl).catch((err) => {
      log('ERROR', `Failed to load renderer URL: ${err.message}`);
      onFailure();
    });
  } else {
    log('WARN', 'No bundled web index.html found; loading diagnostic page.');
    const resolvedLocale = locale || windowLocales.get(win) || resolveDesktopLocale(app);
    const fallbackHtml = buildMissingBundleFallbackHtml(resolvedLocale);
    win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(fallbackHtml)}`);
  }
}

module.exports = {
  resolveDesktopLocale,
  getDesktopWindowCopy,
  buildMissingBundleFallbackHtml,
  resolveWebEntryUrl,
  resolveDevAssetFallbackUrl,
  registerDevAssetsFallback,
  createDesktopWindow,
  loadDesktopWindow,
};

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { LINUX_GPU_REEXEC_ENV, linuxPrimeEnv } = require('./linux-gpu.cjs');

const DEFAULT_DESKTOP_CONFIG = {
  version: 1,
  webGpuRecovery: null,
  windowBounds: { width: 1440, height: 900 },
};

const MANAGED_GPU_ENV_KEYS = Object.freeze([
  'SHIM_MCCOMPAT',
  'DXGI_GPU_PREFERENCE',
  'DRI_PRIME',
  '__NV_PRIME_RENDER_OFFLOAD',
  '__GLX_VENDOR_LIBRARY_NAME',
  '__NV_PRIME_RENDER_OFFLOAD_PROVIDER',
  '__VK_LAYER_NV_optimus',
]);

function portableUserData({ executable, platform, appData, version, override }) {
  if (override) return path.resolve(override);
  const base = path.dirname(executable);
  const isBundle = platform === 'darwin' && path.basename(base) === 'MacOS' &&
    path.basename(path.dirname(base)) === 'Contents';
  const dir = path.resolve(base, isBundle ? '../../..' : '.', 'user_data');
  if (platform !== 'darwin') return dir;
  try {
    fs.mkdirSync(dir, { recursive: true });
    // A read-only volume can pass access(W_OK). Test a real create in the directory.
    fs.rmdirSync(fs.mkdtempSync(path.join(dir, '.write-')));
    return dir;
  } catch (error) {
    if (!['EROFS', 'EACCES', 'EPERM', 'ENOTDIR', 'EEXIST'].includes(error.code)) throw error;
    return path.join(appData, 'SimMaster', version);
  }
}

function parseCliArgs(argv) {
  const result = {
    configDir: null,
    logDir: null,
    cacheDir: null,
    url: null,
    enginePath: null,
    noEngine: false,
    headless: false,
    headlessCheck: false,
    deepLinks: [],
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i] || '');
    if (arg.toLowerCase().startsWith('simmaster://')) {
      result.deepLinks.push(arg);
      continue;
    }
    if (arg === '--no-engine') {
      result.noEngine = true;
      continue;
    }
    if (arg === '--headless-check' || arg === '--headless=new') {
      result.headless = true;
      if (arg === '--headless-check') result.headlessCheck = true;
      continue;
    }
    if (arg === '--config-dir' && argv[i + 1]) {
      result.configDir = path.resolve(argv[++i]);
      continue;
    }
    if (arg.startsWith('--config-dir=')) {
      result.configDir = path.resolve(arg.slice('--config-dir='.length));
      continue;
    }
    if (arg === '--log-dir' && argv[i + 1]) {
      result.logDir = path.resolve(argv[++i]);
      continue;
    }
    if (arg.startsWith('--log-dir=')) {
      result.logDir = path.resolve(arg.slice('--log-dir='.length));
      continue;
    }
    if (arg === '--cache-dir' && argv[i + 1]) {
      result.cacheDir = path.resolve(argv[++i]);
      continue;
    }
    if (arg.startsWith('--cache-dir=')) {
      result.cacheDir = path.resolve(arg.slice('--cache-dir='.length));
      continue;
    }
    if (arg === '--url' && argv[i + 1]) {
      result.url = argv[++i];
      continue;
    }
    if (arg.startsWith('--url=')) {
      result.url = arg.slice('--url='.length);
      continue;
    }
    if (arg === '--engine-path' && argv[i + 1]) {
      result.enginePath = path.resolve(argv[++i]);
      continue;
    }
    if (arg.startsWith('--engine-path=')) {
      result.enginePath = path.resolve(arg.slice('--engine-path='.length));
      continue;
    }
  }

  return result;
}

/**
 * Parses `simmaster://launch` and `simmaster://join?code=XXXXXX` deep links.
 * Returns null for invalid or unsupported schemes/actions.
 */
function parseDeepLinkUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed.toLowerCase().startsWith('simmaster://')) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'simmaster:') return null;

  const action = (parsed.hostname || parsed.pathname.replace(/^\/+/, '')).toLowerCase();

  if (action === 'join') {
    const params = {};
    for (const [k, v] of parsed.searchParams.entries()) {
      params[k] = v;
    }
    const code = typeof params.code === 'string' ? params.code.trim().toUpperCase() : '';
    return {
      url: trimmed,
      raw: trimmed,
      action: 'join',
      code: code || null,
      arena: params.arena || null,
      host: params.host || null,
      params,
    };
  }

  if (action === 'launch' || action === '') {
    return {
      url: 'simmaster://launch',
      raw: trimmed,
      action: 'launch',
      code: null,
      arena: null,
      host: null,
      params: {},
    };
  }

  return null;
}

/**
 * Strip one-shot deep links so updating Electron never replays an action.
 */
function buildRelaunchArgs(argv) {
  if (!Array.isArray(argv)) return [];
  return argv.filter((raw) => {
    const arg = String(raw || '').trim();
    if (!arg) return false;
    if (arg.toLowerCase().startsWith('simmaster://')) return false;
    return true;
  });
}

/**
 * Extracts the actual bound loopback port from SimMaster.Engine's startup stdout line.
 */
function parseEngineListeningPort(line) {
  if (typeof line !== 'string') return null;
  const match = line.match(/listening\s+on\s+https?:\/\/(?:127\.0\.0\.1|localhost):(\d+)/i);
  if (!match) return null;
  const port = Number(match[1]);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

function buildGpuEnv(platform = process.platform, linuxGpu) {
  if (platform === 'linux') return linuxPrimeEnv(linuxGpu);
  if (platform === 'win32') {
    return { SHIM_MCCOMPAT: '0x800000001', DXGI_GPU_PREFERENCE: 'high-performance' };
  }
  return {};
}

function clearGpuEnv(env) {
  for (const key of MANAGED_GPU_ENV_KEYS) delete env[key];
}

function applyGpuEnv(targetEnv, platform = process.platform, linuxGpu) {
  clearGpuEnv(targetEnv);
  const applied = buildGpuEnv(platform, linuxGpu);
  Object.assign(targetEnv, applied);
  return applied;
}

// Native render selects its own hardware by LUID, UUID or registry ID.
function engineEnvironment(source) {
  const env = { ...source };
  clearGpuEnv(env);
  delete env[LINUX_GPU_REEXEC_ENV];
  return env;
}

function getConfigFilePath(configDir) {
  return path.join(configDir, 'desktop-config.json');
}

function loadDesktopConfig(configDir) {
  const filePath = getConfigFilePath(configDir);
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return {
      version: 1,
      webGpuRecovery: ['gpu-crash', 'renderer-crash', 'interrupted'].includes(raw.webGpuRecovery)
        ? raw.webGpuRecovery : null,
      windowBounds: {
        width:
          raw.windowBounds && Number.isFinite(raw.windowBounds.width)
            ? Math.max(800, Math.round(raw.windowBounds.width))
            : DEFAULT_DESKTOP_CONFIG.windowBounds.width,
        height:
          raw.windowBounds && Number.isFinite(raw.windowBounds.height)
            ? Math.max(540, Math.round(raw.windowBounds.height))
            : DEFAULT_DESKTOP_CONFIG.windowBounds.height,
      },
    };
  } catch {
    return {
      ...DEFAULT_DESKTOP_CONFIG,
      windowBounds: { ...DEFAULT_DESKTOP_CONFIG.windowBounds },
    };
  }
}

function saveDesktopConfig(configDir, config) {
  fs.mkdirSync(configDir, { recursive: true });
  const filePath = getConfigFilePath(configDir);
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(config, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

/**
 * Resolves the desktop window icon path, checking packaged `icons/` directories
 * first and falling back to repo dev-mode `resources/` directories.
 */
function resolveWindowIconPath({
  resourcesPath = null,
  desktopRoot = null,
  srcDir = null,
  platform = process.platform,
} = {}) {
  const iconFiles = platform === 'win32'
    ? ['icon.ico', 'icon.png']
    : ['icon.png', 'icon.ico'];
  const candidateDirs = [];
  if (resourcesPath) candidateDirs.push(path.join(resourcesPath, 'app', 'icons'));
  if (desktopRoot) candidateDirs.push(path.join(desktopRoot, 'icons'));
  if (srcDir) candidateDirs.push(path.resolve(srcDir, '..', 'icons'));
  if (desktopRoot) candidateDirs.push(path.join(desktopRoot, 'resources'));
  if (srcDir) candidateDirs.push(path.resolve(srcDir, '..', 'resources'));

  const seen = new Set();
  for (const dir of candidateDirs) {
    const resolvedDir = path.resolve(dir);
    if (seen.has(resolvedDir)) continue;
    seen.add(resolvedDir);
    for (const file of iconFiles) {
      const candidate = path.join(resolvedDir, file);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

module.exports = {
  DEFAULT_DESKTOP_CONFIG,
  MANAGED_GPU_ENV_KEYS,
  parseCliArgs,
  portableUserData,
  parseDeepLinkUrl,
  buildRelaunchArgs,
  parseEngineListeningPort,
  buildGpuEnv,
  applyGpuEnv,
  engineEnvironment,
  loadDesktopConfig,
  saveDesktopConfig,
  resolveWindowIconPath,
};

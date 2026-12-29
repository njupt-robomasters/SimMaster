'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { linuxPrimeEnv } = require('./linux-gpu.cjs');

function defaultGpuPreference(platform) {
  return platform === 'linux' ? 'auto' : 'high-performance';
}

const DEFAULT_DESKTOP_CONFIG = {
  version: 1,
  gpuPreference: defaultGpuPreference(process.platform),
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

function resolveDotnetExecutable(repoRoot, resourcesPath, platform = process.platform) {
  const bin = platform === 'win32' ? 'dotnet.exe' : 'dotnet';
  const toolsDir = { win32: 'windows', darwin: 'macos', linux: 'linux' }[platform] || platform;
  return [
    path.join(resourcesPath, 'runtime', 'dotnet', bin),
    path.join(repoRoot, 'tools', toolsDir, 'dotnet', bin),
  ].find(file => fs.existsSync(file)) || 'dotnet';
}

function bundledMcuArgs(resourcesPath, platform = process.platform) {
  const args = [];
  for (const [backend, command] of [['renode', 'renode'], ['qemu', 'qemu-system-arm']]) {
    const dir = path.join(resourcesPath, 'runtime', backend);
    const binary = platform === 'win32' ? command + '.exe' : command;
    if (fs.existsSync(path.join(dir, binary))) args.push('--' + backend + '-dir', dir);
  }
  return args;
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
 * Strips one-shot deep-link URIs when relaunching Electron
 * (e.g., after changing GPU preference) so old actions do not replay.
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

function normalizeGpuPreference(value, platform = process.platform) {
  if (value === 'high-performance' || value === 'low-power' || value === 'auto') {
    return value;
  }
  return defaultGpuPreference(platform);
}

function buildGpuChromiumSwitches(gpuPreference) {
  const pref = normalizeGpuPreference(gpuPreference);
  if (pref === 'high-performance') {
    return ['force_high_performance_gpu'];
  }
  if (pref === 'low-power') {
    return ['force_low_power_gpu'];
  }
  return [];
}

function buildGpuEnv(gpuPreference, platform = process.platform, linuxGpu) {
  const pref = normalizeGpuPreference(gpuPreference, platform);
  if (platform === 'linux') {
    return pref === 'high-performance' ? linuxPrimeEnv(linuxGpu) : {};
  }
  const env = {};
  if (platform === 'win32') {
    if (pref === 'high-performance') {
      env.SHIM_MCCOMPAT = '0x800000001';
      env.DXGI_GPU_PREFERENCE = 'high-performance';
    } else if (pref === 'low-power') {
      env.DXGI_GPU_PREFERENCE = 'minimum-power';
    }
  }
  return env;
}

function applyGpuEnv(targetEnv, gpuPreference, platform = process.platform, linuxGpu) {
  for (const key of MANAGED_GPU_ENV_KEYS) delete targetEnv[key];
  const applied = buildGpuEnv(gpuPreference, platform, linuxGpu);
  Object.assign(targetEnv, applied);
  return applied;
}

// Native render selects its own hardware by LUID, UUID or registry ID.
function engineEnvironment(source) {
  const env = { ...source };
  applyGpuEnv(env, 'auto');
  return env;
}

function getConfigFilePath(configDir) {
  return path.join(configDir, 'desktop-config.json');
}

function loadDesktopConfig(configDir, platform = process.platform) {
  const filePath = getConfigFilePath(configDir);
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return {
      version: 1,
      gpuPreference: normalizeGpuPreference(raw.gpuPreference, platform),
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
      gpuPreference: defaultGpuPreference(platform),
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
  resolveDotnetExecutable,
  bundledMcuArgs,
  parseDeepLinkUrl,
  buildRelaunchArgs,
  parseEngineListeningPort,
  normalizeGpuPreference,
  buildGpuChromiumSwitches,
  buildGpuEnv,
  applyGpuEnv,
  engineEnvironment,
  loadDesktopConfig,
  saveDesktopConfig,
  resolveWindowIconPath,
};

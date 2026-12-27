'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_DESKTOP_CONFIG = {
  version: 1,
  gpuPreference: 'high-performance', // 'auto' | 'high-performance' | 'low-power'
  selectedAdapterId: null,
  cachedGpuAdapters: [],
  windowBounds: { width: 1440, height: 900 },
  lastEnginePort: 18740,
};

const MANAGED_GPU_ENV_KEYS = Object.freeze([
  'SHIM_MCCOMPAT',
  'DXGI_GPU_PREFERENCE',
  'DRI_PRIME',
  '__NV_PRIME_RENDER_OFFLOAD',
  '__GLX_VENDOR_LIBRARY_NAME',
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
    enginePort: null,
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
    if (arg === '--engine-port' && argv[i + 1]) {
      const p = Number(argv[++i]);
      if (Number.isInteger(p) && p >= 0 && p <= 65535) result.enginePort = p;
      continue;
    }
    if (arg.startsWith('--engine-port=')) {
      const p = Number(arg.slice('--engine-port='.length));
      if (Number.isInteger(p) && p >= 0 && p <= 65535) result.enginePort = p;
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

function normalizeGpuPreference(value) {
  if (value === 'high-performance' || value === 'low-power' || value === 'auto') {
    return value;
  }
  return DEFAULT_DESKTOP_CONFIG.gpuPreference;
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

function buildGpuEnv(gpuPreference, platform = process.platform) {
  const pref = normalizeGpuPreference(gpuPreference);
  const env = {};
  if (platform === 'linux') {
    if (pref === 'high-performance') {
      env.DRI_PRIME = '1';
      env.__NV_PRIME_RENDER_OFFLOAD = '1';
      env.__GLX_VENDOR_LIBRARY_NAME = 'nvidia';
    } else if (pref === 'low-power') {
      env.DRI_PRIME = '0';
    }
  } else if (platform === 'win32') {
    if (pref === 'high-performance') {
      env.SHIM_MCCOMPAT = '0x800000001';
      env.DXGI_GPU_PREFERENCE = 'high-performance';
    } else if (pref === 'low-power') {
      env.DXGI_GPU_PREFERENCE = 'minimum-power';
    }
  }
  return env;
}

/**
 * Deletes every managed GPU env key from `targetEnv` first, then applies
 * `buildGpuEnv(gpuPreference, platform)` unconditionally so stale values never
 * leak across `app.relaunch()`.
 */
function applyGpuEnv(targetEnv, gpuPreference, platform = process.platform) {
  const env = targetEnv && typeof targetEnv === 'object' ? targetEnv : {};
  for (const key of MANAGED_GPU_ENV_KEYS) {
    delete env[key];
  }
  const applied = buildGpuEnv(gpuPreference, platform);
  for (const [key, value] of Object.entries(applied)) {
    env[key] = value;
  }
  return applied;
}

/**
 * Derives the effective GPU preference from `selectedAdapterId` when it matches
 * an enumerated/cached adapter kind ('discrete' -> 'high-performance',
 * 'integrated' -> 'low-power'), falling back to `config.gpuPreference`.
 */
function resolveEffectiveGpuPreference(config, adapters = null) {
  const cfg = config && typeof config === 'object' ? config : {};
  const fallbackPref = normalizeGpuPreference(cfg.gpuPreference);
  const selectedId =
    typeof cfg.selectedAdapterId === 'string' && cfg.selectedAdapterId.trim()
      ? cfg.selectedAdapterId.trim()
      : null;
  if (!selectedId) {
    return fallbackPref;
  }

  const candidateAdapters = Array.isArray(adapters)
    ? adapters
    : Array.isArray(cfg.cachedGpuAdapters)
      ? cfg.cachedGpuAdapters
      : [];

  const matched = candidateAdapters.find((adapter) => adapter && adapter.id === selectedId);
  if (matched) {
    if (matched.kind === 'discrete') return 'high-performance';
    if (matched.kind === 'integrated') return 'low-power';
  }
  return fallbackPref;
}

function classifyGpuKind(vendorId, name) {
  const lower = String(name || '').toLowerCase();
  if (lower.includes('swiftshader') || lower.includes('llvmpipe') || lower.includes('warp') || lower.includes('basic render')) {
    return 'software';
  }
  if (
    vendorId === 0x10de || // NVIDIA
    lower.includes('nvidia') ||
    lower.includes('geforce') ||
    lower.includes('rtx') ||
    lower.includes('radeon rx') ||
    lower.includes('arc a') ||
    lower.includes('arc b')
  ) {
    return 'discrete';
  }
  if (
    vendorId === 0x8086 || // Intel
    lower.includes('intel') ||
    lower.includes('uhd') ||
    lower.includes('iris') ||
    lower.includes('radeon graphics') ||
    lower.includes('vega')
  ) {
    return 'integrated';
  }
  return 'unknown';
}

function normalizeVendorName(vendorId, vendorString) {
  if (vendorString && String(vendorString).trim()) return String(vendorString).trim();
  if (vendorId === 0x10de) return 'NVIDIA';
  if (vendorId === 0x1002 || vendorId === 0x1022) return 'AMD';
  if (vendorId === 0x8086) return 'Intel';
  if (vendorId === 0x1414) return 'Microsoft';
  return 'Unknown';
}

function normalizeGpuAdapters(gpuInfo) {
  const list = [];
  const devices = gpuInfo && Array.isArray(gpuInfo.gpuDevice) ? gpuInfo.gpuDevice : [];
  const aux = gpuInfo && gpuInfo.auxAttributes ? gpuInfo.auxAttributes : {};

  devices.forEach((dev, index) => {
    const vendorId = typeof dev.vendorId === 'number' ? dev.vendorId : 0;
    const deviceId = typeof dev.deviceId === 'number' ? dev.deviceId : index;
    const id = `${vendorId.toString(16).padStart(4, '0')}:${deviceId.toString(16).padStart(4, '0')}:${index}`;
    const name =
      (dev.deviceString && String(dev.deviceString).trim()) ||
      (index === 0 && aux.glRenderer ? String(aux.glRenderer) : `GPU Adapter #${index}`);
    list.push({
      id,
      name,
      vendor: normalizeVendorName(vendorId, dev.vendorString),
      kind: classifyGpuKind(vendorId, name),
      isActive: Boolean(dev.active || (devices.length === 1 && index === 0)),
    });
  });

  if (list.length === 0 && aux.glRenderer) {
    list.push({
      id: 'default:0000:0',
      name: String(aux.glRenderer),
      vendor: normalizeVendorName(0, aux.glVendor),
      kind: classifyGpuKind(0, aux.glRenderer),
      isActive: true,
    });
  }
  return list;
}

function sanitizeCachedGpuAdapters(rawAdapters) {
  if (!Array.isArray(rawAdapters)) return [];
  const result = [];
  for (const item of rawAdapters) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id) continue;
    const kind =
      item.kind === 'discrete' ||
      item.kind === 'integrated' ||
      item.kind === 'software' ||
      item.kind === 'unknown'
        ? item.kind
        : 'unknown';
    result.push({
      id,
      name: typeof item.name === 'string' ? item.name : id,
      vendor: typeof item.vendor === 'string' ? item.vendor : 'Unknown',
      kind,
      isActive: Boolean(item.isActive),
    });
  }
  return result;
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
      gpuPreference: normalizeGpuPreference(raw.gpuPreference),
      selectedAdapterId:
        typeof raw.selectedAdapterId === 'string' && raw.selectedAdapterId.trim()
          ? raw.selectedAdapterId.trim()
          : null,
      cachedGpuAdapters: sanitizeCachedGpuAdapters(raw.cachedGpuAdapters),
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
      lastEnginePort:
        Number.isInteger(raw.lastEnginePort) && raw.lastEnginePort > 0 && raw.lastEnginePort <= 65535
          ? raw.lastEnginePort
          : DEFAULT_DESKTOP_CONFIG.lastEnginePort,
    };
  } catch {
    return {
      ...DEFAULT_DESKTOP_CONFIG,
      cachedGpuAdapters: [],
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
  resolveEffectiveGpuPreference,
  normalizeGpuAdapters,
  loadDesktopConfig,
  saveDesktopConfig,
  resolveWindowIconPath,
};

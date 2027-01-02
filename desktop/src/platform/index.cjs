'use strict';

const path = require('node:path');
const { detectLinuxGpu, linuxPrimeEnv } = require('../linux-gpu.cjs');
const { WSL_GPU_ENV_KEYS, detectWslGpu } = require('./wsl/gpu.cjs');

const WIN32_GPU_ENV = Object.freeze({
  SHIM_MCCOMPAT: '0x800000001',
  DXGI_GPU_PREFERENCE: 'high-performance',
});

const PLATFORM_GPU_ENV_KEYS = Object.freeze([
  'SHIM_MCCOMPAT',
  'DXGI_GPU_PREFERENCE',
  'DRI_PRIME',
  '__NV_PRIME_RENDER_OFFLOAD',
  '__GLX_VENDOR_LIBRARY_NAME',
  '__NV_PRIME_RENDER_OFFLOAD_PROVIDER',
  '__VK_LAYER_NV_optimus',
  ...WSL_GPU_ENV_KEYS,
]);

function resolvePlatformGpu({
  platform = process.platform,
  graphicsFlags = {},
  drmRoot,
  devRoot,
  dxgPath,
  env = process.env,
  run,
  readWslAdapters,
} = {}) {
  if (platform === 'win32') {
    return {
      platform: 'win32',
      env: { ...WIN32_GPU_ENV },
      switches: [],
      warnings: [],
      probe: undefined,
    };
  }

  if (platform === 'linux') {
    const probe = detectLinuxGpu({
      ...(drmRoot !== undefined ? { drmRoot } : {}),
      ...(devRoot !== undefined ? { devRoot } : {}),
      env,
      ...(run !== undefined ? { run } : {}),
      ozone: graphicsFlags?.ozone || '',
      ozoneHint: graphicsFlags?.ozoneHint || '',
      gl: graphicsFlags?.gl || '',
      angle: graphicsFlags?.angle || '',
    });

    if (Array.isArray(probe.cards) && probe.cards.length === 0 && probe.session !== 'unknown') {
      const resolvedDxgPath = dxgPath ?? (
        devRoot !== undefined ? path.join(path.dirname(devRoot), 'dxg') : '/dev/dxg'
      );
      const wsl = detectWslGpu({
        dxgPath: resolvedDxgPath,
        env,
        session: probe.session,
        ozoneBackend: probe.ozoneBackend,
        useGlx: probe.useGlx,
        gl: graphicsFlags?.gl || '',
        angle: graphicsFlags?.angle || '',
        ...(readWslAdapters !== undefined ? { readAdapters: readWslAdapters } : {}),
      });
      if (wsl) return wsl;
    }

    return {
      platform: 'linux',
      env: linuxPrimeEnv(probe),
      switches: [],
      warnings: [],
      probe,
    };
  }

  return {
    platform,
    env: {},
    switches: [],
    warnings: [],
    probe: undefined,
  };
}

function buildPlatformGpuEnv(platform = process.platform, gpuInfo) {
  if (gpuInfo && typeof gpuInfo === 'object' && gpuInfo.env && typeof gpuInfo.env === 'object') {
    return { ...gpuInfo.env };
  }
  if (platform === 'win32') return { ...WIN32_GPU_ENV };
  if (platform === 'linux') return linuxPrimeEnv(gpuInfo);
  return {};
}

module.exports = {
  PLATFORM_GPU_ENV_KEYS,
  resolvePlatformGpu,
  buildPlatformGpuEnv,
};

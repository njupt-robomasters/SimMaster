'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const MESA_DRIVERS = new Map([
  ['i915', '8086'], ['xe', '8086'], ['radeon', '1002'], ['amdgpu', '1002'], ['nouveau', '10de'],
]);

const LINUX_GPU_REEXEC_ENV = 'SIMMASTER_LINUX_GPU_REEXEC';

/** Use PCI addresses, never the order of cardN or a previous Chromium enumeration. */
function readDrmCards(drmRoot, devRoot) {
  if (!fs.existsSync(drmRoot)) return [];
  const cards = [];
  for (const entry of fs.readdirSync(drmRoot)) {
    if (!/^card\d+$/.test(entry)) continue;
    try {
      const device = path.join(drmRoot, entry, 'device');
      const ueventPath = path.join(device, 'uevent');
      if (!fs.existsSync(ueventPath)) continue;
      const pci = Object.fromEntries(
        fs.readFileSync(ueventPath, 'utf8')
          .trim()
          .split('\n')
          .map((line) => {
            const eq = line.indexOf('=');
            return eq === -1 ? [line, ''] : [line.slice(0, eq), line.slice(eq + 1)];
          }),
      );
      if (!pci.PCI_ID || !/^0?3[0-9a-f]{4}$/i.test(pci.PCI_CLASS || '')) continue;
      const slot = pci.PCI_SLOT_NAME?.toLowerCase();
      if (!/^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$/.test(slot)) continue;
      const renderNode = fs.readdirSync(path.join(device, 'drm')).find(name => /^renderD\d+$/.test(name));
      if (!renderNode) continue;
      let accessible = true;
      try {
        fs.accessSync(path.join(devRoot, renderNode), fs.constants.R_OK | fs.constants.W_OK);
      } catch {
        accessible = false;
      }
      const bootFlag = path.join(device, 'boot_vga');
      const boot = fs.existsSync(bootFlag) ? fs.readFileSync(bootFlag, 'utf8').trim() : '';
      cards.push({
        vendor: pci.PCI_ID.split(':')[0].toLowerCase(),
        driver: pci.DRIVER,
        primary: boot === '1',
        pci: 'pci-' + slot.replace(/[:.]/g, '_'),
        accessible,
      });
    } catch {
      // Isolate broken, virtual, or restricted DRM devices so healthy GPUs still enumerate.
    }
  }
  return cards;
}

/**
 * AMD and Intel sell both integrated and discrete devices. Only use a Mesa selector
 * if the OS marks this exact non-default PCI address as discrete. Consume no other
 * environment variables from D-Bus and don't start services during application boot.
 */
function mesaDiscreteGpu(pci, run) {
  const name = 'net.hadess.SwitcherooControl';
  const result = run('/usr/bin/busctl', [
    '--system', '--json=short', '--auto-start=no', '--allow-interactive-authorization=no', '--timeout=250ms',
    'get-property', name, '/net/hadess/SwitcherooControl', name, 'GPUs',
  ], { encoding: 'utf8', timeout: 350, killSignal: 'SIGKILL', maxBuffer: 32768 });
  if (result.status !== 0) return false;
  const { data, type } = JSON.parse(result.stdout);
  if (type !== 'aa{sv}' || !Array.isArray(data)) return false;
  return data.some(gpu => {
    const env = gpu.Environment?.data;
    return gpu.Default?.data === false && gpu.Discrete?.data === true && Array.isArray(env) &&
      env.some((key, i) => i % 2 === 0 && key === 'DRI_PRIME' && env[i + 1] === pci);
  });
}

function detectLinuxGpu({
  drmRoot = '/sys/class/drm', devRoot = '/dev/dri', env = process.env, run = spawnSync,
  ozone = '', ozoneHint = '', gl = '', angle = '',
} = {}) {
  const backend = ozone || ozoneHint;
  const hasWayland = Boolean(env.WAYLAND_DISPLAY || env.XDG_SESSION_TYPE === 'wayland');
  const hasX11 = Boolean(env.DISPLAY);
  const session = hasWayland ? 'wayland' : hasX11 ? 'x11' : 'unknown';
  // Electron 35 defaults to X11/XWayland when DISPLAY is set unless native Wayland is explicitly
  // requested via --ozone-platform=wayland or --ozone-platform-hint=wayland|auto.
  const ozoneBackend = ozone
    ? ozone
    : ozoneHint === 'wayland' || (ozoneHint === 'auto' && hasWayland)
      ? 'wayland'
      : ozoneHint === 'x11' || hasX11
        ? 'x11'
        : hasWayland
          ? 'wayland'
          : 'unknown';
  const useGlx = ozoneBackend === 'x11' && (!gl || gl === 'desktop' || gl === 'angle') && (!angle || angle === 'gl');
  if ((backend && !['auto', 'x11', 'wayland'].includes(backend)) ||
      /swiftshader|disabled|mock/.test(gl + ' ' + angle)) {
    return { session, ozoneBackend, useGlx: false };
  }
  try {
    const cards = readDrmCards(drmRoot, devRoot);
    const primary = cards.find(c => c.primary);
    const target = cards.find(c => !c.primary);
    const info = { cards, session, ozoneBackend, useGlx };
    if (session === 'unknown') return info;
    if (cards.length !== 2 || !primary || !target || !primary.accessible || !target.accessible ||
        primary.pci === target.pci ||
        primary.vendor === '10de' || MESA_DRIVERS.get(primary.driver) !== primary.vendor) return info;
    if (target.vendor === '10de' && target.driver === 'nvidia') {
      return { ...info, nvidiaOffload: true };
    }
    if (MESA_DRIVERS.get(target.driver) === target.vendor &&
        (target.driver === 'nouveau' || mesaDiscreteGpu(target.pci, run))) {
      return { ...info, mesaPci: target.pci };
    }
    return info;
  } catch (err) {
    return { session, ozoneBackend, error: err.message };
  }
}

function linuxPrimeEnv(probe) {
  if (probe?.nvidiaOffload) {
    return {
      __NV_PRIME_RENDER_OFFLOAD: '1',
      ...(probe.useGlx ? { __GLX_VENDOR_LIBRARY_NAME: 'nvidia' } : {}),
    };
  }
  return probe?.mesaPci ? { DRI_PRIME: probe.mesaPci } : {};
}

/**
 * On Linux, Chromium forks its unsandboxed Zygote (which spawns the GPU process) before
 * main.cjs runs, so in-process process.env mutations cannot reach the GPU process.
 * Returns true when desired PRIME env vars are not yet present in the inherited startup
 * environment and we have not already re-executed once.
 */
function needsLinuxGpuReexec(currentEnv, desiredGpuEnv, managedKeys) {
  if (!currentEnv || !desiredGpuEnv || currentEnv[LINUX_GPU_REEXEC_ENV] === '1') return false;
  if (Object.keys(desiredGpuEnv).length === 0) return false;
  for (const key of managedKeys) {
    const expected = Object.prototype.hasOwnProperty.call(desiredGpuEnv, key)
      ? desiredGpuEnv[key] : undefined;
    if (currentEnv[key] !== expected) return true;
  }
  return false;
}

/**
 * Electron's app.relaunch() on Linux uses Chromium's relauncher, which launches the new
 * process with PR_SET_NO_NEW_PRIVS=1. That flag is irreversible and inherited by
 * SimMaster.Engine, preventing setuid helpers like /usr/bin/pkexec from mounting USB/IP
 * peripherals ("pkexec must be setuid root"). Spawn directly via Node instead.
 */
function relaunchLinuxProcess({
  execPath = process.execPath,
  args = [],
  env = process.env,
  spawnImpl = spawn,
  stderrFd = null,
  onSpawn = null,
  onError = null,
} = {}) {
  const stdio = stderrFd !== null && stderrFd !== undefined
    ? ['ignore', 'ignore', stderrFd]
    : 'ignore';
  const child = spawnImpl(execPath, args, { env, detached: true, stdio });
  const unrefChild = () => {
    if (child && typeof child.unref === 'function') child.unref();
  };
  let settled = false;
  if (child && typeof child.on === 'function') {
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      if (typeof onError === 'function') onError(err);
    });
  }
  if (typeof onSpawn === 'function' && child && typeof child.once === 'function') {
    child.once('spawn', () => {
      if (settled) return;
      settled = true;
      unrefChild();
      onSpawn(child);
    });
  } else {
    unrefChild();
  }
  return child;
}

module.exports = {
  LINUX_GPU_REEXEC_ENV,
  detectLinuxGpu,
  linuxPrimeEnv,
  needsLinuxGpuReexec,
  relaunchLinuxProcess,
};

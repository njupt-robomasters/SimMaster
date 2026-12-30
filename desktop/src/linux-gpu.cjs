'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const MESA_DRIVERS = new Map([
  ['i915', '8086'], ['xe', '8086'], ['radeon', '1002'], ['amdgpu', '1002'], ['nouveau', '10de'],
]);

/** Use PCI addresses, never the order of cardN or a previous Chromium enumeration. */
function readDrmCards(drmRoot, devRoot) {
  const cards = [];
  for (const entry of fs.readdirSync(drmRoot)) {
    if (!/^card\d+$/.test(entry)) continue;
    const device = path.join(drmRoot, entry, 'device');
    if (!fs.existsSync(path.join(device, 'uevent'))) continue;
    const pci = Object.fromEntries(
      fs.readFileSync(path.join(device, 'uevent'), 'utf8').trim().split('\n').map(line => line.split('=')),
    );
    if (!pci.PCI_ID || !/^0?3[0-9a-f]{4}$/i.test(pci.PCI_CLASS || '')) continue;
    const slot = pci.PCI_SLOT_NAME?.toLowerCase();
    if (!/^[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]$/.test(slot)) continue;
    const renderNode = fs.readdirSync(path.join(device, 'drm')).find(name => /^renderD\d+$/.test(name));
    if (!renderNode) continue;
    fs.accessSync(path.join(devRoot, renderNode), fs.constants.R_OK | fs.constants.W_OK);
    const bootFlag = path.join(device, 'boot_vga');
    const boot = fs.existsSync(bootFlag) ? fs.readFileSync(bootFlag, 'utf8').trim() : '';
    cards.push({
      vendor: pci.PCI_ID.split(':')[0].toLowerCase(),
      driver: pci.DRIVER,
      primary: boot === '1',
      pci: 'pci-' + slot.replace(/[:.]/g, '_'),
    });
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
  const session = env.WAYLAND_DISPLAY || env.XDG_SESSION_TYPE === 'wayland' || backend === 'wayland'
    ? 'wayland' : env.DISPLAY ? 'x11' : 'unknown';
  const useGlx = session === 'x11' && (!gl || gl === 'desktop' || gl === 'angle') && (!angle || angle === 'gl');
  if ((backend && !['auto', 'x11', 'wayland'].includes(backend)) ||
      /swiftshader|disabled|mock/.test(gl + ' ' + angle)) {
    return { session, useGlx: false };
  }
  try {
    const cards = readDrmCards(drmRoot, devRoot);
    const primary = cards.find(c => c.primary);
    const target = cards.find(c => !c.primary);
    const info = { cards, session, useGlx };
    if (session === 'unknown' || cards.length !== 2 || !primary || !target || primary.pci === target.pci ||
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
    return { session, error: err.message };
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

module.exports = { detectLinuxGpu, linuxPrimeEnv };

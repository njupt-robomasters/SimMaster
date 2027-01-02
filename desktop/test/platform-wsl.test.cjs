'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  MANAGED_GPU_ENV_KEYS,
  buildGpuEnv,
  applyGpuEnv,
  engineEnvironment,
} = require('../src/config.cjs');
const {
  LINUX_GPU_REEXEC_ENV,
  needsLinuxGpuReexec,
} = require('../src/linux-gpu.cjs');
const {
  PLATFORM_GPU_ENV_KEYS,
  resolvePlatformGpu,
} = require('../src/platform/index.cjs');
const {
  WSL_GPU_ENV_KEYS,
  readWslDxCoreAdapters,
  detectWslGpu,
} = require('../src/platform/wsl/gpu.cjs');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'simmaster-wsl-gpu '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function wslFixture(t) {
  const root = tempDir(t);
  const drmRoot = path.join(root, 'sys', 'class', 'drm');
  const devRoot = path.join(root, 'dev', 'dri');
  const dxgPath = path.join(root, 'dev', 'dxg');
  fs.mkdirSync(drmRoot, { recursive: true });
  fs.mkdirSync(devRoot, { recursive: true });

  function enableDxg() {
    fs.writeFileSync(dxgPath, '');
  }

  function addDrmCard(index, vendor, driver, slot, primary) {
    const device = path.join(drmRoot, 'card' + index, 'device');
    const node = 'renderD' + (128 + index);
    fs.mkdirSync(path.join(device, 'drm', node), { recursive: true });
    fs.writeFileSync(path.join(devRoot, node), '');
    const values = [
      'DRIVER=' + driver,
      'PCI_CLASS=' + (primary ? '30000' : '30200'),
      'PCI_ID=' + vendor + ':1234',
      'PCI_SLOT_NAME=' + slot,
    ];
    fs.writeFileSync(path.join(device, 'uevent'), values.join('\n'));
    if (primary !== null) fs.writeFileSync(path.join(device, 'boot_vga'), primary ? '1\n' : '0\n');
  }

  function resolve(options = {}) {
    return resolvePlatformGpu({
      platform: 'linux',
      drmRoot,
      devRoot,
      env: { DISPLAY: ':0' },
      run: () => ({ status: 1 }),
      ...options,
    });
  }

  return { drmRoot, devRoot, dxgPath, enableDxg, addDrmCard, resolve };
}

const WSL_SINGLE = () => [{ description: 'NVIDIA GeForce RTX 4060 Ti', hardware: true, integrated: false, dedicatedMemoryBytes: 8e9 }];
const WSL_IGPU = () => [{ description: 'AMD Radeon(TM) Graphics', hardware: true, integrated: true, dedicatedMemoryBytes: 512e6 }];
const WSL_WARP = { description: 'Microsoft Basic Render Driver', hardware: false, integrated: true, dedicatedMemoryBytes: 0 };
const WSL_HYBRID = () => [...WSL_IGPU(), ...WSL_SINGLE()];

test('WSL GPU env keys are registered in PLATFORM_GPU_ENV_KEYS and MANAGED_GPU_ENV_KEYS', () => {
  assert.deepEqual(WSL_GPU_ENV_KEYS, ['MESA_D3D12_DEFAULT_ADAPTER_NAME', 'GALLIUM_THREAD']);
  for (const key of WSL_GPU_ENV_KEYS) {
    assert.ok(PLATFORM_GPU_ENV_KEYS.includes(key), `PLATFORM_GPU_ENV_KEYS should include ${key}`);
    assert.ok(MANAGED_GPU_ENV_KEYS.includes(key), `MANAGED_GPU_ENV_KEYS should include ${key}`);
  }
});

test('detectWslGpu returns null when /dev/dxg is missing, session is unknown, or software/headless is active', t => {
  const f = wslFixture(t);
  assert.equal(detectWslGpu({ dxgPath: f.dxgPath, env: { DISPLAY: ':0' }, session: 'x11', ozoneBackend: 'x11', readAdapters: WSL_HYBRID }), null);

  f.enableDxg();
  assert.equal(detectWslGpu({ dxgPath: f.dxgPath, env: {}, session: 'unknown', ozoneBackend: 'unknown', readAdapters: WSL_HYBRID }), null);
  assert.equal(detectWslGpu({ dxgPath: f.dxgPath, env: {}, readAdapters: WSL_HYBRID }), null);
  assert.equal(detectWslGpu({ dxgPath: f.dxgPath, env: { DISPLAY: ':0' }, session: 'x11', ozoneBackend: 'headless', readAdapters: WSL_HYBRID }), null);
  assert.equal(detectWslGpu({ dxgPath: f.dxgPath, env: { DISPLAY: ':0' }, session: 'x11', ozoneBackend: 'x11', gl: 'swiftshader', readAdapters: WSL_HYBRID }), null);
  assert.equal(detectWslGpu({ dxgPath: f.dxgPath, env: { DISPLAY: ':0' }, session: 'x11', ozoneBackend: 'x11', gl: 'angle', angle: 'swiftshader-webgl', readAdapters: WSL_HYBRID }), null);

  const failed = detectWslGpu({
    dxgPath: f.dxgPath,
    env: { DISPLAY: ':0' },
    session: 'x11',
    ozoneBackend: 'x11',
    readAdapters: () => { throw new Error('dxcore exploded'); },
  });
  assert.equal(failed.platform, 'wsl');
  assert.deepEqual(failed.env, {});
  assert.deepEqual(failed.switches, []);
  assert.deepEqual(failed.warnings, []);
  assert.equal(failed.probe.error, 'dxcore exploded');
});

test('WSLg DXCore selects highest-VRAM discrete adapter on hybrid hosts and sets GALLIUM_THREAD=0', t => {
  const f = wslFixture(t);
  f.enableDxg();
  const expectedHybrid = { MESA_D3D12_DEFAULT_ADAPTER_NAME: 'NVIDIA GeForce RTX 4060 Ti', GALLIUM_THREAD: '0' };

  for (const options of [
    { readWslAdapters: WSL_HYBRID },
    { env: { WAYLAND_DISPLAY: 'wayland-0' }, readWslAdapters: WSL_HYBRID },
    { env: { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' }, graphicsFlags: { ozoneHint: 'wayland' }, readWslAdapters: WSL_HYBRID },
    { env: { DISPLAY: ':0' }, graphicsFlags: { gl: 'egl' }, readWslAdapters: WSL_HYBRID },
  ]) {
    const resolved = f.resolve(options);
    assert.equal(resolved.platform, 'wsl');
    assert.deepEqual(resolved.env, expectedHybrid);
    assert.deepEqual(buildGpuEnv('linux', resolved), expectedHybrid);
    assert.deepEqual(resolved.warnings, []);
    assert.equal(resolved.probe.wslD3d12, true);
    assert.equal(resolved.probe.wslAdapter, 'NVIDIA GeForce RTX 4060 Ti');
    assert.equal(resolved.probe.wslGalliumThread, '0');
  }

  const multiDiscrete = () => [
    { description: 'Intel(R) UHD Graphics', hardware: true, integrated: true, dedicatedMemoryBytes: 128e6 },
    { description: 'Intel(R) Arc(TM) A380', hardware: true, integrated: false, dedicatedMemoryBytes: 6e9 },
    { description: 'AMD Radeon RX 7900 XTX', hardware: true, integrated: false, dedicatedMemoryBytes: 24e9 },
  ];
  assert.deepEqual(
    f.resolve({ readWslAdapters: multiDiscrete }).env,
    { MESA_D3D12_DEFAULT_ADAPTER_NAME: 'AMD Radeon RX 7900 XTX', GALLIUM_THREAD: '0' },
  );

  // Dual-dGPU workstation without an iGPU also selects highest-VRAM discrete adapter.
  const dualDiscreteNoIgpu = () => [
    { description: 'NVIDIA GeForce RTX 3060', hardware: true, integrated: false, dedicatedMemoryBytes: 12e9 },
    { description: 'NVIDIA GeForce RTX 4090', hardware: true, integrated: false, dedicatedMemoryBytes: 24e9 },
  ];
  assert.deepEqual(
    f.resolve({ readWslAdapters: dualDiscreteNoIgpu }).env,
    { MESA_D3D12_DEFAULT_ADAPTER_NAME: 'NVIDIA GeForce RTX 4090', GALLIUM_THREAD: '0' },
  );

  for (const options of [
    { readWslAdapters: WSL_IGPU },
    { readWslAdapters: WSL_SINGLE },
    { readWslAdapters: () => [...WSL_SINGLE(), WSL_WARP] },
  ]) {
    assert.deepEqual(f.resolve(options).env, { GALLIUM_THREAD: '0' });
  }
  assert.deepEqual(
    f.resolve({ env: { DISPLAY: ':0', GALLIUM_THREAD: '1' }, readWslAdapters: WSL_SINGLE }).env,
    { GALLIUM_THREAD: '1' },
  );

  for (const options of [
    { env: {}, readWslAdapters: WSL_HYBRID },
    { graphicsFlags: { ozone: 'headless' }, readWslAdapters: WSL_HYBRID },
    { graphicsFlags: { gl: 'swiftshader' }, readWslAdapters: WSL_HYBRID },
    { readWslAdapters: () => [WSL_WARP] },
    { readWslAdapters: () => [] },
  ]) {
    assert.deepEqual(f.resolve(options).env, {});
  }
});

test('WSLg validates MESA_D3D12_DEFAULT_ADAPTER_NAME overrides and produces warnings on mismatch', t => {
  const f = wslFixture(t);
  f.enableDxg();
  const expectedHybrid = { MESA_D3D12_DEFAULT_ADAPTER_NAME: 'NVIDIA GeForce RTX 4060 Ti', GALLIUM_THREAD: '0' };

  // Valid substring normalizes to canonical adapter description (preferring highest VRAM on multi-match).
  const userEnv = { DISPLAY: ':0', MESA_D3D12_DEFAULT_ADAPTER_NAME: 'nvidia', GALLIUM_THREAD: '1' };
  const userResolved = f.resolve({ env: userEnv, readWslAdapters: WSL_HYBRID });
  assert.equal(userResolved.probe.wslIgnoredAdapter, undefined);
  assert.deepEqual(userResolved.warnings, []);
  const userDesired = buildGpuEnv('linux', userResolved);
  assert.deepEqual(userDesired, { MESA_D3D12_DEFAULT_ADAPTER_NAME: 'NVIDIA GeForce RTX 4060 Ti', GALLIUM_THREAD: '1' });
  assert.equal(needsLinuxGpuReexec(userEnv, userDesired, MANAGED_GPU_ENV_KEYS), true);
  assert.equal(needsLinuxGpuReexec({ ...userEnv, MESA_D3D12_DEFAULT_ADAPTER_NAME: 'NVIDIA GeForce RTX 4060 Ti' }, userDesired, MANAGED_GPU_ENV_KEYS), false);

  const staleEnv = { DISPLAY: ':0', MESA_D3D12_DEFAULT_ADAPTER_NAME: 'NonExistentGPU' };
  const staleHybrid = f.resolve({ env: staleEnv, readWslAdapters: WSL_HYBRID });
  assert.equal(staleHybrid.probe.wslIgnoredAdapter, 'NonExistentGPU');
  assert.equal(staleHybrid.warnings.length, 1);
  assert.match(staleHybrid.warnings[0], /MESA_D3D12_DEFAULT_ADAPTER_NAME="NonExistentGPU"/);
  assert.match(staleHybrid.warnings[0], /NVIDIA GeForce RTX 4060 Ti/);
  assert.match(staleHybrid.warnings[0], /falling back to "NVIDIA GeForce RTX 4060 Ti"/);
  assert.deepEqual(staleHybrid.env, expectedHybrid);
  assert.equal(needsLinuxGpuReexec(staleEnv, staleHybrid.env, MANAGED_GPU_ENV_KEYS), true);
  assert.equal(needsLinuxGpuReexec({ ...staleEnv, [LINUX_GPU_REEXEC_ENV]: '1' }, staleHybrid.env, MANAGED_GPU_ENV_KEYS), false);

  const staleSingle = f.resolve({ env: staleEnv, readWslAdapters: WSL_SINGLE });
  assert.equal(staleSingle.probe.wslIgnoredAdapter, 'NonExistentGPU');
  assert.equal(staleSingle.warnings.length, 1);
  assert.match(staleSingle.warnings[0], /falling back to system default adapter/);
  assert.deepEqual(staleSingle.env, { GALLIUM_THREAD: '0' });

  assert.equal(f.resolve({ env: userEnv, readWslAdapters: WSL_SINGLE }).probe.wslIgnoredAdapter, undefined);
  assert.equal(f.resolve({ readWslAdapters: WSL_SINGLE }).probe.wslIgnoredAdapter, undefined);
});

test('WSLg enables ANGLE gl-egl and disable-gpu-compositing switches only on X11 with hardware adapters and no conflicting flags', t => {
  const f = wslFixture(t);
  f.enableDxg();
  const full = [['use-gl', 'angle'], ['use-angle', 'gl-egl'], ['disable-gpu-compositing']];

  assert.deepEqual(f.resolve({ readWslAdapters: WSL_HYBRID }).switches, full);
  assert.deepEqual(f.resolve({ readWslAdapters: WSL_SINGLE }).switches, full);
  assert.deepEqual(
    f.resolve({ readWslAdapters: WSL_HYBRID, graphicsFlags: { gl: 'angle' } }).switches,
    [['use-angle', 'gl-egl'], ['disable-gpu-compositing']],
  );

  for (const opts of [
    { env: { WAYLAND_DISPLAY: 'wayland-0' }, readWslAdapters: WSL_HYBRID },
    { env: { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' }, graphicsFlags: { ozoneHint: 'wayland' }, readWslAdapters: WSL_HYBRID },
    { graphicsFlags: { ozone: 'wayland' }, readWslAdapters: WSL_HYBRID },
    { graphicsFlags: { ozone: 'headless' }, readWslAdapters: WSL_HYBRID },
    { graphicsFlags: { gl: 'swiftshader' }, readWslAdapters: WSL_HYBRID },
    { graphicsFlags: { gl: 'angle', angle: 'swiftshader-webgl' }, readWslAdapters: WSL_HYBRID },
    { graphicsFlags: { angle: 'gl' }, readWslAdapters: WSL_HYBRID },
    { graphicsFlags: { gl: 'egl' }, readWslAdapters: WSL_HYBRID },
    { readWslAdapters: () => [] },
  ]) {
    assert.deepEqual(f.resolve(opts).switches, []);
  }
});

test('resolvePlatformGpu isolates WSL from native Linux DRM and non-Linux platforms', t => {
  const f = wslFixture(t);
  const noDxg = f.resolve({ readWslAdapters: WSL_HYBRID });
  assert.equal(noDxg.platform, 'linux');
  assert.deepEqual(noDxg.env, {});
  assert.deepEqual(noDxg.switches, []);
  assert.deepEqual(noDxg.warnings, []);

  f.enableDxg();
  f.addDrmCard(0, '8086', 'i915', '0000:00:02.0', true);
  const nativeLinux = f.resolve({ readWslAdapters: WSL_HYBRID });
  assert.equal(nativeLinux.platform, 'linux');
  assert.deepEqual(nativeLinux.env, {});
  assert.deepEqual(nativeLinux.switches, []);
  assert.equal(nativeLinux.probe.wslD3d12, undefined);

  const win = resolvePlatformGpu({ platform: 'win32' });
  assert.equal(win.platform, 'win32');
  assert.deepEqual(win.env, { SHIM_MCCOMPAT: '0x800000001', DXGI_GPU_PREFERENCE: 'high-performance' });
  assert.deepEqual(win.switches, []);
  assert.deepEqual(win.warnings, []);

  const mac = resolvePlatformGpu({ platform: 'darwin' });
  assert.equal(mac.platform, 'darwin');
  assert.deepEqual(mac.env, {});
  assert.deepEqual(mac.switches, []);
  assert.deepEqual(mac.warnings, []);
});

test('engineEnvironment strips WSL GPU env overrides while preserving unrelated keys', t => {
  const f = wslFixture(t);
  f.enableDxg();
  const resolved = f.resolve({ readWslAdapters: WSL_HYBRID });
  const childEnv = { ...process.env, MARKER: 'wsl', [LINUX_GPU_REEXEC_ENV]: '1' };
  applyGpuEnv(childEnv, 'linux', resolved);
  assert.equal(childEnv.MESA_D3D12_DEFAULT_ADAPTER_NAME, 'NVIDIA GeForce RTX 4060 Ti');
  assert.equal(childEnv.GALLIUM_THREAD, '0');

  const engineEnv = engineEnvironment(childEnv);
  assert.equal(engineEnv.MARKER, 'wsl');
  assert.equal(engineEnv.MESA_D3D12_DEFAULT_ADAPTER_NAME, undefined);
  assert.equal(engineEnv.GALLIUM_THREAD, undefined);
  assert.equal(engineEnv[LINUX_GPU_REEXEC_ENV], undefined);
});

test('WSLg live DXCore probe enumerates hardware adapters cleanly when /dev/dxg is present', () => {
  if (process.platform !== 'linux' || !fs.existsSync('/dev/dxg') || !fs.existsSync('/usr/lib/wsl/lib/libdxcore.so')) return;
  try { fs.accessSync('/dev/dxg', fs.constants.R_OK | fs.constants.W_OK); } catch { return; }
  const first = readWslDxCoreAdapters();
  const second = readWslDxCoreAdapters();
  assert.ok(Array.isArray(first) && first.length > 0, 'expected at least one DXCore adapter on WSL2');
  assert.deepEqual(second, first, 'repeated DXCore probes must be deterministic and safe');
  assert.ok(first.some(a => a.hardware && typeof a.description === 'string' && a.description.length > 0));
});

'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const {
  MANAGED_GPU_ENV_KEYS, buildGpuEnv, applyGpuEnv, engineEnvironment,
  loadDesktopConfig, saveDesktopConfig,
} = require('../src/config.cjs');
const { createGpuHealth } = require('../src/gpu-health.cjs');
const {
  LINUX_GPU_REEXEC_ENV, detectLinuxGpu, needsLinuxGpuReexec, relaunchLinuxProcess,
} = require('../src/linux-gpu.cjs');
const { createDesktopLogger } = require('../src/logger.cjs');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'simmaster-gpu '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function linux(t) {
  const root = tempDir(t);
  const drmRoot = path.join(root, 'sys', 'class', 'drm');
  const devRoot = path.join(root, 'dev', 'dri');
  fs.mkdirSync(drmRoot, { recursive: true });
  fs.mkdirSync(devRoot, { recursive: true });
  function card(index, vendor, driver, slot, primary, accessible = true) {
    const device = path.join(drmRoot, 'card' + index, 'device');
    const node = 'renderD' + (128 + index);
    fs.mkdirSync(path.join(device, 'drm', node), { recursive: true });
    if (accessible) fs.writeFileSync(path.join(devRoot, node), '');
    const values = [
      'DRIVER=' + driver, 'PCI_CLASS=' + (primary ? '30000' : '30200'),
      'PCI_ID=' + vendor + ':1234', 'PCI_SLOT_NAME=' + slot,
    ];
    fs.writeFileSync(path.join(device, 'uevent'), values.join('\n'));
    if (primary !== null) fs.writeFileSync(path.join(device, 'boot_vga'), primary ? '1\n' : '0\n');
  }
  function brokenCard(index) {
    const device = path.join(drmRoot, 'card' + index, 'device');
    fs.mkdirSync(device, { recursive: true });
    // Valid PCI GPU uevent but missing device/drm directory (e.g. simpledrm/virtual placeholder)
    fs.writeFileSync(path.join(device, 'uevent'), [
      'DRIVER=simpledrm', 'PCI_CLASS=30000', 'PCI_ID=1234:5678', 'PCI_SLOT_NAME=0000:05:00.0',
    ].join('\n'));
  }
  function probe(options = {}) {
    return detectLinuxGpu({
      drmRoot, devRoot, env: { DISPLAY: ':0' }, run: () => ({ status: 1 }), ...options,
    });
  }
  function configured(options) {
    return buildGpuEnv('linux', probe(options));
  }
  return { card, brokenCard, probe, configured };
}

test('legacy power hints and Chromium adapter IDs do not override the high-performance policy', t => {
  const dir = tempDir(t);
  saveDesktopConfig(dir, {
    gpuPreference: 'low-power', selectedAdapterId: '10de:1234:1',
    cachedGpuAdapters: [{ id: '10de:1234:1', kind: 'discrete' }],
  });
  const config = loadDesktopConfig(dir);
  assert.equal('gpuPreference' in config, false);
  assert.equal(buildGpuEnv('win32').DXGI_GPU_PREFERENCE, 'high-performance');
  assert.equal('selectedAdapterId' in config, false);
  assert.equal('cachedGpuAdapters' in config, false);
  assert.deepEqual(buildGpuEnv('linux'), {});
});

for (const [vendor, driver] of [['8086', 'i915'], ['1002', 'amdgpu'], ['10DE', 'nvidia'], ['1af4', 'virtio-pci']]) {
  test(driver + ' by itself never injects PRIME', t => {
    const f = linux(t);
    assert.deepEqual(f.configured(), {});
    f.card(3, vendor, driver, '0000:03:00.0', true);
    assert.deepEqual(f.configured(), {});
  });
}

test('only a confirmed NVIDIA hybrid applies offload, GLX variables apply on X11 and XWayland', t => {
  const f = linux(t);
  f.card(0, '10de', 'nvidia', '0000:07:00.0', null);
  f.card(2, '8086', 'i915', '0000:00:02.0', true);
  for (const options of [
    {},
    { env: { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' } },
    { env: { DISPLAY: ':1', WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland' } },
    { env: { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' }, ozoneHint: 'x11' },
    { env: { DISPLAY: ':0' }, ozoneHint: 'auto' },
  ]) {
    assert.deepEqual(f.configured(options), {
      __NV_PRIME_RENDER_OFFLOAD: '1', __GLX_VENDOR_LIBRARY_NAME: 'nvidia',
    });
  }
  for (const options of [
    { ozone: 'wayland' }, { ozoneHint: 'wayland' }, { gl: 'egl' }, { angle: 'vulkan' },
    { gl: 'egl-angle' },
    { env: { DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' }, ozoneHint: 'auto' },
    { env: { WAYLAND_DISPLAY: 'wayland-0' } },
    { env: { XDG_SESSION_TYPE: 'wayland' } },
  ]) {
    assert.deepEqual(f.configured(options), { __NV_PRIME_RENDER_OFFLOAD: '1' });
  }
  for (const options of [
    { env: {} }, { ozone: 'headless' }, { gl: 'swiftshader' }, { gl: 'disabled' },
    { gl: 'angle', angle: 'swiftshader-webgl' },
  ]) {
    assert.deepEqual(f.configured(options), {});
  }
  f.card(4, '10de', 'nvidia', '0000:09:00.0', false);
  assert.deepEqual(f.configured(), {});
});

test('needsLinuxGpuReexec detects missing PRIME env before Zygote fork and prevents re-exec loops', () => {
  const desired = { __NV_PRIME_RENDER_OFFLOAD: '1', __GLX_VENDOR_LIBRARY_NAME: 'nvidia' };
  assert.equal(needsLinuxGpuReexec({}, desired, MANAGED_GPU_ENV_KEYS), true);
  assert.equal(needsLinuxGpuReexec({ __NV_PRIME_RENDER_OFFLOAD: '1' }, desired, MANAGED_GPU_ENV_KEYS), true);
  assert.equal(needsLinuxGpuReexec({ ...desired, DRI_PRIME: '1' }, desired, MANAGED_GPU_ENV_KEYS), true);
  assert.equal(needsLinuxGpuReexec({ ...desired }, desired, MANAGED_GPU_ENV_KEYS), false);
  assert.equal(needsLinuxGpuReexec({ [LINUX_GPU_REEXEC_ENV]: '1' }, desired, MANAGED_GPU_ENV_KEYS), false);
  assert.equal(needsLinuxGpuReexec({ ...desired }, {}, MANAGED_GPU_ENV_KEYS), false);
  assert.equal(needsLinuxGpuReexec({}, {}, MANAGED_GPU_ENV_KEYS), false);
});

test('relaunchLinuxProcess spawns detached without Chromium app.relaunch and preserves args and NoNewPrivs=0', async t => {
  const calls = [];
  let unrefCount = 0;
  const fakeSpawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return { on() {}, unref() { unrefCount++; } };
  };
  const specialArgs = ['--config-dir', '/tmp/SimMaster 中文 (2)', '--flag="quoted"'];
  relaunchLinuxProcess({
    execPath: '/opt/SimMaster (2)/SimMaster',
    args: specialArgs,
    env: { __NV_PRIME_RENDER_OFFLOAD: '1' },
    spawnImpl: fakeSpawn,
  });
  assert.equal(unrefCount, 1);
  assert.equal(calls[0].cmd, '/opt/SimMaster (2)/SimMaster');
  assert.deepEqual(calls[0].args, specialArgs);
  assert.equal(calls[0].opts.detached, true);
  assert.equal(calls[0].opts.stdio, 'ignore');

  // Verify desktop/src/main.cjs never routes Linux relaunches through Electron's app.relaunch().
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.cjs'), 'utf8');
  assert.match(mainSrc, /relaunchLinuxProcess\(\{/);
  assert.doesNotMatch(mainSrc, /shouldReexecForLinuxGpu[\s\S]{0,400}app\.relaunch/);

  if (process.platform === 'linux') {
    const dir = tempDir(t);
    const out = path.join(dir, 'relaunch-result.json');
    const probeScript = [
      'const fs = require("node:fs");',
      'const status = fs.readFileSync("/proc/self/status", "utf8");',
      'const nnp = (status.match(/^NoNewPrivs:\\s*(\\d+)/m) || [])[1] || "";',
      'fs.writeFileSync(process.argv[1], JSON.stringify({ nnp, arg: process.argv[2], nv: process.env.__NV_PRIME_RENDER_OFFLOAD }));',
    ].join('');
    relaunchLinuxProcess({
      execPath: process.execPath,
      args: ['-e', probeScript, out, '中文 空格 (2)'],
      env: { ...process.env, __NV_PRIME_RENDER_OFFLOAD: '1' },
    });
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(out) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(fs.existsSync(out), 'relaunched Linux process should write probe output');
    assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), {
      nnp: '0',
      arg: '中文 空格 (2)',
      nv: '1',
    });
  }
});

for (const [name, vendor, driver, primary, accessible] of [
  ['unbound NVIDIA', '10de', 'vfio-pci', false, true],
  ['AMD without discrete proof', '1002', 'amdgpu', false, true],
  ['Intel without discrete proof', '8086', 'xe', false, true],
  ['multiple boot devices', '10de', 'nvidia', true, true],
  ['unavailable render node', '10de', 'nvidia', false, false],
  ['virtual display', '15ad', 'vmwgfx', false, true],
]) {
  test(name + ' leaves the system GPU selection untouched', t => {
    const f = linux(t);
    f.card(1, '8086', 'i915', '0000:00:02.0', true);
    f.card(2, vendor, driver, '0000:01:00.0', primary, accessible);
    assert.deepEqual(f.configured(), {});
  });
}

test('Mesa uses only the exact discrete PCI selector, without ordinal or GLX cross-vendor overrides', t => {
  const f = linux(t);
  f.card(5, '8086', 'i915', '0000:00:02.0', true);
  f.card(1, '1002', 'amdgpu', '0000:0A:02.1', false);
  const makeRun = (slot, discrete) => () => ({
    status: 0,
    stdout: JSON.stringify({ type: 'aa{sv}', data: [{
      Default: { type: 'b', data: false }, Discrete: { type: 'b', data: discrete },
      Environment: { type: 'as', data: ['DRI_PRIME', slot, '__GLX_VENDOR_LIBRARY_NAME', 'nvidia'] },
    }] }),
  });
  assert.deepEqual(f.configured({ run: makeRun('pci-0000_0a_02_1', true) }), { DRI_PRIME: 'pci-0000_0a_02_1' });
  assert.deepEqual(f.configured({ run: makeRun('pci-0000_0a_02_1', false) }), {});
  assert.deepEqual(f.configured({ run: makeRun('pci-0000_00_02_0', true) }), {});
  assert.deepEqual(f.configured({ run: () => ({ status: 0, stdout: 'invalid' }) }), {});
});

test('the engine child process never inherits desktop GPU overrides', t => {
  const f = linux(t);
  f.card(1, '1002', 'amdgpu', '0000:00:02.0', true);
  f.card(0, '10de', 'nvidia', '0000:01:00.0', false);
  const env = { ...process.env, MARKER: 'preserved', [LINUX_GPU_REEXEC_ENV]: '1' };
  applyGpuEnv(env, 'linux', f.probe());
  assert.equal(env.__NV_PRIME_RENDER_OFFLOAD, '1');
  const result = execFileSync(process.execPath, [
    '-e', 'console.log(JSON.stringify([process.env.MARKER, ...process.argv.slice(1).filter(k=>k in process.env)]))',
    ...MANAGED_GPU_ENV_KEYS, LINUX_GPU_REEXEC_ENV,
  ], { env: engineEnvironment(env), encoding: 'utf8' });
  assert.deepEqual(JSON.parse(result), ['preserved']);
  assert.equal(env.__GLX_VENDOR_LIBRARY_NAME, 'nvidia');
  applyGpuEnv(env, 'linux');
  assert.equal(env.__GLX_VENDOR_LIBRARY_NAME, undefined);
});

test('readDrmCards isolates broken virtual DRM entries so healthy hybrid GPUs still enable PRIME', t => {
  const f = linux(t);
  f.brokenCard(0);
  f.card(1, '8086', 'i915', '0000:00:02.0', true);
  f.card(2, '10de', 'nvidia', '0000:01:00.0', false);
  assert.deepEqual(f.configured(), {
    __NV_PRIME_RENDER_OFFLOAD: '1',
    __GLX_VENDOR_LIBRARY_NAME: 'nvidia',
  });
});

test('main.cjs guards stdout/stderr EPIPE, wires generic platform GPU switches/warnings, defers probes past lock, and handles headless & GUI re-exec', async t => {
  const mainPath = path.join(__dirname, '..', 'src', 'main.cjs');
  const mainSrc = fs.readFileSync(mainPath, 'utf8');
  const load = createRequire(mainPath);
  assert.match(mainSrc, /resolvePlatformGpu\(\{\s*platform:\s*process\.platform,\s*graphicsFlags\s*\}\)/);
  assert.match(mainSrc, /GPU startup[\s\S]{0,160}gpuSwitches/);
  assert.match(mainSrc, /removeSwitch\('remote-debugging-port'\)[\s\S]{0,240}disableHardwareAcceleration/);
  assert.match(mainSrc, /child\.exitCode === null && child\.signalCode === null/);

  const broken = () => Object.assign(new EventEmitter(), { write() { throw Object.assign(new Error('epipe'), { code: 'EPIPE' }); } });
  function bootMain({ extraArgs = [], hasSwitch = () => false, gpu, spawnImpl, lockGranted = true, onResolveGpu } = {}) {
    const dir = tempDir(t);
    const switches = new Map(), removed = [];
    const [stdout, stderr] = [broken(), broken()];
    let hwDisabled = 0, lockReleased = 0, lockRequests = 0, exitCode = null, quitCount = 0;
    const host = Object.assign(new EventEmitter(), {
      argv: ['SimMaster', ...extraArgs, '--config-dir', dir], env: { DISPLAY: ':0' }, platform: 'linux',
      execPath: path.join(dir, 'SimMaster'), stdout, stderr,
    });
    const app = Object.assign(new EventEmitter(), {
      isPackaged: false, getVersion: () => '0.1.0', setPath() {}, getPath: () => dir, setAppLogsPath() {},
      requestSingleInstanceLock: () => { lockRequests++; return lockGranted; },
      releaseSingleInstanceLock: () => { lockReleased++; },
      disableHardwareAcceleration: () => { hwDisabled++; },
      exit: code => { exitCode = code; },
      quit: () => { quitCount++; },
      isReady: () => false,
      whenReady: () => new Promise(() => {}),
      commandLine: { appendSwitch: (...a) => switches.set(a[0], a.length > 1 ? a[1] : null), removeSwitch: k => removed.push(k), getSwitchValue: () => '', hasSwitch },
    });
    vm.runInNewContext(mainSrc, {
      __dirname: path.dirname(mainPath), process: host, setTimeout, clearTimeout, setImmediate,
      require(id) {
        if (id === 'electron') return { app, BrowserWindow: class {}, ipcMain: new EventEmitter(), session: {}, shell: {} };
        if (id === 'node:child_process' && spawnImpl) return { ...load(id), spawn: spawnImpl };
        if (id === './linux-gpu.cjs' && spawnImpl) {
          const real = load(id);
          return {
            ...real,
            relaunchLinuxProcess: opts => real.relaunchLinuxProcess({ ...opts, spawnImpl }),
          };
        }
        if (id === './platform/index.cjs') return {
          ...load(id),
          resolvePlatformGpu: (...args) => { onResolveGpu?.(); return gpu; },
        };
        return load(id);
      },
    }, { filename: mainPath });
    return { dir, host, stdout, stderr, switches, removed, state: () => ({ hwDisabled, lockReleased, lockRequests, exitCode, quitCount }) };
  }

  // Secondary instance (no single-instance lock) must NOT run GPU probe or touch log files.
  let secondaryGpuProbes = 0;
  const secondary = bootMain({
    lockGranted: false,
    gpu: { platform: 'linux', env: {}, switches: [], warnings: [], probe: {} },
    onResolveGpu: () => { secondaryGpuProbes++; },
  });
  assert.equal(secondaryGpuProbes, 0);
  assert.equal(secondary.state().quitCount, 1);
  assert.equal(fs.existsSync(path.join(secondary.dir, 'logs', 'desktop.log')), false);

  const normal = bootMain({
    hasSwitch: k => k === 'no-zygote',
    gpu: {
      platform: 'linux', env: { __NV_PRIME_RENDER_OFFLOAD: '1' },
      switches: [['use-gl', 'angle'], ['use-angle', 'gl-egl'], ['disable-gpu-compositing']],
      warnings: ['Ignoring invalid GPU override; falling back to default adapter.'],
      probe: { session: 'x11', ozoneBackend: 'x11' },
    },
  });
  assert.equal(normal.switches.get('use-gl'), 'angle');
  assert.equal(normal.switches.get('use-angle'), 'gl-egl');
  assert.equal(normal.switches.get('disable-gpu-compositing'), null);
  assert.equal(normal.host.env.__NV_PRIME_RENDER_OFFLOAD, '1');
  normal.stdout.emit('error', Object.assign(new Error('epipe'), { code: 'EPIPE' }));
  normal.stderr.emit('error', Object.assign(new Error('destroyed'), { code: 'ERR_STREAM_DESTROYED' }));
  normal.host.emit('exit');
  assert.match(fs.readFileSync(path.join(normal.dir, 'logs', 'desktop.log'), 'utf8'), /WARN.*Ignoring invalid GPU override/);

  const spawnCalls = [];
  const fakeChild = Object.assign(new EventEmitter(), {
    exitCode: null, signalCode: null, killed: [], kill(sig) { this.killed.push(sig); },
  });
  const reexec = bootMain({
    extraArgs: ['--headless=new'],
    gpu: { platform: 'linux', env: { __NV_PRIME_RENDER_OFFLOAD: '1' }, switches: [['use-gl', 'angle']], warnings: [], probe: { session: 'x11' } },
    spawnImpl: (cmd, args, opts) => { spawnCalls.push({ cmd, args, opts }); return fakeChild; },
  });
  assert.equal(reexec.state().lockReleased, 1);
  assert.equal(reexec.state().hwDisabled, 1);
  assert.deepEqual(reexec.removed, ['remote-debugging-port', 'remote-debugging-pipe', 'remote-debugging-address']);
  assert.equal(reexec.switches.has('use-gl'), false);
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].opts.stdio, 'inherit');
  assert.equal(spawnCalls[0].opts.env[LINUX_GPU_REEXEC_ENV], '1');
  reexec.host.emit('SIGTERM');
  assert.deepEqual(fakeChild.killed, ['SIGTERM']);
  fakeChild.emit('exit', 0, null);
  assert.equal(reexec.state().exitCode, 0);

  // Non-headless re-exec waits for spawn before exit(0) and recovers in-process on spawn error
  const guiCalls = [];
  const guiChild = Object.assign(new EventEmitter(), { unref() { this.unreffed = true; } });
  const guiReexec = bootMain({
    gpu: { platform: 'linux', env: { __NV_PRIME_RENDER_OFFLOAD: '1' }, switches: [['use-gl', 'angle']], warnings: [], probe: { session: 'x11' } },
    spawnImpl: (cmd, args, opts) => { guiCalls.push({ cmd, args, opts }); return guiChild; },
  });
  assert.equal(guiReexec.state().exitCode, null, 'must wait for spawn confirmation before exiting');
  assert.equal(Array.isArray(guiCalls[0].opts.stdio), true, 'must redirect child stderr to log file instead of ignoring');
  guiChild.emit('spawn');
  assert.equal(guiChild.unreffed, true);
  assert.equal(guiReexec.state().exitCode, 0);

  const errChild = Object.assign(new EventEmitter(), { unref() {} });
  const guiError = bootMain({
    gpu: { platform: 'linux', env: { __NV_PRIME_RENDER_OFFLOAD: '1' }, switches: [['use-gl', 'angle']], warnings: [], probe: { session: 'x11' } },
    spawnImpl: () => errChild,
  });
  errChild.emit('error', new Error('ENOENT'));
  assert.equal(guiError.state().exitCode, null, 'must not exit 0 when re-exec spawn fails');
  assert.equal(guiError.state().lockRequests, 2, 'must re-acquire single-instance lock on fallback');
  assert.equal(guiError.switches.get('use-gl'), 'angle', 'fallback in-process boot must apply GPU switches');
});

function monitor(t) {
  const configDir = tempDir(t);
  const logger = createDesktopLogger({ logDir: configDir });
  const app = {
    isReady: () => true,
    getGPUInfo: async () => ({ auxAttributes: { glRenderer: 'ANGLE (llvmpipe)' } }),
    getGPUFeatureStatus: () => ({ webgl: 'unavailable_software', webgpu: 'disabled_off' }),
  };
  let reloads = 0;
  const read = () => loadDesktopConfig(configDir);
  const boot = () => createGpuHealth({
    configDir, config: read(), app,
    log: (level, message) => logger.append(level, message),
    reload: () => { reloads++; },
  });
  const log = () => {
    logger.flushSync();
    return fs.readFileSync(path.join(configDir, 'desktop.log'), 'utf8');
  };
  return { app, boot, log, read, reloads: () => reloads };
}

test('a hard exit between device init and first frame fails closed on next boot, a deliberate retry rearms', t => {
  const f = monitor(t);
  const first = f.boot();
  assert.equal(first.attempt('begin', 1), true);
  assert.equal(f.read().webGpuRecovery, 'interrupted');
  const next = f.boot();
  assert.equal(next.recovery(), 'interrupted');
  assert.equal(next.attempt('begin', 1), false);
  assert.equal(next.attempt('retry', 0), true);
  assert.equal(next.attempt('begin', 2), true);
  assert.equal(next.attempt('ready', 2), true);
  assert.equal(f.boot().recovery(), null);
});

test('overlapping probes, cancelled switches and clean navigation cannot leave a false marker', t => {
  const f = monitor(t);
  const health = f.boot();
  assert.equal(health.attempt('begin', -1), false);
  assert.equal(health.attempt('ready', 1), false);
  assert.equal(health.attempt('begin', 1), true);
  assert.equal(health.attempt('begin', 1), false);
  assert.equal(health.attempt('begin', 2), true);
  assert.equal(health.attempt('dispose', 1), true);
  assert.equal(f.read().webGpuRecovery, 'interrupted');
  assert.equal(health.attempt('ready', 2), true);
  assert.equal(f.read().webGpuRecovery, null);
  assert.equal(health.attempt('begin', 3), true);
  health.closeDocument();
  assert.equal(f.read().webGpuRecovery, null);
  assert.equal(health.attempt('dispose', 3), false);
});

for (const [event, type, recovery] of [
  ['child-process-gone', 'GPU', 'gpu-crash'], ['render-process-gone', 'Renderer', 'renderer-crash'],
]) {
  test(type + ' failure persists exact status and reloads once during a WebGPU probe or live session', async t => {
    for (const live of [false, true]) {
      const f = monitor(t);
      const health = f.boot();
      await health.snapshot('gpu-info-update');
      const details = { reason: 'crashed', exitCode: 139, ...(type === 'GPU' && { type }) };
      health.processGone(event, details, false);
      assert.equal(f.reloads(), 0);
      health.attempt('begin', 1);
      if (live) health.attempt('ready', 1);
      health.processGone('child-process-gone', { ...details, type: 'Utility' }, false);
      health.processGone(event, { ...details, reason: 'clean-exit', exitCode: 0 }, false);
      health.processGone(event, details, true);
      assert.equal(f.reloads(), 0);
      health.processGone(event, details, false);
      health.closeDocument();
      health.processGone(event, details, false);
      assert.equal(f.reloads(), 1);
      assert.equal(f.boot().recovery(), recovery);
      assert.equal(health.attempt('ready', 1), false);
      const output = f.log();
      assert.match(output, /"GL_RENDERER":"ANGLE \(llvmpipe\)","software":true/);
      assert.match(output, /"webgl":"unavailable_software"/);
      assert.match(output, /"exitCode":139/);
      assert.match(output, new RegExp('"type":"' + type + '"'));
      assert.match(output, /"reason":"crashed"/);
    }
  });
}

test('GPU diagnostics log status even when the driver rejects device information', async t => {
  const f = monitor(t);
  f.app.getGPUInfo = async () => { throw new Error('GPU disabled'); };
  await f.boot().snapshot('ready');
  assert.match(f.log(), /GPU disabled.*webgpu/);
});

test('GPU diagnostics retry complete probe after a transient failure instead of locking lastProbe', async t => {
  const f = monitor(t);
  const health = f.boot();
  let completeAttempts = 0;
  f.app.getGPUInfo = async (type) => {
    if (type === 'basic') return { gpuDevice: [{ active: true, vendorId: 4203, deviceId: 1 }] };
    completeAttempts += 1;
    if (completeAttempts === 1) throw new Error('transient GPU info failure');
    return {
      gpuDevice: [{ active: true, vendorId: 4203, deviceId: 1 }],
      auxAttributes: { glRenderer: 'Recovered Hardware Renderer' },
    };
  };
  await health.snapshot('ready');
  assert.match(f.log(), /transient GPU info failure/);
  // Unchanged basic probe must still retry complete info because attempt 1 failed!
  await health.snapshot('gpu-info-update');
  assert.equal(completeAttempts, 2);
  assert.match(f.log(), /"GL_RENDERER":"Recovered Hardware Renderer"/);
});

test('late GPU notifications do not trigger a new full probe until the device or features change', async t => {
  const f = monitor(t);
  const health = f.boot();
  const requests = [];
  const updates = [];
  let deviceId = 1;
  f.app.getGPUInfo = async type => {
    requests.push(type);
    const gpuDevice = [{ active: true, vendorId: 4203, deviceId }];
    if (type === 'basic') return { gpuDevice };
    // Electron can dispatch this notification after the complete query resolves.
    updates.push(() => health.snapshot('gpu-info-update'));
    return { gpuDevice, auxAttributes: { glRenderer: 'Adapter ' + deviceId } };
  };
  await health.snapshot('ready');
  await updates.shift()();
  assert.deepEqual(requests, ['basic', 'complete', 'basic']);
  assert.equal(updates.length, 0);
  assert.doesNotMatch(f.log(), /"GL_RENDERER":null/);

  deviceId++;
  await health.snapshot('gpu-info-update');
  await updates.shift()();
  assert.match(f.log(), /GPU gpu-info-update .*"GL_RENDERER":"Adapter 2"/);
  f.app.getGPUFeatureStatus = () => ({ webgpu: 'enabled' });
  await health.snapshot('gpu-info-update');
  await updates.shift()();
  assert.match(f.log(), /"webgpu":"enabled"/);
  assert.equal(requests.filter(type => type === 'complete').length, 3);
  assert.equal(updates.length, 0);

  health.processGone('child-process-gone', { type: 'GPU', reason: 'clean-exit' }, false);
  await health.snapshot('gpu-info-update');
  await updates.shift()();
  assert.equal(requests.filter(type => type === 'complete').length, 4);
  assert.equal(updates.length, 0);
});

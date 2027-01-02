/** Run the archive's actual binaries from a new location before publishing it. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { desktopLayout } from './desktop-layout.mjs';
import { extractZipArchive } from '../desktop/src/update-archive.cjs';
import { connectEngineWs, createEngineSession, fetchEngineHealth } from './lib/engine-client.mjs';
import { packageMethod } from './package-zip.mjs';

function invoke(file, args, options, expected = 0) {
  const result = spawnSync(file, args, { encoding: 'utf8', windowsHide: true, timeout: 15000,
    killSignal: 'SIGKILL', ...options });
  if (result.error) throw result.error;
  const output = result.stdout + result.stderr;
  if (result.status !== expected) throw new Error(path.basename(file) + ' exited ' +
    (result.status ?? result.signal) + ': ' + output.slice(-2000));
  return output;
}

export async function extractEngineArchive(archive, target) {
  const fh = await fs.open(archive, 'r');
  try {
    const bytes = Buffer.alloc(4);
    await fh.read(bytes);
    assert.equal(bytes.readUInt32LE(0), 0x04034b50, 'Invalid ZIP header');
  } finally {
    await fh.close();
  }
  await extractZipArchive(archive, target, {
    flattenSingleRoot: false,
    validateEntry(entry) {
      const name = entry.normalized;
      assert.equal(entry.rawName, name, 'Invalid package path');
      assert.equal(entry.compressionMethod, packageMethod(name, entry.isSymlink), 'Wrong compression: ' + name);
      assert.doesNotMatch(name, /(?:^|\/)(?:python(?:[0-9.]+)?(?:\.exe)?|.*\.py[co]?)$/i);
    },
  });
}

export function coldEnvironment(profile, scratch) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(?:SIMMASTER_|DYLD_|LD_|PATH$)/i.test(name)) delete env[name];
  }
  const system = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32') : '/usr/bin:/bin:/usr/sbin:/sbin';
  return { ...env, PATH: system, HOME: profile, USERPROFILE: profile, CFFIXED_USER_HOME: profile,
    APPDATA: profile, LOCALAPPDATA: profile,
    XDG_CONFIG_HOME: profile, XDG_CACHE_HOME: profile, XDG_DATA_HOME: profile,
    TMPDIR: scratch, TEMP: scratch, TMP: scratch };
}

async function verifyHandshake(base, health) {
  const { token } = await createEngineSession(base, { timeoutMs: 5000 });
  const socket = await connectEngineWs(base.replace('http:', 'ws:') + '/ws', token, { timeoutMs: 15000 });
  const signal = AbortSignal.timeout(15000);
  try {
    socket.send(JSON.stringify({ id: 'check', type: 'engine.hello', payload: {
      token, protocolVersion: health.protocolVersion, appVersion: health.engineVersion, clientId: 'package-test',
      clientKind: 'browser', clientLabel: 'Package test',
    } }));
    for (;;) {
      const [event] = await once(socket, 'message', { signal });
      if (typeof event.data !== 'string') continue;
      const { id, type, payload } = JSON.parse(event.data);
      if (id !== 'check') continue;
      assert.equal(type, 'engine.welcome');
      assert.equal(payload.hostMode, 'standalone');
      assert.equal(payload.enginePid, health.pid);
      assert.equal(payload.assetsLocal, false, 'A fresh Engine must not discover checkout assets');
      assert.equal(payload.assetsOverridden, false, 'A fresh Engine must not reuse an old view');
      assert.deepEqual(payload.capabilities.availableMcuBackends, ['qemu']);
      assert.equal(payload.capabilities.canUseOpenOcd, true);
      assert.equal(payload.capabilities.canUseNativeRender, true, 'Missing native render capability');
      assert.ok(payload.capabilities.availableRenderBackends.includes('render-shm'));
      break;
    }
  } finally {
    if (socket.readyState === WebSocket.OPEN) {
      const closed = once(socket, 'close', { signal: AbortSignal.timeout(5000) });
      socket.close(1000);
      await closed;
    } else socket.close();
  }
}

async function verifyHost(engine, options, extraArgs = []) {
  const { launchEngine } = await import('./engine-startup.mjs');
  assert.match(invoke(engine, ['doctor', '--help'], options), /SimMaster\.Engine doctor/);
  const preview = JSON.parse(invoke(engine, ['check', '--dry-run', '--json'], options));
  assert.equal(preview.ok, true);
  assert.equal(preview.dryRun, true);
  console.log('[package-engine] Built-in doctor help and offline preview passed.');
  const args = ['--headless=new', '--mute-audio', '--port', '0', '--loopback-only', '--idle-timeout-ms', '1000', ...extraArgs];
  const server = launchEngine(engine, [...args, '--exit-on-stdin-eof'], { ...options, timeout: 30000 });
  try {
    const { base, port } = await server.ready;
    const status = await fetch(base + '/', { signal: AbortSignal.timeout(5000) });
    assert.equal(status.status, 200);
    const page = await status.text();
    assert.match(page, /SimMaster Engine/);
    assert.ok(page.includes(String(port)), 'Status page port');
    const health = await fetchEngineHealth(base, { expectedPid: server.child.pid, expectedPort: port, timeoutMs: 5000 });
    assert.match(invoke(engine, args, options, 1), /already running/i);
    await verifyHandshake(base, health);
    console.log('[package-engine] GET /, /health, exclusive launch and authenticated runtime discovery passed.');
    const start = performance.now();
    await server.done;
    const elapsed = performance.now() - start;
    assert.ok(elapsed >= 900 && elapsed < 20000, 'Expected a clean short idle exit after WS close, got ' + elapsed + ' ms');
    console.log('[package-engine] Clean idle exit after ' + (elapsed / 1000).toFixed(1) + ' s.');
  } finally {
    await server.stop().catch(() => {});
  }
}

export async function verifyEngineArchive(archive, { spec }, desktop = false) {
  const base = path.resolve(import.meta.dirname, '../tmp/native');
  await fs.mkdir(base, { recursive: true });
  const sandbox = await fs.mkdtemp(path.join(base, 'verify-'));
  const target = path.join(sandbox, '中文 空格');
  const scratch = path.join(sandbox, 'tmp');
  const profile = path.join(sandbox, 'profile');
  try {
    for (const dir of [target, scratch, profile]) await fs.mkdir(dir);
    await extractEngineArchive(archive, target);
    const options = { cwd: sandbox, env: coldEnvironment(profile, scratch) };
    const initial = await fs.readdir(target);
    if (desktop) {
      await verifyDesktop(target, spec, options);
    } else {
      for (const name of ['assets', 'user_data', 'logs', 'cache', 'scripts', 'settings.json', 'resources']) {
        assert.ok(!initial.includes(name), 'Unexpected release content: ' + name);
      }
      assert.match(invoke(path.join(target, 'openocd_proxy/bin', spec.openOcdBin),
        ['-f', 'interface/simmaster.cfg', '--version'], options), /Open On-Chip Debugger.*\(SimMaster\)/);
      assert.match(invoke(path.join(target, 'runtime', spec.qemuBin), ['-machine', 'help'], options),
        /^simmaster-stm32\s/m);
      assert.match(invoke(path.join(target, 'runtime', spec.renderBin),
        ['--headless=new', '--mute-audio', '--no-activate', '--help'], options), /--headless/);
      await verifyHost(path.join(target, spec.engineBin), options);
    }
    const leakedFiles = [];
    const walkProfile = async (dir, prefix = '') => {
      for (const item of await fs.readdir(dir, { withFileTypes: true })) {
        const rel = prefix ? prefix + '/' + item.name : item.name;
        if (item.isDirectory()) {
          await walkProfile(path.join(dir, item.name), rel);
        } else {
          // Real Windows GPU drivers (NVIDIA/AMD/Intel D3D12) write hardware shader caches into
          // USERPROFILE\AppData\Local[Low]\<Vendor>\DXCache during adapter probing. Ignore only
          // those OS GPU driver cache files; fail closed on any app/runtime file in profile.
          const isWindowsGpuDriverCache = process.platform === 'win32' &&
            /^appdata\/(?:local|locallow)\/(?:nvidia\/(?:dxcache|glcache)|amd\/dxcache|intel\/shadercache|d3dscache)\//i.test(rel);
          if (!isWindowsGpuDriverCache) leakedFiles.push(rel);
        }
      }
    };
    await walkProfile(profile);
    assert.deepEqual(leakedFiles, [], 'Package wrote into the user profile');
    assert.deepEqual((await fs.readdir(target)).filter(file => !initial.includes(file)), ['user_data']);
    await fs.access(path.join(target, 'user_data', 'logs'));
    console.log('[package-engine] Cold start under 中文 空格 passed. Application data stayed portable.');
  } finally {
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function verifyDesktop(target, spec, options) {
  const layout = desktopLayout(target, spec);
  const exeStat = await fs.stat(layout.executable);
  assert.ok(exeStat.isFile() && exeStat.size > 0, 'Missing desktop executable: ' + layout.executable);
  if (spec.isPosix && process.platform !== 'win32') {
    assert.ok((exeStat.mode & 0o111) !== 0, 'Desktop executable lacks +x permission: ' + layout.executable);
  }
  assert.match(invoke(path.join(layout.proxy, 'bin', spec.openOcdBin),
    ['-f', 'interface/simmaster.cfg', '--version'], options), /Open On-Chip Debugger.*\(SimMaster\)/);
  assert.equal(await fs.stat(path.join(layout.engine, 'openocd_proxy')).catch(() => null), null);
  if (spec.platform === 'win32') {
    const { launch } = await import('./mcu-lab.mjs');
    const desktop = launch(layout.executable,
      ['--headless=new', '--headless-check', '--mute-audio', '--no-activate', '--noerrdialogs', '--disable-background-networking'],
      { ...options, timeout: 30000 });
    await desktop.done;
    const dir = path.join(target, 'user_data');
    const log = await fs.readFile(path.join(dir, 'logs', 'desktop.log'), 'utf8');
    assert.match(log, /Headless desktop check passed/);
    assert.match(log, /SimMaster.Engine listening on http:\/\/127\.0\.0\.1:[1-9]\d*/);
    assert.doesNotMatch(log, /ERROR/);
    await fs.access(path.join(dir, 'cache'));
    await fs.access(path.join(dir, 'desktop-config.json'));
    assert.equal(await fs.stat(path.join(layout.engine, 'user_data')).catch(() => null), null);
    return;
  }

  // Linux & macOS headless CI: verify the Desktop ZIP's embedded Engine + flattened runtimes
  // cold-start cleanly under a Chinese/space path while storing portable data beside the app root.
  assert.match(invoke(path.join(layout.runtime, spec.qemuBin), ['-machine', 'help'], options),
    /^simmaster-stm32\s/m);
  assert.match(invoke(path.join(layout.runtime, spec.renderBin),
    ['--headless=new', '--mute-audio', '--no-activate', '--help'], options), /--headless/);
  const userData = path.join(target, 'user_data');
  await verifyHost(path.join(layout.engine, spec.engineBin), options, [
    '--config-dir', userData,
    '--log-dir', path.join(userData, 'logs'),
    '--cache-dir', path.join(userData, 'cache'),
  ]);
  assert.equal(await fs.stat(path.join(layout.engine, 'user_data')).catch(() => null), null);
}

/** Run the archive's actual binaries from a new location before publishing it. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SUPPORTED_RIDS } from './build-render.mjs';
import { boardDescriptionNames } from './board-repl.mjs';
import { resolvePythonCommand } from './package-desktop.mjs';

const extraction = String.raw`
import os, stat, sys, zipfile
archive, root = sys.argv[1], os.path.realpath(sys.argv[2])
with open(archive, "rb") as f:
    if f.read(4) != b"PK\x03\x04": raise ValueError("Invalid ZIP header")
with zipfile.ZipFile(archive) as z:
    links = []
    for item in z.infolist():
        name, mode = item.filename, item.external_attr >> 16
        output = os.path.realpath(os.path.join(root, name))
        if os.path.commonpath([root, output]) != root:
            raise ValueError("Invalid path: " + name)
        if stat.S_ISLNK(mode):
            links.append((output, z.read(item).decode("utf-8")))
            continue
        if item.compress_type != zipfile.ZIP_DEFLATED:
            raise ValueError("Expected DEFLATE: " + name)
        z.extract(item, root)
        if os.name != "nt": os.chmod(output, mode & 0o777)
    for output, target in links:
        resolved = os.path.realpath(os.path.join(os.path.dirname(output), target))
        if os.path.isabs(target) or os.path.commonpath([root, resolved]) != root:
            raise ValueError("Invalid symlink: " + output)
        os.makedirs(os.path.dirname(output), exist_ok=True)
        os.symlink(target, output)
`;

function invoke(file, args, options, expected = 0) {
  const result = spawnSync(file, args, { encoding: 'utf8', windowsHide: true, timeout: 15000,
    killSignal: 'SIGKILL', ...options });
  if (result.error) throw result.error;
  const output = result.stdout + result.stderr;
  if (result.status !== expected) throw new Error(path.basename(file) + ' exited ' +
    (result.status ?? result.signal) + ': ' + output.slice(-2000));
  return output;
}

export function extractEngineArchive(archive, target) {
  const python = resolvePythonCommand();
  invoke(python.bin, [...python.prefixArgs, '-c', extraction, archive, target], { timeout: 120000 });
}

export function coldEnvironment(profile, scratch) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(?:SIMMASTER_|DOTNET_|COREHOST_|DYLD_|LD_|ASPNETCORE_|NUGET_|PATH$)/i.test(name)) delete env[name];
  }
  const system = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32') : '/usr/bin:/bin:/usr/sbin:/sbin';
  return { ...env, PATH: system, HOME: profile, USERPROFILE: profile, CFFIXED_USER_HOME: profile,
    APPDATA: profile, LOCALAPPDATA: profile,
    XDG_CONFIG_HOME: profile, XDG_CACHE_HOME: profile, XDG_DATA_HOME: profile,
    DOTNET_BUNDLE_EXTRACT_BASE_DIR: profile, DOTNET_MULTILEVEL_LOOKUP: '0', DOTNET_EnableDiagnostics: '0',
    TMPDIR: scratch, TEMP: scratch, TMP: scratch };
}

async function verifyRenode(runtime, binary, scratch, env) {
  const { renodeProfile, run } = await import('./mcu-lab.mjs');
  const cwd = await fs.mkdtemp(path.join(scratch, 'Renode 冷启 '));
  const profile = renodeProfile(cwd, env);
  const script = [];
  for (const [i, name] of boardDescriptionNames().entries()) {
    await fs.copyFile(path.join(runtime, name), path.join(cwd, name));
    script.push('emulation CreateBoard "probe' + i + '" false', 'mach set "probe' + i + '"',
      'machine LoadPlatformDescription @' + name);
  }
  script.push('echo "BOARDS-READY"', 'quit', '');
  await fs.writeFile(path.join(cwd, 'boot.resc'), script.join('\n'));
  const output = await run(path.join(runtime, binary), [
    '--disable-gui', '--plain', '--console', '--config', profile.config, '-e', 'include @boot.resc',
  ], { cwd, env: profile.env, timeout: 45000 });
  assert.match(output, /^BOARDS-READY$/m, 'Renode did not load all packaged board descriptions');
}

async function verifyHandshake(base, health) {
  const response = await fetch(base + '/v1/session', { method: 'POST', headers: { 'X-SimMaster-Client': '1' },
    signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200, 'Local session');
  const { token } = await response.json();
  const socket = new WebSocket(base.replace('http:', 'ws:') + '/ws', ['simmaster', 'auth.' + token]);
  const signal = AbortSignal.timeout(15000);
  try {
    await once(socket, 'open', { signal });
    socket.send(JSON.stringify({ id: 'check', type: 'engine.hello', payload: {
      token, protocolVersion: health.protocolVersion, appVersion: '0.13.0', clientId: 'package-test',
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
      assert.deepEqual(payload.capabilities.availableMcuBackends, ['qemu', 'renode']);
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

async function verifyHost(engine, options) {
  const { launch } = await import('./mcu-lab.mjs');
  const args = ['--port', '0', '--loopback-only'];
  const listening = Promise.withResolvers();
  const server = launch(engine, [...args, '--exit-on-stdin-eof'], {
    ...options, timeout: 80000, onText(text) {
      const match = text.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) listening.resolve(match[1]);
    },
  });
  try {
    const base = await Promise.race([listening.promise, server.done.then(() => {
      throw new Error('Engine exited before opening a loopback port.');
    }), delay(20000, null, { ref: false })]);
    assert.ok(base && Number(new URL(base).port) > 0, 'Expected a random loopback port');
    const status = await fetch(base + '/', { signal: AbortSignal.timeout(5000) });
    assert.equal(status.status, 200);
    const page = await status.text();
    assert.match(page, /SimMaster Engine/);
    assert.ok(page.includes(new URL(base).port), 'Status page port');
    const response = await fetch(base + '/health', { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200);
    const health = await response.json();
    assert.equal(health.ok, true);
    assert.equal(health.pid, server.child.pid);
    assert.equal(health.port, Number(new URL(base).port));
    assert.match(invoke(engine, args, options, 1), /already running/i);
    await verifyHandshake(base, health);
    console.log('[package-engine] GET /, /health, exclusive launch and authenticated runtime discovery passed.');
    const start = performance.now();
    await server.done;
    const elapsed = performance.now() - start;
    assert.ok(elapsed >= 29000 && elapsed < 45000, 'Expected a clean 30 s idle exit after WS close, got ' + elapsed + ' ms');
    console.log('[package-engine] Clean idle exit after ' + (elapsed / 1000).toFixed(1) + ' s.');
  } finally {
    await server.stop().catch(() => {});
  }
}

export async function verifyEngineArchive(archive, { rid, spec }, sources) {
  const base = path.resolve(import.meta.dirname, '../tmp/engine-package');
  await fs.mkdir(base, { recursive: true });
  const sandbox = await fs.mkdtemp(path.join(base, 'verify-'));
  const target = path.join(sandbox, '中文 空格');
  const scratch = path.join(sandbox, 'tmp');
  const profile = path.join(sandbox, 'profile');
  try {
    for (const dir of [target, scratch, profile]) await fs.mkdir(dir);
    extractEngineArchive(archive, target);
    const options = { cwd: sandbox, env: coldEnvironment(profile, scratch) };
    const initial = await fs.readdir(target);
    for (const name of ['assets', 'user_data', 'logs', 'cache', 'scripts', 'settings.json', 'resources']) {
      assert.ok(!initial.includes(name), 'Unexpected release content: ' + name);
    }
    for (const proxy of [sources.proxy, 'runtime/openocd_proxy/bin/' + sources.ide]) {
      assert.match(invoke(path.join(target, proxy), ['-f', 'interface/simmaster.cfg', '--version'], options),
        /Open On-Chip Debugger.*\(SimMaster\)/);
    }
    assert.match(invoke(path.join(target, 'runtime', 'qemu', sources.qemuBin), ['-machine', 'help'], options),
      /^simmaster-stm32\s/m);
    await verifyRenode(path.join(target, 'runtime', 'renode'), spec.renodeBin, scratch, options.env);
    assert.match(invoke(path.join(target, SUPPORTED_RIDS[rid].binaryName),
      ['--headless', '--mute-audio', '--no-activate', '--help'], options), /--headless/);
    await verifyHost(path.join(target, spec.engineBin), options);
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
    console.log('[package-engine] Cold start under 中文 空格 passed. The user profile stayed empty.');
  } finally {
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 3 });
  }
}

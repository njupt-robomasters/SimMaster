// Shared paths and child ownership for local, unprivileged MCU acceptance runs.
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parseArgs as engineArgs } from './build-engine.mjs';
import { desktopLayout } from './desktop-layout.mjs';

export const root = fileURLToPath(new URL('../', import.meta.url));
export const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
export const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n');
const join = path.join;
const children = new Set();
const win = process.platform === 'win32';

function terminate(child) {
  if (!child.pid) return;
  if (win) {
    spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { windowsHide: true, timeout: 5000 });
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch (err) {
      if (err.code !== 'ESRCH') throw err;
    }
  }
}

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.once(signal, () => {
    for (const child of children) terminate(child);
    process.exit(code);
  });
}

export function launch(file, args, { env, log, cwd = root, timeout = 60000, onText }) {
  const child = spawn(file, args, { env, cwd, windowsHide: true, detached: !win, stdio: 'pipe' });
  children.add(child);
  let output = '', head = '', stderrHead = '', failed;
  const logData = text => {
    if (head.length < 4096) head += text.slice(0, 4096 - head.length);
    output = (output + text).slice(-65536);
    if (log) fs.appendFileSync(log, text);
    onText?.(output);
  };
  child.stdout.setEncoding('utf8').on('data', logData);
  child.stderr.setEncoding('utf8').on('data', text => {
    // A long .NET stack can evict its exception even from the rolling output buffer.
    if (stderrHead.length < 4096) stderrHead += text.slice(0, 4096 - stderrHead.length);
    logData(text);
  });
  child.stdin.on('error', err => { if (err.code !== 'EPIPE') failed = err; });
  const timer = setTimeout(() => {
    failed = new Error(`${file} timed out after ${timeout} ms`);
    terminate(child);
  }, timeout);
  const done = once(child, 'close').then(([code, signal]) => {
    if (failed || code !== 0) {
      const error = failed ?? new Error(`${file} exited ${signal ?? code}`);
      const detail = output.length <= 8192 ? output : [
        head, head.includes(stderrHead) ? '' : stderrHead, output.slice(-3000),
      ].filter(Boolean).join('\n…\n');
      if (detail) error.message += '\n' + detail;
      throw error;
    }
    return output;
  }).finally(() => {
    clearTimeout(timer);
    children.delete(child);
  });
  return { child, done, stop: async () => {
    if (!children.has(child)) return done;
    child.stdin.end();
    const guard = setTimeout(() => terminate(child), 8000);
    try { return await done; } finally { clearTimeout(guard); }
  } };
}

export const run = (file, args, options) => launch(file, args, options).done;
export const stringOption = { type: 'string' };

// Match RenodeSession's isolated profile for direct, headless probes. Renode
// resolves relative history paths against the runtime, not the working dir.
export function renodeProfile(out, env) {
  const profile = path.resolve(out, 'profile');
  fs.mkdirSync(profile, { recursive: true });
  const config = join(profile, 'renode.ini');
  fs.writeFileSync(config, '[general]\nhistory-path = ' + join(profile, 'history') + '\n');
  return { config, env: { ...env, HOME: profile, USERPROFILE: profile, CFFIXED_USER_HOME: profile,
    XDG_CONFIG_HOME: profile, XDG_DATA_HOME: profile, XDG_CACHE_HOME: profile, APPDATA: profile,
    LOCALAPPDATA: profile, DOTNET_BUNDLE_EXTRACT_BASE_DIR: profile, TMPDIR: out, TEMP: out, TMP: out } };
}

// Compare against the shipped binaries, independently of the renderer and host.
export function verifyMcuSelection({ installed, previous, saved, requested, status, pose, tabs }) {
  const preferred = installed.includes('qemu') ? 'qemu' : 'renode';
  const expected = previous ?? preferred;
  if (!installed.includes(expected) || (!previous && saved != null) ||
      (previous && (saved ?? preferred) !== previous)) {
    throw new Error('Unexpected MCU preference: ' + JSON.stringify({ installed, previous, saved }));
  }
  const validTabs = installed.length === 1 ? tabs.length === 0 :
    tabs.length === installed.length && tabs.every(({ label, selected }, index) =>
      label.trim().toLowerCase().split(/\s+/)[0] === installed[index] && selected === (installed[index] === expected));
  if (!validTabs) {
    throw new Error('Unexpected MCU tabs: ' + JSON.stringify({ expected, tabs }));
  }
  if (requested !== expected || status !== expected || pose !== expected) {
    throw new Error('Unexpected MCU start: ' + JSON.stringify({ expected, requested, status, pose }));
  }
  return expected;
}

export function lab(name, extra = {}, { installedOnly = false } = {}) {
  const { values } = parseArgs({ options: {
    package: stringOption, 'firmware-dir': stringOption, backend: stringOption, profile: stringOption,
    board: stringOption, ...extra,
  } });
  const { rid, platInfo: spec, publishDir } = engineArgs([]);
  const tools = join(root, 'tools', spec.platformDir);
  const scenarios = readJson(join(root, 'scripts', 'fixtures', 'mcu-scenarios.json'))
    .filter(x => !values.profile || values.profile === x.profile);
  if (!scenarios.length) throw new Error(`Unknown scenario ${values.profile}`);
  if (values.board && !values.profile) throw new Error('--board requires --profile');
  let stage;
  if (values.package === 'latest') {
    const unpacked = join(root, 'release', 'unpacked');
    const dirs = fs.readdirSync(unpacked, { withFileTypes: true }).filter(d => d.isDirectory() &&
      /^SimMaster-(?!Engine-)/.test(d.name) && new RegExp('-' + rid + '(?:-[0-9]+)?$').test(d.name)).map(d => join(unpacked, d.name));
    stage = dirs.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
    if (!stage) throw new Error(`No unpacked ${rid} desktop release`);
  } else if (values.package) {
    stage = path.resolve(values.package);
    if (spec.platformDir === 'macos' && path.basename(stage) === 'SimMaster.app') stage = path.dirname(stage);
  }
  const desk = stage && desktopLayout(stage, spec);
  const engine = join(desk?.engine ?? publishDir, spec.engineBin);
  const proxy = desk?.proxy ?? join(root, 'openocd_proxy');
  const assets = desk ? join(desk.app, 'web', 'assets') : join(root, 'assets');
  const firmware = values['firmware-dir'] === 'original' && desk
    ? join(desk.runtime, 'firmware', 'original')
    : values['firmware-dir'] ? path.resolve(values['firmware-dir']) : desk ? '-' : join(root, 'build', 'rmpp');
  const runtimes = {
    renode: join(desk?.runtime ?? join(publishDir, 'runtime'), 'renode'),
    qemu: desk ? join(desk.runtime, 'qemu') : join(root, 'build', 'qemu', rid),
  };
  const exe = x => x + (spec.isPosix ? '' : '.exe');
  const bins = { qemu: join(runtimes.qemu, exe('qemu-system-arm')), renode: join(runtimes.renode, spec.renodeBin) };
  const installed = Object.keys(bins).filter(id => fs.existsSync(bins[id]));
  // Desktop drives the default first. Keep the A/B benchmark's reference order unchanged.
  const backends = values.backend ? [values.backend] : installedOnly ? installed : ['renode', 'qemu'];
  if (!backends.length) throw new Error('No MCU runtime installed.');
  for (const id of backends) {
    if (!Object.hasOwn(bins, id)) throw new Error('Expected --backend renode or qemu');
    if (!installed.includes(id)) throw new Error(`Missing ${bins[id]}`);
  }
  const tmp = join(root, 'tmp', 'qemu-mcu-macos');
  fs.mkdirSync(tmp, { recursive: true });
  const out = fs.mkdtempSync(join(tmp, name + '-'));
  console.log(`${name} · ${rid} · ${stage ?? 'development'}\n${out}`);
  const dotnetRoot = join(tools, 'dotnet');
  const cache = join(root, 'tools', 'cache', 'dotnet');
  const localHost = join(dotnetRoot, exe('dotnet'));
  const dotnet = process.env.DOTNET_EXE || (fs.existsSync(localHost) ? localHost : exe('dotnet'));
  const gdbName = exe('arm-none-eabi-gdb');
  const localGdb = join(tools, 'arm-none-eabi', 'bin', gdbName);
  const gdb = process.env.ARM_GDB || (fs.existsSync(localGdb) ? localGdb : gdbName);
  const env = {
    ...process.env, DOTNET_CLI_HOME: join(cache, 'home'), NUGET_PACKAGES: join(cache, 'nuget'),
    NUGET_HTTP_CACHE_PATH: join(cache, 'http'), DOTNET_CLI_TELEMETRY_OPTOUT: '1',
    DOTNET_NOLOGO: '1', DOTNET_GENERATE_ASPNET_CERTIFICATE: 'false', DOTNET_EnableDiagnostics: '0',
    DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE: 'true', TMPDIR: out, TMP: out, TEMP: out,
    SIMMASTER_MUJOCO_LIB: join(desk?.runtime ?? tools, 'mujoco', spec.mujocoLib),
  };
  if (fs.existsSync(localHost)) env.DOTNET_ROOT = dotnetRoot;
  delete env.SIMMASTER_MEM_PORT;
  delete env.SIMMASTER_CONFIG_DIR;
  if (!fs.existsSync(env.SIMMASTER_MUJOCO_LIB)) throw new Error(`Missing ${env.SIMMASTER_MUJOCO_LIB}`);
  for (const scenario of scenarios) {
    const dir = join(assets, 'robots', scenario.profile);
    const manifest = readJson(join(dir, 'ecu.json'));
    scenario.motorCount = manifest.actuators.length;
    scenario.boards = manifest.boards.map(b => ({
      ...b, elf: firmware === '-' ? join(dir, b.firmwarePath) :
        join(firmware, scenario.profile, path.basename(b.firmwarePath)),
    }));
    if (values.board && !scenario.boards.some(b => b.boardId === values.board))
      throw new Error(`Unknown board ${values.board} in ${scenario.profile}`);
    for (const { elf } of scenario.boards) if (!fs.existsSync(elf)) throw new Error(`Missing ${elf}`);
  }
  return { values, rid, spec, desk, engine, proxy, assets, firmware, runtimes, env, out, backends, installed, scenarios, dotnet, gdb };
}

// Package ELFs are read-only. A user firmware slot must be independently
// writable for another program/verify pass, including on Windows.
export function seedFirmwareSlot(slot, source) {
  fs.mkdirSync(slot, { recursive: true });
  const target = path.join(slot, 'firmware.elf');
  fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
  fs.chmodSync(target, 0o600);
  return target;
}

// Keep the two firmware sets separate without replacing any factory assets.
export function firmwareSets({ values, firmware, desk }) {
  const sets = [{
    name: firmware === '-' ? 'factory' : values['firmware-dir'] === 'original' ? 'original' : 'external',
    dir: firmware,
  }];
  if (values['both-firmware']) {
    if (!desk || firmware !== '-') throw new Error('--both-firmware requires --package without --firmware-dir');
    sets.push({ name: 'original', dir: join(desk.runtime, 'firmware', 'original') });
  }
  return sets;
}

export function scenarioImages(scenario, set) {
  if (set.dir === '-') return scenario;
  return { ...scenario, boards: scenario.boards.map(board => {
    const elf = join(set.dir, scenario.profile, path.basename(board.firmwarePath));
    if (!fs.existsSync(elf)) throw new Error('Missing firmware ' + elf);
    return { ...board, elf };
  }) };
}

// CI already built this project as part of SimMaster.Engine.sln. A second
// build with the lab's private NuGet cache would also revisit its dependencies.
export async function prepareBenchAssembly({ values, rid, dotnet, env, out }, repo = root) {
  const file = join(repo, 'build', 'backend', rid, 'bin', 'SimMaster.Mcu.Bench', 'release', 'SimMaster.Mcu.Bench.dll');
  if (!values['no-build']) {
    await run(dotnet, ['build', 'backend/SimMaster.Mcu.Bench', '-c', 'Release', '--nologo', '--disable-build-servers'],
      { cwd: repo, env, log: join(out, 'build.log'), timeout: 180000 });
  }
  const assembly = fs.statSync(file, { throwIfNoEntry: false });
  if (!assembly?.isFile() || !assembly.size) throw new Error('Missing MCU bench assembly ' + file);
  return file;
}

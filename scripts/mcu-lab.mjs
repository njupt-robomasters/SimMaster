// Shared paths and child ownership for local, unprivileged MCU acceptance runs.
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { parseArgs as engineArgs } from './build-engine.mjs';
import { desktopLayout } from './desktop-layout.mjs';
import { firmwareFilename, LOCAL_ECU } from './assets/robot-layers.mjs';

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

// Compare against the shipped binaries, independently of the renderer and host.
export function verifyMcuSelection({ installed, saved, requested, status, pose, tabs }) {
  if (saved != null) throw Error('Unexpected MCU preference');
  if (tabs.length) throw Error('Unexpected MCU tabs');
  if (installed.length !== 1 || installed[0] !== 'qemu' ||
      requested !== installed[0] || status !== requested || pose !== status) {
    throw Error('Unexpected MCU start: ' + JSON.stringify({ installed, requested, status, pose }));
  }
  return requested;
}

export function lab(name, extra = {}) {
  const { values } = parseArgs({ options: {
    package: stringOption, 'firmware-dir': stringOption, backend: stringOption, profile: stringOption,
    board: stringOption, ...extra,
  } });
  const { rid, platInfo: spec, publishDir } = engineArgs([]);
  const tools = join(root, 'tools', 'arm-none-eabi', rid);
  const scenarios = readJson(join(root, 'scripts', 'fixtures', 'mcu-scenarios.json'))
    .filter(x => !values.profile || values.profile === x.profile);
  if (!scenarios.length) throw new Error(`Unknown scenario ${values.profile}`);
  if (values.board && !values.profile) throw new Error('--board requires --profile');
  let stage;
  if (values.package === 'latest') {
    const unpacked = join(root, 'release', 'unpacked');
    const desktop = new RegExp('^SimMaster-Desktop-.+-' + rid + '(?:-[0-9]+)?$');
    const dirs = fs.readdirSync(unpacked, { withFileTypes: true })
      .filter(d => d.isDirectory() && desktop.test(d.name))
      .map(d => join(unpacked, d.name));
    stage = dirs.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
    if (!stage) throw new Error(`No unpacked ${rid} desktop release`);
  } else if (values.package) {
    stage = path.resolve(values.package);
    if (spec.platformDir === 'macos' && path.basename(stage) === 'SimMaster.app') stage = path.dirname(stage);
  }
  const desk = stage && desktopLayout(stage, spec);
  const engine = join(desk?.engine ?? publishDir, spec.engineBin);
  const proxy = desk?.proxy ?? join(publishDir, 'openocd_proxy');
  const assets = desk ? join(desk.app, 'web', 'assets') : join(root, 'assets');
  const firmware = values['firmware-dir'] === 'original' && desk
    ? desk.firmware
    : values['firmware-dir'] ? path.resolve(values['firmware-dir']) : '-';
  const runtimes = { qemu: join(desk?.runtime ?? join(publishDir, 'runtime'), 'qemu') };
  const exe = x => x + (spec.isPosix ? '' : '.exe');
  const installed = fs.existsSync(join(runtimes.qemu, exe('qemu-system-arm'))) ? ['qemu'] : [];
  const backends = values.backend ? [values.backend] : installed;
  if (!installed.length || backends.some(id => id !== 'qemu')) throw new Error('QEMU runtime required');
  const tmp = join(root, 'tmp', 'native');
  fs.mkdirSync(tmp, { recursive: true });
  const out = fs.mkdtempSync(join(tmp, name + '-'));
  console.log(`${name} · ${rid} · ${stage ?? 'development'}\n${out}`);
  const gdbName = exe('arm-none-eabi-gdb');
  const localGdb = join(tools, 'bin', gdbName);
  const gdb = process.env.ARM_GDB || (fs.existsSync(localGdb) ? localGdb : gdbName);
  const env = { ...process.env, TMPDIR: out, TMP: out, TEMP: out };
  delete env.SIMMASTER_MEM_PORT;
  delete env.SIMMASTER_CONFIG_DIR;
  for (const scenario of scenarios) {
    const dir = join(assets, 'robots', scenario.profile);
    const manifest = readJson(join(dir, LOCAL_ECU));
    scenario.motorCount = manifest.actuators.length;
    scenario.boards = manifest.boards.map(board => {
      const name = firmwareFilename(board.firmwarePath);
      const elf = firmware === '-' ? join(dir, board.firmwarePath) : join(firmware, scenario.profile, name);
      return { ...board, elf };
    });
    if (values.board && !scenario.boards.some(b => b.boardId === values.board))
      throw new Error(`Unknown board ${values.board} in ${scenario.profile}`);
    for (const { elf } of scenario.boards) if (!fs.existsSync(elf)) throw new Error(`Missing ${elf}`);
  }
  return { values, rid, spec, desk, engine, proxy, assets, firmware, runtimes, env, out, backends, installed, scenarios, gdb };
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
    sets.push({ name: 'original', dir: desk.firmware });
  }
  return sets;
}

export function scenarioImages(scenario, set) {
  if (set.dir === '-') return scenario;
  return { ...scenario, boards: scenario.boards.map(board => {
    const elf = join(set.dir, scenario.profile, firmwareFilename(board.firmwarePath));
    if (!fs.existsSync(elf)) throw new Error('Missing firmware ' + elf);
    return { ...board, elf };
  }) };
}

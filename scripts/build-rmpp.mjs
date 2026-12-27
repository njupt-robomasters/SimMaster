#!/usr/bin/env node
// Build the exact MCU scenarios used by the desktop lab. Never patch the user's rmpp checkout.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { parseArgs as engineArgs } from './build-engine.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const join = path.join;
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const scenarios = readJson(join(root, 'scripts', 'fixtures', 'mcu-scenarios.json'));

export function rmppTargets(profile, board) {
  if (board && !profile) throw new Error('--board requires --profile');
  const targets = [];
  for (const item of scenarios) {
    if (profile && profile !== item.profile) continue;
    const ecu = readJson(join(root, 'assets', 'robots', item.profile, 'ecu.json'));
    for (const { boardId, firmwarePath } of ecu.boards) {
      if (board && board !== boardId) continue;
      if (!/^[\w-]+$/.test(boardId)) throw new Error('Invalid board ID');
      const app = item.rmppApps?.[boardId];
      if (!app || !/^[\w-]+(?:\/[\w-]+)*$/.test(app)) throw new Error('Missing rmpp app for ' + item.profile + '/' + boardId);
      const file = path.basename(firmwarePath);
      if (!/^[\w.-]+\.elf$/.test(file)) throw new Error('Invalid firmware name in ecu.json');
      targets.push({ profile: item.profile, board: boardId, app, file });
    }
  }
  if (!targets.length) throw new Error('No matching rmpp board');
  return targets;
}

// Only the referee wire header and named access to the extended hurt packet change.
// In particular the motor controller, PID gains, modes, UI, and USB logic remain upstream.
export function patch2027(directory, targets) {
  const changes = [];
  function replace(name, contents) {
    const file = join(directory, name);
    const before = digest(file);
    fs.writeFileSync(file, contents);
    const after = digest(file);
    if (before !== after) changes.push({ file: name, before, after });
  }
  replace('lib/referee/packet.hpp', fs.readFileSync(join(directory, 'lib/referee/packet2027.hpp')));
  for (const { app } of targets) {
    const name = 'app/' + app + '/referee.cpp';
    const file = join(directory, name);
    if (!fs.existsSync(file)) continue;
    const old = fs.readFileSync(file, 'utf8');
    const text = old.replace('const auto [armor_id, HP_deduction_reason] = referee.hurt_data;',
      'const auto armor_id = referee.hurt_data.armor_id;\n        const auto HP_deduction_reason = referee.hurt_data.HP_deduction_reason;');
    if (text !== old) replace(name, text);
  }
  return changes;
}

function command(name, args, { cwd = root, env = process.env, log } = {}) {
  const fd = log && fs.openSync(log, 'w');
  try {
    const child = spawnSync(name, args, {
      cwd, env, windowsHide: true, encoding: 'utf8',
      stdio: log ? ['ignore', fd, fd] : ['ignore', 'pipe', 'inherit'],
    });
    if (child.error) throw child.error;
    if (child.status !== 0) throw new Error(name + ' failed' + (log ? ' (see ' + log + ')' : ''));
    return child.stdout?.trim();
  } finally {
    if (log) fs.closeSync(fd);
  }
}

function snapshot(source, commit, out, env) {
  const target = join(out, 'src');
  if (fs.existsSync(join(target, '.git'))) throw new Error('Refusing to replace an independent checkout at ' + target);
  const staging = fs.mkdtempSync(join(out, '.snapshot-'));
  const archive = join(staging, 'source.tar');
  const unpacked = join(staging, 'source');
  fs.mkdirSync(unpacked);
  try {
    command('git', ['archive', '--format=tar', '--output', archive, commit], { cwd: source });
    command('cmake', ['-E', 'tar', 'xf', archive], { cwd: unpacked, env });
    // Replace just the generated snapshot, so deleted upstream files cannot leak into the build.
    const old = join(staging, 'old');
    if (fs.existsSync(target)) fs.renameSync(target, old);
    try {
      fs.renameSync(unpacked, target);
    } catch (error) {
      if (fs.existsSync(old)) fs.renameSync(old, target);
      throw error;
    }
    return target;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

function run(argv) {
  const string = { type: 'string' };
  const { values: options } = parseArgs({ args: argv, options: {
    source: string, protocol: { ...string, default: '2027' }, profile: string, board: string, jobs: string,
    clean: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (options.help) {
    console.log('node scripts/build-rmpp.mjs [--source ../rmpp] [--protocol 2027|original] [--profile PROFILE [--board ID]] [--jobs N] [--clean]');
    return;
  }
  const protocol = options.protocol;
  if (!['original', '2027'].includes(protocol)) throw new Error('Expected --protocol original or 2027');
  const jobs = Number(options.jobs ?? Math.min(6, availableParallelism()));
  if (!Number.isSafeInteger(jobs) || jobs < 1) throw new Error('Expected a positive integer for --jobs');
  const targets = rmppTargets(options.profile, options.board);
  const { platInfo, rid } = engineArgs([]);
  const tools = join(root, 'tools', platInfo.platformDir);
  const env = { ...process.env };
  const key = Object.keys(env).find(k => k.toLowerCase() === 'path') ?? 'PATH';
  env[key] = [join(tools, 'arm-none-eabi', 'bin'), join(tools, 'rmpp-tools', 'cmake', 'data', 'bin'),
    join(tools, 'rmpp-tools', 'bin'), env[key]].join(path.delimiter);
  const versions = Object.fromEntries(['arm-none-eabi-gcc', 'cmake', 'ninja'].map(tool =>
    [tool, command(tool, ['--version'], { env }).split(/\r?\n/)[0]]));
  const checkout = options.source ? path.resolve(options.source) : path.resolve(root, '../rmpp');
  if (!fs.existsSync(checkout)) throw new Error('Missing rmpp checkout. Set --source or clone https://github.com/njupt-robomasters/rmpp into ../rmpp.');
  for (const { app } of targets) {
    const file = join(checkout, 'app', app, 'board.cmake');
    if (!fs.existsSync(file)) throw new Error('Missing rmpp target ' + file);
  }
  const commit = command('git', ['rev-parse', 'HEAD'], { cwd: checkout });
  const out = join(root, 'build', protocol === '2027' ? 'rmpp-2027' : 'rmpp');
  fs.mkdirSync(out, { recursive: true });
  const source = protocol === '2027' ? snapshot(checkout, commit, out, env) : checkout;
  const changes = protocol === '2027' ? patch2027(source, rmppTargets()) : [];
  const firmware = [];
  for (const target of targets) {
    const { app, profile, board, file } = target;
    const build = join(out, 'obj', board);
    const destination = join(out, profile, file);
    const binary = join(build, 'rmpp.bin');
    fs.mkdirSync(build, { recursive: true });
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    const configure = ['-G', 'Ninja', '-S', source, '-B', build, '-DRMPP_APP=' + app, '-DCMAKE_BUILD_TYPE=Release'];
    console.log('Building ' + profile + '/' + board + ' from ' + app);
    command('cmake', configure, { env, log: join(build, 'configure.log') });
    command('cmake', ['--build', build, ...(options.clean ? ['--clean-first'] : []), '--parallel', String(jobs)], { env, log: join(build, 'build.log') });
    const elf = join(build, 'rmpp.elf');
    if (!fs.existsSync(destination) || digest(destination) !== digest(elf)) fs.copyFileSync(elf, destination);
    command('arm-none-eabi-objcopy', ['-O', 'binary', elf, binary], { env });
    const sha256 = digest(destination);
    firmware.push({ ...target, sha256, imageSha256: digest(binary) });
    console.log(sha256 + '  ' + path.relative(root, destination));
  }
  const report = { rid, commit, versions, protocol, changes, firmware };
  const name = ['firmware-build', options.profile, options.board].filter(Boolean).join('-');
  fs.writeFileSync(join(out, name + '.json'), JSON.stringify(report, null, 2) + '\n');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) run(process.argv.slice(2));

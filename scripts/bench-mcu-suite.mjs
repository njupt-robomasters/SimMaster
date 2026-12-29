#!/usr/bin/env node
// Rebuild for the host, then measure one closed-loop scenario at a time.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { readJson, root, run, stringOption } from './mcu-lab.mjs';

const win = process.platform === 'win32';
const { values } = parseArgs({ options: {
  package: stringOption, renderer: stringOption, repeat: stringOption, 'steady-seconds': stringOption,
  help: { type: 'boolean', short: 'h' },
} });
if (values.help) {
  console.log('node scripts/bench-mcu-suite.mjs [--package latest|dir] [--renderer three-webgpu|render-shm] [--repeat 3] [--steady-seconds 60]');
  process.exit(0);
}
const repeat = values.repeat ?? '3', seconds = values['steady-seconds'] ?? '60';
if (![repeat, seconds].every(x => Number.isInteger(+x) && +x >= 1) || +repeat > 99 || +seconds > 600) {
  throw new Error('Expected 1–99 repetitions and 1–600 seconds');
}
const renderers = values.renderer ? [values.renderer] : win ? ['three-webgpu', 'render-shm'] : ['three-webgpu'];
if (!renderers.every(r => ['three-webgpu', 'render-shm'].includes(r))) throw new Error('Unknown renderer');

const tmp = path.join(root, 'tmp', 'mcu-suite');
fs.mkdirSync(tmp, { recursive: true });
const out = fs.mkdtempSync(path.join(tmp, 'run-'));
console.log('MCU suite · ' + out);

function qemuEnvironment() {
  if (!win) return process.env;
  // Only configure the native build child. Keep MSYS sh, gcc and Python out
  // of the CMake/MSVC, Engine, packaging and measurement processes.
  const dir = process.env.MSYS2_ROOT ?? 'C:\\msys64';
  const ucrt = path.join(dir, 'ucrt64', 'bin');
  if (!fs.existsSync(path.join(ucrt, 'gcc.exe'))) return process.env;
  const key = Object.keys(process.env).find(k => k.toUpperCase() === 'PATH') ?? 'Path';
  return { ...process.env, MSYSTEM: 'UCRT64', MSYS: 'winsymlinks:native',
    [key]: [ucrt, path.join(dir, 'usr', 'bin'), process.env[key]].join(';') };
}

async function execute(tag, args, env = process.env, command = process.execPath) {
  const log = path.join(out, tag + '.log');
  console.log('[' + tag + '] ' + args.join(' ') + ' → ' + log);
  await run(command, args, { env, log, timeout: 3600000 });
  return log;
}

let packaged = values.package;
if (!packaged) {
  await execute('qemu', ['scripts/build-qemu.mjs', '--reconfigure'], qemuEnvironment());
  const tests = fs.readdirSync(path.join(root, 'scripts/__tests__'))
    .filter(f => /^qemu-.*\.test\.mjs$/.test(f)).map(f => 'scripts/__tests__/' + f);
  await execute('native', ['--test', '--test-concurrency=1', ...tests], { ...process.env, SIMMASTER_REQUIRE_QEMU: '1' });
  await execute('engine', ['scripts/build-engine.mjs']);
  if (renderers.includes('render-shm')) await execute('render', ['scripts/build-render.mjs']);
  for (const name of ['web', 'desktop']) {
    const argv = ['--filter', '@simmaster/' + name, 'build'];
    if (win) await execute(name, ['/d', '/c', 'pnpm', ...argv], process.env, process.env.ComSpec ?? 'cmd.exe');
    else await execute(name, argv, process.env, 'pnpm');
  }
  const release = path.join(root, 'release', 'unpacked');
  const existing = new Set(fs.existsSync(release) ? fs.readdirSync(release) : []);
  await execute('package', ['scripts/package-desktop.mjs', '--skip-web', '--with-qemu', '--skip-zip']);
  const fresh = fs.readdirSync(release).filter(f => f.startsWith('SimMaster-') && !existing.has(f));
  if (fresh.length !== 1) throw new Error('Expected one newly built desktop application in ' + release);
  packaged = path.join(release, fresh[0]);
}

async function lab(tag, script, args) {
  const log = await execute(tag, ['scripts/' + script + '.mjs', '--package', packaged, ...args]);
  const folder = fs.readFileSync(log, 'utf8').split(/\r?\n/)[1];
  if (!path.isAbsolute(folder) || !fs.statSync(folder).isDirectory()) throw new Error('Missing results in ' + log);
  console.log('[' + tag + '] ' + folder);
  return folder;
}

const core = await lab('core', 'bench-mcu', ['--repeat', repeat, '--steps', '10000', '--qemu-profile']);
const lines = [fs.readFileSync(path.join(core, 'summary.md'), 'utf8').trim().replaceAll('](./',
  '](' + path.relative(out, core).split(path.sep).join('/') + '/'), '', '## 7v7 desktop · 60 FPS cap', '',
  'CPU shares use ' + os.cpus().length + ' logical cores. Process CPU is in cores. Timings are in ms. Pose gaps describe WebSocket delivery.',
  '', '| Renderer | Profile | MCU | RTF | FPS | Load % | System % | App % | Electron main | UI | GPU | Engine | MCU processes | render | First pose | Warmup | Pose P95 / P99 | RTF per 10 s |',
  '|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|'];
for (const renderer of renderers) {
  const dir = await lab(renderer, 'verify-mcu-desktop', ['--language', 'zh-CN', '--steady-seconds', seconds, '--renderer', renderer]);
  const report = readJson(path.join(dir, 'report.json'));
  for (const { backend, profile, vt13: { steady: s } } of report.cases) {
    const cpu = role => s.processes.filter(p => p.role === role).map(p => p.cores.toFixed(3)).join(' + ') || '—';
    const start = [s.startMs, s.warmupMs].map(ms => ms.toFixed(1));
    const stats = [s.fps, s.loadPct, s.systemCpuPct, s.appCpuPct].map(v => v.toFixed(1));
    const rows = [renderer, profile, backend, s.rtf.toFixed(3), ...stats,
      ...['electron', 'renderer', 'gpu', 'engine', backend, 'render'].map(cpu), ...start,
      [s.poseP95Ms, s.poseP99Ms].map(v => v.toFixed(2)).join(' / '), s.tenSecondRtf.map(v => v.toFixed(3)).join(', ')];
    lines.push('| ' + rows.join(' | ') + ' |');
  }
  fs.writeFileSync(path.join(out, renderer + '.json'), JSON.stringify(report, null, 2) + '\n');
}
const report = path.join(out, 'summary.md');
fs.writeFileSync(report, lines.join('\n') + '\n');
console.log('[PASS] ' + report);

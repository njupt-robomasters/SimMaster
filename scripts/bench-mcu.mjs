#!/usr/bin/env node
// node scripts/bench-mcu.mjs --package latest --both-firmware --repeat 3
// Diagnostics: --backend renode --profile wheel_leg [--board up] [--mips 84]
import { checkMotion, compareTraces, motionMetrics, steadyStepStats, summaryMarkdown } from './mcu-bench-stats.mjs';
import { qemuTimings, timingMarkdown } from './mcu-bench-qemu.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { firmwareSets, lab, root, readJson, run, stringOption, writeJson } from './mcu-lab.mjs';

const settings = lab('mcu-bench', {
  steps: stringOption, mips: stringOption, repeat: stringOption, 'both-firmware': { type: 'boolean' },
  'include-repository': { type: 'boolean' }, 'qemu-profile': { type: 'boolean' },
});
const { values, runtimes, assets, backends, out, env, scenarios, rid, dotnet, spec } = settings;
function integer(value, max) {
  const n = Number(value);
  assert.ok(Number.isSafeInteger(n) && n > 0 && n <= max, `Invalid value ${value}`);
  return n;
}
const steps = integer(values.steps ?? 10000, 1_000_000);
const repeat = integer(values.repeat ?? 1, 99);
const mips = values.mips ? integer(values.mips, 1000) : '-';
const runs = [];
const profiles = [];
if (values['qemu-profile']) {
  assert.ok(backends.includes('qemu') && steps % 1000 === 0, '--qemu-profile requires QEMU and a multiple of 1,000 steps');
  delete env.SIMMASTER_QEMU_PROFILE;
}
const sets = firmwareSets(settings);
if (values['include-repository']) {
  // Keep the project's bundled images separate from freshly built firmware.
  // The same packaged world, board manifest and runtimes serve every set.
  const dir = path.join(out, 'inputs');
  for (const { profile, boards } of scenarios) {
    const target = path.join(dir, profile);
    fs.mkdirSync(target, { recursive: true });
    for (const { firmwarePath } of boards) {
      const name = path.basename(firmwarePath);
      const source = path.join(root, 'assets', 'robots', profile, firmwarePath);
      fs.copyFileSync(source, path.join(target, name), fs.constants.COPYFILE_EXCL);
    }
  }
  sets.push({ name: 'repository', dir });
}

function installedBytes(dir) {
  let total = 0;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) total += installedBytes(p);
    else if (ent.isFile()) total += fs.statSync(p).size;
  }
  return total;
}
function hash(file) { return createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
const machine = {
  rid, platform: os.release(), cpu: os.cpus()[0]?.model, cores: os.cpus().length,
  memoryBytes: os.totalmem(), start: new Date().toISOString(),
  engine: fs.existsSync(settings.engine) ? hash(settings.engine) : undefined,
  mujoco: hash(env.SIMMASTER_MUJOCO_LIB), steps, repeat, diagnosticBoard: values.board,
};
const sizes = {};
for (const id of backends) {
  const file = path.join(runtimes[id], id === 'renode' ? spec.renodeBin :
    spec.isPosix ? 'qemu-system-arm' : 'qemu-system-arm.exe');
  sizes[id] = { runtimeMiB: installedBytes(runtimes[id]) / 1048576, sha256: hash(file) };
}
writeJson(path.join(out, 'environment.json'), { machine, sizes });
const bench = path.join(root, 'build', 'backend', rid, 'bin', 'SimMaster.Mcu.Bench', 'release', 'SimMaster.Mcu.Bench.dll');
await run(dotnet, ['build', 'backend/SimMaster.Mcu.Bench', '-c', 'Release', '--nologo', '--disable-build-servers'],
  { env, log: path.join(out, 'build.log'), timeout: 180000 });

async function measure(backend, scenario, set, attempt) {
  const profiling = attempt === 'profile';
  const { profile, robotId, visionPort } = scenario;
  const relative = path.join(set.name, profile, backend, String(attempt));
  const dir = path.join(out, relative);
  fs.mkdirSync(dir, { recursive: true });
  const result = { firmwareSet: set.name, backend, profile, attempt, relative, ...sizes[backend] };
  const start = os.cpus().map(cpu => cpu.times);
  try {
    const text = await run(dotnet, [bench, backend, runtimes[backend], assets, set.dir, profile, String(robotId),
      String(steps), dir, values.board ?? '-', String(mips), visionPort ?? '-'],
      { cwd: dir, env: profiling ? { ...env, SIMMASTER_QEMU_PROFILE: '1' } : env,
        log: path.join(dir, 'stdout.log'), timeout: 120000 + steps * 20 });
    console.log(`[${set.name} ${profiling ? 'diagnostic' : attempt + '/' + repeat}] ${text.trim()}`);
    const r = readJson(path.join(dir, 'result.json'));
    assert.equal(r.backend, backend);
    assert.equal(r.steps, steps);
    assert.ok(Math.abs(r.simSeconds - steps / 1000) < 1e-6);
    if (!values.board && steps >= 10000) {
      assert.equal(r.motors.length, scenario.motorCount, 'Unexpected number of motors');
      assert.ok(r.visionFrames === 90 && r.motors.every(m => m.online), 'Missing visual trigger or motor feedback');
      assert.equal(r.canOverflows, 0);
      assert.equal(r.circuitBreakerTrips, 0);
    }
    Object.assign(result, r);
    const { samplesMs, trace } = readJson(path.join(dir, 'trace.json'));
    assert.equal(samplesMs.length, steps);
    result.steadySteps = steadyStepStats(samplesMs);
    assert.equal(trace.length, Math.floor(steps / 10));
    if (steps >= 10000 && !values.board) {
      result.motion = motionMetrics(trace, r.shotTimesMs);
      if (!values.mips) checkMotion(result, scenario.expected);
    }
    if (profiling) {
      const log = fs.readFileSync(path.join(dir, 'emulator.log'), 'utf8');
      profiles.push({ firmwareSet: set.name, profile, relative, boards: qemuTimings(log, r.boards, steps) });
    }
  } catch (err) {
    result.error = String(err);
    process.exitCode = 1;
    console.error(relative, result.error);
  }
  if (profiling) return;
  let idle = 0, all = 0;
  os.cpus().forEach(({ times }, i) => {
    if (!start[i]) return;
    idle += times.idle - start[i].idle;
    for (const key of Object.keys(times)) all += times[key] - start[i][key];
  });
  if (all) result.systemBusyPct = 100 * (all - idle) / all;
  runs.push(result);
  writeJson(path.join(out, 'runs.json'), runs);
}

// Never run two A/B measurements together. Alternate order to avoid always
// assigning the first run after a build to the same emulator.
for (const set of sets) for (const scenario of scenarios) {
  for (let attempt = 1; attempt <= repeat; attempt++) {
    const order = attempt % 2 ? backends : backends.toReversed();
    for (const backend of order) await measure(backend, scenario, set, attempt);
  }
}

if (values['qemu-profile']) {
  for (const set of sets) for (const scenario of scenarios) await measure('qemu', scenario, set, 'profile');
}

const rows = [];
for (const set of sets) for (const { profile } of scenarios) {
  const group = runs.filter(x => x.firmwareSet === set.name && x.profile === profile && !x.error);
  if (!group.length) continue;
  for (const row of group) assert.deepEqual(row.firmware, group[0].firmware, 'ELF or MIPS mismatch');
  for (const backend of backends) {
    const matches = group.filter(x => x.backend === backend).sort((a, b) => a.rtf - b.rtf);
    if (matches.length !== repeat) continue;
    const row = matches[Math.floor(matches.length / 2)];
    const references = group.filter(x => x.backend === 'renode').sort((a, b) => a.rtf - b.rtf);
    const baseline = references.length === repeat ? references[Math.floor(repeat / 2)] : undefined;
    rows.push({ ...row, speedup: baseline ? row.rtf / baseline.rtf : undefined,
      distinctTraces: row.motion && new Set(matches.map(x => x.motion.traceSha256)).size,
      range: [matches[0].rtf, matches.at(-1).rtf] });
  }
}
const comparisons = [];
for (const a of rows.filter(r => r.backend === 'renode' && r.motion)) {
  const b = rows.find(r => r.backend === 'qemu' && r.profile === a.profile && r.firmwareSet === a.firmwareSet);
  if (!b) continue;
  const trace = row => readJson(path.join(out, row.relative, 'trace.json')).trace;
  comparisons.push({ firmwareSet: a.firmwareSet, profile: a.profile,
    shotDifference: b.shots - a.shots, ...compareTraces(trace(a), trace(b)) });
}
writeJson(path.join(out, 'summary.json'), { machine, rows, comparisons, profiles });
const lines = [...summaryMarkdown(machine, rows, comparisons), ...timingMarkdown(profiles)];
fs.writeFileSync(path.join(out, 'summary.md'), lines.join('\n') + '\n');
console.log(lines.join('\n'));

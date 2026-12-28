// One Windows diagnostic run. Use the same portable runtime, factory assets,
// compiler and measurement code for both commits on this ephemeral runner.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
const base = '4f25e0792fea3a46db8a046c04409cfe3b2cbde2';
assert.equal(process.env.RUNNER_OS, 'Windows');
const root = process.cwd(), old = path.resolve('tmp/b');
const [stage] = fs.readdirSync('release/unpacked').filter(p => /-win-x64$/.test(p));
const current = path.resolve('release/unpacked', stage);
const run = (cwd, file, args, env = process.env) => execFileSync(file, args, {
  env, cwd, windowsHide: true, stdio: ['ignore', 'inherit', 'inherit'],
});
const copy = (a, b) => fs.cpSync(a, path.join(old, b), { recursive: true });
fs.mkdirSync(old);
run(root, 'git', ['archive', '-o', 'tmp/old.tar', base, 'backend', 'scripts', 'assets', 'proto']);
run(old, path.join(process.env.SystemRoot, 'System32/tar.exe'), ['-xf', '../old.tar']);
for (const file of ['qemu-9.2.4.tar.xz', 'dtc.tar.gz']) {
  copy('tools/cache/qemu/' + file, 'tools/cache/qemu/' + file);
}
const msys = process.env.MSYS2_LOCATION;
const key = Object.keys(process.env).find(k => k.toUpperCase() === 'PATH');
run(old, process.execPath, ['scripts/build-qemu.mjs', '--rid', 'win-x64'], {
  ...process.env, [key]: [path.join(msys, 'ucrt64/bin'), path.join(msys, 'usr/bin'), process.env[key]].join(';'),
  MSYSTEM: 'UCRT64', MSYS: 'winsymlinks:native',
});
const runtime = 'resources/runtime/';
for (const name of [runtime+'renode', runtime+'mujoco', 'resources/app/web/assets']) {
  copy(path.join(current, name), 'sample/'+name);
}
copy(path.join(old, 'build/qemu/win-x64'), 'sample/'+runtime+'qemu');
const renode = path.join(old, 'sample', runtime, 'renode');
run(old, 'dotnet', ['build', 'backend/SimMaster.RenodePlugins', '-c', 'Release', '-p:Renode='+renode,
  '-p:DebugType=None', '-p:DebugSymbols=false', '-o', 'plugin', '--nologo']);
copy(path.join(old, 'plugin/SimMaster.RenodePlugins.dll'), 'sample/'+runtime+'renode/SimMaster.RenodePlugins.dll');
for (const file of ['backend/SimMaster.Mcu.Bench/Program.cs', 'backend/SimMaster.Mcu.Bench/TimedSession.cs',
  'scripts/bench-mcu.mjs', 'scripts/mcu-bench-qemu.mjs', 'scripts/mcu-bench-stats.mjs', 'scripts/mcu-lab.mjs']) {
  copy(file, file);
}
const traces = new Map();
for (const [i, side] of ['base', 'new', 'new', 'base', 'base', 'new'].entries()) {
  const cwd = side === 'base' ? old : root;
  const dirs = () => fs.readdirSync(path.join(cwd, 'tmp/qemu-mcu-macos'), { throwIfNoEntry: false });
  fs.mkdirSync(path.join(cwd, 'tmp/qemu-mcu-macos'), { recursive: true });
  const previous = new Set(dirs());
  run(cwd, process.execPath, ['scripts/bench-mcu.mjs', '--package', side === 'base' ? 'sample' : current, '--steps', '10000']);
  const [folder] = dirs().filter(n => n.startsWith('mcu-bench-') && !previous.has(n));
  const result = path.join(cwd, 'tmp/qemu-mcu-macos', folder);
  const data = JSON.parse(fs.readFileSync(path.join(result, 'summary.json')));
  assert.equal(data.rows.length, 4);
  for (const r of data.rows) {
    const {trace} = JSON.parse(fs.readFileSync(path.join(result, r.relative, 'trace.json')));
    const hash = createHash('sha256').update(JSON.stringify(trace)).digest('hex');
    const id = r.profile + '/' + r.backend + (r.backend === 'renode' ? '/' + side : '');
    if (traces.has(id)) assert.equal(hash, traces.get(id));
    traces.set(id, hash);
    const {profile, backend, rtf, steadyRtf, startupMs, firstCanMs, firstSecondMs,
      cpuCores, hostCpuCores, allocatedBytesPerStep, rssEndMiB, canOverflows, circuitBreakerTrips, shots, graphics} = r;
    const {waitForCanMs, physicsMs, waitForStateMs} = r.steady;
    console.log('MCU_PAIR ' + JSON.stringify({side, i, profile, backend, rtf, steadyRtf, startupMs, firstCanMs,
      firstSecondMs, cpuCores, hostCpuCores, allocatedBytesPerStep, rssEndMiB, waitForCanMs, physicsMs,
      waitForStateMs, canOverflows, circuitBreakerTrips, shots, graphics, instructions:r.boards.map(b=>b.instructions),
      p99:r.steadySteps, hash, cpu:data.machine.cpu, mujoco:data.machine.mujoco}));
  }
}

// Replay the former count of RSS samples entirely AFTER the speed runs.
// Both copies execute their own unmodified WireProcess.SampleMemoryMb().
for (const side of ['base', 'new']) {
  const cwd = side === 'base' ? old : root;
  const file = path.join(cwd, 'backend/SimMaster.Mcu.Bench/Program.cs');
  const prior = fs.readFileSync(file, 'utf8');
  const anchor = 'record Sample(';
  assert.equal(prior.split(anchor).length, 2);
  const probe = `
double sumRss = 0;
long sampleBegin = Stopwatch.GetTimestamp();
for (int i = 0; i < 100; ++i) sumRss += session.SampleMemoryMb();
double sampleMs = Stopwatch.GetElapsedTime(sampleBegin).TotalMilliseconds;
if (!(sumRss > 0)) throw new InvalidOperationException("No working set");
Console.WriteLine("RSS100 " + JsonSerializer.Serialize(new { side = "` + side + `", profile,
    backend, elapsedMs = sampleMs, meanMiB = sumRss / 100 }));

`;
  try {
    fs.writeFileSync(file, prior.replace(anchor, probe + anchor));
    run(cwd, process.execPath, ['scripts/bench-mcu.mjs', '--package', side === 'base' ? 'sample' : current,
      '--profile', 'wheel_leg', '--steps', '1000']);
  } finally {
    fs.writeFileSync(file, prior);
  }
}

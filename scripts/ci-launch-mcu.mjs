// One-run diagnosis. Build probes separately from the packaged binaries.
import { lab, run, root, readJson } from './mcu-lab.mjs';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { join } from 'node:path';
const { env, runtimes, assets, out, dotnet } = lab('startup-mcu');
const source = join(root, 'backend/SimMaster.Mcu/Emulation/WireProcess.cs');
let wire = fs.readFileSync(source, 'utf8').replaceAll('\r\n', '\n');
const start = '        ChildProcessGuard.Start(process);';
const mark = '        client = await listener.AcceptTcpClientAsync(deadline.Token).ConfigureAwait(false);';
const pipes = '        process.BeginOutputReadLine();\n        process.BeginErrorReadLine();';
assert.ok(wire.includes(start) && wire.includes(mark) && wire.includes(pipes));
wire = wire.replace(start, `
        var mode = Environment.GetEnvironmentVariable("PIPE_TRIAL");
        ThreadPool.GetMinThreads(out var min, out var io);
        if (mode == "pool") ThreadPool.SetMinThreads(Math.Max(min, 12), io);
        var timer = Stopwatch.StartNew();
        void Stamp(string step) {
            ThreadPool.GetAvailableThreads(out var a, out _);
            ThreadPool.GetMaxThreads(out var b, out _);
            Console.WriteLine($"STAGE {mode} {boards[0].BoardId} {step} {timer.ElapsedMilliseconds} {min} {ThreadPool.ThreadCount} {b-a} {ThreadPool.PendingWorkItemCount}");
        }
        Stamp("start");
` + start).replace(mark, '        Stamp("accept");\n' + mark + '\n        Stamp("accepted");')
  .replace(pipes, `
        if (mode == "drain") {
            void Drain(StreamReader reader)
            {
                using (reader) while (reader.ReadLine() is { } line)
                    log?.Invoke(logPrefix + line);
            }
            _ = Task.Factory.StartNew(() => Drain(process.StandardOutput), TaskCreationOptions.LongRunning);
            _ = Task.Factory.StartNew(() => Drain(process.StandardError), TaskCreationOptions.LongRunning);
        } else {
` + pipes + '\n        }');
fs.writeFileSync(join(out, 'WireProcess.cs'), wire);
const targets = join(out, 'inject.targets');
fs.writeFileSync(targets, `<Project><ItemGroup Condition="'$(MSBuildProjectName)' == 'SimMaster.Mcu'">
  <Compile Remove="Emulation/WireProcess.cs"/><Compile Include="` + join(out, 'WireProcess.cs') + `"/>
</ItemGroup></Project>`);
const artifacts = join(out, 'artifacts');
await run(dotnet, ['build', 'backend/SimMaster.Mcu.Bench', '-c', 'Release', '--disable-build-servers',
  '-p:CustomAfterMicrosoftCommonTargets=' + targets, '-p:ArtifactsPath=' + artifacts],
{ env, log: join(out, 'build.log'), timeout: 180000 });
const dll = join(artifacts, 'bin/SimMaster.Mcu.Bench/release/SimMaster.Mcu.Bench.dll');
for (const [i, mode] of ['base', 'pool', 'drain', 'drain', 'pool', 'base', 'drain', 'base'].entries()) {
  const dir = join(out, mode + i);
  fs.mkdirSync(dir);
  const log = join(dir, 'output.log');
  await run(dotnet, [dll, 'qemu', runtimes.qemu, assets, '-', 'wheel_leg', '3', '1000', dir, '-', '-', 'CDC1'],
    { cwd: dir, log, timeout: 30000, env: { ...env, TMPDIR: dir, TEMP: dir, TMP: dir, PIPE_TRIAL: mode } });
  const r = readJson(join(dir, 'result.json'));
  const stages = fs.readFileSync(log, 'utf8').split(/\r?\n/).filter(s => s.startsWith('STAGE '));
  assert.equal(stages.length, 6);
  assert.equal(r.circuitBreakerTrips + r.canOverflows, 0);
  console.log('PIPE_TRIAL ' + JSON.stringify({ mode, stages, boot: r.startupMs, can: r.firstCanMs,
    instructions: r.boards.map(b => b.instructions), profile: r.profile }));
}

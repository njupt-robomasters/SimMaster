import assert from 'node:assert/strict';
import { test } from 'node:test';
import { motionMetrics, compareTraces, checkMotion, steadyStepStats, summaryMarkdown } from '../mcu-bench-stats.mjs';
import { qemuTimings, timingMarkdown } from '../mcu-bench-qemu.mjs';

test('profiling keeps per-board totals and checks completed steps against the Wire reply', () => {
  const fields = ['recv', 'send', 'awaitInput', 'pause', 'resume', 'wake', 'exec', 'idle',
    'hlt', 'rx', 'tim', 'poll', 'fd', 'mmio', 'rewind', 'clockUnwind'];
  const line = (id, tick, instructions, us) => '[' + id + '] SIMMASTER_QEMU_PROFILE ' + JSON.stringify({
    tick, instructions, ...Object.fromEntries(fields.map(k => [k, [1500, us * 1e6]])),
  });
  const boards = [{ boardId: 'a', instructions: 3000 }, { boardId: 'b', instructions: 4000 }];
  const log = ['startup', line('b', 1000, 1500, 3), line('a', 1000, 900, 1), line('a', 2000, 2100, 2),
    line('b', 2000, 2500, 5)].join('\r\n');
  const timing = qemuTimings(log, boards, 2000);
  assert.deepEqual(timing[0].metrics.pause, { us: 1.5, calls: 1.5 });
  assert.deepEqual(timing[1].metrics.exec, { us: 4, calls: 1.5 });
  const lines = timingMarkdown([{ firmwareSet: 'factory', profile: 'pair', boards: timing }]);
  assert.deepEqual(timing[0].steady.recv, { us: 2, calls: 1.5 });
  assert.ok(lines.some(s => s.startsWith('| factory | pair | b | All | 4.00 / 4.00 |')));
  assert.ok(lines.some(s => s.startsWith('| factory | pair | b | Steady | 5.00 / 5.00 |')));
  const single = qemuTimings(line('a', 1000, 3000, 111), boards.slice(0, 1), 1000);
  assert.equal(single[0].steady, null);
  assert.equal(timingMarkdown([{ boards: single }]).filter(x => x.includes('| Steady |')).length, 0);
  assert.throws(() => qemuTimings(log, boards, 3000), /Incomplete/);
  assert.throws(() => qemuTimings(log + '\n' + log, boards, 2000), /Discontinuous/);
  assert.throws(() => qemuTimings(log.replace('"instructions":900', '"instructions":899'), boards, 2000), /Instruction mismatch/);
});

function trace(rate) {
  return Array.from({ length: 1000 }, (_, i) => ({
    ms: (i + 1) * 10, yawGimbal: rate * i, pitchGimbal: 0, z: i < 220 ? 0.16 : 0.2, roll: 0, pitch: 0,
  }));
}

test('unwraps world yaw and distinguishes idle shots from commanded fire', () => {
  const points = trace(0.03);
  const same = points.map(p => ({ ...p, yawGimbal: p.yawGimbal - Math.PI * 2 }));
  assert.ok(compareTraces(points, same).maxYawDeg < 1e-9);
  const motion = motionMetrics(points, [4549, 7400, 7401, 8045]);
  assert.equal(motion.beforeTrigger, 2);
  assert.ok(motion.patrolDeg > 171 && motion.patrolDeg < 173);
  assert.ok(Math.abs(motion.riseMm - 40) < 1e-10);
  const shifted = [...same];
  shifted[25] = { ...shifted[25], ms: 270 };
  assert.throws(() => compareTraces(points, shifted));
});

test('factory checks detect lost referee ID even with shots and valid CDC streams', () => {
  const expected = { factoryPatrolDeg: 120, cdcPorts: 2 };
  const result = { motion: motionMetrics(trace(0.03), [8100]), firmwareSet: 'factory',
    cdc: [{}, {}], finalSecondMaxTiltRad: 0.01, finalSecondGroundedFraction: 1, shots: 18 };
  checkMotion(result, expected);
  result.motion.beforeTrigger = 1;
  assert.throws(() => checkMotion(result, expected), /before the trigger/);
  result.motion.beforeTrigger = 0;
  result.motion.patrolDeg = 0;
  assert.throws(() => checkMotion(result, expected), /patrol/);
  result.firmwareSet = 'original';
  checkMotion(result, expected);
  assert.throws(() => checkMotion(result, { ...expected, minRiseMm: 55 }), /stand up/);
});

test('diagnostic rows retain measured execution, per-phase cost and uncapped steady speed', () => {
  const cold = Array(1000).fill(10);
  assert.equal(steadyStepStats(cold), null);
  const steadySteps = steadyStepStats([...cold, ...Array.from({length: 100}, (_, i) => (100 - i) / 100)]);
  assert.deepEqual(steadySteps, { p50Ms: .5, p95Ms: .95, p99Ms: .99 });
  const row = {
    startupMs: 58, firstSecondMs: 830, steadySteps, emulatorCpuCores: [.93, .87],
    firmwareSet: 'repository', profile: 'pair', backend: 'qemu', rtf: 1.6, steadyRtf: 2.1,
    range: [1.5, 1.7], relative: 'repository/pair/qemu/2', p50Ms: 0.4, p95Ms: 0.8, p99Ms: 1.5,
    jitterMs: 0.35, overrunPct: 4, firstCanMs: 666, rssStartMiB: 52, rssEndMiB: 60, runtimeMiB: 8,
    hostCpuCores: .2, allocatedBytesPerStep: 4096,
    boards: [{ boardId: 'a', instructions: 251200000 }, { boardId: 'b', instructions: 10000 }],
    waitForCanMs: 0.06, physicsMs: 0.03, waitForStateMs: 0.53, cpuCores: 1.8,
  };
  const report = summaryMarkdown({ cpu: 'cpu', rid: 'test', steps: 10000, repeat: 3 }, [row], []);
  assert.ok(report.some(line => line.includes('| 52.0 / 60.0 |')));
  assert.ok(report.some(line => line.endsWith('| 58.0 | 830.0 | 0.500 / 0.950 / 0.990 | 0.930 + 0.870 |')));
  const links = [...report.join('\n').matchAll(/\]\(([^)]+)\)/g)].map(m => m[1]);
  assert.deepEqual(links, ['./repository/pair/qemu/2/result.json', './runs.json', './environment.json', './summary.json']);
  assert.ok(report.includes('| repository | pair | qemu | 2.100 | a 251.20, b 0.01 | 0.060 | 0.030 | 0.530 | 1.800 | 0.200 | 4096 |'));
  assert.ok(!report.some(line => line.includes('After the first 1,000')));
  const steady = { steps: 9000, boards: [{ boardId: 'a', instructions: 200000000 }],
    waitForCanMs: 0.034, physicsMs: 0.0225, waitForStateMs: 0.121 };
  const split = summaryMarkdown({ cpu: 'cpu', rid: 'test', steps: 10000, repeat: 3 }, [{ ...row, steady }], []);
  assert.ok(split.includes('| repository | pair | qemu | 9000 | a 200.00 | 34.0 | 22.5 | 121.0 |'));
});

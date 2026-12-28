import assert from 'node:assert/strict';
import { test } from 'node:test';
import { motionMetrics, compareTraces, checkMotion, summaryMarkdown } from '../mcu-bench-stats.mjs';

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
  const row = {
    firmwareSet: 'repository', profile: 'pair', backend: 'qemu', rtf: 1.6, steadyRtf: 2.1,
    range: [1.5, 1.7], relative: 'repository/pair/qemu/2', p50Ms: 0.4, p95Ms: 0.8, p99Ms: 1.5,
    jitterMs: 0.35, overrunPct: 4, firstCanMs: 666, peakRssMiB: 60, runtimeMiB: 8,
    boards: [{ boardId: 'a', instructions: 251200000 }, { boardId: 'b', instructions: 10000 }],
    waitForCanMs: 0.06, physicsMs: 0.03, waitForStateMs: 0.53, cpuCores: 1.8,
  };
  const report = summaryMarkdown({ cpu: 'cpu', rid: 'test', steps: 10000, repeat: 3 }, [row], []);
  assert.ok(report.includes('| repository | pair | qemu | 2.100 | a 251.20, b 0.01 | 0.060 | 0.030 | 0.530 | 1.800 |'));
});

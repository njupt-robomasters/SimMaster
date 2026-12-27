import assert from 'node:assert/strict';
import { test } from 'node:test';
import { motionMetrics, compareTraces, checkMotion } from '../mcu-bench-stats.mjs';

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

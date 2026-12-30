import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const degrees = radians => radians * 180 / Math.PI;
const angularDifference = (a, b) => Math.atan2(Math.sin(a - b), Math.cos(a - b));

export function motionMetrics(trace, shotTimesMs) {
  const at = ms => {
    const point = trace[ms / 10 - 1];
    assert.equal(point?.ms, ms, 'Missing 100 Hz trace sample');
    return point;
  };
  function travel(from, to) {
    let previous = at(from), angle = 0;
    for (let time = from + 10; time <= to; time += 10) {
      const point = at(time);
      angle += Math.abs(angularDifference(point.yawGimbal, previous.yawGimbal));
      previous = point;
    }
    return degrees(angle);
  }
  const folded = at(1800), ready = at(4400), aimed = at(5300);
  return {
    folded, ready, aimed, final: trace.at(-1),
    riseMm: 1000 * (ready.z - folded.z),
    patrolDeg: travel(3000, 4000),
    aimTravelDeg: travel(4400, 5300),
    aimDeltaDeg: degrees(angularDifference(aimed.yawGimbal, ready.yawGimbal)),
    pitchDeltaDeg: degrees(aimed.pitchGimbal - ready.pitchGimbal),
    beforeTrigger: shotTimesMs.filter(ms => ms <= 7400).length,
    traceSha256: createHash('sha256').update(JSON.stringify(trace)).digest('hex'),
  };
}

// The same wheel command and vision stream can fire even if the referee ID is
// missing. Require observable firmware-side behavior as well as host TX counts.
export function checkMotion(result, expected) {
  const m = result.motion;
  assert.ok(m.aimTravelDeg >= 45, 'No yaw response to VT13');
  assert.ok(result.shots > m.beforeTrigger, 'No shots after the trigger');
  assert.ok(result.finalSecondGroundedFraction >= 0.8, 'Unstable ground contact');
  assert.ok(degrees(result.finalSecondMaxTiltRad) < 5, 'Robot did not settle upright');
  if (expected.minRiseMm) assert.ok(m.riseMm >= expected.minRiseMm, 'Robot did not stand up');
  if (result.firmwareSet === 'factory') {
    assert.equal(m.beforeTrigger, 0, 'Factory firmware fired before the trigger');
    if (expected.factoryPatrolDeg) assert.ok(m.patrolDeg >= expected.factoryPatrolDeg,
      'Missing autonomous patrol. Check the referee robot ID and CAN fragment ordering.');
    if (expected.factoryGraphics) assert.ok(result.graphics > 0, 'Missing 2027 custom UI');
  }
}

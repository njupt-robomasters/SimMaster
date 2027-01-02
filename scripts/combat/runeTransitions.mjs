import assert from 'node:assert/strict';

const initial = { angle: 0.2, time: 0, amplitude: 0.87, frequency: 1.93, direction: 1 };
const pairs = [0b00101, 0b01010, 0b10001, 0b01001, 0b10100];
const firstHit = 36;
const secondHit = firstHit + 32; // Impact while a 24 m/s shot can still meet the deadline at this range.
const newGroup = firstHit + 60 + 9; // 1 s pair window, then 150 ms blanking at 60 Hz.

/** Replay referee mask transitions; the browser test covers the live shot and its effect. */
export function runeTransitions(m) {
  const aim = new m.WebSimpleAutoAim();
  const pivot = m.vec3(7, 14.5, 1);
  const center = m.buildPowerRuneTarget('red', initial, pairs[0]).position;
  const forward = m.normalizeVec3(m.subVec3(center, pivot));
  let yaw = Math.atan2(forward.y, forward.x);
  let pitch = Math.asin(forward.z);
  let remaining;
  return (frame, update) => {
    const time = frame / 60;
    const phase = frame % newGroup;
    const motion = { ...initial, time, angle: m.runeMotionAngleAt(initial, time) };
    const pair = pairs[Math.floor(frame / newGroup) % pairs.length];
    if (phase === 0) remaining = pair;
    if (phase === secondHit) remaining = 0;
    const deadline = phase < firstHit ? 2.5 - phase / 60 : Math.max(0, 1 - (phase - firstHit) / 60);
    const bore = m.directionFromYawPitch(yaw, pitch);
    const sample = phase === firstHit ? 'secondBlade' : phase === 0 ? 'newGroup' : null;
    const output = update(aim, {
      dtSec: 1 / 60, active: true, shooterId: 3, currentYawRad: yaw, currentPitchRad: pitch,
      cameraPosition: pivot, cameraForward: forward, gimbalPivot: pivot,
      muzzlePosition: m.addVec3(pivot, m.scaleVec3(bore, 0.27)),
      barrelLengthM: 0.27, projectileSpeedMps: 24, fovDeg: 70, minPitchRad: -0.6, maxPitchRad: 0.6,
      targets: [
        m.buildBaseTarget('blue', 1, true),
        m.buildOutpostTarget('blue', time * 0.8 * Math.PI, 0.8 * Math.PI, true),
        m.buildPowerRuneTarget('red', motion, remaining, deadline, !remaining),
      ],
    }, sample);
    yaw = output.nextYawRad;
    pitch = output.nextPitchRad;
    const { lockedTargetId, lockedArmorId, firePermitted } = output.telemetry;
    assert.equal(lockedTargetId, 12);
    if (remaining) {
      assert.ok(lockedArmorId !== null && (remaining & (1 << lockedArmorId)), 'locked an unlit blade');
      if (phase === firstHit - 1) remaining &= ~(1 << lockedArmorId);
    } else {
      assert.equal(firePermitted, false, 'blanking must inhibit firing');
    }
    return output;
  };
}

export const groupFrames = newGroup;
export function verifyTransitions(before, after) {
  const runs = [before, after].map(runeTransitions);
  const counts = { secondBlade: 0, newGroup: 0 };
  let maxImpactDeltaMm = 0;
  const frames = groupFrames * pairs.length;
  for (let n = 0; n < frames; n++) {
    const [ref, actual] = runs.map((next, index) => next(n, (aim, input, sample) => {
      if (index && sample) counts[sample]++;
      return aim.update(input);
    }));
    for (const key of ['locked', 'lockedTargetId', 'lockedArmorId', 'firePermitted']) {
      assert.equal(actual.telemetry[key], ref.telemetry[key], 'rune transition frame ' + n + ' ' + key);
    }
    assert.equal(!!actual.solution, !!ref.solution);
    if (!actual.solution) continue;
    const mm = 1000 * after.distanceVec3(actual.solution.predictedHitPosition, ref.solution.predictedHitPosition);
    assert.ok(mm < 1, 'rune transition shifted ' + mm + ' mm');
    maxImpactDeltaMm = Math.max(maxImpactDeltaMm, mm);
  }
  return { frames, ...counts, maxImpactDeltaMm };
}

// A shot already in flight can still land after it is too late to fire another.
// Place the shooter near the half-second flight boundary with the outpost also visible.
export function checkRuneInFlight(m, bounds, speed) {
  const aim = new m.WebSimpleAutoAim();
  const engine = new m.BallisticsEngine();
  engine.configureArena('rmuc2027_7v7');
  const pivot = m.vec3(4.6, 14.0, 1);
  const center = m.buildPowerRuneTarget('red', initial, pairs[0]).position;
  const forward = m.normalizeVec3(m.subVec3(center, pivot));
  let yaw = Math.atan2(forward.y, forward.x), pitch = Math.asin(forward.z);
  let mask = pairs[0], expiry = 150, retryAt = 0;
  const shots = [], hits = [];
  for (let n = 0; n <= expiry + 9; n++) {
    const time = n / 60;
    const relit = n === expiry + 9;
    if (relit) mask = pairs[1];
    const motion = { ...initial, time, angle: m.runeMotionAngleAt(initial, time) };
    const targets = [
      m.buildBaseTarget('blue', 1, true),
      m.buildOutpostTarget('blue', time * 0.8 * Math.PI, 0.8 * Math.PI, true),
      m.buildPowerRuneTarget('red', motion, mask, relit ? 2.5 : Math.max(0, (expiry - n) / 60), !mask),
    ];
    const muzzle = () => m.addVec3(pivot, m.scaleVec3(m.directionFromYawPitch(yaw, pitch), 0.27));
    const out = aim.update({
      dtSec: 1 / 60, active: true, shooterId: 3, currentYawRad: yaw, currentPitchRad: pitch,
      cameraPosition: pivot, cameraForward: forward, gimbalPivot: pivot, muzzlePosition: muzzle(),
      barrelLengthM: 0.27, projectileSpeedMps: speed, minPitchRad: -0.6, maxPitchRad: 0.6,
      fovDeg: 70, suppressRuneFire: time < retryAt, targets,
    });
    yaw = out.nextYawRad;
    pitch = out.nextPitchRad;
    const { lockedTargetId, firePermitted } = out.telemetry;
    assert.equal(lockedTargetId, 12, 'lost rune at frame ' + n + ', ' + speed + ' m/s');
    if (!mask || time < retryAt) assert.equal(firePermitted, false);
    // Existing rounds travel up to this frame. The muzzle sample belongs at its end.
    const impacts = engine.step(1 / 60, targets, bounds);
    if (firePermitted && !relit) {
      shots.push(n);
      engine.spawnProjectile(3, muzzle(), m.directionFromYawPitch(yaw, pitch), speed);
      retryAt = time + out.solution.flightTimeSeconds + 0.15;
    }
    for (const hit of impacts) {
      assert.equal(hit.targetId, 12);
      assert.ok(mask & (1 << hit.armorId));
      if (!hits.length) expiry = n + 60;
      mask &= ~(1 << hit.armorId);
      retryAt = 0;
      const radiusMm = Math.hypot(hit.hitPosXMm, hit.hitPosYMm);
      assert.ok(radiusMm < 10, 'no-spread hit missed center by ' + radiusMm + ' mm');
      hits.push({ frame: n, plate: hit.armorId, radiusMm });
    }
  }
  assert.equal(shots.length, 2);
  assert.equal(hits.length, 2);
  assert.ok(hits[1].frame < expiry);
  return { speed, shots, hits };
}

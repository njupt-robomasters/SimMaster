import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Use one real field with an isolated structure so another structure cannot take the lock.
const readXml = name => readFileSync(new URL('../../assets/arenas/rmuc2027_7v7/physics/' + name + '.xml', import.meta.url), 'utf8');
const field = readXml('mujoco');
const props = readXml('props');
const pitchLimit = 34 * Math.PI / 180;
const spin = 0.8 * Math.PI;

export const structures = {
  base: { origin: [-5, 0, 0.78], opening: 1 },
  baseClosed: { origin: [-7, -1, 0.78], opening: 0 },
  outpost: { origin: [5, -7, 0.8], speed: spin },
  outpostNear: { origin: [0, -5, 0.78], speed: spin },
};

// Keep the four 17 mm timing cases stable. The comparison also checks both
// origins with 42 mm. Only the longer arc at the first origin clears the
// normal-speed threshold on the inclined plate.
const checks = {
  base: { ...structures.base, expectFire: false },
  baseClosed: { ...structures.baseClosed, expectFire: false },
  baseHeavy: { ...structures.base, heavy: true, expectFire: true },
  baseClosedHeavy: { ...structures.baseClosed, heavy: true, expectFire: false },
  outpost: { ...structures.outpost, expectFire: true },
  outpostNear: { ...structures.outpostNear, expectFire: true },
};

export function structureTracker(m, config) {
  const aim = new m.WebSimpleAutoAim();
  const collider = m.buildArenaColliderFromXml('rmuc2027_7v7', field, props);
  const pivot = m.vec3(...config.origin);
  const isBase = config.opening !== undefined;
  const heavy = config.heavy === true;
  const visible = (from, to, id) => collider.hasClearLineOfSight(from, to, id);
  let yaw;
  let pitch;
  return (frame, update) => {
    const target = isBase ? m.buildBaseTarget('blue', config.opening, true)
      : m.buildOutpostTarget('blue', frame * config.speed / 60, config.speed, true);
    const center = { ...target.position, z: isBase ? 1.077 : 1.42 };
    const forward = m.normalizeVec3(m.subVec3(center, pivot));
    yaw ??= Math.atan2(forward.y, forward.x);
    pitch ??= Math.asin(forward.z);
    const bore = m.directionFromYawPitch(yaw, pitch);
    const output = update(aim, {
      active: true, shooterId: heavy ? 1 : 3, isHeavy42mm: heavy, dtSec: 1 / 60, targets: [target], fovDeg: 45,
      currentYawRad: yaw, currentPitchRad: pitch, cameraPosition: pivot, cameraForward: forward,
      gimbalPivot: pivot, barrelLengthM: 0.27, projectileSpeedMps: heavy ? 16 : 24,
      muzzlePosition: m.addVec3(pivot, m.scaleVec3(bore, 0.27)),
      minPitchRad: -pitchLimit, maxPitchRad: pitchLimit, hasClearLineOfSight: visible,
    });
    yaw = output.nextYawRad;
    pitch = output.nextPitchRad;
    return output;
  };
}

export function compareStructures(before, after) {
  const results = {};
  const plain = (aim, input) => aim.update(input);
  for (const [name, config] of Object.entries(checks)) {
    const run = [before, after].map(m => structureTracker(m, config));
    let shotsAllowed = 0, locked = 0, maxImpactDeltaMm = 0;
    const plates = new Set();
    // One full revolution at 0.8 pi rad/s. Check the handovers, not just the last plate.
    const frames = 150;
    for (let frame = 0; frame < frames; frame++) {
      const [ref, actual] = run.map(next => next(frame, plain));
      const where = name + ' frame ' + frame;
      for (const key of ['locked', 'lockedTargetId', 'lockedArmorId', 'firePermitted']) {
        assert.equal(actual.telemetry[key], ref.telemetry[key], where + ' ' + key);
      }
      assert.equal(Boolean(actual.solution), Boolean(ref.solution), where + ' intercept');
      assert.ok(actual.solution && actual.telemetry.locked, where + ' lost the structure');
      assert.equal(actual.telemetry.lockedTargetId, config.speed ? 111 : 110, where + ' target');
      locked++;
      plates.add(actual.telemetry.lockedArmorId);
      if (actual.telemetry.firePermitted) shotsAllowed++;
      const delta = 1000 * after.distanceVec3(ref.solution.predictedHitPosition, actual.solution.predictedHitPosition);
      assert.ok(delta < 1, where + ' intercept shifted ' + delta + ' mm');
      maxImpactDeltaMm = Math.max(delta, maxImpactDeltaMm);
    }
    assert.equal(shotsAllowed > 0, config.expectFire, name + ' firing permission');
    if (config.speed) assert.equal(plates.size, 3, name + ' must track all three plates');
    else assert.deepEqual([...plates], [0], name + ' must track the upper center plate');
    results[name] = { frames, locked, shotsAllowed, plates: [...plates], maxImpactDeltaMm };
  }
  return results;
}

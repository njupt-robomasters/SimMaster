#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkRuneInFlight, verifyTransitions } from './runeTransitions.mjs';
import { compareStructures } from './structures.mjs';
import { combatEntry, loadScenario, newRun, repo } from './source.mjs';

const [, , before, after = 'HEAD'] = process.argv;
if (!before) throw new Error('Usage: node scripts/combat/verify.mjs <baseline> [candidate|worktree]');
const run = newRun();
const old = await loadScenario(run, 'before', before, combatEntry);
const current = await loadScenario(run, 'after', after, combatEntry);
const m = current.mod;
const { vec3, addVec3, scaleVec3, normalizeVec3, subVec3, directionFromYawPitch } = m;
const motion = { angle: 0.2, time: 0, amplitude: 0.87, frequency: 1.93, direction: 1 };
function targets(time, mask = 5) {
  return [
    m.buildBaseTarget('blue', 1, true),
    m.buildOutpostTarget('blue', time * 1.5, 1.5, true),
    m.buildPowerRuneTarget('red', { ...motion, time, angle: motion.angle + time }, mask, 2.5),
  ];
}

const assets = join(repo, 'assets', 'arenas');
function arena(impl, id) {
  const read = (file) => readFileSync(join(assets, id, 'physics', file), 'utf8');
  const collider = id ? impl.buildArenaColliderFromXml(
    id, read('mujoco.xml'), id === 'rmuc2027_7v7' ? read('props.xml') : undefined,
  ) : null;
  return { halfWidthX: 14, halfDepthY: 7.5, minX: 0, maxX: 28, minY: 0, maxY: 15, collider };
}

function robot(time) {
  return {
    ...m.buildOutpostTarget('blue', time * 13, 13, true),
    targetId: 103,
    kind: 'robot-armor',
    position: vec3(11, 6.5 - 4 * time, 0.3),
    linearVelocity: vec3(0, -4, 0),
  };
}

function compareShots(id) {
  const engines = [old.mod, current.mod].map((impl) => {
    const engine = new impl.BallisticsEngine();
    if (id) engine.configureArena(id);
    return { engine, bounds: arena(impl, id) };
  });
  const active = [...targets(0), robot(0)];
  let shotCount = 0;
  let checked = 0;
  let hits = 0;
  const shoot = (pos, dir, speed, ammo) => {
    for (const { engine } of engines) {
      const p = engine.spawnProjectile(3, pos, dir, speed, ammo);
      p.substepRemainderSeconds = (shotCount % 4) * 0.0002;
    }
    shotCount++;
  };
  for (const target of active) {
    for (const plate of target.armorPlates) {
      const { center, normal, right } = m.predictArmorPlateFrame(target, plate, 0);
      for (const offset of [0, plate.widthM / 2, -plate.widthM / 2 - 0.011]) {
        const from = addVec3(center, scaleVec3(right, offset));
        for (const sign of [-1, 1]) {
          shoot(addVec3(from, scaleVec3(normal, 0.26 * sign)), scaleVec3(normal, -sign), 24, '17mm');
          shoot(addVec3(from, scaleVec3(normal, 0.29 * sign)), scaleVec3(normal, -sign), 16, '42mm');
        }
      }
    }
  }
  // Horizontal wall returns and rolling/falling rounds exercise several trajectories within one frame.
  shoot(vec3(0.1, 7.5, 0.3), vec3(-1, 0, 0), 35, '17mm');
  shoot(vec3(13, 6.5, 0.04), vec3(-1, 0, -0.3), 7, '42mm');
  shoot(vec3(27.75, 14.2, 0.55), vec3(0, 1, 0), 30, '17mm');
  let time = 0;
  for (const dt of [0.0004, 0.0007, 0.0029, 0.0075, 0.0106, 0.0167, 0.0245, 0.036, 0.091, 0.25, 0.032, 0.2]) {
    time += dt;
    const snapshot = [...targets(time), robot(time)];
    const events = engines.map(({ engine, bounds }) => engine.step(dt, snapshot, bounds));
    const message = (id || 'box') + ' at simulation step ' + time;
    assert.deepEqual(events[1], events[0], message);
    const [a, b] = engines.map(({ engine }) => engine.activeProjectiles);
    assert.equal(b.length, a.length, message);
    for (let i = 0; i < a.length; i++) assert.deepEqual(b[i], a[i], message + ', shot ' + a[i].id);
    checked += a.length;
    hits += events[0].length;
  }
  return { arena: id || 'box', shotCount, checked, hits };
}

function compareAim() {
  const origin = vec3(7, 14.5, 1);
  const forward = normalizeVec3(subVec3(targets(0)[2].position, origin));
  const aimers = [old.mod, current.mod].map((impl) => ({
    aim: new impl.WebSimpleAutoAim(), yaw: -Math.PI * 0.25, pitch: 0.2,
  }));
  let maxImpactDeltaMm = 0;
  let maxTenRingMissMm = 0;
  let checked = 0;
  for (const mask of [5, 1, 0, 12, 8, 0, 17, 16]) {
    for (let f = 0; f < 5; f++) {
      const frameTargets = targets(checked++ / 60, mask);
      const [ref, actual] = aimers.map((state) => {
        const bore = directionFromYawPitch(state.yaw, state.pitch);
        const result = state.aim.update({
          active: true, dtSec: 1 / 60, shooterId: 3, currentYawRad: state.yaw, currentPitchRad: state.pitch,
          cameraPosition: origin, cameraForward: forward, muzzlePosition: addVec3(origin, scaleVec3(bore, 0.27)),
          gimbalPivot: origin, barrelLengthM: 0.27, projectileSpeedMps: 25,
          minPitchRad: -0.6, maxPitchRad: 1.2, fovDeg: 70, targets: frameTargets,
        });
        state.yaw = result.nextYawRad;
        state.pitch = result.nextPitchRad;
        return result;
      });
      const why = 'lit ' + mask + ', frame ' + checked;
      for (const key of ['locked', 'lockedTargetId', 'lockedArmorId', 'firePermitted']) {
        assert.equal(actual.telemetry[key], ref.telemetry[key], why + ', ' + key);
      }
      if (!ref.solution) continue;
      const sol = actual.solution;
      const delta = m.distanceVec3(ref.solution.predictedHitPosition, sol.predictedHitPosition) * 1000;
      maxImpactDeltaMm = Math.max(delta, maxImpactDeltaMm);
      assert.ok(delta < 1, why + ', intercept shifted ' + delta + ' mm');
      const dir = directionFromYawPitch(sol.yawRad, sol.pitchRad);
      const hit = m.willBallisticShotHit({
        shooterId: 3, projectileSpeedMps: 25, muzzlePosition: addVec3(origin, scaleVec3(dir, 0.27)),
        muzzleForward: dir, targets: frameTargets,
      });
      assert.equal(hit?.targetId, 12, why);
      maxTenRingMissMm = Math.max(maxTenRingMissMm, Math.hypot(hit.localXM, hit.localYM) * 1000);
    }
  }
  assert.ok(maxTenRingMissMm < 1, 'Aim error ' + maxTenRingMissMm + ' mm');
  return { checked, maxImpactDeltaMm, maxTenRingMissMm };
}

console.log(JSON.stringify({
  baseline: old.hash, candidate: current.hash,
  shots: ['', 'rmuc2027_7v7', 'rmul2027_3v3', 'rmul2027_1v1', 'lab_flat'].map(compareShots),
  aim: compareAim(),
  runeTransitions: verifyTransitions(old.mod, current.mod),
  runeInFlight: [24, 25].map(speed => checkRuneInFlight(m, arena(m, 'rmuc2027_7v7'), speed)),
  structures: compareStructures(old.mod, current.mod),
}, null, 2));

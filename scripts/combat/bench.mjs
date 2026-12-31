#!/usr/bin/env node
import assert from 'node:assert/strict';
import { closeSync, existsSync, mkdirSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import { cpus, platform, arch } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { assertCoalesced, combatSeats, roomEntry, runRoom, seatsEntry } from './room.mjs';
import { groupFrames, runeTransitions } from './runeTransitions.mjs';
import { structures, structureTracker } from './structures.mjs';
import { combatEntry, loadScenario, newRun, repo } from './source.mjs';

const [, , exclusive, before, after = 'HEAD'] = process.argv;
if (exclusive !== '--exclusive' || !before) {
  throw new Error('On an idle machine: node scripts/combat/bench.mjs --exclusive <baseline> [candidate]');
}

const root = join(repo, 'tmp', 'combat');
mkdirSync(root, { recursive: true });
const lock = join(root, 'exclusive.lock');
const fd = openSync(lock, 'wx');
writeFileSync(fd, String(process.pid));
closeSync(fd);
process.once('exit', () => unlinkSync(lock));
process.once('SIGTERM', () => process.exit(143));
process.once('SIGINT', () => process.exit(130));

function distribution(samples) {
  const ordered = samples.slice().sort((a, b) => a - b);
  const at = fraction => ordered[Math.ceil(fraction * ordered.length) - 1];
  return { samples: samples.length, medianMs: at(0.5), p95Ms: at(0.95) };
}

function targetGroup(m, time, mask) {
  const motion = { angle: 0.2 + time, time, amplitude: 0.87, frequency: 1.93, direction: 1 };
  return [
    m.buildBaseTarget('blue', 1, true),
    m.buildOutpostTarget('blue', time * 1.5, 1.5, true),
    m.buildPowerRuneTarget('red', motion, mask, 2.5),
  ];
}

function track(m, fovDeg, mask, pending) {
  const origin = m.vec3(7, -7, 1);
  const cameraForward = m.normalizeVec3(m.subVec3(targetGroup(m, 0, mask)[2].position, origin));
  const aim = new m.WebSimpleAutoAim();
  let yaw = Math.PI * 0.75;
  let pitch = 0.2;
  return (frame, readings) => {
    const bore = m.directionFromYawPitch(yaw, pitch);
    const request = {
      dtSec: 1 / 60, shooterId: 3, active: true, currentYawRad: yaw, currentPitchRad: pitch,
      cameraPosition: origin, cameraForward, muzzlePosition: m.addVec3(origin, m.scaleVec3(bore, 0.27)),
      gimbalPivot: origin, barrelLengthM: 0.27, minPitchRad: -0.6, maxPitchRad: 1.2,
      projectileSpeedMps: 25, fovDeg, targets: targetGroup(m, frame / 60, mask), suppressRuneFire: pending,
    };
    const start = performance.now();
    const output = aim.update(request);
    const elapsed = performance.now() - start;
    assert.equal(output.telemetry.lockedTargetId, 12);
    assert.ok(output.solution, 'expected a live rune solution');
    yaw = output.nextYawRad;
    pitch = output.nextPitchRad;
    readings?.push(elapsed);
    return output;
  };
}

function volley(m) {
  const bounds = { halfWidthX: 14, halfDepthY: 7.5 };
  const targets = targetGroup(m, 0.2, 5);
  const rune = targets[2];
  const plates = rune.armorPlates.map(plate => m.predictArmorPlateFrame(rune, plate, 0));
  return (_frame, readings) => {
    const engine = new m.BallisticsEngine();
    for (let i = 0; i < 512; i++) {
      const { center, normal, right, up } = plates[i % plates.length];
      const start = m.addVec3(center, m.scaleVec3(normal, 0.12 + (i % 8) * 0.04));
      const horizontal = m.scaleVec3(right, ((i * 13) % 41 - 20) * 0.018);
      const vertical = m.scaleVec3(up, ((i * 19) % 37 - 18) * 0.016);
      engine.spawnProjectile(3, m.addVec3(start, m.addVec3(horizontal, vertical)), m.scaleVec3(normal, -1), 24);
    }
    const start = performance.now();
    const hits = engine.step(1 / 60, targets, bounds);
    const elapsed = performance.now() - start;
    readings?.push(elapsed);
    return { hits, shots: engine.activeProjectiles };
  };
}

function paired(modules, build, warmup, samplesPerBlock, check) {
  const values = [[], []];
  const last = [];
  // Reverse order for the second block to reduce bias from JIT and temperature drift.
  for (const index of [0, 1, 1, 0]) {
    const next = build(modules[index]);
    for (let frame = 0; frame < warmup + samplesPerBlock; frame++) {
      last[index] = next(frame, frame < warmup ? null : values[index]);
    }
  }
  check(...last);
  const [baseline, candidate] = values.map(distribution);
  return { baseline, candidate, speedup: baseline.medianMs / candidate.medianMs };
}

const run = newRun();
// Historical CPU baselines can predate the star transport. Always compare combat and seats.
const baseline = await loadScenario(run, 'baseline', before, source =>
  combatEntry + (existsSync(join(source, 'net', 'IRoomTransport.ts')) ? roomEntry : seatsEntry));
const candidate = await loadScenario(run, 'candidate', after, combatEntry + roomEntry);
const modules = [baseline.mod, candidate.mod];
const seats = combatSeats(baseline.mod);
assert.deepEqual(combatSeats(candidate.mod), seats);
const tracking = (fov, mask = 1, pending = false) => paired(
  modules, m => track(m, fov, mask, pending), 30, 90,
  (old, current) => {
    assert.equal(current.telemetry.lockedArmorId, old.telemetry.lockedArmorId);
    assert.equal(current.telemetry.firePermitted, pending ? false : old.telemetry.firePermitted);
  },
);

function measureRuneTransitions() {
  const values = { secondBlade: [[], []], newGroup: [[], []] };
  for (const index of [0, 1, 1, 0]) {
    const next = runeTransitions(modules[index]);
    for (let frame = 0; frame < groupFrames * 16; frame++) {
      next(frame, (aim, input, sample) => {
        if (frame < groupFrames || !sample) return aim.update(input);
        const start = performance.now();
        const output = aim.update(input);
        values[sample][index].push(performance.now() - start);
        return output;
      });
    }
  }
  return Object.fromEntries(Object.entries(values).map(([phase, blocks]) => {
    const [baseline, candidate] = blocks.map(distribution);
    return [phase, { baseline, candidate, speedup: baseline.medianMs / candidate.medianMs }];
  }));
}

function measureStructure(config) {
  return paired(modules, m => {
    const next = structureTracker(m, config);
    return (frame, readings) => next(frame, (aim, input) => {
      const start = performance.now();
      const output = aim.update(input);
      const elapsed = performance.now() - start;
      readings?.push(elapsed);
      return output;
    });
  }, 30, 150, (old, current) => {
    assert.equal(current.telemetry.lockedArmorId, old.telemetry.lockedArmorId);
    assert.equal(current.telemetry.firePermitted, old.telemetry.firePermitted);
  });
}

const report = {
  baseline: baseline.hash, candidate: candidate.hash,
  system: { node: process.version, os: platform(), arch: arch(), cpu: cpus()[0]?.model },
  aim45: tracking(45), aim70: tracking(70), aim70Dual: tracking(70, 5), aim70Pending: tracking(70, 5, true),
  runeTransitions: measureRuneTransitions(),
  structures: Object.fromEntries(Object.entries(structures).map(([k, v]) => [k, measureStructure(v)])),
  volley512: paired(modules, volley, 15, 50, (old, current) => {
    assert.ok(old.hits.length > 0);
    assert.deepEqual(current, old, 'the measured shots or hit events diverged');
  }),
};
report.room = {
  baseline: baseline.mod.createRoomBus ? await runRoom(baseline.mod, seats, 10) : null,
  candidate: await runRoom(candidate.mod, seats, 10),
};
const path = join(run, 'results.json');
writeFileSync(path, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ path, ...report }, null, 2));
assertCoalesced(report.room.candidate);
assert.ok(report.aim70.candidate.medianMs < 1.5, '70 degree tracking exceeded the 1.5 ms target');
assert.ok(report.aim70.speedup > 1 && report.volley512.speedup > 1, 'expected lower median CPU times');

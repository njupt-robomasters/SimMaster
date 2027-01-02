#!/usr/bin/env node
// Measure the installed Engine through the same 100 Hz scope and VT13 controls as Electron.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { usbDevice } from './engine-usb.mjs';
import { startEngine } from './engine-contract.mjs';
import { firmwareSets, lab, scenarioImages, seedFirmwareSlot, stringOption, writeJson } from './mcu-lab.mjs';
import { checkMotion, motionMetrics } from './mcu-bench-stats.mjs';

const settings = lab('mcu-bench', {
  steps: stringOption, mips: stringOption, repeat: stringOption, 'both-firmware': { type: 'boolean' },
});
const { values, out, scenarios, engine, assets } = settings;
const steps = Number(values.steps ?? 10000);
const repeat = Number(values.repeat ?? 1);
const mips = Number(values.mips ?? 0);
assert.ok(Number.isInteger(steps) && steps >= 10 && steps <= 1000000 && steps % 10 === 0);
assert.ok(Number.isInteger(repeat) && repeat >= 1 && repeat <= 99);
assert.ok(Number.isInteger(mips) && mips >= 0 && mips <= 10000);

const inputs = [
  [0, { mode: 0 }], [1800, { mode: 1 }], [2200, { mode: 1, pause: true }], [2340, { mode: 1 }],
  [4500, { mode: 1, leftX: .24 }], [4900, { mode: 1 }], [5000, { mode: 1, leftY: .18 }],
  [5200, { mode: 1 }], [5500, { mode: 2 }],
  [7400, { mode: 2, mouseLeft: true }], [9200, { mode: 2 }],
];

// Existing MiniPC test packet for the simulated firmware's authorization input.
function visionFixture() {
  const packet = Buffer.alloc(17);
  packet.set([0xa1, 1, 1]);
  packet.writeFloatLE(-20, 3);
  packet.writeFloatLE(3, 11);
  let crc = 0xffff;
  for (const byte of packet.subarray(0, 15)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; ++bit) crc = (crc >> 1) ^ ((crc & 1) ? 0xa001 : 0);
  }
  packet.writeUInt16LE(crc, 15);
  return packet;
}

async function run(scenario, set, attempt) {
  const { profile, robotId, boards, expected } = scenarioImages(scenario, set);
  const work = path.join(out, set.name, profile, String(attempt));
  fs.mkdirSync(work, { recursive: true });
  if (set.dir !== '-') for (const board of boards) {
    seedFirmwareSlot(path.join(work, 'config', 'robots', profile, 'boards', board.boardId), board.elf);
  }
  const host = await startEngine(engine, work, ['--assets-dir', assets], 60000 + steps * 5);
  try {
    const client = await host.connect(await host.session(), 'benchmark');
    await client.call('engine.hello', client.hello, 'engine.welcome');
    const arena = { profileId: profile, robotId, arenaId: 'lab_flat' };
    const { match } = await client.call('sim.startArena', arena, 'engine.statePush');
    Object.assign(match.robots[0], { ammoRemaining: 200, chassisPowerLimitWatts: 80,
      chassisPowerWatts: 80, heatLimit: 240, coolingRate: 40, hasParticipated: true });
    client.send('sim.refereeSync', { ...match, stage: 4, phaseRemainingSeconds: 420 });
    client.send('mcu.scopeSubscribe', { enabled: true });
    const started = performance.now();
    const status = await client.call('mcu.startHil', {
      ...arena, boardId: values.board ?? boards[0].boardId, mips, publishHz: 100, gdbEnabled: false,
    }, 'mcu.hilStatus', 30000);
    assert.ok(status.running, status.error);
    const startupMs = performance.now() - started;
    // Firmware publishes its USB descriptors during startup. Wait before attaching
    // so that selecting the final device identity cannot disconnect our reader.
    const trace = [], shots = [], final = [];
    let pose, graphics = 0, index = 0, first;
    const nextSample = async () => {
      const frame = await client.take(m => m.type === 'mcu.hilPose' || m.type === 'engine.error', 'pose');
      assert.equal(frame.type, 'mcu.hilPose', frame.payload.message);
      pose = frame.payload;
      const ms = pose.mcuTimeUs / 1000;
      first ??= { ms, time: performance.now() };
      while (inputs[index]?.[0] <= ms) client.send('mcu.vt13', inputs[index++][1]);
      for (const sample of pose.scopeSamples ?? []) {
        assert.equal(sample.mcuTimeUs, (trace.length + 1) * 10000, 'Missing scope data');
        trace.push({ ms: sample.mcuTimeUs / 1000, z: sample.position.z,
          yawGimbal: sample.gimbalYawRad, pitchGimbal: sample.gimbalPitchRad });
      }
      if (pose.shots) for (const shot of pose.shots) shots.push(shot.mcuTimeUs / 1000 || ms);
      graphics = Math.max(graphics, pose.customUiGraphics?.length ?? 0);
      if (ms > steps - 1000) {
        const { x, y } = pose.orientation;
        final.push({ grounded: pose.isGrounded, tilt: Math.acos(Math.max(-1, 1 - 2 * (x*x + y*y))) });
      }
      assert.equal(pose.circuitBreakerTrips, 0);
      return ms;
    };
    while (trace.length * 10 < Math.min(1000, steps)) await nextSample();
    const sensors = await client.call('sensors.configure', { cdcSerialEnabled: true, usbipPort: 0 }, 'sensors.status');
    const nodes = sensors.serialNodes;
    assert.equal(nodes.length, expected.cdcPorts);
    let result;
    await usbDevice(sensors.usbipPort, '1-2', async transfer => {
      for (const i of nodes.keys()) await transfer(0, 0, undefined, [0x21, 0x22, 3, 0, 2*i, 0, 0, 0]);
      const packet = visionFixture();
      const vision = nodes.findIndex(node => node.peripheralName === scenario.visionPort);
      assert.ok(vision >= 0, 'Missing simulated vision serial port');
      let nextVision = 7400, nextRead = 2200;
      while (trace.length * 10 < steps) {
        const ms = await nextSample();
        if (ms >= nextRead && nextRead < 7200) {
          for (const i of nodes.keys()) {
            const received = await transfer(2 * (i + 1), 512);
            assert.ok(received.length > 0, nodes[i].peripheralName);
          }
          nextRead += 2000;
        }
        while (nextVision <= ms && nextVision < 9200) {
          await transfer(2 * (vision + 1), 0, packet);
          nextVision += 20;
        }
      }
      const elapsed = performance.now() - first.time;
      result = { profile, firmwareSet: set.name, attempt, steps, startupMs,
        rtf: (pose.mcuTimeUs / 1000 - first.ms) / elapsed, memoryMb: pose.memoryMb, loadPct: pose.loadPct,
        shots: shots.length, graphics, motors: pose.motors, boards: pose.boards,
        finalSecondGroundedFraction: final.filter(v => v.grounded).length / final.length,
        finalSecondMaxTiltRad: Math.max(...final.map(v => v.tilt)) };
      if (steps >= 10000) {
        result.motion = motionMetrics(trace, shots);
      }
    });
    writeJson(path.join(work, 'result.json'), result);
    if (result.motion) checkMotion(result, expected);
    return result;
  } finally { await host.stop(); }
}

const runs = [];
for (const set of firmwareSets(settings)) for (const scenario of scenarios) {
  for (let attempt = 1; attempt <= repeat; ++attempt) {
    const result = await run(scenario, set, attempt);
    runs.push(result);
    console.log(result.profile, result.firmwareSet, attempt, 'RTF', result.rtf.toFixed(3));
  }
}
writeJson(path.join(out, 'summary.json'), runs);
const rows = ['# QEMU + MuJoCo · ' + settings.rid, '',
  '| Firmware | Profile | Run | Steps | RTF | Startup ms | Load % | MiB | Shots |',
  '|---|---|---:|---:|---:|---:|---:|---:|---:|'];
for (const r of runs) rows.push('| ' + [r.firmwareSet, r.profile, r.attempt, r.steps, r.rtf.toFixed(3),
  r.startupMs.toFixed(1), r.loadPct.toFixed(1), r.memoryMb.toFixed(1), r.shots].join(' | ') + ' |');
fs.writeFileSync(path.join(out, 'summary.md'), rows.join('\n') + '\n');

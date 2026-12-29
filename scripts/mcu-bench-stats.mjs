import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

const degrees = radians => radians * 180 / Math.PI;
const angularDifference = (a, b) => Math.atan2(Math.sin(a - b), Math.cos(a - b));

export function steadyStepStats(samplesMs) {
  if (samplesMs.length <= 1000) return null;
  const sorted = samplesMs.slice(1000).sort((a, b) => a - b);
  const percentile = p => sorted[Math.ceil(sorted.length * p) - 1];
  return { p50Ms: percentile(.5), p95Ms: percentile(.95), p99Ms: percentile(.99) };
}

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
  assert.equal(result.cdc.length, expected.cdcPorts, 'Missing CDC endpoint');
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

export function compareTraces(a, b) {
  assert.equal(a.length, b.length);
  assert.ok(a.length > 0);
  let yaw = 0, maxYaw = 0, maxHeight = 0, maxTilt = 0, maxPitch = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    assert.equal(x.ms, y.ms);
    const error = Math.abs(angularDifference(x.yawGimbal, y.yawGimbal));
    yaw += error;
    maxYaw = Math.max(maxYaw, error);
    maxHeight = Math.max(maxHeight, Math.abs(x.z - y.z));
    maxTilt = Math.max(maxTilt, Math.abs(x.roll - y.roll), Math.abs(x.pitch - y.pitch));
    maxPitch = Math.max(maxPitch, Math.abs(x.pitchGimbal - y.pitchGimbal));
  }
  return {
    points: a.length, yawMaeDeg: degrees(yaw / a.length), maxYawDeg: degrees(maxYaw),
    maxHeightMm: 1000 * maxHeight, maxChassisAngleDeg: degrees(maxTilt), maxPitchDeg: degrees(maxPitch),
  };
}

export function summaryMarkdown(machine, rows, comparisons) {
  const lines = [
    '# MCU HIL', '',
    `${machine.cpu} · ${machine.rid} · ${machine.steps} × 1 ms · ${machine.repeat} run(s) per backend. The selected run has the median RTF.`,
    '', 'RTF includes the entire unpaced input and physics loop. Step percentiles and population σ use wall times of RobotHardware.Tick.',
    'First CAN starts at emulator launch after loading the physics world and ends at the first firmware CAN batch. Summed emulator RSS is sampled before and after the timed loop. Runtime size sums installed regular files.',
    '', '| Firmware | Profile | Backend | RTF (range) | Speedup | P50 / P95 / P99 ms | σ ms | >1 ms | First CAN ms | RSS start / end MiB | Runtime MiB |',
    '|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (const r of rows) {
    const step = [r.p50Ms, r.p95Ms, r.p99Ms].map(x => x.toFixed(3)).join(' / ');
    const link = './' + r.relative.replaceAll('\\', '/') + '/result.json';
    const range = r.range.map(x => x.toFixed(3)).join('–');
    const rss = [r.rssStartMiB, r.rssEndMiB].map(v => v >= 0 ? v.toFixed(1) : '—').join(' / ');
    lines.push(`| ${r.firmwareSet} | ${r.profile} | [${r.backend}](${link}) | ${r.rtf.toFixed(3)} (${range}) | ${r.speedup?.toFixed(2) ?? '—'} | ${step} | ${r.jitterMs.toFixed(3)} | ${r.overrunPct.toFixed(1)}% | ${r.firstCanMs.toFixed(0)} | ${rss} | ${r.runtimeMiB.toFixed(1)} |`);
  }
  lines.push('', '## Where the time goes', '',
    'Steady RTF excludes the first simulated second. Other columns cover the entire loop. Instructions are counted in millions. CAN wait, host update and state wait are consecutive mean times inside the session. Guest execution overlaps the host update.',
    '', '| Firmware | Profile | Backend | Steady RTF | Instructions (M) | CAN wait ms | Host update ms | State wait ms | Emulator cores | Host cores | Host B/step |',
    '|---|---|---|---:|---|---:|---:|---:|---:|---:|---:|');
  for (const r of rows) {
    const executed = r.boards.map(b => b.boardId + ' ' + (b.instructions / 1e6).toFixed(2)).join(', ');
    const phases = [r.waitForCanMs, r.physicsMs, r.waitForStateMs, r.cpuCores, r.hostCpuCores].map(v => v.toFixed(3));
    phases.push(r.allocatedBytesPerStep.toFixed(0));
    lines.push(`| ${r.firmwareSet} | ${r.profile} | ${r.backend} | ${r.steadyRtf?.toFixed(3) ?? '—'} | ${executed} | ${phases.join(' | ')} |`);
  }
  lines.push('', '## Launch and steady timing', '',
    'Launch includes the Wire handshake and device setup. First second covers the first 1,000 ticks after launch. Steady step percentiles exclude those ticks. CPU values are average logical cores over the full timed loop, in process launch order.',
    '', '| Firmware | Profile | Backend | Launch ms | First second ms | Steady P50 / P95 / P99 ms | MCU cores by process |',
    '|---|---|---|---:|---:|---:|---:|');
  for (const r of rows) {
    const p = r.steadySteps;
    const stats = p ? [p.p50Ms, p.p95Ms, p.p99Ms].map(v => v.toFixed(3)).join(' / ') : '—';
    const cpu = r.emulatorCpuCores.map(v => v.toFixed(3)).join(' + ');
    lines.push(`| ${r.firmwareSet} | ${r.profile} | ${r.backend} | ${r.startupMs.toFixed(1)} | ${r.firstSecondMs?.toFixed(1) ?? '—'} | ${stats} | ${cpu} |`);
  }
  if (rows.some(r => r.steady)) {
    lines.push('', '### After the first 1,000 steps', '',
      '| Firmware | Profile | Backend | Steps | Instructions (M) | CAN wait µs | Host update µs | State wait µs |',
      '|---|---|---|---:|---|---:|---:|---:|');
    for (const { firmwareSet, profile, backend, steady: s } of rows) {
      if (!s) continue;
      const counts = s.boards.map(b => b.boardId + ' ' + (b.instructions / 1e6).toFixed(2)).join(', ');
      const times = [s.waitForCanMs, s.physicsMs, s.waitForStateMs].map(ms => (1000 * ms).toFixed(1));
      lines.push('| ' + [firmwareSet, profile, backend, s.steps, counts, ...times].join(' | ') + ' |');
    }
  }
  lines.push('', '[All runs](./runs.json) · [Machine and runtime hashes](./environment.json) · [Full comparison](./summary.json)');
  if (!rows.some(r => r.motion)) return lines;
  lines.push('', '## Firmware observations', '',
    'Rise uses 1.8 s and 4.4 s. Patrol uses accumulated yaw travel from 3–4 s. Aim measures signed yaw and pitch changes from 4.4–5.3 s. The trigger and 90 vision commands start at 7.4 s. Shots include any movement before this point.',
    '', '| Firmware | Profile | Backend | MIPS | Rise mm | Last 1 s max tilt ° | Patrol ° | Aim yaw / pitch ° | Shots (early) | Motors | CDC bytes from firmware | Graphics | 0x0301 count / drops |',
    '|---|---|---|---|---:|---:|---:|---:|---:|---:|---|---:|---|');
  for (const r of rows.filter(r => r.motion)) {
    const m = r.motion;
    const ui = r.messages.find(x => x.id === '0x0301');
    const ports = r.cdc.map(c => c.boardId + '.' + c.peripheral + ' ' + c.bytesReceived).join(', ');
    lines.push(`| ${r.firmwareSet} | ${r.profile} | ${r.backend} | ${r.firmware.map(f => f.mips).join('+')} | ${m.riseMm.toFixed(2)} | ${degrees(r.finalSecondMaxTiltRad).toFixed(3)} | ${m.patrolDeg.toFixed(1)} | ${m.aimDeltaDeg.toFixed(2)} / ${m.pitchDeltaDeg.toFixed(2)} | ${r.shots} (${m.beforeTrigger}) | ${r.motors.filter(x => x.online).length}/${r.motors.length} | ${ports} | ${r.graphics} | ${ui?.count ?? 0} / ${ui?.dropped ?? 0} |`);
  }
  if (comparisons.length) {
    lines.push('', '## Aligned 100 Hz trajectories', '',
      '| Firmware | Profile | Pairs | Yaw MAE ° | Yaw max ° | Pitch max ° | Chassis angle max ° | Z max mm | QEMU − Renode shots |',
      '|---|---|---:|---:|---:|---:|---:|---:|---:|');
    for (const c of comparisons) lines.push(`| ${c.firmwareSet} | ${c.profile} | ${c.points} | ${c.yawMaeDeg.toFixed(3)} | ${c.maxYawDeg.toFixed(3)} | ${c.maxPitchDeg.toFixed(3)} | ${c.maxChassisAngleDeg.toFixed(3)} | ${c.maxHeightMm.toFixed(3)} | ${c.shotDifference} |`);
  }
  return lines;
}

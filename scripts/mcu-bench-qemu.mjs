import assert from 'node:assert/strict';

// The machine reports deltas every 1,000 completed steps. Different boards
// write to the same log. Check each stream against the final Wire counters.
export function qemuTimings(log, boards, steps) {
  const streams = new Map(boards.map(b => [b.boardId, []]));
  for (const line of log.split(/\r?\n/)) {
    const hit = /^\[([^\]]+)\] SIMMASTER_QEMU_PROFILE (.*)$/.exec(line);
    if (!hit) continue;
    const stream = streams.get(hit[1]);
    assert.ok(stream, 'Unexpected QEMU board ' + hit[1]);
    const record = JSON.parse(hit[2]);
    assert.equal(record.tick, (stream.length + 1) * 1000, 'Discontinuous QEMU profile ' + hit[1]);
    stream.push(record);
  }
  return boards.map(({ boardId, instructions }) => {
    const stream = streams.get(boardId);
    assert.equal(stream.length * 1000, steps, 'Incomplete QEMU profile ' + boardId);
    assert.equal(stream.reduce((sum, r) => sum + r.instructions, 0), instructions, 'Instruction mismatch ' + boardId);
    // The first bucket also covers the Wire handshake. In particular, a
    // blocked accept can otherwise look like 100 µs of recv per quantum.
    return { boardId, instructions, metrics: metricsFor(stream),
      steady: stream.length > 1 ? metricsFor(stream.slice(1)) : null };
  });
}

function metricsFor(stream) {
  const steps = stream.length * 1000;
  const metrics = {};
  for (const key of ['recv', 'send', 'awaitInput', 'pause', 'resume', 'wake', 'exec', 'idle',
    'hlt', 'rx', 'tim', 'poll', 'fd', 'mmio', 'rewind', 'clockUnwind']) {
    let calls = 0, ns = 0;
    for (const row of stream) {
      const [count, duration] = row[key];
      assert.ok(Number.isSafeInteger(count) && count >= 0 && Number.isSafeInteger(duration) && duration >= 0);
      calls += count;
      ns += duration;
    }
    metrics[key] = { calls: calls / steps, us: ns / steps / 1000 };
  }
  return metrics;
}

export function timingMarkdown(profiles) {
  if (!profiles.length) return [];
  const lines = ['', '## QEMU profiling · separate runs', '',
    'Mean µs per step, with event counts per step in parentheses. All includes launch I/O. Steady excludes the first 1,000 steps. The main loop and vCPU overlap. ' +
    'Execution includes MMIO. Poll includes sleep. Input wait includes host work. These runs are excluded from the speed comparisons.',
    '', '| Firmware | Profile | Board | Window | Receive / send | Input wait | Pause / resume / wake | TCG | Idle (WFI) | CAN (RX) | TIM (updates) | Poll (calls) | FD changes | TB rewinds |',
    '|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|'];
  for (const { firmwareSet, profile, boards } of profiles) {
    for (const { boardId, metrics, steady } of boards) {
      for (const [window, m] of [['All', metrics], ['Steady', steady]]) {
        if (!m) continue;
        const time = (...keys) => keys.map(k => m[k].us.toFixed(2)).join(' / ');
        const count = k => m[k].calls.toFixed(2);
        const pair = (k, event = k) => time(k) + ' (' + count(event) + ')';
        lines.push('| ' + [firmwareSet, profile, boardId, window, time('recv', 'send'), time('awaitInput'),
          time('pause', 'resume', 'wake'), time('exec'), pair('idle', 'hlt'), pair('rx'), pair('tim'),
          pair('poll'), count('fd'), count('rewind')].join(' | ') + ' |');
      }
    }
  }
  return lines;
}

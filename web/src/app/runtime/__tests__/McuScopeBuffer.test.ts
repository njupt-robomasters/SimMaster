import { describe, expect, it } from 'vitest';
import type { McuBackend, McuHilPosePayload } from '@/contracts';
import { McuScopeBuffer } from '../ScopeSamples';

function pose(backend: McuBackend, time: number, ...rows: [number, number][]): McuHilPosePayload {
  return {
    backend, mcuTimeUs: time, arenaId: 'arena', profileId: 'profile', robotId: 3,
    scopeSamples: rows.map(([mcuTimeUs, shotCount]) => ({ mcuTimeUs, shotCount })),
  } as McuHilPosePayload;
}

describe('MCU simulation clock', () => {
  it('drains each 10 ms sample once and does not invent points when WS pauses', () => {
    const queue = new McuScopeBuffer();
    queue.push(pose('qemu', 20000, [0, 0], [10000, 3], [11000, 4], [20000, 4]));
    queue.push(pose('qemu', 50000, [20000, 4], [50000, 6]));
    expect(queue.drain().map(x => [x.mcuTimeUs, x.shotDelta])).toEqual([[10000, 0], [20000, 1], [50000, 2]]);
    expect(queue.drain()).toEqual([]);
    queue.push(pose('qemu', 60000));
    expect(queue.drain()).toEqual([]);
  });

  it('clears unpainted samples and shot history on seat change or board reboot', () => {
    const queue = new McuScopeBuffer();
    queue.push({ ...pose('qemu', 10000, [10000, 1]), robotId: 4 });
    queue.push(pose('qemu', 20000, [20000, 5]));
    expect(queue.drain().map(x => x.shotDelta)).toEqual([0]);
    queue.push(pose('qemu', 30000, [30000, 6]));
    queue.push(pose('qemu', 10000, [10000, 10]));
    expect(queue.drain().map(x => [x.mcuTimeUs, x.shotDelta])).toEqual([[10000, 0]]);
  });
});

import { describe, expect, it } from 'vitest';
import type { McuBackend, McuHilPosePayload } from '@/contracts';
import { serialFrame } from './scopeFrameFixtures';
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
    expect(queue.drain().map(x => [x.mcuTimeUs, x.shotCount])).toEqual([[10000, 3], [20000, 4], [50000, 6]]);
    expect(queue.drain()).toEqual([]);
    queue.push(pose('qemu', 60000));
    expect(queue.drain()).toEqual([]);
  });

  it('clears unpainted samples and packet history on seat change or board reboot', () => {
    const queue = new McuScopeBuffer();
    const initial = pose('qemu', 10000, [10000, 1]);
    initial.scopeSamples![0].refereeFrames = [serialFrame(0x0201)];
    queue.push({ ...initial, robotId: 4 });
    queue.push(pose('qemu', 20000, [20000, 5]));
    expect(queue.drain().map(x => x.refereeValues)).toEqual([{}]);
    const before = pose('qemu', 30000, [30000, 6]);
    before.scopeSamples![0].refereeFrames = [serialFrame(0x0201)];
    queue.push(before);
    queue.push(pose('qemu', 10000, [10000, 10]));
    expect(queue.drain().map(x => [x.mcuTimeUs, x.shotCount, x.refereeValues])).toEqual([[10000, 10, {}]]);
  });
});

it('holds only completed serial packets, rejects repeated ticks, and clears the previous round', () => {
  const queue = new McuScopeBuffer();
  const emit = (us: number, round: number, ...frames: number[][]) => {
    const sample = pose('qemu', us, [us, 0]);
    Object.assign(sample.scopeSamples![0], { refereeFrames: frames, refereeResetSequence: round });
    queue.push(sample);
  };
  emit(10000, 3, serialFrame(0x0206));
  emit(10000, 3, serialFrame(0x0201));
  emit(20000, 3);
  emit(30000, 3, serialFrame(0x0202));
  const rows = queue.drain();
  expect(rows.map(row => row.refereeValues.hit_sequence)).toEqual([1, 1, 1]);
  expect(rows.map(row => row.refereeValues.buffer_energy)).toEqual([undefined, undefined, 42]);
  expect(rows[2].refereeValues).not.toHaveProperty('current_HP');
  emit(40000, 3, serialFrame(0x0201));
  emit(50000, 4, serialFrame(0x0104));
  expect(queue.drain().map(row => row.refereeValues)).toEqual([{ level: 1, offending_robot_id: 0, count: 2 }]);
});

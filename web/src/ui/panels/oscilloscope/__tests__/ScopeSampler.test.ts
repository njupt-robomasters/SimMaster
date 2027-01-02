import { describe, expect, it, vi } from 'vitest';
import type { OscilloscopeSample } from '@/contracts';
import { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
import type { LiveTelemetry } from '@/sim/diagnostics/liveRefereeValues';
import { previewSample, ScopeSampler } from '@/sim/diagnostics/ScopeSampler';

const match = { arenaId: 'rmuc2027_7v7', resetSequence: 1 } as const;
const telemetry: LiveTelemetry = {
  matchSnapshot: null, selectedRobotId: 3, mcuBoards: [], controlSource: 'direct',
  perfStats: {
    worldTimeScale: 1, localRobotTimeScale: 1, physicsStepMs: 1, physicsHz: 120,
    isLocalSlowdownActive: false, engineBackend: 'fallback-kinematic',
  },
};

function sample(timestampS: number, hp: number, speed: number): OscilloscopeSample {
  return { timestampS, values: { current_HP: hp, wheel_left_rad_s: speed } };
}

describe('scope recorder', () => {
  it('holds referee values across overlapping buffers, while motor samples remain continuous', () => {
    const sampler = new ScopeSampler();
    const a = sample(1, 120.5, -3.125);
    const b = sample(1.02, 95, 8.75);
    const first = sampler.enrich([a], match, telemetry, 1000);
    const second = sampler.enrich([a, b], match, telemetry, 1020);
    expect(second[0]).toBe(first[0]);
    expect(second[1].values).toMatchObject({ current_HP: 121, wheel_left_rad_s: 8.75 });
    expect(b.values.current_HP).toBe(95);

    // A complete replacement within a single UI update must not inherit the previous packet.
    const [replaced] = sampler.enrich([sample(1.03, 40, 1)], match, telemetry, 1030);
    expect(replaced.values.current_HP).toBe(40);
  });

  it('invalidates cached values on a seat, arena or round change, tolerating the initial snapshot', () => {
    const sampler = new ScopeSampler();
    const raw = [sample(0, 110, 1)];
    const missing = { ...match, resetSequence: null };
    const [initial] = sampler.enrich(raw, missing, telemetry, 1000);
    expect(sampler.enrich(raw, match, telemetry, 1010)[0]).toBe(initial);
    const [round] = sampler.enrich(raw, { ...match, resetSequence: 2 }, telemetry, 1020);
    expect(round).not.toBe(initial);
    const seat = { ...telemetry, selectedRobotId: 103 };
    const [robot] = sampler.enrich(raw, { ...match, resetSequence: 2 }, seat, 1030);
    expect(robot).not.toBe(round);
    const [arena] = sampler.enrich(raw, { arenaId: 'lab_flat', resetSequence: 2 }, seat, 1040);
    expect(arena).not.toBe(robot);
  });

  it('waits 140 ms after external input and advances its own clock until the match clock catches up', () => {
    const sampler = new ScopeSampler();
    const snapshot = new RefereeEngine2027(match.arenaId).getSnapshot();
    const live = { ...telemetry, matchSnapshot: { ...snapshot, elapsedSeconds: 4 } };
    const external = sample(4, 120.5, -3.125);
    sampler.enrich([external], match, live, 1000);
    expect(sampler.fallback(live, external, 1139)).toBeNull();
    const first = sampler.fallback(live, external, 1140)!;
    expect(first.timestampS).toBeCloseTo(4.05);
    expect(first.values.wheel_left_rad_s).toBe(-3.125);
    sampler.enrich([external, first], match, live, 1140);
    const second = sampler.fallback(live, first, 1190)!;
    expect(second.timestampS).toBeCloseTo(4.10);
    live.matchSnapshot.elapsedSeconds = 5;
    expect(sampler.fallback(live, second, 1240)?.timestampS).toBe(5);

    sampler.reset();
    live.matchSnapshot.elapsedSeconds = 0;
    expect(sampler.fallback(live, undefined, 1250)?.timestampS).toBeCloseTo(0.05);
    expect(sampler.fallback(telemetry, undefined, 1300)).toBeNull();
  });

  it('previews quantized fields only when a match snapshot exists', () => {
    expect(previewSample(telemetry)).toBeNull();
    const snapshot = new RefereeEngine2027(match.arenaId).getSnapshot();
    const matchSnapshot = { ...snapshot, elapsedSeconds: 6.25, phaseRemainingSeconds: 2.3 };
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_123);
    const preview = previewSample({ ...telemetry, matchSnapshot });
    clock.mockRestore();
    expect(preview).toMatchObject({
      timestampS: 6.25,
      values: { stage_remain_time: 3, SyncTimeStamp: 1_800_000_000_123_000 },
    });
  });
});

it('does not relatch, extrapolate or preview a missing HIL packet from browser state', () => {
  const sampler = new ScopeSampler();
  const live = { ...telemetry, controlSource: 'mcu' as const,
    matchSnapshot: new RefereeEngine2027(match.arenaId).getSnapshot() };
  const before = { timestampS: 2, refereeCaptured: true as const, values: { wheel_left_rad_s: 18 } };
  const after = { ...sample(2.01, 98, 17), refereeCaptured: true as const };
  const rows = sampler.enrich([before, after], match, live, 1000);
  expect(rows[0]).toBe(before);
  expect(rows[1]).toBe(after);
  expect(rows[0].values).not.toHaveProperty('current_HP');
  expect(rows[1].values).not.toHaveProperty('SyncTimeStamp');
  expect(sampler.fallback(live, after, 8000)).toBeNull();
  expect(previewSample(live)).toBeNull();
});

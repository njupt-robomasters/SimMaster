import { describe, expect, it } from 'vitest';
import { MatchStage } from '@/contracts';
import { decodeEnvelope, encodeEnvelope, type MatchTickMsg } from '../ProtoCodec';
import { RoomAudioClock } from '../sync/RoomAudioClock';

const epoch = 1_800_000_000_000;
const match = { stage: MatchStage.InProgress, serverUnixMs: epoch, elapsed: 0, resetSequence: 1 };

describe('RoomAudioClock', () => {
  it('seeds a new room from the same local track and ignores map and seat epochs', () => {
    let now = 0;
    const clock = new RoomAudioClock(() => now);
    const tick = { ...match, stage: MatchStage.NotStarted };
    expect(clock.publish(tick, 1, () => 12000)).toBe(true);
    expect(clock.epochFor(tick)).toBe(epoch - 12000);
    now += 500;
    expect(clock.publish({ ...tick, resetSequence: 5 }, 1)).toBe(false);
    expect(clock.current?.positionMs()).toBe(12500);
    expect(clock.publish(tick, 1, () => 13000, true)).toBe(true);
    expect(clock.current?.positionMs()).toBe(0);
  });

  it('reuses the protocol 0.13.0 epoch and decodes absent epochs as an unsynchronized room', () => {
    const wire = decodeEnvelope(encodeEnvelope({ roomMeta: { bgmEpochUnixMs: epoch } }));
    const old = decodeEnvelope(encodeEnvelope({ roomMeta: { roomName: 'old' } }));
    const clock = new RoomAudioClock(() => 0);
    clock.receive({ ...match, serverUnixMs: epoch + 3210 }, wire.roomMeta!, '1/A');
    expect(clock.current?.positionMs()).toBe(3210);
    clock.receive(match, old.roomMeta!, '1/A');
    expect(clock.current).toBeNull();
  });

  it('keeps a single preparation track through self-check, freezes, resumes and resets in place', () => {
    let now = 100;
    const clock = new RoomAudioClock(() => now);
    const tick = (stage: MatchStage, remaining: number, resetSequence = 1): MatchTickMsg => ({
      stage, serverUnixMs: epoch + now, phaseRemainingSeconds: remaining, resetSequence,
      pausedFromPhase: MatchStage.SelfCheck,
    });
    expect(clock.publish(tick(MatchStage.Preparation, 180), 1)).toBe(true);
    const first = clock.current;
    now += 10_000;
    expect(clock.publish(tick(MatchStage.Preparation, 0.05), 1)).toBe(false);
    expect(clock.publish(tick(MatchStage.SelfCheck, 15), 1)).toBe(false);
    expect(clock.current).toBe(first);
    expect(clock.publish(tick(MatchStage.Paused, 15), 1)).toBe(true);
    now += 60_000;
    const paused = tick(MatchStage.Paused, 15);
    expect(clock.publish(paused, 1)).toBe(false);
    expect(clock.current?.positionMs()).toBe(10_000);
    const late = new RoomAudioClock(() => now);
    late.receive(paused, { bgmEpochUnixMs: clock.epochFor(paused) }, '1/A');
    expect(late.current?.positionMs()).toBe(10_000);
    expect(clock.publish(tick(MatchStage.SelfCheck, 15), 1)).toBe(true);
    now += 200;
    expect(clock.current?.positionMs()).toBe(10_200);
    expect(clock.publish(tick(MatchStage.Preparation, 180, 2), 1, undefined, true)).toBe(true);
    expect(clock.current?.positionMs()).toBe(0);
  });

  it('uses fresh RTT samples, rejects delayed and reordered heartbeats, then rebases on migration', () => {
    let now = 500;
    const guest = new RoomAudioClock(() => now);
    const meta = { bgmEpochUnixMs: epoch, revision: 3 };
    const initial = { ...match, serverUnixMs: epoch + 12000, metaRevision: 3 };
    guest.sampleHost('1/A', initial.serverUnixMs, 60);
    guest.receive(initial, meta, '1/A');
    const before = guest.current;
    expect(before?.positionMs()).toBe(12030);
    now += 500;
    guest.sampleHost('1/A', epoch + 12100, 60);
    guest.sampleHost('1/A', epoch + 11000, 60);
    guest.receive(initial, meta, '1/A');
    expect(guest.current).toBe(before);
    expect(before?.positionMs()).toBe(12530);
    guest.sampleHost('1/A', epoch + 12500, 100);
    guest.receive(initial, meta, '1/A');
    expect(before?.positionMs()).toBeCloseTo(12533);
    guest.receive({ ...initial, metaRevision: 4, stage: MatchStage.Settlement }, meta, '1/A');
    expect(guest.current).toBe(before);
    const takeover = { ...initial, serverUnixMs: epoch + 500_000 };
    expect(guest.publish(takeover, 2)).toBe(true);
    expect(guest.epochFor(takeover)).toBe(epoch + 500_000 - 12533);
    expect(guest.current?.positionMs()).toBeCloseTo(12533);
    now += 250;
    expect(guest.publish({ ...takeover, serverUnixMs: takeover.serverUnixMs + 250 }, 2)).toBe(false);
    expect(guest.current?.positionMs()).toBeCloseTo(12783);
  });

  it('freezes at the host cursor even when a pause arrives late', () => {
    let now = 50;
    const clock = new RoomAudioClock(() => now);
    const meta = { bgmEpochUnixMs: epoch };
    clock.receive(match, meta, '1/A');
    now += 1200;
    clock.receive({ ...match, stage: MatchStage.Paused, pausedFromPhase: MatchStage.InProgress,
      serverUnixMs: epoch + 1000, elapsed: 0.96 }, meta, '1/A');
    expect(clock.current?.positionMs()).toBe(1000);
  });

  it('uses the pause cursor in WELCOME when the first unreliable tick was lost', () => {
    const clock = new RoomAudioClock(() => 0);
    const meta = { bgmEpochUnixMs: epoch };
    const paused = { ...match, stage: MatchStage.Paused, pausedFromPhase: MatchStage.Preparation };
    clock.receive({ ...paused, serverUnixMs: epoch + 1120 }, meta, '1/A');
    expect(clock.current?.positionMs()).toBe(1120);
    const { welcome } = decodeEnvelope(encodeEnvelope({ welcome: {
      epoch: 1, roomMeta: meta, matchTick: { ...paused, serverUnixMs: epoch + 1000 },
    } }));
    clock.receive(welcome!.matchTick!, welcome!.roomMeta, '1/A', true);
    expect(clock.current?.positionMs()).toBe(1000);
    clock.receive({ ...paused, serverUnixMs: epoch + 2120 }, meta, '1/A');
    expect(clock.current?.positionMs()).toBe(1000);
  });

  it('aligns a late countdown, including a restart in the same stage, and clears room state', () => {
    let now = 100;
    const clock = new RoomAudioClock(() => now);
    const countdown = { stage: MatchStage.Countdown5s, serverUnixMs: epoch, phaseRemainingSeconds: 1.5 };
    expect(clock.publish(countdown, 1)).toBe(true);
    expect(clock.current?.positionMs()).toBe(3500);
    now += 350;
    expect(clock.publish({ ...countdown, phaseRemainingSeconds: 5, serverUnixMs: epoch + 350 }, 1)).toBe(true);
    expect(clock.current?.positionMs()).toBe(0);
    clock.reset();
    expect(clock.current).toBeNull();
    expect(clock.epochFor(null)).toBe(0);
  });
});

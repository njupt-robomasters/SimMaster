import { describe, expect, it, vi } from 'vitest';
import { MatchStage } from '@/contracts';
import { WebLocalSession } from '@/sim/WebLocalSession';
import { TWO_PI, wrapAngleRad } from '@/sim/math3d';
import { runeMotionAngleAt } from '@/sim/types';
import { RuneStage } from '@/sim/referee/RuleSet2027';
import { MultiplayerSessionBridge } from '../MultiplayerSessionBridge';
import type { MatchTickMsg } from '../ProtoCodec';
import { recoveryRoom } from './roomRecoveryFixture';

function sample(sequence: number, angle: number, direction: number, time: number, resetSequence = 1): MatchTickMsg {
  return {
    sequence, resetSequence, stage: MatchStage.NotStarted,
    rune: { angle, direction, time, amplitude: 0, frequency: 0, stopped: false },
  };
}

describe('Guest rune phase', () => {
  it.each([1, -1])('keeps the actual 30 FPS render angle advancing in direction %i under jitter and wrap-around', direction => {
    const session = new WebLocalSession({ enableWasmWorker: false, initialRobotId: 0 });
    try {
      const dt = 1 / 30;
      const speed = Math.PI / 3;
      const angleAt = (t: number) => (2.95 + direction * speed * t + 4 * TWO_PI) % TWO_PI;
      session.applyAuthoritativeMatchTick(sample(1, angleAt(0), direction, 0));
      let previous = session.getLatestRenderFrame().props.powerRuneAngleRad;
      expect(previous).toBeCloseTo(angleAt(0), 6);
      for (let frame = 1; frame <= 420; frame++) {
        const t = frame * dt;
        session.stepFrame(dt);
        if (frame % 3 === 0) {
          const sentAt = Math.max(0, t - [0.012, 0.12, 0.05, 0.26, 0.08][(frame / 3) % 5]);
          const before = session.getLatestRenderFrame().props.powerRuneAngleRad;
          session.applyAuthoritativeMatchTick(sample(frame, angleAt(sentAt), direction, sentAt));
          expect(session.getLatestRenderFrame().props.powerRuneAngleRad).toEqual(before);
        }
        const current = session.getLatestRenderFrame().props.powerRuneAngleRad;
        const step = direction * wrapAngleRad(current - previous);
        expect(step).toBeGreaterThan(speed * dt * 0.84);
        expect(step).toBeLessThan(speed * dt * 1.16);
        expect(Math.abs(wrapAngleRad(current - angleAt(t)))).toBeLessThan(0.2);
        expect(current).toBeCloseTo(session.getLatestMatchSnapshot().rune.angleRad, 7);
        previous = current;
      }
    } finally {
      session.dispose();
    }
  });

  it('keeps a large accelerating rune smooth through lost, reordered 12–260 ms packets and 5-second-old checkpoints', async () => {
    const room = await recoveryRoom(undefined, ['viewer']);
    const guest = room.guests[0];
    const session = new WebLocalSession({ enableWasmWorker: false, initialRobotId: 0 });
    const bridge = new MultiplayerSessionBridge(guest, session, { enableFallbackTimer: false });
    const direct = vi.spyOn(guest, 'onMatchTick');
    const reliable = vi.spyOn(guest, 'onAuthoritativeCheckpoint');
    const motion = { angle: 2.95, direction: -1, amplitude: 0.95, frequency: 1.94, time: 0 };
    const angleAt = (time: number) => (runeMotionAngleAt(motion, time) + 10 * TWO_PI) % TWO_PI;
    const create = (sequence: number): MatchTickMsg => {
      const time = (sequence - 1) / 10;
      return {
        ...sample(sequence, angleAt(time), -1, time, guest.getArenaEpoch()),
        rune: {
          ...motion, angle: angleAt(time), time, stopped: false,
          red: { large: true, stage: RuneStage.Activating, noTimeout: true, lit: 1 },
        },
      };
    };
    const angle = () => session.getLatestRenderFrame().props.powerRuneAngleRad;
    try {
      bridge.start();
      const tick = direct.mock.calls[0][0];
      const checkpoint = reliable.mock.calls[0][0];
      const cp = guest.getHostMigrationController().getLatestCheckpoint()!;
      const queue = [];
      for (let n = 2; n <= 160; ++n) {
        if (n % 11 !== 0) queue.push({ seq: n, at: (n - 1) * 100 + [12, 260, 36, 18, 160, 248][n % 6], checkpoint: false });
        if (n % 50 === 0) queue.push({ seq: n, at: (n - 1) * 100 + 5000, checkpoint: true });
      }
      queue.sort((a, b) => a.at - b.at);
      tick(create(1), 'host');
      let newest = 1;
      let previous = angle();
      for (let frame = 1; frame <= 480; ++frame) {
        const t = frame / 30;
        session.stepFrame(1 / 30);
        while (queue.length && queue[0].at <= t * 1000) {
          const packet = queue.shift()!;
          const before = angle();
          const payload = create(packet.seq);
          if (packet.checkpoint) checkpoint({ ...cp, matchTick: payload }, payload);
          else tick(payload, 'host');
          newest = Math.max(newest, packet.seq);
          expect(session.getLatestMatchSnapshot().sequence).toBe(newest);
          expect(angle()).toBe(before);
        }
        const step = wrapAngleRad(previous - angle());
        expect(step).toBeGreaterThan(0);
        expect(step).toBeLessThan(2.09 * 1.16 / 30);
        expect(Math.abs(wrapAngleRad(angle() - angleAt(t)))).toBeLessThan(0.5);
        previous = angle();
      }
    } finally {
      bridge.stop();
      session.dispose();
      await room.dispose();
    }
  });

  it('snaps at reset, a discontinuity, and an explicit stop, and never integrates while paused', () => {
    const session = new WebLocalSession({ enableWasmWorker: false });
    const angle = () => session.getLatestRenderFrame().props.powerRuneAngleRad;
    try {
      session.applyAuthoritativeMatchTick(sample(4, 1, 1, 5));
      session.applyAuthoritativeMatchTick(sample(5, 1.08, 1, 5.08));
      expect(angle()).toBe(1);
      session.applyAuthoritativeMatchTick(sample(1, 1.03, 1, 0, 2));
      expect(angle()).toBe(1.03);
      session.applyAuthoritativeMatchTick(sample(2, 4.1, 1, 3, 2));
      expect(angle()).toBe(4.1);
      const stop = sample(3, 4.2, 1, 3.1, 2);
      stop.rune!.stopped = true;
      session.applyAuthoritativeMatchTick(stop);
      session.stepFrame(1 / 30);
      expect(angle()).toBe(4.2);
      session.applyAuthoritativeMatchTick({ ...sample(4, 4.25, 1, 3.15, 2), stage: MatchStage.Paused });
      session.stepFrame(1 / 30);
      expect(angle()).toBe(4.25);
    } finally {
      session.dispose();
    }
  });

  it('replays the freshest accepted paused frame after late arena load, never after a reset', async () => {
    const room = await recoveryRoom(undefined, ['pilot']);
    const guest = room.guests[0];
    const session = new WebLocalSession({ enableWasmWorker: false });
    const bridge = new MultiplayerSessionBridge(guest, session, { enableFallbackTimer: false });
    try {
      const reset = room.host.getArenaEpoch();
      const publish = (sequence: number, angle: number) => room.host.publishAuthoritativeMatchTick({
        ...sample(sequence, angle, 1, 5, reset),
        stage: MatchStage.Paused, pausedFromPhase: MatchStage.InProgress,
        elapsed: 83.25, phaseRemainingSeconds: 336.75, redScore: sequence,
      });
      publish(10, 1);
      room.host.getHostMigrationController().broadcastCheckpoint();
      const checkpoint = () => guest.getHostMigrationController().getLatestCheckpoint()?.matchTick;
      await vi.waitFor(() => expect(checkpoint()?.redScore).toBe(10));
      publish(11, 2);
      await vi.waitFor(() => expect(guest.getAcceptedMatchTick()?.redScore).toBe(11));
      expect(checkpoint()?.redScore).toBe(10);
      bridge.start();
      const enter = () => session.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 0, 3,
        { minResetSequence: guest.getArenaEpoch() });
      await enter();
      expect(session.getLatestRenderFrame().props.powerRuneAngleRad).toBeCloseTo(2, 5);
      expect(session.getRefereeEngine().getSnapshot()).toMatchObject({
        stage: MatchStage.Paused, elapsedSeconds: 83.25, phaseRemainingSeconds: 336.75, redScore: 11,
      });
      guest.syncArenaEpoch(reset + 1);
      await enter();
      expect(guest.getAcceptedMatchTick()).toBeNull();
      expect(session.getRefereeEngine().currentStage).toBe(MatchStage.NotStarted);
    } finally {
      bridge.stop();
      session.dispose();
      await room.dispose();
    }
  });

  it('uses one cursor for Ch1 ticks and late Ch3 checkpoints, scoped to the reset and authority epochs', async () => {
    const room = await recoveryRoom(undefined, ['pilot']);
    const guest = room.guests[0];
    const session = new WebLocalSession({ enableWasmWorker: false });
    const bridge = new MultiplayerSessionBridge(guest, session, { enableFallbackTimer: false });
    const direct = vi.spyOn(guest, 'onMatchTick');
    const reliable = vi.spyOn(guest, 'onAuthoritativeCheckpoint');
    try {
      bridge.start();
      const tick = direct.mock.calls[0][0];
      const checkpoint = reliable.mock.calls[0][0];
      const cp = guest.getHostMigrationController().getLatestCheckpoint()!;
      const reset = guest.getArenaEpoch();
      const latest = () => session.getLatestMatchSnapshot().sequence;
      tick(sample(100, 3, 1, 5, reset), 'host');
      tick(sample(99, 1, 1, 4.9, reset), 'host');
      const oldTick = sample(50, 0, 1, 0, reset);
      checkpoint({ ...cp, seq: cp.seq + 1, matchTick: oldTick }, oldTick);
      checkpoint(cp, sample(100, 0, 1, 1, reset));
      expect(latest()).toBe(100);
      expect(session.getLatestRenderFrame().props.powerRuneAngleRad).toBe(3);
      checkpoint(cp, sample(101, 3.1, 1, 5.1, reset));
      tick(sample(100, 1, 1, 4, reset), 'host');
      expect(latest()).toBe(101);
      tick(sample(1, 0.3, 1, 0, reset + 1), 'host');
      tick(sample(150, 2, 1, 0, reset), 'host');
      checkpoint({ ...cp, authorityEpoch: cp.authorityEpoch - 1 }, sample(999, 1, 1, 4, reset + 1));
      expect(latest()).toBe(1);
      expect(session.getLatestRenderFrame().props.powerRuneAngleRad).toBeCloseTo(0.3, 7);
    } finally {
      bridge.stop();
      session.dispose();
      await room.dispose();
    }
  });
});

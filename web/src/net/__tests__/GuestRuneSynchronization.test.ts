import { describe, expect, it, vi } from 'vitest';
import { MatchStage } from '@/contracts';
import { WebLocalSession } from '@/sim/WebLocalSession';
import { TWO_PI, wrapAngleRad } from '@/sim/math3d';
import { runeMotionAngleAt } from '@/sim/types';
import { RuneStage } from '@/sim/referee/RuleSet2027';
import { MultiplayerSessionBridge } from '../MultiplayerSessionBridge';
import { HOST_LOST_MS } from '../netConstants';
import { decodeEnvelope, encodeEnvelope, type MatchTickMsg } from '../ProtoCodec';
import { flushBus } from './roomBus';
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

  it('keeps a large accelerating rune smooth through lost, reordered 12–260 ms packets and 5-second-old WELCOME frames', async () => {
    const room = await recoveryRoom(['viewer']);
    const guest = room.guests[0];
    const session = new WebLocalSession({ enableWasmWorker: false, initialRobotId: 0 });
    const bridge = new MultiplayerSessionBridge(guest, session, { enableFallbackTimer: false });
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
      const from = room.host.getSelfPeerId();
      const to = guest.getSelfPeerId();
      const initial = room.bus.sentWire.filter(packet => packet.ch === 3)
        .map(packet => decodeEnvelope(packet.bytes).welcome).find(Boolean)!;
      const tick = (matchTick: MatchTickMsg) => room.bus.inject(from, to, 1, encodeEnvelope({ matchTick }));
      const welcome = (matchTick: MatchTickMsg) =>
        room.bus.inject(from, to, 3, encodeEnvelope({ welcome: { ...initial, matchTick } }));
      const queue = [];
      for (let n = 2; n <= 160; ++n) {
        if (n % 11 !== 0) queue.push({ seq: n, at: (n - 1) * 100 + [12, 260, 36, 18, 160, 248][n % 6], welcome: false });
        if (n % 50 === 0) queue.push({ seq: n, at: (n - 1) * 100 + 5000, welcome: true });
      }
      queue.sort((a, b) => a.at - b.at);
      tick(create(1));
      let newest = 1;
      let previous = angle();
      for (let frame = 1; frame <= 480; ++frame) {
        const t = frame / 30;
        session.stepFrame(1 / 30);
        while (queue.length && queue[0].at <= t * 1000) {
          const packet = queue.shift()!;
          const before = angle();
          const payload = create(packet.seq);
          if (packet.welcome) welcome(payload);
          else tick(payload);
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

  it('applies a paused WELCOME before any Ch1 samples when already in the arena', async () => {
    const room = await recoveryRoom([]);
    const guest = await room.client('late observer');
    const session = new WebLocalSession({ enableWasmWorker: false, initialRobotId: 0 });
    const bridge = new MultiplayerSessionBridge(guest, session, { enableFallbackTimer: false });
    try {
      bridge.start();
      room.host.publishAuthoritativeMatchTick({
        ...sample(7, 2.5, 1, 5, room.host.getArenaEpoch()),
        stage: MatchStage.Paused, pausedFromPhase: MatchStage.InProgress,
        elapsed: 83.25, phaseRemainingSeconds: 336.75, redScore: 7,
      });
      await guest.joinRoomByCode(room.code);
      expect(room.bus.sentWire.filter(packet => packet.ch === 1)).toHaveLength(0);
      expect(session.getLatestRenderFrame().props.powerRuneAngleRad).toBeCloseTo(2.5, 5);
      expect(session.getRefereeEngine().getSnapshot()).toMatchObject({
        stage: MatchStage.Paused, elapsedSeconds: 83.25, phaseRemainingSeconds: 336.75, redScore: 7,
      });
    } finally {
      bridge.stop();
      session.dispose();
      await room.dispose();
    }
  });

  it('replays the freshest accepted paused frame after late arena load, never after a reset', async () => {
    const room = await recoveryRoom([]);
    const guest = await room.client('pilot');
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
      await guest.joinRoomByCode(room.code);
      expect(guest.getAcceptedMatchTick()?.redScore).toBe(10);
      publish(11, 2);
      await flushBus();
      expect(guest.getAcceptedMatchTick()?.redScore).toBe(11);
      bridge.start();
      const enter = () => session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 0, 3,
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

  it('resumes the deputy rune immediately even when the isolated owner published more ticks', async () => {
    const room = await recoveryRoom(['pilot']);
    const { host, guests: [deputy], bus, step } = room;
    const uid = host.getSelfPeerId();
    const reset = host.getArenaEpoch();
    try {
      host.publishAuthoritativeMatchTick(sample(10, 1, 1, 1, reset));
      await flushBus();
      expect(deputy.getAcceptedMatchTick()?.sequence).toBe(10);
      bus.silence(uid, true);
      host.publishAuthoritativeMatchTick(sample(40, 4, 1, 4, reset));
      step(HOST_LOST_MS, deputy);
      await flushBus();
      expect(deputy.getSnapshot().isHost).toBe(true);
      deputy.publishAuthoritativeMatchTick(sample(11, 1.1, 1, 1.1, reset));
      bus.silence(uid, false);
      bus.announce();
      await flushBus();
      expect(host.getSnapshot()).toMatchObject({ epoch: 2, status: 'connected', isHost: false });
      expect(host.getAcceptedMatchTick()?.sequence).toBe(11);
      expect(host.getAcceptedMatchTick()?.rune?.angle).toBeCloseTo(1.1, 6);
      step(16, host);
      await flushBus();
      expect(host.getSnapshot()).toMatchObject({ epoch: 3, isHost: true });
      expect(host.getAcceptedMatchTick()?.rune?.angle).toBeCloseTo(1.1, 6);
      host.publishAuthoritativeMatchTick(sample(12, 1.2, 1, 1.2, reset));
      await flushBus();
      expect(deputy.getAcceptedMatchTick()?.rune?.angle).toBeCloseTo(1.2, 6);
    } finally {
      await room.dispose();
    }
  });

  it('uses one cursor for Ch1 ticks and late Ch3 WELCOME frames, scoped to the reset and authority epochs', async () => {
    const room = await recoveryRoom(['pilot']);
    const guest = room.guests[0];
    const session = new WebLocalSession({ enableWasmWorker: false });
    const bridge = new MultiplayerSessionBridge(guest, session, { enableFallbackTimer: false });
    const direct = vi.spyOn(guest, 'onMatchTick');
    const reliable = vi.spyOn(guest, 'onWelcome');
    try {
      bridge.start();
      const tick = direct.mock.calls[0][0];
      const welcome = reliable.mock.calls[0][0];
      const reset = guest.getArenaEpoch();
      const latest = () => session.getLatestMatchSnapshot().sequence;
      tick(sample(100, 3, 1, 5, reset), room.host.getSelfPeerId());
      tick(sample(99, 1, 1, 4.9, reset), room.host.getSelfPeerId());
      const oldTick = sample(50, 0, 1, 0, reset);
      welcome(oldTick);
      welcome(sample(100, 0, 1, 1, reset));
      expect(latest()).toBe(100);
      expect(session.getLatestRenderFrame().props.powerRuneAngleRad).toBe(3);
      welcome(sample(101, 3.1, 1, 5.1, reset));
      tick(sample(100, 1, 1, 4, reset), room.host.getSelfPeerId());
      expect(latest()).toBe(101);
      tick(sample(1, 0.3, 1, 0, reset + 1), room.host.getSelfPeerId());
      tick(sample(150, 2, 1, 0, reset), room.host.getSelfPeerId());
      // The manager rejects an old authority before invoking the bridge listener.
      const initial = room.bus.sentWire.filter(packet => packet.ch === 3)
        .map(packet => decodeEnvelope(packet.bytes).welcome).find(Boolean)!;
      const stale = { ...initial, epoch: initial.epoch - 1, matchTick: sample(999, 1, 1, 4, reset + 1) };
      room.bus.inject(room.host.getSelfPeerId(), guest.getSelfPeerId(), 3, encodeEnvelope({ welcome: stale }));
      await flushBus();
      expect(latest()).toBe(1);
      expect(session.getLatestRenderFrame().props.powerRuneAngleRad).toBeCloseTo(0.3, 7);
    } finally {
      bridge.stop();
      session.dispose();
      await room.dispose();
    }
  });
});

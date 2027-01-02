import { describe, expect, it, vi } from 'vitest';
import { formatReticleTelemetry } from '@/ui/hud/HeatReticleCanvas';
import { WebSimpleAutoAim } from '../autoaim/WebSimpleAutoAim';
import { getSpeedPenalty2027 } from '../referee/RuleSet2027';
import { MATCH_STAGE } from '../referee/RefereeEngine2027';
import { EMPTY_DIRECT_INPUT } from '../sessionFrameAssembler';
import { WebLocalSession } from '../WebLocalSession';
import { recordedShotSpeed } from '../launcherSettings';

const arenas = ['rmuc2027_7v7', 'rmul2027_3v3'] as const;
const fire = { ...EMPTY_DIRECT_INPUT, cameraMode: 1 as const, firePrimary: true };

function newSession() {
  let seed = 37;
  return new WebLocalSession({
    enableWasmWorker: false, autoRunLoop: false,
    rng: () => (seed = (seed * 16807) % 2147483647) / 2147483647,
  });
}

describe('2027 42 mm launcher profiles', () => {
  it.each(arenas)('changes profile on login, with 16.0 ±0.1 m/s actual shots in %s', async (arena) => {
    const session = newSession();
    try {
      await session.startArena(arena, 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
      expect(session.getRobotParameters()).toMatchObject({ projectileMuzzleSpeedMps: 24, projectileSpeedRangeMps: 1 });
      session.setRobotParameters({ projectileMuzzleSpeedMps: 23.8, projectileSpeedRangeMps: 0.8 });
      await session.setLocalPlayerSeat(1);
      expect(session.getRobotParameters()).toMatchObject({ projectileMuzzleSpeedMps: 16, projectileSpeedRangeMps: 0.2 });
      const speeds: number[] = [];
      session.subscribeShotFired(({ ammoType, velocity: { x, y, z } }) => {
        expect(ammoType).toBe('42mm');
        speeds.push(Math.hypot(x, y, z));
      });
      for (let i = 0; i < 10; i++) {
        session.pushInput(fire);
        session.stepFrame(0.06);
        session.pushInput({ ...fire, firePrimary: false });
        session.stepFrame(0.06);
      }
      expect(speeds).toHaveLength(10);
      expect(Math.min(...speeds)).toBeGreaterThanOrEqual(15.9);
      expect(Math.max(...speeds)).toBeLessThanOrEqual(16.1);
      expect(Math.min(...speeds)).toBeLessThan(16);
      expect(Math.max(...speeds)).toBeGreaterThan(16);
      session.setRobotParameters({ projectileMuzzleSpeedMps: 16.4, projectileSpeedRangeMps: 0 });
      await session.setLocalPlayerSeat(103);
      expect(session.getRobotParameters()).toMatchObject({ projectileMuzzleSpeedMps: 23.8, projectileSpeedRangeMps: 0.8 });
      await session.setLocalPlayerSeat(101);
      expect(session.getRobotParameters()).toMatchObject({ projectileMuzzleSpeedMps: 16.4, projectileSpeedRangeMps: 0 });
      session.setRobotParameters({ heavyMuzzleSpeedMps: 16.4, heavySpeedRangeMps: 0.1 });
      expect(session.getRobotParameters().projectileMuzzleSpeedMps).toBe(16.4);
      expect(session.getRobotParameters(3)).toMatchObject({ projectileMuzzleSpeedMps: 23.8, projectileSpeedRangeMps: 0.8 });
    } finally {
      session.dispose();
    }
  });

  for (const arena of arenas) {
    it.each([16.5, 16.5001, 17])(`uses %f m/s for live aim and direct fire, with the same HUD and referee threshold in ${arena}`, async (speed) => {
      const session = newSession();
      const update = vi.spyOn(WebSimpleAutoAim.prototype, 'update');
      try {
        await session.startArena(arena, 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 1);
        session.setRobotParameters({ projectileMuzzleSpeedMps: speed, projectileSpeedRangeMps: 0, dispersionDistanceM: 0 });
        session.pushInput({ ...fire, firePrimary: false, fireSecondary: true });
        session.stepFrame(0.02);
        expect(update.mock.calls.at(-1)?.[0]).toMatchObject({ projectileSpeedMps: speed, isHeavy42mm: true });
        prepareMatch(session, arena);
        const shots: number[] = [];
        session.subscribeShotFired(({ velocity: { x, y, z } }) => shots.push(Math.hypot(x, y, z)));
        session.pushInput(fire);
        session.stepFrame(0.01);
        expect(shots).toHaveLength(1);
        expect(shots[0]).toBeCloseTo(speed, 8);
        checkSpeedAndLock(session, speed);
      } finally {
        update.mockRestore();
        session.dispose();
      }
    });

    it.each([16.5, 16.500000000000004, 16.500001, 16.5001, 17])(`preserves an MCU measurement of %f m/s including the velocity vector in ${arena}`, async (speed) => {
      const session = newSession();
      try {
        await session.startArena(arena, 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 1);
        prepareMatch(session, arena);
        const velocity = { x: speed, y: 0, z: 0 };
        const shot = session.applyMcuDischargedShot(1, { x: 0, y: 0, z: 1 }, velocity);
        expect(shot).toMatchObject({ ammoType: '42mm', velocity });
        checkSpeedAndLock(session, speed);
      } finally {
        session.dispose();
      }
    });
  }

  it.each(['overspeed', 'heat', 'yellow', 'dead', 'weak'] as const)(
    'discards measured reports during %s without consuming ammo, creating pellets or sending events',
    async (blocked) => {
      const session = newSession();
      try {
        await session.startArena(arenas[0], 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 1);
        prepareMatch(session, arenas[0]);
        const ref = session.getRefereeEngine();
        const fireMeasured = (speed: number) =>
          session.applyMcuDischargedShot(1, { x: 0, y: 0, z: 1 }, { x: speed, y: 0, z: 0 });
        if (blocked === 'overspeed') {
          expect(fireMeasured(16.5001)).not.toBeNull();
        } else if (blocked === 'heat') {
          for (let n = 0; n < 4; n++) expect(fireMeasured(16)).not.toBeNull();
          expect(ref.getRobotSnapshot(1)?.isHeatLocked).toBe(true);
        } else if (blocked === 'yellow') {
          expect(ref.issueYellowCard(1)).toBe(true);
          expect(ref.tryFire(1, 16).allowed).toBe(false);
        } else {
          ref.applyRobotDamage(103, 1, 1000);
          expect(ref.getRobotSnapshot(1)?.isAlive).toBe(false);
          if (blocked === 'weak') {
            expect(ref.buyRespawn(1).accepted).toBe(true);
            expect(ref.getRobotSnapshot(1)?.weaknessRemainingSeconds).toBe(3);
          }
        }
        const events = vi.fn();
        session.subscribeShotFired(events);
        const before = ref.getRobotSnapshot(1);
        const count = session.getBallisticsEngine().activeProjectiles.length;
        expect(fireMeasured(17)).toBeNull();
        expect(events).not.toHaveBeenCalled();
        expect(session.getBallisticsEngine().activeProjectiles).toHaveLength(count);
        expect(ref.getRobotSnapshot(1)).toEqual(before);
        if (blocked === 'yellow') {
          ref.advance(5.01);
          expect(fireMeasured(16)).not.toBeNull();
          expect(events).toHaveBeenCalledOnce();
        }
      } finally {
        session.dispose();
      }
    },
  );

  it('keeps the 17 mm measured discharge debt rule when the launcher is otherwise available', async () => {
    const session = newSession();
    try {
      await session.startArena(arenas[0], 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
      session.applyRefereeCommand('skip-to-match');
      const ref = session.getRefereeEngine();
      expect(ref.tryFire(3, 24).allowed).toBe(false);
      const shot = session.applyMcuDischargedShot(3, { x: 0, y: 0, z: 1 }, { x: 24, y: 0, z: 0 });
      expect(shot?.ammoType).toBe('17mm');
      expect(ref.getRobotSnapshot(3)?.ammoRemaining).toBe(-1);
    } finally {
      session.dispose();
    }
  });

  it.each(['local', 'guest'] as const)('keeps the live shot, measured speed and lock across a %s resume', async (mode) => {
    const session = newSession();
    try {
      await session.startArena(arenas[0], 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 1);
      prepareMatch(session, arenas[0]);
      const speed = 16.5001;
      const shot = session.applyMcuDischargedShot(1, { x: 0, y: 0, z: 1 }, { x: speed, y: 0, z: 0 });
      expect(shot).not.toBeNull();
      if (mode === 'local') session.applyRefereeCommand('pause');
      else session.applyAuthoritativeMatchTick({ stage: MATCH_STAGE.Paused, pausedFromPhase: MATCH_STAGE.InProgress });
      session.stepFrame(0.1);
      expect(session.getLatestMatchSnapshot().stage).toBe(MATCH_STAGE.Paused);
      if (mode === 'local') session.applyRefereeCommand('resume');
      else session.applyAuthoritativeMatchTick({ stage: MATCH_STAGE.InProgress });
      const snapshot = session.getLatestMatchSnapshot();
      expect(snapshot.stage).toBe(MATCH_STAGE.InProgress);
      expect(snapshot.muzzleSpeedMps).toBe(speed);
      expect(snapshot.robots.find(r => r.robotId === 1)?.fireLockRemainingSeconds).toBe(15);
      expect(session.getBallisticsEngine().activeProjectiles).toContain(shot);
      session.applyAuthoritativeMatchTick(null);
      session.applyRefereeCommand('reset');
      expect(session.getLatestMatchSnapshot().muzzleSpeedMps).toBe(0);
      expect(session.getBallisticsEngine().activeProjectiles).toHaveLength(0);
    } finally {
      session.dispose();
    }
  });

  it('clears warmup telemetry when the first guest match tick is already paused', async () => {
    const session = newSession();
    try {
      await session.startArena(arenas[0], 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 1);
      session.applyMcuDischargedShot(1, { x: 0, y: 0, z: 1 }, { x: 16, y: 0, z: 0 });
      expect(session.getLatestMatchSnapshot().muzzleSpeedMps).toBe(16);
      session.applyAuthoritativeMatchTick({ stage: MATCH_STAGE.Paused, pausedFromPhase: MATCH_STAGE.InProgress });
      expect(session.getLatestMatchSnapshot().muzzleSpeedMps).toBe(0);
    } finally {
      session.dispose();
    }
  });

  it('checks projection consistency separately from the exact 42 mm limit', () => {
    for (const pitch of [-20, 0, 35]) {
      const p = pitch * Math.PI / 180;
      for (let yaw = 0; yaw < 360; yaw++) {
        const y = yaw * Math.PI / 180;
        const vectorSpeed = Math.hypot(
          Math.fround(16.5 * Math.cos(y) * Math.cos(p)),
          Math.fround(16.5 * Math.sin(y) * Math.cos(p)),
          Math.fround(16.5 * Math.sin(p)),
        );
        expect(recordedShotSpeed(vectorSpeed, 16.5)).toBe(16.5);
        expect(recordedShotSpeed(vectorSpeed, 16.500000000000004)).toBeGreaterThan(16.5);
      }
    }
    for (const reading of [16, 17, NaN, Infinity, -1]) {
      expect(recordedShotSpeed(16.5, reading)).toBeNaN();
    }
  });

  it.each([
    [arenas[0], 18, 15],
    [arenas[0], 18.000000000000004, 'permanent'],
    [arenas[1], 18.15, 15],
    [arenas[1], 18.150000000000002, 20],
    [arenas[1], 19.8, 20],
    [arenas[1], 19.800000000000004, 'permanent'],
  ] as const)('applies the exact measured tier in %s at %s m/s (%s)', async (arena, speed, lock) => {
    const session = newSession();
    try {
      await session.startArena(arena, 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 1);
      prepareMatch(session, arena);
      // The projected direction may be identical on either side of a measured threshold.
      const velocity = { x: Math.fround(speed * 0.8), y: Math.fround(speed * 0.6), z: 0 };
      expect(session.applyMcuDischargedShot(1, { x: 0, y: 0, z: 1 }, velocity, speed)).not.toBeNull();
      const ref = session.getRefereeEngine();
      const robot = ref.getRobotSnapshot(1)!;
      expect(robot.lastShotSpeedMps).toBe(speed);
      expect(robot.hp).toBe(robot.maxHp);
      expect(robot.isMatchFireLocked).toBe(lock === 'permanent');
      expect(robot.shooterPowerOn).toBe(false);
      if (lock === 'permanent') {
        ref.advance(21);
        expect(ref.tryFire(1, 16).allowed).toBe(false);
      } else {
        expect(robot.fireLockRemainingSeconds).toBe(lock);
        ref.advance(lock - 0.01);
        expect(ref.tryFire(1, 16).allowed).toBe(false);
        ref.advance(0.01);
        expect(ref.tryFire(1, 16).allowed).toBe(true);
      }
    } finally {
      session.dispose();
    }
  });

  it('uses the separate RMUC and RMUL penalty tiers above 16.5 m/s', () => {
    expect(getSpeedPenalty2027(arenas[0], 18, true)).toEqual({ seconds: 15, permanent: false });
    expect(getSpeedPenalty2027(arenas[0], 18.0001, true).permanent).toBe(true);
    expect(getSpeedPenalty2027(arenas[1], 18.15, true)).toEqual({ seconds: 15, permanent: false });
    expect(getSpeedPenalty2027(arenas[1], 18.1501, true)).toEqual({ seconds: 20, permanent: false });
    expect(getSpeedPenalty2027(arenas[1], 19.8, true)).toEqual({ seconds: 20, permanent: false });
    expect(getSpeedPenalty2027(arenas[1], 19.8001, true).permanent).toBe(true);
  });
});

function prepareMatch(session: WebLocalSession, arena: typeof arenas[number]) {
  session.applyRefereeCommand('skip-to-match');
  const referee = session.getRefereeEngine();
  if (arena === arenas[0]) session.applyRefereeCommand('set-match-time', undefined, 120);
  referee.setShooterTelemetry(1, true);
  const point = arena === arenas[0] ? { x: 2, y: 2.0, z: 0 } : { x: 1.25, y: 6.5, z: 0 };
  referee.updateField(new Map([[1, point]]));
  expect(referee.buyAmmo(1, { amount: 5 })).toBe(true);
  const offZone = arena === arenas[0] ? { x: 14, y: 7.5, z: 0 } : { x: 6, y: 4, z: 0 };
  referee.updateField(new Map([[1, offZone]]));
  referee.advance(2.01);
}

function checkSpeedAndLock(session: WebLocalSession, speed: number) {
  const snapshot = session.getLatestMatchSnapshot();
  const robot = snapshot.robots.find(({ robotId }) => robotId === 1)!;
  expect(snapshot.muzzleSpeedMps).toBe(speed);
  expect(robot.lastShotSpeedMps).toBe(speed);
  expect(robot.launcherCaliberMm).toBe(42);
  expect(robot.hp).toBe(robot.maxHp);
  const over = speed > 16.5;
  expect(formatReticleTelemetry(robot, snapshot.muzzleSpeedMps).overspeed).toBe(over);
  expect(robot.fireLockRemainingSeconds).toBe(over ? 15 : 0);
  expect(robot.shooterPowerOn).toBe(!over);
  if (over) {
    const referee = session.getRefereeEngine();
    expect(referee.tryFire(1, 16).allowed).toBe(false);
    referee.advance(15.01);
    expect(referee.tryFire(1, 16).allowed).toBe(true);
  }
}

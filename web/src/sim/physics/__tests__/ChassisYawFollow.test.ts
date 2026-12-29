import { describe, expect, it } from 'vitest';
import { DEG_TO_RAD, wrapAngleRad, yawFromQuat } from '../../math3d';
import { MujocoDirectEngine } from '../MujocoDirectCore';
import { loadRealSceneRequest, makeStep } from './physicsFixture';

describe('direct chassis follow with loaded tires', () => {
  // A steady gimbal and a keyboard strafe on an ideal plane miss the varying
  // normal loads at the 7V7 spawn and during the transfer between rollers.
  it.each([
    ['wheel_leg', 'rmuc2027_7v7', 0, 0, 1],
    ['tunnel_sentry', 'rmuc2027_7v7', 0, 0, -1],
    ['tunnel_sentry', 'lab_flat', 1, 0, 1],
    ['wheel_leg', 'lab_flat', 0, 1, -1],
  ] as const)('%s in %s, forward=%i spin before release=%i direction=%i', async (
    profile, arena, moveForward, initialSpin, direction,
  ) => {
    const engine = new MujocoDirectEngine();
    try {
      const loaded = await engine.loadScene(loadRealSceneRequest(arena, profile, 3, { spawnYawOverride: 0 }));
      expect(loaded.ok, loaded.error).toBe(true);
      const dtSec = 0.0025;
      const spinAccelRadS2 = 100;
      const input = makeStep(0, {
        dtSec, legStance: 'low', wheelFriction: 0.9,
        spinAccelRadS2, spinRateRadS: 12.5, powerLimitEnabled: true, powerLimitW: 80,
      });
      const settle = { ...input, spinDirection: initialSpin };
      for (let i = 1; i < 280; i++) engine.step(settle);
      const start = yawFromQuat(engine.step(settle)!.orientation);
      const turn = { ...input, moveForward, gimbalWorldYawRad: wrapAngleRad(start + direction * Math.PI / 2) };
      let angle = 0;
      let reached = 0;
      for (let i = 1; i <= 120; i++) {
        const state = engine.step(turn)!;
        angle = direction * wrapAngleRad(yawFromQuat(state.orientation) - start);
        if (angle >= 88 * DEG_TO_RAD && !reached) reached = i;
        // Before braking, each substep adds one increment of angular speed.
        if (i === 20 || i === 40) {
          const ramp = spinAccelRadS2 * dtSec ** 2 * i * (i + 1) / 2;
          expect(Math.abs(angle - ramp)).toBeLessThan(DEG_TO_RAD);
        }
        expect(angle).toBeLessThan(91 * DEG_TO_RAD);
      }
      expect(reached * dtSec).toBeGreaterThan(0.20);
      expect(reached * dtSec).toBeLessThan(0.25);
      expect(Math.abs(angle - Math.PI / 2)).toBeLessThan(DEG_TO_RAD);
      expect(engine.getCircuitBreakerTrips()).toBe(0);
    } finally {
      engine.dispose();
    }
  });

  it.each([-1, 1] as const)('brakes a carried spin (%i) through tire contact before following', async initialSpin => {
    const engine = new MujocoDirectEngine();
    try {
      const loaded = await engine.loadScene(loadRealSceneRequest(
        'rmuc2027_7v7', 'wheel_leg', 3, { spawnYawOverride: 0 },
      ));
      expect(loaded.ok, loaded.error).toBe(true);
      const spin = makeStep(0, {
        legStance: 'low', wheelFriction: 0.9, spinDirection: initialSpin, spinRateRadS: 12.5,
        dtSec: 1 / 60, powerLimitEnabled: true, powerLimitW: 80,
      });
      for (let i = 1; i < 42; i++) engine.step(spin);
      const target = yawFromQuat(engine.step(spin)!.orientation) - Math.PI / 2;
      // Release spin exactly on takeoff. Seven physics substeps per 60 Hz command.
      const follow = { ...spin, spinDirection: 0 as const, dtSec: 1 / 420, gimbalWorldYawRad: target };
      let state = engine.step({ ...follow, jump: true })!;
      expect(state.isGrounded).toBe(false);
      for (let i = 0; !state.isGrounded && i < 400; i++) state = engine.step(follow)!;
      expect(state.isGrounded).toBe(true);
      expect(state.angularVelocity.z * initialSpin).toBeGreaterThan(8);
      const firstLoadedStep = engine.step(follow)!;
      expect(firstLoadedStep.angularVelocity.z * initialSpin).toBeGreaterThan(6);
      for (let i = 0; i < 420; i++) state = engine.step(follow)!;
      expect(Math.abs(wrapAngleRad(target - yawFromQuat(state.orientation)))).toBeLessThan(DEG_TO_RAD);
    } finally {
      engine.dispose();
    }
  });
});

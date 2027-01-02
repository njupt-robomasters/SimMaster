import { describe, expect, it } from 'vitest';
import { DEG_TO_RAD, wrapAngleRad, yawFromQuat } from '../../math3d';
import { MujocoDirectEngine } from '../MujocoDirectCore';
import { loadRealSceneRequest, makeStep, withTestStep } from './physicsFixture';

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

  it.each([-1, 1] as const)('releases spin (%i) promptly despite intermittent loads at the 7V7 spawn', async spinDirection => {
    const engine = new MujocoDirectEngine();
    try {
      const scene = loadRealSceneRequest('rmuc2027_7v7', 'tunnel_sentry', 3);
      const loaded = await engine.loadScene(scene);
      expect(loaded.ok, loaded.error).toBe(true);
      const yaw = scene.spawnYawRad;
      engine.setPose({
        type: 'set-pose', position: scene.spawnPosition, yawRad: yaw, gimbalWorldYawRad: yaw,
        gimbalPitchRad: 0, remoteObstacles: [],
      });
      const follow = makeStep(yaw, {
        dtSec: 0.01, maxSpeedMps: 3.5, spinRateRadS: 12.5, moveAccelMps2: 24, spinAccelRadS2: 100,
        powerLimitEnabled: true, powerLimitW: 45, superCapEnabled: true, powerTripEnabled: false,
        drivePowered: true, gimbalPowered: true, remoteObstacles: [],
      });
      for (let i = 0; i < 40; i++) engine.step(follow);
      const spin = { ...follow, spinTop: true, spinDirection };
      for (let i = 0; i < 19; i++) engine.step(spin);
      const onRelease = engine.step(spin)!;
      expect(Math.abs(onRelease.angularVelocity.z)).toBeGreaterThan(5);
      let state = onRelease;
      for (let i = 0; i < 22; i++) state = engine.step(follow)!;
      expect(Math.abs(wrapAngleRad(yawFromQuat(state.orientation) - yaw))).toBeLessThan(5 * DEG_TO_RAD);
    } finally {
      engine.dispose();
    }
  });

  it('brakes residual yaw after jumping on the first powered step', async () => {
    const engine = new MujocoDirectEngine();
    try {
      const scene = loadRealSceneRequest('rmuc2027_7v7', 'wheel_leg', 3, { spawnYawOverride: 0 });
      const loaded = await engine.loadScene(scene);
      expect(loaded.ok, loaded.error).toBe(true);
      const drive = makeStep(0, {
        legStance: 'low', wheelFriction: 0.9, spinRateRadS: 12.5, dtSec: 1 / 60,
        powerLimitEnabled: true, powerLimitW: 80, powerTripEnabled: true,
      });
      for (let i = 0; i < 42; i++) engine.step({ ...drive, spinDirection: 1 });
      // No spin command survives the two-second power cut. Inertia can.
      for (let i = 0; i < 120; i++) engine.step({ ...drive, driveCutActive: true, drivePowered: false });
      const follow = { ...drive, dtSec: 1 / 420 };
      let state = engine.step(withTestStep(follow, { jump: true, jumpJustPressed: true }))!;
      expect(state.isGrounded).toBe(false);
      expect(Math.abs(state.angularVelocity.z)).toBeGreaterThan(1);
      for (let i = 0; !state.isGrounded && i < 400; i++) state = engine.step(follow)!;
      expect(state.isGrounded).toBe(true);
      const before = state.angularVelocity.z;
      expect(Math.abs(before)).toBeGreaterThan(1);
      const after = engine.step(follow)!.angularVelocity.z;
      expect(after / before).toBeGreaterThan(0.5);
    } finally {
      engine.dispose();
    }
  });

  it.each([[-1, 0], [1, 0], [-1, 2], [1, 2]] as const)(
    'brakes a carried spin (%i), releasing %i substeps into touchdown',
    async (initialSpin, releaseAfter) => {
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
        // Release on takeoff or hold spin through the first contacts.
        const follow = { ...spin, spinDirection: 0 as const, dtSec: 1 / 420, gimbalWorldYawRad: target };
        const coast = releaseAfter ? { ...follow, spinDirection: initialSpin } : follow;
        let state = engine.step(withTestStep(coast, { jump: true, jumpJustPressed: true }))!;
        expect(state.isGrounded).toBe(false);
        for (let i = 0; !state.isGrounded && i < 400; i++) state = engine.step(coast)!;
        expect(state.isGrounded).toBe(true);
        expect(state.angularVelocity.z * initialSpin).toBeGreaterThan(8);
        for (let i = 0; i < releaseAfter; i++) engine.step(coast);
        const firstLoadedStep = engine.step(follow)!;
        expect(firstLoadedStep.angularVelocity.z * initialSpin).toBeGreaterThan(6);
        for (let i = 0; i < 420; i++) state = engine.step(follow)!;
        expect(Math.abs(wrapAngleRad(target - yawFromQuat(state.orientation)))).toBeLessThan(DEG_TO_RAD);
      } finally {
        engine.dispose();
      }
    },
  );
});

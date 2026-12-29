import type { MainModule, MjData, MjModel } from 'mujoco-js';
import { describe, expect, it } from 'vitest';
import { MujocoDirectEngine } from '../MujocoDirectCore';
import type { ContactGuardState, RobotModelBindings } from '../mujocoWorkerTypes';
import { loadRealSceneRequest, makeStep } from './physicsFixture';

function tiltDegrees({ x, y }: { x: number; y: number }) {
  return 2 * Math.asin(Math.min(1, Math.hypot(x, y))) * 180 / Math.PI;
}

const drive = makeStep(Math.PI, {
  dtSec: 1 / 60, legStance: 'low', maxSpeedMps: 3.5, moveAccelMps2: 24, spinRateRadS: 12.5,
  powerLimitEnabled: true, powerLimitW: 45, superCapEnabled: true,
});

describe('wheel-leg ground balance', () => {
  it.each([
    ['brake', 'low', [[8, -1], [2, 0], [1, 0, true]], 1],
    ['reverse', 'low', [[24, 1], [2, -1], [1, -1, true]], 1],
    ['tap twice', 'low', [[1, 1], [1, 1, true], [34, 1], [1, 1, true], [6, 1]], 2],
    ['hold jump', 'middle', [[2, 1], [60, 1, true]], 2],
  ] as const)('keeps the chassis upright through %s and still launches', async (_, stance, steps, minJumps) => {
    const engine = new MujocoDirectEngine();
    try {
      const scene = loadRealSceneRequest('lab_flat', 'wheel_leg', 3, {
        spawnPosOverride: { x: 2, y: 0.9, z: 0.2 }, spawnYawOverride: Math.PI,
      });
      expect((await engine.loadScene(scene)).ok).toBe(true);
      const base = { ...drive, legStance: stance };
      for (let i = 0; i < 30; i++) engine.step(base);
      let peak = 0, jumps = 0, previousVz = 0, tilt = 0;
      for (const [count, moveForward, jump = false] of [...steps, [120, 0] as const]) {
        for (let i = 0; i < count; i++) {
          const state = engine.step({ ...base, moveForward, jump, jumpJustPressed: jump })!;
          tilt = tiltDegrees(state.orientation);
          peak = Math.max(tilt, peak);
          if (state.linearVelocity.z > 1 && previousVz <= 1) jumps++;
          previousVz = state.linearVelocity.z;
        }
      }
      expect(jumps).toBeGreaterThanOrEqual(minJumps);
      expect(peak).toBeLessThan(15);
      expect(tilt).toBeLessThan(4);
      expect(engine.getCircuitBreakerTrips()).toBe(0);
    } finally {
      engine.dispose();
    }
  });

  it.each([
    ['rmuc2027_7v7', Math.PI, 1, 0, 180, 0, 0],
    ['rmuc2027_7v7', Math.PI, 1, 0, 43, 65, 0],
    ['rmuc2027_7v7', 0, 1, 0, 24, 1, 59],
    ['rmul2027_3v3', Math.PI / 2, 0, 1, 24, 1, 47],
  ] as const)('stays upright at a ramp or wall in %s with yaw %f, forward %i, right %i and %i lead frames',
    async (arena, yaw, moveForward, moveRight, lead, jumpFrames, coast) => {
      const engine = new MujocoDirectEngine();
      try {
        const scene = loadRealSceneRequest(arena, 'wheel_leg', 3, { spawnYawOverride: yaw });
        expect((await engine.loadScene(scene)).ok).toBe(true);
        const base = { ...drive, gimbalWorldYawRad: yaw, powerLimitW: arena === 'rmul2027_3v3' ? 75 : 45 };
        for (let i = 0; i < 30; i++) engine.step(base);
        let peak = 0, height = 0, tilt = 0;
        const movingFrames = lead + jumpFrames + coast;
        for (let i = 0; i < movingFrames + 120; i++) {
          const jump = i >= lead && i < lead + jumpFrames;
          const state = engine.step(i < movingFrames
            ? { ...base, moveForward, moveRight, jump, jumpJustPressed: jump }
            : base)!;
          tilt = tiltDegrees(state.orientation);
          peak = Math.max(peak, tilt);
          height = Math.max(height, state.position.z);
        }
        if (jumpFrames > 0) expect(height).toBeGreaterThan(0.4);
        expect(peak).toBeLessThan(60);
        expect(tilt).toBeLessThan(6);
        expect(engine.getCircuitBreakerTrips()).toBe(0);
      } finally {
        engine.dispose();
      }
    },
  );

  it.each([['roll', 120], ['pitch', 180]] as const)(
    'recovers from a %s landing on the housing with no wheel traction', async (axis, degrees) => {
      const engine = new MujocoDirectEngine();
      try {
        const scene = loadRealSceneRequest('lab_flat', 'wheel_leg', 3, { spawnYawOverride: 0 });
        expect((await engine.loadScene(scene)).ok).toBe(true);
        const { mujoco, data, model, bindings: b, guard } = engine as unknown as {
          mujoco: MainModule; model: MjModel; data: MjData; bindings: RobotModelBindings; guard: ContactGuardState;
        };
        const half = degrees * Math.PI / 360;
        data.qvel.fill(0);
        data.qpos[b.rootQposAdr + 2] = 0.53;
        data.qpos.set([Math.cos(half), axis === 'roll' ? Math.sin(half) : 0,
          axis === 'pitch' ? Math.sin(half) : 0, 0], b.rootQposAdr + 3);
        mujoco.mj_forward(model, data);
        const request = { ...drive, dtSec: 0.0025, gimbalWorldYawRad: 0 };
        let supported = false;
        let tilt: number = degrees;
        for (let i = 0; i < 800; i++) {
          const state = engine.step(request)!;
          tilt = tiltDegrees(state.orientation);
          const forces = data.xfrc_applied.subarray(b.baseBodyId * 6, b.baseBodyId * 6 + 6);
          if (i === 0) expect(Math.hypot(...forces)).toBe(0);
          if (!supported && guard.supportLoadN > 0 && guard.wheelLoadN === 0 && Math.hypot(...forces) > 0) {
            expect(guard.traction).toBe(0);
            expect(Math.hypot(...forces.subarray(0, 3))).toBe(0);
            supported = true;
          }
        }
        expect(supported).toBe(true);
        expect(tilt).toBeLessThan(3);
        expect(engine.getCircuitBreakerTrips()).toBe(0);
      } finally {
        engine.dispose();
      }
    },
  );
});

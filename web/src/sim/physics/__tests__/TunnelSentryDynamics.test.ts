import { Box3, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import type { ArenaId } from '@/contracts';
import { MujocoDirectEngine } from '../MujocoDirectCore';
import { loadRealSceneRequest, makeIdleStep, withTestStep } from './physicsFixture';
import { makeVisualProbe } from './tunnelVisualProbe';

const three = 'rmul2027_3v3';
const seven = 'rmuc2027_7v7';
const rad = Math.PI / 180;

interface Run {
  arena: ArenaId;
  pose?: [number, number, number];
  headingOffset?: number;
  pitch?: number;
  hz?: number;
  speed?: number;
  watts?: number;
  accel?: number;
  duration: number;
  action?: 'stop' | 'reverse' | 'weave';
  delay?: number;
  solid?: Box3;
  fold?: 'hold' | 'release';
}

/** Actual driver commands from a stationary, loaded start. No qpos/qvel injection. */
async function drive(run: Run) {
  const engine = new MujocoDirectEngine();
  try {
    const req = loadRealSceneRequest(run.arena, 'tunnel_sentry', 7);
    const load = await engine.loadScene(req);
    expect(load.ok, load.error).toBe(true);
    const yaw = run.pose ? run.pose[2] * rad : req.spawnYawRad;
    if (run.pose) {
      const [x, y] = run.pose;
      // Ask the production reset ray to place us on this lane's actual support.
      engine.setPose({
        type: 'set-pose', position: { x, y, z: -0.3 }, yawRad: yaw,
        gimbalWorldYawRad: yaw, remoteObstacles: [],
      });
    }
    const hz = run.hz ?? 60;
    const idle = makeIdleStep(yaw, {
      dtSec: 1 / hz, legStance: 'low', wantFold: !!run.fold,
      maxSpeedMps: run.speed ?? 6, moveAccelMps2: run.accel ?? 24,
      spinRateRadS: run.accel === 50 ? 25 : 12.5, spinAccelRadS2: run.accel === 50 ? 300 : 100,
      powerLimitEnabled: !!run.watts, powerLimitW: run.watts ?? 80, powerTripEnabled: !!run.watts,
      superCapEnabled: true, drivePowered: true, gimbalPowered: true, gimbalPitchRad: (run.pitch ?? 0) * rad,
    });
    let state = engine.getCurrentState()!;
    for (let i = 0; i < Math.ceil(0.85 * hz); i++) state = engine.step(idle)!;
    const { linearVelocity: v } = state;
    expect(state.isGrounded).toBe(true);
    expect(Math.hypot(v.x, v.y, v.z)).toBeLessThan(0.01);
    if (run.fold) expect(state.isFolded).toBe(true);
    const probe = run.solid && await makeVisualProbe(engine, run.solid);
    let peakTilt = 0, peakSpeed = 0, highest = -Infinity, minX = Infinity, maxX = -Infinity;
    let beforeAction = state;
    for (let i = 0; i < Math.ceil(run.duration * hz); i++) {
      const elapsed = i / hz - (run.delay ?? Infinity);
      const active = elapsed >= -1e-8;
      const turn = run.action === 'weave' && active
        ? (Math.floor(Math.max(0, elapsed) / 0.24) % 2 ? -90 : 90)
        : 0;
      state = engine.step(withTestStep(idle, {
        moveForward: active && run.action === 'stop' ? 0 : active && run.action === 'reverse' ? -1 : 1,
        gimbalWorldYawRad: yaw + ((run.headingOffset ?? 0) + turn) * rad,
        wantFold: run.fold === 'hold' || (run.fold === 'release' && state.position.x < 2.12),
      }))!;
      if (!active) beforeAction = state;
      const { orientation, linearVelocity, position } = state;
      const tilt = 2 * Math.asin(Math.min(1, Math.hypot(orientation.x, orientation.y))) / rad;
      peakTilt = Math.max(peakTilt, tilt);
      peakSpeed = Math.max(peakSpeed, Math.hypot(linearVelocity.x, linearVelocity.y));
      highest = Math.max(highest, position.z);
      minX = Math.min(minX, position.x);
      maxX = Math.max(maxX, position.x);
      if (probe) expect(probe(), 'display intrusion at frame ' + (i + 1)).toBeNull();
    }
    expect(state.circuitBreakerTrips).toBe(0);
    return { state, beforeAction, peakTilt, peakSpeed, minX, maxX, highest };
  } finally {
    engine.dispose();
  }
}

describe('tunnel sentry manoeuvres on real MuJoCo terrain', () => {
  it.each(['stop', 'reverse', 'weave'] as const)('crosses a 200 mm edge during %s', async (action) => {
    const result = await drive({
      arena: three, pose: [2.1, -0.8, 0], speed: 3.5, watts: 100, action, delay: 0.55, duration: 2.8,
    });
    expect(result.beforeAction.position.x).toBeGreaterThan(3.2);
    expect(result.maxX).toBeGreaterThan(3.6);
    expect(result.peakSpeed).toBeGreaterThan(2.9);
    expect(result.peakTilt).toBeLessThan(45);
    if (action !== 'weave') {
      expect(result.state.position.z).toBeLessThan(0.1);
      expect(result.state.isGrounded).toBe(true);
    }
  });

  it('ascends the oblique road from the unmodified 7v7 spawn', async () => {
    const result = await drive({ arena: seven, headingOffset: -12, duration: 2.4 });
    expect(result.peakSpeed).toBeGreaterThan(5.5);
    expect(result.highest).toBeGreaterThan(0.2);
    expect(result.minX).toBeLessThan(6);
    expect(result.peakTilt).toBeLessThan(45);
  });

  it('reverses over the road crest without overturning', async () => {
    const result = await drive({
      arena: seven, pose: [10.34, 0.76, 180], accel: 50, action: 'reverse', delay: 0.72, duration: 2.85,
    });
    expect(result.minX).toBeLessThan(7.5);
    expect(result.highest).toBeGreaterThan(0.2);
    expect(result.state.position.x).toBeGreaterThan(10.34);
    expect(result.peakTilt).toBeLessThan(60);
  });

  it('keeps a finite full-speed stopping distance on the flat', async () => {
    const { beforeAction, state, peakTilt } = await drive({
      arena: 'lab_flat', pose: [0, 0, 0], action: 'stop', delay: 0.85, duration: 2,
    });
    expect(beforeAction.linearVelocity.x).toBeGreaterThan(5.6);
    expect(Math.abs(state.linearVelocity.x)).toBeLessThan(0.03);
    const distance = state.position.x - beforeAction.position.x;
    expect(distance).toBeGreaterThan(1);
    expect(distance).toBeLessThan(2);
    expect(peakTilt).toBeLessThan(10);
  });
});

describe('display clearance at 6 m/s on the 3v3 field', () => {
  // Coordinates are the actual inner faces of the arena solids. A tenth of a
  // millimetre tolerates float quantization while catching single-frame overlap.
  it('keeps the whole display behind the positive-X perimeter wall at 90 Hz', async () => {
    const result = await drive({
      arena: three, pose: [-0.1, 2.15, 0], hz: 90, duration: 2.3,
      solid: new Box3(new Vector3(6.0001, -4.3, 0), new Vector3(6.3, 4.3, 2.4)),
    });
    expect(result.peakSpeed).toBeGreaterThan(5.6);
    expect(result.maxX).toBeGreaterThan(5.65);
  });

  it('does not clip the near jamb on a diagonal approach', async () => {
    const result = await drive({
      arena: three, pose: [-1.5, -3.26 - 3.825 * Math.tan(-25 * rad), -25], accel: 50, duration: 2.1,
      solid: new Box3(new Vector3(2.3251, -3.9399, 0), new Vector3(2.6749, -3.8601, 0.2699)),
    });
    expect(result.peakSpeed).toBeGreaterThan(5.6);
    expect(result.maxX).toBeGreaterThan(2.2);
    expect(result.maxX).toBeLessThan(2.5);
  });

  it('blocks the standing chassis when the barrel points down', async () => {
    const result = await drive({
      arena: three, pose: [-1.5, -3.35, 0], pitch: -22, duration: 1.8,
      solid: new Box3(new Vector3(2.3251, -3.8599, 0.2501), new Vector3(2.6749, -3.0601, 0.2699)),
    });
    expect(result.peakSpeed).toBeGreaterThan(5.6);
    expect(result.maxX).toBeGreaterThan(2.2);
    expect(result.maxX).toBeLessThan(2.5);
  });
});

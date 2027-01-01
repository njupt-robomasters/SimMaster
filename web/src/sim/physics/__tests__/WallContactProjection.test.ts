import { expect, it } from 'vitest';
import { MujocoDirectEngine } from '../MujocoDirectCore';
import { MJ_OBJ_GEOM } from '../mujocoWorkerTypes';
import { loadRealSceneRequest, makeIdleStep } from './physicsFixture';
import { physics } from './tunnelVisualProbe';

it.each([
  // profile, arena, lane origin, wall inner face, command frequency
  ['tunnel_sentry', 'rmul2027_1v1', -0.75, 0.85, 2.5, 120],
  ['wheel_leg', 'rmul2027_3v3', -0.1, 2.15, 6, 90],
  ['wheel_leg', 'rmuc2027_7v7', 9.6, -1, 14, 120],
] as const)('publishes separated %s poses at the %s wall', async (profile, arena, x, y, limit, hz) => {
  const engine = new MujocoDirectEngine();
  try {
    const load = await engine.loadScene(loadRealSceneRequest(arena, profile, 7));
    expect(load.ok, load.error).toBe(true);
    engine.setPose({
      type: 'set-pose', position: { x, y, z: -0.4 }, yawRad: 0, gimbalWorldYawRad: 0, remoteObstacles: [],
    });
    const idle = makeIdleStep(0, {
      dtSec: 1 / hz, wheelFriction: 0.9, maxSpeedMps: 6, powerLimitEnabled: false, legStance: 'low',
    });
    let state = engine.getCurrentState()!;
    for (let i = 0; i < Math.ceil(hz * 0.85); i++) state = engine.step(idle)!;
    expect(state.isGrounded).toBe(true);
    expect(Math.abs(state.linearVelocity.x)).toBeLessThan(0.01);

    const { model, data, mujoco, bindings } = physics(engine);
    const wall = mujoco.mj_name2id(model, MJ_OBJ_GEOM, 'wall_pos_x');
    expect(wall).toBeGreaterThanOrEqual(0);
    // mj_step contacts describe the pose before integration. Re-query the
    // outgoing pose on independent state so the test cannot alter the run.
    const probe = new mujoco.MjData(model);
    let maxX = -Infinity, impactSpeed = 0, maxDepth = 0;
    try {
      for (let frame = 0; frame < Math.ceil(1.9 * hz); frame++) {
        state = engine.step({ ...idle, moveForward: 1 })!;
        maxX = Math.max(maxX, state.position.x);
        if (state.position.x < limit - 0.7) continue;
        impactSpeed = Math.max(impactSpeed, state.linearVelocity.x);
        probe.qpos.set(data.qpos);
        probe.mocap_pos.set(data.mocap_pos);
        probe.mocap_quat.set(data.mocap_quat);
        mujoco.mj_fwdPosition(model, probe);
        const contacts = probe.contact;
        try {
          for (let i = 0; i < probe.ncon; i++) {
            const contact = contacts.get(i)!;
            try {
              const other = contact.geom1 === wall ? contact.geom2 : contact.geom2 === wall ? contact.geom1 : -1;
              if (other >= 0 && bindings.ownedBodyIds.has(model.geom_bodyid[other])) {
                maxDepth = Math.max(maxDepth, -contact.dist);
              }
            } finally {
              contact.delete();
            }
          }
        } finally {
          contacts.delete();
        }
      }
    } finally {
      probe.delete();
    }
    expect(impactSpeed).toBeGreaterThan(5.5);
    expect(maxX).toBeGreaterThan(limit - 0.35);
    expect(maxX).toBeLessThan(limit - 0.26);
    expect(maxDepth).toBeLessThan(0.0001);
    expect(state.circuitBreakerTrips).toBe(0);
  } finally {
    engine.dispose();
  }
});

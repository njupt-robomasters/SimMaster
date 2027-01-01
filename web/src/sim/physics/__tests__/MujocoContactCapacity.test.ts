import { expect, it } from 'vitest';
import { MujocoDirectEngine } from '../MujocoDirectCore';
import { loadRealSceneRequest, makeIdleStep } from './physicsFixture';
import { physics } from './tunnelVisualProbe';

it.each(['wheel_leg', 'tunnel_sentry'] as const)(
  'bounds the %s solver working set without dropping 512 simultaneous contacts',
  async (profile) => {
    const engine = new MujocoDirectEngine();
    try {
      const req = loadRealSceneRequest('lab_flat', profile, 7, {
        spawnPosOverride: { x: 0, y: 0 }, spawnYawOverride: 0,
      });
      const first = await engine.loadScene(req);
      expect(first.ok, first.error).toBe(true);
      for (let i = 0; i < 75; i++) engine.step(makeIdleStep(0, { dtSec: 1 / 60 }));
      const settled = physics(engine);
      settled.mujoco.mj_forward(settled.model, settled.data);
      const pose = Float64Array.from(settled.data.qpos);
      expect(settled.data.ncon).toBeGreaterThan(0);

      // Overload one constraint solve with coincident supports at the same
      // settled pose. This is a capacity check, not a driving scenario.
      const floor = req.arenaXml.match(/<geom name="lab_floor"[^>]+\/>/)![0];
      const copies = Math.ceil(520 / settled.data.ncon);
      const stack = Array.from({ length: copies }, (_, i) =>
        floor.replace('name="lab_floor"', 'name="support_' + i + '"'),
      );
      req.arenaXml = req.arenaXml.replace(floor, stack.join('\n'));
      const load = await engine.loadScene(req);
      expect(load.ok, load.error).toBe(true);
      const { mujoco, model, data } = physics(engine);
      data.qpos.set(pose);
      mujoco.mj_forward(model, data);
      expect(data.ncon).toBeGreaterThanOrEqual(512);
      expect(data.nefc).toBeGreaterThanOrEqual(2048);
      expect(Number(data.narena)).toBeLessThanOrEqual(16 * 1024 * 1024);
      expect(Number(data.maxuse_arena)).toBeLessThan(Number(data.narena) * 0.5);
    } finally {
      engine.dispose();
    }
  },
);

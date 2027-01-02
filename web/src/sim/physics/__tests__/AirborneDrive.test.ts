import type { MainModule, MjData, MjModel } from 'mujoco-js';
import { describe, expect, it } from 'vitest';
import type { DirectControlInput } from '@/contracts';
import { vec3 } from '../../math3d';
import { KinematicFallbackWorld } from '../KinematicFallbackWorld';
import { MujocoDirectEngine } from '../MujocoDirectCore';
import type { ContactGuardState, RobotModelBindings } from '../mujocoWorkerTypes';
import { loadManifest, loadRealSceneRequest, makeStep, withTestStep } from './physicsFixture';

interface PhysicsProbe {
  mujoco: MainModule;
  model: MjModel;
  data: MjData;
  bindings: RobotModelBindings;
  guard: ContactGuardState;
}

function momentum({ mujoco: mj, model, data, bindings }: PhysicsProbe) {
  // mj_step returns qpos/qvel at t+dt but leaves derived velocity fields at t.
  mj.mj_comPos(model, data);
  mj.mj_comVel(model, data);
  mj.mj_subtreeVel(model, data);
  const base = bindings.baseBodyId * 3;
  return {
    angular: data.subtree_angmom.slice(base, base + 3) as Float64Array,
    horizontal: data.subtree_linvel.slice(base, base + 2) as Float64Array,
  };
}

const dtSec = 0.0025;
const drive = makeStep(0, {
  dtSec, legStance: 'low', spinRateRadS: 12.5, powerLimitEnabled: true, powerLimitW: 80,
});

describe('wheel support and angular momentum', () => {
  it.each([
    ['lab_flat', 0], ['lab_flat', 1], ['lab_flat', -1],
    ['rmul2027_3v3', 1], ['rmuc2027_7v7', -1],
  ] as const)('coasts through spin, reverse and steer inputs in %s after launch at spin %i', async (arena, spinDirection) => {
    const engine = new MujocoDirectEngine();
    try {
      const loaded = await engine.loadScene(loadRealSceneRequest(arena, 'wheel_leg', 3, { spawnYawOverride: 0 }));
      expect(loaded.ok, loaded.error).toBe(true);
      const probe = engine as unknown as PhysicsProbe;
      const { data, bindings: b, guard } = probe;
      for (let i = 0; i < 600; i++) engine.step({ ...drive, spinDirection });
      expect(guard.isGrounded).toBe(true);
      expect(guard.wheelLoadN).toBeGreaterThan(b.totalMassKg * 7);
      const launch = engine.step(withTestStep(drive, { jump: true, jumpJustPressed: true, spinDirection: 1 }))!;
      expect(launch.isGrounded).toBe(false);
      const initial = momentum(probe);
      if (spinDirection) expect(launch.angularVelocity.z * spinDirection).toBeGreaterThan(11);
      else expect(Math.abs(launch.angularVelocity.z)).toBeLessThan(0.01);

      let largestAngularError = 0;
      let largestHorizontalError = 0;
      let largestYawChange = 0;
      for (let i = 1; i < 224; i++) {
        const state = engine.step({
          ...drive,
          moveRight: i % 50 < 25 ? 1 : -1,
          spinDirection: i < 38 ? 1 : i < 90 ? -1 : 0,
          gimbalWorldYawRad: i > 85 ? 0.55 : 0,
        })!;
        expect(state.isGrounded).toBe(false);
        expect(guard.traction).toBe(0);
        const force = data.xfrc_applied.subarray(b.baseBodyId * 6, b.baseBodyId * 6 + 6);
        expect(Math.hypot(...force)).toBe(0);
        const current = momentum(probe);
        const delta = current.angular.map((v, j) => v - initial.angular[j]);
        const deltaV = current.horizontal.map((v, j) => v - initial.horizontal[j]);
        largestAngularError = Math.max(largestAngularError, Math.hypot(...delta));
        largestHorizontalError = Math.max(largestHorizontalError, Math.hypot(...deltaV));
        largestYawChange = Math.max(largestYawChange, Math.abs(state.angularVelocity.z - launch.angularVelocity.z));
      }
      // Whole-subtree values include the real reaction to changing gimbal orientation.
      expect(largestAngularError).toBeLessThan(0.01);
      expect(largestHorizontalError).toBeLessThan(0.0025); // m/s, 400 Hz implicit integration
      expect(largestYawChange).toBeLessThan(0.6);

      let landed = false;
      let maxTouchdownRate = 0;
      for (let i = 0; i < 400; i++) {
        const state = engine.step(drive)!;
        if (!landed && state.isGrounded) {
          landed = true;
          expect(guard.traction).toBeLessThan(0.1);
        }
        maxTouchdownRate = Math.max(maxTouchdownRate, Math.abs(state.angularVelocity.z));
      }
      expect(landed).toBe(true);
      expect(maxTouchdownRate).toBeLessThan(14);
      expect(guard.traction).toBeGreaterThan(0.9);
      expect(engine.getCircuitBreakerTrips()).toBe(0);
    } finally {
      engine.dispose();
    }
  });

  it.each([-8, 8])('recovers from one-wheel touchdown on a %i degree cross slope under 80 W', async (angle) => {
    const engine = new MujocoDirectEngine();
    try {
      const half = angle * Math.PI / 360;
      const scene = loadRealSceneRequest('lab_flat', 'wheel_leg', 3, {
        spawnYawOverride: 0, spawnPosOverride: { x: 0, y: 0, z: 0.45 },
        arenaXmlOverride: `<mujoco><worldbody>
          <geom type="plane" size="10 10 0.1" quat="${Math.cos(half)} ${Math.sin(half)} 0 0"/>
        </worldbody></mujoco>`,
      });
      const loaded = await engine.loadScene(scene);
      expect(loaded.ok, loaded.error).toBe(true);
      const { mujoco, model, data, bindings, guard } = engine as unknown as PhysicsProbe;
      data.qpos[bindings.rootQposAdr + 2] += 0.22;
      data.qvel.fill(0);
      mujoco.mj_forward(model, data);
      let landed = false, both = false, peakSpin = 0, rebound = 0;
      for (let i = 0; i < 600; i++) {
        const state = engine.step({ ...drive, spinDirection: i < 170 ? 1 : 0 })!;
        if (!state.isGrounded && !landed) {
          expect(guard.traction).toBe(0);
          continue;
        }
        const touching = new Set<number>();
        const contacts = data.contact;
        try {
          for (let j = 0; j < data.ncon; j++) {
            const contact = contacts.get(j)!;
            try {
              if (contact.efc_address < 0) continue;
              for (const geom of [contact.geom1, contact.geom2]) {
                const body = model.geom_bodyid[geom];
                if (bindings.wheelContactBodyIds.has(body)) touching.add(body);
              }
            } finally {
              contact.delete();
            }
          }
        } finally {
          contacts.delete();
        }
        if (!landed) {
          landed = true;
          expect(touching.size).toBe(1);
          const [wheel] = touching;
          expect(Math.sign(data.xpos[wheel * 3 + 1])).toBe(Math.sign(angle));
          expect(guard.traction).toBeLessThan(0.1);
        }
        both ||= touching.size === 2;
        peakSpin = Math.max(peakSpin, Math.abs(state.angularVelocity.z));
        rebound = Math.max(rebound, state.linearVelocity.z);
      }
      expect(both).toBe(true);
      expect(peakSpin).toBeGreaterThan(6);
      expect(peakSpin).toBeLessThan(14);
      expect(rebound).toBeLessThan(0.5);
      expect(guard.traction).toBeGreaterThan(0.9);
      expect(engine.getCircuitBreakerTrips()).toBe(0);
    } finally {
      engine.dispose();
    }
  });

  it('rejects stale support during coyote time and against a vertical wall', async () => {
    const engine = new MujocoDirectEngine();
    try {
      const scene = loadRealSceneRequest('lab_flat', 'wheel_leg', 3, {
        spawnYawOverride: 0, spawnPosOverride: { x: 0, y: 0, z: 0.20 },
        arenaXmlOverride: `<mujoco><worldbody>
          <geom type="plane" size="10 10 0.1"/>
          <geom type="box" size="0.1 5 1" pos="0.416 0 1"/>
        </worldbody></mujoco>`,
      });
      const loaded = await engine.loadScene(scene);
      expect(loaded.ok, loaded.error).toBe(true);
      const { data, bindings: b, guard } = engine as unknown as PhysicsProbe;
      for (let i = 0; i < 240; i++) engine.step(drive);
      expect(guard.traction).toBeGreaterThan(0.8);
      // Simulate leaving the edge between controller samples. mj_step still holds floor contacts.
      data.qpos[b.rootQposAdr + 2] += 0.25;
      data.qpos[b.rootQposAdr] = 0;
      const unweighted = engine.step({ ...drive, spinDirection: -1, moveForward: 1 })!;
      expect(unweighted.isGrounded).toBe(false);
      expect(guard.wallNormals.length).toBeGreaterThan(0);
      expect(Math.hypot(...data.xfrc_applied.slice(b.baseBodyId * 6, b.baseBodyId * 6 + 6))).toBe(0);
      const jump = engine.step(withTestStep(drive, { jump: true, jumpJustPressed: true }))!;
      expect(jump.linearVelocity.z).toBeGreaterThan(2);
    } finally {
      engine.dispose();
    }
  });

  const input: DirectControlInput = {
    moveForward: 1, moveRight: 0, gimbalYawDeltaRad: 0, gimbalPitchDeltaRad: 0,
    firePrimary: false, fireSecondary: false, spinTop: true, jump: false,
    crouchOrFold: false, boostCap: false, cameraMode: 1, freeFlyUp: 0, freeFlyFast: false,
  };

  it.each([[1, true], [10, false]] as const)('coasts beyond the ledge and checks coyote time after %i ticks', (ticks, canJump) => {
    const world = new KinematicFallbackWorld();
    world.setArena('rmuc2027_7v7');
    world.spawnRobot(3, loadManifest('wheel_leg'), { position: vec3(1.6, 0, 0), yawRad: 0 });
    const reverse = { ...input, moveForward: -1, spinTop: false };
    for (let i = 0; i < 80 && world.getRobotState(3)!.position.x >= 1.38; i++) {
      world.step(3, 0.01, 0.01, reverse, false, false);
    }
    const edge = world.getRobotState(3)!;
    expect(edge.position.x).toBeLessThan(1.38);
    expect(edge.isGrounded).toBe(false);
    expect(edge.linearVelocity.z).toBeLessThan(0);
    for (let i = 0; i < ticks; i++) world.step(3, 0.01, 0.01, input, false, false);
    world.step(3, 0.01, 0.01, { ...input, jump: true }, false, false);
    const state = world.getRobotState(3)!;
    expect(state.isGrounded).toBe(false);
    expect(state.angularVelocity.z).toBe(edge.angularVelocity.z);
    expect(state.linearVelocity.x).toBe(edge.linearVelocity.x);
    expect(state.linearVelocity.z > 0).toBe(canJump);
    world.spawnRobot(3, loadManifest('wheel_leg'), { position: vec3(1.6, 0, 0), yawRad: 0 });
    expect(world.getRobotState(3)?.isGrounded).toBe(true);
  });

  it.each(['powered', 'cut', 'restored', 'zero-height'] as const)(
    'handles a jump queued just before touchdown while the drive is %s',
    (policy) => {
      const world = new KinematicFallbackWorld();
      world.spawnRobot(3, loadManifest('wheel_leg'), { position: vec3(0, 0, 0.22), yawRad: 0 });
      const step = (jump: boolean) =>
        world.step(3, 0.01, 0.01, { ...input, moveForward: 0, spinTop: false, jump }, true, false);
      step(true);
      expect(world.getRobotState(3)?.isGrounded).toBe(false);
      if (policy === 'cut' || policy === 'restored') world.setChassisPowerLimit(3, 80, 5, false);
      if (policy === 'zero-height') world.setRobotParameters({ jumpHeightM: 0 });
      step(false);
      if (policy === 'restored') world.setChassisPowerLimit(3, 80, 0, true);
      for (let i = 0; i < 6; i++) step(false);
      const landed = world.getRobotState(3)!;
      expect(landed.isGrounded).toBe(policy !== 'powered');
      expect(landed.linearVelocity.z > 0).toBe(policy === 'powered');
      if (policy === 'zero-height') {
        step(true);
        expect(world.getRobotState(3)?.isGrounded).toBe(true);
      }
    },
  );

  it('keeps kinematic wheel contact down the continuous 7V7 ramp', () => {
    const world = new KinematicFallbackWorld();
    world.setArena('rmuc2027_7v7');
    world.spawnRobot(3, loadManifest('wheel_leg'), { position: vec3(2.4, 0, 0), yawRad: 0 });
    for (let i = 0; i < 100; i++) {
      world.step(3, 0.01, 0.01, { ...input, spinTop: false }, false, false);
      expect(world.getRobotState(3)?.isGrounded).toBe(true);
    }
    expect(world.getRobotState(3)!.position.x).toBeGreaterThan(3.67);
  });

  it('does not turn, brake or accelerate an airborne kinematic test body', () => {
    const world = new KinematicFallbackWorld();
    world.setArena('lab_flat');
    world.spawnRobot(3, loadManifest('wheel_leg'), { position: vec3(0, 0, 0), yawRad: 0 });
    for (let i = 0; i < 30; i++) world.step(3, 0.01, 0.01, input, false, false);
    const before = world.getRobotState(3)!;
    expect(before.angularVelocity.z).toBeGreaterThan(5);
    for (let i = 0; i < 42; i++) {
      world.step(3, 0.01, 0.01, { ...input, jump: i === 0, spinTop: false, moveForward: -1 }, false, false);
      const state = world.getRobotState(3)!;
      expect(state.isGrounded).toBe(false);
      expect(state.angularVelocity.z).toBe(before.angularVelocity.z);
      expect(state.linearVelocity.x).toBe(before.linearVelocity.x);
      expect(state.linearVelocity.y).toBe(before.linearVelocity.y);
    }
  });
});

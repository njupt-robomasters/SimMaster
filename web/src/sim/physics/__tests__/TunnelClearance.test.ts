import { Raycaster, Vector3 } from 'three';
import { describe, expect, it } from 'vitest';
import { ArenaBallisticsCollider, buildArenaColliderFromXml, MujocoDirectEngine, vec3 } from '../../index';
import { EMPTY_DIRECT_INPUT } from '../../sessionFrameAssembler';
import { KinematicFallbackWorld } from '../KinematicFallbackWorld';
import { MUJOCO_SUBSTEP_SEC } from '../mujocoWorkerTypes';
import { loadRealSceneRequest, makeStep } from './physicsFixture';
import { loadGeometry, makeLintelProbe, physics } from './tunnelVisualProbe';

const arena = 'rmul2027_3v3';

describe('RMUL 3V3 tunnel', () => {
  it('matches the field.glb slopes on both sides of both 800 mm openings', async () => {
    const scene = await loadGeometry('arenas/' + arena + '/field.glb');
    const engine = new MujocoDirectEngine();
    try {
      const req = loadRealSceneRequest(arena, 'tunnel_sentry', 7);
      const loaded = await engine.loadScene(req);
      expect(loaded.ok).toBe(true);
      const colliders = [
        ArenaBallisticsCollider.fromSnapshot(loaded.arenaCollider!),
        buildArenaColliderFromXml(arena, req.arenaXml, req.propsXml),
      ];
      const down = vec3(0, 0, -1);
      for (const side of [1, -1]) {
        for (const edge of [-1, 1]) {
          // Sample both ends of the shoulder as well as its center. A shortened
          // collider can match the centerline while leaving the leading edge clear.
          for (const [along, offset] of [[2.326, 0.03], [2.5, 0.01], [2.5, 0.03], [2.5, 0.05], [2.674, 0.03]]) {
            const x = 6 - side * along;
            const y = 4 - side * (-3.46 + edge * (0.48 + offset));
            const ray = new Raycaster(new Vector3(x, 1, -y), new Vector3(0, -1, 0));
            const visual = ray.intersectObject(scene, true)[0].distance;
            expect(1 - visual).toBeCloseTo(0.27 - offset, 6);
            const origin = vec3(x, y, 1);
            expect(engine.castAuthoritativeProjectileRay(origin, down).distance).toBeCloseTo(visual, 6);
            for (const collider of colliders) {
              expect(collider.raycast(origin, down, 1)?.distance).toBeCloseTo(visual, 6);
            }
          }
          const through = vec3(6 - side * 2, 4 - side * (-3.46 + edge * 0.3999), 0.2499);
          const dir = vec3(-side, 0, 0);
          expect(engine.castAuthoritativeProjectileRay(through, dir).distance).toBeGreaterThan(1);
          for (const collider of colliders) expect(collider.raycast(through, dir, 1)).toBeNull();
        }
      }
    } finally {
      engine.dispose();
    }
  });

  it.each([
    // side, approach direction, forward/reverse, target speed, enable 80 W limit
    [1, 1, 1, 3.5, false], [-1, -1, -1, 3.5, false],
    [1, -1, -1, 6, false], [-1, 1, 1, 6, false],
    [1, -1, 1, 3.5, true], [-1, 1, -1, 3.5, true],
    [1, 1, -1, 6, true], [-1, -1, 1, 6, true],
  ] as const)('side %i, approach %i, drive %i, %f m/s, power limit %s', async (side, direction, drive, speed, limited) => {
    const yaw = direction * drive === 1 ? 0 : Math.PI;
    const engine = new MujocoDirectEngine();
    const command = (move: number, fold: boolean, dtSec = 0.02) => makeStep(yaw, {
      moveForward: drive * move, maxSpeedMps: speed, dtSec, wantFold: fold,
      powerLimitEnabled: limited, powerLimitW: 80, superCapEnabled: !limited,
    });
    try {
      const tunnelX = 6 - side * 2.5;
      const tunnelY = 4 + side * 3.46;
      for (const mode of ['partial', 'holding', 'folded', 'standing']) {
        const req = loadRealSceneRequest(arena, 'tunnel_sentry', side === 1 ? 7 : 107, { spawnYawOverride: yaw });
        req.spawnPosition.x = tunnelX - direction * (mode === 'partial' || mode === 'holding' ? 1.35 : 2);
        req.spawnPosition.y = tunnelY;
        expect((await engine.loadScene(req)).ok).toBe(true);
        const probe = await makeLintelProbe(engine, side);
        for (let i = 0; i < (mode === 'folded' ? 40 : 5); i++) engine.step(command(0, mode === 'folded'));
        let released = false, blocked = false, entered = false, progress = -1.35;
        for (let i = 0; i < 600; i++) {
          const dt = progress < -0.56 ? 0.02 : MUJOCO_SUBSTEP_SEC;
          if (progress >= -0.56 && !entered) {
            entered = true;
            // A short run-up does not reach the requested top speed. Exercise
            // the exact approach speed too, without bypassing the 80 W cases.
            if (!limited) {
              const { data, bindings } = physics(engine);
              data.qvel[bindings.rootDofAdr] = direction * speed;
            }
          }
          const fold = mode === 'folded' || mode === 'holding' || (mode === 'partial' && !released);
          const state = engine.step(command(1, fold, dt))!;
          progress = (state.position.x - tunnelX) * direction;
          if (mode === 'partial' && progress >= -0.35 && !released) {
            // Q while pitch is still in motion, before isFolded becomes true.
            expect(state.joints.pitch1_joint).toBeGreaterThan(0.1);
            expect(state.joints.pitch1_joint).toBeLessThan(1.145);
            released = true;
          }
          blocked ||= !!state.unfoldBlocked;
          if (progress > -0.56) expect(probe(), mode).toBeNull();
          if (progress > 0.55 || (mode !== 'folded' && i >= 180)) break;
        }
        expect(entered, mode).toBe(true);
        expect(released, mode).toBe(mode === 'partial');
        expect(blocked, mode).toBe(mode === 'partial');
        if (mode === 'folded') {
          expect(progress).toBeGreaterThan(0.55);
        } else {
          if (mode === 'standing') expect(progress).toBeLessThan(0);
          for (let i = 0; i < 130 && progress > -0.7; i++) {
            // Keeping E latched at a partial approach must not jam the chassis.
            const state = engine.step(command(-1, mode === 'holding', 0.01))!;
            progress = (state.position.x - tunnelX) * direction;
            expect(probe(), mode + ' reverse').toBeNull();
          }
          expect(progress, mode).toBeLessThanOrEqual(-0.7);
        }
        expect(engine.getCurrentState()!.circuitBreakerTrips).toBe(0);
      }
    } finally {
      engine.dispose();
    }
  }, 30_000);

  it('rejects an unsafe joint increment even outside mapped tunnel zones and allows safe retraction', async () => {
    const engine = new MujocoDirectEngine();
    try {
      const req = loadRealSceneRequest(arena, 'tunnel_sentry', 7, { spawnYawOverride: 0 });
      req.arenaId = 'lab_flat'; // same rigid obstacle, without the mapped low-profile zone
      req.spawnPosition.x = 4.7;
      req.spawnPosition.y = 7.46;
      expect((await engine.loadScene(req)).ok).toBe(true);
      const fold = makeStep(0, { wantFold: true });
      for (let i = 0; i < 50; i++) engine.step(fold);
      expect(engine.getCurrentState()!.isFolded).toBe(true);
      // The main thread applies WASM first, then live mouse/auto-aim deltas
      // before assembling the render and network frame.
      const world = new KinematicFallbackWorld();
      world.setArena(arena);
      world.spawnRobot(7, req.robotManifest);
      const solved = engine.getCurrentState()!;
      world.setRobotPoseDirect(7, solved.position, solved.orientation, solved.joints,
        solved.linearVelocity, solved.angularVelocity, { isFolded: solved.isFolded });
      world.applyLocalGimbalOnly(7, 0, { ...EMPTY_DIRECT_INPUT, cameraMode: 2, gimbalYawDeltaRad: 0.2 }, true, false);
      world.setGimbalAngles(7, 0.32, 0.14);
      const shown = world.getRobotState(7)!;
      expect(shown.gimbalWorldYawRad).toBeCloseTo(0.32);
      expect(shown.isFolded).toBe(true);
      expect(shown.joints).toMatchObject(solved.joints);
      const { mujoco, model, data, bindings } = physics(engine);
      data.qpos[bindings.rootQposAdr] = 3.5;
      data.qvel.fill(0);
      mujoco.mj_forward(model, data);
      const probe = await makeLintelProbe(engine, 1);
      let blocked = false;
      for (let i = 0; i < 40; i++) {
        const state = engine.step(makeStep(0))!;
        blocked ||= !!state.unfoldBlocked;
        expect(probe()).toBeNull();
      }
      expect(blocked).toBe(true);
      for (let i = 0; i < 50; i++) engine.step(fold);
      expect(engine.getCurrentState()!.isFolded).toBe(true);
    } finally {
      engine.dispose();
    }
  });
});

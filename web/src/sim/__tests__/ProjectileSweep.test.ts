import { afterEach, describe, expect, it, vi } from 'vitest';
import { BallisticsEngine, type CombatTarget } from '../combat/BallisticsEngine';
import * as frames from '../combat/combatTargetBuilders';
import { ArenaBallisticsCollider, ArenaGeomType } from '../physics/ArenaBallisticsCollider';
import { vec3 } from '../math3d';

const bounds = { halfWidthX: 1, halfDepthY: 1 };
const zero = vec3(0, 0, 0);
const target: CombatTarget = {
  targetId: 103, kind: 'robot-armor', team: 'blue', isAlive: true,
  position: vec3(0, 0, 1), orientation: { x: 0, y: 0, z: 0, w: 1 },
  linearVelocity: zero, angularVelocity: zero, hullHeightM: 0, hullRadiusM: 0,
  armorPlates: [
    { armorId: 1, localCenterM: zero, localNormal: vec3(1, 0, 0), widthM: 0.135, heightM: 0.1 },
  ],
};

afterEach(() => vi.restoreAllMocks());

describe('Per-frame projectile sweep', () => {
  it('shares a plate transform only at identical substep offsets, including fractional carry', () => {
    const predict = vi.spyOn(frames, 'predictArmorPlateFrame');
    const engine = new BallisticsEngine();
    const moving = { ...target, linearVelocity: vec3(0, 2, 0), angularVelocity: vec3(0, 0, 10) };
    const shots = [0, 0, 0.0008].map((remainder) => {
      const p = engine.spawnProjectile(3, vec3(0.125, 0, 1), vec3(-1, 0, 0), 25);
      p.substepRemainderSeconds = remainder;
      return p;
    });
    engine.step(0.0024, [moving], bounds);
    expect(predict.mock.calls.map((call) => call[2])).toEqual([0, -0.003, -0.002, -0.001]);
    expect(shots[0].position).toEqual(shots[1].position);
    expect(shots[0].position).not.toBe(shots[1].position);
    expect(shots[2].position.x).toBeLessThan(shots[1].position.x);
    const previous = shots[0].position;
    predict.mockClear();
    const hits = engine.step(0.004, [moving], bounds);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ targetId: 103, armorId: 1 });
    expect(predict.mock.calls[0][2]).toBe(0);
    expect(previous.x).toBeGreaterThan(shots[0].position.x);
  });

  it('reselects targets on rebound inside the frame and never scores an indirect hit', () => {
    const run = (frames: number) => {
      const engine = new BallisticsEngine({ gravityMps2: 0, dragCoefficient: 0 });
      const shot = engine.spawnProjectile(3, vec3(0.8, 0, 1), vec3(1, 0, 0), 25);
      for (let i = 0; i < frames; i++) expect(engine.step(0.2 / frames, [target], bounds)).toEqual([]);
      return shot;
    };
    const shot = run(1);
    expect(shot.bounceCount).toBe(2);
    expect(shot.hasHitTarget).toBe(true);
    expect(shot).toEqual(run(200));
  });

  it('skips empty arena space but retains a moved prop, a thin wall and the contact lookahead', () => {
    const mat: [number, number, number, number, number, number, number, number, number] = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    const collider = ArenaBallisticsCollider.fromSnapshot({
      arenaId: 'test', meshes: [],
      geoms: [
        { geomId: 1, name: 'ground', type: ArenaGeomType.Plane, mat, pos: [0, 0, 0],
          size: [0, 0, 0], meshIndex: -1, group: 0, isDynamicProp: false },
        { geomId: 2, name: 'gate', type: ArenaGeomType.Box, mat, pos: [1, 0, 1],
          size: [0.001, 0.1, 0.1], meshIndex: -1, group: 0, isDynamicProp: true },
        { geomId: 3, name: 'wall', type: ArenaGeomType.Box, mat, pos: [0.14, 0.25, 1],
          size: [0.001, 0.1, 0.1], meshIndex: -1, group: 0, isDynamicProp: false },
      ],
    });
    const probe = vi.spyOn(collider, 'sweepSegment');
    const engine = new BallisticsEngine({ gravityMps2: 0, dragCoefficient: 0 });
    const shot = engine.spawnProjectile(3, vec3(0, 0, 1), vec3(1, 0, 0), 25);
    engine.step(0.002, [], { ...bounds, collider });
    expect(probe).not.toHaveBeenCalled();
    collider.updateDynamicPropTransforms(new Float64Array([2, 0.082, 0, 1, ...mat]));
    const wall = engine.spawnProjectile(3, vec3(0.12, 0.25, 1), vec3(1, 0, 0), 30);
    const floor = engine.spawnProjectile(3, vec3(0, 0.5, 0.02), vec3(0, 0, -1), 20);
    engine.step(0.001, [], { ...bounds, collider });
    expect(probe).toHaveBeenCalledTimes(3);
    expect(shot.velocity.x).toBeLessThan(0);
    expect(wall.velocity.x).toBeLessThan(0);
    expect(floor.velocity.z).toBeGreaterThan(0);
  });

  it('retains the shared 50 ms damage interval across shooters', () => {
    const engine = new BallisticsEngine({ gravityMps2: 0, dragCoefficient: 0 });
    function hit(shooter: number) {
      engine.spawnProjectile(shooter, vec3(0.03, 0, 1), vec3(-1, 0, 0), 25);
      return engine.step(0.001, [target], bounds);
    }
    expect(hit(3)).toHaveLength(1);
    engine.step(0.048, [target], bounds);
    expect(hit(4)).toHaveLength(0);
    expect(hit(4)).toHaveLength(1);
  });
});

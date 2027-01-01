import { ARMOR_HIT_AREA } from '@/contracts/Armor';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BallisticsEngine, type CombatTarget } from '../combat/BallisticsEngine';
import * as frames from '../combat/combatTargetBuilders';
import { ArenaBallisticsCollider, ArenaGeomType } from '../physics/ArenaBallisticsCollider';
import { addVec3, dotVec3, scaleVec3, vec3 } from '../math3d';
import { willBallisticShotHit } from '../autoaim/BallisticFireControl';

const bounds = { halfWidthX: 1, halfDepthY: 1 };
const zero = vec3(0, 0, 0);
const target: CombatTarget = {
  targetId: 103, kind: 'robot-armor', team: 'blue', isAlive: true,
  position: vec3(0, 0, 1), orientation: { x: 0, y: 0, z: 0, w: 1 },
  linearVelocity: zero, angularVelocity: zero, hullHeightM: 0, hullRadiusM: 0,
  armorPlates: [
    { armorId: 1, localCenterM: zero, localNormal: vec3(1, 0, 0), ...ARMOR_HIT_AREA },
  ],
};

afterEach(() => vi.restoreAllMocks());

// Launch along the normal at a specific point (millimetres from the full plate's lower left).
function impactAt(unit: CombatTarget, id: number, x: number, y: number, ammo: '17mm' | '42mm') {
  const plate = unit.armorPlates.find(item => item.armorId === id)!;
  const { center, normal, right, up } = frames.predictArmorPlateFrame(unit, plate, 0);
  const point = addVec3(addVec3(center, scaleVec3(right, x * 0.001 - 0.0555)), scaleVec3(up, y * 0.001 - 0.048));
  const muzzlePosition = addVec3(point, scaleVec3(normal, 0.045));
  const muzzleForward = scaleVec3(normal, -1);
  const engine = new BallisticsEngine({ gravityMps2: 0, dragCoefficient: 0, dragCoefficient42mm: 0 });
  const shot = engine.spawnProjectile(3, muzzlePosition, muzzleForward, 24, ammo);
  const hits = engine.step(0.003, [unit], { halfWidthX: 20, halfDepthY: 10 });
  const gate = willBallisticShotHit({
    shooterId: 3, targets: [unit], mode: 'both', muzzlePosition, muzzleForward,
    projectileSpeedMps: 24, ammoType: ammo, maxFlightSec: 0.003, settings: engine.config,
  });
  expect(Boolean(gate)).toBe(Boolean(hits.length));
  expect(shot.bounceCount).toBe(1);
  expect(dotVec3(shot.velocity, normal)).toBeGreaterThan(0);
  return hits;
}

describe('2027 octagonal armor contact and 0x0206', () => {
  it.each(['17mm', '42mm'] as const)('reports edge coordinates and bounces off all four cut corners and the rim (%s)', ammo => {
    for (const [x, y] of [[0, 5], [111, 91], [5, 0], [106, 96], [3, 2], [108, 2], [3, 94], [108, 94]]) {
      expect(impactAt(target, 1, x, y, ammo)).toMatchObject([{ armorId: 1, hitPosXMm: x, hitPosYMm: y }]);
    }
    for (const [x, y] of [[2, 2], [109, 2], [2, 94], [109, 94], [3, 1.99], [-0.1, 48], [122, 48], [55, -10], [55, 106]]) {
      expect(impactAt(target, 1, x, y, ammo)).toEqual([]);
    }
  });

  it('keeps a contact on each 45° edge inside the detector after integer rounding', () => {
    for (const margin of [0.5, 1.5, 2.5, 3.5, 4.5]) {
      for (const [x, y] of [[margin, 5 - margin], [margin, 91 + margin],
                            [111 - margin, 5 - margin], [111 - margin, 91 + margin]]) {
        const [event] = impactAt(target, 1, x, y, '17mm');
        const { hitPosXMm: u, hitPosYMm: v } = event;
        expect(Math.min(u, 111 - u) + Math.min(v, 96 - v)).toBeGreaterThanOrEqual(5);
        expect(Math.abs(u - x)).toBe(0.5);
        expect(Math.abs(v - y)).toBe(0.5);
      }
    }
  });

  it.each(['red', 'blue'] as const)('keeps the full origin under a moving base shield and rotating outpost (%s)', team => {
    const base = frames.buildBaseTarget(team, 0.5, true);
    const outpost = frames.buildOutpostTarget(team, 1.2, 0, true);
    expect(base.armorPlates).toHaveLength(6);
    expect(outpost.armorPlates).toHaveLength(3);
    for (const unit of [base, outpost]) {
      for (const plate of unit.armorPlates) {
        expect(plate).toMatchObject({ widthM: 0.111, heightM: 0.096, chamferM: 0.005 });
        expect(impactAt(unit, plate.armorId, 60, 72, '17mm')).toMatchObject([
          { targetId: unit.targetId, armorId: plate.armorId, hitPosXMm: 60, hitPosYMm: 72 },
        ]);
      }
    }
    expect(impactAt(base, 3, 55, 47.9, '42mm')).toEqual([]);
    expect(impactAt(base, 3, 0, 48, '42mm')).toMatchObject([{ hitPosXMm: 0, hitPosYMm: 48 }]);
    expect(impactAt(base, 3, 109, 94, '42mm')).toEqual([]);
    const plate = base.armorPlates[3];
    const wholeFrame = frames.predictArmorPlateFrame(base, plate, 0);
    const aimFrame = frames.predictAimFrame(base, plate, 0);
    expect(aimFrame.center).toEqual(addVec3(wholeFrame.center, scaleVec3(wholeFrame.up, 0.024)));
  });
});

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

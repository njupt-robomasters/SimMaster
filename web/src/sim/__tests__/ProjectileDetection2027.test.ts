import { describe, expect, it } from 'vitest';
import { ARMOR_HIT_AREA } from '@/contracts/Armor';
import { willBallisticShotHit } from '../autoaim/BallisticFireControl';
import {
  BallisticsEngine, type CombatTarget, type ProjectileAmmoType, buildPowerRuneTarget,
} from '../combat/BallisticsEngine';
import { vec3 } from '../math3d';

const straight = { gravityMps2: 0, dragCoefficient: 0, dragCoefficient42mm: 0 };
const bounds = { halfWidthX: 10, halfDepthY: 10, arenaId: 'rmuc2027_7v7' } as const;
const normal = vec3(1, 0, 0);
const forward = vec3(-1, 0, 0);
const zero = vec3(0, 0, 0);
const plate = { armorId: 2, localCenterM: zero, localNormal: normal, ...ARMOR_HIT_AREA };
const unit: CombatTarget = {
  targetId: 103, kind: 'robot-armor', team: 'blue', isAlive: true,
  position: vec3(0, 0, 1), orientation: { x: 0, y: 0, z: 0, w: 1 },
  linearVelocity: zero, angularVelocity: zero, hullHeightM: 0, hullRadiusM: 0,
  armorPlates: [plate],
};

describe('RMUC tables 5-1, 5-2 and RMUL tables 3-7, 3-8', () => {
  for (const [ammo, limit] of [['17mm', 12], ['42mm', 8]] as const) {
    it.each(['robot-armor', 'base-armor', 'outpost-armor'] as const)(
      `uses strict ${ammo} normal speed for %s, including the next representable value`, kind => {
        const targets = [{ ...unit, kind }];
        const origin = vec3(0.045, 0, 1);
        for (const speed of [limit, limit + 2 ** -49, limit + 0.01, 10]) {
          const engine = new BallisticsEngine(straight);
          const shot = engine.spawnProjectile(3, origin, forward, speed, ammo);
          const hits = engine.step(0.01, targets, bounds);
          expect(hits).toHaveLength(speed > limit ? 1 : 0);
          if (speed > limit) expect(hits[0].impactNormalSpeedMps).toBe(speed);
          expect(shot.bounceCount).toBe(1);
          const predicted = willBallisticShotHit({
            shooterId: 3, targets, muzzlePosition: origin, muzzleForward: forward,
            ammoType: ammo, projectileSpeedMps: speed, settings: engine.config, maxFlightSec: 0.01,
          });
          expect(Boolean(predicted)).toBe(kind === 'base-armor' || speed > limit);
        }
      },
    );
  }

  it('reports only the normal component even on an inclined base and preserves a non-scoring bounce', () => {
    const target: CombatTarget = { ...unit, kind: 'base-armor', targetId: 110 };
    for (const inward of [4, 13]) {
      const engine = new BallisticsEngine(straight);
      const velocity = vec3(-inward, Math.sqrt(400 - inward ** 2), 0);
      const shot = engine.spawnProjectile(3, vec3(0.009, 0, 1), velocity, 20);
      const hits = engine.step(0.004, [target], bounds);
      expect(shot.velocity.x).toBeGreaterThan(0);
      expect(hits).toHaveLength(inward === 4 ? 0 : 1);
      if (inward === 13) expect(hits[0].impactNormalSpeedMps).toBeCloseTo(13, 10);
    }
  });

  it.each([
    ['rmuc2027_7v7', '17mm', 50], ['rmuc2027_7v7', '42mm', 200],
    ['rmul2027_3v3', '17mm', 50], ['rmul2027_3v3', '42mm', 50],
  ] as const)('times %s %s detections on each plate across shooters at %i ms', (arenaId, ammo, intervalMs) => {
    const engine = new BallisticsEngine(straight);
    const world = { ...bounds, arenaId };
    const fire = (shooter: number) => {
      engine.spawnProjectile(shooter, vec3(0.023, 0, 1), forward, 16, ammo);
      return engine.step(0.001, [unit], world);
    };
    expect(fire(3)).toHaveLength(1);
    engine.step((intervalMs - 2) / 1000, [unit], world);
    expect(fire(4)).toHaveLength(0);
    expect(fire(4)).toHaveLength(1);
    engine.clear();
    expect(fire(3)).toHaveLength(1);
  });

  it('shares the detector with a network report without blocking a different plate', () => {
    const engine = new BallisticsEngine(straight);
    engine.spawnProjectile(3, vec3(0.02, 0, 1), forward, 24);
    const [event] = engine.step(0.001, [unit], bounds);
    expect(engine.detectRemoteImpact({ ...event, shooterId: 4 })).toBe(false);
    expect(engine.detectRemoteImpact({ ...event, armorId: 1 })).toBe(true);
    engine.step(0.05, [], bounds);
    expect(engine.detectRemoteImpact(event)).toBe(true);
  });

  it('does not reject an exact 200 ms gap carried by 1 kHz frames late in a match', () => {
    const engine = new BallisticsEngine(straight);
    for (let i = 0; i < 1676; i++) engine.step(0.25, [], bounds);
    const fire = () => {
      engine.spawnProjectile(1, vec3(0.023, 0, 1), forward, 16, '42mm');
      return engine.step(0.001, [unit], bounds);
    };
    expect(fire()).toHaveLength(1);
    for (let i = 0; i < 199; i++) engine.step(0.001, [], bounds);
    expect(fire()).toHaveLength(1);
  });

  it('resolves first contact to a fraction of a millisecond and processes contacts chronologically', () => {
    const engine = new BallisticsEngine(straight);
    const radius = engine.config.collisionRadius17mmM;
    for (const time of [0.01025, 0.06024, 0.06025]) {
      engine.spawnProjectile(3, vec3(radius + time * 24, 0, 1), forward, 24);
    }
    const hits = engine.step(0.07, [unit], bounds);
    expect(hits.map(hit => hit.shotId)).toEqual([1, 3]);
    expect(hits[0].flightTimeSeconds).toBeCloseTo(0.01025, 11);
    expect(hits[1].flightTimeSeconds).toBeCloseTo(0.06025, 11);
  });
});

describe('RMUC §4.3.2.3 power-rune disc', () => {
  const rune: CombatTarget = {
    ...unit, targetId: 12, kind: 'power-rune-blade',
    armorPlates: [{ ...plate, widthM: 0.3, heightM: 0.3 }],
  };

  function fire(ammo: ProjectileAmmoType, y: number, z = 0) {
    const engine = new BallisticsEngine(straight);
    const shot = engine.spawnProjectile(3, vec3(0.03, y, 1 + z), forward, 20, ammo);
    const hits = engine.step(0.003, [rune], bounds);
    return { hits, bounces: shot.bounceCount };
  }

  it('uses a 300 mm sensor, a 308 mm physical plate and 17 mm ammunition only', () => {
    const target = buildPowerRuneTarget('red', {
      angle: 0, time: 0, amplitude: 0, frequency: 0, direction: 1,
    }, 1);
    expect(target.armorPlates[0]).toMatchObject({ widthM: 0.3, heightM: 0.3 });
    expect(fire('17mm', -0.15).hits).toMatchObject([{ hitPosXMm: -150, hitPosYMm: 0 }]);
    expect(fire('17mm', 0.15001)).toEqual({ hits: [], bounces: 1 });
    expect(fire('17mm', 0.1545)).toEqual({ hits: [], bounces: 0 });
    expect(fire('42mm', 0)).toEqual({ hits: [], bounces: 1 });
  });

  it('keeps diagonal rim contacts inside the disc after quantization to signed millimetres', () => {
    for (const x of [-0.11951, 0.11951]) {
      for (const y of [-0.09051, 0.09051]) {
        const [event] = fire('17mm', x, y).hits;
        expect(event).toBeDefined();
        expect(Math.abs(event.hitPosXMm - x * 1000)).toBeLessThan(1);
        expect(Math.abs(event.hitPosYMm - y * 1000)).toBeLessThan(1);
        expect(Math.hypot(event.hitPosXMm, event.hitPosYMm)).toBeLessThanOrEqual(150);
        expect(fire('17mm', x, 0.091).hits).toHaveLength(0);
      }
    }
  });

  it('keeps the specified one-millimetre radial precision around the entire rim', () => {
    for (let i = 0; i < 360; i++) {
      const angle = i * Math.PI / 180;
      const [event] = fire('17mm', 0.15 * Math.cos(angle), 0.15 * Math.sin(angle)).hits;
      const radius = Math.hypot(event.hitPosXMm, event.hitPosYMm);
      expect(radius, `angle ${i}°`).toBeGreaterThanOrEqual(149);
      expect(radius, `angle ${i}°`).toBeLessThanOrEqual(150);
    }
  });

  it('reserves rune auto fire for a 10 even when an inner boundary is rounded in millimetres', () => {
    const engine = new BallisticsEngine(straight);
    const at = (y: number) => willBallisticShotHit({
      shooterId: 3, targets: [{ ...rune, litMask: 1 << plate.armorId }],
      muzzlePosition: vec3(0.03, y, 1), muzzleForward: forward, ammoType: '17mm',
      projectileSpeedMps: 20, settings: engine.config, maxFlightSec: 0.003,
    });
    expect(at(0.01449)).toBeTruthy();
    expect(at(0.01451)).toBeNull();
    expect(at(0.015)).toBeNull();
  });
});

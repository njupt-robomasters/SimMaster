import { describe, expect, it } from 'vitest';
import { RESTING_PROJECTILE_BUDGET } from '@/contracts';
import { BallisticsEngine, type ProjectileAmmoType } from '../combat/BallisticsEngine';
import { vec3 } from '../math3d';

const bounds = { halfWidthX: 14, halfDepthY: 7.5 };

function drop(engine: BallisticsEngine, i: number, type: ProjectileAmmoType = '17mm') {
  const shot = engine.spawnProjectile(3, vec3(type === '42mm' ? i * 0.03 : i / 100, 1, 0.02), vec3(1, 0, 0), 0, type);
  engine.setProjectileResting(shot);
  return shot;
}

describe('Resting projectile display budget', () => {
  it('replaces only the oldest floor visual per caliber, never live shots or room data', () => {
    const engine = new BallisticsEngine();
    const active = engine.activeProjectiles;
    const small = RESTING_PROJECTILE_BUDGET[17];
    const heavy = RESTING_PROJECTILE_BUDGET[42];
    const oldest = drop(engine, 0);
    for (let i = 1; i < small; ++i) drop(engine, i);
    for (let i = 0; i < heavy; ++i) drop(engine, i, '42mm');
    expect(engine.hasFlyingProjectiles).toBe(false);
    const first = engine.getRenderProjectiles();
    expect(engine.getRenderProjectiles()).toBe(first);
    expect(Object.isFrozen(first)).toBe(true);
    const latestSmall = drop(engine, 901);
    const latestHeavy = drop(engine, 902, '42mm');
    const next = engine.getRenderProjectiles();
    expect(next.length).toBe(small + heavy);
    expect(engine.getRenderProjectiles()).toBe(next);
    expect(next[0].id).toBe(latestSmall.id);
    expect(next[small].id).toBe(latestHeavy.id);
    expect(next.filter((row, i) => row !== first[i])).toHaveLength(2);
    expect(active).toHaveLength(small + heavy + 2);
    expect(oldest.isExpired).toBe(false);
    expect(active[0]).toBe(oldest);
    const flying = engine.spawnProjectile(103, vec3(1, 1, 1), vec3(1, 0, 0), 24);
    const muzzle = engine.getRenderProjectiles()[0];
    expect(engine.hasFlyingProjectiles).toBe(true);
    engine.step(0.01, [], bounds);
    expect(muzzle.ageSeconds).toBe(0);
    expect(engine.getRenderProjectiles()[0]).toMatchObject({ id: flying.id, isResting: false, ageSeconds: flying.ageSeconds });
    expect(flying.position.x).toBeGreaterThan(1);
    expect(oldest.restingAgeSeconds).toBeCloseTo(0.01);
    engine.clear();
    expect(active).toHaveLength(0);
    expect(engine.hasFlyingProjectiles).toBe(false);
    expect(engine.getRenderProjectiles()).toHaveLength(0);
  });

  it('limits local overlap without hiding other elevations or touching the room inventory', () => {
    const engine = new BallisticsEngine();
    for (let i = 0; i < 100; ++i) drop(engine, 0, i % 2 ? '42mm' : '17mm');
    const overhead = drop(engine, 60);
    engine.setProjectileResting(overhead, vec3(0, 1, 0.35));
    const visible = engine.getRenderProjectiles();
    expect(visible.filter(row => row.caliberMm === 42)).toHaveLength(4);
    expect(visible.filter(row => row.caliberMm === 17)).toHaveLength(17);
    expect(visible.some(row => row.id === overhead.id)).toBe(true);
    expect(engine.activeProjectiles).toHaveLength(101);
    engine.setProjectileResting(overhead, vec3(0, 1, 0.02));
    expect(engine.getRenderProjectiles()).toHaveLength(20);
    expect(engine.getRenderProjectiles().some(row => row.id === overhead.id)).toBe(true);
  });

  it('leaves old frames intact on remote correction, arena changes and staggered expiry', () => {
    const engine = new BallisticsEngine({ maxRestingSeconds: 0.1 });
    const first = drop(engine, 1);
    engine.step(0.06, [], bounds);
    const second = drop(engine, 2);
    const third = drop(engine, 3, '42mm');
    const before = engine.getRenderProjectiles();
    engine.setProjectileResting(second, vec3(6, 1, 0.01));
    engine.configureArena('rmuc2027_7v7');
    const after = engine.getRenderProjectiles();
    expect(before[0]).toBe(after[0]);
    expect(before[1].position.x).toBe(0.02);
    expect(after[1].position.x).toBe(6);
    expect(before[2].luminous).toBe(false);
    expect(after[2].luminous).toBe(true);
    engine.step(0.05, [], bounds);
    expect(first.isExpired).toBe(true);
    expect(engine.activeProjectiles).toEqual([second, third]);
    expect(engine.getRenderProjectiles()).toEqual(after.slice(1));
    engine.step(0.06, [], bounds);
    expect(engine.getRenderProjectiles()).toHaveLength(0);
  });
});

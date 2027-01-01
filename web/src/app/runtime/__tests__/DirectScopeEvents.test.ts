import { describe, expect, it } from 'vitest';
import type { ArmorHitEvent0x0206 } from '@/sim/combat/ballisticKinematics';
import { SessionProjectiles } from '@/sim/session/SessionProjectiles';
import { DirectScopeEvents } from '../DirectScopeEvents';

function makeHit(id: number, targetId = 3): ArmorHitEvent0x0206 {
  return {
    armorId: id, shooterId: 103, shotId: id, targetId, ammoType: '17mm', surfaceKind: 'robot-armor',
    hitPosXMm: id * 11.2, hitPosYMm: id * 5.3, worldPosition: { x: 1, y: 1, z: 1 },
    impactNormalSpeedMps: 21, flightTimeSeconds: 0.1,
  };
}

describe('direct-control scope subscriptions', () => {
  it('counts every incoming armor hit, including authoritative hits, with the last coordinates per sample', () => {
    const events = new DirectScopeEvents();
    const rounds = new SessionProjectiles(() => {});
    const session = {
      subscribeArmorHit: rounds.hit.subscribe.bind(rounds.hit),
      subscribeShotFired: rounds.fired.subscribe.bind(rounds.fired),
    };
    const sample = (seat = 3, reset = 1) => events.sample(session, 'rmuc2027_7v7', seat, reset);
    expect(sample()).toEqual({ shots: 0 });
    rounds.hit.emit(makeHit(1));
    rounds.hit.emit({ ...makeHit(2), remote: true });
    rounds.hit.emit(makeHit(3, 4));
    rounds.hit.emit({ ...makeHit(3), surfaceKind: 'base-armor' });
    expect(sample()).toEqual({ shots: 0, hit: { sequence: 2, armorId: 2, xMm: 22, yMm: 11 } });
    expect(sample().hit?.sequence).toBe(2);
    rounds.hit.emit(makeHit(3));
    expect(sample(4)).toEqual({ shots: 0 });
    rounds.hit.emit(makeHit(1, 4));
    expect(sample(4).hit?.sequence).toBe(1);
    expect(sample(4, 2)).toEqual({ shots: 0 });
    events.clear();
    rounds.hit.emit(makeHit(1, 4));
    expect(sample(4, 2)).toEqual({ shots: 0 });
    events.clear();
  });

  it('counts only actual local launches and drains them once per sample', () => {
    const events = new DirectScopeEvents();
    const rounds = new SessionProjectiles(() => {});
    const session = {
      subscribeArmorHit: rounds.hit.subscribe.bind(rounds.hit),
      subscribeShotFired: rounds.fired.subscribe.bind(rounds.fired),
    };
    const sample = () => events.sample(session, 'rmuc2027_7v7', 7, 1);
    sample();
    const launch = (id: number) => {
      rounds.publish(id, { x: 1, y: 1, z: 1 }, { x: 23, y: 0, z: 0 }, 23, '17mm', { protectHeat: true });
    };
    launch(7);
    expect(sample()).toEqual({ shots: 1, shotRateHz: 0 });
    rounds.engine.step(0.125, [], { halfWidthX: 14, halfDepthY: 7.5 });
    launch(7);
    launch(107);
    rounds.engine.step(0.0625, [], { halfWidthX: 14, halfDepthY: 7.5 });
    launch(7);
    expect(sample()).toEqual({ shots: 2, shotRateHz: 16 });
    expect(sample()).toEqual({ shots: 0 });
    events.clear();
  });
});

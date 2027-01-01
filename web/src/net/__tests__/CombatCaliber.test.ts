import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WebLocalSession } from '@/sim/WebLocalSession';
import { AmmoType, encodeEnvelope, type HitReportMsg } from '../ProtoCodec';
import { combatRoom } from './combatRoom';

afterEach(() => { vi.restoreAllMocks(); });

const heavy = AmmoType.AMMO_42MM;
const infantry = AmmoType.AMMO_17MM;
const neutral = { x: -6, y: -3, z: 0 };

function clearDefense(session: WebLocalSession) {
  session.applyRefereeCommand('set-max-hp', 3, 600);
  session.applyRefereeCommand('full-hp', 3);
  const referee = session.getRefereeEngine();
  referee.updateField(new Map([[3, neutral]]));
  referee.advance(2.01);
}

async function range(ammo: 0 | 1) {
  const shooterId = ammo === heavy ? 101 : 103;
  const { host, inject } = await combatRoom(0, shooterId);
  const { session, mp } = host;
  const referee = session.getRefereeEngine();
  const hit = vi.fn();
  session.subscribeArmorHit(hit);
  const identity = (shotId: number) => ({ shotId, mapId: 0, resetSequence: mp.getArenaEpoch(), ammoType: ammo });
  function fire(id: number) {
    inject(2, encodeEnvelope({ fireShot: {
      ...identity(id), shooterId, muzzlePos: { z: 3 }, muzzleVel: { z: ammo === heavy ? 16 : 24 },
    } }));
  }
  function report(
    id: number, victimId: number, impactSpeed: number, armorId = 0,
    point: Pick<HitReportMsg, 'hitPosXMm' | 'hitPosYMm' | 'flightTimeS'> = {},
  ) {
    inject(2, encodeEnvelope({ hitReport: {
      ...identity(id), attackerId: shooterId, victimId, impactSpeed, armorId,
      hitPosXMm: 57, hitPosYMm: 46, flightTimeS: 0.1, ...point,
    } }));
  }
  return { session, referee, hit, fire, report };
}

describe('host impact speed, timing and raw damage', () => {
  it('rejects a cut corner before admission or sensor timing in both remote entry points', async () => {
    const { session, fire, hit, report } = await range(infantry);
    const contact = {
      attackerId: 103, victimId: 3, armorId: 0, targetType: 0, impactSpeedMps: 20,
      hitPosXMm: 0, hitPosYMm: 0, ammoType: '17mm' as const,
    };
    expect(session.applyRemoteArmorHit(contact)).toBe(false);
    fire(1);
    report(1, 3, 20, 0, { hitPosXMm: 0, hitPosYMm: 0 });
    report(1, 3, 20, 0, { hitPosXMm: 0, hitPosYMm: 5 });
    expect(hit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ hitPosXMm: 0, hitPosYMm: 5 }));
  });

  for (const [ammo, speed, raw] of [[infantry, 12, 20], [heavy, 8, 200]] as const) {
    it.each([3, 10, 11])(`applies exactly ${raw} HP to target %i above ${speed} m/s`, async victim => {
      const { session, referee, hit, fire, report } = await range(ammo);
      if (victim === 10) session.applyRefereeCommand('set-red-outpost-hp', undefined, 0);
      clearDefense(session);
      const hp = () => victim === 3 ? referee.getRobotSnapshot(3)!.hp
        : victim === 10 ? referee.getSnapshot().redBaseHp : referee.getSnapshot().redOutpostHp;
      const before = hp();
      expect(before).toBeGreaterThan(raw);
      fire(1);
      report(1, victim, 4);
      report(1, victim, speed);
      expect(hit).not.toHaveBeenCalled();
      expect(hp()).toBe(before);
      report(1, victim, speed + 2 ** -49);
      report(1, victim, speed + 1);
      expect(hit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        impactNormalSpeedMps: speed + 2 ** -49, hitPosXMm: 57, hitPosYMm: 46, targetId: victim,
      }));
      expect(hp()).toBe(before - raw);
    });
  }

  it.each([[heavy, 200], [infantry, 50]] as const)(
    'shares one clock per plate across network launches with ammo enum %i at %i ms', async (ammo, ms) => {
      const { session, hit, fire, report } = await range(ammo);
      const speed = ammo === heavy ? 10 : 20;
      fire(1);
      report(1, 11, speed);
      session.stepFrame((ms - 1) / 1000);
      fire(2);
      report(2, 11, speed);
      fire(3);
      report(3, 11, speed, 1);
      session.stepFrame(0.001);
      report(2, 11, speed);
      fire(4);
      report(4, 11, speed);
      expect(hit.mock.calls.map(([event]) => event.shotId)).toEqual([1, 3, 4]);
    },
  );

  it('measures a late report against its neighboring impacts, independent of arrival order', async () => {
    const { session, hit, fire, report } = await range(infantry);
    fire(1);
    session.stepFrame(0.049);
    fire(2);
    session.stepFrame(0.012);
    fire(3);
    session.stepFrame(0.039);
    fire(4);
    // Contact times 100, 149, 161, 200 ms. The outer two are 100 ms apart.
    for (const id of [4, 1, 2, 3]) report(id, 11, 20);
    expect(hit.mock.calls.map(([event]) => event.shotId)).toEqual([4, 1]);
  });

  it.each([[heavy, 0.2], [infantry, 0.05]] as const)(
    'keeps the wire precision of a just-short impact interval for caliber %i', async (ammo, interval) => {
      const { hit, fire, report } = await range(ammo);
      for (const [i, gap] of [0, interval - 3e-11, interval].entries()) {
        fire(i + 1);
        report(i + 1, 3, 15, 0, { flightTimeS: 0.1 + gap });
      }
      expect(hit.mock.calls.map(([event]) => event.shotId)).toEqual([1, 3]);
    },
  );

  it('checks the 42 mm shield at impact, leaving detected contacts visible while the shield is active', async () => {
    const { session, referee, hit, fire, report } = await range(heavy);
    session.applyRefereeCommand('skip-to-match');
    session.applyRefereeCommand('set-match-time', undefined, 120);
    referee.setShooterTelemetry(101, true);
    referee.updateField(new Map([[101, { x: -12, y: -5.5, z: 0 }]]));
    expect(referee.buyAmmo(101, { amount: 5 })).toBe(true);
    clearDefense(session);
    const hp = () => referee.getRobotSnapshot(3)!.hp;
    const before = hp();
    fire(1);
    expect(referee.getRobotSnapshot(101)?.ammoRemaining).toBe(4);
    referee.setShooterTelemetry(101, true, 0.05);
    report(1, 3, 10);
    expect(hit).toHaveBeenCalledOnce();
    expect(hp()).toBe(before);
    referee.setShooterTelemetry(101, true, 0.04999);
    fire(2);
    report(2, 3, 10, 1);
    expect(hit).toHaveBeenCalledTimes(2);
    expect(hp()).toBe(before - 200);
  });
});

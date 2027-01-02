import { describe, expect, it } from 'vitest';
import { BallisticsEngine } from '@/sim/combat/BallisticsEngine';
import { CombatLedger } from '../sync/CombatLedger';
import { fireMessage, hitMessage, readHit, readShot } from '../sync/combatMessages';
import { AmmoType, HitTargetType, decodeEnvelope, encodeEnvelope } from '../ProtoCodec';

const arena = 'rmuc2027_7v7';
const key = '103:4';
const hit = { shotId: 4, attackerId: 103, victimId: 3, impactSpeed: 22, armorId: 2, hitPosXMm: 33, hitPosYMm: 20 };
const shot = { shotId: 4, shooterId: 103, muzzlePos: { z: 1 }, muzzleVel: { x: 24 } };

describe('bounded unordered combat admission', () => {
  it('holds one early report of the approved caliber and consumes settlement once', () => {
    const ledger = new CombatLedger();
    ledger.receive(key, 'pilot', '42mm', { ...hit, ammoType: AmmoType.AMMO_42MM });
    ledger.receive(key, 'pilot', '17mm', hit);
    ledger.receive(key, 'pilot', '17mm', { ...hit, victimId: 4 });
    expect(ledger.hasShot(key)).toBe(false);
    expect(ledger.admit(key, 'pilot', '17mm')).toBe(hit);
    expect(ledger.owner(key)).toBe('pilot');
    expect(ledger.receive(key, 'other', '17mm', hit)).toBeUndefined();
    expect(ledger.receive(key, 'pilot', '42mm', hit)).toBeUndefined();
    expect(ledger.receive(key, 'pilot', '17mm', hit)).toEqual({ alreadyNotified: false });
    expect(ledger.receive(key, 'pilot', '17mm', hit)).toBeUndefined();
    expect(ledger.localDecision(key, true)).toBe(false);
    expect(ledger.recordLocal(key, 3, true)).toBeUndefined();
  });

  it('clears denied and unauthorized early reports and discards all state at a round boundary', () => {
    const ledger = new CombatLedger();
    ledger.receive(key, 'pilot', '17mm', hit);
    ledger.deny(key);
    expect(ledger.hasShot(key)).toBe(true);
    expect(ledger.receive(key, 'pilot', '17mm', hit)).toBeUndefined();
    expect(ledger.recordLocal(key, 3, false)).toBeUndefined();
    expect(ledger.localDecision(key, false)).toBe(false);
    ledger.rest(key);
    expect(ledger.hasRested(key)).toBe(true);
    ledger.receive('a', 'pilot', '17mm', hit);
    ledger.clear();
    expect(ledger.hasRested(key)).toBe(false);
    expect(ledger.hasShot(key)).toBe(false);
    expect(ledger.admit('a', 'pilot', '17mm')).toBeUndefined();
    ledger.receive(key, 'other', '17mm', hit);
    expect(ledger.admit(key, 'pilot', '17mm')).toBeUndefined();
    expect(ledger.localDecision(key, false)).toBe(true);
    expect(ledger.recordLocal(key, 3, false)).toBe('pilot');
    expect(ledger.receive(key, 'pilot', '17mm', hit)).toBeUndefined();
  });

  it.each([3, 4])('notifies a predicted hit on robot %i separately from the authoritative result', victimId => {
    const ledger = new CombatLedger();
    ledger.admit(key, 'pilot', '17mm');
    expect(ledger.localDecision(key, true)).toBe('notify');
    expect(ledger.recordLocal(key, victimId, true)).toBe('pilot');
    expect(ledger.localDecision(key, true)).toBe(false);
    expect(ledger.recordLocal(key, victimId, true)).toBeUndefined();
    expect(ledger.receive(key, 'pilot', '17mm', hit)).toEqual({ alreadyNotified: victimId === hit.victimId });
  });

  it('evicts old identities instead of growing a replay log for the entire match', () => {
    const ledger = new CombatLedger();
    for (let i = 0; i <= 2048; i++) {
      ledger.deny('denied' + i);
      ledger.receive('pending' + i, 'pilot', '17mm', hit);
      ledger.rest('rest' + i);
    }
    expect(ledger.hasShot('denied0')).toBe(false);
    expect(ledger.hasShot('denied1')).toBe(true);
    expect(ledger.hasRested('rest0')).toBe(false);
    expect(ledger.hasRested('rest1')).toBe(true);
    expect(ledger.admit('pending0', 'pilot', '17mm')).toBeUndefined();
    expect(ledger.admit('pending1', 'pilot', '17mm')).toBe(hit);
  });
});

describe('Ch2 event validation', () => {
  it.each([
    ['17mm', 'power-rune-blade', 112, -42, 24],
    ['42mm', 'robot-armor', 3, 42, 16],
  ] as const)('round trips %s with its canonical wire ID and detector origin', (ammo, surface, targetId, x, speed) => {
    const origin = { x: 3, y: -2, z: 1 };
    const launcher = new BallisticsEngine().spawnProjectile(103, origin, { x: 1, y: 0, z: 0 }, speed, ammo);
    const policy = { protectHeat: false, measuredSpeedMps: speed };
    const fireShot = fireMessage(launcher, 124, policy, 20);
    const fire = decodeEnvelope(encodeEnvelope({ fireShot })).fireShot!;
    expect(fire).toMatchObject({ shotId: 124, shooterId: 103, measuredSpeedMps: speed });
    expect(readShot(fire)).toEqual({ pos: origin, vel: launcher.velocity, speedMps: speed, ammoType: ammo });
    const hitReport = hitMessage({
      shotId: launcher.id, shooterId: 103, targetId, surfaceKind: surface, ammoType: ammo,
      armorId: 2, hitPosXMm: x, hitPosYMm: 21, impactNormalSpeedMps: speed - 2,
      worldPosition: origin, flightTimeSeconds: 0.123456789012,
    }, fire.shotId!);
    const report = decodeEnvelope(encodeEnvelope({ hitReport })).hitReport!;
    expect(readHit(report, 103, arena)).toMatchObject({
      shotId: 124, attackerId: 103, victimId: targetId, armorId: 2, hitPosXMm: x, hitPosYMm: 21,
      impactSpeedMps: speed - 2, flightTimeSeconds: 0.123456789012, worldPosition: origin, ammoType: ammo,
    });
  });

  it.each([3, 10, 11])('preserves the octagonal detection area on target %i', victimId => {
    const point = (hitPosXMm: number, hitPosYMm: number) =>
      readHit({ ...hit, victimId, hitPosXMm, hitPosYMm }, 103, arena);
    for (const [x, y] of [[0, 5], [5, 0], [106, 96], [111, 91], [3, 94], [108, 2]]) {
      expect(point(x, y)).toMatchObject({ hitPosXMm: x, hitPosYMm: y });
    }
    for (const [x, y] of [[0, 0], [0, 96], [111, 96], [111, 0], [2, 94], [109, 2]]) {
      expect(point(x, y)).toBeUndefined();
    }
  });

  it('requires an actual launch vector, positive ID and a consistent measured speed', () => {
    expect(readShot(shot)).toMatchObject({ ammoType: '17mm', speedMps: 24, pos: { x: 0, y: 0, z: 1 } });
    expect(readShot({ ...shot, ammoType: AmmoType.AMMO_42MM })?.ammoType).toBe('42mm');
    for (const invalid of [
      { shotId: 0 }, { shotId: undefined }, { ammoType: 2 }, { muzzlePos: undefined }, { muzzlePos: { y: NaN } },
      { muzzleVel: undefined }, { muzzleVel: { z: Infinity } }, { muzzleVel: {} }, { measuredSpeedMps: 4 },
    ]) expect(readShot({ ...shot, ...invalid })).toBeUndefined();
  });

  it('keeps malformed, non-front, out-of-map and out-of-bounds reports out of the ledger', () => {
    for (const invalid of [
      { impactSpeed: undefined }, { impactSpeed: NaN }, { impactSpeed: 0 }, { hitPosXMm: NaN }, { hitPosYMm: -1 },
      { hitPosXMm: 112 }, { hitPosYMm: 97 }, { hitPosYMm: 0.5 }, { hitWorldPos: { x: NaN } },
      { armorId: -1 }, { armorId: 4 }, { armorId: 0.2 }, { victimId: 0 }, { victimId: 103 }, { victimId: 210 },
      { targetType: 2 }, { ammoType: -1 }, { flightTimeS: -1 }, { flightTimeS: 12 }, { flightTimeS: NaN },
      { victimId: 10, impactSpeed: -4 }, { victimId: 11, armorId: 3 }, { targetType: 1 }, { victimId: 12 },
    ]) expect(readHit({ ...hit, ...invalid }, 103, arena)).toBeUndefined();
    expect(readHit({ ...hit, victimId: 10 }, 103, 'rmul2027_3v3')).toBeUndefined();
    expect(readHit({ ...hit, victimId: 11, impactSpeed: 1e-10, ammoType: 1 }, 103, arena)).toBeUndefined();
    expect(readHit({ ...hit, victimId: 11, impactSpeed: 0.01, ammoType: 1 }, 103, arena)?.ammoType).toBe('42mm');
    expect(readHit({ ...hit, victimId: 110, armorId: 5 }, 103, arena)?.victimId).toBe(110);
    expect(readHit({ ...hit, impactSpeed: 12.01 }, 103, 'rmul2027_1v1')?.armorId).toBe(2);
  });

  it('permits only a signed 17 mm power-rune contact within the 150 mm radius', () => {
    const rune = { ...hit, victimId: 112, targetType: HitTargetType.HIT_TARGET_RUNE, hitPosXMm: -90, hitPosYMm: 120 };
    expect(readHit(rune, 103, arena)).toMatchObject({ hitPosXMm: -90, hitPosYMm: 120 });
    expect(readHit({ ...rune, hitPosXMm: -91 }, 103, arena)).toBeUndefined();
    expect(readHit({ ...rune, ammoType: AmmoType.AMMO_42MM }, 103, arena)).toBeUndefined();
    expect(readHit(rune, 103, 'rmul2027_3v3')).toBeUndefined();
  });
});

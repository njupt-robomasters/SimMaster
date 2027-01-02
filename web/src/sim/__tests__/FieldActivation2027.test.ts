import { describe, expect, it } from 'vitest';
import { MATCH_STAGE, RefereeEngine2027 } from '../referee/RefereeEngine2027';
import {
  readRfidCards2027, RefereeBuffKind, RefereeBuffSource, RefereeTerritoryKind,
} from '../referee/RuleSet2027';

const redPost = { x: 10.9, y: 3.64, z: 0.35 };
const redHill = { x: 10.8, y: 7.5, z: 0.35 };
const redBase = { x: 4.8, y: 7.5, z: 0.16 };
const redFortress = { x: 6.55, y: 7.5, z: 0.16 };
const redSupply = { x: 2, y: 1.5, z: 0 };
const neutral = { x: 14, y: 7.5, z: 0 };

function start(arena: 'rmuc2027_7v7' | 'rmul2027_3v3' = 'rmuc2027_7v7') {
  const ref = new RefereeEngine2027(arena);
  ref.skipToStage(MATCH_STAGE.InProgress);
  return ref;
}

function territory(ref: RefereeEngine2027, kind = RefereeTerritoryKind.Outpost) {
  return ref.getSnapshot().territories.find(t => t.team === 'red' && t.kind === kind)!;
}

function hasHillDefense(ref: RefereeEngine2027, robotId: number) {
  return ref.getRobotSnapshot(robotId)!.buffs.some(b =>
    b.sourceCode === RefereeBuffSource.Highland && b.kind === RefereeBuffKind.Defense && b.value === 0.25);
}

describe('RMUC V1.1.0 territorial control, Tables 5-21 and 5-22', () => {
  it('requires exclusive occupation to rebuild, freezes contests and backs off at 1/s', () => {
    const ref = start();
    ref.applyOutpostDamage('red', 1000, 103);
    ref.advance(6);
    expect(territory(ref)).toMatchObject({
      fullOwner: 'red', temporaryOwner: 'red', fullControlProgressSeconds: 0,
    });
    expect(ref.getSnapshot().redOutpostHp).toBe(0);
    expect(ref.isBaseInvulnerable('red')).toBe(false);

    ref.updateField(new Map([[103, redPost]]));
    ref.advance(3);
    ref.updateField(new Map([[103, redPost], [3, redHill]]));
    ref.advance(2);
    expect(territory(ref).fullControlProgressSeconds).toBeCloseTo(3, 6);
    ref.updateField(new Map());
    ref.advance(2);
    expect(territory(ref).fullControlProgressSeconds).toBeCloseTo(3, 6);
    expect(territory(ref)).toMatchObject({ redActive: false, blueActive: false });
    ref.advance(1);
    expect(territory(ref).fullControlProgressSeconds).toBeCloseTo(2, 6);

    ref.updateField(new Map([[103, redPost]]));
    expect(ref.getRobotInternal(103)!.canBuyHere).toBe(false);
    ref.advance(2.99);
    expect(ref.getSnapshot().redOutpostHp).toBe(0);
    ref.advance(0.01);
    expect(territory(ref)).toMatchObject({ fullOwner: 'blue', temporaryOwner: 'none' });
    expect(ref.getSnapshot().redOutpostHp).toBe(500);
    expect(ref.getRobotInternal(103)!.canBuyHere).toBe(true);
    expect(ref.isOutpostRotationStopped('red')).toBe(true);
  });

  it('allows simultaneous hill defense and resolves each half independently', () => {
    const ref = start();
    ref.updateField(new Map([[103, redHill]]));
    ref.advance(1.37);
    ref.updateField(new Map([[103, redHill], [3, redHill], [4, { ...redHill, x: 28 - redHill.x }]]));
    ref.advance(4);
    for (const id of [3, 4, 103]) expect(hasHillDefense(ref, id)).toBe(true);
    expect(territory(ref)).toMatchObject({ redActive: true, blueActive: true, highGroundHolder: 'none' });
    expect(territory(ref).captureProgressSeconds).toBeCloseTo(1.37, 7);
    const blue = ref.getSnapshot().territories.find(t => t.team === 'blue' && t.kind === RefereeTerritoryKind.Outpost)!;
    expect(blue.captureProgressSeconds).toBeCloseTo(4, 6);
    expect(blue.highGroundHolder).toBe('red');

    ref.setRobotOnline(3, false);
    expect(hasHillDefense(ref, 3)).toBe(false);
    expect(territory(ref)).toMatchObject({ redActive: false, blueActive: true, highGroundHolder: 'blue' });
    ref.advance(3.63);
    expect(territory(ref).temporaryOwner).toBe('blue');
    // Destroying a post already under enemy temporary control immediately transfers it.
    ref.applyOutpostDamage('red', 1000, 103);
    expect(territory(ref)).toMatchObject({ fullOwner: 'blue', temporaryOwner: 'none' });
    expect(ref.getSnapshot().redOutpostHp).toBe(500);
  });

  it('never counts a defender in an unlocked fortress as a base occupant', () => {
    const ref = start();
    ref.updateField(new Map([[103, redHill], [3, redFortress]]));
    ref.advance(5);
    expect(ref.isFortressActive(3)).toBe(true);
    ref.updateField(new Map([[103, redBase], [3, redFortress]]));
    ref.advance(5);
    expect(territory(ref, RefereeTerritoryKind.Base)).toMatchObject({
      redActive: false, blueActive: true, temporaryOwner: 'blue', fullOwner: 'red',
    });
    ref.advance(6);
    expect(territory(ref, RefereeTerritoryKind.Base).fullOwner).toBe('red');
    ref.updateField(new Map([[3, redBase]]));
    ref.advance(6.99);
    expect(territory(ref, RefereeTerritoryKind.Base).temporaryOwner).toBe('blue');
    ref.advance(0.01);
    expect(territory(ref, RefereeTerritoryKind.Base)).toMatchObject({ fullOwner: 'red', temporaryOwner: 'none' });
  });

  it('does not lend the defender slot to a queued robot that has already left', () => {
    const ref = start();
    ref.updateField(new Map([[103, redPost], [3, redFortress], [4, redFortress]]));
    ref.advance(5);
    expect(ref.getRobotSnapshot(3)!.activeZoneMask! & 16).toBe(16);
    expect(ref.getRobotSnapshot(4)!.activeZoneMask! & 16).toBe(0);
    expect(ref.getRobotSnapshot(4)!.rfidMask1 & 16).toBe(16);
    ref.updateField(new Map([[103, redPost], [3, redFortress]]));
    ref.setRobotOnline(3, false);
    expect(ref.isFortressActive(4)).toBe(false);
    expect(ref.getRobotInternal(4)!.ammoReserve).toBe(0);
    ref.updateField(new Map([[103, redPost], [4, redFortress]]));
    expect(ref.isFortressActive(4)).toBe(true);
  });

  it('credits 1/s for a pair of outposts and 3/s for a pair of bases from the exact control boundary', () => {
    const ref = start();
    ref.updateField(new Map([[103, redHill], [104, redBase]]));
    ref.advance(4.997);
    expect(ref.getSnapshot().blueControl).toBe(0);
    ref.advance(3.003);
    expect(ref.getSnapshot()).toMatchObject({ redControl: 0, blueControl: 12 });
    ref.updateField(new Map([[3, redPost], [4, redBase]]));
    ref.advance(7);
    expect(territory(ref).temporaryOwner).toBe('none');
    expect(territory(ref, RefereeTerritoryKind.Base).temporaryOwner).toBe('none');
    expect(ref.getSnapshot().blueControl).toBe(40);
    ref.advance(1);
    expect(ref.getSnapshot().blueControl).toBe(40);
  });

  it('starts no grace period for an enemy who left before the 180s unlock', () => {
    const ref = start();
    ref.advance(174.5);
    ref.updateField(new Map([[103, redPost], [104, redFortress]]));
    ref.advance(5);
    expect(territory(ref).temporaryOwner).toBe('blue');
    expect(ref.getRobotSnapshot(104)!.activeZoneMask! & 16).toBe(0);
    ref.updateField(new Map([[103, redPost]]));
    ref.advance(1);
    expect(ref.getRobotInternal(104)!.captureSeconds).toBe(0);
    ref.updateField(new Map([[103, redPost], [104, redFortress]]));
    ref.advance(0.5);
    expect(ref.getRobotInternal(104)!.captureSeconds).toBeCloseTo(0.5, 6);
  });

  it('pauses individual capture for three seconds on a connection loss', () => {
    const ref = start();
    ref.advance(180);
    const positions = new Map([[103, redPost], [104, redFortress]]);
    ref.updateField(positions);
    ref.advance(8);
    const capture = () => ref.getRobotSnapshot(104)!.captureSeconds;
    expect(capture()).toBeCloseTo(3, 6);
    ref.setRobotOnline(104, false);
    ref.advance(2.99);
    expect(capture()).toBeCloseTo(3, 6);
    expect(ref.getRobotSnapshot(104)!.activeZoneMask).toBe(0);
    ref.setRobotOnline(104, true);
    ref.updateField(positions);
    ref.advance(0.2);
    expect(capture()).toBeCloseTo(3.2, 6);
    ref.setRobotOnline(104, false);
    ref.advance(3);
    expect(capture()).toBe(0);
    ref.setRobotOnline(104, true);
    ref.updateField(positions);
    ref.advance(0.1);
    expect(capture()).toBeCloseTo(0.1, 6);
  });
});

describe('RMUC V1.1.0 reader and activation lifetimes', () => {
  it('keeps shared high-ground defense while one reader is live and counts down the later deadline', () => {
    const ref = start();
    const hill = () => ref.getRobotSnapshot(3)!.buffs.find(b => b.sourceCode === RefereeBuffSource.Highland);
    ref.updateField(new Map([[3, redHill]]));
    ref.updateField(new Map([[3, { ...redHill, x: 28 - redHill.x }]]));
    ref.advance(0.75);
    expect(hill()?.isSustainedActive).toBe(true);
    ref.updateField(new Map());
    ref.advance(0.33);
    expect(hill()?.isSustainedActive).toBe(false);
    expect(hill()?.remainingSeconds).toBeCloseTo(1.67, 6);
    ref.advance(0.92);
    expect(hill()?.remainingSeconds).toBeCloseTo(0.75, 6);
    expect(hasHillDefense(ref, 3)).toBe(true);
    ref.advance(0.75);
    expect(hill()).toBeUndefined();
  });

  it('interrupts a physical crossing on another card but ignores the internal spawn marker', () => {
    const marker = { x: 5.3, y: 5.7, z: 0.16 };
    expect(readRfidCards2027('rmuc2027_7v7', marker.x, marker.y, true, marker.z)).toBe(1n << 47n);
    const ref = start();
    const low = { x: 8.77, y: 7.5, z: 0.2 };
    ref.updateField(new Map([[3, low], [4, low], [6, low]]));
    ref.updateField(new Map([[3, marker], [4, redBase], [6, marker]]));
    ref.updateField(new Map([[3, redHill], [4, redHill], [6, redHill]]));
    const crossed = (id: number) => ref.getRobotSnapshot(id)!.buffs.some(b =>
      b.sourceCode === RefereeBuffSource.TerrainLeap);
    expect(crossed(3)).toBe(true);
    expect(crossed(4)).toBe(false);
    expect(crossed(6)).toBe(false);
    expect(hasHillDefense(ref, 6)).toBe(false);
  });

  it.each([redBase, redPost, redSupply])('preserves paid respawn protection when clearing weakness at $x, $y', point => {
    const ref = start();
    ref.applyRobotDamage(103, 3, 500);
    expect(ref.buyRespawn(3).accepted).toBe(true);
    ref.updateField(new Map([[3, redHill]]));
    expect(hasHillDefense(ref, 3)).toBe(false);
    expect(ref.getRobotSnapshot(3)!.activeZoneMask).toBe(0);
    ref.advance(0.33);
    ref.updateField(new Map([[3, point]]));
    expect(ref.getRobotInternal(3)).toMatchObject({ canBuyHere: true, weaknessRemaining: 0 });
    expect(ref.getRobotInternal(3)!.invulnerableRemaining).toBeCloseTo(2.67, 7);
    expect(hasHillDefense(ref, 3)).toBe(false);
    ref.advance(2.67);
    expect(ref.getRobotInternal(3)!.invulnerableRemaining).toBe(0);
  });

  it.each([0, 9.75, 15])('respects the read-bar minimum protection when a card is read after %is', delay => {
    const ref = start();
    ref.applyRobotDamage(103, 3, 500);
    ref.advance(10);
    expect(ref.beginRespawn(3)).toBe(true);
    ref.advance(delay);
    ref.updateField(new Map([[3, redBase]]));
    expect(ref.getRobotInternal(3)).toMatchObject({ weaknessRemaining: 0, canBuyHere: true });
    expect(ref.getRobotInternal(3)!.invulnerableRemaining).toBeCloseTo(Math.max(0, 10 - delay), 6);
  });

  it('reports only actual first-capture experience to the correct team', () => {
    const ref = start();
    ref.applyCommand('set-level', 4, 5);
    const peak = { x: 1.45, y: 12.12, z: 0.2 };
    const occupants = new Map([1, 3, 4, 7].map(id => [id, peak] as const));
    ref.drainEvents();
    ref.updateField(occupants);
    expect(ref.getRobotInternal(3)!.experience).toBe(300);
    const events = () => ref.drainEvents().filter(e => e.code === 'terrain_leap_first');
    expect(events()).toMatchObject([{ targetTeam: 1, message: expect.stringMatching(/#3.*300/) }]);
    ref.updateField(new Map());
    ref.advance(2);
    ref.updateField(occupants);
    expect(events()).toEqual([]);
  });

  it.each([1, -1])('uses the team-local assembly platform and heavy-only activation, sign %i', sign => {
    const ref = start();
    const id = sign === 1 ? 1 : 101;
    const p = { x: 14 - 1.1 * sign, y: 7.5 + 0.6 * sign, z: 0.399 };
    ref.updateField(new Map([[id, p], [id + 2, p]]));
    const heavy = ref.getRobotSnapshot(id)!;
    const infantry = ref.getRobotSnapshot(id + 2)!;
    expect(heavy.rfidMask1 & 2).toBe(2);
    expect(heavy.activeZoneMask! & 2).toBe(2);
    expect(infantry.rfidMask1 & 2).toBe(2);
    expect(infantry.activeZoneMask! & 2).toBe(0);
    const bit = (x: number, y: number) =>
      readRfidCards2027('rmuc2027_7v7', 14 - sign * x, 7.5 - sign * y, sign === 1, 0.399) & 2n;
    expect(bit(-1.1, 0.6)).toBe(0n);
    expect(bit(1.91, -0.31)).toBe(2n);
    expect(bit(1.911, -0.31)).toBe(0n);
    expect(bit(0, 0)).toBe(0n);
  });

  it('expires separate points independently, survives re-entry and freezes during pause', () => {
    const ref = start();
    ref.applyRobotDamage(103, 3, 100);
    ref.updateField(new Map([[3, redSupply]]));
    ref.updateField(new Map([[3, redBase]]));
    ref.advance(1);
    ref.updateField(new Map([[3, neutral]]));
    ref.advance(0.99);
    const r = ref.getRobotInternal(3)!;
    expect(r.rfidMask).toBe(0n);
    expect(r.atSupply).toBe(true);
    expect(r.activeZoneMask).toBe(5);
    ref.pause();
    ref.advance(15);
    ref.updateField(new Map([[3, redSupply]]));
    ref.resume();
    ref.advance(0.01);
    expect(r.atSupply).toBe(false);
    expect(r.activeZoneMask).toBe(4);
    expect(r.canBuyHere).toBe(true);
    expect(r.hp).toBe(140);
    ref.advance(0.99);
    ref.updateField(new Map([[3, redBase]]));
    ref.updateField(new Map([[3, neutral]]));
    ref.advance(1.99);
    expect(r.canBuyHere).toBe(true);
    ref.advance(0.01);
    expect(r.canBuyHere).toBe(false);
    expect(r.activeZoneMask).toBe(0);
    expect(r.buffs.some(b => b.sourceCode === RefereeBuffSource.BaseTerritory)).toBe(false);
    expect(r.hp).toBe(140);
  });
});

describe('RMUL V1.1.0 §3.3.4.1', () => {
  const hill = { x: 3.5, y: 4.8, z: 0 };
  it('re-reads a supply card immediately on automatic respawn without another pose update', () => {
    const ref = start('rmul2027_3v3');
    ref.applyRobotDamage(103, 3, 1000);
    ref.updateField(new Map([[3, { x: 1.25, y: 6.5, z: 0 }]]));
    expect(ref.getRobotSnapshot(3)!.activeZoneMask).toBe(0);
    ref.advance(5);
    expect(ref.getRobotInternal(3)).toMatchObject({
      weaknessRemaining: 0, invulnerableRemaining: 0, atSupply: true, canBuyHere: true,
    });
    expect(ref.getRobotSnapshot(3)!.activeZoneMask).toBe(1);
  });

  it('keeps neutral progress, freezes contention and decays only held zones', () => {
    const ref = start('rmul2027_3v3');
    const zone = () => ref.getSnapshot().controlZones!.find(z => z.id === 0)!;
    ref.updateField(new Map([[3, hill]]));
    ref.advance(1);
    ref.updateField(new Map());
    ref.advance(6);
    expect(zone().owner).toBe('none');
    expect(zone().redCaptureProgressSeconds).toBeCloseTo(3, 6);
    ref.updateField(new Map([[3, hill], [103, hill]]));
    ref.advance(3);
    for (const id of [3, 103]) expect(hasHillDefense(ref, id)).toBe(true);
    expect(zone().redCaptureProgressSeconds).toBeCloseTo(3, 6);
    ref.applyRobotDamage(3, 103, 1000);
    expect(zone().blueActive).toBe(false);
    ref.advance(2);
    expect(zone().owner).toBe('red');
    ref.updateField(new Map());
    ref.advance(6.99);
    expect(zone().owner).toBe('red');
    expect(zone().redCaptureProgressSeconds).toBeCloseTo(0.01, 6);
    ref.advance(0.01);
    expect(zone().owner).toBe('none');
    expect(zone().redCaptureProgressSeconds).toBe(0);
  });
});

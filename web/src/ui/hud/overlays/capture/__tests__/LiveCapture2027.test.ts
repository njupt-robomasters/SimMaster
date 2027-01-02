import { describe, expect, it } from 'vitest';
import { MATCH_STAGE, RefereeEngine2027, RefereeTerritoryKind } from '@/sim/referee';
import { derive3v3ControlZones } from '../../../hudUtils';
import { evaluateFortressBanner, evaluateTerritoryBanner } from '../captureProgress';
import { evaluateControlZoneCards } from '../controlZones';

const post = { x: 11.2, y: 3.7, z: 0 };
const fortress = { x: 6.7, y: 7.5, z: 0 };
const offZone = { x: 14, y: 7.5, z: 0 };

function running(arena: 'rmuc2027_7v7' | 'rmul2027_3v3') {
  const ref = new RefereeEngine2027(arena);
  ref.skipToStage(MATCH_STAGE.InProgress);
  return ref;
}

describe('Live RefereeEngine2027 Snapshot Telemetry Integration', () => {
  it('keeps the outpost banner active until release, freezes a contest and requires a defender for recovery', () => {
    const ref = running('rmuc2027_7v7');
    const territory = () => ref.getSnapshot().territories.find(
      t => t.team === 'red' && t.kind === RefereeTerritoryKind.Outpost,
    )!;
    const banner = (dt = 0) => evaluateTerritoryBanner(ref.getSnapshot(), 103, dt);
    ref.updateField(new Map([[103, post]]));
    ref.advance(2.5);
    expect(territory()).toMatchObject({ blueActive: true, redActive: false });
    expect(territory().captureProgressSeconds).toBeCloseTo(2.5, 6);
    expect(banner()?.mode).toBe('capture');
    expect(banner()?.value).toBeCloseTo(2.5, 6);

    // RMUC §5.6.4.1. The physical card clears before the effective activation.
    ref.updateField(new Map([[103, offZone]]));
    ref.advance(1);
    expect(ref.getRobotSnapshot(103)!.rfidMask1).toBe(0);
    expect(territory().blueActive).toBe(true);
    expect(banner()?.mode).toBe('capture');
    expect(banner()?.value).toBeCloseTo(3.5, 6);
    ref.advance(1);
    expect(territory()).toMatchObject({ blueActive: false, redActive: false });
    expect(territory().captureProgressSeconds).toBeCloseTo(4.5, 6);
    expect(banner()?.mode).toBe('retreat');
    ref.advance(3);
    expect(banner()?.value).toBeCloseTo(1.5, 6);

    ref.updateField(new Map([[3, post], [103, post]]));
    ref.advance(1);
    expect(territory()).toMatchObject({ redActive: true, blueActive: true });
    expect(territory().captureProgressSeconds).toBeCloseTo(1.5, 6);
    expect(banner()?.mode).toBe('contested');
    ref.updateField(new Map([[103, post]]));
    ref.advance(2);
    expect(territory().captureProgressSeconds).toBeCloseTo(1.5, 6);
    ref.advance(3.5);
    expect(territory().temporaryOwner).toBe('blue');

    ref.updateField(new Map([[103, offZone]]));
    ref.advance(6);
    expect(territory()).toMatchObject({ temporaryOwner: 'blue', fullControlProgressSeconds: 0 });
    expect(banner()).toBeNull();
    ref.updateField(new Map([[3, post]]));
    ref.advance(2);
    expect(banner()?.mode).toBe('recovery');
    expect(banner()?.value).toBeCloseTo(3, 6);
    expect(banner(0.4)?.value).toBeCloseTo(2.6, 6);
    ref.updateField(new Map());
    ref.advance(2);
    expect(banner()?.value).toBeCloseTo(1, 6);
    expect(banner(0.4)?.value).toBeCloseTo(1.4, 6);
    ref.advance(4);
    expect(banner()).toBeNull();
    expect(territory().temporaryOwner).toBe('blue');
  });

  it('counts two seconds of enemy fortress activation before the three-second amber hold', () => {
    const ref = running('rmuc2027_7v7');
    ref.advance(185);
    ref.updateField(new Map([[103, post]]));
    ref.advance(5);
    const robot = () => ref.getSnapshot().robots.find(r => r.robotId === 103)!;
    const banner = () => evaluateFortressBanner(ref.getSnapshot(), 103);
    ref.updateField(new Map([[103, fortress]]));
    ref.advance(2);
    expect(robot().captureSeconds).toBeCloseTo(2, 6);
    expect(robot().captureHoldSeconds).toBeCloseTo(3, 6);
    expect(banner()?.mode).toBe('capture');
    expect(banner()?.value).toBeCloseTo(2, 6);
    ref.updateField(new Map([[103, offZone]]));
    ref.advance(1.2);
    expect(robot().rfidMask1).toBe(0);
    expect(banner()?.mode).toBe('capture');
    expect(banner()?.value).toBeCloseTo(3.2, 6);
    ref.advance(0.8);
    expect(banner()?.mode).toBe('hold');
    expect(banner()?.value).toBeCloseTo(3, 6);
    ref.advance(1.2);
    expect(robot().captureSeconds).toBeCloseTo(4, 6);
    expect(robot().captureHoldSeconds).toBeCloseTo(1.8, 6);
    expect(banner()?.mode).toBe('hold');
    expect(banner()?.value).toBeCloseTo(1.8, 6);
    expect(banner()?.barColor).toBe('#FFD376');
    ref.advance(1.8);
    expect(robot()).toMatchObject({ captureSeconds: 0, captureHoldSeconds: 0 });
    expect(banner()).toBeNull();
  });

  it('holds partial neutral progress and drains only occupied 3v3 zones once released', () => {
    const ref = running('rmul2027_3v3');
    const hill = { x: 3.5, y: 4.8, z: 0 };
    const center = { x: 6, y: 4, z: 0 };
    const positions = new Map([[3, hill], [1, center], [103, center]]);
    ref.updateField(positions);
    ref.advance(2.5);
    const zones = () => ref.getSnapshot().controlZones!;
    const cards = (dt = 0) => evaluateControlZoneCards(ref.getSnapshot(), dt);
    expect(zones()).toHaveLength(3);
    expect(zones().find(z => z.id === 0)).toMatchObject({ redActive: true, blueActive: false });
    expect(zones().find(z => z.id === 0)!.redCaptureProgressSeconds).toBeCloseTo(2.5, 6);
    expect(zones().find(z => z.id === 2)).toMatchObject({ redActive: true, blueActive: true });

    positions.set(3, { x: 6, y: 1, z: 0 });
    ref.updateField(positions);
    ref.advance(3);
    expect(zones().find(z => z.id === 0)!.redCaptureProgressSeconds).toBeCloseTo(4.5, 6);
    expect(cards(0.45)[0]).toMatchObject({ owner: null, animate: false });
    expect(cards(0.45)[0].progressSeconds).toBeCloseTo(4.5, 6);
    expect(cards()[1]).toMatchObject({ contested: true, borderColor: '#FFD376' });
    const derived = derive3v3ControlZones(ref.getSnapshot());
    expect(derived[0].progressSec).toBeCloseTo(4.5, 6);
    expect(derived[1].contested).toBe(true);

    positions.set(3, hill);
    ref.updateField(positions);
    ref.advance(0.5);
    expect(cards()[0].owner).toBe('red');
    positions.set(3, { x: 6, y: 1, z: 0 });
    ref.updateField(positions);
    ref.advance(3);
    expect(cards()[0].progressSeconds).toBeCloseTo(4, 6);
    expect(cards(0.45)[0].progressSeconds).toBeCloseTo(3.55, 6);
  });

  it('projects across a 3v3 ownership change without mutating the referee snapshot', () => {
    const ref = running('rmul2027_3v3');
    const hill = { x: 3.5, y: 4.8, z: 0 };
    ref.updateField(new Map([[3, hill]]));
    ref.advance(5);
    ref.updateField(new Map([[103, hill]]));
    ref.advance(6.8);
    const before = ref.getSnapshot();
    const preview = evaluateControlZoneCards(before, 0.45)[0];
    expect(preview).toMatchObject({ owner: null, team: 'blue', redProgressSeconds: 0 });
    expect(preview.blueProgressSeconds).toBeCloseTo(0.25, 6);
    expect(evaluateControlZoneCards(before)[0].owner).toBe('red');
    ref.advance(0.45);
    const actual = evaluateControlZoneCards(ref.getSnapshot())[0];
    expect(actual.owner).toBe(preview.owner);
    expect(actual.blueProgressSeconds).toBeCloseTo(preview.blueProgressSeconds, 6);
  });
});

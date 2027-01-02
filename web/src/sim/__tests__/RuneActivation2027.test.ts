import { describe, expect, it } from 'vitest';
import { buildMatchTickFromSnapshot } from '@/net/MultiplayerSessionBridge';
import { decodeEnvelope, encodeEnvelope } from '@/net/ProtoCodec';
import { MATCH_STAGE, RefereeEngine2027 } from '../referee/RefereeEngine2027';
import { RefereeBuffKind, RefereeBuffSource, RuneStage } from '../referee/RuleSet2027';

function match(elapsed = 0) {
  const ref = new RefereeEngine2027('rmuc2027_7v7');
  ref.skipToStage(MATCH_STAGE.InProgress);
  if (elapsed) ref.applyCommand('set-match-time', undefined, 420 - elapsed);
  return ref;
}

function litArm(ref: RefereeEngine2027) {
  const mask = ref.getRuneSides()[0].lit;
  return Math.log2(mask & -mask);
}

function hit(ref: RefereeEngine2027, ring: number) {
  const radiusMm = 15 * (10 - ring) + 7;
  expect(ref.hitPowerRune(3, 12, litArm(ref), radiusMm, 0, 22, true)).toBe(true);
}

function activateLarge(ref: RefereeEngine2027, rings: readonly number[]) {
  expect(ref.triggerPowerRune(3)).toBe(true);
  for (let group = 0; group < 5; group++) {
    if (group) ref.advance(0.15);
    hit(ref, rings[group]);
    if (rings[group + 5]) hit(ref, rings[group + 5]);
    ref.advance(1);
  }
  expect(ref.getRuneSides()[0].stage).toBe(RuneStage.Active);
}

describe('RMUC 2027 §5.6.3 sensors and timing', () => {
  it.each([0, 180])('allows sentry bit 24 at %is and keeps F-key input exclusive to infantry', elapsed => {
    const ref = match(elapsed);
    const request = 1 << 24;
    expect(ref.getRobotSnapshot(7)?.sentry?.runeAvailable).toBe(true);
    expect(ref.updatePowerRuneHold(7, true, 1)).toBe(false);
    expect(ref.triggerPowerRune(7)).toBe(false);
    expect(ref.executeSentryCommand(3, request)).toBe(false);
    expect(ref.executeSentryCommand(7, request)).toBe(true);
    expect(ref.executeSentryCommand(7, request)).toBe(false);
    expect(ref.getRobotSnapshot(7)?.sentry?.runeAvailable).toBe(false);
    const [red, blue] = ref.getRuneSides();
    expect(red).toMatchObject({ large: elapsed === 180, stage: RuneStage.Activating, opportunities: 0 });
    expect(blue).toMatchObject({ stage: RuneStage.Idle, opportunities: 1 });
    ref.setRobotOnline(107, false);
    expect(ref.executeSentryCommand(107, request)).toBe(false);
    ref.setRobotOnline(107, true);
    ref.applyCommand('set-hp', 107, 0);
    expect(ref.executeSentryCommand(107, request)).toBe(false);
  });

  it('retains sub-frame time at blanking, arm timeout and final 20s expiry', () => {
    const ref = match();
    ref.triggerPowerRune(3);
    hit(ref, 10);
    ref.advance(0.127);
    ref.advance(0.07);
    expect(ref.getRuneSides()[0].armTime).toBeCloseTo(2.453, 8);
    ref.advance(2.454);
    expect(ref.getRuneSides()[0].blanking).toBeCloseTo(0.149, 8);
    expect(ref.getRuneSides()[0].groups).toBe(0);
    ref.advance(17.348);
    expect(ref.getRuneSides()[0].stage).toBe(RuneStage.Activating);
    ref.advance(0.001);
    expect(ref.getRuneSides()[0].stage).toBe(RuneStage.Idle);
  });

  it('keeps the second-arm deadline and the next group precise for irregular frame lengths', () => {
    const ref = match(180);
    ref.triggerPowerRune(3);
    hit(ref, 8);
    ref.advance(0.9815);
    ref.advance(0.027);
    expect(ref.getRuneSides()[0].blanking).toBeCloseTo(0.1415, 8);
    ref.advance(0.1415);
    expect(ref.getRuneSides()[0]).toMatchObject({ groups: 1, blanking: 0, armTime: 2.5 });
  });

  it.each(['Ch1', 'Ch3'])('transfers one motion profile and two independent attempts on %s', path => {
    const host = match(255);
    expect(host.triggerPowerRune(3)).toBe(true);
    const initial = host.getRuneMotion();
    hit(host, 8);
    host.advance(0.293);
    const startAngle = host.getRuneMotion().angle;
    expect(host.triggerPowerRune(103)).toBe(true);
    const motion = host.getRuneMotion();
    expect(motion).toMatchObject({ angle: startAngle, time: 0, direction: initial.direction });
    expect(motion.amplitude).toBeGreaterThanOrEqual(0.78);
    expect(motion.amplitude).toBeLessThanOrEqual(1.045);
    expect(motion.frequency).toBeGreaterThanOrEqual(1.884);
    expect(motion.frequency).toBeLessThanOrEqual(2);
    const blueMask = host.getRuneSides()[1].lit;
    const blade = Math.log2(blueMask & -blueMask);
    expect(host.hitPowerRune(103, 112, blade, 121, 0, 22, true)).toBe(true);
    host.advance(0.237);

    const tick = buildMatchTickFromSnapshot(host.getSnapshot(), 8, 12345, { referee: host });
    const deputy = match();
    deputy.hydrateFromMatchTick(path === 'Ch1' ? decodeEnvelope(encodeEnvelope({ matchTick: tick })).matchTick! :
      JSON.parse(JSON.stringify(tick)) as typeof tick);
    const [red, blue] = deputy.getRuneSides();
    expect(red.rings[0]).toBe(8);
    expect(blue.rings[0]).toBe(2);
    expect(red.armTime).toBeCloseTo(0.47, 6);
    expect(blue.armTime).toBeCloseTo(0.763, 6);
    expect([red.opportunities, blue.opportunities]).toEqual([1, 1]);
    const elapsed = 0.237;
    const integral = (2.09 - motion.amplitude) * elapsed +
      motion.amplitude * (1 - Math.cos(motion.frequency * elapsed)) / motion.frequency;
    const expected = startAngle + motion.direction * integral;
    expect(Math.sin(deputy.getRuneMotion().angle)).toBeCloseTo(Math.sin(expected), 6);
    expect(Math.cos(deputy.getRuneMotion().angle)).toBeCloseTo(Math.cos(expected), 6);

    deputy.advance(0.5);
    expect(deputy.getRuneSides()[0].groups).toBe(1);
    expect(deputy.getRuneSides()[1].groups).toBe(0);
    deputy.advance(19);
    expect(deputy.getRuneSides().map(s => s.stage)).toEqual([RuneStage.Idle, RuneStage.Activating]);
    expect(deputy.getRuneMotion().frequency).toBeCloseTo(motion.frequency, 6);
    deputy.advance(0.3);
    expect(deputy.getRuneSides().map(s => s.stage)).toEqual([RuneStage.Idle, RuneStage.Idle]);
    expect(deputy.getRuneMotion()).toMatchObject({ frequency: 0, amplitude: 0, direction: initial.direction });
    expect(deputy.getRuneSides().map(s => s.opportunities)).toEqual([1, 1]);
  });

  it('shrinks detection after both completed activations without losing the last attempt', () => {
    const ref = match(330);
    activateLarge(ref, [1, 1, 1, 1, 1]);
    ref.advance(30);
    activateLarge(ref, [4, 4, 4, 4, 4]);
    ref.advance(30);
    expect(ref.triggerPowerRune(3)).toBe(true);
    const before = ref.getRuneSides()[0];
    expect(before.completedLarge).toBe(2);
    expect(ref.hitPowerRune(3, 12, litArm(ref), 61, 0, 22, true)).toBe(false);
    expect(ref.getRuneSides()[0]).toEqual(before);
    expect(ref.hitPowerRune(3, 12, litArm(ref), 59, 0, 22, true)).toBe(true);
    expect(ref.getRuneSides()[0].rings[0]).toBe(7);
  });
});

describe('RMUC 2027 Tables 5-23 and 5-24', () => {
  it.each([
    { rings: [3, 3, 3, 3, 3], attack: 1.5, defense: 0.25, cooling: 1, seconds: 30 },
    { rings: [4, 3, 3, 3, 3, 3], attack: 1.5, defense: 0.25, cooling: 2, seconds: 35 },
    { rings: [7, 7, 7, 7, 7, 7, 7], attack: 1.5, defense: 0.25, cooling: 2, seconds: 40 },
    { rings: [8, 7, 7, 7, 7, 7, 7, 7], attack: 2, defense: 0.25, cooling: 2, seconds: 45 },
    { rings: [8, 8, 8, 8, 8, 8, 8, 8, 8], attack: 2, defense: 0.25, cooling: 2, seconds: 50 },
    { rings: [9, 8, 8, 8, 8], attack: 2, defense: 0.25, cooling: 3, seconds: 30 },
    { rings: [9, 9, 9, 9, 9], attack: 2, defense: 0.25, cooling: 3, seconds: 30 },
    { rings: [10, 9, 9, 9, 9, 9, 9, 9, 9, 9], attack: 3, defense: 0.5, cooling: 5, seconds: 60 },
  ])('assigns attack $attack, defense $defense and cooling $cooling for $seconds seconds ($rings)', ({
    rings, attack, defense, cooling, seconds,
  }) => {
    const ref = match(180);
    activateLarge(ref, rings);
    const buffs = ref.getRobotSnapshot(3)!.buffs.filter(b => b.sourceCode === RefereeBuffSource.PowerRune);
    const value = (kind: RefereeBuffKind) => buffs.find(b => b.kind === kind)?.value;
    expect(value(RefereeBuffKind.Attack)).toBe(attack);
    expect(value(RefereeBuffKind.Defense)).toBe(defense);
    expect(value(RefereeBuffKind.CoolingMultiplier) ?? 1).toBe(cooling);
    expect(ref.getRuneSides()[0].remaining).toBeCloseTo(seconds, 6);
    expect(ref.applyOutpostDamage('red', 100, 103)).toBe(100 * (1 - defense));
    ref.applyRobotDamage(103, 3, 5000);
    expect(ref.getRobotSnapshot(3)!.buffs).toEqual(buffs);
    ref.advance(seconds);
    expect(ref.getRobotSnapshot(3)!.buffs.some(b => b.sourceCode === RefereeBuffSource.PowerRune)).toBe(false);
    expect(ref.applyOutpostDamage('red', 100, 103)).toBe(100);
  });

  it('applies the new controller’s active rune immediately when an outpost is rebuilt', () => {
    const ref = match(180);
    activateLarge(ref, [10, 10, 10, 10, 10]);
    ref.applyOutpostDamage('blue', 1000, 3);
    ref.updateField(new Map([[3, { x: 17.1, y: 11.36, z: 0.35 }]]));
    ref.advance(5);
    expect(ref.getOutpostOwner('blue')).toBe('red');
    expect(ref.getSnapshot().blueOutpostHp).toBe(500);
    expect(ref.applyOutpostDamage('blue', 100, 103)).toBe(50);
  });
});

import { describe, expect, it } from 'vitest';
import { buildMatchTickFromSnapshot } from '@/net/MultiplayerSessionBridge';
import { decodeEnvelope, encodeEnvelope } from '@/net/ProtoCodec';
import { ArenaPropController } from '../../ArenaPropController';
import { MATCH_STAGE, RefereeEngine2027 } from '../../referee/RefereeEngine2027';
import { outpostMotionAt } from '../outpostMotion';

const arena = 'rmuc2027_7v7';
const peak = 0.8 * Math.PI;

function start(dir: number) {
  const ref = new RefereeEngine2027(arena, () => dir < 0 ? 0.25 : 0.75);
  ref.skipToStage(MATCH_STAGE.InProgress);
  return ref;
}

describe.each([-1, 1] as const)('RMUC V1.1.0 outpost direction %i', dir => {
  it('starts at home, reaches 0.8π in 5s and freezes the same phase in both projections', () => {
    const ref = start(dir);
    const props = new ArenaPropController();
    const project = () => props.toRenderPropState(ref.getArenaPropState(), ref);
    const ui = () => props.getUiSnapshot(ref.getSnapshot(), ref).outpost;
    expect(project().redOutpostAngleRad).toBeCloseTo(0, 8);
    expect(project().redOutpostAngularSpeedRadS).toBeCloseTo(0, 8);
    expect(ui()[0].spinDir).toBe(dir < 0 ? 'ccw' : 'cw');
    expect(ui()[1].spinDir).toBe(ui()[0].spinDir);
    expect(outpostMotionAt(2.5, dir, 7)).toEqual(outpostMotionAt(2.5, dir));
    ref.advance(2.5);
    props.step(arena, 0.02, ref);
    expect(project().blueOutpostAngleRad).toBeCloseTo(dir * Math.PI / 2, 8);
    expect(ui()[0].angularSpeedRadS).toBeCloseTo(dir * peak / 2, 8);
    ref.advance(2.5);
    props.step(arena, 0.02, ref);
    expect(project().redOutpostAngularSpeedRadS).toBeCloseTo(dir * peak, 8);
    expect(project().blueOutpostAngularSpeedRadS).toBeCloseTo(dir * peak, 8);
    ref.advance(0.125);
    props.step(arena, 0.125, ref);
    const atPause = project();
    expect(atPause.redOutpostAngleRad).toBeCloseTo(dir * peak / 8, 8);
    expect(atPause.redOutpostAngleRad).toBe(atPause.blueOutpostAngleRad);
    expect(ui()[0].angleRad).toBe(atPause.redOutpostAngleRad);
    expect(props.getOutpostKinematicState('red').angleRad).toBe(atPause.redOutpostAngleRad);
    ref.pause();
    ref.advance(10);
    expect(project().redOutpostAngleRad).toBe(atPause.redOutpostAngleRad);
    ref.resume();
    ref.advance(180 - 5.125);
    props.step(arena, 0.05, ref);
    expect(project()).toMatchObject({
      redOutpostAngleRad: 0, blueOutpostAngleRad: 0,
      redOutpostAngularSpeedRadS: 0, blueOutpostAngularSpeedRadS: 0,
      redOutpostSpinning: false, blueOutpostSpinning: false,
    });
  });

  it('finishes at the home angle without reversal, overspeed or a phase jump for arbitrary stop times', () => {
    for (const stop of [0, 0.1, 1.375, 2.71, 4.99, 5, 6, 12.7, 31.6, 145.322, 179.91]) {
      const before = outpostMotionAt(stop, dir);
      let previous = outpostMotionAt(stop, dir, stop);
      expect(Math.cos(previous.angleRad)).toBeCloseTo(Math.cos(before.angleRad), 6);
      expect(Math.sin(previous.angleRad)).toBeCloseTo(Math.sin(before.angleRad), 6);
      let greatestStep = 0;
      let minSpeed = 1;
      let maxSpeed = 0;
      for (let i = 1; i <= 500; i++) {
        const motion = outpostMotionAt(stop + i / 100, dir, stop);
        const delta = dir * (motion.angleRad - previous.angleRad);
        const travel = delta < -1e-8 ? delta + 2 * Math.PI : delta;
        greatestStep = Math.max(greatestStep, travel);
        minSpeed = Math.min(minSpeed, dir * motion.normalizedSpeed);
        maxSpeed = Math.max(maxSpeed, dir * motion.normalizedSpeed);
        previous = motion;
      }
      expect(greatestStep).toBeLessThanOrEqual(peak * 0.01 + 1e-8);
      expect(minSpeed).toBeGreaterThanOrEqual(-1e-8);
      expect(maxSpeed).toBeLessThanOrEqual(1 + 1e-8);
      expect(previous).toMatchObject({ angleRad: 0, normalizedSpeed: 0, spinning: false });
    }
  });

  it.each(['Ch1', 'Ch3'])('resumes a destroyed rotor via %s and stays stopped after reconstruction', path => {
    const ref = start(dir);
    const props = new ArenaPropController();
    ref.advance(7.1);
    ref.applyOutpostDamage('red', 1000, 103);
    ref.updateField(new Map([[103, { x: 10.9, y: 3.64, z: 0.35 }]]));
    ref.advance(0.25);
    props.step(arena, 0.25, ref);
    const pose = props.getOutpostKinematicState('red');
    expect(Math.abs(pose.angularSpeedRadS)).toBeGreaterThan(0);
    expect(Math.abs(pose.angularSpeedRadS)).toBeLessThan(peak);
    const deputy = start(-dir);
    const tick = buildMatchTickFromSnapshot(ref.getSnapshot(), 4, 12345, { referee: ref });
    deputy.hydrateFromMatchTick(path === 'Ch1' ? decodeEnvelope(encodeEnvelope({ matchTick: tick })).matchTick! :
      JSON.parse(JSON.stringify(tick)) as typeof tick);
    const receiver = new ArenaPropController();
    receiver.step(arena, 0.02, deputy);
    const copy = receiver.getOutpostKinematicState('red');
    expect(copy.angleRad).toBeCloseTo(pose.angleRad, 5);
    expect(copy.angularSpeedRadS).toBeCloseTo(pose.angularSpeedRadS, 5);
    deputy.advance(6);
    receiver.step(arena, 0.02, deputy);
    expect(receiver.getOutpostKinematicState('red')).toMatchObject({
      owner: 'blue', hp: 500, angleRad: 0, angularSpeedRadS: 0,
    });
    expect(receiver.getOutpostKinematicState('blue').angularSpeedRadS).toBeCloseTo(dir * peak, 6);
  });
});

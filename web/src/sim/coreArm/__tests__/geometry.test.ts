import { describe, expect, it } from 'vitest';
import {
  areBothCoreArmsClear, isSingleCoreArmClear, solveCoreIk, type CoreClearanceState, type CorePose6,
} from '../../coreIk';
import { forwardKinematics } from '../geometry';

describe('Tech Core arm geometry', () => {
  it.each([
    { team: 0, x: 0.51860949246, z: 0.14324999158 },
    { team: 1, x: -0.52283772246, z: -0.14717998158 },
  ] as const)('recovers the Y-up socket center from solved joint angles for team $team', ({ team, x, z }) => {
    const angles: CorePose6 = [0, 0, 0, 0, 0, 0];
    const errorMm = solveCoreIk([-120, 180, 690, 20, 70, 10], angles, team);
    const [center] = forwardKinematics(angles, team);
    expect(errorMm).toBeLessThan(0.1);
    expect(center[0]).toBeCloseTo(x, 6);
    expect(center[1]).toBeCloseTo(0.69, 6);
    expect(center[2]).toBeCloseTo(z, 6);
  });

  it('rejects a mutual collision between arms that each clear the base and their own links', () => {
    const red: CoreClearanceState = {
      team: 0, turn: 5, shoulder: -5, elbow: -15, wrist: 25, transfer: -15, spin: 10,
      lift: 40, pitch: 45, roll: -20,
    };
    const blue: CoreClearanceState = {
      team: 1, turn: -20, shoulder: -10, elbow: 0, wrist: -5, transfer: 0, spin: 30,
      lift: 160, pitch: -25, roll: 10,
    };
    expect(isSingleCoreArmClear(red)).toBe(true);
    expect(isSingleCoreArmClear(blue)).toBe(true);
    expect(areBothCoreArmsClear(red, blue)).toBe(false);
  });
});

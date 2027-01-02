import { describe, expect, it } from 'vitest';
import { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
import { launcherSpeedLimitMps } from '@/sim/launcherSettings';
import { areHeatReticlePropsEqual, computeReticleFireLock } from '../reticleState';

const robot = {
  ...new RefereeEngine2027('rmuc2027_7v7', () => 0.4).getSnapshot().robots[0],
  currentHeat: 50,
  heatLimit: 100,
  isAlive: true,
  isRedCardEjected: false,
  fireLockRemainingSeconds: 1,
};
const props = { robot, visible: true, muzzleSpeedMps: launcherSpeedLimitMps(robot) };

describe('reticle redraw boundaries', () => {
  it('repaints a color or overspeed change even when the rounded values are identical', () => {
    const heat = (currentHeat: number) => ({ ...props, robot: { ...robot, currentHeat } });
    expect(areHeatReticlePropsEqual(heat(49.99), heat(50))).toBe(true);
    expect(areHeatReticlePropsEqual(heat(50), heat(50.01))).toBe(false);
    expect(areHeatReticlePropsEqual(heat(75), heat(75.01))).toBe(false);
    expect(areHeatReticlePropsEqual(heat(100), heat(100.01))).toBe(false);
    const speed = (delta: number) => ({ ...props, muzzleSpeedMps: props.muzzleSpeedMps + delta });
    expect(areHeatReticlePropsEqual(props, speed(-0.01))).toBe(true);
    expect(areHeatReticlePropsEqual(props, speed(0.01))).toBe(false);
  });

  it('tracks both the recovery arc in tenths and the countdown in whole seconds', () => {
    const lock = (fireLockRemainingSeconds: number) => ({
      ...props, robot: { ...robot, fireLockRemainingSeconds },
    });
    expect(computeReticleFireLock(lock(0).robot)).toEqual({ locked: false, tenths: 0, seconds: 0 });
    expect(computeReticleFireLock(lock(0.01).robot)).toEqual({ locked: true, tenths: 1, seconds: 1 });
    expect(computeReticleFireLock(lock(0.05).robot)).toEqual({ locked: true, tenths: 1, seconds: 1 });
    expect(computeReticleFireLock(lock(1.01).robot)).toEqual({ locked: true, tenths: 10, seconds: 2 });
    expect(areHeatReticlePropsEqual(lock(1), lock(1.01))).toBe(false);
    expect(areHeatReticlePropsEqual(lock(1.01), lock(1.04))).toBe(true);
    expect(areHeatReticlePropsEqual(lock(1.04), lock(1.06))).toBe(false);
  });

  it('ignores dead camera exposure props so slider changes do not trigger idle reticle repaints', () => {
    const preview = { ...props, previewAimbotCamera: true };
    expect(areHeatReticlePropsEqual(props, { ...props, aimbotExposureMs: 3 })).toBe(true);
    expect(areHeatReticlePropsEqual(preview, { ...preview, aimbotExposureMs: 3 })).toBe(true);
  });
});

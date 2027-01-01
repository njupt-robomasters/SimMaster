import { describe, expect, it } from 'vitest';
import { createIdleAutoAimTelemetry } from '../../autoaim/WebSimpleAutoAim';
import type { RemoteSight } from '../../control/RemotePeerControlProvider';
import { RefereeEngine2027 } from '../../referee/RefereeEngine2027';
import { assembleWebMatchSnapshot } from '../../sessionFrameAssembler';
import { projectMatchTick, projectViewedRobot } from '../matchProjection';

function snapshot() {
  const referee = new RefereeEngine2027('rmuc2027_7v7', () => 0.5);
  return assembleWebMatchSnapshot(referee.getSnapshot(), createIdleAutoAimTelemetry(), 3, null);
}

describe('Session match projection', () => {
  it('protects only the piloted seat from stale logout data and still honors a host fire lock', () => {
    const base = snapshot();
    const logout = { isLoggedOut: true, online: false, disabled: true, hp: 55, locked: true };
    const result = projectMatchTick(base, {
      robots: [{ ...logout, robotId: 3 }, { ...logout, robotId: 4 }],
    }, 3);
    expect(result.robots.find(r => r.robotId === 3)).toMatchObject({
      hp: 55, isOnline: true, isDisabled: false, gimbalPowerOn: true, shooterPowerOn: false,
    });
    expect(result.robots.find(r => r.robotId === 4)).toMatchObject({
      hp: 55, isOnline: false, isDisabled: true, gimbalPowerOn: false, shooterPowerOn: false,
    });
  });

  it('retains the locally smoothed rune angle and distinguishes omitted buffs from an explicit clear', () => {
    const base = snapshot();
    const robots = [{ robotId: 3 }];
    const active = projectMatchTick(base, {
      robots, rune: { angle: base.rune.angleRad + 0.5, direction: -1, red: { lit: 4 } },
      robotBuffs: [{ robotId: 3, buffKind: 2, value: 0.3, remainingSeconds: 1.5 }],
    }, 0);
    expect(active.rune).toMatchObject({ angleRad: base.rune.angleRad, direction: -1, redLitMask: 4 });
    const omitted = projectMatchTick(active, { robots }, 0);
    const cleared = projectMatchTick(active, { robots, robotBuffs: [] }, 0);
    expect(omitted.robots.find(r => r.robotId === 3)?.buffs).toMatchObject([{ kind: 2, value: 0.3 }]);
    expect(cleared.robots.find(r => r.robotId === 3)?.buffs).toEqual([]);
  });

  it('clears stale speed on a missing room sight while keeping standalone spectator telemetry', () => {
    const base = snapshot();
    const speeds = new Map([[3, 22.4]]);
    const observe = (sight?: RemoteSight | null) => projectViewedRobot(base, 3, true, sight, speeds, () => '17mm');
    expect(observe().muzzleSpeedMps).toBe(22.4);
    expect(observe(null).muzzleSpeedMps).toBe(0);
    const current = observe({ muzzleSpeedMps: 19.1, graphics: [] });
    expect(current.muzzleSpeedMps).toBe(19.1);
    expect(current.robots.find(r => r.robotId === 3)?.lastShotSpeedMps).toBe(22.4);
  });
});

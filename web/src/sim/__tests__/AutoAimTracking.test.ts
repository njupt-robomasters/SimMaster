import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSimpleAutoAim, type WebAutoAimUpdateParams } from '../autoaim/WebSimpleAutoAim';
import * as pitch from '../combat/AutoAimPitch';
import * as gate from '../autoaim/BallisticFireControl';
import {
  buildBaseTarget, buildOutpostTarget, buildPowerRuneTarget, computeAutoAimSolution,
  DEFAULT_BALLISTICS_SETTINGS, predictArmorPlateFrame,
  type CombatTarget,
} from '../combat/BallisticsEngine';
import { DEG_TO_RAD, directionFromYawPitch, distanceVec3, normalizeVec3, subVec3, vec3 } from '../math3d';

const origin = vec3(7, -7, 1);
const base = buildBaseTarget('blue', 1, true);
const outpost = buildOutpostTarget('blue', 0, 1.5, true);
const rune = (time = 0, litMask = 1) => buildPowerRuneTarget('red', {
  angle: 0.2 + time, time, amplitude: 0.87, frequency: 1.93, direction: 1,
}, litMask, 2.5);

function frame(targets: CombatTarget[]): WebAutoAimUpdateParams {
  return {
    active: true,
    dtSec: 1 / 60,
    shooterId: 3,
    currentYawRad: (3 * Math.PI) / 4,
    currentPitchRad: 0.2,
    projectileSpeedMps: 25,
    gimbalPivot: origin,
    muzzlePosition: origin,
    barrelLengthM: 0,
    cameraPosition: origin,
    cameraForward: normalizeVec3(subVec3(rune().position, origin)),
    minPitchRad: -0.6,
    maxPitchRad: 1.2,
    fovDeg: 70,
    targets,
  };
}

afterEach(() => vi.restoreAllMocks());

describe('Locked 70° power rune tracking with base and outpost in view', () => {
  it('limits late tracking to the same live pair while its shot is pending', () => {
    const late = { ...rune(0.03, 1), hitDeadlineSec: 0.1 };
    for (const reason of ['arrived', 'expired', 'changed', 'occluded', 'released']) {
      const aim = new WebSimpleAutoAim();
      expect(aim.update(frame([rune()])).telemetry.lockedTargetId).toBe(12);
      const held = aim.update({ ...frame([base, outpost, late]), suppressRuneFire: true });
      expect(held.telemetry).toMatchObject({ lockedTargetId: 12, firePermitted: false });
      expect(held.solution?.firePermitted).toBe(false);
      expect(late.hitDeadlineSec).toBe(0.1);
      if (reason === 'released') aim.release();
      const current = reason === 'changed' ? { ...late, litMask: 5 }
        : reason === 'expired' ? { ...late, hitDeadlineSec: 0 } : late;
      const lost = aim.update({
        ...frame([base, outpost, current]), suppressRuneFire: reason !== 'arrived',
        hasClearLineOfSight: (_from, _to, id) => reason !== 'occluded' || id !== 12,
      });
      expect([110, 111], reason).toContain(lost.telemetry.lockedTargetId);
    }
  });

  it('checks only the lock until line of sight or the impact deadline is lost', () => {
    const aim = new WebSimpleAutoAim();
    const request = frame([base, outpost, rune()]);
    const visible = new Set<number>();
    request.hasClearLineOfSight = (_from, _to, id) => {
      if (id) visible.add(id);
      return true;
    };
    expect(aim.update(request).telemetry.lockedTargetId).toBe(12);
    expect(visible).toEqual(new Set([110, 111, 12]));
    visible.clear();
    expect(aim.update(request).telemetry.lockedTargetId).toBe(12);
    expect(visible).toEqual(new Set([12]));

    const blocked = aim.update({ ...request, hasClearLineOfSight: (_from, _to, id) => id !== 12 });
    expect([110, 111]).toContain(blocked.telemetry.lockedTargetId);
    aim.release();
    expect(aim.update(request).telemetry.lockedTargetId).toBe(12);
    const expired = aim.update(frame([base, outpost, { ...rune(), hitDeadlineSec: 0.1 }]));
    expect([110, 111]).toContain(expired.telemetry.lockedTargetId);
  });

  it('keeps slewing while the current group has a shot in flight and rechecks the next lit blade', () => {
    const aim = new WebSimpleAutoAim();
    const trace = vi.spyOn(gate, 'willBallisticShotHit');
    const first = aim.update(frame([rune()]));
    expect(first.solution?.armorId).toBe(0);
    expect(trace).toHaveBeenCalledOnce();
    const waiting = aim.update({ ...frame([base, outpost, rune(0.04)]), suppressRuneFire: true });
    expect(waiting.solution?.firePermitted).toBe(false);
    expect(waiting.solution?.yawRad).not.toBe(first.solution?.yawRad);
    expect(trace).toHaveBeenCalledOnce();
    const blanking = aim.update(frame([base, outpost, rune(0.08, 0)]));
    expect(blanking.telemetry.lockedTargetId).toBe(12);
    expect(blanking.solution).toBeNull();
    expect(trace).toHaveBeenCalledOnce();
    const next = aim.update(frame([base, outpost, rune(0.23, 4)]));
    expect(next.solution?.armorId).toBe(2);
    expect(trace).toHaveBeenCalledTimes(2);
    aim.update({ ...frame([outpost]), suppressRuneFire: true });
    expect(trace).toHaveBeenCalledTimes(3);
  });

  it('matches full solves on moving blades and preserves the 1 ms ten-ring check', () => {
    const aim = new WebSimpleAutoAim();
    for (const time of [0, 0.016, 0.032, 0.05, 0.084, 0.37, 0.71, 1.2]) {
      const current = rune(time);
      const request = frame([current]);
      const tracked = aim.update(request).solution!;
      const cold = computeAutoAimSolution({
        ...request, projectileSpeedMps: 25, halfFovRad: 35 * DEG_TO_RAD,
      })!;
      expect(tracked.armorId).toBe(cold.armorId);
      expect(tracked.missDistanceMm).toBeLessThan(1);
      expect(distanceVec3(tracked.predictedHitPosition, cold.predictedHitPosition)).toBeLessThan(0.001);
      const hit = gate.willBallisticShotHit({
        shooterId: 3,
        targets: request.targets,
        projectileSpeedMps: 25,
        muzzlePosition: origin,
        muzzleForward: directionFromYawPitch(tracked.yawRad, tracked.pitchRad),
      });
      expect(hit?.armorId).toBe(0);
      expect(Math.hypot(hit!.localXM, hit!.localYM)).toBeLessThan(0.001);
    }
  });

  it('seeds both large-rune blades independently without reusing a dark blade', () => {
    const aim = new WebSimpleAutoAim();
    const pitches = vi.spyOn(pitch, 'trySolveBallisticPitch');
    aim.update(frame([rune(0, 5)]));
    pitches.mockClear();
    aim.update(frame([rune(0.016, 5)]));
    const seeds = pitches.mock.calls.map((call) => call[6]);
    expect(seeds).not.toContain(undefined);
    expect(new Set(seeds).size).toBeGreaterThan(1);
    pitches.mockClear();
    const fresh = rune(0.032, 2);
    const result = aim.update(frame([fresh]));
    expect(result.solution?.armorId).toBe(1);
    const plate = fresh.armorPlates[1];
    const nominal = distanceVec3(origin, predictArmorPlateFrame(fresh, plate, 0).center) / 25;
    const relative = subVec3(predictArmorPlateFrame(fresh, plate, nominal).center, origin);
    const expected = Math.atan2(
      relative.z + 0.5 * DEFAULT_BALLISTICS_SETTINGS.gravityMps2 * nominal ** 2,
      Math.hypot(relative.x, relative.y),
    );
    expect(pitches.mock.calls[0][6]).toBeCloseTo(expected, 12);
    expect(pitches.mock.calls.map(call => call[6])).not.toContain(undefined);
  });

  it('skips unreachable deadlines, keeps blanking free of solves and reacquires both newly lit blades', () => {
    const aim = new WebSimpleAutoAim();
    const pitches = vi.spyOn(pitch, 'trySolveBallisticPitch');
    const checks = vi.spyOn(gate, 'willBallisticShotHit');
    aim.update(frame([rune(0, 5)]));
    pitches.mockClear();
    checks.mockClear();
    const dark = aim.update(frame([rune(0.1, 0)]));
    expect(dark.telemetry.lockedTargetId).toBe(12);
    expect(pitches).not.toHaveBeenCalled();
    const relit = aim.update({ ...frame([rune(0.25, 10)]), suppressRuneFire: true });
    expect([1, 3]).toContain(relit.telemetry.lockedArmorId);
    expect(pitches.mock.calls.map(call => call[6])).not.toContain(undefined);
    expect(checks).not.toHaveBeenCalled();
    pitches.mockClear();
    const expired = aim.update(frame([{ ...rune(0.27, 2), hitDeadlineSec: 0.1 }]));
    expect(expired.solution).toBeNull();
    expect(pitches).not.toHaveBeenCalled();
    expect(checks).not.toHaveBeenCalled();

    const current = rune(0.27, 2);
    const query = { ...frame([current]), projectileSpeedMps: 25, halfFovRad: 35 * DEG_TO_RAD };
    const full = computeAutoAimSolution(query)!;
    expect(computeAutoAimSolution({
      ...query,
      targets: [{ ...current, hitDeadlineSec: full.flightTimeSeconds + 1e-6 }],
    })).toEqual(full);
  });

  it('retries stale seeds and runs the complete search before rejecting an obstructed blade', () => {
    const request = { ...frame([rune()]), projectileSpeedMps: 25, halfFovRad: 35 * DEG_TO_RAD };
    const full = computeAutoAimSolution(request);
    expect(full?.targetId).toBe(12);
    expect(computeAutoAimSolution({
      ...request, previousSolutions: [{ targetId: 12, armorId: 0, flightTimeSeconds: 0.03, pitchRad: -0.49 }],
    })).toEqual(full);
    const direct = computeAutoAimSolution({
      ...request, targets: [outpost, base, rune()], preferredTargetId: 12,
      hasClearLineOfSight: (_from, _to, targetId) => {
        expect([0, 12]).toContain(targetId);
        return true;
      },
    });
    expect(direct).toEqual(full);
    const pitches = vi.spyOn(pitch, 'trySolveBallisticPitch');
    expect(computeAutoAimSolution({ ...request, tracking: true, hasClearLineOfSight: () => false })).toBeNull();
    expect(pitches.mock.calls[0][6]).toBeDefined();
    expect(pitches.mock.calls.map(call => call[6])).toContain(undefined);
  });
});

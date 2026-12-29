import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_OUTPOST_ANGULAR_SPEED_RAD_S } from '../ArenaPropController';
import { WebSimpleAutoAim, willBallisticShotHit, type WebAutoAimUpdateParams } from '../autoaim/WebSimpleAutoAim';
import * as pitch from '../combat/AutoAimPitch';
import { computeAutoAimCandidates } from '../combat/AutoAimSolver';
import * as ballistics from '../combat/BallisticsEngine';
import * as kinematics from '../combat/ballisticKinematics';
import { addVec3, DEG_TO_RAD, directionFromYawPitch, normalizeVec3, scaleVec3, subVec3, vec3 } from '../math3d';
import { buildArenaColliderFromXml } from '../physics/ArenaColliderXmlParser';
import { DEFAULT_ROBOT_PARAMETERS, runeMotionAngleAt } from '../types';

const xml = (name: string) => readFileSync(new URL(
  '../../../../assets/arenas/rmuc2027_7v7/physics/' + name + '.xml', import.meta.url,
), 'utf8');
const collider = buildArenaColliderFromXml('rmuc2027_7v7', xml('mujoco'), xml('props'));
const base = ballistics.buildBaseTarget('blue', 1, true);
const spin = DEFAULT_OUTPOST_ANGULAR_SPEED_RAD_S;
const outpost = (frame: number) => ballistics.buildOutpostTarget('blue', spin * frame / 60, spin, true);

function setup(target: ballistics.CombatTarget, heavy = false): WebAutoAimUpdateParams {
  const isBase = target.kind === 'base-armor';
  const origin = isBase ? vec3(-5, 0, 0.78) : vec3(5, -7, 0.8);
  const direction = normalizeVec3(subVec3({ ...target.position, z: isBase ? 1.077 : 1.42 }, origin));
  const yaw = Math.atan2(direction.y, direction.x);
  const pitch = Math.asin(direction.z);
  return {
    active: true, dtSec: 1 / 60, shooterId: heavy ? 1 : 3, isHeavy42mm: heavy,
    currentYawRad: yaw, currentPitchRad: pitch, cameraPosition: origin, cameraForward: direction,
    muzzlePosition: addVec3(origin, scaleVec3(directionFromYawPitch(yaw, pitch), 0.27)),
    gimbalPivot: origin, barrelLengthM: 0.27, minPitchRad: -0.54, maxPitchRad: 0.54,
    projectileSpeedMps: heavy ? DEFAULT_ROBOT_PARAMETERS.heavyMuzzleSpeedMps : DEFAULT_ROBOT_PARAMETERS.projectileMuzzleSpeedMps,
    fovDeg: DEFAULT_ROBOT_PARAMETERS.autoAimFovDeg, targets: [target],
    hasClearLineOfSight: (from, to, id) => collider.hasClearLineOfSight(from, to, id),
  };
}

function step(aim: WebSimpleAutoAim, frame: WebAutoAimUpdateParams) {
  const result = aim.update(frame);
  frame.currentYawRad = result.nextYawRad;
  frame.currentPitchRad = result.nextPitchRad;
  const forward = directionFromYawPitch(frame.currentYawRad, frame.currentPitchRad);
  frame.muzzlePosition = addVec3(frame.gimbalPivot, scaleVec3(forward, frame.barrelLengthM));
  return result;
}

function verifyShot(frame: WebAutoAimUpdateParams) {
  return willBallisticShotHit({
    ...frame, muzzleForward: directionFromYawPitch(frame.currentYawRad, frame.currentPitchRad),
    projectileSpeedMps: frame.projectileSpeedMps!, ammoType: frame.isHeavy42mm ? '42mm' : '17mm',
  });
}

afterEach(() => vi.restoreAllMocks());

describe('7V7 base and outpost fire control', () => {
  it.each([
    { speed: 24, shotFrames: [2, 37], impactFrames: [34, 69] },
    { speed: 25, shotFrames: [2, 34], impactFrames: [32, 65] },
  ])('holds the rune until the second $speed m/s shot arrives and the next pair lights', ({
    speed, shotFrames, impactFrames,
  }) => {
    const initial = { angle: 0.2, time: 0, amplitude: 0.87, frequency: 1.93, direction: 1 as const };
    const pivot = vec3(9.4, -6.5, 1);
    const center = ballistics.buildPowerRuneTarget('red', initial, 5).position;
    const direction = normalizeVec3(subVec3(center, vec3(7, -7, 1)));
    const aim = new WebSimpleAutoAim();
    const engine = new ballistics.BallisticsEngine();
    const frame = setup(base);
    frame.cameraPosition = frame.gimbalPivot = pivot;
    frame.cameraForward = direction;
    frame.currentYawRad = Math.atan2(direction.y, direction.x);
    frame.currentPitchRad = Math.asin(direction.z);
    frame.muzzlePosition = addVec3(pivot, scaleVec3(direction, frame.barrelLengthM));
    frame.projectileSpeedMps = speed;
    frame.fovDeg = 70;
    let mask = 5;
    let retry = 0;
    const shots: number[] = [];
    const hits: number[] = [];
    const seen = new Set<number>();
    frame.hasClearLineOfSight = (from, to, id) => {
      if (id) seen.add(id);
      return collider.hasClearLineOfSight(from, to, id);
    };
    for (let n = 0; n <= 144; n++) {
      const time = n / 60;
      const motion = { ...initial, time, angle: runeMotionAngleAt(initial, time) };
      if (hits.length && n === hits[0] + 69) mask = 10;
      const deadline = hits.length && mask !== 10 ? Math.max(0, 1 - (n - hits[0]) / 60) : 2.5;
      const rune = ballistics.buildPowerRuneTarget('red', motion, mask, deadline, !mask);
      frame.targets = [base, outpost(n), rune];
      frame.suppressRuneFire = retry > time;
      seen.clear();
      const result = step(aim, frame);
      expect(result.telemetry.lockedTargetId, 'frame ' + n).toBe(12);
      if (frame.suppressRuneFire) {
        expect(result.solution?.firePermitted).toBe(false);
        expect(seen).toEqual(new Set([12]));
      }
      if (mask === 0) expect(result.solution).toBeNull();
      if (mask === 10) expect([1, 3]).toContain(result.telemetry.lockedArmorId);
      const impacts = engine.step(frame.dtSec, frame.targets, { halfWidthX: 14, halfDepthY: 8, collider });
      if (shots.length < 2 && result.telemetry.firePermitted) {
        shots.push(n);
        const bore = directionFromYawPitch(result.nextYawRad, result.nextPitchRad);
        engine.spawnProjectile(3, frame.muzzlePosition, bore, speed);
        retry = time + result.telemetry.flightTimeSec + 0.15;
      }
      for (const hit of impacts) {
        expect(hit.targetId).toBe(12);
        expect(Math.hypot(hit.hitPosXMm, hit.hitPosYMm)).toBeLessThanOrEqual(15);
        hits.push(n);
        mask &= ~(1 << hit.armorId);
        retry = 0;
      }
    }
    expect(shots).toEqual(shotFrames);
    expect(hits).toEqual(impactFrames);
  });

  it('keeps the original low-arc grid and bisection when skipping unreachable low pitches', () => {
    const integrate = kinematics.stepBallisticKinematics;
    let trajectories = 0;
    vi.spyOn(kinematics, 'stepBallisticKinematics').mockImplementation((...args) => {
      if (args[0].x === 0 && args[0].y === 0) trajectories++;
      return integrate(...args);
    });
    const angle = -0.6 + (1.42 + 0.6) * 9.5 / 32;
    const settings = { ...kinematics.DEFAULT_BALLISTICS_SETTINGS, gravityMps2: 0, dragCoefficient: 0 };
    const solution = pitch.trySolveBallisticPitch(2, 2 * Math.tan(angle), 24, 0, settings, '17mm');
    expect(solution?.pitchRad).toBeCloseTo(angle, 12);
    expect(trajectories).toBe(3); // Grid points 9 and 10, then their midpoint.
  });

  it.each([false, true])('tracks the exposed base without repeating cold searches (heavy=%s)', heavy => {
    const aim = new WebSimpleAutoAim();
    const frame = setup(base, heavy);
    for (let i = 0; i < 4; i++) step(aim, frame);
    const solves = vi.spyOn(pitch, 'trySolveBallisticPitch');
    const result = step(aim, frame);
    expect(result.telemetry).toMatchObject({ lockedTargetId: 110, lockedArmorId: 0, firePermitted: true });
    expect(solves).toHaveBeenCalledOnce();
    expect(solves.mock.calls[0][6]).toBeDefined();

    const frames = vi.spyOn(ballistics, 'predictArmorPlateFrame');
    const hit = verifyShot(frame);
    expect(hit?.armorId).toBe(0);
    expect(Math.hypot(hit!.localXM, hit!.localYM)).toBeLessThan(0.001);
    expect(frames).toHaveBeenCalledTimes(base.armorPlates.length);
  });

  it('tests the exact static ranking, rechecks sight and accepts the next valid tied armor ID', () => {
    const request = setup(base);
    const plates = [2, 1, 0].map(armorId => ({ ...base.armorPlates[0], armorId }));
    const checked: number[] = [];
    let blocked = -1;
    request.targets = [{ ...base, armorPlates: plates }];
    request.hasClearLineOfSight = (_from, _to, id, plate) => {
      if (id) checked.push(plate);
      return !id || plate > blocked;
    };
    const query = { ...request, projectileSpeedMps: request.projectileSpeedMps!, halfFovRad: 22.5 * DEG_TO_RAD };
    const aim = new WebSimpleAutoAim();
    for (blocked of [-1, 0, 1, 2, -1]) {
      const exhaustive = computeAutoAimCandidates(query);
      checked.length = 0;
      const ranked = computeAutoAimCandidates({ ...query, tracking: true });
      expect(ranked).toEqual(exhaustive.slice(0, 1));
      expect(checked).toEqual([0, 1, 2].slice(0, blocked + 2));
      const result = step(aim, request);
      expect(result.solution?.armorId).toBe(exhaustive[0]?.armorId);
      if (!exhaustive.length) expect(result.telemetry.firePermitted).toBe(false);
    }
  });

  it('preserves both sides of a grazing shot on a translating and rotating plate', () => {
    const plate = outpost(0).armorPlates[0];
    const target = { ...outpost(0), armorPlates: [plate], linearVelocity: vec3(-1.1, 2.3, 0.1) };
    const impact = ballistics.predictArmorPlateFrame(target, plate, 0.25);
    const direction = scaleVec3(impact.normal, -1);
    const speed = DEFAULT_ROBOT_PARAMETERS.projectileMuzzleSpeedMps;
    let shot = { position: vec3(), velocity: scaleVec3(direction, speed) };
    for (let i = 0; i < 250; i++) {
      shot = kinematics.stepBallisticKinematics(shot.position, shot.velocity, 0.001);
    }
    for (const margin of [-1e-6, 1e-6]) {
      const point = addVec3(impact.center, scaleVec3(impact.right, plate.widthM / 2 + margin));
      const hit = willBallisticShotHit({
        shooterId: 3, targets: [target], projectileSpeedMps: speed, maxFlightSec: 0.26,
        muzzlePosition: subVec3(point, shot.position), muzzleForward: direction,
      });
      expect(Boolean(hit)).toBe(margin < 0);
      if (hit) expect(hit.flightTimeSec).toBeCloseTo(0.25, 10);
    }
  });

  it.each([false, true])('keeps all rotating candidates and follows every outpost plate change (heavy=%s)', heavy => {
    const aim = new WebSimpleAutoAim();
    const frame = setup(outpost(0), heavy);
    const locks: number[] = [];
    for (let i = 0; i < 135; i++) {
      frame.targets = [outpost(i)];
      const result = step(aim, frame);
      expect(result.telemetry.lockedTargetId).toBe(111);
      const plate = result.telemetry.lockedArmorId!;
      if (plate !== locks.at(-1)) {
        locks.push(plate);
        expect(result.telemetry.firePermitted).toBe(false);
      }
      if (i % 15 === 4) {
        const hit = verifyShot(frame);
        expect(result.telemetry.firePermitted).toBe(Boolean(hit));
        expect(hit?.armorId).toBe(plate);
      }
    }
    expect(locks).toEqual([2, 0, 1, 2]);
    const frames = vi.spyOn(ballistics, 'predictArmorPlateFrame');
    expect(verifyShot(frame)?.armorId).toBe(2);
    const endpoints = frames.mock.calls.map(([, plate, t]) => plate.armorId + ':' + t);
    expect(new Set(endpoints).size).toBe(endpoints.length);
    expect(endpoints.length).toBeLessThan(30);
  });
});

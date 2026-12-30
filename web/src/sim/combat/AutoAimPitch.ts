import type { Vec3Tuple } from '@/contracts';
import { clamp, lengthSqVec3, lerpVec3, vec3 } from '../math3d';
import {
  dragFactorForAmmo,
  FIXED_BALLISTIC_STEP_SEC,
  stepBallisticKinematics,
  type BallisticsSettings,
  type ProjectileAmmoType,
} from './ballisticKinematics';

const MAX_FLIGHT_SEC = 4.0;
const PITCH_SEARCH_MIN_RAD = -0.6;
const PITCH_SEARCH_MAX_RAD = 1.42;
const PITCH_SAMPLES = 32;
const HEIGHT_TOLERANCE_M = 0.00025;

function gridPitch(index: number): number {
  return PITCH_SEARCH_MIN_RAD + ((PITCH_SEARCH_MAX_RAD - PITCH_SEARCH_MIN_RAD) * index) / PITCH_SAMPLES;
}

export function trySolveBallisticPitch(
  horizontalDist: number,
  verticalDist: number,
  launchSpeed: number,
  yawRad: number,
  settings: BallisticsSettings,
  ammoType: ProjectileAmmoType,
  initialPitch?: number,
): { pitchRad: number; flightTimeSec: number; impactPos: Vec3Tuple; impactVel: Vec3Tuple } | null {
  // Follow the rising (low arc) branch near the previous pitch. Use the drag-free
  // slope for the first correction and measured secants thereafter. Every sample
  // still integrates the current ammo and gravity at 1 ms. A stale seed, a turning
  // point or a discontinuity sends the entire intercept back to the cold solver.
  if (initialPitch !== undefined) {
    const localRadius = (PITCH_SEARCH_MAX_RAD - PITCH_SEARCH_MIN_RAD) / PITCH_SAMPLES;
    let pitch = initialPitch;
    let previousPitch = pitch;
    let previousError = 0;
    for (let i = 0; i < 5; i++) {
      if (!(pitch >= PITCH_SEARCH_MIN_RAD && pitch <= PITCH_SEARCH_MAX_RAD) ||
          Math.abs(pitch - initialPitch) > localRadius) return null;
      const sample = tryHeightAtRange(pitch, horizontalDist, launchSpeed, yawRad, settings, ammoType);
      if (!sample) return null;
      const error = sample.height - verticalDist;
      const slope = i === 0
        ? horizontalDist / Math.cos(pitch) ** 2
        : (error - previousError) / (pitch - previousPitch);
      if (!(slope > 0)) return null;
      if (Math.abs(error) < HEIGHT_TOLERANCE_M) {
        return { pitchRad: pitch, flightTimeSec: sample.time, impactPos: sample.position, impactVel: sample.velocity };
      }
      previousPitch = pitch;
      previousError = error;
      pitch -= error / slope;
    }
    return null;
  }

  // Non-reversing drag scales all velocity components alike. With downward
  // gravity, the launch tangent is therefore an upper bound on height at
  // range. Keep the last grid point strictly below the target as the low
  // bracket. The original grid, bisection and 1 ms integration are unchanged.
  const drag = dragFactorForAmmo(ammoType, settings);
  const maxSpeed = launchSpeed + settings.gravityMps2 * MAX_FLIGHT_SEC;
  const damped = settings.gravityMps2 >= 0 && drag >= 0 && drag * maxSpeed * FIXED_BALLISTIC_STEP_SEC < 1;
  const lower = Math.atan2(verticalDist - 2 * HEIGHT_TOLERANCE_M, horizontalDist);
  const gridIndex = ((lower - PITCH_SEARCH_MIN_RAD) * PITCH_SAMPLES) / (PITCH_SEARCH_MAX_RAD - PITCH_SEARCH_MIN_RAD);
  const start = damped ? clamp(Math.floor(gridIndex), 0, PITCH_SAMPLES) : 0;
  let prevPitch = gridPitch(start);
  const lowSample = start > 0
    ? tryHeightAtRange(prevPitch, horizontalDist, launchSpeed, yawRad, settings, ammoType)
    : null;
  let prevErr = lowSample ? lowSample.height - verticalDist : 0;
  let hasPrev = prevErr < -HEIGHT_TOLERANCE_M;
  // A range or ground cutoff can leave no low bracket. Replay the full grid in that case.
  for (let i = hasPrev ? start + 1 : 0; i <= PITCH_SAMPLES; i++) {
    const currentPitch = gridPitch(i);
    const res = tryHeightAtRange(currentPitch, horizontalDist, launchSpeed, yawRad, settings, ammoType);
    if (!res) continue;

    const err = res.height - verticalDist;
    if (!hasPrev) {
      hasPrev = true;
      prevPitch = currentPitch;
      prevErr = err;
      if (Math.abs(err) < HEIGHT_TOLERANCE_M) {
        return {
          pitchRad: currentPitch,
          flightTimeSec: res.time,
          impactPos: res.position,
          impactVel: res.velocity,
        };
      }
      continue;
    }

    if (Math.sign(prevErr) === Math.sign(err)) {
      prevPitch = currentPitch;
      prevErr = err;
      continue;
    }

    let low = prevPitch;
    let high = currentPitch;
    let lowErr = prevErr;
    let best = res;

    for (let iter = 0; iter < 20; iter++) {
      const mid = (low + high) * 0.5;
      const midRes = tryHeightAtRange(mid, horizontalDist, launchSpeed, yawRad, settings, ammoType);
      if (!midRes) {
        high = mid;
        continue;
      }
      best = midRes;
      const midErr = midRes.height - verticalDist;
      if (Math.abs(midErr) < HEIGHT_TOLERANCE_M) {
        low = high = mid;
        break;
      }
      if (Math.sign(lowErr) === Math.sign(midErr)) {
        low = mid;
        lowErr = midErr;
      } else {
        high = mid;
      }
    }

    return {
      pitchRad: (low + high) * 0.5,
      flightTimeSec: best.time,
      impactPos: best.position,
      impactVel: best.velocity,
    };
  }
  return null;
}

function tryHeightAtRange(
  pitchRad: number,
  horizontalDist: number,
  launchSpeed: number,
  yawRad: number,
  settings: BallisticsSettings,
  ammoType: ProjectileAmmoType = '17mm',
): { height: number; time: number; position: Vec3Tuple; velocity: Vec3Tuple } | null {
  const hSpeed = launchSpeed * Math.cos(pitchRad);
  let velocity = vec3(
    hSpeed * Math.cos(yawRad),
    hSpeed * Math.sin(yawRad),
    launchSpeed * Math.sin(pitchRad),
  );
  let prev = vec3(0, 0, 0);
  const output = { position: vec3(0, 0, 0), velocity: vec3(0, 0, 0) };
  let elapsed = 0;
  const horizontalDistSq = horizontalDist * horizontalDist;
  const steps = Math.floor(MAX_FLIGHT_SEC / FIXED_BALLISTIC_STEP_SEC);

  for (let i = 0; i < steps; i++) {
    const stepped = stepBallisticKinematics(prev, velocity, FIXED_BALLISTIC_STEP_SEC, settings, ammoType, output);
    elapsed += FIXED_BALLISTIC_STEP_SEC;
    const { x, y } = stepped.position;
    if (x * x + y * y >= horizontalDistSq) {
      const horiz = Math.hypot(x, y);
      const prevHoriz = Math.hypot(prev.x, prev.y);
      const frac = clamp((horizontalDist - prevHoriz) / Math.max(1e-8, horiz - prevHoriz), 0, 1);
      const position = lerpVec3(prev, stepped.position, frac);
      return {
        height: position.z,
        time: elapsed - FIXED_BALLISTIC_STEP_SEC + frac * FIXED_BALLISTIC_STEP_SEC,
        position,
        velocity: lerpVec3(velocity, stepped.velocity, frac),
      };
    }
    if (stepped.position.z < -10 || lengthSqVec3(stepped.velocity) < 1e-6) return null;
    const next = stepped.position;
    const nextVelocity = stepped.velocity;
    output.position = prev;
    output.velocity = velocity;
    prev = next;
    velocity = nextVelocity;
  }
  return null;
}

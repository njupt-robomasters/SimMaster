import { TWO_PI } from '../math3d';

export const DEFAULT_OUTPOST_ANGULAR_SPEED_RAD_S = 0.8 * Math.PI;
const RAMP_SECONDS = 5;
const STOP_AT_SECONDS = 180;

export interface OutpostMotion {
  angleRad: number;
  speedRadS: number;
  normalizedSpeed: number;
  spinning: boolean;
  reverse: boolean;
}

/**
 * RMUC 2027 §5.6.1. The authoritative clock anchors both rotors, including
 * the first frame after joining a game and any frame received mid-braking.
 */
export function outpostMotionAt(
  elapsed: number,
  direction: -1 | 1,
  firstStop?: number,
): OutpostMotion {
  const speedRadS = DEFAULT_OUTPOST_ANGULAR_SPEED_RAD_S;
  const fixed = { speedRadS, reverse: direction < 0 };
  const stop = Math.min(STOP_AT_SECONDS, firstStop ?? STOP_AT_SECONDS);
  const t = Math.min(elapsed, stop);
  const ramp = Math.min(t, RAMP_SECONDS);
  const rate = speedRadS * ramp / RAMP_SECONDS;
  const phase = (speedRadS * (t - ramp) + rate * ramp / 2) % TWO_PI;
  if (elapsed < stop) {
    return { ...fixed, angleRad: direction * phase, normalizedSpeed: direction * ramp / RAMP_SECONDS, spinning: true };
  }

  const rest = { ...fixed, angleRad: 0, normalizedSpeed: 0, spinning: false };
  const distance = TWO_PI - phase;
  const sinceStop = elapsed - stop;
  if (phase < 1e-8 || distance < 1e-8) return rest;

  // The rule specifies the final alignment, not the stopping duration. Use
  // constant deceleration to the next home angle. During the initial ramp
  // a very low speed would take minutes, so bound the same-direction return
  // with a cubic matching the current speed and ending at zero within 5s.
  const duration = Math.min(RAMP_SECONDS, 2 * distance / rate);
  if (sinceStop >= duration) return rest;
  const u = sinceStop / duration;
  const travel = distance * u * u * (3 - 2 * u) + rate * duration * u * (1 - u) ** 2;
  const velocity = (1 - u) * (6 * distance * u / duration + rate * (1 - 3 * u));
  return {
    ...fixed,
    angleRad: direction * (phase + travel),
    normalizedSpeed: direction * velocity / speedRadS,
    spinning: false,
  };
}

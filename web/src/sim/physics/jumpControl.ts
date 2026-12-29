import { clamp } from '../math3d';
import { DEFAULT_ROBOT_PARAMETERS } from '../types';

interface JumpTimers {
  jumpBufferTimer: number;
  coyoteTimer: number;
}

/** A zero height or an unpowered chassis cancels a pending jump, even before touchdown. */
export function consumeBufferedJump(
  timers: JumpTimers,
  dt: number,
  grounded: boolean,
  jumpJustPressed: boolean,
  enabled: boolean,
  heightM: number | undefined,
): number {
  const height = heightM !== undefined && Number.isFinite(heightM) ? heightM : DEFAULT_ROBOT_PARAMETERS.jumpHeightM;
  timers.coyoteTimer = grounded ? 0.08 : Math.max(0, timers.coyoteTimer - dt);
  if (!enabled || height <= 0) {
    timers.jumpBufferTimer = 0;
    return 0;
  }
  timers.jumpBufferTimer = jumpJustPressed ? 0.09 : Math.max(0, timers.jumpBufferTimer - dt);
  if (timers.jumpBufferTimer <= 0 || timers.coyoteTimer <= 0) return 0;

  timers.coyoteTimer = 0;
  timers.jumpBufferTimer = 0;
  return Math.sqrt(2 * 9.81 * clamp(height, 0.05, 1.2));
}

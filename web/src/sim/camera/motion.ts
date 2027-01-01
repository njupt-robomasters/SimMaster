import type { DirectControlInput, Vec3Tuple } from '@/contracts';
import { addVec3, lengthVec3, scaleVec3 } from '../math3d';

const ZOOM_DAMPING_RATE = 14;

export function smoothZoom(previous: number | null, target: number, dt: number): number {
  return previous === null || dt <= 0
    ? target
    : previous + (target - previous) * (1 - Math.exp(-ZOOM_DAMPING_RATE * dt));
}

/** Camera-relative translation, keeping diagonal input within the speed limit. */
export function horizontalMotion(forward: Vec3Tuple, right: Vec3Tuple, input: DirectControlInput): Vec3Tuple {
  const move = addVec3(scaleVec3(forward, input.moveForward), scaleVec3(right, input.moveRight));
  const length = lengthVec3(move);
  return length > 1 ? scaleVec3(move, 1 / length) : move;
}

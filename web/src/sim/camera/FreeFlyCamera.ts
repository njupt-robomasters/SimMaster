import { getArenaCoordinateFrame, type ArenaId, type DirectControlInput, type RenderCameraPose, type Vec3Tuple } from '@/contracts';
import {
  addVec3, clamp, crossVec3, directionFromYawPitch, lerpVec3, normalizeVec3,
  scaleVec3, subVec3, vec3, wrapAngleRad,
} from '../math3d';
import { horizontalMotion } from './motion';

export const FREE_FLY_MIN_SPEED_MPS = 1;
export const FREE_FLY_MAX_SPEED_MPS = 10;
export const FREE_FLY_DEFAULT_SPEED_MPS = 5;
export const FREE_FLY_SPEED_STEP_MPS = 1;

const VELOCITY_DAMPING_RATE = 16;
const PITCH_LIMIT = 1.5533;

/** Computes the next discrete Free-Fly speed (`1..10 m/s`, step `1 m/s`) from a mouse-wheel notch delta. */
export function computeNextFreeFlySpeedMps(currentSpeedMps: number, deltaNotches: number): number {
  const safeCurrent = Number.isFinite(currentSpeedMps)
    ? clamp(Math.round(currentSpeedMps), FREE_FLY_MIN_SPEED_MPS, FREE_FLY_MAX_SPEED_MPS)
    : FREE_FLY_DEFAULT_SPEED_MPS;
  if (!Number.isFinite(deltaNotches) || Math.abs(deltaNotches) < 1e-4) return safeCurrent;
  const steps = Math.sign(deltaNotches) * Math.max(1, Math.round(Math.abs(deltaNotches)));
  return clamp(safeCurrent + steps * FREE_FLY_SPEED_STEP_MPS, FREE_FLY_MIN_SPEED_MPS, FREE_FLY_MAX_SPEED_MPS);
}

/** A transition can start outside the normal bounds. Allow motion back in without snapping. */
function moveAxis(origin: number, delta: number, min: number, max: number): number {
  return clamp(origin + delta, Math.min(origin, min), Math.max(origin, max));
}

export class FreeFlyCamera {
  private position = vec3(8, 10, 6);
  private velocity = vec3();
  private yaw = -Math.PI * 0.75;
  private pitch = -0.35;
  private speed = FREE_FLY_DEFAULT_SPEED_MPS;
  private fov = 68;

  get speedMps(): number { return this.speed; }

  changeSpeed(notches: number): void {
    this.speed = computeNextFreeFlySpeedMps(this.speed, notches);
  }

  stop(): void {
    this.velocity = vec3();
  }

  configureArena(arenaIdOrWidth: ArenaId | number, depthYArg?: number): void {
    let widthX: number;
    let depthY: number;
    let cx = 0;
    let cy = 0;
    if (typeof arenaIdOrWidth === 'string') {
      const frame = getArenaCoordinateFrame(arenaIdOrWidth);
      widthX = frame.widthX;
      depthY = frame.depthY;
      cx = frame.centerZUp.x;
      cy = frame.centerZUp.y;
    } else {
      widthX = arenaIdOrWidth;
      depthY = depthYArg ?? arenaIdOrWidth;
    }
    this.position = vec3(cx - widthX * 0.42, cy - depthY * 0.68, Math.max(5.2, widthX * 0.24));
    this.stop();
    const toCenter = normalizeVec3(subVec3(vec3(cx, cy, 0.55), this.position));
    this.yaw = Math.atan2(toCenter.y, toCenter.x);
    this.pitch = clamp(Math.asin(clamp(toCenter.z, -0.99, 0.99)), -1.52, 1.52);
  }

  inherit(pose: RenderCameraPose): void {
    this.position = { ...pose.position };
    this.lookAt(pose.target, Math.atan2(pose.up.y, pose.up.x));
  }

  focus(eye: Vec3Tuple, target: Vec3Tuple, fovDeg: number): void {
    this.stop();
    this.fov = clamp(Number.isFinite(fovDeg) ? fovDeg : 68, 45, 105);
    this.position = vec3(
      Number.isFinite(eye.x) ? eye.x : 0,
      Number.isFinite(eye.y) ? eye.y : 0,
      Number.isFinite(eye.z) ? eye.z : 1,
    );
    this.lookAt(target, 0);
  }

  private lookAt(target: Vec3Tuple, verticalYaw: number): void {
    const dir = normalizeVec3(subVec3(target, this.position));
    this.yaw = Math.hypot(dir.x, dir.y) > 1e-4 ? Math.atan2(dir.y, dir.x) : verticalYaw;
    this.pitch = clamp(Math.asin(clamp(dir.z, -0.9998, 0.9998)), -PITCH_LIMIT, PITCH_LIMIT);
  }

  update(dt: number, input: DirectControlInput, arenaId: ArenaId, fovDeg?: number): RenderCameraPose {
    this.yaw = wrapAngleRad(this.yaw - input.gimbalYawDeltaRad);
    this.pitch = clamp(this.pitch + input.gimbalPitchDeltaRad, -PITCH_LIMIT, PITCH_LIMIT);
    const forward = normalizeVec3(vec3(Math.cos(this.yaw), Math.sin(this.yaw), 0));
    const right = normalizeVec3(crossVec3(forward, vec3(0, 0, 1)), vec3(0, -1, 0));
    const motion = horizontalMotion(forward, right, input);
    const speed = this.speed * (input.freeFlyFast ? 2 : 1);
    const target = vec3(motion.x * speed, motion.y * speed, input.freeFlyUp * speed * 0.78);
    this.velocity = dt > 0
      ? lerpVec3(this.velocity, target, 1 - Math.exp(-VELOCITY_DAMPING_RATE * dt))
      : target;

    const frame = getArenaCoordinateFrame(arenaId);
    const { widthX, depthY, centerZUp } = frame;
    // Include the upper stands and the space behind the end screens even on the smallest court.
    const limitX = arenaId === 'lab_flat' ? 120 : Math.max(46, widthX * 1.35);
    const limitY = arenaId === 'lab_flat' ? 120 : Math.max(38, depthY * 1.65);
    this.integrate('x', dt, target.x, centerZUp.x - limitX, centerZUp.x + limitX);
    this.integrate('y', dt, target.y, centerZUp.y - limitY, centerZUp.y + limitY);
    this.integrate('z', dt, target.z, 0.35, 30);
    return this.pose(fovDeg);
  }

  private integrate(axis: keyof Vec3Tuple, dt: number, desired: number, min: number, max: number): void {
    if (dt > 0 && Math.abs(this.velocity[axis]) < 1e-4 && Math.abs(desired) < 1e-4) {
      this.velocity[axis] = 0;
    }
    const origin = this.position[axis];
    const delta = this.velocity[axis] * dt;
    const next = moveAxis(origin, delta, min, max);
    this.position[axis] = next;
    if (Math.abs(next - origin) < 1e-9 && Math.abs(delta) > 1e-6) this.velocity[axis] = 0;
  }

  pose(fovDeg?: number): RenderCameraPose {
    const forward = directionFromYawPitch(this.yaw, this.pitch);
    return {
      position: { ...this.position },
      target: addVec3(this.position, scaleVec3(forward, 10)),
      up: vec3(0, 0, 1),
      fovDeg: fovDeg ?? this.fov,
      nearM: 0.05,
      farM: 220,
    };
  }
}

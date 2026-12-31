import type { DirectControlInput, RenderCameraPose, Vec3Tuple } from '@/contracts';
import { clamp, directionFromYawPitch, lerpVec3, scaleVec3, subVec3, vec3, wrapAngleRad } from '../math3d';
import type { PhysicsRobotState, RobotManifest } from '../types';
import { smoothZoom } from './motion';

const ANCHOR_DAMPING_RATE = 26;
const TELEPORT_SNAP_M = 1.5;

type Mount = RobotManifest['mounts']['tpv'];

export class ThirdPersonCamera {
  private distance: number | null = null;
  private smoothedDistance: number | null = null;
  private anchor: Vec3Tuple | null = null;
  private anchorRobotId: number | null = null;
  private orbitRobotId: number | null = null;
  private orbitYaw: number | null = null;
  private orbitPitch = -0.28;

  get distanceM(): number | null { return this.distance; }

  reset(): void {
    this.releaseAnchor();
    this.orbitRobotId = null;
    this.resetOrbit();
  }

  releaseAnchor(): void {
    this.anchor = null;
    this.anchorRobotId = null;
  }

  resetOrbit(robotYawRad?: number): void {
    this.distance = null;
    this.smoothedDistance = null;
    this.orbitPitch = -0.28;
    this.orbitYaw = robotYawRad !== undefined && Number.isFinite(robotYawRad) ? wrapAngleRad(robotYawRad) : null;
  }

  snapZoom(): void {
    this.smoothedDistance = this.distance;
  }

  applyWheelZoom(notches: number): void {
    this.distance = clamp((this.distance ?? 1.7) - notches * 0.35, 1.05, 8.5);
  }

  update(
    dt: number, input: DirectControlInput, robot: PhysicsRobotState, mount: Mount,
    isSpectator: boolean, fovDeg?: number,
  ): RenderCameraPose {
    this.distance ??= mount.distanceM;
    const max = isSpectator ? 12 : 5.5;
    this.smoothedDistance = smoothZoom(this.smoothedDistance, clamp(this.distance, 1.05, max), dt);
    const distance = clamp(this.smoothedDistance, 1.05, max);
    const anchor = this.follow(robot, isSpectator, dt);
    const view = isSpectator
      ? this.orbit(input, robot, anchor, mount, distance)
      : this.chase(robot, anchor, mount, distance);
    return { ...view, up: vec3(0, 0, 1), fovDeg: fovDeg ?? mount.fovDeg, nearM: 0.05, farM: 160 };
  }

  /** Only smooth remote spectator updates. Driving tracks the mesh even on repeated samples. */
  private follow(robot: PhysicsRobotState, isSpectator: boolean, dt: number): Vec3Tuple {
    const { position, robotId } = robot;
    const prev = this.anchor;
    if (
      !isSpectator || !prev || this.anchorRobotId !== robotId || dt <= 0 ||
      Math.hypot(position.x - prev.x, position.y - prev.y, position.z - prev.z) > TELEPORT_SNAP_M
    ) {
      this.anchor = { ...position };
      this.anchorRobotId = robotId;
    } else {
      this.anchor = lerpVec3(prev, position, 1 - Math.exp(-ANCHOR_DAMPING_RATE * dt));
    }
    return this.anchor;
  }

  private orbit(input: DirectControlInput, robot: PhysicsRobotState, anchor: Vec3Tuple, mount: Mount, distance: number) {
    if (this.orbitYaw === null || this.orbitRobotId !== robot.robotId) {
      this.orbitYaw = wrapAngleRad(robot.gimbalWorldYawRad);
      this.orbitPitch = -0.28;
      this.orbitRobotId = robot.robotId;
    }
    if (Math.abs(input.gimbalYawDeltaRad) > 1e-6 || Math.abs(input.gimbalPitchDeltaRad) > 1e-6) {
      this.orbitYaw = wrapAngleRad(this.orbitYaw - input.gimbalYawDeltaRad);
      this.orbitPitch = clamp(this.orbitPitch + input.gimbalPitchDeltaRad, -1.35, 0.35);
    }
    const direction = directionFromYawPitch(this.orbitYaw, this.orbitPitch);
    const target = vec3(anchor.x, anchor.y, anchor.z + mount.lookAheadHeightM);
    const position = subVec3(target, scaleVec3(direction, distance));
    if (position.z < 0.35) position.z = 0.35;
    return { position, target };
  }

  private chase(robot: PhysicsRobotState, anchor: Vec3Tuple, mount: Mount, distance: number) {
    const { gimbalWorldYawRad: yaw, gimbalPitchRad: pitch } = robot;
    const look = directionFromYawPitch(yaw, pitch);
    const behind = directionFromYawPitch(yaw, clamp(pitch * 0.45, -0.35, 0.35));
    return {
      position: vec3(
        anchor.x - behind.x * distance,
        anchor.y - behind.y * distance,
        Math.max(0.25, anchor.z + mount.heightOffsetM - behind.z * distance * 0.45),
      ),
      target: vec3(
        anchor.x + look.x * 1.4,
        anchor.y + look.y * 1.4,
        anchor.z + mount.lookAheadHeightM + look.z * 0.8,
      ),
    };
  }
}

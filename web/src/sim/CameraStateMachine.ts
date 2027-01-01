import type {
  ArenaId, CameraMode, DirectControlInput, ExtendedDirectControlInput, RenderCameraPose, Vec3Tuple,
} from '@/contracts';
import type { PhysicsRobotState, RobotManifest } from './types';
import { clamp } from './math3d';
import { getArenaDimensions } from './referee/RuleSet2027';
import { computeMenuOrbitPose } from './camera/cameraPresets';
import { computeRobotMountPosesWorld, type RobotLinkMountsWorld } from './camera/robotMounts';
import { FreeFlyCamera } from './camera/FreeFlyCamera';
import { OverviewCamera } from './camera/OverviewCamera';
import { ThirdPersonCamera } from './camera/ThirdPersonCamera';

export * from './camera/cameraPresets';
export * from './camera/robotMounts';
export * from './camera/SpectatorCameraStateMachine';
export {
  computeNextFreeFlySpeedMps, FREE_FLY_DEFAULT_SPEED_MPS, FREE_FLY_MAX_SPEED_MPS,
  FREE_FLY_MIN_SPEED_MPS, FREE_FLY_SPEED_STEP_MPS,
} from './camera/FreeFlyCamera';

export interface CameraUpdateOptions {
  /** Spectators can orbit around the robot in third-person view. */
  isSpectator?: boolean;
  /** Live pitch pivot in MuJoCo Z-up meters, including suspension and folding. */
  pitchPivotWorldOverride?: Vec3Tuple;
}

/** State shared across 1 FPV, 2 TPV, 3 Broadcast, 4 TopDown, 5 FreeFly and the menu orbit. */
export class CameraStateMachine {
  private arenaId: ArenaId = 'lab_flat';
  private mode: CameraMode = 1;
  private orbitMenuActive = false;
  private orbitMenuTimeSec = 0;
  private attachedRobotId: number | null = null;
  private readonly thirdPerson = new ThirdPersonCamera();
  private readonly broadcast = new OverviewCamera(3);
  private readonly topDown = new OverviewCamera(4);
  private readonly freeFly = new FreeFlyCamera();
  private mainFovDeg?: number;
  private lastMainPose = computeMenuOrbitPose('lab_flat', 0);

  get currentMode(): CameraMode { return this.mode; }
  get isOrbitMenuActive(): boolean { return this.orbitMenuActive; }
  get freeFlySpeedMps(): number { return this.freeFly.speedMps; }
  get currentTpvDistanceM(): number | null { return this.thirdPerson.distanceM; }
  get currentTopDownHeightM(): number { return this.topDown.zoomM; }
  get currentBroadcastDistanceM(): number { return this.broadcast.zoomM; }
  get currentAttachedRobotId(): number | null { return this.attachedRobotId; }

  /** The main lens is independent of the physical industrial camera and the aim solver. */
  setFovDeg(fovDeg?: number): void {
    this.mainFovDeg = fovDeg !== undefined && Number.isFinite(fovDeg) ? clamp(fovDeg, 45, 105) : undefined;
  }

  attachToRobot(robotId: number): void {
    this.attachedRobotId = robotId > 0 ? robotId : null;
  }

  releaseAttachment(): boolean {
    if (this.attachedRobotId === null) return false;
    this.attachedRobotId = null;
    return true;
  }

  resetSpectatorTpvOrbit(robotYawRad?: number): void {
    this.thirdPerson.resetOrbit(robotYawRad);
  }

  setOrbitMenuActive(active: boolean, resetTime = false): void {
    this.orbitMenuActive = active;
    if (active) {
      this.attachedRobotId = null;
      this.thirdPerson.releaseAnchor();
      this.freeFly.stop();
    }
    if (resetTime) this.orbitMenuTimeSec = 0;
  }

  configureArena(arenaId: ArenaId, initialMode: CameraMode = 1): void {
    this.arenaId = arenaId;
    this.mode = initialMode;
    this.attachedRobotId = null;
    const { widthX, depthY } = getArenaDimensions(arenaId);
    const span = Math.max(widthX, depthY);
    this.thirdPerson.reset();
    this.broadcast.configureArena(span);
    this.topDown.configureArena(span);
    this.freeFly.configureArena(widthX, depthY);
    this.lastMainPose = this.broadcast.pose(this.mainFovDeg);
  }

  setMode(nextMode: CameraMode): void {
    if (nextMode === 3 || nextMode === 4) {
      const overview = nextMode === 3 ? this.broadcast : this.topDown;
      overview.reset();
      this.lastMainPose = overview.pose(this.mainFovDeg);
    }
    if (nextMode === this.mode && !this.orbitMenuActive) {
      // Repeating 2 resets the orbit. Repeating 5 brakes without changing the pose.
      if (nextMode === 2) this.thirdPerson.resetOrbit();
      if (nextMode === 5) this.freeFly.stop();
      return;
    }
    this.thirdPerson.releaseAnchor();
    this.thirdPerson.snapZoom();
    this.freeFly.stop();
    if (nextMode >= 3) this.attachedRobotId = null;
    if (nextMode === 5 && !this.orbitMenuActive) this.freeFly.inherit(this.lastMainPose);
    this.orbitMenuActive = false;
    this.mode = nextMode;
  }

  focusFreeCamera(eyePosZUp: Vec3Tuple, targetPosZUp: Vec3Tuple, fovDeg = 68): RenderCameraPose {
    this.orbitMenuActive = false;
    this.attachedRobotId = null;
    this.thirdPerson.releaseAnchor();
    this.mode = 5;
    this.freeFly.focus(eyePosZUp, targetPosZUp, fovDeg);
    this.lastMainPose = this.freeFly.pose(this.mainFovDeg);
    return this.lastMainPose;
  }

  applyWheelZoom(deltaNotches: number): void {
    if (!Number.isFinite(deltaNotches) || Math.abs(deltaNotches) < 1e-4) return;
    switch (this.mode) {
      case 2: this.thirdPerson.applyWheelZoom(deltaNotches); break;
      case 3: this.broadcast.applyWheelZoom(deltaNotches); break;
      case 4: this.topDown.applyWheelZoom(deltaNotches); break;
      case 5: this.freeFly.changeSpeed(deltaNotches); break;
    }
  }

  update(
    dtSec: number,
    input: DirectControlInput,
    robot: PhysicsRobotState | null,
    manifest: RobotManifest | null,
    options: CameraUpdateOptions = {},
  ): { mainCamera: RenderCameraPose; industrialCamera?: RenderCameraPose; mounts?: RobotLinkMountsWorld } {
    const dt = clamp(dtSec, 0, 0.1);
    const mounts = robot && manifest
      ? computeRobotMountPosesWorld(robot, manifest, options.pitchPivotWorldOverride)
      : undefined;
    if (this.orbitMenuActive) {
      this.orbitMenuTimeSec += dt;
      this.lastMainPose = computeMenuOrbitPose(this.arenaId, this.orbitMenuTimeSec, { fovDeg: this.mainFovDeg });
    } else {
      if (input.cameraMode !== this.mode) this.setMode(input.cameraMode);
      const { wheelDelta }: ExtendedDirectControlInput = input;
      if (wheelDelta && Math.abs(wheelDelta) > 1e-4) this.applyWheelZoom(wheelDelta);
      this.lastMainPose = this.updateMain(dt, input, robot, manifest, !!options.isSpectator, mounts?.fpvCamera);
    }
    return { mainCamera: this.lastMainPose, industrialCamera: mounts?.industrialCamera, mounts };
  }

  private updateMain(
    dt: number, input: DirectControlInput, robot: PhysicsRobotState | null, manifest: RobotManifest | null,
    isSpectator: boolean, fpv?: RenderCameraPose,
  ): RenderCameraPose {
    const fov = this.mainFovDeg;
    switch (this.mode) {
      case 1:
        if (!fpv) return this.broadcast.pose(fov);
        return fov === undefined || fov === fpv.fovDeg ? fpv : { ...fpv, fovDeg: fov };
      case 2:
        if (robot && manifest) return this.thirdPerson.update(dt, input, robot, manifest.mounts.tpv, isSpectator, fov);
        this.thirdPerson.releaseAnchor();
        return this.broadcast.pose(fov);
      case 3: return this.broadcast.update(dt, input, this.arenaId, fov);
      case 4: return this.topDown.update(dt, input, this.arenaId, fov);
      case 5: return this.freeFly.update(dt, input, this.arenaId, fov);
    }
  }
}

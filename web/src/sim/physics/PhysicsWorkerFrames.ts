import type { DirectControlInput, ExtendedDirectControlInput, RenderPropState } from '@/contracts';
import type { RobotParameters } from '../types';
import type { ArenaBallisticsCollider } from './ArenaBallisticsCollider';
import type { KinematicFallbackWorld, RemoteRobotMotionTarget } from './KinematicFallbackWorld';
import type { WorkerObstaclePush, WorkerStateResponse, WorkerStepRequest } from './mujocoWorkerTypes';
import type { DrivePower } from './physicsEnergy';

export interface DirectDriveFrame {
  world: KinematicFallbackWorld;
  localRobotId: number;
  localDtSec: number;
  worldDtSec: number;
  input: DirectControlInput;
  drive: Readonly<DrivePower>;
  tripEnabled: boolean;
  remoteMotion?: readonly RemoteRobotMotionTarget[];
  authoritativeRemoteIds: ReadonlySet<number>;
  parameters: RobotParameters;
}

/** Main-thread state for one outstanding WASM step and input edges received while it runs. */
export class PhysicsWorkerFrames {
  private busy = false;
  private discardInFlightState = false;
  private pendingDtSec = 0;
  private readonly pendingActionTriggers = new Set<string>();
  private pendingDeath = false;
  private pendingOverpowerTripped = false;
  private pendingPushedObstacles: WorkerObstaclePush[] = [];
  private latestState: WorkerStateResponse | null = null;
  private stepDurationMs = 0;

  constructor(
    private readonly postStep: (message: WorkerStepRequest) => void,
    private readonly onUnfoldBlocked?: () => void,
  ) {}

  get latest(): WorkerStateResponse | null {
    return this.latestState;
  }

  get lastStepMs(): number {
    return this.stepDurationMs;
  }

  private clearInput(): void {
    this.pendingDtSec = 0;
    this.pendingActionTriggers.clear();
    this.pendingDeath = false;
    this.pendingOverpowerTripped = false;
  }

  clearSeat(): void {
    this.clearInput();
    this.pendingPushedObstacles = [];
    this.latestState = null;
  }

  handoff(): void {
    this.clearSeat();
    this.discardInFlightState = this.busy;
  }

  resetScene(): void {
    this.clearSeat();
    this.sceneLoaded();
  }

  sceneLoaded(): void {
    this.busy = false;
    this.discardInFlightState = false;
  }

  fail(): void {
    this.busy = false;
  }

  resetPose(kind: 'upright' | 'spawn', post: () => void): void {
    // Uprighting preserves accumulated input. A spawn starts with a new control frame.
    if (kind === 'spawn') this.clearInput();
    this.pendingPushedObstacles = [];
    this.discardInFlightState = this.busy;
    post();
    this.latestState = null;
  }

  receive(msg: WorkerStateResponse, externalDrive: boolean, collider: ArenaBallisticsCollider | null): void {
    this.busy = false;
    this.stepDurationMs = msg.stepDurationMs;
    if (this.discardInFlightState || externalDrive) {
      this.discardInFlightState = false;
      return;
    }
    if (msg.dynamicPropTransforms) collider?.updateDynamicPropTransforms(msg.dynamicPropTransforms);
    if (msg.unfoldBlocked && !this.latestState?.unfoldBlocked) this.onUnfoldBlocked?.();
    this.latestState = msg;
    if (msg.overpowerTripped) this.pendingOverpowerTripped = true;
    if (msg.pushedObstacles?.length) this.pendingPushedObstacles = msg.pushedObstacles;
  }

  step(frame: DirectDriveFrame, props: RenderPropState | undefined): boolean {
    const { world, localRobotId, worldDtSec, input, drive, tripEnabled, remoteMotion, authoritativeRemoteIds } = frame;
    // 1. Apply latest authoritative WASM pose/velocities/joints cleanly
    if (this.latestState) {
      const ws = this.latestState;
      if (
        Number.isFinite(ws.position.x) &&
        Number.isFinite(ws.position.y) &&
        Number.isFinite(ws.position.z) &&
        ws.position.z > -1.0 &&
        ws.position.z < 15.0
      ) {
        world.setRobotPoseDirect(
          localRobotId,
          ws.position,
          ws.orientation,
          ws.joints,
          ws.linearVelocity,
          ws.angularVelocity,
          {
            isGrounded: ws.isGrounded,
            isFolded: ws.isFolded,
            legHeightM: ws.legHeightM,
          },
        );
      }
    }

    // 2. Apply any contact pushes from WASM onto locally simulated standing robots before stepping them
    if (this.pendingPushedObstacles.length > 0) {
      const pushes = this.pendingPushedObstacles;
      this.pendingPushedObstacles = [];
      world.applyObstaclePushes(pushes, worldDtSec, authoritativeRemoteIds);
    }

    // 3. Update local gimbal aim & stance ONLY (localDtSec=0 skips fake fallback energy!)
    world.applyLocalGimbalOnly(
      localRobotId,
      0,
      input,
      drive.limitEnabled,
      tripEnabled,
    );
    const localOverpowerTripped = this.pendingOverpowerTripped;
    this.pendingOverpowerTripped = false;

    // 4. Step ONLY remote/idle robots in KinematicFallbackWorld at 1.0x world clock
    world.stepRemoteRobotsOnly(localRobotId, worldDtSec, remoteMotion);
    this.dispatch(frame, props);
    return localOverpowerTripped;
  }

  private dispatch(frame: DirectDriveFrame, props: RenderPropState | undefined): void {
    const { world, localRobotId, localDtSec, input, drive, tripEnabled, authoritativeRemoteIds, parameters } = frame;
    const ext = input as ExtendedDirectControlInput;
    // 5. Dispatch next authoritative MuJoCo WASM step with real ChassisEnergy2027 power policy
    //    and live collidable obstacle descriptors for all other alive/on-field robots.
    // Accumulate dt and edge-triggered actions whenever the worker is busy so high-Hz
    // displays never drop actions or lose physics time.
    const isDrivingMode = input.cameraMode === 1 || input.cameraMode === 2;
    if (localDtSec > 0) {
      this.pendingDtSec = Math.min(0.05, this.pendingDtSec + localDtSec);
    }
    if (isDrivingMode && ext.robotActionTriggers?.length) {
      for (const id of ext.robotActionTriggers) this.pendingActionTriggers.add(id);
    }

    // Preserve the death even if a buyback arrives before the worker replies.
    this.pendingDeath ||= drive.refereeDead;
    if (this.busy || this.pendingDtSec <= 0) return;
    const localState = world.getRobotState(localRobotId);
    if (!localState) return;

    const dispatchDtSec = this.pendingDtSec;
    const dispatchTriggers = this.pendingActionTriggers.size > 0
      ? Array.from(this.pendingActionTriggers)
      : undefined;
    this.pendingDtSec = 0;
    this.pendingActionTriggers.clear();
    const workerCutSeconds = this.latestState?.chassisCutSeconds ?? 0;
    const drivePowered = drive.drivePowered && drive.externalCutSeconds <= 0;
    const driveCutActive = !drivePowered || workerCutSeconds > 0;
    const remoteObstacles = world.getAllActiveObstacles(
      localRobotId,
      authoritativeRemoteIds,
    );
    const stepMsg: WorkerStepRequest = {
      type: 'step',
      dtSec: dispatchDtSec,
      moveForward: isDrivingMode ? input.moveForward : 0,
      moveRight: isDrivingMode ? input.moveRight : 0,
      spinTop: isDrivingMode ? input.spinTop : false,
      spinDirection: isDrivingMode ? ext.spinDirection : 0,
      ...(isDrivingMode && ext.robotActions ? { robotActions: { ...ext.robotActions } } : {}),
      ...(isDrivingMode && dispatchTriggers ? { robotActionTriggers: dispatchTriggers } : {}),
      gimbalWorldYawRad: localState.gimbalWorldYawRad,
      gimbalPitchRad: localState.gimbalPitchRad,
      driveCutActive,
      jumpHeightM: parameters.jumpHeightM,
      wheelFriction: parameters.wheelFriction,
      maxSpeedMps: parameters.directControlMoveSpeedMps,
      spinRateRadS: parameters.directControlSpinRateRadS,
      moveAccelMps2: parameters.directControlMoveAccelMps2,
      spinAccelRadS2: parameters.directControlSpinAccelRadS2,
      powerLimitEnabled: drive.limitEnabled,
      powerLimitW: drive.limitW,
      superCapEnabled: parameters.superCapEnabled,
      powerTripEnabled: tripEnabled && drive.limitEnabled,
      drivePowered,
      gimbalPowered: drive.gimbalPowered,
      refereeDead: this.pendingDeath,
      props,
      remoteObstacles,
    };
    this.pendingDeath = false;
    this.busy = true;
    this.postStep(stepMsg);
  }
}

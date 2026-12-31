import type { ArenaId, DirectControlInput, ExtendedDirectControlInput, QuatTuple, Vec3Tuple } from '@/contracts';
import { DEFAULT_ROBOT_PARAMETERS, type PhysicsRobotState, type RobotManifest, type RobotParameters } from '../types';
import { clamp, DEG_TO_RAD, quatFromAxisAngle, vec3, wrapAngleRad, yawFromQuat } from '../math3d';
import type { PowerControlPolicy } from '../referee/ChassisEnergy2027';
import type { WorkerObstaclePush, WorkerRobotObstacle } from './mujocoWorkerTypes';
import { sampleArenaFloorZ, type RobotSpawnPose } from './kinematicArena';
import {
  createRobotBody,
  hasFiveBarLegs,
  replaceRobotManifest,
  resetChildJoints,
  toPublicState,
  updateGimbalJoints,
  type InternalRobotBody,
} from './kinematicRobot';
import {
  applyObstaclePushes,
  clampToArenaBounds,
  resolveRobotToRobotCollisions,
  robotObstacle,
} from './kinematicCollisions';
import { stepLocalRobot } from './kinematicDrive';

export { getDefaultSpawnPose, sampleArenaFloorZ, type RobotSpawnPose } from './kinematicArena';

export interface RemoteRobotMotionTarget {
  robotId: number;
  profileId?: string;
  position?: Vec3Tuple;
  orientation?: QuatTuple;
  linearVelocity?: Vec3Tuple;
  angularVelocity?: Vec3Tuple;
  gimbalWorldYawRad?: number;
  gimbalPitchRad?: number;
  joints?: Record<string, number>;
}

/**
 * Pure data-driven Kinematic/Dynamics Fallback World in MuJoCo right-handed Z-up meters.
 * Reads all parameters exclusively from `RobotManifest` (`robot.json`) — zero hardcoded vehicle IDs.
 */
export class KinematicFallbackWorld {
  private arenaId: ArenaId = 'lab_flat';
  private readonly bodies = new Map<number, InternalRobotBody>();
  private collidableRobotIds: Set<number> | null = null;
  private parameters: RobotParameters = { ...DEFAULT_ROBOT_PARAMETERS };

  setArena(arenaId: ArenaId): void {
    this.arenaId = arenaId;
    this.bodies.clear();
    this.collidableRobotIds = null;
  }

  getArenaId(): ArenaId {
    return this.arenaId;
  }

  setRobotParameters(params: Partial<RobotParameters>): void {
    this.parameters = { ...this.parameters, ...params };
  }

  spawnRobot(robotId: number, manifest: RobotManifest, customSpawn?: RobotSpawnPose): void {
    const collidable = this.collidableRobotIds?.has(robotId) ?? true;
    this.bodies.set(robotId, createRobotBody(this.arenaId, robotId, manifest, customSpawn, collidable));
  }

  hasRobot(robotId: number): boolean {
    return this.bodies.has(robotId);
  }

  removeRobot(robotId: number): void {
    this.bodies.delete(robotId);
  }

  setRobotCollidable(robotId: number, collidable: boolean): void {
    const b = this.bodies.get(robotId);
    if (b) b.collidable = collidable;
  }

  /**
   * Synchronizes the exact set of alive/on-field collidable robot IDs (e.g. from RefereeEngine2027).
   * Pass `null` to restore default-all-collidable behavior for standalone kinematic tests.
   */
  setCollidableRobotIds(ids: ReadonlySet<number> | null): void {
    this.collidableRobotIds = ids ? new Set(ids) : null;
    for (const b of this.bodies.values()) {
      b.collidable = this.collidableRobotIds ? this.collidableRobotIds.has(b.robotId) : true;
    }
  }

  /** Computes manifest-driven cylinder collider bounds in MuJoCo right-handed Z-up meters. */
  getRobotObstacleDescriptor(robotId: number, pushable = false): WorkerRobotObstacle | null {
    const b = this.bodies.get(robotId);
    if (!b || !b.collidable) return null;
    return robotObstacle(b, pushable);
  }

  /** Collects active collidable obstacle descriptors for all other robots on the field. */
  getAllActiveObstacles(
    excludeRobotId: number,
    authoritativeRemoteIds?: ReadonlySet<number>,
  ): WorkerRobotObstacle[] {
    const out: WorkerRobotObstacle[] = [];
    for (const b of this.bodies.values()) {
      if (b.robotId === excludeRobotId || !b.collidable) continue;
      out.push(robotObstacle(b, !(authoritativeRemoteIds?.has(b.robotId) ?? false)));
    }
    return out;
  }

  /**
   * Applies physical contact push impulses reported by MuJoCo WASM onto non-authoritative
   * standing robots so driving into an idle/forced robot pushes it smoothly across the floor.
   */
  applyObstaclePushes(
    pushes: readonly WorkerObstaclePush[],
    dtSec: number,
    authoritativeRemoteIds?: ReadonlySet<number>,
  ): void {
    applyObstaclePushes(this.arenaId, this.bodies, pushes, dtSec, authoritativeRemoteIds);
  }

  /**
   * Hot-swaps a robot body's manifest in place WITHOUT resetting its world position or orientation.
   * Clears stale joints/wheel angles and seeds the new manifest's standing joints cleanly.
   */
  setRobotManifest(robotId: number, manifest: RobotManifest): void {
    const body = this.bodies.get(robotId);
    if (!body) return;
    replaceRobotManifest(body, manifest);
  }

  setChassisPowerLimit(
    robotId: number,
    limitW: number,
    cutSeconds = 0,
    drivePowered?: boolean,
    gimbalPowered?: boolean,
    refereeDead?: boolean,
  ): void {
    const b = this.bodies.get(robotId);
    if (!b) return;
    b.chassisPowerLimitW = Math.max(10, limitW);
    b.externalCutSeconds = Math.max(0, cutSeconds);
    if (drivePowered !== undefined) b.drivePowered = drivePowered;
    if (gimbalPowered !== undefined) b.gimbalPowered = gimbalPowered;
    if (refereeDead !== undefined) b.energy.setRobotDead(refereeDead);
  }

  uprightRobot(robotId: number): void {
    const b = this.bodies.get(robotId);
    if (!b) return;
    const floorZ = sampleArenaFloorZ(this.arenaId, b.position.x, b.position.y);
    const hasLegs = hasFiveBarLegs(b.manifest);
    const baseHeight = hasLegs
      ? (b.manifest.kinematics.lowLengthM ?? 0.14) + b.manifest.standingPose.wheelRadiusM
      : b.manifest.standingPose.baseHeightM;
    b.rollRad = 0;
    b.pitchRad = 0;
    b.position.z = Math.max(b.position.z, floorZ + baseHeight + 0.04);
    b.linearVelocity.z = Math.max(0, b.linearVelocity.z);
    b.orientation = quatFromAxisAngle(vec3(0, 0, 1), b.yawRad);
    resetChildJoints(b);
  }

  setRobotPoseDirect(
    robotId: number,
    position: Vec3Tuple,
    orientation: QuatTuple,
    joints?: Record<string, number>,
    linearVelocity?: Vec3Tuple,
    angularVelocity?: Vec3Tuple,
    extras?: {
      resetJoints?: boolean;
      isGrounded?: boolean;
      isFolded?: boolean;
      legHeightM?: number;
    },
  ): void {
    const b = this.bodies.get(robotId);
    if (!b) return;
    b.position = { ...position };
    b.orientation = { ...orientation };
    b.yawRad = wrapAngleRad(yawFromQuat(orientation));
    const q = orientation;
    b.rollRad = Math.atan2(2 * (q.w * q.x + q.y * q.z), 1 - 2 * (q.x * q.x + q.y * q.y));
    b.pitchRad = Math.asin(clamp(2 * (q.w * q.y - q.z * q.x), -1, 1));
    if (linearVelocity) {
      b.linearVelocity = { ...linearVelocity };
      b.collisionPushDampingActive = false;
    }
    if (angularVelocity) b.angularVelocity = { ...angularVelocity };
    if (extras?.resetJoints) {
      resetChildJoints(b);
    }
    if (joints) {
      for (const [k, v] of Object.entries(joints)) {
        b.joints[k] = v;
      }
      const fold = b.manifest.kinematics.fold;
      if (fold) {
        b.foldSmallYawRad = joints[fold.smallYawJoint] ?? b.foldSmallYawRad;
        b.foldPitchRad = joints[fold.pitchJoint] ?? b.foldPitchRad;
      }
    }
    if (extras?.isGrounded !== undefined) b.isGrounded = extras.isGrounded;
    if (extras?.isFolded !== undefined) b.isFolded = extras.isFolded;
    if (extras?.legHeightM !== undefined) b.legHeightM = extras.legHeightM;
  }

  setGimbalAngles(robotId: number, worldYawRad: number, pitchRad: number): void {
    const b = this.bodies.get(robotId);
    if (!b) return;
    const minPitch = (b.manifest.joints.gimbalPitch.minDeg ?? -30) * DEG_TO_RAD;
    const maxPitch = (b.manifest.joints.gimbalPitch.maxDeg ?? 30) * DEG_TO_RAD;
    if (Number.isFinite(worldYawRad)) {
      b.gimbalWorldYawRad = wrapAngleRad(worldYawRad);
    }
    if (Number.isFinite(pitchRad)) {
      b.gimbalPitchRad = clamp(pitchRad, minPitch, maxPitch);
    }
    updateGimbalJoints(b, 0, b.wantFold);
  }

  /**
   * Updates ONLY gimbal aim angles & chassis energy telemetry for the local robot
   * when MuJoCo WASM is authoritative for rigid-body motion (NO dual-stepping!).
   */
  applyLocalGimbalOnly(
    robotId: number,
    localDtSec: number,
    input: DirectControlInput,
    powerLimitEnabled: boolean,
    tripEnabled: boolean,
  ): { localOverpowerTripped: boolean } {
    const b = this.bodies.get(robotId);
    if (!b) return { localOverpowerTripped: false };

    const ext = input as ExtendedDirectControlInput;
    const isDrivingMode = input.cameraMode === 1 || input.cameraMode === 2;
    if (isDrivingMode) {
      if (b.gimbalPowered) {
        const yawDelta = Number.isFinite(input.gimbalYawDeltaRad) ? input.gimbalYawDeltaRad : 0;
        const pitchDelta = Number.isFinite(input.gimbalPitchDeltaRad) ? input.gimbalPitchDeltaRad : 0;
        const baseYaw = Number.isFinite(b.gimbalWorldYawRad) ? b.gimbalWorldYawRad : b.yawRad;
        const basePitch = Number.isFinite(b.gimbalPitchRad) ? b.gimbalPitchRad : 0;
        b.gimbalWorldYawRad = wrapAngleRad(baseYaw - yawDelta);
        const minPitch = (b.manifest.joints.gimbalPitch.minDeg ?? -30) * DEG_TO_RAD;
        const maxPitch = (b.manifest.joints.gimbalPitch.maxDeg ?? 30) * DEG_TO_RAD;
        b.gimbalPitchRad = clamp(basePitch + pitchDelta, minPitch, maxPitch);
        if (ext.wantFold !== undefined) b.wantFold = ext.wantFold;
        else if (b.manifest.kinematics.fold) b.wantFold = input.crouchOrFold;
        // Apply aim immediately to free gimbals. A folding linkage uses the solved pose.
        updateGimbalJoints(b, 0, b.wantFold);
      }
      if (ext.legStance) b.legStance = ext.legStance;
    }

    if (localDtSec > 0) {
      const speed = Math.hypot(b.linearVelocity.x, b.linearVelocity.y);
      const driveCutActive = !b.drivePowered || b.externalCutSeconds > 0 || b.energy.snapshot.cutSeconds > 0;
      const reqW =
        (isDrivingMode ? Math.hypot(input.moveForward, input.moveRight) * b.manifest.directDrive.maxSpeedMps * 14 : 0) +
        Math.abs(b.angularVelocity.z) * 4.0;
      const policy: PowerControlPolicy = {
        enabled: powerLimitEnabled && !this.parameters.chassisUnlimitedPower,
        drivePowered: !driveCutActive,
        superCapEnabled: this.parameters.superCapEnabled,
        tripEnabled,
        maxPowerW: b.chassisPowerLimitW,
      };
      b.energy.stepDirect(reqW, policy, localDtSec, speed * speed * 2.2, 5.0);
      return { localOverpowerTripped: b.energy.snapshot.trippedNow };
    }
    return { localOverpowerTripped: false };
  }

  /**
   * Steps ONLY remote/non-local robots at authoritative 1.0x `worldDtSec`.
   */
  stepRemoteRobotsOnly(
    localRobotId: number,
    worldDtSec: number,
    remoteMotion?: readonly RemoteRobotMotionTarget[],
  ): void {
    if (worldDtSec <= 0) return;
    const targetMap = new Map<number, RemoteRobotMotionTarget>();
    if (remoteMotion) {
      for (const r of remoteMotion) targetMap.set(r.robotId, r);
    }

    for (const body of this.bodies.values()) {
      if (body.robotId === localRobotId) continue;
      const remoteTarget = targetMap.get(body.robotId);
      if (remoteTarget) {
        if (remoteTarget.position) body.position = { ...remoteTarget.position };
        if (remoteTarget.orientation) {
          body.orientation = { ...remoteTarget.orientation };
          body.yawRad = wrapAngleRad(yawFromQuat(remoteTarget.orientation));
        }
        if (remoteTarget.linearVelocity) body.linearVelocity = { ...remoteTarget.linearVelocity };
        if (remoteTarget.angularVelocity) {
          body.angularVelocity = { ...remoteTarget.angularVelocity };
        }
        if (remoteTarget.gimbalWorldYawRad !== undefined) {
          body.gimbalWorldYawRad = remoteTarget.gimbalWorldYawRad;
        }
        if (remoteTarget.gimbalPitchRad !== undefined) {
          body.gimbalPitchRad = remoteTarget.gimbalPitchRad;
        }
        if (remoteTarget.joints && Object.keys(remoteTarget.joints).length > 0) {
          body.joints = { ...remoteTarget.joints };
        }
      } else {
        body.position.x += body.linearVelocity.x * worldDtSec;
        body.position.y += body.linearVelocity.y * worldDtSec;
        body.yawRad = wrapAngleRad(body.yawRad + body.angularVelocity.z * worldDtSec);
        body.orientation = quatFromAxisAngle(vec3(0, 0, 1), body.yawRad);
        if (body.collisionPushDampingActive) {
          const speed = Math.hypot(body.linearVelocity.x, body.linearVelocity.y);
          const decel = Math.max(8.0, body.manifest.directDrive.stopDecelMps2 || 18.0);
          const nextSpeed = Math.max(0, speed - decel * worldDtSec);
          if (nextSpeed <= 0.01 || speed <= 1e-6) {
            body.linearVelocity.x = 0;
            body.linearVelocity.y = 0;
            body.collisionPushDampingActive = false;
          } else {
            const s = nextSpeed / speed;
            body.linearVelocity.x *= s;
            body.linearVelocity.y *= s;
          }
        }
        clampToArenaBounds(this.arenaId, body);
        updateGimbalJoints(body, worldDtSec, false);
      }
    }

    if (this.bodies.size > 1) {
      const authoritativeIds = new Set<number>(targetMap.keys());
      resolveRobotToRobotCollisions(this.arenaId, this.bodies, localRobotId, authoritativeIds, true);
    }
  }

  /**
   * Steps ONLY the local controlled robot using `localDtSec`, while stepping all remote robots
   * using `worldDtSec` (enforcing slow-host local-only slowdown isolation).
   */
  step(
    localRobotId: number,
    localDtSec: number,
    worldDtSec: number,
    input: DirectControlInput,
    powerLimitEnabled: boolean,
    tripEnabled: boolean,
    remoteMotion?: readonly RemoteRobotMotionTarget[],
  ): { localOverpowerTripped: boolean } {
    let localOverpowerTripped = false;

    const localBody = this.bodies.get(localRobotId);
    if (localBody && localDtSec > 0) {
      localOverpowerTripped = stepLocalRobot(
        this.arenaId,
        this.parameters,
        localBody,
        localDtSec,
        input,
        powerLimitEnabled,
        tripEnabled,
      );
    }

    this.stepRemoteRobotsOnly(localRobotId, worldDtSec, remoteMotion);

    if ((localDtSec > 0 || worldDtSec > 0) && this.bodies.size > 1) {
      const authoritativeIds = new Set<number>();
      if (remoteMotion) {
        for (const r of remoteMotion) authoritativeIds.add(r.robotId);
      }
      resolveRobotToRobotCollisions(this.arenaId, this.bodies, localRobotId, authoritativeIds, false);
    }

    return { localOverpowerTripped };
  }

  getRobotState(robotId: number): PhysicsRobotState | null {
    const b = this.bodies.get(robotId);
    if (!b) return null;
    return toPublicState(b);
  }

  getAllRobotStates(): PhysicsRobotState[] {
    return Array.from(this.bodies.values())
      .sort((a, b) => a.robotId - b.robotId)
      .map(toPublicState);
  }
}

import {
  createDefaultMatchFormations,
  get1v1SpawnPose,
  get3v3FormationSlotPose,
  getFormationSlotPose,
  resolveRobotFormationPose,
  type ArenaId,
  type DirectControlInput,
  type ExtendedDirectControlInput,
  type LegStance,
  type QuatTuple,
  type SpinDirection,
  type Vec3Tuple,
} from '@/contracts';
import type { PhysicsRobotState, RobotManifest, RobotParameters } from '../types';
import { DEFAULT_ROBOT_PARAMETERS } from '../types';
import {
  clamp,
  DEG_TO_RAD,
  quatFromAxisAngle,
  vec3,
  wrapAngleRad,
  yawFromQuat,
} from '../math3d';
import {
  getArenaPlayableBounds,
  needsLowProfileTunnel,
} from '../referee/RuleSet2027';
import { ChassisEnergy2027, type PowerControlPolicy } from '../referee/ChassisEnergy2027';
import type { WorkerObstaclePush, WorkerRobotObstacle } from './mujocoWorkerTypes';

export interface RobotSpawnPose {
  position: Vec3Tuple;
  yawRad: number;
  gimbalWorldYawRad?: number;
  gimbalPitchRad?: number;
}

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

interface InternalRobotBody {
  robotId: number;
  team: 'red' | 'blue';
  manifest: RobotManifest;
  position: Vec3Tuple;
  yawRad: number;
  pitchRad: number;
  rollRad: number;
  orientation: QuatTuple;
  linearVelocity: Vec3Tuple;
  angularVelocity: Vec3Tuple;
  gimbalWorldYawRad: number;
  gimbalPitchRad: number;
  joints: Record<string, number>;
  wheelAngles: Record<string, number>;
  wheelOmega: number;
  isGrounded: boolean;
  coyoteTimer: number;
  jumpBufferTimer: number;
  prevJumpPressed: boolean;
  isFolded: boolean;
  wantFold: boolean;
  foldSmallYawRad: number;
  foldPitchRad: number;
  legHeightM: number;
  legStance: LegStance;
  energy: ChassisEnergy2027;
  chassisPowerLimitW: number;
  externalCutSeconds: number;
  drivePowered: boolean;
  gimbalPowered: boolean;
  assignedSpawnPose: RobotSpawnPose;
  collidable: boolean;
  collisionPushDampingActive: boolean;
}

const DEFAULT_FALLBACK_FORMATIONS = createDefaultMatchFormations();

/**
 * Pure data-driven default spawn poses in MuJoCo right-handed Z-up meters derived from
 * `StartingFormation` as the single source of truth:
 * - `rmuc2027_7v7`: Red 2x2 around Base (`10.34, ±0.52` / `11.92, ±1.31`, yaw `PI`) / Blue `(-x, -y)` yaw `0`
 * - `rmul2027_3v3`: Red 1x3 row along long edge (`3.97/4.75/5.53, -1.50`, yaw `+PI/2`) / Blue `(-x, -y)` yaw `-PI/2`
 * - `rmul2027_1v1`: Red `(1.55, -1.55)` yaw `PI` / Blue `(-1.55, +1.55)` yaw `0`
 * - `lab_flat`:     Red 2x2 (`2.0/3.4, ±0.9`, yaw `PI`) / Blue `(-x, -y)` yaw `0`
 */
export function getDefaultSpawnPose(arenaId: ArenaId, robotId: number): RobotSpawnPose {
  const team = robotId < 100 ? 'red' : 'blue';
  const num = robotId % 100;
  const sign = team === 'red' ? 1 : -1;
  const yawRad = team === 'red' ? Math.PI : 0;

  if (arenaId === 'rmul2027_1v1') {
    const pose = get1v1SpawnPose(team);
    return { position: vec3(pose.position.x, pose.position.y, 0), yawRad: pose.yawRad };
  }
  if (arenaId === 'rmuc2027_7v7' && num === 6) {
    return { position: vec3(sign * 12.68, sign * -0.76, 0), yawRad };
  }
  const slotPose = resolveRobotFormationPose(arenaId, robotId, DEFAULT_FALLBACK_FORMATIONS);
  if (slotPose) {
    return {
      position: vec3(slotPose.position.x, slotPose.position.y, 0),
      yawRad: slotPose.yawRad,
    };
  }
  if (arenaId === 'rmul2027_3v3') {
    const center = get3v3FormationSlotPose(team, 'center');
    return { position: vec3(center.position.x, center.position.y, 0), yawRad: center.yawRad };
  }
  const fallbackSlot = getFormationSlotPose(arenaId, team, 'frontLeft');
  return {
    position: vec3(fallbackSlot.position.x, fallbackSlot.position.y, 0),
    yawRad: fallbackSlot.yawRad,
  };
}

/**
 * Approximate Z-up arena floor elevation (meters) including RMUC 7V7 ramps/highlands
 * and 3V3 raised center zones for smooth kinematic fallback traversal.
 */
export function sampleArenaFloorZ(arenaId: ArenaId, x: number, y: number): number {
  if (arenaId === 'rmuc2027_7v7') {
    const ax = Math.abs(x);
    const ay = Math.abs(y);
    if (ax >= 1.38 && ax <= 3.67 && ay <= 2.91) {
      if (ax > 2.6) {
        return clamp(((3.67 - ax) / (3.67 - 2.6)) * 0.35, 0, 0.35);
      }
      return 0.35;
    }
    if (ay >= 5.4 && ay <= 7.5 && ax <= 1.5) {
      return 0.05;
    }
    return 0;
  }
  if (arenaId === 'rmul2027_3v3') {
    const d = Math.max(Math.abs(x), Math.abs(y));
    if (d <= 1.5) return 0.12;
    if (d <= 2.0) return ((2.0 - d) / 0.5) * 0.12;
    return 0;
  }
  return 0;
}

function hasFiveBarLegs(manifest: RobotManifest): boolean {
  return Boolean(
    manifest.transmissions &&
      Object.values(manifest.transmissions).some((t) => t.type === 'symmetric_five_bar'),
  );
}

function buildStandingJoints(manifest: RobotManifest): Record<string, number> {
  const joints: Record<string, number> = {};
  for (const j of manifest.syncJoints) {
    joints[j] = manifest.standingPose.jointAnglesRad?.[j] ?? 0;
  }
  if (manifest.kinematics.fold) {
    const f = manifest.kinematics.fold;
    joints[f.smallYawJoint] = f.yawStandingRad;
    joints[f.pitchJoint] = f.pitchStandingRad;
    joints[f.followerJoint] = -f.pitchStandingRad;
    joints[manifest.joints.gimbalPitch.joint] = -f.pitchStandingRad;
  }
  return joints;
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
    const team: 'red' | 'blue' = robotId < 100 ? 'red' : 'blue';
    const spawn = customSpawn ?? getDefaultSpawnPose(this.arenaId, robotId);
    const floorZ = sampleArenaFloorZ(this.arenaId, spawn.position.x, spawn.position.y);
    const hasLegs = hasFiveBarLegs(manifest);
    const wheelR = manifest.standingPose.wheelRadiusM;
    const defaultLegHeight = hasLegs
      ? (manifest.kinematics.lowLengthM ?? Math.max(0.08, manifest.standingPose.baseHeightM - wheelR))
      : manifest.standingPose.baseHeightM;
    const restBaseHeight = hasLegs ? defaultLegHeight + wheelR : manifest.standingPose.baseHeightM;
    const minBaseZ = floorZ + restBaseHeight;
    const spawnZ =
      Number.isFinite(spawn.position.z) && spawn.position.z > 0
        ? Math.max(spawn.position.z, minBaseZ)
        : minBaseZ;
    const minPitch = (manifest.joints.gimbalPitch.minDeg ?? -30) * DEG_TO_RAD;
    const maxPitch = (manifest.joints.gimbalPitch.maxDeg ?? 30) * DEG_TO_RAD;
    const initGimbalWorldYaw =
      spawn.gimbalWorldYawRad !== undefined && Number.isFinite(spawn.gimbalWorldYawRad)
        ? spawn.gimbalWorldYawRad
        : spawn.yawRad;
    const initGimbalPitch =
      spawn.gimbalPitchRad !== undefined && Number.isFinite(spawn.gimbalPitchRad)
        ? clamp(spawn.gimbalPitchRad, minPitch, maxPitch)
        : 0;

    const initJoints = buildStandingJoints(manifest);
    const wheelAngles: Record<string, number> = {};
    for (const w of manifest.kinematics.wheelJoints) {
      wheelAngles[w] = 0;
    }

    const fold = manifest.kinematics.fold;
    const body: InternalRobotBody = {
      robotId,
      team,
      manifest,
      position: vec3(spawn.position.x, spawn.position.y, spawnZ),
      yawRad: spawn.yawRad,
      pitchRad: 0,
      rollRad: 0,
      orientation: quatFromAxisAngle(vec3(0, 0, 1), spawn.yawRad),
      linearVelocity: vec3(0, 0, 0),
      angularVelocity: vec3(0, 0, 0),
      gimbalWorldYawRad: initGimbalWorldYaw,
      gimbalPitchRad: initGimbalPitch,
      joints: initJoints,
      wheelAngles,
      wheelOmega: 0,
      isGrounded: spawnZ <= minBaseZ + 1e-6,
      coyoteTimer: 0,
      jumpBufferTimer: 0,
      prevJumpPressed: false,
      isFolded: false,
      wantFold: false,
      foldSmallYawRad: fold ? fold.yawStandingRad : 0,
      foldPitchRad: fold ? fold.pitchStandingRad : 0,
      legHeightM: defaultLegHeight,
      legStance: 'low',
      energy: new ChassisEnergy2027(),
      chassisPowerLimitW: manifest.directDrive.powerLimit?.maxPowerW ?? 80,
      externalCutSeconds: 0,
      drivePowered: true,
      gimbalPowered: true,
      assignedSpawnPose: {
        position: vec3(spawn.position.x, spawn.position.y, 0),
        yawRad: spawn.yawRad,
      },
      collidable: this.collidableRobotIds ? this.collidableRobotIds.has(robotId) : true,
      collisionPushDampingActive: false,
    };

    this.updateGimbalJoints(body, 0, false);
    this.applySuspensionAndFoldJoints(body);
    this.bodies.set(robotId, body);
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
    const cyl = this.computeRobotCylinder(b);
    return {
      robotId: b.robotId,
      position: vec3(b.position.x, b.position.y, cyl.centerZ),
      orientation: { ...b.orientation },
      radiusM: cyl.radiusM,
      halfHeightM: cyl.halfHeightM,
      pushable,
    };
  }

  /** Collects active collidable obstacle descriptors for all other robots on the field. */
  getAllActiveObstacles(
    excludeRobotId: number,
    authoritativeRemoteIds?: ReadonlySet<number>,
  ): WorkerRobotObstacle[] {
    const out: WorkerRobotObstacle[] = [];
    for (const b of this.bodies.values()) {
      if (b.robotId === excludeRobotId || !b.collidable) continue;
      const cyl = this.computeRobotCylinder(b);
      out.push({
        robotId: b.robotId,
        position: vec3(b.position.x, b.position.y, cyl.centerZ),
        orientation: { ...b.orientation },
        radiusM: cyl.radiusM,
        halfHeightM: cyl.halfHeightM,
        pushable: !(authoritativeRemoteIds?.has(b.robotId) ?? false),
      });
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
    if (pushes.length === 0) return;
    const safeDt = Number.isFinite(dtSec) && dtSec > 0 ? clamp(dtSec, 0, 0.1) : 0.016;
    const authSet = authoritativeRemoteIds ?? new Set<number>();
    let pushedAny = false;
    for (const p of pushes) {
      const b = this.bodies.get(p.robotId);
      if (!b || !b.collidable || authSet.has(p.robotId)) continue;
      const nLen = Math.hypot(p.normalX, p.normalY);
      if (nLen < 1e-6 || !Number.isFinite(nLen)) continue;
      const nx = p.normalX / nLen;
      const ny = p.normalY / nLen;
      const targetSpeed = clamp(Number.isFinite(p.pushSpeedMps) ? p.pushSpeedMps : 0, 0, 3.5);
      const curAlong = b.linearVelocity.x * nx + b.linearVelocity.y * ny;
      if (targetSpeed > curAlong) {
        const dv = targetSpeed - curAlong;
        b.linearVelocity.x += nx * dv;
        b.linearVelocity.y += ny * dv;
      }
      const penNudge = clamp(Number.isFinite(p.penetrationM) ? p.penetrationM : 0, 0, 0.025);
      if (penNudge > 0.001) {
        b.position.x += nx * penNudge;
        b.position.y += ny * penNudge;
      }
      b.collisionPushDampingActive = true;
      this.clampToArenaBounds(b);
      pushedAny = true;
    }
    if (pushedAny && safeDt > 0) {
      this.resolveRobotToRobotCollisions(0, authSet, false);
    }
  }

  /**
   * Hot-swaps a robot body's manifest in place WITHOUT resetting its world position or orientation.
   * Clears stale joints/wheel angles and seeds the new manifest's standing joints cleanly.
   */
  setRobotManifest(robotId: number, manifest: RobotManifest): void {
    const body = this.bodies.get(robotId);
    if (!body) return;
    body.manifest = manifest;
    body.joints = buildStandingJoints(manifest);
    const wheelAngles: Record<string, number> = {};
    for (const w of manifest.kinematics.wheelJoints) {
      wheelAngles[w] = 0;
    }
    body.wheelAngles = wheelAngles;
    body.wheelOmega = 0;
    body.isFolded = false;
    body.wantFold = false;
    const fold = manifest.kinematics.fold;
    body.foldSmallYawRad = fold ? fold.yawStandingRad : 0;
    body.foldPitchRad = fold ? fold.pitchStandingRad : 0;
    const hasLegs = hasFiveBarLegs(manifest);
    const wheelR = manifest.standingPose.wheelRadiusM;
    body.legHeightM = hasLegs
      ? (manifest.kinematics.lowLengthM ?? Math.max(0.08, manifest.standingPose.baseHeightM - wheelR))
      : manifest.standingPose.baseHeightM;
    body.legStance = 'low';
    this.applySuspensionAndFoldJoints(body);
  }

  setChassisPowerLimit(
    robotId: number,
    limitW: number,
    cutSeconds = 0,
    drivePowered?: boolean,
    gimbalPowered?: boolean,
  ): void {
    const b = this.bodies.get(robotId);
    if (!b) return;
    b.chassisPowerLimitW = Math.max(10, limitW);
    b.externalCutSeconds = Math.max(0, cutSeconds);
    if (drivePowered !== undefined) b.drivePowered = drivePowered;
    if (gimbalPowered !== undefined) b.gimbalPowered = gimbalPowered;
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
    this.resetChildJoints(b);
  }

  setAssignedSpawnPose(robotId: number, spawn: RobotSpawnPose): void {
    const b = this.bodies.get(robotId);
    if (!b) return;
    b.assignedSpawnPose = {
      position: vec3(spawn.position.x, spawn.position.y, 0),
      yawRad: spawn.yawRad,
    };
  }

  returnToSpawn(robotId: number, customSpawn?: RobotSpawnPose): void {
    const b = this.bodies.get(robotId);
    if (!b) return;
    const spawn = customSpawn ?? b.assignedSpawnPose ?? getDefaultSpawnPose(this.arenaId, robotId);
    if (customSpawn) {
      b.assignedSpawnPose = {
        position: vec3(customSpawn.position.x, customSpawn.position.y, 0),
        yawRad: customSpawn.yawRad,
      };
    }
    const floorZ = sampleArenaFloorZ(this.arenaId, spawn.position.x, spawn.position.y);
    const hasLegs = hasFiveBarLegs(b.manifest);
    const baseHeight = hasLegs
      ? (b.manifest.kinematics.lowLengthM ?? 0.14) + b.manifest.standingPose.wheelRadiusM
      : b.manifest.standingPose.baseHeightM;
    b.position = vec3(spawn.position.x, spawn.position.y, floorZ + baseHeight);
    b.yawRad = spawn.yawRad;
    b.rollRad = 0;
    b.pitchRad = 0;
    b.gimbalWorldYawRad = spawn.yawRad;
    b.gimbalPitchRad = 0;
    b.linearVelocity = vec3(0, 0, 0);
    b.angularVelocity = vec3(0, 0, 0);
    b.orientation = quatFromAxisAngle(vec3(0, 0, 1), b.yawRad);
    b.collisionPushDampingActive = false;
    b.isGrounded = true;
    b.coyoteTimer = 0;
    b.jumpBufferTimer = 0;
    this.resetChildJoints(b);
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
      this.resetChildJoints(b);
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
    this.updateGimbalJoints(b, 0, b.wantFold);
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
        this.updateGimbalJoints(b, 0, b.wantFold);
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
        this.clampToArenaBounds(body);
        this.updateGimbalJoints(body, worldDtSec, false);
      }
    }

    if (this.bodies.size > 1) {
      const authoritativeIds = new Set<number>(targetMap.keys());
      this.resolveRobotToRobotCollisions(localRobotId, authoritativeIds, true);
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
      localOverpowerTripped = this.stepLocalRobot(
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
      this.resolveRobotToRobotCollisions(localRobotId, authoritativeIds, false);
    }

    return { localOverpowerTripped };
  }

  getRobotState(robotId: number): PhysicsRobotState | null {
    const b = this.bodies.get(robotId);
    if (!b) return null;
    return this.toPublicState(b);
  }

  getAllRobotStates(): PhysicsRobotState[] {
    return Array.from(this.bodies.values())
      .sort((a, b) => a.robotId - b.robotId)
      .map((b) => this.toPublicState(b));
  }

  private resetChildJoints(b: InternalRobotBody): void {
    const standing = buildStandingJoints(b.manifest);
    for (const [k, v] of Object.entries(standing)) {
      b.joints[k] = v;
    }
    b.wheelOmega = 0;
    for (const w of b.manifest.kinematics.wheelJoints) {
      b.wheelAngles[w] = 0;
      b.joints[w] = 0;
    }
    b.wantFold = false;
    b.isFolded = false;
    const fold = b.manifest.kinematics.fold;
    if (fold) {
      b.foldSmallYawRad = fold.yawStandingRad;
      b.foldPitchRad = fold.pitchStandingRad;
    }
    const hasLegs = hasFiveBarLegs(b.manifest);
    b.legHeightM = hasLegs
      ? (b.manifest.kinematics.lowLengthM ?? 0.14)
      : b.manifest.standingPose.baseHeightM;
    this.applySuspensionAndFoldJoints(b);
  }

  private toPublicState(b: InternalRobotBody): PhysicsRobotState {
    return {
      robotId: b.robotId,
      team: b.team,
      profileId: b.manifest.profileId,
      position: { ...b.position },
      orientation: { ...b.orientation },
      linearVelocity: { ...b.linearVelocity },
      angularVelocity: { ...b.angularVelocity },
      gimbalWorldYawRad: b.gimbalWorldYawRad,
      gimbalPitchRad: b.gimbalPitchRad,
      joints: { ...b.joints },
      isGrounded: b.isGrounded,
      isFolded: b.isFolded,
      legHeightM: b.legHeightM,
      chassisPowerWatts: b.energy.snapshot.powerW,
      superCapEnergyRatio: b.energy.snapshot.capacitorRatio,
      bufferEnergyJ: b.energy.snapshot.bufferJ,
      chassisCutSeconds: Math.max(b.externalCutSeconds, b.energy.snapshot.cutSeconds),
    };
  }

  private stepLocalRobot(
    b: InternalRobotBody,
    dt: number,
    input: DirectControlInput,
    powerLimitEnabled: boolean,
    tripEnabled: boolean,
  ): boolean {
    const ext = input as ExtendedDirectControlInput;
    const cfg = b.manifest.directDrive;
    const kin = b.manifest.kinematics;
    const isDrivingMode = input.cameraMode === 1 || input.cameraMode === 2;

    // 1. Update gimbal world yaw & pitch ONLY in driving camera modes (1=FPV, 2=TPV) when gimbal rail is powered
    if (isDrivingMode && b.gimbalPowered) {
      b.gimbalWorldYawRad = wrapAngleRad(b.gimbalWorldYawRad - input.gimbalYawDeltaRad);
      const minPitch = (b.manifest.joints.gimbalPitch.minDeg ?? -30) * DEG_TO_RAD;
      const maxPitch = (b.manifest.joints.gimbalPitch.maxDeg ?? 30) * DEG_TO_RAD;
      b.gimbalPitchRad = clamp(b.gimbalPitchRad + input.gimbalPitchDeltaRad, minPitch, maxPitch);
    }

    // 2. Check tunnel low-profile clearance & crouch/fold intent
    const inTunnel = needsLowProfileTunnel(this.arenaId, b.position.x, b.position.y, b.position.z);
    if (inTunnel && b.gimbalPowered) b.gimbalPitchRad = 0;

    if (isDrivingMode && b.gimbalPowered) {
      if (ext.wantFold !== undefined) b.wantFold = ext.wantFold;
      else if (kin.fold) b.wantFold = input.crouchOrFold;
    }

    // 3. Wheel-leg adjustable height (Z/X/C latched stance, or crouch fallback)
    const hasLegs = hasFiveBarLegs(b.manifest);
    const wheelR = b.manifest.standingPose.wheelRadiusM;
    const previousFootZ = b.position.z - (hasLegs ? b.legHeightM + wheelR : b.manifest.standingPose.baseHeightM);
    if (hasLegs) {
      const lowH = kin.lowLengthM ?? 0.14;
      const midH = kin.middleLengthM ?? 0.22;
      const highH = kin.highLengthM ?? 0.33;
      if (isDrivingMode && ext.legStance) {
        b.legStance = ext.legStance;
      }
      const targetLegH = inTunnel
        ? lowH
        : b.legStance === 'high'
          ? highH
          : b.legStance === 'low'
            ? lowH
            : midH;
      const rate = 1.18;
      b.legHeightM = clamp(
        b.legHeightM + clamp(targetLegH - b.legHeightM, -rate * dt, rate * dt),
        lowH,
        highH,
      );
    }

    // 4. Chassis drive & signed spin-top kinematics
    const driveCutActive = !b.drivePowered || b.externalCutSeconds > 0 || b.energy.snapshot.cutSeconds > 0;
    // Jump (coyote + input buffer, exact sqrt(2 * 9.81 * jumpHeightM) impulse)
    const jumpPressed = isDrivingMode && input.jump;
    const jumpJustPressed = (ext.jumpJustPressed ?? false) || (jumpPressed && !b.prevJumpPressed);
    b.prevJumpPressed = jumpPressed;
    if (jumpJustPressed && kin.canJump && !driveCutActive) {
      b.jumpBufferTimer = 0.09;
    } else {
      b.jumpBufferTimer = Math.max(0, b.jumpBufferTimer - dt);
    }

    if (b.isGrounded) b.coyoteTimer = 0.08;
    else b.coyoteTimer = Math.max(0, b.coyoteTimer - dt);

    if (b.jumpBufferTimer > 0 && b.coyoteTimer > 0 && kin.canJump) {
      const jumpH = this.parameters.jumpHeightM > 0 ? this.parameters.jumpHeightM : 0.45;
      b.linearVelocity.z = Math.sqrt(2 * 9.81 * jumpH);
      b.isGrounded = false;
      b.coyoteTimer = 0;
      b.jumpBufferTimer = 0;
    }

    const boostMult = isDrivingMode && input.boostCap && this.parameters.superCapEnabled ? 1.32 : 1.0;
    const maxSpeed = Math.max(0.5, (this.parameters.directControlMoveSpeedMps || cfg.maxSpeedMps) * boostMult);
    const inFwd = !isDrivingMode || driveCutActive ? 0 : clamp(input.moveForward, -1, 1);
    const inRight = !isDrivingMode || driveCutActive ? 0 : clamp(input.moveRight, -1, 1);

    const spinDir: SpinDirection =
      !isDrivingMode || driveCutActive
        ? 0
        : ext.spinDirection !== undefined
          ? ext.spinDirection
          : input.spinTop
            ? 1
            : 0;
    const spinning = spinDir !== 0;

    const effectiveSpinRate = this.parameters.directControlSpinRateRadS || cfg.spinTopRateRadS;
    const spinAccel = Math.max(
      5,
      this.parameters.directControlSpinAccelRadS2 ||
        cfg.spinTopAccelRadS2 ||
        DEFAULT_ROBOT_PARAMETERS.directControlSpinAccelRadS2,
    );
    const maxFollowRate = Math.max(cfg.chassisFollowMaxRateRadS ?? 14, effectiveSpinRate, 12);
    const dvYaw = spinAccel * dt;

    let followTargetYaw = b.gimbalWorldYawRad;
    let yawStep = 0;
    if (!b.isGrounded) {
      yawStep = b.angularVelocity.z * dt;
    } else if (spinning) {
      const targetWz = spinDir * effectiveSpinRate;
      b.angularVelocity.z += clamp(targetWz - b.angularVelocity.z, -dvYaw, dvYaw);
      yawStep = b.angularVelocity.z * dt;
    } else if (!driveCutActive && isDrivingMode) {
      if (!kin.canStrafe && Math.abs(inRight) > 0.01) {
        followTargetYaw = wrapAngleRad(b.gimbalWorldYawRad - Math.sign(inRight) * (Math.PI * 0.5));
      }
      const delta = wrapAngleRad(followTargetYaw - b.yawRad);
      const prevRate = b.angularVelocity.z;
      if (Math.abs(delta) < 1e-9) {
        b.angularVelocity.z = prevRate + clamp(-prevRate, -dvYaw, dvYaw);
        yawStep = 0;
      } else if (Math.abs(delta) < 0.035 && Math.abs(prevRate) <= 0.05) {
        yawStep = delta;
        b.angularVelocity.z = prevRate + clamp(-prevRate, -dvYaw, dvYaw);
      } else {
        const brakeRate =
          Math.sqrt(2 * spinAccel * Math.abs(delta) + (dvYaw * dvYaw) / 4) - dvYaw / 2;
        const desiredRate = Math.sign(delta) * Math.min(maxFollowRate, Math.max(0, brakeRate));
        const rate = clamp(desiredRate, prevRate - dvYaw, prevRate + dvYaw);
        const rawStep = rate * dt;
        if (Math.sign(rate) === Math.sign(delta) && Math.abs(rawStep) >= Math.abs(delta)) {
          yawStep = delta;
          b.angularVelocity.z = 0;
        } else if (Math.abs(delta) < 0.002 && Math.abs(rate) <= dvYaw * 1.5) {
          yawStep = delta;
          b.angularVelocity.z = 0;
        } else {
          yawStep = clamp(rawStep, -Math.abs(delta), Math.abs(delta));
          b.angularVelocity.z = rate;
        }
      }
    } else {
      b.angularVelocity.z += clamp(-b.angularVelocity.z, -dvYaw, dvYaw);
      yawStep = b.angularVelocity.z * dt;
    }

    const nextYaw = wrapAngleRad(b.yawRad + yawStep);
    const yawAlignRem = Math.abs(wrapAngleRad(followTargetYaw - nextYaw));
    const alignDriveScale =
      !kin.canStrafe && !spinning && yawAlignRem > 0.05
        ? clamp(Math.cos(yawAlignRem), 0, 1)
        : 1;

    let wishVx = 0;
    let wishVy = 0;
    const wishMag = Math.hypot(inFwd, inRight);
    if (wishMag > 0.01) {
      const refYaw = !kin.canStrafe && !spinning ? nextYaw : b.gimbalWorldYawRad;
      const cosY = Math.cos(refYaw);
      const sinY = Math.sin(refYaw);
      const normFwd = inFwd / Math.max(1, wishMag);
      const normRight = kin.canStrafe || spinning ? inRight / Math.max(1, wishMag) : 0;
      const moveFwd =
        !kin.canStrafe && !spinning
          ? Math.sign(inFwd || Math.abs(inRight)) * Math.min(1, wishMag)
          : normFwd;
      wishVx = (cosY * moveFwd + sinY * normRight) * maxSpeed * alignDriveScale;
      wishVy = (sinY * moveFwd - cosY * normRight) * maxSpeed * alignDriveScale;
    }

    // Power model via ChassisEnergy2027
    const speedNorm = Math.hypot(b.linearVelocity.x, b.linearVelocity.y);
    const reqDriveW =
      Math.hypot(wishVx, wishVy) * 18.0 +
      Math.abs(b.angularVelocity.z) * 4.5 +
      (isDrivingMode && input.boostCap ? 45.0 : 0);
    const quadW = speedNorm * speedNorm * 2.4;
    const policy: PowerControlPolicy = {
      enabled: powerLimitEnabled && !this.parameters.chassisUnlimitedPower,
      drivePowered: !driveCutActive,
      superCapEnabled: this.parameters.superCapEnabled,
      tripEnabled,
      maxPowerW: b.chassisPowerLimitW,
    };
    const thrustScale = b.energy.stepDirect(b.isGrounded ? reqDriveW : 0, policy, dt, b.isGrounded ? quadW : 0, 8.0);
    const effectiveWishVx = wishVx * thrustScale;
    const effectiveWishVy = wishVy * thrustScale;

    const moveAccel = Math.max(1, this.parameters.directControlMoveAccelMps2 || cfg.accelMps2);
    const accel = wishMag > 0.01 ? moveAccel : cfg.stopDecelMps2;
    const dvx = effectiveWishVx - b.linearVelocity.x;
    const dvy = effectiveWishVy - b.linearVelocity.y;
    const dvLen = Math.hypot(dvx, dvy);
    if (b.isGrounded) {
      const scale = Math.min(1, (accel * dt) / Math.max(1e-9, dvLen));
      b.linearVelocity.x += dvx * scale;
      b.linearVelocity.y += dvy * scale;
    }

    // 5. Integrate position, yaw & vertical gravity
    b.position.x += b.linearVelocity.x * dt;
    b.position.y += b.linearVelocity.y * dt;
    b.yawRad = nextYaw;

    const floorZ = sampleArenaFloorZ(this.arenaId, b.position.x, b.position.y);
    // Wheel-leg rest height = legHeightM + wheelRadiusM (0.14 + 0.06 = 0.20m at Low stance!)
    const targetBaseZ =
      floorZ + (hasLegs ? b.legHeightM + wheelR : b.manifest.standingPose.baseHeightM);

    // A step down beyond the suspension's travel in this tick is a ledge.
    // Use the previous foot height so retracting the legs on a slope cannot mimic a drop.
    const suspensionTravel = 2.5 * dt;
    if (previousFootZ - floorZ > suspensionTravel || b.linearVelocity.z > 0) b.isGrounded = false;
    if (!b.isGrounded) {
      b.linearVelocity.z -= 9.81 * dt;
      b.position.z += b.linearVelocity.z * dt;
      if (b.position.z <= targetBaseZ) {
        b.position.z = targetBaseZ;
        b.linearVelocity.z = 0;
        b.isGrounded = true;
      }
    } else {
      const dz = targetBaseZ - b.position.z;
      b.position.z += clamp(dz, -suspensionTravel, suspensionTravel);
      b.linearVelocity.z = 0;
    }

    this.clampToArenaBounds(b);
    b.orientation = quatFromAxisAngle(vec3(0, 0, 1), b.yawRad);

    // 6. Update wheel rolling joints
    const safeWheelR = Math.max(0.02, wheelR);
    const fwdSpeed =
      b.linearVelocity.x * Math.cos(b.yawRad) + b.linearVelocity.y * Math.sin(b.yawRad);
    if (b.isGrounded) b.wheelOmega = fwdSpeed / safeWheelR;
    const wheelDelta = b.wheelOmega * dt;
    for (const wJoint of kin.wheelJoints) {
      b.wheelAngles[wJoint] = wrapAngleRad((b.wheelAngles[wJoint] ?? 0) + wheelDelta);
      b.joints[wJoint] = b.wheelAngles[wJoint];
    }

    // 7. Update fold linkage / wheel-leg five-bar joints & gimbal joints
    if (b.gimbalPowered) {
      this.updateGimbalJoints(b, dt, b.wantFold || inTunnel);
    }
    this.applySuspensionAndFoldJoints(b);

    return b.energy.snapshot.trippedNow;
  }

  private updateGimbalJoints(b: InternalRobotBody, dt: number, wantFold: boolean): void {
    const relYaw = wrapAngleRad(b.gimbalWorldYawRad - b.yawRad);
    const fold = b.manifest.kinematics.fold;
    if (fold) {
      // Input-only updates already changed the aim target. Recomputing these
      // coupled joints here would overwrite collision-limited WASM angles in
      // the very next render/network frame, including a rejected unfold.
      if (dt <= 0) return;
      const moveTowardLocal = (val: number, target: number, rate: number) =>
        val + clamp(target - val, -rate * dt, rate * dt);
      if (wantFold) {
        b.foldSmallYawRad = moveTowardLocal(b.foldSmallYawRad, fold.yawSafeRad, fold.yawRateRadS);
        if (Math.abs(b.foldSmallYawRad - fold.yawSafeRad) < 0.005) {
          b.foldPitchRad = moveTowardLocal(b.foldPitchRad, fold.pitchFoldRad, fold.pitchRateRadS);
        }
      } else {
        b.foldPitchRad = moveTowardLocal(b.foldPitchRad, fold.pitchStandingRad, fold.pitchRateRadS);
        if (Math.abs(b.foldPitchRad - fold.pitchStandingRad) < 0.005) {
          b.foldSmallYawRad = moveTowardLocal(
            b.foldSmallYawRad,
            fold.yawStandingRad,
            fold.yawRateRadS,
          );
        }
      }
      b.isFolded =
        Math.abs(b.foldPitchRad - fold.pitchFoldRad) < 0.02 &&
        Math.abs(b.foldSmallYawRad - fold.yawSafeRad) < 0.02;

      b.joints[fold.smallYawJoint] = b.foldSmallYawRad;
      b.joints[fold.pitchJoint] = b.foldPitchRad;
      b.joints[fold.followerJoint] = -b.foldPitchRad;
      b.joints[b.manifest.joints.gimbalYaw.joint] = wrapAngleRad(
        relYaw + fold.yawStandingRad - b.foldSmallYawRad,
      );
      b.joints[b.manifest.joints.gimbalPitch.joint] = -b.gimbalPitchRad - b.foldPitchRad;
    } else {
      b.isFolded = false;
      b.joints[b.manifest.joints.gimbalYaw.joint] = relYaw;
      b.joints[b.manifest.joints.gimbalPitch.joint] = -b.gimbalPitchRad;
    }
  }

  /**
   * Computes 5-bar hip/knee joint deltas relative to `lowLengthM` (`WheelLeg.cs:376-380`),
   * ensuring `hip = 0, knee = 0` at default zero-angle standing pose (`0.14m` leg + `0.06m` wheel = `0.20m`)!
   */
  private applySuspensionAndFoldJoints(b: InternalRobotBody): void {
    const transmissions = b.manifest.transmissions;
    if (!transmissions) return;
    const thigh = b.manifest.kinematics.thighLengthM ?? 0.21;
    const calf = b.manifest.kinematics.calfLengthM ?? 0.248;
    const lowH = b.manifest.kinematics.lowLengthM ?? 0.14;
    const highH = b.manifest.kinematics.highLengthM ?? 0.33;

    const hipAngleFn = (d: number) =>
      Math.acos(clamp((thigh * thigh + d * d - calf * calf) / (2 * thigh * d), -1, 1));
    const kneeAngleFn = (d: number) =>
      Math.acos(clamp((thigh * thigh + calf * calf - d * d) / (2 * thigh * calf), -1, 1));

    const h = clamp(b.legHeightM, lowH, highH);
    const hip = hipAngleFn(h) - hipAngleFn(lowH);
    const knee = kneeAngleFn(h) - kneeAngleFn(lowH);

    for (const trans of Object.values(transmissions)) {
      if (trans.type !== 'symmetric_five_bar') continue;
      const [hipJoint, kneeJoint] = trans.joints;
      b.joints[hipJoint] = hip;
      b.joints[kneeJoint] = clamp(knee, -0.2, 1.2);
    }
  }

  private computeRobotCylinder(b: InternalRobotBody): {
    centerZ: number;
    radiusM: number;
    halfHeightM: number;
    bottomZ: number;
    topZ: number;
  } {
    const radiusM = clamp(b.manifest.standingPose.collisionRadiusM || 0.28, 0.12, 0.65);
    const fullHeightM =
      b.isFolded && b.manifest.kinematics.fold
        ? b.manifest.kinematics.fold.foldedHeightM
        : b.manifest.standingPose.collisionHeightM || 0.5;
    const halfHeightM = clamp(fullHeightM * 0.5, 0.08, 0.6);
    const hasLegs = hasFiveBarLegs(b.manifest);
    const restBaseH = hasLegs
      ? b.legHeightM + b.manifest.standingPose.wheelRadiusM
      : b.manifest.standingPose.baseHeightM;
    const bottomZ = b.position.z - restBaseH;
    const topZ = bottomZ + halfHeightM * 2;
    return {
      centerZ: bottomZ + halfHeightM,
      radiusM,
      halfHeightM,
      bottomZ,
      topZ,
    };
  }

  /**
   * Solid 2D/3D chassis cylinder separation & damped bumper impulse exchange across all
   * alive/collidable robots, driven strictly by each robot's `RobotManifest` dimensions.
   */
  private resolveRobotToRobotCollisions(
    localRobotId: number,
    authoritativeRemoteIds: ReadonlySet<number>,
    nonLocalOnly: boolean,
  ): void {
    const list: InternalRobotBody[] = [];
    for (const b of this.bodies.values()) {
      if (!b.collidable) continue;
      if (nonLocalOnly && b.robotId === localRobotId) continue;
      list.push(b);
    }
    if (list.length < 2) return;

    const restitution = 0.05;
    for (let iter = 0; iter < 4; iter++) {
      let anyOverlap = false;
      for (let i = 0; i < list.length; i++) {
        const a = list[i];
        const cylA = this.computeRobotCylinder(a);
        const aFixed = a.robotId !== localRobotId && authoritativeRemoteIds.has(a.robotId);
        for (let j = i + 1; j < list.length; j++) {
          const b = list[j];
          const bFixed = b.robotId !== localRobotId && authoritativeRemoteIds.has(b.robotId);
          if (aFixed && bFixed) continue;

          const cylB = this.computeRobotCylinder(b);
          if (cylA.topZ <= cylB.bottomZ || cylB.topZ <= cylA.bottomZ) continue;

          const dx = b.position.x - a.position.x;
          const dy = b.position.y - a.position.y;
          const dist = Math.hypot(dx, dy);
          const minSep = cylA.radiusM + cylB.radiusM;
          if (dist >= minSep - 1e-6) continue;

          anyOverlap = true;
          const nx = dist > 1e-6 ? dx / dist : 1;
          const ny = dist > 1e-6 ? dy / dist : 0;
          const pen = minSep - dist;
          const wA = aFixed ? 0 : 1;
          const wB = bFixed ? 0 : 1;
          const wSum = wA + wB;
          if (wSum <= 0) continue;

          if (!aFixed) {
            a.position.x -= nx * pen * (wA / wSum);
            a.position.y -= ny * pen * (wA / wSum);
            this.clampToArenaBounds(a);
          }
          if (!bFixed) {
            b.position.x += nx * pen * (wB / wSum);
            b.position.y += ny * pen * (wB / wSum);
            this.clampToArenaBounds(b);
          }

          if (iter === 0) {
            const rvx = b.linearVelocity.x - a.linearVelocity.x;
            const rvy = b.linearVelocity.y - a.linearVelocity.y;
            const vn = rvx * nx + rvy * ny;
            if (vn < 0) {
              const impulse = (-(1 + restitution) * vn) / wSum;
              if (!aFixed) {
                a.linearVelocity.x -= impulse * wA * nx;
                a.linearVelocity.y -= impulse * wA * ny;
                if (a.robotId !== localRobotId) a.collisionPushDampingActive = true;
              }
              if (!bFixed) {
                b.linearVelocity.x += impulse * wB * nx;
                b.linearVelocity.y += impulse * wB * ny;
                if (b.robotId !== localRobotId) b.collisionPushDampingActive = true;
              }
            }
          }
        }
      }
      if (!anyOverlap) break;
    }
  }

  private clampToArenaBounds(b: InternalRobotBody): void {
    const bounds = getArenaPlayableBounds(this.arenaId);
    // Infinite calibration plane on lab_flat — NEVER clamp to 32x32!
    if (bounds.isInfinite) return;

    const r = b.manifest.standingPose.collisionRadiusM * 0.5;
    const minX = bounds.minX + r;
    const maxX = bounds.maxX - r;
    const minY = bounds.minY + r;
    const maxY = bounds.maxY - r;
    if (b.position.x > maxX) {
      b.position.x = maxX;
      if (b.linearVelocity.x > 0) b.linearVelocity.x = 0;
    } else if (b.position.x < minX) {
      b.position.x = minX;
      if (b.linearVelocity.x < 0) b.linearVelocity.x = 0;
    }
    if (b.position.y > maxY) {
      b.position.y = maxY;
      if (b.linearVelocity.y > 0) b.linearVelocity.y = 0;
    } else if (b.position.y < minY) {
      b.position.y = minY;
      if (b.linearVelocity.y < 0) b.linearVelocity.y = 0;
    }
  }
}

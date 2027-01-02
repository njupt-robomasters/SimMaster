import type {
  QuatTuple,
  RenderPropState,
  SpinDirection,
  Vec3Tuple,
} from '@/contracts';
import type { RobotManifest } from '../types';
import type { SerializedArenaColliderSnapshot } from './ArenaBallisticsCollider';
import type { CollisionDebugRequest, CollisionDebugFrame } from './collisionDebug';

export interface WorkerRobotObstacle {
  robotId: number;
  /** Cylinder center position in MuJoCo right-handed Z-up meters. */
  position: Vec3Tuple;
  /** Chassis orientation quaternion (x, y, z, w). */
  orientation: QuatTuple;
  /** Cylinder collision radius in meters (derived from RobotManifest). */
  radiusM: number;
  /** Cylinder half-height in meters (derived from RobotManifest & live fold state). */
  halfHeightM: number;
  /** True for locally simulated idle/standing robots that can be pushed; false for authoritative remote network peers. */
  pushable?: boolean;
}

export interface WorkerObstaclePush {
  robotId: number;
  /** Outward unit contact normal in XY pointing from local robot toward the obstacle. */
  normalX: number;
  normalY: number;
  /** Imparted horizontal push speed along normal (m/s). */
  pushSpeedMps: number;
  /** Maximum observed contact overlap depth (m). */
  penetrationM: number;
}

export interface WorkerLoadSceneRequest {
  type: 'load-scene';
  requestId: number;
  arenaId: string;
  arenaXml: string;
  propsXml?: string;
  robotXml: string;
  robotManifest: RobotManifest;
  /** Optional robot-local direct controller ES module (`local/controller.js`); falls back to `default_body.js`. */
  controllerSource?: string;
  /** Optional shared controller modules (`shared/controllers/*.js`); falls back to built-in modules. */
  sharedControllers?: Readonly<Record<string, string>>;
  spawnPosition: Vec3Tuple;
  spawnYawRad: number;
  collisionMeshes: Array<{ relativePath: string; bytes: ArrayBuffer }>;
  remoteObstacles?: readonly WorkerRobotObstacle[];
}

export interface WorkerStepRequest {
  type: 'step';
  dtSec: number;
  moveForward: number;
  moveRight: number;
  spinTop: boolean;
  spinDirection?: SpinDirection;
  /** Dynamic script-defined action active/latched map from `RobotActionState`. */
  robotActions?: Readonly<Record<string, boolean>>;
  /** Rising-edge action IDs triggered since the previous worker step. */
  robotActionTriggers?: readonly string[];
  gimbalWorldYawRad: number;
  gimbalPitchRad: number;
  driveCutActive: boolean;
  jumpHeightM?: number;
  wheelFriction?: number;
  maxSpeedMps?: number;
  spinRateRadS?: number;
  moveAccelMps2?: number;
  spinAccelRadS2?: number;
  powerLimitEnabled?: boolean;
  powerLimitW?: number;
  superCapEnabled?: boolean;
  powerTripEnabled?: boolean;
  drivePowered?: boolean;
  gimbalPowered?: boolean;
  /** Distinct from an ordinary power cut. Restores the chassis buffer on death. */
  refereeDead?: boolean;
  props?: RenderPropState;
  remoteObstacles?: readonly WorkerRobotObstacle[];
}

export interface WorkerResetPoseRequest {
  type: 'set-pose';
  position: Vec3Tuple;
  yawRad: number;
  gimbalWorldYawRad?: number;
  gimbalPitchRad?: number;
  remoteObstacles?: readonly WorkerRobotObstacle[];
}

export interface WorkerDisposeRequest {
  type: 'dispose';
}

export type MujocoWorkerInbound =
  | CollisionDebugRequest
  | WorkerLoadSceneRequest
  | WorkerStepRequest
  | WorkerResetPoseRequest
  | WorkerDisposeRequest;

export interface WorkerSceneLoadedResponse {
  type: 'scene-loaded';
  requestId: number;
  ok: boolean;
  error?: string;
  mujocoVersion?: string;
  arenaCollider?: SerializedArenaColliderSnapshot;
}

export interface WorkerStateResponse {
  type: 'state';
  position: Vec3Tuple;
  orientation: QuatTuple;
  linearVelocity: Vec3Tuple;
  angularVelocity: Vec3Tuple;
  joints: Record<string, number>;
  isGrounded: boolean;
  isFolded: boolean;
  unfoldBlocked?: boolean;
  legHeightM: number;
  pitchPivotWorld?: Vec3Tuple;
  /** Packed `[geomId, px, py, pz, r0..r8]` (13 floats/geom) when dynamic prop poses change. */
  dynamicPropTransforms?: Float32Array;
  /** Reaction pushes imparted to locally simulated pushable robots during this step. */
  pushedObstacles?: WorkerObstaclePush[];
  chassisPowerWatts: number;
  bufferEnergyJ: number;
  superCapEnergyJ: number;
  superCapCapacityJ: number;
  superCapEnergyRatio: number;
  chassisCutSeconds: number;
  superCapEnabled: boolean;
  powerLimitEnabled: boolean;
  powerLimitW: number;
  overpowerTripped: boolean;
  stepDurationMs: number;
  simTimeSec: number;
  circuitBreakerTrips: number;
}

export type MujocoWorkerOutbound = WorkerSceneLoadedResponse | WorkerStateResponse | CollisionDebugFrame;

// MuJoCo 3.x mjtObj enum values (matches mujoco_wasm.d.ts)
export const MJ_OBJ_BODY = 1;
export const MJ_OBJ_JOINT = 3;
export const MJ_OBJ_GEOM = 5;
export const MJ_OBJ_TENDON = 18;
export const MJ_OBJ_ACTUATOR = 19;

// Native SimMaster physics constants
export const MAX_REMOTE_ROBOT_PROXIES = 13;
export const MUJOCO_SUBSTEP_SEC = 0.0025; // 400 Hz
export const MUJOCO_MAX_FRAME_DT_SEC = 0.05; // Cap frame catch-up to prevent substep avalanche
export const MUJOCO_MAX_NORMAL_SUBSTEPS = 20; // 20 * 2.5ms = 50ms max per frame
export const MAX_DEPENETRATION_SPEED_MPS = 1.8;
export const MAX_LINEAR_SPEED_MPS = 12.0;
export const MAX_ANGULAR_SPEED_RAD_S = 30.0;
export const DEFAULT_WHEEL_FRICTION = 0.9;
export const TIRE_LOAD_RAMP_SEC = 0.03;

export interface JointMapping {
  name: string;
  jntId: number;
  qposAdr: number;
  dofAdr: number;
  actuatorId: number;
}

export interface WheelBinding {
  actId: number;
  dofAdr: number;
  bodyId: number;
  x: number;
  y: number;
  rotation: number;
}

export type PropChannel =
  | 'energy'
  | 'outpost'
  | 'door'
  | 'base'
  | 'crown'
  | 'core_turn'
  | 'core_shoulder'
  | 'core_elbow'
  | 'core_wrist'
  | 'core_yaw'
  | 'core_spin'
  | 'core_roll'
  | 'core_lift'
  | 'core_pitch'
  | 'static';

export interface PropJointBinding {
  name: string;
  qposAdr: number;
  dofAdr: number;
  channel: PropChannel;
  side: 0 | 1;
  offset: number;
  scale: number;
  target: number;
  minTarget?: number;
  maxTarget?: number;
}

export interface RobotJointSlice {
  qposAdr: number;
  qposLen: number;
  dofAdr: number;
  dofLen: number;
}

export interface RemoteProxyBinding {
  index: number;
  bodyId: number;
  mocapId: number;
  geomId: number;
  activeRobotId: number;
  pushable: boolean;
  radiusM: number;
  halfHeightM: number;
}

export interface RemoteObstacleContactInfo {
  robotId: number;
  /** Unit normal in XY pointing from local robot toward obstacle. */
  nx: number;
  ny: number;
  maxPen: number;
  pushable: boolean;
}

export interface RobotModelBindings {
  baseBodyId: number;
  pitchBodyId: number;
  rootQposAdr: number;
  rootDofAdr: number;
  totalMassKg: number;
  yawInertiaKgM2: number;
  ownedBodyIds: Set<number>;
  propBodyIds: Set<number>;
  remoteProxies: RemoteProxyBinding[];
  remoteProxyBodyIds: Set<number>;
  remoteProxyByBodyId: Map<number, RemoteProxyBinding>;
  robotJointSlices: RobotJointSlice[];
  robotQposIndices: number[];
  robotDofIndices: number[];
  jointMappings: JointMapping[];
  /** All robot MJCF joints indexed by name for generic script primitives. */
  jointByName: Map<string, JointMapping>;
  /** Extra non-sync joints declared by the active controller via `ctx.publishJoint(name)`. */
  extraPublishedJoints: JointMapping[];
  /** Bodies affected by articulated joints registered via `ctx.registerGuardedJoints(names)`. */
  guardedMovingBodies: Set<number>;
  allRobotActIds: number[];
  wheels: WheelBinding[];
  wheelContactBodyIds: Set<number>;
  /** Authored sliding friction (`geom_friction[3 * g]`) per wheel/roller contact geom. */
  wheelContactGeomBaseFriction: Array<{ geomId: number; baseFriction: number }>;
  pyramidalCone: boolean;
  hasRollerContacts: boolean;
  propJoints: PropJointBinding[];
  gimbalYawQposAdr: number;
  gimbalYawDofAdr: number;
  gimbalYawActId: number;
  gimbalPitchQposAdr: number;
  gimbalPitchDofAdr: number;
  gimbalPitchActId: number;
}

export interface ContactGuardState {
  isGrounded: boolean;
  /** Solved upward arena reactions, including a grounded leg or chassis. */
  supportLoadN: number;
  wheelLoadN: number;
  traction: number;
  jumpLockoutTimer: number;
  /** Elapsed time (s) since the chassis last had valid wheel ground support; bounds script jump impulses. */
  timeSinceGrounded: number;
  wallGraceSeconds: number;
  wallNormals: Array<{ x: number; y: number }>;
  separation: { x: number; y: number };
  remoteObstacleContacts: Map<number, RemoteObstacleContactInfo>;
  safeQposSnapshot: number[];
  hasSafeSnapshot: boolean;
  circuitBreakerTrips: number;
  /** True when `guard` reflects the live `data.qpos` without needing a redundant `mj_forward`. */
  hasValidContacts: boolean;
  /** Root pose recorded after the last step to detect external `data.qpos` mutations. */
  lastRootQpos: Float64Array;
  /** Cached `model.opt.timestep` to avoid per-frame Embind `model.opt` allocations. */
  lastTimestep: number;
  /** Cached wheel sliding friction coefficient synced into `model.geom_friction`. */
  lastAppliedWheelFriction: number;
}

export interface DirectControllerState {
  isFolded: boolean;
  unfoldBlocked: boolean;
  foldActive: boolean;
  legHeightM: number;
  jumpBuffered: boolean;
}

export function createEmptyModelBindings(): RobotModelBindings {
  return {
    baseBodyId: -1,
    pitchBodyId: -1,
    rootQposAdr: 0,
    rootDofAdr: 0,
    totalMassKg: 18.0,
    yawInertiaKgM2: 0.65,
    ownedBodyIds: new Set<number>(),
    propBodyIds: new Set<number>(),
    remoteProxies: [],
    remoteProxyBodyIds: new Set<number>(),
    remoteProxyByBodyId: new Map<number, RemoteProxyBinding>(),
    robotJointSlices: [],
    robotQposIndices: [],
    robotDofIndices: [],
    jointMappings: [],
    jointByName: new Map<string, JointMapping>(),
    extraPublishedJoints: [],
    guardedMovingBodies: new Set<number>(),
    allRobotActIds: [],
    wheels: [],
    wheelContactBodyIds: new Set<number>(),
    wheelContactGeomBaseFriction: [],
    pyramidalCone: true,
    hasRollerContacts: false,
    propJoints: [],
    gimbalYawQposAdr: -1,
    gimbalYawDofAdr: -1,
    gimbalYawActId: -1,
    gimbalPitchQposAdr: -1,
    gimbalPitchDofAdr: -1,
    gimbalPitchActId: -1,
  };
}

export function createInitialContactGuardState(): ContactGuardState {
  return {
    isGrounded: false,
    supportLoadN: 0,
    wheelLoadN: 0,
    traction: 0,
    jumpLockoutTimer: 0,
    timeSinceGrounded: 1,
    wallGraceSeconds: 0,
    wallNormals: [],
    separation: { x: 0, y: 0 },
    remoteObstacleContacts: new Map<number, RemoteObstacleContactInfo>(),
    safeQposSnapshot: [],
    hasSafeSnapshot: false,
    circuitBreakerTrips: 0,
    hasValidContacts: false,
    lastRootQpos: new Float64Array(7),
    lastTimestep: -1,
    lastAppliedWheelFriction: -1,
  };
}

export function createInitialDirectControllerState(): DirectControllerState {
  return {
    isFolded: false,
    unfoldBlocked: false,
    foldActive: false,
    legHeightM: 0.14,
    jumpBuffered: false,
  };
}

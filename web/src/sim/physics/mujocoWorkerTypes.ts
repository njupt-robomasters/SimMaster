import type {
  LegStance,
  QuatTuple,
  RenderPropState,
  SpinDirection,
  Vec3Tuple,
} from '@/contracts';
import type { RobotFoldKinematicsJson, RobotManifest } from '../types';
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
  jump: boolean;
  jumpJustPressed?: boolean;
  legStance?: LegStance;
  wantFold?: boolean;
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
export const MAX_DEPENETRATION_SPEED_MPS = 1.8;
export const MAX_LINEAR_SPEED_MPS = 12.0;
export const MAX_ANGULAR_SPEED_RAD_S = 30.0;
export const DEFAULT_WHEEL_FRICTION = 1.0;
export const TIRE_LOAD_RAMP_SEC = 0.03;

export interface JointMapping {
  name: string;
  jntId: number;
  qposAdr: number;
  dofAdr: number;
  actuatorId: number;
}

export interface LegBinding {
  hipQposAdr: number;
  hipDofAdr: number;
  hipActId: number;
  kneeQposAdr: number;
  kneeDofAdr: number;
  kneeActId: number;
  tendonId: number;
}

export interface WheelBinding {
  actId: number;
  dofAdr: number;
  bodyId: number;
  x: number;
  y: number;
  rotation: number;
}

export interface FoldBinding {
  geometry: RobotFoldKinematicsJson;
  smallYawQpos: number;
  foldPitchQpos: number;
  followerQpos: number;
  foldDofs: number[];
  movingBodies: Set<number>;
}

export interface GimbalFoldState {
  yawRad: number;
  pitchRad: number;
  folded: boolean;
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
  allRobotActIds: number[];
  legs: LegBinding[];
  wheels: WheelBinding[];
  wheelContactBodyIds: Set<number>;
  pyramidalCone: boolean;
  hasRollerContacts: boolean;
  isBalanceWheelLeg: boolean;
  propJoints: PropJointBinding[];
  gimbalYawQposAdr: number;
  gimbalYawDofAdr: number;
  gimbalYawActId: number;
  gimbalPitchQposAdr: number;
  gimbalPitchDofAdr: number;
  gimbalPitchActId: number;
  foldBinding: FoldBinding | null;
}

export interface ContactGuardState {
  isGrounded: boolean;
  /** Solved upward arena reactions, including a grounded leg or chassis. */
  supportLoadN: number;
  wheelLoadN: number;
  traction: number;
  jumpLockoutTimer: number;
  wallGraceSeconds: number;
  wallNormals: Array<{ x: number; y: number }>;
  separation: { x: number; y: number };
  remoteObstacleContacts: Map<number, RemoteObstacleContactInfo>;
  safeQposSnapshot: number[];
  hasSafeSnapshot: boolean;
  circuitBreakerTrips: number;
}

export interface DirectControllerState {
  foldState: GimbalFoldState;
  unfoldBlocked: boolean;
  foldActive: boolean;
  wantFold: boolean;
  legLength: number;
  legDriveRateMps: number;
  isSpinning: boolean;
  spinDirection: SpinDirection;
  followYawRateRadS: number;
  airborneSec: number;
  /** Loaded spin time still required to end the touchdown transition. */
  spinBrakeSec: number;
  coyoteTimer: number;
  jumpBufferTimer: number;
  prevJumpHeld: boolean;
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
    allRobotActIds: [],
    legs: [],
    wheels: [],
    wheelContactBodyIds: new Set<number>(),
    pyramidalCone: true,
    hasRollerContacts: false,
    isBalanceWheelLeg: false,
    propJoints: [],
    gimbalYawQposAdr: -1,
    gimbalYawDofAdr: -1,
    gimbalYawActId: -1,
    gimbalPitchQposAdr: -1,
    gimbalPitchDofAdr: -1,
    gimbalPitchActId: -1,
    foldBinding: null,
  };
}

export function createInitialContactGuardState(): ContactGuardState {
  return {
    isGrounded: false,
    supportLoadN: 0,
    wheelLoadN: 0,
    traction: 0,
    jumpLockoutTimer: 0,
    wallGraceSeconds: 0,
    wallNormals: [],
    separation: { x: 0, y: 0 },
    remoteObstacleContacts: new Map<number, RemoteObstacleContactInfo>(),
    safeQposSnapshot: [],
    hasSafeSnapshot: false,
    circuitBreakerTrips: 0,
  };
}

export function createInitialDirectControllerState(): DirectControllerState {
  return {
    foldState: { yawRad: 0, pitchRad: 0, folded: false },
    wantFold: false,
    unfoldBlocked: false,
    foldActive: false,
    legLength: 0.14,
    legDriveRateMps: 0,
    isSpinning: false,
    spinDirection: 0,
    followYawRateRadS: 0,
    airborneSec: 0,
    spinBrakeSec: 0,
    coyoteTimer: 0,
    jumpBufferTimer: 0,
    prevJumpHeld: false,
  };
}

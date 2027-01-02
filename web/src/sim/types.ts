import type { RobotArmorMountJson } from '@/contracts/Armor';
import type { RobotBodyPaths } from '@/contracts/RobotAssetPaths';
import type { QuatTuple, Vec3Tuple } from '@/contracts';

export type { RobotArmorMountJson } from '@/contracts/Armor';

export type ChassisPriority = 'power' | 'health';
export type WeaponPriority = 'burst' | 'cooling';
export type AutoAimMode = 'off' | 'enemy' | 'both';

export interface RobotParameters {
  directControlMoveSpeedMps: number;
  directControlSpinRateRadS: number;
  directControlMoveAccelMps2: number;
  directControlSpinAccelRadS2: number;
  jumpHeightM: number;
  wheelFriction: number;
  superCapEnabled: boolean;
  projectileMuzzleSpeedMps: number;
  directControlFireRateHz: number;
  /** Full min-to-max width in m/s for a truncated Gaussian (6σ). */
  projectileSpeedRangeMps: number;
  heavyMuzzleSpeedMps: number;
  /** Full min-to-max width of the 42 mm speed distribution, in m/s. */
  heavySpeedRangeMps: number;
  dispersionDistanceM: number;
  directControlHeatProtectionEnabled: boolean;
  autoAimMode: AutoAimMode;
  autoAimFovDeg: number;
}

export const DEFAULT_42MM_MUZZLE_SPEED_MPS = 16.0;

export const DEFAULT_ROBOT_PARAMETERS: RobotParameters = {
  directControlMoveSpeedMps: 3.5,
  directControlSpinRateRadS: 12.5,
  directControlMoveAccelMps2: 24.0,
  directControlSpinAccelRadS2: 100.0,
  jumpHeightM: 0.45,
  wheelFriction: 1.0,
  superCapEnabled: true,
  projectileMuzzleSpeedMps: 24.0,
  directControlFireRateHz: 10.0,
  projectileSpeedRangeMps: 1.0,
  heavyMuzzleSpeedMps: DEFAULT_42MM_MUZZLE_SPEED_MPS,
  heavySpeedRangeMps: 0.2,
  dispersionDistanceM: 10,
  directControlHeatProtectionEnabled: true,
  autoAimMode: 'enemy',
  autoAimFovDeg: 45.0,
};

export interface RobotLocalPoseJson {
  xyz: [number, number, number];
  rpyDeg?: [number, number, number];
}

export interface RobotSensorMountJson {
  id: string;
  mountLink: string;
  localPose: RobotLocalPoseJson;
  fovDeg?: number;
  nearPlaneM?: number;
  imuOffsetM?: [number, number, number];
}

export interface RobotFoldKinematicsJson {
  smallYawJoint: string;
  pitchJoint: string;
  followerJoint: string;
  foldedHeightM: number;
  standingHeightM: number;
  yawSafeRad: number;
  pitchFoldRad: number;
  yawRateRadS: number;
  pitchRateRadS: number;
  pitchStandingRad: number;
  yawStandingRad: number;
}

export interface RobotTransmissionJson {
  type: string;
  mirror: number;
  wheelJoint: string;
  tendon?: string;
  joints: [string, string];
}

export interface RobotJointDescriptorJson {
  link: string;
  joint: string;
  axisMj: [number, number, number];
  limited?: boolean;
  minDeg?: number;
  maxDeg?: number;
  offsetMj?: [number, number, number];
  radiusM?: number;
}

export interface WorldStabilizedJointJson {
  joint: string;
  parentJoint?: string;
  sign?: 1 | -1;
}

export interface RobotDirectDriveJson {
  maxSpeedMps: number;
  accelMps2: number;
  reverseBrakeMps2: number;
  stopDecelMps2: number;
  chassisFollowGain: number;
  chassisFollowMaxRateRadS: number;
  spinTopRateRadS: number;
  spinTopAccelRadS2: number;
  jumpVelocityMps: number;
  gravityMps2: number;
  maxStepHeightM: number;
  maxSlopeDeg: number;
  powerLimit?: {
    enabled: boolean;
    maxPowerW: number;
    maxAccelScale: number;
    maxSpeedScale: number;
  };
}

export type FirmwareControlLabel = Readonly<Record<'zh-CN' | 'en-US', string>>;
export type FirmwareRemoteControl = 'C' | 'N' | 'S' | 'pause' | 'fn1' | 'fn2' | 'trigger' | 'wheel' | 'leftStick' | 'rightStick';

export interface FirmwareControls {
  readonly vt13: Readonly<Partial<Record<FirmwareRemoteControl, FirmwareControlLabel>>>;
  readonly keyboard: readonly {
    readonly key: string | FirmwareControlLabel;
    readonly label: FirmwareControlLabel;
  }[];
}

/** Available only to this client's MCU controls, never part of the physical scene. */
export interface RobotLocalMetadata {
  readonly boardCount: number;
  readonly firmwareControls?: FirmwareControls;
  readonly launcher?: Readonly<{
    left: string;
    right: string;
    feeder: string;
  }>;
}

export interface RobotManifest extends RobotBodyPaths {
  /** The direct-drive scope uses these ratios even without an ECU. */
  readonly launcher?: Readonly<{
    wheelRadiusM: number;
    shotsPerRev: number;
  }>;
  schemaVersion: number;
  sortOrder?: number;
  chassisSummaryKey?: string;
  profileId: string;
  displayNameKey: string;
  roles: string[];
  capabilitySlots: string[];
  coordinateConvention: 'mujoco_z_up';
  standingPose: {
    baseHeightM: number;
    wheelRadiusM: number;
    collisionRadiusM: number;
    collisionHeightM: number;
    bodyHeightM: number;
    jointAnglesRad?: Record<string, number>;
  };
  joints: {
    gimbalYaw: RobotJointDescriptorJson;
    gimbalPitch: RobotJointDescriptorJson;
    [key: string]: RobotJointDescriptorJson;
  };
  directDrive: RobotDirectDriveJson;
  transmissions?: Record<string, RobotTransmissionJson>;
  syncJoints: string[];
  worldStabilizedJoints?: WorldStabilizedJointJson[];
  kinematics: {
    canStrafe: boolean;
    canJump: boolean;
    selfCollision?: boolean;
    thighLengthM?: number;
    calfLengthM?: number;
    wheelJoints: string[];
    lowLengthM?: number;
    middleLengthM?: number;
    highLengthM?: number;
    fold?: RobotFoldKinematicsJson;
  };
  mounts: {
    armor: RobotArmorMountJson[];
    rearLed?: {
      mountLink: string;
      localPose?: RobotLocalPoseJson;
      localPosMm?: [number, number, number];
      inverted?: boolean;
      tilt?: number;
      clearanceM?: number;
    };
    speedMonitor?: { mountLink: string; localPose: RobotLocalPoseJson; widthM?: number };
    muzzle: {
      mountLink: string;
      localPose: RobotLocalPoseJson;
    };
    fpv: {
      mountLink: string;
      cameraName?: string;
      localPose: RobotLocalPoseJson;
      fovDeg: number;
      nearPlaneM?: number;
    };
    tpv: {
      mountLink: string;
      distanceM: number;
      heightOffsetM: number;
      lookAheadHeightM: number;
      fovDeg: number;
    };
    industrialCameras?: RobotSensorMountJson[];
    lidars?: RobotSensorMountJson[];
  };
}

export interface PhysicsRobotState {
  robotId: number;
  team: 'red' | 'blue';
  profileId: string;
  position: Vec3Tuple;
  orientation: QuatTuple;
  linearVelocity: Vec3Tuple;
  angularVelocity: Vec3Tuple;
  gimbalWorldYawRad: number;
  gimbalPitchRad: number;
  joints: Record<string, number>;
  isGrounded: boolean;
  isFolded: boolean;
  legHeightM: number;
  chassisPowerWatts: number;
  superCapEnergyRatio: number;
  bufferEnergyJ: number;
  chassisCutSeconds: number;
}

export interface RuneMotionState {
  angle: number;
  direction: number;
  time: number;
  amplitude: number;
  frequency: number;
}

const LARGE_RUNE_PEAK_RAD_S = 2.09;
const SMALL_RUNE_SPEED_RAD_S = Math.PI / 3;

/** Conservative derivative bound, including the direction and the sinusoidal term. */
export function runeMotionSpeedBound(motion: RuneMotionState): number {
  const peak = motion.frequency > 0
    ? Math.abs(LARGE_RUNE_PEAK_RAD_S - motion.amplitude) + Math.abs(motion.amplitude)
    : SMALL_RUNE_SPEED_RAD_S;
  return peak * Math.abs(motion.direction);
}

export function runeMotionAngleAt(motion: RuneMotionState, seconds: number): number {
  const delta =
    motion.frequency > 0
      ? (LARGE_RUNE_PEAK_RAD_S - motion.amplitude) * seconds +
        (motion.amplitude / motion.frequency) *
          (Math.cos(motion.frequency * motion.time) -
            Math.cos(motion.frequency * (motion.time + seconds)))
      : SMALL_RUNE_SPEED_RAD_S * seconds;
  return motion.angle + motion.direction * delta;
}

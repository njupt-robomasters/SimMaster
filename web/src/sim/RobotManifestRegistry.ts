import { readEcuManifest } from './ecuManifest';
import type { RobotManifest } from './types';

const builtinEcus = import.meta.glob<Record<string, unknown>>('../../../assets/robots/*/ecu.json', {
  eager: true,
  import: 'default',
});

/**
 * Pure data-driven registry for RobotManifest (`robot.json`) definitions.
 * Built-in manifests mirror `assets/robots/<profileId>/robot.json` for instant
 * offline/headless startup; dynamic fetch and drag-and-drop `.zip` packages
 * register additional or updated manifests through the same interface.
 */

const BUILTIN_MANIFESTS: Record<string, RobotManifest> = {
  wheel_leg: {
    schemaVersion: 4,
    sortOrder: 0,
    chassisSummaryKey: 'roomModels.WheelLeggedDualTypeC',
    profileId: 'wheel_leg',
    displayNameKey: 'robotPackage.WheelLeggedInfantry',
    roles: ['Infantry', 'Sentry'],
    capabilitySlots: ['Chassis', 'Gimbal', 'Launcher17mm', 'Armor', 'Camera'],
    visualPath: 'model/robot.glb',
    materialsPath: 'model/materials.json',
    physicsPath: 'physics/mujoco.xml',
    coordinateConvention: 'mujoco_z_up',
    standingPose: {
      baseHeightM: 0.2,
      wheelRadiusM: 0.06,
      collisionRadiusM: 0.28,
      collisionHeightM: 0.56,
      bodyHeightM: 0.568,
      jointAnglesRad: {
        left_hip_joint: 0.0,
        left_knee_joint: 0.0,
        right_hip_joint: 0.0,
        right_knee_joint: 0.0,
        gimbal_yaw_joint: 0.0,
        gimbal_pitch_joint: 0.0,
      },
    },
    joints: {
      gimbalYaw: {
        link: 'gimbal_yaw_link',
        joint: 'gimbal_yaw_joint',
        axisMj: [0, 0, 1],
        limited: false,
        offsetMj: [2.6e-5, 0, 0.0625],
      },
      gimbalPitch: {
        link: 'gimbal_pitch_link',
        joint: 'gimbal_pitch_joint',
        axisMj: [0, 1, 0],
        limited: true,
        minDeg: -34.0,
        maxDeg: 34.0,
        offsetMj: [0.003, 0, 0.1426],
      },
      leftWheel: {
        link: 'left_wheel_link',
        joint: 'left_wheel_joint',
        axisMj: [0, 1, 0],
        radiusM: 0.06,
      },
      rightWheel: {
        link: 'right_wheel_link',
        joint: 'right_wheel_joint',
        axisMj: [0, 1, 0],
        radiusM: 0.06,
      },
    },
    directDrive: {
      maxSpeedMps: 3.4,
      accelMps2: 24.0,
      reverseBrakeMps2: 34.0,
      stopDecelMps2: 22.0,
      chassisFollowGain: 9.5,
      chassisFollowMaxRateRadS: 7.2,
      spinTopRateRadS: 9.0,
      spinTopAccelRadS2: 100.0,
      jumpVelocityMps: 4.2,
      gravityMps2: 14.0,
      maxStepHeightM: 0.13,
      maxSlopeDeg: 35.0,
      powerLimit: {
        enabled: false,
        maxPowerW: 80.0,
        maxAccelScale: 1.0,
        maxSpeedScale: 1.0,
      },
    },
    transmissions: {
      left_leg: {
        type: 'symmetric_five_bar',
        mirror: -1,
        wheelJoint: 'left_wheel_joint',
        tendon: 'left_gas_spring',
        joints: ['left_hip_joint', 'left_knee_joint'],
      },
      right_leg: {
        type: 'symmetric_five_bar',
        mirror: 1,
        wheelJoint: 'right_wheel_joint',
        tendon: 'right_gas_spring',
        joints: ['right_hip_joint', 'right_knee_joint'],
      },
    },
    syncJoints: [
      'left_hip_joint',
      'left_knee_joint',
      'left_wheel_joint',
      'right_hip_joint',
      'right_knee_joint',
      'right_wheel_joint',
      'gimbal_yaw_joint',
      'gimbal_pitch_joint',
    ],
    kinematics: {
      canStrafe: false,
      canJump: true,
      thighLengthM: 0.21,
      calfLengthM: 0.248,
      wheelJoints: ['left_wheel_joint', 'right_wheel_joint'],
      lowLengthM: 0.14,
      middleLengthM: 0.22,
      highLengthM: 0.33,
    },
    mounts: {
      armor: [
        { id: 0, side: 'front', parentLink: 'base_link', localPosMj: [0.255848, 2e-5, -0.030718], outwardNormalMj: [0.9659258, 0, 0.258819] },
        { id: 1, side: 'left', parentLink: 'base_link', localPosMj: [0, 0.275762, -0.001721], outwardNormalMj: [0, 0.9659258, 0.258819] },
        { id: 2, side: 'back', parentLink: 'base_link', localPosMj: [-0.255848, 2e-5, -0.030718], outwardNormalMj: [-0.9659258, 0, 0.258819] },
        { id: 3, side: 'right', parentLink: 'base_link', localPosMj: [0, -0.275732, -0.001721], outwardNormalMj: [0, -0.9659258, 0.258819] },
      ],
      rearLed: { mountLink: 'base_link', localPosMm: [-208.572, 0.017, 68.691], inverted: true, tilt: 1, clearanceM: 0 },
      muzzle: { mountLink: 'gimbal_pitch_link', localPose: { xyz: [0.32, 0, 0] } },
      fpv: {
        mountLink: 'gimbal_pitch_link',
        cameraName: 'fpv',
        localPose: { xyz: [0.165, 0, 0.078], rpyDeg: [0, 0, 0] },
        fovDeg: 65.0,
        nearPlaneM: 0.04,
      },
      tpv: { distanceM: 1.65, heightOffsetM: 0.56, lookAheadHeightM: 0.34, fovDeg: 60.0, mountLink: 'base_link' },
      industrialCameras: [
        { id: 'aim', mountLink: 'gimbal_pitch_link', localPose: { xyz: [0.165, 0, 0.078] } },
      ],
      lidars: [
        { id: 'lidar', mountLink: 'gimbal_yaw_link', localPose: { xyz: [0, 0, 0.305] }, imuOffsetM: [0.011, 0.02329, -0.04412] },
      ],
    },
  },
  tunnel_sentry: {
    schemaVersion: 4,
    sortOrder: 10,
    chassisSummaryKey: 'roomModels.TunnelMc02',
    profileId: 'tunnel_sentry',
    displayNameKey: 'robotPackage.TunnelSentry',
    roles: ['Sentry', 'Infantry'],
    capabilitySlots: ['Chassis', 'Gimbal', 'Launcher17mm', 'Armor', 'Camera'],
    visualPath: 'model/robot.glb',
    materialsPath: 'model/materials.json',
    physicsPath: 'physics/mujoco.xml',
    coordinateConvention: 'mujoco_z_up',
    standingPose: {
      baseHeightM: 0.04965083,
      wheelRadiusM: 0.06505083,
      collisionRadiusM: 0.323,
      collisionHeightM: 0.383,
      bodyHeightM: 0.383,
      jointAnglesRad: {
        yaw1_joint: 0,
        pitch1_joint: 1.145,
        yaw2_joint: 1.57079633,
        pitch2_joint: -1.145,
      },
    },
    joints: {
      gimbalYaw: {
        link: 'yaw1_link',
        joint: 'yaw1_joint',
        axisMj: [0, 0, 1],
        offsetMj: [0, 0, 0.023],
        limited: false,
      },
      gimbalPitch: {
        link: 'pitch2_link',
        joint: 'pitch2_joint',
        axisMj: [1, 0, 0],
        offsetMj: [0.029524, 0.03592, 0.285771],
        limited: true,
        minDeg: -28,
        maxDeg: 28,
      },
    },
    directDrive: {
      maxSpeedMps: 4.2,
      accelMps2: 24.0,
      reverseBrakeMps2: 34.0,
      stopDecelMps2: 22.0,
      chassisFollowGain: 9.5,
      chassisFollowMaxRateRadS: 7.2,
      spinTopRateRadS: 9.0,
      spinTopAccelRadS2: 100.0,
      jumpVelocityMps: 0,
      gravityMps2: 14.0,
      maxStepHeightM: 0.13,
      maxSlopeDeg: 35.0,
      powerLimit: {
        enabled: false,
        maxPowerW: 80.0,
        maxAccelScale: 1.0,
        maxSpeedScale: 1.0,
      },
    },
    syncJoints: [
      'wheel_fl_joint',
      'wheel_fr_joint',
      'wheel_rl_joint',
      'wheel_rr_joint',
      'yaw1_joint',
      'pitch1_joint',
      'yaw2_joint',
      'pitch2_joint',
      'susp_fl_joint',
      'susp_fr_joint',
      'susp_rl_joint',
      'susp_rr_joint',
    ],
    kinematics: {
      canStrafe: true,
      canJump: false,
      selfCollision: false,
      wheelJoints: ['wheel_fl_joint', 'wheel_fr_joint', 'wheel_rl_joint', 'wheel_rr_joint'],
      fold: {
        smallYawJoint: 'yaw2_joint',
        pitchJoint: 'pitch1_joint',
        followerJoint: 'uwb_joint',
        foldedHeightM: 0.24,
        standingHeightM: 0.383,
        yawSafeRad: 0,
        pitchFoldRad: 0.1,
        yawRateRadS: 5,
        pitchRateRadS: 3,
        pitchStandingRad: 1.145,
        yawStandingRad: 1.57079633,
      },
    },
    mounts: {
      armor: [
        { id: 0, side: 'front', parentLink: 'base_link', localPosMj: [0.27688, 0.045, 0.04015], outwardNormalMj: [0.9659258, 0, 0.258819] },
        { id: 1, side: 'left', parentLink: 'base_link', localPosMj: [-0.045, 0.27688, 0.04015], outwardNormalMj: [0, 0.9659258, 0.258819] },
        { id: 2, side: 'back', parentLink: 'base_link', localPosMj: [-0.27688, 0.045, 0.04015], outwardNormalMj: [-0.9659258, 0, 0.258819] },
        { id: 3, side: 'right', parentLink: 'base_link', localPosMj: [-0.045, -0.27688, 0.04015], outwardNormalMj: [0, -0.9659258, 0.258819] },
      ],
      rearLed: { mountLink: 'yaw1_link', localPosMm: [-248.112, 0, 109.409], inverted: false, tilt: -1, clearanceM: 0 },
      muzzle: { mountLink: 'pitch2_link', localPose: { xyz: [0, -0.21, 0] } },
      fpv: {
        mountLink: 'pitch2_link',
        cameraName: 'fpv',
        localPose: { xyz: [0, -0.14, 0.0262], rpyDeg: [0, 0, -90] },
        fovDeg: 62,
        nearPlaneM: 0.04,
      },
      tpv: { mountLink: 'base_link', distanceM: 1.7, heightOffsetM: 0.54, lookAheadHeightM: 0.31, fovDeg: 60 },
      industrialCameras: [
        { id: 'aim', mountLink: 'pitch2_link', localPose: { xyz: [0, -0.14, 0.0262], rpyDeg: [0, 0, -90] } },
      ],
      lidars: [
        {
          id: 'lidar',
          mountLink: 'yaw1_link',
          localPose: { xyz: [0.0558, -0.1636, 0.1136], rpyDeg: [-15, 0, 180] },
          imuOffsetM: [0.011, 0.02329, -0.04412],
        },
      ],
    },
  },
};

export class RobotManifestRegistry {
  private readonly manifests = new Map<string, RobotManifest>();
  private readonly assetBaseUrl: string;

  constructor(assetBaseUrl = './assets') {
    this.assetBaseUrl = assetBaseUrl.replace(/\/+$/, '');
    for (const [id, manifest] of Object.entries(BUILTIN_MANIFESTS)) {
      const ecu = builtinEcus[`../../../assets/robots/${id}/ecu.json`];
      this.register({ ...manifest, ...readEcuManifest(ecu) });
    }
  }

  register(manifest: RobotManifest): void {
    this.manifests.set(manifest.profileId, structuredClone(manifest));
  }

  getSync(profileId: string): RobotManifest {
    const found = this.manifests.get(profileId);
    if (found) return found;
    const first = this.manifests.values().next().value;
    if (!first) {
      throw new Error(`No robot manifests registered; requested '${profileId}'.`);
    }
    return first;
  }

  has(profileId: string): boolean {
    return this.manifests.has(profileId);
  }

  listProfileIds(): string[] {
    return Array.from(this.manifests.keys());
  }

  async resolve(profileId: string): Promise<RobotManifest> {
    if (this.manifests.has(profileId)) {
      return this.manifests.get(profileId)!;
    }
    if (typeof fetch === 'function') {
      try {
        const url = `${this.assetBaseUrl}/robots/${encodeURIComponent(profileId)}/robot.json`;
        const resp = await fetch(url);
        if (resp.ok) {
          const json = (await resp.json()) as RobotManifest;
          if (json && json.profileId) {
            this.manifests.set(json.profileId, json);
            return json;
          }
        }
      } catch {
        // Fallback to registered manifest when offline or in headless test runs.
      }
    }
    return this.getSync(profileId);
  }
}

import { clamp, finiteOr } from './math.js';
import { createChassisState, resetChassisState, stepChassisDrive } from './chassis.js';
import { applyStandardGimbal } from './gimbal.js';
import { computeBalanceTorques } from './wheel_leg_balance.js';

export const actions = [];

/**
 * Generic fallback direct controller for body-only imported robot packages
 * that do not supply a `local/controller.js`.
 * Relies solely on generic `manifest.kinematics.canStrafe`, `manifest.kinematics.wheelJoints`,
 * `manifest.joints.gimbalYaw`, `manifest.joints.gimbalPitch`, and `manifest.standingPose`.
 */
export function create(ctx) {
  const manifest = ctx.manifest;
  const yawJoint = manifest.joints?.gimbalYaw?.joint ?? '';
  const pitchJoint = manifest.joints?.gimbalPitch?.joint ?? '';
  const minPitchDeg = finiteOr(manifest.joints?.gimbalPitch?.minDeg, -30);
  const maxPitchDeg = finiteOr(manifest.joints?.gimbalPitch?.maxDeg, 30);
  const wheelCount = Array.isArray(manifest.kinematics?.wheelJoints) ? manifest.kinematics.wheelJoints.length : 4;
  const twoWheelBalance = wheelCount <= 2;

  const specialJoints = new Set([yawJoint, pitchJoint, ...(manifest.kinematics?.wheelJoints ?? [])]);
  const holdJoints = Object.entries(manifest.standingPose?.jointAnglesRad ?? {})
    .filter(([name, angle]) => !specialJoints.has(name) && Number.isFinite(angle));

  if (twoWheelBalance) {
    ctx.configureBaseHousingContact({ condim: 6, minSolref: 0.016, minRollingFriction: 0.16 });
  }

  const chassis = createChassisState();

  return {
    reset(_init, api) {
      resetChassisState(chassis);
      api.setMeta({
        isFolded: false,
        unfoldBlocked: false,
        foldActive: false,
        legHeightM: finiteOr(manifest.standingPose?.baseHeightM, 0.2),
        jumpBuffered: false,
      });
    },

    step(state, input, api) {
      for (const [joint, target] of holdJoints) {
        const q = api.getJointQpos(joint);
        const qd = api.getJointQvel(joint);
        api.setCtrl(joint, clamp(120 * (target - q) - 10 * qd, -40, 40));
      }

      const cmd = stepChassisDrive(chassis, state, input, api, {
        manifest,
        canStrafe: Boolean(manifest.kinematics?.canStrafe),
        computeExtraWrench: (c) => {
          if (!twoWheelBalance) return { tauXBody: 0, tauYBody: 0, liftN: 0, driveArm: 0.085 };
          const bal = computeBalanceTorques(
            c.rm,
            c.wxB,
            c.wyB,
            c.pitchUp,
            c.rollRight,
            state.supportLoadN,
            state.totalMassKg,
          );
          return {
            tauXBody: bal.tauXBody,
            tauYBody: bal.tauYBody,
            liftN: 0,
            driveArm: c.baseComZ - c.subtreeComZ,
          };
        },
      });

      applyStandardGimbal(state, input, api, {
        yawJoint,
        pitchJoint,
        minPitchDeg,
        maxPitchDeg,
        rm: cmd.rm,
        yaw: cmd.yaw,
        targetYaw: cmd.targetYaw,
        turn: cmd.turn,
        isSpinning: cmd.isSpinning,
        wxB: cmd.wxB,
        wyB: cmd.wyB,
        wzB: cmd.wzB,
      });

      api.setMeta({
        isFolded: false,
        unfoldBlocked: false,
        foldActive: false,
        legHeightM: finiteOr(manifest.standingPose?.baseHeightM, 0.2),
        jumpBuffered: false,
      });
    },
  };
}

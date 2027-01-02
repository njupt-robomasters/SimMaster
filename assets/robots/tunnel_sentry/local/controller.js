import { finiteOr } from 'shared/controllers/math.js';
import { createChassisState, resetChassisState, stepChassisDrive } from 'shared/controllers/chassis.js';
import {
  computeDualYawFoldCommand,
  createFoldState,
  resetFoldState,
} from 'shared/controllers/dual_yaw_fold.js';

export const actions = [
  {
    id: 'fold',
    label: { 'zh-CN': '折叠', 'en-US': 'Fold' },
    kind: 'trigger',
    defaultKey: 'KeyE',
    mobileIcon: 'fold',
    group: 'fold',
  },
  {
    id: 'unfold',
    label: { 'zh-CN': '展开', 'en-US': 'Unfold' },
    kind: 'trigger',
    defaultKey: 'KeyQ',
    mobileIcon: 'unfold',
    group: 'fold',
    initialActive: true,
  },
];

export function create(ctx) {
  const manifest = ctx.manifest;
  const foldGeometry = manifest.kinematics.fold;
  const yawJoint = manifest.joints.gimbalYaw.joint;
  const pitchJoint = manifest.joints.gimbalPitch.joint;
  const minPitchDeg = finiteOr(manifest.joints.gimbalPitch.minDeg, -28);
  const maxPitchDeg = finiteOr(manifest.joints.gimbalPitch.maxDeg, 28);

  ctx.registerGuardedJoints([
    foldGeometry.smallYawJoint,
    foldGeometry.pitchJoint,
    foldGeometry.followerJoint,
    yawJoint,
    pitchJoint,
  ]);
  if (foldGeometry.followerJoint) {
    ctx.publishJoint(foldGeometry.followerJoint);
  }

  const chassis = createChassisState();
  const fold = createFoldState(foldGeometry);

  return {
    reset(init, api) {
      resetChassisState(chassis);
      resetFoldState(fold, foldGeometry);
      const pitchRad = finiteOr(init?.pitchRad, 0);
      api.setJointQpos(foldGeometry.smallYawJoint, foldGeometry.yawStandingRad);
      api.setJointQpos(foldGeometry.pitchJoint, foldGeometry.pitchStandingRad);
      if (foldGeometry.followerJoint) {
        api.setJointQpos(foldGeometry.followerJoint, -foldGeometry.pitchStandingRad);
      }
      api.setJointQpos(pitchJoint, -pitchRad - foldGeometry.pitchStandingRad);
      api.setMeta({
        isFolded: false,
        unfoldBlocked: false,
        foldActive: false,
        legHeightM: finiteOr(manifest.standingPose.baseHeightM, 0.05),
        jumpBuffered: false,
      });
    },

    step(state, input, api) {
      const acts = input.actions ?? {};
      const triggers = input.triggers ?? [];

      let wantFold = fold.wantFold;
      if (triggers.includes('fold') || acts.fold) wantFold = true;
      else if (triggers.includes('unfold') || acts.unfold) wantFold = false;

      const cmd = stepChassisDrive(chassis, state, input, api, {
        manifest,
        canStrafe: true,
        tauXBody: 0,
        tauYBody: 0,
        liftN: 0,
        driveArm: 0.085,
      });

      computeDualYawFoldCommand(fold, foldGeometry, state, input, api, {
        yawJoint,
        pitchJoint,
        minPitchDeg,
        maxPitchDeg,
        wantFold,
        rm: cmd.rm,
        yaw: cmd.yaw,
      });
    },
  };
}

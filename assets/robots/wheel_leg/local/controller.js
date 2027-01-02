import { finiteOr } from 'shared/controllers/math.js';
import { createChassisState, resetChassisState, stepChassisDrive } from 'shared/controllers/chassis.js';
import { applyStandardGimbal } from 'shared/controllers/gimbal.js';
import {
  computeBalanceTorques,
  createWheelLegState,
  resetWheelLegState,
  stepBufferedJump,
  stepLegSuspension,
} from 'shared/controllers/wheel_leg_balance.js';

export const actions = [
  {
    id: 'jump',
    label: { 'zh-CN': '跳跃', 'en-US': 'Jump' },
    kind: 'trigger',
    defaultKey: 'KeyE',
    mobileIcon: 'jump',
  },
  {
    id: 'leg_low',
    label: { 'zh-CN': '低腿', 'en-US': 'Low' },
    kind: 'trigger',
    defaultKey: 'KeyZ',
    mobileIcon: 'leg-low',
    group: 'stance',
    initialActive: true,
  },
  {
    id: 'leg_mid',
    label: { 'zh-CN': '中腿', 'en-US': 'Mid' },
    kind: 'trigger',
    defaultKey: 'KeyX',
    mobileIcon: 'leg-mid',
    group: 'stance',
  },
  {
    id: 'leg_high',
    label: { 'zh-CN': '高腿', 'en-US': 'High' },
    kind: 'trigger',
    defaultKey: 'KeyC',
    mobileIcon: 'leg-high',
    group: 'stance',
  },
];

export function create(ctx) {
  const manifest = ctx.manifest;
  const kin = manifest.kinematics;
  const lowLengthM = finiteOr(kin.lowLengthM, 0.14);
  const middleLengthM = finiteOr(kin.middleLengthM, 0.22);
  const highLengthM = finiteOr(kin.highLengthM, 0.33);
  const thighLengthM = finiteOr(kin.thighLengthM, 0.21);
  const calfLengthM = finiteOr(kin.calfLengthM, 0.248);

  const legs = [];
  for (const tx of Object.values(manifest.transmissions ?? {})) {
    if (tx.type !== 'symmetric_five_bar') continue;
    if (tx.tendon) ctx.disableTendon(tx.tendon);
    legs.push({ hipJoint: tx.joints[0], kneeJoint: tx.joints[1] });
  }
  ctx.configureBaseHousingContact({ condim: 6, minSolref: 0.016, minRollingFriction: 0.16 });

  const yawJoint = manifest.joints.gimbalYaw.joint;
  const pitchJoint = manifest.joints.gimbalPitch.joint;
  const minPitchDeg = finiteOr(manifest.joints.gimbalPitch.minDeg, -34);
  const maxPitchDeg = finiteOr(manifest.joints.gimbalPitch.maxDeg, 34);

  const chassis = createChassisState();
  const wl = createWheelLegState(lowLengthM);
  let prevJumpHeld = false;

  return {
    reset(_init, api) {
      resetChassisState(chassis);
      resetWheelLegState(wl, lowLengthM);
      prevJumpHeld = false;
      api.setMeta({
        isFolded: false,
        unfoldBlocked: false,
        foldActive: false,
        legHeightM: lowLengthM,
        jumpBuffered: false,
      });
    },

    step(state, input, api) {
      const acts = input.actions ?? {};
      const triggers = input.triggers ?? [];

      // Resolve latched 3-level stance from action state / triggers
      if (triggers.includes('leg_high') || acts.leg_high) wl.stance = 'high';
      else if (triggers.includes('leg_mid') || acts.leg_mid) wl.stance = 'middle';
      else if (triggers.includes('leg_low') || acts.leg_low) wl.stance = 'low';

      const jumpHeld = Boolean(acts.jump);
      const jumpTriggered = triggers.includes('jump');
      const jumpEdge = state.isFirstSubstep && (jumpTriggered || jumpHeld);
      if (state.isFirstSubstep) prevJumpHeld = jumpHeld;

      const jumpRes = stepBufferedJump(wl, state, input, api, {
        canJump: Boolean(kin.canJump),
        isSpinning: chassis.isSpinning,
        jumpHeld,
        jumpEdge,
      });

      // Refresh grounded/traction flags if jump impulse just launched the chassis
      const driveState = jumpRes.jumped
        ? { ...state, isGrounded: false, supportLoadN: 0, wheelLoadN: 0, traction: 0 }
        : state;

      const cmd = stepChassisDrive(chassis, driveState, input, api, {
        manifest,
        canStrafe: false,
        computeExtraWrench: (c) => {
          const liftN = legs.length > 0
            ? finiteOr(
                stepLegSuspension(wl, wl.stance, driveState, api, {
                  lowLengthM,
                  middleLengthM,
                  highLengthM,
                  thighLengthM,
                  calfLengthM,
                  legs,
                }),
                0,
              )
            : 0;
          const bal = computeBalanceTorques(
            c.rm,
            c.wxB,
            c.wyB,
            c.pitchUp,
            c.rollRight,
            driveState.supportLoadN,
            driveState.totalMassKg,
          );
          return {
            tauXBody: bal.tauXBody,
            tauYBody: bal.tauYBody,
            liftN,
            driveArm: c.baseComZ - c.subtreeComZ,
          };
        },
      });

      applyStandardGimbal(driveState, input, api, {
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
        legHeightM: wl.legLength,
        jumpBuffered: jumpRes.jumpBuffered,
      });
    },
  };
}

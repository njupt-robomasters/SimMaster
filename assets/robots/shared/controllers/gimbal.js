import { DEG_TO_RAD, TWO_PI, clamp, finiteOr, ieeeRemainder, wrapAngleRad } from './math.js';

/**
 * Projects a world-frame sight ray (worldYawRad, targetPitchRad) into the chassis body frame,
 * returning target relative gimbal yaw and MuJoCo pitch angle (negative pitch = barrel up).
 */
export function computeLocalSightTarget(rm, worldYawRad, targetPitchRad) {
  const cosPitch = Math.cos(targetPitchRad);
  const sinPitch = Math.sin(targetPitchRad);
  const sightX = Math.cos(worldYawRad) * cosPitch;
  const sightY = Math.sin(worldYawRad) * cosPitch;
  const localX = rm[0] * sightX + rm[3] * sightY + rm[6] * sinPitch;
  const localY = rm[1] * sightX + rm[4] * sightY + rm[7] * sinPitch;
  const localZ = rm[2] * sightX + rm[5] * sightY + rm[8] * sinPitch;
  return {
    relYawRad: finiteOr(Math.atan2(localY, localX), 0),
    pitchMjRad: finiteOr(-Math.asin(clamp(localZ, -1, 1)), 0),
  };
}

/**
 * Standard single-yaw / single-pitch world-stabilized gimbal PD controller.
 */
export function applyStandardGimbal(state, input, api, options) {
  const yawJoint = options.yawJoint;
  const pitchJoint = options.pitchJoint;
  if (!input.gimbalPowered) {
    if (yawJoint) api.setCtrl(yawJoint, 0);
    if (pitchJoint) api.setCtrl(pitchJoint, 0);
    return;
  }

  const minPitch = finiteOr(options.minPitchDeg, -30) * DEG_TO_RAD;
  const maxPitch = finiteOr(options.maxPitchDeg, 30) * DEG_TO_RAD;
  const targetPitchRad = clamp(finiteOr(input.gimbalPitchRad, 0), minPitch, maxPitch);
  const worldYawRad = finiteOr(input.gimbalWorldYawRad, options.yaw);
  const { relYawRad, pitchMjRad } = computeLocalSightTarget(options.rm, worldYawRad, targetPitchRad);

  if (yawJoint) {
    const curYaw = api.getJointQpos(yawJoint);
    const curYawVel = api.getJointQvel(yawJoint);
    const yawError = ieeeRemainder(relYawRad - curYaw, TWO_PI);
    if (
      state.isGrounded &&
      !options.isSpinning &&
      (options.turn !== 0 || Math.abs(wrapAngleRad(options.targetYaw - options.yaw)) < 0.001)
    ) {
      api.setJointQpos(yawJoint, curYaw + yawError);
      api.setJointQvel(yawJoint, 0);
      api.setCtrl(yawJoint, 0);
    } else {
      api.setCtrl(yawJoint, clamp(22 * yawError - 1.6 * (curYawVel + options.wzB), -6, 6));
    }
  }

  if (pitchJoint) {
    const curPitch = api.getJointQpos(pitchJoint);
    const curPitchVel = api.getJointQvel(pitchJoint);
    const curRelYaw = yawJoint ? api.getJointQpos(yawJoint) : 0;
    const pitchError = pitchMjRad - curPitch;
    const pitchRate = curPitchVel + options.wyB * Math.cos(curRelYaw) - options.wxB * Math.sin(curRelYaw);
    api.setCtrl(pitchJoint, clamp(24 * pitchError - 1.8 * pitchRate, -6, 6));
  }
}

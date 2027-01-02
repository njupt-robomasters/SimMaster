import { DEG_TO_RAD, TWO_PI, clamp, finiteOr, ieeeRemainder, moveToward } from './math.js';
import { computeLocalSightTarget } from './gimbal.js';

export function createFoldState(geometry) {
  return {
    yawRad: geometry.yawStandingRad,
    pitchRad: geometry.pitchStandingRad,
    folded: false,
    wantFold: false,
    foldActive: false,
    unfoldBlocked: false,
  };
}

export function resetFoldState(fs, geometry) {
  fs.yawRad = geometry.yawStandingRad;
  fs.pitchRad = geometry.pitchStandingRad;
  fs.folded = false;
  fs.wantFold = false;
  fs.foldActive = false;
  fs.unfoldBlocked = false;
}

/**
 * Dual-yaw fold sequence driver:
 * - Folding: align small yaw to safe angle first, then lower fold pitch.
 * - Unfolding: raise fold pitch to standing angle first, then restore small yaw.
 */
export function stepDualYawFoldDriver(foldState, geometry, fold, dt) {
  let yaw = foldState.yawRad;
  let pitch = foldState.pitchRad;
  if (fold) {
    yaw = moveToward(yaw, geometry.yawSafeRad, geometry.yawRateRadS * dt);
    if (Math.abs(yaw - geometry.yawSafeRad) < 0.001) {
      pitch = moveToward(pitch, geometry.pitchFoldRad, geometry.pitchRateRadS * dt);
    }
  } else {
    pitch = moveToward(pitch, geometry.pitchStandingRad, geometry.pitchRateRadS * dt);
    if (Math.abs(pitch - geometry.pitchStandingRad) < 0.001) {
      yaw = moveToward(yaw, geometry.yawStandingRad, geometry.yawRateRadS * dt);
    }
  }
  const folded =
    Math.abs(pitch - geometry.pitchFoldRad) < 0.001 &&
    Math.abs(yaw - geometry.yawSafeRad) < 0.001;
  return { yawRad: yaw, pitchRad: pitch, folded };
}

/**
 * Steps dual-yaw fold + compensating world-stabilized gimbal via core guarded joint projection.
 */
export function computeDualYawFoldCommand(fs, geometry, state, input, api, options) {
  fs.unfoldBlocked = false;
  if (!input.gimbalPowered) {
    api.zeroAllActuators();
    api.setMeta({ isFolded: fs.folded, unfoldBlocked: false, foldActive: fs.foldActive });
    return;
  }

  if (options.wantFold !== undefined) fs.wantFold = Boolean(options.wantFold);
  if (fs.wantFold) fs.foldActive = true;

  const inTunnel = fs.foldActive && state.inLowProfileTunnel;
  const minPitch = finiteOr(options.minPitchDeg, -30) * DEG_TO_RAD;
  const maxPitch = finiteOr(options.maxPitchDeg, 30) * DEG_TO_RAD;
  const targetPitchRad = inTunnel ? 0 : clamp(finiteOr(input.gimbalPitchRad, 0), minPitch, maxPitch);
  const worldYawRad = finiteOr(input.gimbalWorldYawRad, options.yaw);
  const { relYawRad, pitchMjRad } = computeLocalSightTarget(options.rm, worldYawRad, targetPitchRad);

  const curPitch = api.getJointQpos(geometry.pitchJoint);
  const next = inTunnel && !fs.wantFold && !fs.folded
    ? { yawRad: fs.yawRad, pitchRad: curPitch, folded: fs.folded }
    : stepDualYawFoldDriver(fs, geometry, fs.wantFold || inTunnel, state.dt);

  const yawJoint = options.yawJoint;
  const pitchJoint = options.pitchJoint;
  const currentYaw = api.getJointQpos(yawJoint);
  const yaw1 = relYawRad + geometry.yawStandingRad - next.yawRad;
  const yawTarget = currentYaw + ieeeRemainder(yaw1 - currentYaw, TWO_PI);
  const pitchTarget = pitchMjRad - next.pitchRad;

  const targets = [
    { joint: geometry.smallYawJoint, value: next.yawRad },
    { joint: geometry.pitchJoint, value: next.pitchRad },
    { joint: geometry.followerJoint, value: -next.pitchRad },
    { joint: yawJoint, value: yawTarget },
    { joint: pitchJoint, value: pitchTarget },
  ];

  const atStanding =
    Math.abs(next.yawRad - geometry.yawStandingRad) < 1e-6 &&
    Math.abs(next.pitchRad - geometry.pitchStandingRad) < 1e-6 &&
    Math.abs(fs.yawRad - geometry.yawStandingRad) < 1e-6 &&
    Math.abs(fs.pitchRad - geometry.pitchStandingRad) < 1e-6;

  const accepted = api.projectGuardedJoints(targets, {
    active: fs.foldActive || fs.wantFold || !atStanding,
  });

  if (accepted) {
    fs.yawRad = next.yawRad;
    fs.pitchRad = next.pitchRad;
    fs.folded = next.folded;
  } else {
    const actualYaw = api.getJointQpos(geometry.smallYawJoint);
    const actualPitch = api.getJointQpos(geometry.pitchJoint);
    fs.yawRad = actualYaw;
    fs.pitchRad = actualPitch;
    fs.folded =
      Math.abs(actualYaw - geometry.yawSafeRad) < 0.001 &&
      Math.abs(actualPitch - geometry.pitchFoldRad) < 0.001;
  }

  fs.unfoldBlocked = !fs.wantFold && fs.foldActive && (inTunnel || !accepted);
  if (
    accepted &&
    !fs.wantFold &&
    next.yawRad === geometry.yawStandingRad &&
    next.pitchRad === geometry.pitchStandingRad
  ) {
    fs.foldActive = false;
  }

  api.setJointQvel(geometry.smallYawJoint, 0);
  api.setJointQvel(geometry.pitchJoint, 0);
  if (geometry.followerJoint) api.setJointQvel(geometry.followerJoint, 0);
  api.setJointQvel(yawJoint, 0);
  api.setJointQvel(pitchJoint, 0);
  api.zeroAllActuators();

  api.setMeta({
    isFolded: fs.folded,
    unfoldBlocked: fs.unfoldBlocked,
    foldActive: fs.foldActive,
  });
}

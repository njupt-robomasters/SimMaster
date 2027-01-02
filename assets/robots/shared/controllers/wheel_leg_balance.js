import { clamp, finiteOr } from './math.js';

const DEFAULT_JUMP_HEIGHT_M = 0.4;

export function createWheelLegState(lowLen = 0.14) {
  return {
    legLength: lowLen,
    legDriveRateMps: 0,
    coyoteTimer: 0,
    jumpBufferTimer: 0,
    stance: 'low',
  };
}

export function resetWheelLegState(wl, lowLen = 0.14) {
  wl.legLength = lowLen;
  wl.legDriveRateMps = 0;
  wl.coyoteTimer = 0;
  wl.jumpBufferTimer = 0;
  wl.stance = 'low';
}

/**
 * Buffered jump & landing-settling helper for 2-wheel balance wheel-leg robots.
 * Lets legs damp pitch/roll and load wheels before spending a queued jump.
 */
export function stepBufferedJump(wl, state, input, api, options) {
  const dt = state.dt;
  const jumpHeld = Boolean(options.jumpHeld);
  const jumpEdge = Boolean(options.jumpEdge);

  let settling = false;
  if (state.isGrounded && wl.jumpBufferTimer > 0) {
    const tiltRateLimit = options.isSpinning ? Math.max(0.25, Math.abs(state.wzB) * 0.06) : 0.25;
    settling = (jumpHeld && state.traction < 0.5) || Math.hypot(state.wxB, state.wyB) > tiltRateLimit;
  }

  const height = finiteOr(input.jumpHeightM, DEFAULT_JUMP_HEIGHT_M);
  const enabled = Boolean(options.canJump) && state.driveActive;
  wl.coyoteTimer = state.isGrounded && !settling ? 0.08 : Math.max(0, wl.coyoteTimer - dt);

  if (!enabled || height <= 0) {
    wl.jumpBufferTimer = 0;
    return { jumped: false, jumpBuffered: false };
  }

  wl.jumpBufferTimer = jumpEdge ? 0.09 : Math.max(0, wl.jumpBufferTimer - dt);
  if (wl.jumpBufferTimer <= 0 || wl.coyoteTimer <= 0) {
    return { jumped: false, jumpBuffered: wl.jumpBufferTimer > 0 };
  }

  wl.coyoteTimer = 0;
  wl.jumpBufferTimer = 0;
  const jumpSpeed = Math.sqrt(2 * 9.81 * clamp(height, 0.05, 1.2));
  const jumped = api.applyJumpImpulse(jumpSpeed);
  return { jumped, jumpBuffered: false };
}

/**
 * 3-level wheel-leg five-bar suspension kinematics (0.14 / 0.22 / 0.33 m).
 * Applies hip/knee PD + gravity feedforward torques and returns vertical body lift force (N).
 */
export function stepLegSuspension(wl, stance, state, api, options) {
  const dt = state.dt;
  const lowLen = finiteOr(options.lowLengthM, 0.14);
  const midLen = finiteOr(options.middleLengthM, 0.22);
  const highLen = finiteOr(options.highLengthM, 0.33);
  const thigh = finiteOr(options.thighLengthM, 0.21);
  const calf = finiteOr(options.calfLengthM, 0.248);

  const previous = clamp(finiteOr(wl.legLength, lowLen), lowLen, highLen);
  const previousRate = finiteOr(wl.legDriveRateMps, 0);
  const target = stance === 'high' ? highLen : stance === 'middle' ? midLen : lowLen;

  const acceleration = 40;
  const dv = acceleration * dt;
  const remaining = target - previous;
  const brakeAccel = remaining > 0 ? 7 : acceleration;
  const dvBrake = brakeAccel * dt;
  const brakeSpeed = Math.sqrt(2 * brakeAccel * Math.abs(remaining) + (dvBrake * dvBrake) / 4) - dvBrake / 2;
  const desiredRate = Math.sign(remaining) * Math.min(1.18, Math.max(0, brakeSpeed));
  const rate = clamp(desiredRate, previousRate - dv, previousRate + dv);
  const length = clamp(previous + rate * dt, lowLen, highLen);
  wl.legLength = length;
  wl.legDriveRateMps = (length - previous) / dt;

  const hipAngleFn = (d) =>
    Math.acos(clamp((thigh * thigh + d * d - calf * calf) / (2 * thigh * d), -1, 1));
  const kneeAngleFn = (d) =>
    Math.acos(clamp((thigh * thigh + calf * calf - d * d) / (2 * thigh * calf), -1, 1));

  const hipAngle = hipAngleFn(length);
  const hip = hipAngle - hipAngleFn(lowLen);
  const kneeAngle = kneeAngleFn(length);
  const knee = kneeAngle - kneeAngleFn(lowLen);

  const unsprungMassKg = 1.4;
  const load = state.isGrounded
    ? 0.5 * (state.totalMassKg - unsprungMassKg) * 9.81 * thigh * Math.sin(hipAngle)
    : 0;
  const kneeRate = (kneeAngle - kneeAngleFn(previous)) / dt;
  const hipRate = (hipAngle - hipAngleFn(previous)) / dt;

  for (const leg of options.legs) {
    if (leg.kneeJoint) {
      const q = api.getJointQpos(leg.kneeJoint);
      const qd = api.getJointQvel(leg.kneeJoint);
      api.setCtrl(leg.kneeJoint, clamp(220 * (knee - q) + 14 * (kneeRate - qd) + load, -40, 40));
    }
    if (leg.hipJoint) {
      const q = api.getJointQpos(leg.hipJoint);
      const qd = api.getJointQvel(leg.hipJoint);
      api.setCtrl(leg.hipJoint, clamp(180 * (hip - q) + 9 * (hipRate - qd), -40, 40));
    }
  }

  return ((state.totalMassKg - unsprungMassKg) * (wl.legDriveRateMps - previousRate)) / dt;
}

/**
 * 2-wheel roly-poly upright balance PD stabilizer in body frame.
 * Recovers around the shortest tilt axis, including landings past vertical.
 */
export function computeBalanceTorques(rm, wxB, wyB, pitchUp, rollRight, supportLoadN, totalMassKg) {
  if (!(supportLoadN > 0)) return { tauXBody: 0, tauYBody: 0 };
  const sinTilt = Math.hypot(rm[6], rm[7]);
  const scale = sinTilt > 1e-8 ? Math.atan2(sinTilt, rm[8]) / sinTilt : 0;
  const tiltX = scale ? -rm[7] * scale : -rollRight;
  const tiltY = scale ? rm[6] * scale : pitchUp;
  const weight = totalMassKg * 9.81;
  const balance = Math.min(1, supportLoadN / weight);
  return {
    tauXBody: balance * clamp(600 * tiltX - 85 * wxB, -210, 210),
    tauYBody: balance * clamp(600 * tiltY - 85 * wyB, -210, 210),
  };
}

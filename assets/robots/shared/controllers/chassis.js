import { TWO_PI, clamp, finiteOr, ieeeRemainder, moveToward, quatToRotMat } from './math.js';

export const DEFAULT_WHEEL_FRICTION = 0.9;
export const TIRE_LOAD_RAMP_SEC = 0.03;

const DEFAULT_MOVE_SPEED_MPS = 3.5;
const DEFAULT_SPIN_RATE_RAD_S = 12.5;
const DEFAULT_MOVE_ACCEL_MPS2 = 24.0;
const DEFAULT_SPIN_ACCEL_RAD_S2 = 100.0;

export function createChassisState() {
  return {
    isSpinning: false,
    spinDirection: 0,
    followYawRateRadS: 0,
    airborneSec: 0,
    spinBrakeSec: 0,
  };
}

export function resetChassisState(ch) {
  ch.isSpinning = false;
  ch.spinDirection = 0;
  ch.followYawRateRadS = 0;
  ch.airborneSec = 0;
  ch.spinBrakeSec = 0;
}

/**
 * Reusable differential (follow-wheel) AND omnidirectional (strafe) chassis controller.
 * Computes desired world traction force, yaw torque, and kinematic yaw follow while
 * delegating energy-capped wrench application to core `api.applyChassisDrive(...)`.
 */
export function computeChassisCommand(ch, state, input, api, options) {
  const dt = state.dt;
  const manifest = options.manifest;
  const cfg = manifest.directDrive;
  const canStrafe = options.canStrafe !== undefined ? Boolean(options.canStrafe) : Boolean(manifest.kinematics.canStrafe);
  const followWheels = !canStrafe;
  const driveActive = state.driveActive;

  const effectiveSpinRate = Math.max(
    0,
    finiteOr(input.spinRateRadS, finiteOr(cfg.spinTopRateRadS, DEFAULT_SPIN_RATE_RAD_S)),
  );
  const effectiveMoveSpeed = Math.max(
    0,
    finiteOr(input.maxSpeedMps, finiteOr(cfg.maxSpeedMps, DEFAULT_MOVE_SPEED_MPS)),
  );
  const effectiveSpinAccel = Math.max(
    5,
    finiteOr(input.spinAccelRadS2, finiteOr(cfg.spinTopAccelRadS2, DEFAULT_SPIN_ACCEL_RAD_S2)),
  );
  const maxFollowRate = Math.max(finiteOr(cfg.chassisFollowMaxRateRadS, 14), effectiveSpinRate, 12);
  const mu = clamp(finiteOr(input.wheelFriction, DEFAULT_WHEEL_FRICTION), 0.01, 3.0);

  const wasSpinning = ch.isSpinning;
  const requestedDir = !driveActive
    ? 0
    : input.spinDirection !== undefined
      ? input.spinDirection
      : input.spinTop
        ? 1
        : 0;
  ch.isSpinning = effectiveSpinRate > 0 && requestedDir !== 0;
  ch.spinDirection = ch.isSpinning ? requestedDir : 0;

  let inFwd = driveActive ? clamp(finiteOr(input.moveForward, 0), -1, 1) : 0;
  let inRight = driveActive ? clamp(finiteOr(input.moveRight, 0), -1, 1) : 0;
  const gimbalWorldYawRad = finiteOr(input.gimbalWorldYawRad, 0);
  let targetYaw = gimbalWorldYawRad;
  if (followWheels && !ch.isSpinning && Math.abs(inRight) > 0.01) {
    targetYaw -= Math.sign(inRight) * (Math.PI * 0.5);
    inFwd = Math.abs(inRight);
    inRight = 0;
  }

  const wishLen = Math.hypot(inFwd, inRight);
  const hasMove = effectiveMoveSpeed > 0 && wishLen > 0.01;

  if (!state.isGrounded) {
    ch.airborneSec += dt;
  } else {
    if (ch.airborneSec >= TIRE_LOAD_RAMP_SEC) ch.spinBrakeSec = TIRE_LOAD_RAMP_SEC;
    ch.airborneSec = 0;
    if (ch.isSpinning) ch.spinBrakeSec = Math.max(0, ch.spinBrakeSec - dt);
    else if (Math.abs(state.wzB) <= 0.5) ch.spinBrakeSec = 0;
  }

  let turn = 0;
  if (!driveActive || ch.isSpinning) {
    ch.followYawRateRadS = 0;
  } else if (state.isGrounded && ch.spinBrakeSec === 0) {
    const res = api.followYawKinematic(
      targetYaw,
      hasMove && !wasSpinning,
      mu,
      dt,
      effectiveSpinAccel,
      maxFollowRate,
      ch.followYawRateRadS,
    );
    turn = res.appliedDelta;
    ch.followYawRateRadS = res.nextFollowYawRateRadS;
  } else {
    ch.followYawRateRadS = moveToward(ch.followYawRateRadS, 0, effectiveSpinAccel * dt);
  }

  const pose = turn !== 0 ? api.readChassisKinematics() : state;
  const rm = quatToRotMat(
    finiteOr(pose.qw, 1),
    finiteOr(pose.qx, 0),
    finiteOr(pose.qy, 0),
    finiteOr(pose.qz, 0),
  );
  const yaw = Math.atan2(rm[3], rm[0]);
  const pitchUp = Math.asin(clamp(rm[6], -1.0, 1.0));
  const rollRight = Math.atan2(rm[7], rm[8]);

  const moveRefYaw = followWheels && !ch.isSpinning ? yaw : gimbalWorldYawRad;
  const yawAlignRem = Math.abs(ieeeRemainder(targetYaw - yaw, TWO_PI));
  const alignDriveScale =
    followWheels && !ch.isSpinning && yawAlignRem > 0.05
      ? clamp(Math.cos(yawAlignRem), 0, 1)
      : 1;
  const fwdX = Math.cos(moveRefYaw);
  const fwdY = Math.sin(moveRefYaw);
  const normDenom = Math.max(1, wishLen);
  const wishX = ((fwdX * inFwd + fwdY * inRight) / normDenom) * alignDriveScale;
  const wishY = ((fwdY * inFwd - fwdX * inRight) / normDenom) * alignDriveScale;

  let curVx = finiteOr(pose.vx, 0);
  let curVy = finiteOr(pose.vy, 0);
  const wxB = finiteOr(pose.wxB, 0);
  const wyB = finiteOr(pose.wyB, 0);
  const wzB = finiteOr(pose.wzB, 0);

  let lateralBrakeEnabled = false;
  let lateralAxisX = fwdX;
  let lateralAxisY = fwdY;
  if (!ch.isSpinning && state.isGrounded && state.wallGraceSeconds <= 0 && (hasMove || followWheels)) {
    lateralBrakeEnabled = true;
    if (hasMove && !followWheels) {
      const norm = Math.hypot(wishX, wishY);
      if (norm > 1e-6) {
        lateralAxisX = wishX / norm;
        lateralAxisY = wishY / norm;
      }
    }
    const brake = (curVy * lateralAxisX - curVx * lateralAxisY) * (1 - Math.exp((-mu * dt * state.traction) / 0.004));
    curVx += brake * lateralAxisY;
    curVy -= brake * lateralAxisX;
  }

  const targetWz = ch.spinDirection * effectiveSpinRate;
  const maxYawTorque = state.yawInertiaKgM2 * effectiveSpinAccel * state.effectiveAccelScale;
  let tauZBody = clamp(
    (state.yawInertiaKgM2 * (targetWz - wzB)) / 0.012,
    -maxYawTorque,
    maxYawTorque,
  );
  if (state.wallGraceSeconds > 0 && tauZBody * targetWz > 0) tauZBody *= 0.12;

  const mass = state.totalMassKg;
  const maxSpeed = effectiveMoveSpeed * state.effectiveSpeedScale;
  const fxW = (mass * ((hasMove ? wishX * maxSpeed : 0) - curVx)) / 0.012;
  const fyW = (mass * ((hasMove ? wishY * maxSpeed : 0) - curVy)) / 0.012;

  const moveAccel = Math.max(
    0.5,
    finiteOr(input.moveAccelMps2, finiteOr(cfg.accelMps2, DEFAULT_MOVE_ACCEL_MPS2)),
  );
  let rate = hasMove ? moveAccel : cfg.stopDecelMps2;
  const opposingSpeed = -(wishX * curVx + wishY * curVy);
  if (hasMove && opposingSpeed > 0) {
    rate = Math.min(cfg.reverseBrakeMps2, Math.max(moveAccel, opposingSpeed / dt));
  }
  const maxForce = mass * rate * state.effectiveAccelScale;

  return {
    fxW,
    fyW,
    tauZBody,
    maxForce,
    maxYawTorque,
    maxSpeed,
    wishX,
    wishY,
    hasMove,
    mu,
    lateralBrakeEnabled,
    lateralAxisX,
    lateralAxisY,
    turn,
    yaw,
    targetYaw,
    pitchUp,
    rollRight,
    rm,
    wxB,
    wyB,
    wzB,
    baseComZ: pose.baseComZ,
    subtreeComZ: pose.subtreeComZ,
    isSpinning: ch.isSpinning,
  };
}

export function stepChassisDrive(ch, state, input, api, options) {
  const cmd = computeChassisCommand(ch, state, input, api, options);
  const extra = typeof options.computeExtraWrench === 'function' ? options.computeExtraWrench(cmd) : options;
  api.applyChassisDrive({
    fxW: cmd.fxW,
    fyW: cmd.fyW,
    tauXBody: finiteOr(extra?.tauXBody, 0),
    tauYBody: finiteOr(extra?.tauYBody, 0),
    tauZBody: cmd.tauZBody,
    liftN: finiteOr(extra?.liftN, 0),
    driveArm: finiteOr(extra?.driveArm, 0.085),
    maxForce: cmd.maxForce,
    maxYawTorque: cmd.maxYawTorque,
    maxSpeed: cmd.maxSpeed,
    wishX: cmd.wishX,
    wishY: cmd.wishY,
    hasMove: cmd.hasMove,
    mu: cmd.mu,
    lateralBrakeEnabled: cmd.lateralBrakeEnabled,
    lateralAxisX: cmd.lateralAxisX,
    lateralAxisY: cmd.lateralAxisY,
    pitchUp: cmd.pitchUp,
    rollRight: cmd.rollRight,
    rm: cmd.rm,
  });
  return cmd;
}

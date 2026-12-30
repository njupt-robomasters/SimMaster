import type { MainModule, MjData, MjModel } from 'mujoco-js';
import type { ArenaId, LegStance, SpinDirection } from '@/contracts';
import { DEFAULT_ROBOT_PARAMETERS, type RobotFoldKinematicsJson, type RobotManifest } from '../types';
import { clamp, DEG_TO_RAD, TWO_PI, wrapAngleRad } from '../math3d';
import { needsLowProfileTunnel, type ArenaPlayableBounds } from '../referee/RuleSet2027';
import type { ChassisEnergy2027, PowerControlPolicy } from '../referee/ChassisEnergy2027';
import {
  DEFAULT_WHEEL_FRICTION,
  TIRE_LOAD_RAMP_SEC,
  type ContactGuardState,
  type DirectControllerState,
  type GimbalFoldState,
  type RobotModelBindings,
  type WorkerStepRequest,
} from './mujocoWorkerTypes';
import { consumeBufferedJump } from './jumpControl';
import { isTurnBlocked } from './mujocoContactGuard';
import { applyGuardedFold } from './mujocoFoldGuard';

export interface DirectControllerContext {
  mj: MainModule;
  model: MjModel;
  data: MjData;
  manifest: RobotManifest;
  arenaId: ArenaId;
  playableBounds: ArenaPlayableBounds;
  bindings: RobotModelBindings;
  guard: ContactGuardState;
  state: DirectControllerState;
  energy: ChassisEnergy2027;
}

type RotMat9 = [number, number, number, number, number, number, number, number, number];

/** 1:1 port of native `DualYawFoldDriver` (`SimMaster.Physics/DirectDrivers.cs`). */
export function stepDualYawFoldDriver(
  state: GimbalFoldState,
  geometry: RobotFoldKinematicsJson,
  fold: boolean,
  dt: number,
): GimbalFoldState {
  let yaw = state.yawRad;
  let pitch = state.pitchRad;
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

function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export function applyDirectController(
  ctx: DirectControllerContext,
  dt: number,
  req: WorkerStepRequest,
  jumpJustPressed: boolean,
): void {
  if (!Number.isFinite(dt) || dt <= 0) return;
  const { manifest, bindings, guard, state, data, energy } = ctx;
  const cfg = manifest.directDrive;
  const kin = manifest.kinematics;
  const followWheels = !kin.canStrafe;

  const manifestPower = cfg.powerLimit;
  const powerLimitEnabled = req.powerLimitEnabled ?? manifestPower?.enabled ?? false;
  const powerLimitW = Math.max(1, finiteOr(req.powerLimitW, finiteOr(manifestPower?.maxPowerW, 80)));
  const superCapEnabled = req.superCapEnabled ?? true;
  const powerTripEnabled = req.powerTripEnabled ?? false;
  const drivePowered = (req.drivePowered ?? true) && !req.driveCutActive;
  const policy: PowerControlPolicy = {
    enabled: powerLimitEnabled,
    drivePowered,
    superCapEnabled,
    tripEnabled: powerTripEnabled,
    maxPowerW: powerLimitW,
  };
  const rawAccelScale = finiteOr(manifestPower?.maxAccelScale, 1.0);
  const rawSpeedScale = finiteOr(manifestPower?.maxSpeedScale, 1.0);
  const effectiveAccelScale = powerLimitEnabled
    ? clamp(rawAccelScale, 0.1, 1.0)
    : clamp(rawAccelScale, 0.1, 2.0);
  const effectiveSpeedScale = powerLimitEnabled
    ? clamp(rawSpeedScale, 0.1, 1.0)
    : clamp(rawSpeedScale, 0.1, 2.0);

  const driveActive = drivePowered && finiteOr(energy.snapshot.cutSeconds, 0) <= 0;
  if (guard.jumpLockoutTimer > 0) guard.jumpLockoutTimer = Math.max(0, guard.jumpLockoutTimer - dt);
  // Let the legs damp pitch and roll before spending a queued jump. Repeated
  // held jumps also need a loaded wheel, so a glancing contact cannot relaunch
  // the chassis. Keep a fresh press and the existing coyote window immediate.
  let settling = false;
  if (bindings.isBalanceWheelLeg && guard.isGrounded && state.jumpBufferTimer > 0) {
    const angular = bindings.rootDofAdr + 3;
    // A steady spin can have a transverse component. Allow the spin axis
    // about 3.4 degrees of deviation from body Z, using actual angular speed.
    const tiltRateLimit = state.isSpinning ? Math.max(0.25, Math.abs(data.qvel[angular + 2]) * 0.06) : 0.25;
    settling = (req.jump && guard.traction < 0.5) ||
      Math.hypot(data.qvel[angular], data.qvel[angular + 1]) > tiltRateLimit;
  }
  const jumpSpeed = consumeBufferedJump(
    state, dt, guard.isGrounded && !settling, jumpJustPressed, kin.canJump && driveActive, req.jumpHeightM,
  );

  // Coyote time authorises only the jump impulse. No tire force on the launch step.
  if (jumpSpeed > 0) {
    const vz = bindings.rootDofAdr + 2;
    data.qvel[vz] = Math.max(finiteOr(data.qvel[vz], 0), jumpSpeed);
    guard.isGrounded = false;
    guard.supportLoadN = 0;
    guard.wheelLoadN = 0;
    guard.traction = 0;
    guard.jumpLockoutTimer = 0.08;
  }
  const { traction } = guard;
  const effectiveSpinRate = Math.max(
    0,
    finiteOr(req.spinRateRadS, finiteOr(cfg.spinTopRateRadS, DEFAULT_ROBOT_PARAMETERS.directControlSpinRateRadS)),
  );
  const effectiveMoveSpeed = Math.max(
    0,
    finiteOr(req.maxSpeedMps, finiteOr(cfg.maxSpeedMps, DEFAULT_ROBOT_PARAMETERS.directControlMoveSpeedMps)),
  );
  const effectiveSpinAccel = Math.max(
    5,
    finiteOr(req.spinAccelRadS2, finiteOr(cfg.spinTopAccelRadS2, DEFAULT_ROBOT_PARAMETERS.directControlSpinAccelRadS2)),
  );
  const maxFollowRate = Math.max(finiteOr(cfg.chassisFollowMaxRateRadS, 14), effectiveSpinRate, 12);
  const mu = clamp(finiteOr(req.wheelFriction, DEFAULT_WHEEL_FRICTION), 0.1, 3.0);

  const wasSpinning = state.isSpinning;
  const requestedDir: SpinDirection = !driveActive
    ? 0
    : req.spinDirection !== undefined
      ? req.spinDirection
      : req.spinTop
        ? 1
        : 0;
  state.isSpinning = effectiveSpinRate > 0 && requestedDir !== 0;
  state.spinDirection = state.isSpinning ? requestedDir : 0;

  let inFwd = driveActive ? clamp(finiteOr(req.moveForward, 0), -1, 1) : 0;
  let inRight = driveActive ? clamp(finiteOr(req.moveRight, 0), -1, 1) : 0;
  const gimbalWorldYawRad = finiteOr(req.gimbalWorldYawRad, 0);
  let targetYaw = gimbalWorldYawRad;
  if (followWheels && !state.isSpinning && Math.abs(inRight) > 0.01) {
    targetYaw -= Math.sign(inRight) * (Math.PI * 0.5);
    inFwd = Math.abs(inRight);
    inRight = 0;
  }

  const wishLen = Math.hypot(inFwd, inRight);
  const hasMove = effectiveMoveSpeed > 0 && wishLen > 0.01;
  // Loaded wheels can steer even when the normal load fluctuates on a seam.
  // The traction ramp limits tire forces, not the yaw controller's acceleration history.
  // Rollers can unload for a substep just as spin is released. Coast during
  // every gap, but reserve touchdown braking for a spin carried through flight.
  if (!guard.isGrounded) {
    // A drive power cut can end the command while the chassis still has momentum.
    state.airborneSec += dt;
  } else {
    if (state.airborneSec >= TIRE_LOAD_RAMP_SEC) state.spinBrakeSec = TIRE_LOAD_RAMP_SEC;
    state.airborneSec = 0;
    // Holding spin for the entire load ramp restores normal spin release.
    // Releasing earlier lets tire torque brake the carried angular velocity.
    if (state.isSpinning) state.spinBrakeSec = Math.max(0, state.spinBrakeSec - dt);
    else if (Math.abs(data.qvel[bindings.rootDofAdr + 5]) <= 0.5) state.spinBrakeSec = 0;
  }
  let turn = 0;
  if (!driveActive || state.isSpinning) {
    state.followYawRateRadS = 0;
  } else if (guard.isGrounded && state.spinBrakeSec === 0) {
    turn = followAim(ctx, targetYaw, hasMove && !wasSpinning, mu, dt, effectiveSpinAccel, maxFollowRate);
  } else {
    // Coast without writing a pose or velocity. Decay the stored command
    // at the configured limit across short gaps between rollers.
    state.followYawRateRadS = moveToward(state.followYawRateRadS, 0, effectiveSpinAccel * dt);
  }

  // IMPORTANT: Fetch `qpos`, `qvel`, `ctrl`, `xfrc_applied` AFTER `followAim()`!
  // `followAim()` invokes `mj_fwdPosition` and `isTurnBlocked` (`data.contact`), so any
  // TypedArray views captured beforehand would become detached 0-length views if WASM
  // linear memory ever grew during those calls.
  const { qpos, qvel, ctrl, xfrc_applied: xfrc } = data;
  const qOff = bindings.rootQposAdr;
  const dOff = bindings.rootDofAdr;
  const rm = quatToRotMat(
    finiteOr(qpos[qOff + 3], 1),
    finiteOr(qpos[qOff + 4], 0),
    finiteOr(qpos[qOff + 5], 0),
    finiteOr(qpos[qOff + 6], 0),
  );
  const yaw = Math.atan2(rm[3], rm[0]);
  const pitchUp = Math.asin(clamp(rm[6], -1.0, 1.0));
  const rollRight = Math.atan2(rm[7], rm[8]);

  const moveRefYaw = followWheels && !state.isSpinning ? yaw : gimbalWorldYawRad;
  const yawAlignRem = Math.abs(ieeeRemainder(targetYaw - yaw, TWO_PI));
  const alignDriveScale =
    followWheels && !state.isSpinning && yawAlignRem > 0.05
      ? clamp(Math.cos(yawAlignRem), 0, 1)
      : 1;
  const fwdX = Math.cos(moveRefYaw);
  const fwdY = Math.sin(moveRefYaw);
  const normDenom = Math.max(1, wishLen);
  const wishX = ((fwdX * inFwd + fwdY * inRight) / normDenom) * alignDriveScale;
  const wishY = ((fwdY * inFwd - fwdX * inRight) / normDenom) * alignDriveScale;

  // Passive lateral tire constraint / transverse slip brake
  if (!state.isSpinning && guard.isGrounded && guard.wallGraceSeconds <= 0 && (hasMove || followWheels)) {
    let axisX = fwdX;
    let axisY = fwdY;
    if (hasMove && !followWheels) {
      const norm = Math.hypot(wishX, wishY);
      if (norm > 1e-6) {
        axisX = wishX / norm;
        axisY = wishY / norm;
      }
    }
    const vx = qvel[dOff + 0];
    const vy = qvel[dOff + 1];
    const brake = (vy * axisX - vx * axisY) * (1 - Math.exp((-mu * dt * traction) / 0.004));
    qvel[dOff + 0] = vx + brake * axisY;
    qvel[dOff + 1] = vy - brake * axisX;
  }

  const curVx = finiteOr(qvel[dOff + 0], 0);
  const curVy = finiteOr(qvel[dOff + 1], 0);
  const wxB = finiteOr(qvel[dOff + 3], 0);
  const wyB = finiteOr(qvel[dOff + 4], 0);
  const wzB = finiteOr(qvel[dOff + 5], 0);

  const liftN = bindings.legs.length > 0 ? finiteOr(applySuspension(ctx, req.legStance ?? 'middle', dt), 0) : 0;

  // Body-frame upright roly-poly PD stabilizer strictly for 2-wheel balance wheel-leg robots;
  // rigid multi-wheel chassis rest naturally on steep arena slopes without artificial wheel lift.
  let tauXBody = 0, tauYBody = 0;
  if (bindings.isBalanceWheelLeg && guard.supportLoadN > 0) {
    // Recover around the shortest tilt axis, including a landing past vertical.
    // The tire ramp governs propulsion, not the damping needed on first contact.
    const sinTilt = Math.hypot(rm[6], rm[7]);
    const scale = sinTilt > 1e-8 ? Math.atan2(sinTilt, rm[8]) / sinTilt : 0;
    const tiltX = scale ? -rm[7] * scale : -rollRight;
    const tiltY = scale ? rm[6] * scale : pitchUp;
    const weight = bindings.totalMassKg * 9.81;
    const balance = Math.min(1, guard.supportLoadN / weight);
    tauXBody = balance * clamp(600 * tiltX - 85 * wxB, -210, 210);
    tauYBody = balance * clamp(600 * tiltY - 85 * wyB, -210, 210);
  }
  const targetWz = state.spinDirection * effectiveSpinRate;
  const maxYawTorque =
    bindings.yawInertiaKgM2 * effectiveSpinAccel * effectiveAccelScale;
  let tauZBody = clamp(
    (bindings.yawInertiaKgM2 * (targetWz - wzB)) / 0.012,
    -maxYawTorque,
    maxYawTorque,
  );
  if (guard.wallGraceSeconds > 0 && tauZBody * targetWz > 0) tauZBody *= 0.12;

  // Horizontal traction servo
  const mass = bindings.totalMassKg;
  const speed = Math.hypot(curVx, curVy);
  const maxSpeed = effectiveMoveSpeed * effectiveSpeedScale;
  let fxW = (mass * ((hasMove ? wishX * maxSpeed : 0) - curVx)) / 0.012;
  let fyW = (mass * ((hasMove ? wishY * maxSpeed : 0) - curVy)) / 0.012;

  for (const n of guard.wallNormals) {
    const inward = Math.min(0, fxW * n.x + fyW * n.y);
    fxW -= inward * n.x;
    fyW -= inward * n.y;
  }

  const moveAccel = Math.max(
    0.5,
    finiteOr(req.moveAccelMps2, finiteOr(cfg.accelMps2, DEFAULT_ROBOT_PARAMETERS.directControlMoveAccelMps2)),
  );
  let rate = hasMove ? moveAccel : cfg.stopDecelMps2;
  const opposingSpeed = -(wishX * curVx + wishY * curVy);
  if (hasMove && opposingSpeed > 0) {
    rate = Math.min(cfg.reverseBrakeMps2, Math.max(moveAccel, opposingSpeed / dt));
  }

  const maxForce = mass * rate * effectiveAccelScale;
  const commandScale = Math.min(1, maxForce / Math.max(1e-6, Math.hypot(fxW, fyW)));
  fxW *= commandScale;
  fyW *= commandScale;

  const radius = Math.max(0.05, manifest.standingPose.collisionRadiusM * 0.78);
  const normalLoad = mass * 9.81 * traction;
  const moveShare = (fxW * fxW + fyW * fyW) / Math.max(1e-6, maxForce * maxForce);
  const spinShare = (tauZBody * tauZBody) / Math.max(1e-6, maxYawTorque * maxYawTorque);
  const demand = Math.sqrt(Math.max(1e-6, moveShare + spinShare));
  const grip = traction * Math.min(1, mu / DEFAULT_WHEEL_FRICTION / demand);
  fxW *= grip;
  fyW *= grip;
  tauZBody *= grip;

  const slip = hasMove
    ? ((1 - grip) * Math.max(0, maxSpeed - speed) * 0.15) / (mu + 0.15)
    : 0;
  const forceSquared = fxW * fxW + fyW * fyW;
  const tractiveW = Math.max(0, fxW * curVx + fyW * curVy) + Math.max(0, tauZBody * wzB);
  const rampW =
    0.5 * dt * (forceSquared / mass + (tauZBody * tauZBody) / bindings.yawInertiaKgM2);
  const wheelCount = Math.max(1, bindings.wheels.length);
  const copperW = (0.001 * forceSquared + 0.03 * tauZBody * tauZBody) / wheelCount;
  const scrubTorque = normalLoad * radius * (0.012 + 0.012 * mu);
  const rawScalePower = energy.stepDirect(
    finiteOr(tractiveW, 0),
    policy,
    dt,
    finiteOr(rampW + copperW + Math.sqrt(Math.max(0, forceSquared)) * slip, 0),
    5,
  );
  const scalePower = clamp(finiteOr(rawScalePower, 0), 0, 1);

  const rollingCoeff = (bindings.hasRollerContacts ? 0 : 0.018) + 0.016 * mu;
  const rolling = (normalLoad * rollingCoeff) / Math.max(0.12, speed) + 2.15 * traction;
  const scrub = scrubTorque / Math.max(0.4, Math.abs(wzB)) + 0.19 * traction;

  fxW = finiteOr(fxW * scalePower - rolling * curVx, 0);
  fyW = finiteOr(fyW * scalePower - rolling * curVy, 0);
  tauZBody = finiteOr(tauZBody * scalePower - scrub * wzB, 0);

  // MuJoCo applies xfrc at the base body COM. Balance the drive at the current
  // whole-robot COM so a reversal cannot act like a pitch impulse before takeoff.
  const baseZ = 3 * bindings.baseBodyId + 2;
  const driveArm = bindings.isBalanceWheelLeg ? data.xipos[baseZ] - data.subtree_com[baseZ] : 0.085;
  tauYBody = finiteOr(tauYBody - clamp((rm[0] * fxW + rm[3] * fyW) * driveArm, -55.0, 55.0), 0);
  tauXBody = finiteOr(tauXBody + clamp((rm[1] * fxW + rm[4] * fyW) * driveArm, -55.0, 55.0), 0);

  const tauXW = finiteOr(rm[0] * tauXBody + rm[1] * tauYBody + rm[2] * tauZBody, 0);
  const tauYW = finiteOr(rm[3] * tauXBody + rm[4] * tauYBody + rm[5] * tauZBody, 0);
  const tauZW = finiteOr(rm[6] * tauXBody + rm[7] * tauYBody + rm[8] * tauZBody, 0);

  if (guard.isGrounded && !hasMove && speed < 0.08 && Math.abs(pitchUp) < 0.12 && Math.abs(rollRight) < 0.12) {
    qvel[dOff + 0] *= 1 - 0.35 * traction;
    qvel[dOff + 1] *= 1 - 0.35 * traction;
  }

  // Kinematic wheel velocity sync
  const treadX = curVx + wishX * slip * scalePower;
  const treadY = curVy + wishY * slip * scalePower;
  const bodyFwdVel = treadX * rm[0] + treadY * rm[3];
  const lateral = -treadX * rm[3] + treadY * rm[0];
  const wheelR = Math.max(0.03, manifest.standingPose.wheelRadiusM);
  for (const wheel of bindings.wheels) {
    const wheelOmega = (bodyFwdVel * wheel.x + lateral * wheel.y + wzB * wheel.rotation) / wheelR;
    if (traction > 0) qvel[wheel.dofAdr] += (finiteOr(wheelOmega, 0) - qvel[wheel.dofAdr]) * traction;
    if (wheel.actId >= 0) ctrl[wheel.actId] = 0;
  }

  if (bindings.baseBodyId >= 0) {
    const off = bindings.baseBodyId * 6;
    xfrc[off + 0] = fxW;
    xfrc[off + 1] = fyW;
    xfrc[off + 2] = traction * liftN;
    xfrc[off + 3] = tauXW;
    xfrc[off + 4] = tauYW;
    xfrc[off + 5] = tauZW;
  }
  // Run last: probing candidate link poses can grow the WASM heap and detach borrowed arrays.
  applyGimbalAndFold(ctx, req, dt, yaw, targetYaw, turn, wxB, wyB, wzB, rm);
}

function applyGimbalAndFold(
  ctx: DirectControllerContext,
  req: WorkerStepRequest,
  dt: number,
  yaw: number,
  targetYaw: number,
  turn: number,
  wxB: number,
  wyB: number,
  wzB: number,
  rm: RotMat9,
): void {
  const { manifest, arenaId, bindings, state, data } = ctx;
  const { qpos, qvel, ctrl } = data;
  const gimbalPowered = req.gimbalPowered ?? true;

  state.unfoldBlocked = false;
  if (!gimbalPowered) {
    if (bindings.gimbalYawActId >= 0) ctrl[bindings.gimbalYawActId] = 0;
    if (bindings.gimbalPitchActId >= 0) ctrl[bindings.gimbalPitchActId] = 0;
    if (bindings.foldBinding) {
      for (const actId of bindings.allRobotActIds) ctrl[actId] = 0;
    }
    return;
  }

  if (req.wantFold !== undefined) state.wantFold = req.wantFold;
  if (bindings.foldBinding && state.wantFold) state.foldActive = true;
  const inTunnel =
    state.foldActive &&
    needsLowProfileTunnel(
      arenaId,
      qpos[bindings.rootQposAdr + 0],
      qpos[bindings.rootQposAdr + 1],
      qpos[bindings.rootQposAdr + 2],
    );
  const minPitch = (manifest.joints.gimbalPitch.minDeg ?? -30) * DEG_TO_RAD;
  const maxPitch = (manifest.joints.gimbalPitch.maxDeg ?? 30) * DEG_TO_RAD;
  const targetPitchRad = inTunnel ? 0 : clamp(finiteOr(req.gimbalPitchRad, 0), minPitch, maxPitch);
  const worldYawRad = finiteOr(req.gimbalWorldYawRad, yaw);

  const cosPitch = Math.cos(targetPitchRad);
  const sinPitch = Math.sin(targetPitchRad);
  const sightX = Math.cos(worldYawRad) * cosPitch;
  const sightY = Math.sin(worldYawRad) * cosPitch;
  const localX = rm[0] * sightX + rm[3] * sightY + rm[6] * sinPitch;
  const localY = rm[1] * sightX + rm[4] * sightY + rm[7] * sinPitch;
  const localZ = rm[2] * sightX + rm[5] * sightY + rm[8] * sinPitch;
  const gimbalRelYawTarget = finiteOr(Math.atan2(localY, localX), 0);
  const gimbalPitchMjTarget = finiteOr(-Math.asin(clamp(localZ, -1, 1)), 0);

  if (bindings.foldBinding) {
    const fb = bindings.foldBinding;
    // While partially folded, let the solver yield to the lintel. Holding a stale
    // target angle (or actively folding further) can jack up the chassis and trap it.
    const next = inTunnel && !state.wantFold && !state.foldState.folded
      ? { ...state.foldState, pitchRad: qpos[fb.foldPitchQpos] }
      : stepDualYawFoldDriver(state.foldState, fb.geometry, state.wantFold || inTunnel, dt);
    const yaw1 = gimbalRelYawTarget + fb.geometry.yawStandingRad - next.yawRad;
    const currentYaw = qpos[bindings.gimbalYawQposAdr] ?? 0;
    const accepted = applyGuardedFold(
      ctx, fb, next, currentYaw + ieeeRemainder(yaw1 - currentYaw, TWO_PI),
      gimbalPitchMjTarget - next.pitchRad,
    );
    state.unfoldBlocked = !state.wantFold && state.foldActive && (inTunnel || !accepted);
    if (accepted && !state.wantFold &&
        next.yawRad === fb.geometry.yawStandingRad && next.pitchRad === fb.geometry.pitchStandingRad) {
      state.foldActive = false;
    }
    const velocities = data.qvel;
    const controls = data.ctrl;
    for (const dof of fb.foldDofs) velocities[dof] = 0;
    for (const actId of bindings.allRobotActIds) controls[actId] = 0;
    return;
  }

  if (bindings.gimbalYawQposAdr >= 0 && bindings.gimbalYawActId >= 0) {
    const yawError = ieeeRemainder(gimbalRelYawTarget - qpos[bindings.gimbalYawQposAdr], TWO_PI);
    if (ctx.guard.isGrounded && !state.isSpinning && (turn !== 0 || Math.abs(wrapAngleRad(targetYaw - yaw)) < 0.001)) {
      qpos[bindings.gimbalYawQposAdr] += yawError;
      qvel[bindings.gimbalYawDofAdr] = 0;
      ctrl[bindings.gimbalYawActId] = 0;
    } else {
      ctrl[bindings.gimbalYawActId] = clamp(
        22 * yawError - 1.6 * (qvel[bindings.gimbalYawDofAdr] + wzB),
        -6,
        6,
      );
    }
  }
  if (bindings.gimbalPitchQposAdr >= 0 && bindings.gimbalPitchActId >= 0) {
    const pitchError = gimbalPitchMjTarget - qpos[bindings.gimbalPitchQposAdr];
    const curRelYaw = bindings.gimbalYawQposAdr >= 0 ? qpos[bindings.gimbalYawQposAdr] : 0;
    const pitchRate =
      qvel[bindings.gimbalPitchDofAdr] + wyB * Math.cos(curRelYaw) - wxB * Math.sin(curRelYaw);
    ctrl[bindings.gimbalPitchActId] = clamp(24 * pitchError - 1.8 * pitchRate, -6, 6);
  }
}

/**
 * Smooth chassis yaw alignment governed by `spinAccelRadS2` (time-optimal brake curve,
 * zero overshoot, with crisp fine-aim snap when already aligned).
 */
function followAim(
  ctx: DirectControllerContext,
  targetYaw: number,
  redirect: boolean,
  mu: number,
  dt: number,
  spinAccelRadS2: number,
  maxFollowRateRadS: number,
): number {
  const { mj, model, data, bindings, guard, state, playableBounds } = ctx;
  if (!Number.isFinite(targetYaw) || !Number.isFinite(dt) || dt <= 0) return 0;
  const qOff = bindings.rootQposAdr + 3;
  const initQpos = data.qpos;
  const w = finiteOr(initQpos[qOff + 0], 1);
  const x = finiteOr(initQpos[qOff + 1], 0);
  const y = finiteOr(initQpos[qOff + 2], 0);
  const z = finiteOr(initQpos[qOff + 3], 0);
  const yaw = Math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z));
  const delta = ieeeRemainder(targetYaw - yaw, TWO_PI);
  data.qvel[bindings.rootDofAdr + 5] = 0;

  if (!Number.isFinite(delta)) {
    state.followYawRateRadS = 0;
    return 0;
  }

  const spinAccel = Math.max(5, finiteOr(spinAccelRadS2, DEFAULT_ROBOT_PARAMETERS.directControlSpinAccelRadS2));
  const dv = spinAccel * dt;
  const prevRate = finiteOr(state.followYawRateRadS, 0);

  if (Math.abs(delta) < 1e-9) {
    state.followYawRateRadS = moveToward(prevRate, 0, dv);
    return 0;
  }

  let stepDelta: number;
  if (Math.abs(delta) < 0.035 && Math.abs(prevRate) <= 0.05) {
    // Fine manual mouse tracking when already aligned: snap crisply without sluggishness
    stepDelta = delta;
    state.followYawRateRadS = moveToward(prevRate, 0, dv);
  } else {
    const brakeRate =
      Math.sqrt(2 * spinAccel * Math.abs(delta) + (dv * dv) / 4) - dv / 2;
    const desiredRate =
      Math.sign(delta) * Math.min(maxFollowRateRadS, Math.max(0, brakeRate));
    const rate = clamp(desiredRate, prevRate - dv, prevRate + dv);
    const rawStep = rate * dt;
    if (Math.sign(rate) === Math.sign(delta) && Math.abs(rawStep) >= Math.abs(delta)) {
      stepDelta = delta;
      state.followYawRateRadS = 0;
    } else if (Math.abs(delta) < 0.002 && Math.abs(rate) <= dv * 1.5) {
      stepDelta = delta;
      state.followYawRateRadS = 0;
    } else {
      stepDelta = clamp(rawStep, -Math.abs(delta), Math.abs(delta));
      state.followYawRateRadS = rate;
    }
  }

  if (!Number.isFinite(stepDelta) || Math.abs(stepDelta) < 1e-9) return 0;

  // Always fetch fresh `data.qpos` inside `rotateQuat` so WASM heap growth never detaches the view.
  const rotateQuat = (angle: number) => {
    const qpos = data.qpos;
    const s = Math.sin(0.5 * angle);
    const c = Math.cos(0.5 * angle);
    qpos[qOff + 0] = c * w - s * z;
    qpos[qOff + 1] = c * x - s * y;
    qpos[qOff + 2] = c * y + s * x;
    qpos[qOff + 3] = c * z + s * w;
  };

  let appliedDelta = stepDelta;
  if (Math.abs(appliedDelta) < 0.002) {
    rotateQuat(appliedDelta);
    mj.mj_fwdPosition(model, data);
  } else {
    const steps = playableBounds.isInfinite ? 1 : Math.ceil(Math.abs(appliedDelta) / 0.08);
    for (let i = 1; i <= steps; i++) {
      rotateQuat((appliedDelta * i) / steps);
      mj.mj_fwdPosition(model, data);
      if (!isTurnBlocked(model, data, bindings.ownedBodyIds)) continue;
      appliedDelta = (appliedDelta * (i - 1)) / steps;
      rotateQuat(appliedDelta);
      mj.mj_fwdPosition(model, data);
      state.followYawRateRadS = 0;
      break;
    }
  }

  if (redirect && guard.isGrounded && guard.wallGraceSeconds <= 0 && Math.abs(appliedDelta) > 1e-9) {
    const qvel = data.qvel;
    const s = Math.sin(appliedDelta);
    const c = Math.cos(appliedDelta);
    const grip = Math.min(1, mu / DEFAULT_WHEEL_FRICTION);
    const vx = finiteOr(qvel[bindings.rootDofAdr + 0], 0);
    const vy = finiteOr(qvel[bindings.rootDofAdr + 1], 0);
    qvel[bindings.rootDofAdr + 0] = vx + grip * (c * vx - s * vy - vx);
    qvel[bindings.rootDofAdr + 1] = vy + grip * (s * vx + c * vy - vy);
  }
  return appliedDelta;
}

/** 1:1 port of native `ApplySuspension` (`WheelLeg.cs`). */
function applySuspension(ctx: DirectControllerContext, stance: LegStance, dt: number): number {
  const { manifest, bindings, guard, state, data } = ctx;
  const { qpos, qvel, ctrl } = data;
  const motion = manifest.kinematics;
  const lowLen = motion.lowLengthM ?? 0.14;
  const midLen = motion.middleLengthM ?? 0.22;
  const highLen = motion.highLengthM ?? 0.33;
  const thigh = motion.thighLengthM ?? 0.21;
  const calf = motion.calfLengthM ?? 0.248;

  const previous = clamp(finiteOr(state.legLength, lowLen), lowLen, highLen);
  const previousRate = finiteOr(state.legDriveRateMps, 0);
  const target = stance === 'high' ? highLen : stance === 'low' ? lowLen : midLen;

  const acceleration = 40;
  const dv = acceleration * dt;
  const remaining = target - previous;
  // Stop extension below g. Asking for a 40 m/s² downward brake unweights both
  // wheels, launching the chassis simply by changing from low to high stance.
  const brakeAccel = remaining > 0 ? 7 : acceleration;
  const dvBrake = brakeAccel * dt;
  const brakeSpeed = Math.sqrt(2 * brakeAccel * Math.abs(remaining) + dvBrake * dvBrake / 4) - dvBrake / 2;
  const desiredRate = Math.sign(remaining) * Math.min(1.18, Math.max(0, brakeSpeed));
  const rate = clamp(desiredRate, previousRate - dv, previousRate + dv);
  const length = clamp(previous + rate * dt, lowLen, highLen);
  state.legLength = length;
  state.legDriveRateMps = (length - previous) / dt;

  const hipAngleFn = (d: number) =>
    Math.acos(clamp((thigh * thigh + d * d - calf * calf) / (2 * thigh * d), -1, 1));
  const kneeAngleFn = (d: number) =>
    Math.acos(clamp((thigh * thigh + calf * calf - d * d) / (2 * thigh * calf), -1, 1));

  const hipAngle = hipAngleFn(length);
  const hip = hipAngle - hipAngleFn(lowLen);
  const kneeAngle = kneeAngleFn(length);
  const knee = kneeAngle - kneeAngleFn(lowLen);

  const unsprungMassKg = 1.4;
  const load = guard.isGrounded
    ? 0.5 * (bindings.totalMassKg - unsprungMassKg) * 9.81 * thigh * Math.sin(hipAngle)
    : 0;
  const kneeRate = (kneeAngle - kneeAngleFn(previous)) / dt;
  const hipRate = (hipAngle - hipAngleFn(previous)) / dt;

  for (const leg of bindings.legs) {
    if (leg.kneeActId >= 0) {
      ctrl[leg.kneeActId] = clamp(
        220 * (knee - qpos[leg.kneeQposAdr]) + 14 * (kneeRate - qvel[leg.kneeDofAdr]) + load,
        -40,
        40,
      );
    }
    if (leg.hipActId >= 0) {
      ctrl[leg.hipActId] = clamp(
        180 * (hip - qpos[leg.hipQposAdr]) + 9 * (hipRate - qvel[leg.hipDofAdr]),
        -40,
        40,
      );
    }
  }

  return ((bindings.totalMassKg - unsprungMassKg) * (state.legDriveRateMps - previousRate)) / dt;
}

function quatToRotMat(qw: number, qx: number, qy: number, qz: number): RotMat9 {
  const inv = 1 / Math.max(1e-9, Math.hypot(qw, qx, qy, qz));
  const w = qw * inv, x = qx * inv, y = qy * inv, z = qz * inv;
  const xx = x * x, yy = y * y, zz = z * z;
  const xy = x * y, xz = x * z, yz = y * z;
  const wx = w * x, wy = w * y, wz = w * z;
  return [
    1 - 2 * (yy + zz), 2 * (xy - wz), 2 * (xz + wy),
    2 * (xy + wz), 1 - 2 * (xx + zz), 2 * (yz - wx),
    2 * (xz - wy), 2 * (yz + wx), 1 - 2 * (xx + yy),
  ];
}

function ieeeRemainder(x: number, y: number): number {
  return x - Math.round(x / y) * y;
}

function moveToward(value: number, target: number, maxDelta: number): number {
  return value + clamp(target - value, -maxDelta, maxDelta);
}

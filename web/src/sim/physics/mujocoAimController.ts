import { DEFAULT_ROBOT_PARAMETERS, type RobotFoldKinematicsJson } from '../types';
import { clamp, DEG_TO_RAD, TWO_PI, wrapAngleRad } from '../math3d';
import { needsLowProfileTunnel } from '../referee/RuleSet2027';
import { DEFAULT_WHEEL_FRICTION, type GimbalFoldState, type WorkerStepRequest } from './mujocoWorkerTypes';
import type { DirectControllerContext } from './mujocoDirectController';
import { finiteOr, ieeeRemainder, moveToward, type RotMat9 } from './mujocoDriveMath';
import { isTurnBlocked } from './mujocoContactGuard';
import { applyGuardedFold } from './mujocoFoldGuard';

/** 1:1 port of native `DualYawFoldDriver`. */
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

export function applyGimbalAndFold(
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
export function followAim(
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

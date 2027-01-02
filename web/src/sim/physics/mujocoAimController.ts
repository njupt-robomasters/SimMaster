import { DEFAULT_ROBOT_PARAMETERS } from '../types';
import { clamp, TWO_PI } from '../math3d';
import { DEFAULT_WHEEL_FRICTION } from './mujocoWorkerTypes';
import type { DirectControllerContext } from './mujocoDirectController';
import { finiteOr, ieeeRemainder, moveToward } from './mujocoDriveMath';
import { isTurnBlocked } from './mujocoContactGuard';

/**
 * Configuration-agnostic kinematic chassis yaw alignment governed by `spinAccelRadS2`
 * (time-optimal brake curve, zero overshoot, obstacle turn-blocking guard, and crisp
 * fine-aim snap when already aligned).
 */
export function followYawKinematic(
  ctx: DirectControllerContext,
  targetYaw: number,
  redirect: boolean,
  mu: number,
  dt: number,
  spinAccelRadS2: number,
  maxFollowRateRadS: number,
  prevFollowYawRateRadS: number,
): { appliedDelta: number; nextFollowYawRateRadS: number } {
  const { mj, model, data, bindings, guard, playableBounds } = ctx;
  const safePrevRate = finiteOr(prevFollowYawRateRadS, 0);
  if (!Number.isFinite(targetYaw) || !Number.isFinite(dt) || dt <= 0) {
    return { appliedDelta: 0, nextFollowYawRateRadS: safePrevRate };
  }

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
    return { appliedDelta: 0, nextFollowYawRateRadS: 0 };
  }

  const spinAccel = Math.max(
    5,
    finiteOr(spinAccelRadS2, DEFAULT_ROBOT_PARAMETERS.directControlSpinAccelRadS2),
  );
  const dv = spinAccel * dt;

  if (Math.abs(delta) < 1e-9) {
    return { appliedDelta: 0, nextFollowYawRateRadS: moveToward(safePrevRate, 0, dv) };
  }

  let stepDelta: number;
  let nextRate: number;
  if (Math.abs(delta) < 0.035 && Math.abs(safePrevRate) <= 0.05) {
    // Fine manual mouse tracking when already aligned: snap crisply without sluggishness
    stepDelta = delta;
    nextRate = moveToward(safePrevRate, 0, dv);
  } else {
    const brakeRate = Math.sqrt(2 * spinAccel * Math.abs(delta) + (dv * dv) / 4) - dv / 2;
    const desiredRate = Math.sign(delta) * Math.min(maxFollowRateRadS, Math.max(0, brakeRate));
    const rate = clamp(desiredRate, safePrevRate - dv, safePrevRate + dv);
    const rawStep = rate * dt;
    if (Math.sign(rate) === Math.sign(delta) && Math.abs(rawStep) >= Math.abs(delta)) {
      stepDelta = delta;
      nextRate = 0;
    } else if (Math.abs(delta) < 0.002 && Math.abs(rate) <= dv * 1.5) {
      stepDelta = delta;
      nextRate = 0;
    } else {
      stepDelta = clamp(rawStep, -Math.abs(delta), Math.abs(delta));
      nextRate = rate;
    }
  }

  if (!Number.isFinite(stepDelta) || Math.abs(stepDelta) < 1e-9) {
    return { appliedDelta: 0, nextFollowYawRateRadS: nextRate };
  }

  // Fetch fresh `data.qpos` inside `rotateQuat` so WASM heap growth never detaches the view.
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
    // Sub-0.11 deg micro-snap does not need an expensive full-scene `mj_fwdPosition` collision pass;
    // `mj_step` runs `mj_fwdPosition` immediately after the controller finishes.
    rotateQuat(appliedDelta);
  } else {
    const steps = playableBounds.isInfinite ? 1 : Math.ceil(Math.abs(appliedDelta) / 0.08);
    for (let i = 1; i <= steps; i++) {
      rotateQuat((appliedDelta * i) / steps);
      mj.mj_fwdPosition(model, data);
      if (!isTurnBlocked(model, data, bindings.ownedBodyIds)) continue;
      appliedDelta = (appliedDelta * (i - 1)) / steps;
      rotateQuat(appliedDelta);
      mj.mj_fwdPosition(model, data);
      nextRate = 0;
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
  return { appliedDelta, nextFollowYawRateRadS: nextRate };
}

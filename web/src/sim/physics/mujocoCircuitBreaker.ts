import type { MainModule, MjData, MjModel } from 'mujoco-js';
import type { RobotManifest } from '../types';
import type { ArenaPlayableBounds } from '../referee/RuleSet2027';
import type { ChassisEnergy2027 } from '../referee/ChassisEnergy2027';
import {
  MAX_ANGULAR_SPEED_RAD_S,
  MAX_LINEAR_SPEED_MPS,
  type ContactGuardState,
  type DirectControllerState,
  type RobotModelBindings,
} from './mujocoWorkerTypes';
import { restorePropJoints } from './mujocoPropJoints';

export function captureSafeSnapshot(
  qpos: Float64Array,
  bindings: RobotModelBindings,
  guard: ContactGuardState,
): void {
  const indices = bindings.robotQposIndices;
  for (let i = 0; i < indices.length; i++) {
    if (!Number.isFinite(qpos[indices[i]])) {
      return;
    }
  }
  const z = qpos[bindings.rootQposAdr + 2];
  if (!Number.isFinite(z) || z < -0.5 || z > 15.0) {
    return;
  }
  if (guard.safeQposSnapshot.length !== indices.length) {
    guard.safeQposSnapshot = new Array<number>(indices.length);
  }
  for (let i = 0; i < indices.length; i++) {
    guard.safeQposSnapshot[i] = qpos[indices[i]];
  }
  guard.hasSafeSnapshot = true;
}

export function enforceCircuitBreaker(
  mj: MainModule,
  model: MjModel,
  data: MjData,
  bindings: RobotModelBindings,
  guard: ContactGuardState,
  playableBounds: ArenaPlayableBounds,
  manifest: RobotManifest | null,
  recoveryContext?: {
    prevSimTimeSec?: number;
    controller?: DirectControllerState;
    energy?: ChassisEnergy2027;
  },
): void {
  const qpos = data.qpos;
  const qvel = data.qvel;
  let bad = false;

  // Detect MuJoCo internal `mj_resetData` triggered by `mjWARN_BADQPOS/BADQVEL/BADQACC`,
  // which silently resets `data.time` back to 0 and teleports the robot back to `qpos0` spawn.
  const prevSimTimeSec = recoveryContext?.prevSimTimeSec;
  if (
    prevSimTimeSec !== undefined &&
    Number.isFinite(prevSimTimeSec) &&
    prevSimTimeSec > 0.01 &&
    (!Number.isFinite(data.time) || data.time < prevSimTimeSec - 1e-6)
  ) {
    bad = true;
  }

  if (!bad) {
    for (const idx of bindings.robotQposIndices) {
      if (!Number.isFinite(qpos[idx])) {
        bad = true;
        break;
      }
    }
  }
  if (!bad) {
    for (const idx of bindings.robotDofIndices) {
      if (!Number.isFinite(qvel[idx])) {
        bad = true;
        break;
      }
    }
  }
  if (!bad) {
    const z = qpos[bindings.rootQposAdr + 2];
    if (z < -0.5 || z > 15.0) bad = true;
  }

  if (bad) {
    guard.circuitBreakerTrips++;
    if (guard.hasSafeSnapshot) {
      restoreSafeSnapshotZeroVel(qpos, qvel, bindings, guard);
    }
    const ctrl = data.ctrl;
    if (ctrl) {
      for (const actId of bindings.allRobotActIds) {
        if (actId >= 0) ctrl[actId] = 0;
      }
    }
    const xfrc = data.xfrc_applied;
    if (xfrc && bindings.baseBodyId >= 0) {
      const off = bindings.baseBodyId * 6;
      for (let k = 0; k < 6; k++) xfrc[off + k] = 0;
    }
    const warm = data.qacc_warmstart;
    if (warm) {
      for (const idx of bindings.robotDofIndices) warm[idx] = 0;
    }
    if (recoveryContext?.controller) {
      recoveryContext.controller.followYawRateRadS = 0;
      recoveryContext.controller.airborneSec = 0;
      recoveryContext.controller.spinBrakeSec = 0;
      recoveryContext.controller.legDriveRateMps = 0;
    }
    recoveryContext?.energy?.sanitize();
    restorePropJoints(bindings.propJoints, data.qpos, data.qvel);
    if (
      prevSimTimeSec !== undefined &&
      Number.isFinite(prevSimTimeSec) &&
      (!Number.isFinite(data.time) || data.time < prevSimTimeSec)
    ) {
      data.time = prevSimTimeSec;
    }
    mj.mj_forward(model, data);
    return;
  }

  const dOff = bindings.rootDofAdr;
  const vx = qvel[dOff + 0];
  const vy = qvel[dOff + 1];
  const vz = qvel[dOff + 2];
  const vMag = Math.hypot(vx, vy, vz);
  if (vMag > MAX_LINEAR_SPEED_MPS) {
    const s = MAX_LINEAR_SPEED_MPS / vMag;
    qvel[dOff + 0] = vx * s;
    qvel[dOff + 1] = vy * s;
    qvel[dOff + 2] = vz * s;
  }

  const wx = qvel[dOff + 3];
  const wy = qvel[dOff + 4];
  const wz = qvel[dOff + 5];
  const wMag = Math.hypot(wx, wy, wz);
  if (wMag > MAX_ANGULAR_SPEED_RAD_S) {
    const s = MAX_ANGULAR_SPEED_RAD_S / wMag;
    qvel[dOff + 3] = wx * s;
    qvel[dOff + 4] = wy * s;
    qvel[dOff + 5] = wz * s;
  }

  if (!playableBounds.isInfinite && manifest) {
    const r = manifest.standingPose.collisionRadiusM * 0.5;
    const minX = playableBounds.minX + r;
    const maxX = playableBounds.maxX - r;
    const minY = playableBounds.minY + r;
    const maxY = playableBounds.maxY - r;
    const qOff = bindings.rootQposAdr;

    if (qpos[qOff + 0] < minX) {
      qpos[qOff + 0] = minX;
      qvel[dOff + 0] = Math.max(0, qvel[dOff + 0]);
    } else if (qpos[qOff + 0] > maxX) {
      qpos[qOff + 0] = maxX;
      qvel[dOff + 0] = Math.min(0, qvel[dOff + 0]);
    }
    if (qpos[qOff + 1] < minY) {
      qpos[qOff + 1] = minY;
      qvel[dOff + 1] = Math.max(0, qvel[dOff + 1]);
    } else if (qpos[qOff + 1] > maxY) {
      qpos[qOff + 1] = maxY;
      qvel[dOff + 1] = Math.min(0, qvel[dOff + 1]);
    }
  }

  mj.mj_kinematics(model, data);
}

function restoreSafeSnapshotZeroVel(
  qpos: Float64Array,
  qvel: Float64Array,
  bindings: RobotModelBindings,
  guard: ContactGuardState,
): void {
  const indices = bindings.robotQposIndices;
  for (let i = 0; i < indices.length; i++) {
    qpos[indices[i]] = guard.safeQposSnapshot[i];
  }
  for (const idx of bindings.robotDofIndices) {
    qvel[idx] = 0;
  }
}

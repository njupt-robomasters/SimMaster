import { clamp } from '../math3d';
import {
  MUJOCO_MAX_NORMAL_SUBSTEPS,
  MUJOCO_SUBSTEP_SEC,
  type WorkerObstaclePush,
  type WorkerStepRequest,
} from './mujocoWorkerTypes';
import {
  advanceContactGuardTimers,
  analyzeContactsAndClampDepenetration,
} from './mujocoContactGuard';
import { captureSafeSnapshot, enforceCircuitBreaker } from './mujocoCircuitBreaker';
import { guardedSubsteps } from './mujocoFoldGuard';
import { projectObstacleContacts } from './mujocoContactProjection';
import { applyDirectController, type DirectControllerContext } from './mujocoDirectController';
import { restorePropJoints } from './mujocoPropJoints';

/** Advance one request and combine the discrete events emitted by its substeps. */
export function stepDirectFrame(
  ctx: DirectControllerContext,
  req: WorkerStepRequest,
  clampedDt: number,
): { trippedInStep: boolean; pushedObstacles?: WorkerObstaclePush[] } {
  const { arenaId, bindings, data, energy, guard, manifest, model } = ctx;
  const normalSteps = Math.max(
    1,
    Math.min(MUJOCO_MAX_NORMAL_SUBSTEPS, Math.round(clampedDt / MUJOCO_SUBSTEP_SEC)),
  );
  const substeps = guardedSubsteps(arenaId, bindings, data, clampedDt, normalSteps);
  const stepDt = clampedDt / substeps;
  if (Math.abs(stepDt - guard.lastTimestep) > 1e-12) {
    const opt = model.opt;
    if (opt) {
      try {
        opt.timestep = stepDt;
      } finally {
        opt.delete?.();
      }
    }
    guard.lastTimestep = stepDt;
  }

  // Precompute local desired horizontal velocity for smooth pushing of standing unpiloted robots
  const moveFwd = req.driveCutActive ? 0 : clamp(Number.isFinite(req.moveForward) ? req.moveForward : 0, -1, 1);
  const moveRight = req.driveCutActive ? 0 : clamp(Number.isFinite(req.moveRight) ? req.moveRight : 0, -1, 1);
  const wishMag = Math.hypot(moveFwd, moveRight);
  const maxCmdSpeed = Math.max(
    0.5,
    Number.isFinite(req.maxSpeedMps) && (req.maxSpeedMps ?? 0) > 0
      ? (req.maxSpeedMps as number)
      : manifest.directDrive.maxSpeedMps,
  );
  const refYaw = Number.isFinite(req.gimbalWorldYawRad) ? req.gimbalWorldYawRad : 0;
  const cmdVx =
    wishMag > 0.01
      ? ((Math.cos(refYaw) * moveFwd + Math.sin(refYaw) * moveRight) / Math.max(1, wishMag)) * maxCmdSpeed
      : 0;
  const cmdVy =
    wishMag > 0.01
      ? ((Math.sin(refYaw) * moveFwd - Math.cos(refYaw) * moveRight) / Math.max(1, wishMag)) * maxCmdSpeed
      : 0;

  let trippedInStep = false;
  const pushMap = new Map<number, WorkerObstaclePush>();
  for (let s = 0; s < substeps; s++) {
    const preQvel = data.qvel;
    const preVx = preQvel[bindings.rootDofAdr + 0] ?? 0;
    const preVy = preQvel[bindings.rootDofAdr + 1] ?? 0;
    stepSingleSubstep(ctx, stepDt, req, s === 0, s === substeps - 1);
    if (energy.snapshot.trippedNow) trippedInStep = true;

    if (guard.remoteObstacleContacts.size > 0) {
      for (const c of guard.remoteObstacleContacts.values()) {
        if (!c.pushable || c.robotId <= 0) continue;
        const approachSpeed = Math.max(0, preVx * c.nx + preVy * c.ny);
        const cmdPushSpeed = Math.max(0, cmdVx * c.nx + cmdVy * c.ny) * 0.48 * guard.traction;
        const pushSpeedMps = clamp(Math.max(approachSpeed * 0.65, cmdPushSpeed), 0, 3.2);
        if (pushSpeedMps <= 0.02 && c.maxPen <= 0.002) continue;
        const prev = pushMap.get(c.robotId);
        if (!prev || pushSpeedMps > prev.pushSpeedMps || c.maxPen > prev.penetrationM) {
          pushMap.set(c.robotId, {
            robotId: c.robotId,
            normalX: c.nx,
            normalY: c.ny,
            pushSpeedMps: prev ? Math.max(prev.pushSpeedMps, pushSpeedMps) : pushSpeedMps,
            penetrationM: prev ? Math.max(prev.penetrationM, c.maxPen) : c.maxPen,
          });
        }
      }
    }
  }

  const pushedObstacles = pushMap.size > 0 ? Array.from(pushMap.values()) : undefined;
  return { trippedInStep, pushedObstacles };
}

function rootPoseChanged(qpos: Float64Array, root: number, cached: Float64Array): boolean {
  for (let i = 0; i < 7; i++) {
    if (qpos[root + i] !== cached[i]) return true;
  }
  return false;
}

function recordRootPose(qpos: Float64Array, root: number, cached: Float64Array): void {
  for (let i = 0; i < 7; i++) {
    cached[i] = qpos[root + i];
  }
}

function stepSingleSubstep(
  ctx: DirectControllerContext,
  dt: number,
  req: WorkerStepRequest,
  isFirstSubstep: boolean,
  lastSubstep: boolean,
): void {
  const { mj, model, data, manifest, playableBounds, bindings, guard, state, energy } = ctx;
  const prevSimTimeSec = Number.isFinite(data.time) ? data.time : 0;
  const root = bindings.rootQposAdr;

  captureSafeSnapshot(data.qpos, bindings, guard);

  // Run pre-step `mj_forward` when contacts are uninitialized, `data.qpos` was externally altered,
  // a jump action/buffer needs immediate touchdown detection, OR for non-roller robots (such as
  // dynamically balanced 2-wheel leg robots) whose balance PD loop relies on post-integration
  // support loads and CoM. High-contact roller robots (`hasRollerContacts`, e.g. 64-roller omni
  // wheels) reuse the post-step contact analysis to avoid doubling the constraint solve cost.
  const hasActionTriggers = isFirstSubstep && Boolean(req.robotActionTriggers?.length);
  const externallyMutated =
    !guard.hasValidContacts || rootPoseChanged(data.qpos, root, guard.lastRootQpos);
  const needsFreshSupport = !bindings.hasRollerContacts && guard.supportLoadN > 0;
  if (externallyMutated || needsFreshSupport || state.jumpBuffered || hasActionTriggers) {
    mj.mj_forward(model, data);
    analyzeContactsAndClampDepenetration(model, data, bindings, guard, dt, true);
  } else {
    advanceContactGuardTimers(bindings, guard, dt);
  }

  applyDirectController(ctx, dt, req, isFirstSubstep);
  mj.mj_step(model, data);
  restorePropJoints(bindings.propJoints, data.qpos, data.qvel);
  analyzeContactsAndClampDepenetration(model, data, bindings, guard, 0, true);
  const projected = projectObstacleContacts(ctx, lastSubstep);
  const tripped = enforceCircuitBreaker(
    mj,
    model,
    data,
    bindings,
    guard,
    playableBounds,
    manifest,
    {
      prevSimTimeSec,
      controller: state,
      energy,
      refreshKinematics: lastSubstep,
    },
  );
  recordRootPose(data.qpos, root, guard.lastRootQpos);
  guard.hasValidContacts = !tripped && !projected;
}

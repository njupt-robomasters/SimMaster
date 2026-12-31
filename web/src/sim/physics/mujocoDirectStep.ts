import { clamp } from '../math3d';
import { MUJOCO_SUBSTEP_SEC, type WorkerObstaclePush, type WorkerStepRequest } from './mujocoWorkerTypes';
import { analyzeContactsAndClampDepenetration } from './mujocoContactGuard';
import { captureSafeSnapshot, enforceCircuitBreaker } from './mujocoCircuitBreaker';
import { foldSubsteps } from './mujocoFoldGuard';
import { projectObstacleContacts } from './mujocoContactProjection';
import { applyDirectController, type DirectControllerContext } from './mujocoDirectController';
import { restorePropJoints } from './mujocoPropJoints';

/** Advance one request and combine the discrete events emitted by its substeps. */
export function stepDirectFrame(
  ctx: DirectControllerContext,
  req: WorkerStepRequest,
  clampedDt: number,
): { trippedInStep: boolean; pushedObstacles?: WorkerObstaclePush[] } {
  const { arenaId, bindings, data, energy, guard, manifest, model, state } = ctx;
  const normalSteps = Math.max(1, Math.min(40, Math.round(clampedDt / MUJOCO_SUBSTEP_SEC)));
  const substeps = foldSubsteps(arenaId, bindings, data, clampedDt, normalSteps);
  const stepDt = clampedDt / substeps;
  const opt = model.opt;
  if (opt) {
    opt.timestep = stepDt;
    opt.delete?.();
  }

  const jumpEdge = Boolean(req.jumpJustPressed) || (req.jump && !state.prevJumpHeld);
  state.prevJumpHeld = req.jump;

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
    stepSingleSubstep(ctx, stepDt, req, s === 0 && jumpEdge, s === substeps - 1);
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

function stepSingleSubstep(
  ctx: DirectControllerContext,
  dt: number,
  req: WorkerStepRequest,
  jumpJustPressed: boolean,
  lastSubstep: boolean,
): void {
  const { mj, model, data, manifest, playableBounds, bindings, guard, state, energy } = ctx;
  const prevSimTimeSec = Number.isFinite(data.time) ? data.time : 0;

  captureSafeSnapshot(data.qpos, bindings, guard);
  // mj_step leaves contacts at its *pre*-integration pose. Re-evaluate all supports
  // at the new pose so the first step over a ledge cannot borrow the previous load.
  // A buffered jump must use the first actual touchdown, before landing impulse.
  if (guard.supportLoadN > 0 || jumpJustPressed || state.jumpBufferTimer > 0) {
    mj.mj_forward(model, data);
  }
  analyzeContactsAndClampDepenetration(model, data, bindings, guard, dt);
  applyDirectController(ctx, dt, req, jumpJustPressed);
  mj.mj_step(model, data);
  restorePropJoints(bindings.propJoints, data.qpos, data.qvel);
  analyzeContactsAndClampDepenetration(model, data, bindings, guard, 0);
  projectObstacleContacts(ctx, lastSubstep);
  enforceCircuitBreaker(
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
    },
  );
}

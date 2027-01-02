import type { MjData, MjModel } from 'mujoco-js';
import type { ArenaId } from '@/contracts';
import { needsLowProfileTunnel } from '../referee/RuleSet2027';
import type { GuardedJointTarget } from './controllerRuntime';
import type { DirectControllerContext } from './mujocoDirectController';
import type { RobotModelBindings } from './mujocoWorkerTypes';

// Begin soft contacts 6 mm early and leave 1 mm for solver compression and display hull pad.
const CONTACT_MARGIN_M = 0.006;
export const FOLD_VISUAL_PAD_M = 0.001;
const MAX_TRAVEL_M = CONTACT_MARGIN_M - FOLD_VISUAL_PAD_M;
const TUNNEL_APPROACH_MARGIN_M = 0.56;

/**
 * Limit travel per step at low openings when articulated guarded links are present.
 * Capped at 80 substeps to prevent runaway catch-up while preserving 5 mm step resolution
 * up to 6 m/s across 50 ms.
 */
export function guardedSubsteps(
  arena: ArenaId,
  bindings: RobotModelBindings,
  data: MjData,
  seconds: number,
  normal: number,
): number {
  if (bindings.guardedMovingBodies.size === 0) return normal;
  const { rootDofAdr: dof, rootQposAdr: root } = bindings;
  const { qvel, qpos } = data;
  const distance = Math.hypot(qvel[dof], qvel[dof + 1], qvel[dof + 2]) * seconds;
  if (
    !(distance > normal * MAX_TRAVEL_M) ||
    !needsLowProfileTunnel(arena, qpos[root], qpos[root + 1], qpos[root + 2], TUNNEL_APPROACH_MARGIN_M + distance)
  ) {
    return normal;
  }
  return Math.min(80, Math.ceil(distance / MAX_TRAVEL_M));
}

/** Configure soft contact margins on links moved by the declared guarded DOFs and their descendants. */
export function configureGuardedJointContacts(model: MjModel, dofs: readonly number[]): Set<number> {
  const affected = new Set(dofs.map((dof) => model.dof_bodyid[dof] as number));
  // MuJoCo orders parents before their children.
  for (let id = 1; id < model.nbody; id++) {
    if (affected.has(model.body_parentid[id])) affected.add(id);
  }
  for (let geom = 0; geom < model.ngeom; geom++) {
    if (affected.has(model.geom_bodyid[geom])) {
      model.geom_margin[geom] = Math.max(model.geom_margin[geom], CONTACT_MARGIN_M);
    }
  }
  return affected;
}

/** Compare overlap with the soft contact margin per pair while minimizing Embind crossings. */
function penetrations(
  model: MjModel,
  data: MjData,
  movingBodies: ReadonlySet<number>,
): Map<number, number> | undefined {
  const ncon = data.ncon | 0;
  if (ncon <= 0) return undefined;
  let depths: Map<number, number> | undefined;
  const body = model.geom_bodyid;
  const ngeom = model.ngeom;
  const contacts = data.contact;
  if (!contacts) return undefined;
  try {
    for (let i = 0; i < ncon; i++) {
      const contact = contacts.get(i);
      if (!contact) continue;
      try {
        const dist = contact.dist;
        if (dist >= CONTACT_MARGIN_M) continue;
        const a = contact.geom1;
        const b = contact.geom2;
        if (!movingBodies.has(body[a]) && !movingBodies.has(body[b])) continue;
        const key = a < b ? a * ngeom + b : b * ngeom + a;
        depths ??= new Map<number, number>();
        const depth = CONTACT_MARGIN_M - dist;
        const prev = depths.get(key);
        if (prev === undefined || depth > prev) depths.set(key, depth);
      } finally {
        contact.delete();
      }
    }
  } finally {
    contacts.delete();
  }
  return depths;
}

/**
 * Generic collision-guarded kinematic joint projection with lazy fast-path:
 * 1. When articulated joints are NOT actively folding/unfolding AND the robot is far from
 *    low-clearance tunnels, writes target qpos directly with ZERO `mj_fwdPosition` probes.
 * 2. When active or near a low-clearance tunnel, probes the target endpoint FIRST (1 probe)
 *    and only falls back to multi-step arc sweep + bisection if a new penetration occurs.
 */
export function projectGuardedJoints(
  ctx: DirectControllerContext,
  targets: readonly GuardedJointTarget[],
  options?: { active?: boolean },
): boolean {
  const { mj, model, data, arenaId, bindings } = ctx;
  const count = targets.length;
  if (count === 0) return true;

  const indices: number[] = [];
  const before: number[] = [];
  const goal: number[] = [];
  const initQpos = data.qpos;
  let maxDelta = 0;

  for (let k = 0; k < count; k++) {
    const t = targets[k];
    if (!Number.isFinite(t.value)) continue;
    const mapping = bindings.jointByName.get(t.joint);
    if (!mapping || mapping.qposAdr < 0) continue;
    const cur = initQpos[mapping.qposAdr];
    indices.push(mapping.qposAdr);
    before.push(cur);
    goal.push(t.value);
    const delta = Math.abs(t.value - cur);
    if (delta > maxDelta) maxDelta = delta;
  }

  if (indices.length === 0) return true;
  if (maxDelta < 1e-9) return true;

  const write = (alpha: number) => {
    const qpos = data.qpos;
    for (let k = 0; k < indices.length; k++) {
      qpos[indices[k]] = before[k] + alpha * (goal[k] - before[k]);
    }
  };

  // Lazy fast-path: skip collision sweeps when stationary at standing pose and away from tunnels.
  const root = bindings.rootQposAdr;
  const active = Boolean(options?.active);
  const nearTunnel = needsLowProfileTunnel(
    arenaId,
    initQpos[root],
    initQpos[root + 1],
    initQpos[root + 2],
    TUNNEL_APPROACH_MARGIN_M,
  );
  const movingBodies = bindings.guardedMovingBodies;
  if (movingBodies.size === 0 || (!active && !nearTunnel)) {
    write(1);
    return true;
  }

  const sample = (alpha: number) => {
    write(alpha);
    mj.mj_fwdPosition(model, data);
    return penetrations(model, data, movingBodies);
  };

  const isDeepened = (
    candidate: Map<number, number> | undefined,
    baseline: Map<number, number> | undefined,
  ): boolean => {
    if (!candidate) return false;
    for (const [pair, depth] of candidate) {
      if (depth > (baseline?.get(pair) ?? 0) + 1e-8) return true;
    }
    return false;
  };

  // Fast endpoint probe first: avoids up to 80 sweeps when the full target arc is unobstructed.
  const steps = Math.min(80, Math.max(1, Math.ceil(maxDelta / 0.04)));
  const endpointPen = sample(1);
  if (!endpointPen) {
    return true;
  }

  if (steps === 1) {
    const baseline = sample(0);
    if (!isDeepened(endpointPen, baseline)) {
      write(1);
      return true;
    }
    let lo = 0;
    let hi = 1;
    for (let i = 0; i < 9; i++) {
      const mid = (lo + hi) * 0.5;
      if (isDeepened(sample(mid), baseline)) hi = mid;
      else lo = mid;
    }
    write(lo);
    return false;
  }

  // Multi-step arc sweep + bisection when endpoint encountered a soft-margin contact.
  for (let step = 1; step <= steps; step++) {
    let lo = (step - 1) / steps;
    let hi = step / steps;
    const candidate = step === steps ? endpointPen : sample(hi);
    if (step === steps) write(1);
    if (!candidate) continue;
    const baseline = sample(lo);
    if (!isDeepened(candidate, baseline)) {
      write(hi);
      continue;
    }
    for (let i = 0; i < 9; i++) {
      const mid = (lo + hi) * 0.5;
      if (isDeepened(sample(mid), baseline)) hi = mid;
      else lo = mid;
    }
    write(lo);
    return false;
  }
  return true;
}

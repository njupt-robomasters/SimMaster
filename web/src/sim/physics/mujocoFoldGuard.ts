import type { MjData, MjModel } from 'mujoco-js';
import type { ArenaId } from '@/contracts';
import { needsLowProfileTunnel } from '../referee/RuleSet2027';
import type { DirectControllerContext } from './mujocoDirectController';
import type { FoldBinding, GimbalFoldState, RobotModelBindings } from './mujocoWorkerTypes';

// A completely folded 240 mm turret has 10 mm clearance. Begin soft contacts
// 6 mm early and leave 1 mm for solver compression and the simplified hull.
const CONTACT_MARGIN_M = 0.006;
// The display mesh extends ~0.5 mm beyond the simplified collision hull near
// the yaw bearing. Account for that gap even for a *positive* MuJoCo distance.
const VISUAL_PAD_M = 0.001;
const MAX_TRAVEL_M = CONTACT_MARGIN_M - VISUAL_PAD_M;

/** Limit travel per step at low openings. A 6 m/s approach otherwise covers
 * 15 mm before MuJoCo can react to a 20 mm lintel, even with the turret still. */
export function foldSubsteps(
  arena: ArenaId, bindings: RobotModelBindings, data: MjData, seconds: number, normal: number,
): number {
  if (!bindings.foldBinding) return normal;
  const { rootDofAdr: dof, rootQposAdr: root } = bindings;
  const { qvel, qpos } = data;
  const distance = Math.hypot(qvel[dof], qvel[dof + 1], qvel[dof + 2]) * seconds;
  if (!(distance > normal * MAX_TRAVEL_M) ||
      !needsLowProfileTunnel(arena, qpos[root], qpos[root + 1], qpos[root + 2], 0.56 + distance)) return normal;
  return Math.min(160, Math.ceil(distance / MAX_TRAVEL_M));
}

/** Only links moved by the folding mechanism and its compensating gimbal drives. */
export function configureFoldContacts(model: MjModel, dofs: number[]): Set<number> {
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

/** Compare overlap with the soft contact margin per pair. Waiting for physical
 * penetration lets a held fold command keep pushing against the lip and jack
 * the wheels off the floor. Always allow separating motion. */
function penetrations(model: MjModel, data: MjData, fb: FoldBinding) {
  let depths: Map<number, number> | undefined;
  if (!data.ncon) return depths;
  const body = model.geom_bodyid;
  const contacts = data.contact;
  try {
    for (let i = 0; i < data.ncon; i++) {
      const contact = contacts.get(i);
      if (!contact) continue;
      try {
        if (contact.dist >= CONTACT_MARGIN_M) continue;
        const a = contact.geom1;
        const b = contact.geom2;
        if (!fb.movingBodies.has(body[a]) && !fb.movingBodies.has(body[b])) continue;
        const key = Math.min(a, b) * model.ngeom + Math.max(a, b);
        depths ??= new Map<number, number>();
        depths.set(key, Math.max(depths.get(key) ?? 0, CONTACT_MARGIN_M - contact.dist));
      } finally {
        contact.delete();
      }
    }
  } finally {
    contacts.delete();
  }
  return depths;
}

/** Project a kinematic fold command onto a reachable pose. The chassis and wheel
 * joints remain under solver control, so a rejected command cannot trap the driver. */
export function applyGuardedFold(
  ctx: DirectControllerContext,
  fb: FoldBinding,
  next: GimbalFoldState,
  yawTarget: number,
  pitchTarget: number,
): boolean {
  const { mj, model, data, bindings, state } = ctx;
  const indices = [fb.smallYawQpos, fb.foldPitchQpos, fb.followerQpos,
    bindings.gimbalYawQposAdr, bindings.gimbalPitchQposAdr];
  const before = indices.map((i) => data.qpos[i]);
  const target = [next.yawRad, next.pitchRad, -next.pitchRad, yawTarget, pitchTarget];
  const write = (alpha: number) => {
    const qpos = data.qpos;
    for (let k = 0; k < indices.length; k++) {
      if (indices[k] >= 0) qpos[indices[k]] = before[k] + alpha * (target[k] - before[k]);
    }
  };
  const sample = (alpha: number) => {
    write(alpha);
    mj.mj_fwdPosition(model, data);
    return penetrations(model, data, fb);
  };

  // A mouse snap can turn the compensating gimbal considerably farther than
  // one fold increment. Sweep those arcs rather than testing only the endpoint.
  let steps = 0;
  for (let k = 0; k < indices.length; k++) {
    if (indices[k] >= 0) steps = Math.max(steps, Math.ceil(Math.abs(target[k] - before[k]) / 0.04));
  }
  steps = Math.min(steps, 80); // at most half a turn using the shortest yaw path
  for (let step = 1; step <= steps; step++) {
    let lo = (step - 1) / steps;
    let hi = step / steps;
    const candidate = sample(hi);
    if (!candidate) continue;
    const baseline = sample(lo);
    const blocked = (depths: Map<number, number> | undefined) => {
      if (!depths) return false;
      for (const [pair, depth] of depths) {
        if (depth > (baseline?.get(pair) ?? 0) + 1e-8) return true;
      }
      return false;
    };
    if (!blocked(candidate)) {
      write(hi);
      continue;
    }
    for (let i = 0; i < 9; i++) {
      const mid = (lo + hi) / 2;
      if (blocked(sample(mid))) hi = mid;
      else lo = mid;
    }
    write(lo);
    const yawRad = data.qpos[fb.smallYawQpos];
    const pitchRad = data.qpos[fb.foldPitchQpos];
    state.foldState = {
      yawRad, pitchRad,
      folded: Math.abs(yawRad - fb.geometry.yawSafeRad) < .001 &&
        Math.abs(pitchRad - fb.geometry.pitchFoldRad) < .001,
    };
    return false;
  }
  state.foldState = next;
  return true;
}

/** MuJoCo integrates *after* its contact pass. Chassis inertia, notably tipping
 * under braking, can still carry a stationary turret into the ceiling. Project
 * only that small solver residual along the contact normal, never the wheels'
 * floor contacts or the tangential drive velocity needed to back out. */
export function projectFoldContacts(
  mj: DirectControllerContext['mj'], model: MjModel, data: MjData,
  bindings: RobotModelBindings, arena: ArenaId,
): void {
  const { foldBinding, rootQposAdr: root, rootDofAdr: dof } = bindings;
  if (!foldBinding) return;
  const position = data.qpos;
  if (!needsLowProfileTunnel(arena, position[root], position[root + 1], position[root + 2])) return;
  for (let pass = 0; pass < 3; pass++) {
    mj.mj_fwdPosition(model, data);
    const body = model.geom_bodyid;
    const contacts = data.contact;
    let depth = 0, nx = 0, ny = 0, nz = 0;
    try {
      for (let i = 0; i < data.ncon; i++) {
        const c = contacts.get(i);
        if (!c) continue;
        try {
          if (VISUAL_PAD_M - c.dist <= depth) continue;
          const a = body[c.geom1], b = body[c.geom2];
          const sign = foldBinding.movingBodies.has(b) && a === 0 ? 1 :
            foldBinding.movingBodies.has(a) && b === 0 ? -1 : 0;
          if (!sign) continue;
          const normal = c.frame;
          nx = sign * normal[0];
          ny = sign * normal[1];
          nz = sign * normal[2];
          depth = VISUAL_PAD_M - c.dist;
        } finally {
          c.delete();
        }
      }
    } finally {
      contacts.delete();
    }
    if (!depth) break;
    const { qpos, qvel } = data;
    const inward = Math.min(0, nx * qvel[dof] + ny * qvel[dof + 1] + nz * qvel[dof + 2]);
    qpos[root] += nx * depth;
    qpos[root + 1] += ny * depth;
    qpos[root + 2] += nz * depth;
    qvel[dof] -= nx * inward;
    qvel[dof + 1] -= ny * inward;
    qvel[dof + 2] -= nz * inward;
  }
}

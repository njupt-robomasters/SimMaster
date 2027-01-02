import { needsLowProfileTunnel } from '../referee/RuleSet2027';
import type { DirectControllerContext } from './mujocoDirectController';
import { FOLD_VISUAL_PAD_M } from './mujocoFoldGuard';

// A precisely tangent convex pair can alternate between different GJK faces.
// Leave 0.05 mm after separation to avoid a spurious deep contact on re-query.
const SEPARATION_M = 0.00005;

/**
 * `mj_step` computes contacts *before* integration. At 6 m/s the last substep
 * can therefore publish a pose 15 mm inside a wall. Resolve that residual at
 * the outgoing pose, also checking each substep at thin tunnel entrances.
 * Leave support forces, angular velocity and tangential sliding to MuJoCo.
 * Returns true if the root pose was shifted.
 */
export function projectObstacleContacts(ctx: DirectControllerContext, lastSubstep: boolean): boolean {
  const { mj, model, data, projectionData: probe, bindings, arenaId, guard } = ctx;
  const { guardedMovingBodies, rootQposAdr: root, rootDofAdr: dof, ownedBodyIds } = bindings;
  const position = data.qpos;
  const tunnel =
    guardedMovingBodies.size > 0 &&
    needsLowProfileTunnel(arenaId, position[root], position[root + 1], position[root + 2]);
  if (!tunnel && !lastSubstep) return false;

  // Skip the probe pass on stationary open-ground frames with no wall proximity.
  if (!tunnel && guard.wallGraceSeconds <= 0) {
    const qvel = data.qvel;
    const speedSq = qvel[dof] * qvel[dof] + qvel[dof + 1] * qvel[dof + 1];
    if (speedSq < 0.0025 && Math.abs(qvel[dof + 5]) < 0.1) return false;
  }

  // Query a separate position state. Reusing live data reshuffles the solver's
  // force rows or overwrites its warm start during unsupported motion.
  probe.qpos.set(position);
  probe.mocap_pos.set(data.mocap_pos);
  probe.mocap_quat.set(data.mocap_quat);

  let moved = false;
  // Re-query after each correction: at a corner the deepest contact can change.
  for (let pass = 0; pass < 3; pass++) {
    mj.mj_fwdPosition(model, probe);
    const ncon = probe.ncon | 0;
    if (ncon <= 0) return moved;
    const body = model.geom_bodyid;
    const contacts = probe.contact;
    let depth = 0;
    let nx = 0;
    let ny = 0;
    let nz = 0;
    try {
      for (let i = 0; i < ncon; i++) {
        const c = contacts.get(i);
        if (!c) continue;
        try {
          const a = body[c.geom1];
          const b = body[c.geom2];
          // Moving props and remote robots have their own impulse/push response.
          const sign = a === 0 && ownedBodyIds.has(b) ? 1 : b === 0 && ownedBodyIds.has(a) ? -1 : 0;
          if (!sign) continue;
          const guardedLink = tunnel && guardedMovingBodies.has(sign > 0 ? b : a);
          const penetration = (guardedLink ? FOLD_VISUAL_PAD_M : SEPARATION_M) - c.dist;
          if (penetration <= depth) continue;
          const normal = c.frame;
          // Floors, ramps and kerb tops must compress the suspension naturally.
          if (!guardedLink && sign * normal[2] >= 0.35) continue;
          nx = sign * normal[0];
          ny = sign * normal[1];
          nz = sign * normal[2];
          depth = penetration;
        } finally {
          c.delete();
        }
      }
    } finally {
      contacts.delete();
    }
    if (!depth) return moved;
    const { qpos, qvel } = data;
    const inward = Math.min(0, nx * qvel[dof] + ny * qvel[dof + 1] + nz * qvel[dof + 2]);
    qpos[root] += nx * depth;
    qpos[root + 1] += ny * depth;
    qpos[root + 2] += nz * depth;
    probe.qpos[root] = qpos[root];
    probe.qpos[root + 1] = qpos[root + 1];
    probe.qpos[root + 2] = qpos[root + 2];
    qvel[dof] -= nx * inward;
    qvel[dof + 1] -= ny * inward;
    qvel[dof + 2] -= nz * inward;
    moved = true;
  }
  return moved;
}

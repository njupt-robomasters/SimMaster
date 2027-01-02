import type { MainModule, MjData, MjModel } from 'mujoco-js';
import type { RobotManifest } from '../types';
import type { ArenaPlayableBounds } from '../referee/RuleSet2027';
import {
  MAX_DEPENETRATION_SPEED_MPS,
  TIRE_LOAD_RAMP_SEC,
  type ContactGuardState,
  type RobotModelBindings,
} from './mujocoWorkerTypes';

export { captureSafeSnapshot, enforceCircuitBreaker } from './mujocoCircuitBreaker';

export function queryGroundZ(
  mj: MainModule,
  model: MjModel,
  data: MjData,
  baseBodyId: number,
  x: number,
  y: number,
  searchFromZ: number,
): number | null {
  try {
    if (typeof mj.mj_ray !== 'function') return null;
    const geomIdOut = new Int32Array(1);
    const dist = mj.mj_ray(
      model,
      data,
      [x, y, searchFromZ],
      [0, 0, -1],
      [1, 0, 0, 0, 0, 1],
      1,
      baseBodyId,
      geomIdOut,
    );
    if (Number.isFinite(dist) && dist >= 0 && dist < 20) {
      return searchFromZ - dist;
    }
    return null;
  } catch {
    return null;
  }
}

export function isTurnBlocked(
  model: MjModel,
  data: MjData,
  ownedBodyIds: ReadonlySet<number>,
): boolean {
  const ncon = data.ncon | 0;
  if (ncon <= 0) return false;
  const geomBody = model.geom_bodyid;
  // Fetch `data.contact` ONCE and `.delete()` every Embind handle to guarantee zero WASM heap leaks.
  const contacts = data.contact;
  if (!contacts) return false;
  try {
    const count =
      typeof contacts.size === 'function' ? Math.min(ncon, contacts.size() | 0) : ncon;
    for (let i = 0; i < count; i++) {
      const contact = contacts.get(i);
      if (!contact) continue;
      let blocked = false;
      try {
        if (contact.dist < -0.003) {
          const g1 = contact.geom1;
          const g2 = contact.geom2;
          const own1 = g1 >= 0 && ownedBodyIds.has(geomBody[g1]);
          const own2 = g2 >= 0 && ownedBodyIds.has(geomBody[g2]);
          blocked = own1 !== own2;
        }
      } finally {
        contact.delete?.();
      }
      if (blocked) return true;
    }
    return false;
  } finally {
    contacts.delete?.();
  }
}

/**
 * Advance cached contact timers/traction ramp without re-crossing WASM when
 * `data.contact` has already been analyzed for the current pose.
 */
export function advanceContactGuardTimers(
  bindings: RobotModelBindings,
  guard: ContactGuardState,
  dtDecay: number,
): void {
  if (dtDecay > 0) {
    guard.wallGraceSeconds = Math.max(0, guard.wallGraceSeconds - dtDecay);
  }
  const support = guard.wheelLoadN / (bindings.totalMassKg * 9.81);
  guard.traction = guard.isGrounded
    ? Math.min(1, support, guard.traction + dtDecay / TIRE_LOAD_RAMP_SEC)
    : 0;
  if (guard.isGrounded) {
    guard.timeSinceGrounded = 0;
  } else if (dtDecay > 0) {
    guard.timeSinceGrounded = Math.min(10, guard.timeSinceGrounded + dtDecay);
  }
}

export function analyzeContactsAndClampDepenetration(
  model: MjModel,
  data: MjData,
  bindings: RobotModelBindings,
  guard: ContactGuardState,
  dtDecay: number,
  clearRemoteContacts = dtDecay > 0,
): void {
  if (dtDecay > 0) {
    guard.wallGraceSeconds = Math.max(0, guard.wallGraceSeconds - dtDecay);
  }
  if (clearRemoteContacts) {
    guard.remoteObstacleContacts.clear();
  }
  guard.supportLoadN = 0;
  guard.wheelLoadN = 0;
  guard.wallNormals.length = 0;
  guard.separation.x = 0;
  guard.separation.y = 0;

  const ncon = data.ncon | 0;
  if (ncon > 0) {
    const contacts = data.contact;
    if (contacts) {
      try {
        const count =
          typeof contacts.size === 'function' ? Math.min(ncon, contacts.size() | 0) : ncon;
        const geomBody = model.geom_bodyid;
        const forces = data.efc_force;
        const owned = bindings.ownedBodyIds;
        const wheelBodies = bindings.wheelContactBodyIds;
        const remoteBodies = bindings.remoteProxyBodyIds;
        const propBodies = bindings.propBodyIds;
        const checkSupport = guard.jumpLockoutTimer <= 0;

        for (let c = 0; c < count; c++) {
          const contact = contacts.get(c);
          if (!contact) continue;
          let g1 = -1;
          let g2 = -1;
          let b1 = 0;
          let b2 = 0;
          let own1 = false;
          let own2 = false;
          let dist = 0;
          let f0 = 0;
          let f1 = 0;
          let f2 = 0;
          let address = -1;
          let dimension = 0;
          try {
            g1 = contact.geom1;
            g2 = contact.geom2;
            b1 = g1 >= 0 ? geomBody[g1] : 0;
            b2 = g2 >= 0 ? geomBody[g2] : 0;
            own1 = owned.has(b1);
            own2 = owned.has(b2);
            if (own1 === own2) continue;
            dist = contact.dist;
            const frame = contact.frame;
            f0 = frame[0] ?? 0;
            f1 = frame[1] ?? 0;
            f2 = frame[2] ?? 0;
            if (checkSupport) {
              const nzPreview = own2 ? f2 : -f2;
              if (nzPreview > 0.52) {
                address = contact.efc_address;
                dimension = contact.dim;
              }
            }
          } finally {
            contact.delete?.();
          }

          if (!Number.isFinite(dist) || !Number.isFinite(f0) || !Number.isFinite(f1) || !Number.isFinite(f2)) {
            continue;
          }

          // Normal points geom1 -> geom2; orient outward onto robot body
          const sign = own2 ? 1 : -1;
          const nx = f0 * sign;
          const ny = f1 * sign;
          const nz = f2 * sign;

          if (nz > 0.52 && checkSupport && address >= 0 && !remoteBodies.has(own1 ? b2 : b1)) {
            const rows = bindings.pyramidalCone && dimension > 1 ? 2 * (dimension - 1) : 1;
            let normal = 0;
            for (let row = 0; row < rows; row++) normal += forces[address + row];
            if (Number.isFinite(normal) && normal > 0) {
              guard.supportLoadN += normal * nz;
              if (wheelBodies.has(own1 ? b1 : b2)) guard.wheelLoadN += normal * nz;
            }
          } else if (Math.abs(nz) < 0.35) {
            const horizLen = Math.hypot(nx, ny);
            if (horizLen > 1e-5) {
              const wnx = nx / horizLen;
              const wny = ny / horizLen;
              guard.wallGraceSeconds = 0.035;
              guard.wallNormals.push({ x: wnx, y: wny });
              const otherBody = own1 ? b2 : b1;
              const remoteProxy = bindings.remoteProxyByBodyId.get(otherBody);
              if (remoteProxy && remoteProxy.activeRobotId > 0) {
                const pen = Math.max(0, -dist);
                const prev = guard.remoteObstacleContacts.get(remoteProxy.activeRobotId);
                if (!prev || pen >= prev.maxPen) {
                  guard.remoteObstacleContacts.set(remoteProxy.activeRobotId, {
                    robotId: remoteProxy.activeRobotId,
                    nx: -wnx,
                    ny: -wny,
                    maxPen: prev ? Math.max(prev.maxPen, pen) : pen,
                    pushable: remoteProxy.pushable,
                  });
                }
              }
              if (
                (otherBody === 0 || propBodies.has(otherBody) || remoteBodies.has(otherBody)) &&
                dist < -0.006
              ) {
                const pen = -dist;
                if (pen * pen > guard.separation.x * guard.separation.x + guard.separation.y * guard.separation.y) {
                  guard.separation.x = wnx * pen;
                  guard.separation.y = wny * pen;
                }
              }
            }
          }

          if (dist < -0.005) {
            clampOutwardVelocityAlongNormal(
              data.qvel,
              bindings.rootDofAdr,
              nx,
              ny,
              nz,
              MAX_DEPENETRATION_SPEED_MPS,
            );
          }
        }
      } finally {
        contacts.delete?.();
      }
    }
  }

  guard.isGrounded = guard.wheelLoadN > 1e-6;
  const support = guard.wheelLoadN / (bindings.totalMassKg * 9.81);
  guard.traction = guard.isGrounded ? Math.min(1, support, guard.traction + dtDecay / TIRE_LOAD_RAMP_SEC) : 0;
  if (guard.isGrounded) {
    guard.timeSinceGrounded = 0;
  } else if (dtDecay > 0) {
    guard.timeSinceGrounded = Math.min(10, guard.timeSinceGrounded + dtDecay);
  }

  if (dtDecay === 0) {
    const sepLen = Math.hypot(guard.separation.x, guard.separation.y);
    if (sepLen > 0.002) {
      const nx = guard.separation.x / sepLen;
      const ny = guard.separation.y / sepLen;
      const push = Math.min(0.012, sepLen - 0.002);
      const qpos = data.qpos;
      const qvel = data.qvel;
      qpos[bindings.rootQposAdr + 0] += push * nx;
      qpos[bindings.rootQposAdr + 1] += push * ny;
      const inward = Math.min(
        0,
        qvel[bindings.rootDofAdr + 0] * nx + qvel[bindings.rootDofAdr + 1] * ny,
      );
      qvel[bindings.rootDofAdr + 0] -= inward * nx;
      qvel[bindings.rootDofAdr + 1] -= inward * ny;
    }
  }
}

/**
 * Layer 3 Anti-Clipping (1:1 port of native `ResolveOverlapsSmoothlyUnlocked`):
 * Runs pure geometric collision detection (`mj_fwdPosition` + `mj_collision`) and
 * smoothly shifts an overlapping robot out of arena obstacles & other robots BEFORE stepping,
 * zeroing inward velocity so spawns/resets never trigger explosive solver impulses.
 */
export function resolveOverlapsSmoothly(
  mj: MainModule,
  model: MjModel,
  data: MjData,
  bindings: RobotModelBindings,
  playableBounds: ArenaPlayableBounds,
  manifest: RobotManifest | null,
): number {
  const localRadius = Math.max(0.24, manifest?.standingPose.collisionRadiusM ?? 0.28);
  const localHeight = Math.max(0.3, manifest?.standingPose.collisionHeightM ?? 0.56);
  const localBaseH = manifest?.standingPose.baseHeightM ?? 0.2;
  const geomBody = model.geom_bodyid;
  let pushCount = 0;

  for (let iter = 0; iter < 16; iter++) {
    mj.mj_fwdPosition(model, data);
    if (typeof mj.mj_collision === 'function') {
      mj.mj_collision(model, data);
    }

    let sumDx = 0;
    let sumDy = 0;
    let sumDz = 0;
    let maxPen = 0;
    let worstNx = 0;
    let worstNy = 0;
    let worstNz = 0;

    const ncon = data.ncon | 0;
    if (ncon > 0) {
      const contacts = data.contact;
      if (contacts) {
        try {
          const count =
            typeof contacts.size === 'function' ? Math.min(ncon, contacts.size() | 0) : ncon;
          for (let c = 0; c < count; c++) {
            const contact = contacts.get(c);
            if (!contact) continue;
            let dist = 0;
            let g1 = -1;
            let g2 = -1;
            let f0 = 0;
            let f1 = 0;
            let f2 = 0;
            try {
              dist = contact.dist;
              if (!Number.isFinite(dist) || dist >= -0.003) continue;
              g1 = contact.geom1;
              g2 = contact.geom2;
              const frame = contact.frame;
              f0 = frame[0] ?? 0;
              f1 = frame[1] ?? 0;
              f2 = frame[2] ?? 0;
            } finally {
              contact.delete?.();
            }
            const b1 = g1 >= 0 ? geomBody[g1] : 0;
            const b2 = g2 >= 0 ? geomBody[g2] : 0;
            const own1 = bindings.ownedBodyIds.has(b1);
            const own2 = bindings.ownedBodyIds.has(b2);
            if (own1 === own2) continue;

            const sign = own2 ? 1 : -1;
            const nx = f0 * sign;
            const ny = f1 * sign;
            const nz = f2 * sign;
            if (nz > 0.7 && dist > -0.018) continue;

            const pen = -dist;
            if (pen > maxPen) {
              maxPen = pen;
              worstNx = nx;
              worstNy = ny;
              worstNz = nz;
            }
            sumDx += nx * pen;
            sumDy += ny * pen;
            sumDz += nz > 0.25 ? nz * pen : 0;
          }
        } finally {
          contacts.delete?.();
        }
      }
    }

    // Also enforce comfortable robot-to-robot horizontal clearance against active remote proxies
    const qpos = data.qpos;
    const mocapPos = data.mocap_pos;
    if (mocapPos && bindings.remoteProxies.length > 0) {
      const rx = qpos[bindings.rootQposAdr + 0];
      const ry = qpos[bindings.rootQposAdr + 1];
      const rz = qpos[bindings.rootQposAdr + 2];
      const rBottom = rz - localBaseH;
      const rTop = rBottom + localHeight;
      for (const proxy of bindings.remoteProxies) {
        if (proxy.activeRobotId <= 0) continue;
        const pOff = proxy.mocapId * 3;
        const px = mocapPos[pOff + 0];
        const py = mocapPos[pOff + 1];
        const pz = mocapPos[pOff + 2];
        const pBottom = pz - proxy.halfHeightM;
        const pTop = pz + proxy.halfHeightM;
        if (rTop <= pBottom || pTop <= rBottom) continue;

        const dxR = rx - px;
        const dyR = ry - py;
        const distR = Math.hypot(dxR, dyR);
        const minSep = Math.max(0.54, localRadius + proxy.radiusM);
        if (distR < minSep) {
          const penR = minSep - distR;
          const rnx = distR > 1e-4 ? dxR / distR : 1;
          const rny = distR > 1e-4 ? dyR / distR : 0;
          if (penR > maxPen) {
            maxPen = penR;
            worstNx = rnx;
            worstNy = rny;
            worstNz = 0;
          }
          sumDx += rnx * penR;
          sumDy += rny * penR;
        }
      }
    }

    if (maxPen <= 0.003) break;

    let len = Math.hypot(sumDx, sumDy, sumDz);
    if (len < 1e-6) {
      sumDx = 1;
      sumDy = 0;
      sumDz = 0;
      len = 1;
    }

    const step = Math.min(0.09, Math.max(0.005, maxPen + 0.006));
    let nextX = qpos[bindings.rootQposAdr + 0] + (sumDx / len) * step;
    let nextY = qpos[bindings.rootQposAdr + 1] + (sumDy / len) * step;
    const nextZ = qpos[bindings.rootQposAdr + 2] + Math.max(0, (sumDz / len) * step);

    if (!playableBounds.isInfinite) {
      const pad = Math.max(0.28, localRadius);
      nextX = Math.max(playableBounds.minX + pad, Math.min(playableBounds.maxX - pad, nextX));
      nextY = Math.max(playableBounds.minY + pad, Math.min(playableBounds.maxY - pad, nextY));
    }

    qpos[bindings.rootQposAdr + 0] = nextX;
    qpos[bindings.rootQposAdr + 1] = nextY;
    qpos[bindings.rootQposAdr + 2] = nextZ;

    const qvel = data.qvel;
    const dOff = bindings.rootDofAdr;
    const vn =
      qvel[dOff + 0] * worstNx +
      qvel[dOff + 1] * worstNy +
      qvel[dOff + 2] * worstNz;
    if (vn < 0) {
      qvel[dOff + 0] -= vn * worstNx;
      qvel[dOff + 1] -= vn * worstNy;
      qvel[dOff + 2] -= vn * worstNz;
    }
    pushCount++;
  }

  return pushCount;
}

function clampOutwardVelocityAlongNormal(
  qvel: Float64Array,
  rootDofAdr: number,
  nx: number,
  ny: number,
  nz: number,
  maxSpeed: number,
): void {
  const vx = qvel[rootDofAdr + 0];
  const vy = qvel[rootDofAdr + 1];
  const vz = qvel[rootDofAdr + 2];
  const vn = vx * nx + vy * ny + vz * nz;
  if (vn > maxSpeed) {
    const excess = vn - maxSpeed;
    qvel[rootDofAdr + 0] -= excess * nx;
    qvel[rootDofAdr + 1] -= excess * ny;
    qvel[rootDofAdr + 2] -= excess * nz;
  }
}

import type { MainModule, MjData, MjModel } from 'mujoco-js';
import type { RobotManifest } from '../types';
import type { ArenaPlayableBounds } from '../referee/RuleSet2027';
import type { ChassisEnergy2027 } from '../referee/ChassisEnergy2027';
import {
  MAX_ANGULAR_SPEED_RAD_S,
  MAX_DEPENETRATION_SPEED_MPS,
  MAX_LINEAR_SPEED_MPS,
  TIRE_LOAD_RAMP_SEC,
  type ContactGuardState,
  type DirectControllerState,
  type RobotModelBindings,
} from './mujocoWorkerTypes';
import { restorePropJoints } from './mujocoSceneComposer';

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
  // Fetch `data.contact` ONCE and `.delete()` the Embind MjContactVec handle to prevent
  // massive WASM linear-memory leaks (which otherwise trigger `WebAssembly.Memory.grow()`
  // and detach live TypedArray views).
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

export function analyzeContactsAndClampDepenetration(
  model: MjModel,
  data: MjData,
  bindings: RobotModelBindings,
  guard: ContactGuardState,
  dtDecay: number,
): void {
  if (dtDecay > 0) {
    guard.wallGraceSeconds = Math.max(0, guard.wallGraceSeconds - dtDecay);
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
        for (let c = 0; c < count; c++) {
          const contact = contacts.get(c);
          if (!contact) continue;
          let address = -1;
          let dimension = 0;
          let dist = 0;
          let g1 = -1;
          let g2 = -1;
          let f0 = 0;
          let f1 = 0;
          let f2 = 0;
          try {
            address = contact.efc_address;
            dimension = contact.dim;
            dist = contact.dist;
            g1 = contact.geom1;
            g2 = contact.geom2;
            const frame = contact.frame;
            f0 = frame[0] ?? 0;
            f1 = frame[1] ?? 0;
            f2 = frame[2] ?? 0;
          } finally {
            contact.delete?.();
          }

          if (!Number.isFinite(dist) || !Number.isFinite(f0) || !Number.isFinite(f1) || !Number.isFinite(f2)) {
            continue;
          }

          const b1 = g1 >= 0 ? geomBody[g1] : 0;
          const b2 = g2 >= 0 ? geomBody[g2] : 0;
          const own1 = bindings.ownedBodyIds.has(b1);
          const own2 = bindings.ownedBodyIds.has(b2);
          if (own1 === own2) continue;

          // Normal points geom1 -> geom2; orient outward onto robot body
          const sign = own2 ? 1 : -1;
          const nx = f0 * sign;
          const ny = f1 * sign;
          const nz = f2 * sign;

          // The constraint solver gives the actual support load, including roller contacts.
          // Pyramidal cones distribute their normal force across both edges per friction axis.
          if (nz > 0.52 && guard.jumpLockoutTimer <= 0 && address >= 0 &&
              !bindings.remoteProxyBodyIds.has(own1 ? b2 : b1)) {
            const rows = bindings.pyramidalCone && dimension > 1 ? 2 * (dimension - 1) : 1;
            let normal = 0;
            for (let row = 0; row < rows; row++) normal += forces[address + row];
            if (Number.isFinite(normal) && normal > 0) {
              guard.supportLoadN += normal * nz;
              if (bindings.wheelContactBodyIds.has(own1 ? b1 : b2)) guard.wheelLoadN += normal * nz;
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
                    // Outward normal from local robot toward remote obstacle is (-wnx, -wny)
                    nx: -wnx,
                    ny: -wny,
                    maxPen: prev ? Math.max(prev.maxPen, pen) : pen,
                    pushable: remoteProxy.pushable,
                  });
                }
              }
              if (
                (otherBody === 0 ||
                  bindings.propBodyIds.has(otherBody) ||
                  bindings.remoteProxyBodyIds.has(otherBody)) &&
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
  // Never extrapolate support into free flight. Fade in after touchdown over 30 ms.
  const support = guard.wheelLoadN / (bindings.totalMassKg * 9.81);
  guard.traction = guard.isGrounded ? Math.min(1, support, guard.traction + dtDecay / TIRE_LOAD_RAMP_SEC) : 0;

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
              g1 = contact.geom1;
              g2 = contact.geom2;
              const frame = contact.frame;
              f0 = frame[0] ?? 0;
              f1 = frame[1] ?? 0;
              f2 = frame[2] ?? 0;
            } finally {
              contact.delete?.();
            }
            if (!Number.isFinite(dist) || dist >= -0.003) continue;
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

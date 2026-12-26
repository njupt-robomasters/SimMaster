import type { MainModule, MjData, MjModel } from 'mujoco-js';
import type { RobotManifest } from '../types';
import type { ArenaPlayableBounds } from '../referee/RuleSet2027';
import type { ChassisEnergy2027 } from '../referee/ChassisEnergy2027';
import {
  MAX_ANGULAR_SPEED_RAD_S,
  MAX_DEPENETRATION_SPEED_MPS,
  MAX_LINEAR_SPEED_MPS,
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
    guard.groundContactGraceTimer = Math.max(0, guard.groundContactGraceTimer - dtDecay);
    guard.wallGraceSeconds = Math.max(0, guard.wallGraceSeconds - dtDecay);
  }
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

          if (nz > 0.52 && guard.jumpLockoutTimer <= 0) {
            guard.groundContactGraceTimer = 0.03;
          } else if (Math.abs(nz) < 0.35) {
            const horizLen = Math.hypot(nx, ny);
            if (horizLen > 1e-5) {
              const wnx = nx / horizLen;
              const wny = ny / horizLen;
              guard.wallGraceSeconds = 0.035;
              guard.wallNormals.push({ x: wnx, y: wny });
              const otherBody = own1 ? b2 : b1;
              if ((otherBody === 0 || bindings.propBodyIds.has(otherBody)) && dist < -0.006) {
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

  guard.isGrounded = guard.jumpLockoutTimer <= 0 && guard.groundContactGraceTimer > 0;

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

import type { MjData, MjModel } from 'mujoco-js';
import { clamp } from '../math3d';
import type { RobotModelBindings, WorkerRobotObstacle } from './mujocoWorkerTypes';

export function sameObstacle(a: WorkerRobotObstacle, b: WorkerRobotObstacle): boolean {
  return a.robotId === b.robotId && a.pushable === b.pushable &&
    a.radiusM === b.radiusM && a.halfHeightM === b.halfHeightM &&
    a.position.x === b.position.x && a.position.y === b.position.y && a.position.z === b.position.z &&
    a.orientation.x === b.orientation.x && a.orientation.y === b.orientation.y &&
    a.orientation.z === b.orientation.z && a.orientation.w === b.orientation.w;
}

/**
 * Synchronizes active other-robot cylinder colliders into the zero-DOF mocap proxy pool
 * (`remote_0..remote_12`) with exact 1:1 native HIL bitmask semantics:
 * - Active proxy: `contype = 4` (Bit 2), `conaffinity = 2` (collides ONLY with local robot Bit 1).
 * - Parked proxy: `contype = 0`, `conaffinity = 0`, parked at `z = 60 + 2 * i` (zero contact cost).
 * Updates `geom_size`, `geom_rbound`, and `geom_aabb` so MuJoCo broadphase stays exact for any robot package.
 */
export function syncRemoteRobotProxies(
  model: MjModel,
  data: MjData,
  bindings: RobotModelBindings,
  obstacles: readonly WorkerRobotObstacle[],
): number {
  const proxies = bindings.remoteProxies;
  if (proxies.length === 0) return 0;

  const mocapPos = data.mocap_pos;
  const mocapQuat = data.mocap_quat;
  const contype = model.geom_contype;
  const conaff = model.geom_conaffinity;
  const geomSize = model.geom_size;
  const geomRbound = model.geom_rbound;
  const geomAabb = model.geom_aabb;
  if (!mocapPos || !mocapQuat || !contype || !conaff || !geomSize) return 0;

  let count = 0;
  for (let i = 0; i < obstacles.length && count < proxies.length; i++) {
    const obs = obstacles[i];
    if (
      !obs ||
      !Number.isFinite(obs.position.x) ||
      !Number.isFinite(obs.position.y) ||
      !Number.isFinite(obs.position.z)
    ) {
      continue;
    }

    const proxy = proxies[count];
    const q = obs.orientation;
    const qx = Number.isFinite(q?.x) ? q.x : 0;
    const qy = Number.isFinite(q?.y) ? q.y : 0;
    const qz = Number.isFinite(q?.z) ? q.z : 0;
    const qw = Number.isFinite(q?.w) ? q.w : 1;
    const qLen = Math.hypot(qx, qy, qz, qw);
    const invQ = qLen > 1e-6 ? 1 / qLen : 0;

    const pOff = proxy.mocapId * 3;
    mocapPos[pOff + 0] = obs.position.x;
    mocapPos[pOff + 1] = obs.position.y;
    mocapPos[pOff + 2] = obs.position.z;

    const qOff = proxy.mocapId * 4;
    if (invQ > 0) {
      mocapQuat[qOff + 0] = qw * invQ;
      mocapQuat[qOff + 1] = qx * invQ;
      mocapQuat[qOff + 2] = qy * invQ;
      mocapQuat[qOff + 3] = qz * invQ;
    } else {
      mocapQuat[qOff + 0] = 1;
      mocapQuat[qOff + 1] = 0;
      mocapQuat[qOff + 2] = 0;
      mocapQuat[qOff + 3] = 0;
    }

    const radiusM = clamp(Number.isFinite(obs.radiusM) ? obs.radiusM : 0.28, 0.12, 0.65);
    const halfHeightM = clamp(Number.isFinite(obs.halfHeightM) ? obs.halfHeightM : 0.25, 0.08, 0.6);

    const sOff = proxy.geomId * 3;
    geomSize[sOff + 0] = radiusM;
    geomSize[sOff + 1] = halfHeightM;
    geomSize[sOff + 2] = 0;
    if (geomRbound) {
      geomRbound[proxy.geomId] = Math.hypot(radiusM, halfHeightM);
    }
    if (geomAabb) {
      const aOff = proxy.geomId * 6;
      geomAabb[aOff + 0] = 0;
      geomAabb[aOff + 1] = 0;
      geomAabb[aOff + 2] = 0;
      geomAabb[aOff + 3] = radiusM;
      geomAabb[aOff + 4] = radiusM;
      geomAabb[aOff + 5] = halfHeightM;
    }

    contype[proxy.geomId] = 4; // Bit 2: remote robot obstacle
    conaff[proxy.geomId] = 2; // Collide ONLY with local robot (Bit 1)
    proxy.activeRobotId = obs.robotId;
    proxy.pushable = Boolean(obs.pushable);
    proxy.radiusM = radiusM;
    proxy.halfHeightM = halfHeightM;
    count++;
  }

  for (let i = count; i < proxies.length; i++) {
    const proxy = proxies[i];
    const pOff = proxy.mocapId * 3;
    mocapPos[pOff + 0] = 0;
    mocapPos[pOff + 1] = 0;
    mocapPos[pOff + 2] = 60.0 + i * 2.0;

    const qOff = proxy.mocapId * 4;
    mocapQuat[qOff + 0] = 1;
    mocapQuat[qOff + 1] = 0;
    mocapQuat[qOff + 2] = 0;
    mocapQuat[qOff + 3] = 0;

    contype[proxy.geomId] = 0;
    conaff[proxy.geomId] = 0;
    proxy.activeRobotId = 0;
    proxy.pushable = false;
  }

  return count;
}

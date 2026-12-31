/** Native six-axis Tech Core IK in the glTF Y-up frame. */
import {
  COORD_Z, CORE_LOCAL_X, CORE_LOCAL_Y, CORE_RADIANS, ORIGIN, forwardKinematics, rotatePoint3, type Frame4,
} from './coreArm/geometry';

export {
  CORE_LOCAL_X, CORE_LOCAL_Y, CORE_RADIANS, CORE_SOCKET_FACE, rotatePoint3, type Point3,
} from './coreArm/geometry';
export { areBothCoreArmsClear, isSingleCoreArmClear, type CoreClearanceState } from './coreArm/clearance';

export type CorePose6 = [number, number, number, number, number, number];

export const CORE_POSE_HOME: readonly [number, number, number, number, number, number] = [
  -200, 200, 800, 0, 90, 0,
];
export const CORE_POSE_LOWER: readonly [number, number, number, number, number, number] = [
  -200, 100, 500, -90, 0, -45,
];
export const CORE_POSE_UPPER: readonly [number, number, number, number, number, number] = [
  0, 300, 800, 90, 90, 45,
];

function remainder2Pi(rad: number): number {
  const twoPi = 2 * Math.PI;
  let r = rad % twoPi;
  if (r > Math.PI) r -= twoPi;
  if (r <= -Math.PI) r += twoPi;
  return r;
}

function solveFrom(goal: Frame4, angles: CorePose6, team: 0 | 1, iterations: number): number {
  let best: CorePose6 = [...angles];
  let minimum = 1e9;
  const cur: CorePose6 = [...angles];
  const delta: CorePose6 = [0, 0, 0, 0, 0, 0];
  const system: number[][] = Array.from({ length: 6 }, () => new Array<number>(7).fill(0));
  const gradient = new Array<number>(6);

  for (let iter = 0; iter < iterations; ++iter) {
    const actual = forwardKinematics(cur, team);
    const jacobian: Frame4[] = new Array(6);
    for (let j = 0; j < 6; ++j) {
      delta[0] = cur[0];
      delta[1] = cur[1];
      delta[2] = cur[2];
      delta[3] = cur[3];
      delta[4] = cur[4];
      delta[5] = cur[5];
      delta[j] += 1e-6;
      jacobian[j] = forwardKinematics(delta, team);
    }

    for (let r = 0; r < 6; ++r) system[r].fill(0);
    let error = 0;

    for (let idx = 0; idx < 4; ++idx) {
      const weight = idx ? 0.09 : 1.0;
      for (let comp = 0; comp < 3; ++comp) {
        const res = goal[idx][comp] - actual[idx][comp];
        error += weight * res * res;
        for (let j = 0; j < 6; ++j) {
          gradient[j] = (jacobian[j][idx][comp] - actual[idx][comp]) * 1e6;
        }
        for (let row = 0; row < 6; ++row) {
          const wg = weight * gradient[row];
          const sRow = system[row];
          for (let col = 0; col < 6; ++col) {
            sRow[col] += wg * gradient[col];
          }
          sRow[6] += wg * res;
        }
      }
    }

    if (error < minimum) {
      minimum = error;
      best = [...cur];
    }
    if (error < 1e-15) break;

    for (let row = 0; row < 6; ++row) system[row][row] += 0.000025;

    for (let col = 0; col < 6; ++col) {
      const divisor = system[col][col];
      if (Math.abs(divisor) < 1e-18) break;
      const pivotRow = system[col];
      for (let k = 0; k < 7; ++k) pivotRow[k] /= divisor;
      for (let row = 0; row < 6; ++row) {
        if (row === col) continue;
        const mult = system[row][col];
        const targetRow = system[row];
        for (let k = col; k < 7; ++k) targetRow[k] -= mult * pivotRow[k];
      }
    }

    let scale = 1;
    for (let row = 0; row < 6; ++row) {
      scale = Math.max(scale, Math.abs(system[row][6]) / 0.24);
    }
    for (let j = 0; j < 6; ++j) {
      cur[j] += system[j][6] / scale;
    }
  }

  for (let j = 0; j < 6; ++j) angles[j] = best[j];
  return Math.sqrt(minimum) * 1000;
}

/**
 * Solves 6-DOF Tech Core IK (pose = `[xMm, yMm, zMm, yawDeg, tiltDeg, rollDeg]`)
 * into `[turnRad, shoulderRad, elbowRad, wristRad, yawRad, spinRad]`.
 * Returns position/orientation residual in millimeters (`< 0.1` means exact reach).
 */
export function solveCoreIk(
  pose: readonly number[],
  anglesOut: CorePose6,
  team: 0 | 1,
): number {
  const lx = CORE_LOCAL_X[team];
  const ly = CORE_LOCAL_Y[team];
  const orig = ORIGIN[team];
  const goal: Frame4 = [
    [
      orig[0] + (lx[0] * pose[0] + ly[0] * pose[1] + COORD_Z[0] * pose[2]) * 0.001,
      orig[1] + (lx[1] * pose[0] + ly[1] * pose[1] + COORD_Z[1] * pose[2]) * 0.001,
      orig[2] + (lx[2] * pose[0] + ly[2] * pose[1] + COORD_Z[2] * pose[2]) * 0.001,
    ],
    [...lx],
    [...ly],
    [...COORD_Z],
  ];

  const yaw = pose[3] * CORE_RADIANS;
  const pitch = (pose[4] - 90) * CORE_RADIANS;
  const roll = pose[5] * CORE_RADIANS;

  for (let idx = 1; idx < 4; ++idx) {
    let v = rotatePoint3(goal[idx], lx, roll);
    v = rotatePoint3(v, ly, pitch);
    v = rotatePoint3(v, COORD_Z, yaw);
    goal[idx] = v;
  }

  let best: CorePose6 = [...anglesOut];
  const allZero =
    best[0] === 0 &&
    best[1] === 0 &&
    best[2] === 0 &&
    best[3] === 0 &&
    best[4] === 0 &&
    best[5] === 0;
  if (Math.abs(yaw) > 1.5 && allZero) {
    best = [yaw * 0.5, 0.25, -0.35, 0.15, yaw * 0.5, roll];
  }

  let minimum = solveFrom(goal, best, team, 45);
  if (minimum >= 0.1) {
    const seeds: CorePose6[] = [
      [0, 0, 0, 0, 0, 0],
      [0, 0.25, -0.35, 0.15, yaw, roll],
      [yaw * 0.4, -0.2, 0.4, -0.2, yaw * 0.6, roll],
      [yaw * 0.7, 0.35, -0.6, 0.25, yaw * 0.3 - pitch * 0.4, roll],
      [-yaw * 0.3, 0.4, -0.5, 0.3, yaw * 1.1, roll],
    ];
    for (const seed of seeds) {
      const err = solveFrom(goal, seed, team, 50);
      if (err < minimum) {
        minimum = err;
        best = [...seed];
      }
      if (minimum < 0.01) break;
    }
  }

  best[0] = remainder2Pi(best[0]);
  best[4] = remainder2Pi(best[4]);
  best[5] = remainder2Pi(best[5]);
  for (let j = 0; j < 6; ++j) anglesOut[j] = best[j];
  return minimum;
}

/**
 * Exact 1:1 TypeScript port of native `backend/render/core/core_ik.hpp` and `core_clearance.hpp`.
 * Solves 6-DOF Tech Core arm inverse kinematics (glTF/render Y-up frame) and verifies
 * conservative OBB collision-free trajectories against the center assembly base and self/partner links.
 */

export type Point3 = [number, number, number];
export type CorePose6 = [number, number, number, number, number, number];
type Frame4 = [Point3, Point3, Point3, Point3];

export const CORE_RADIANS = 0.017453292519943295;
export const CORE_POSE_HOME: readonly [number, number, number, number, number, number] = [
  -200, 200, 800, 0, 90, 0,
];
export const CORE_POSE_LOWER: readonly [number, number, number, number, number, number] = [
  -200, 100, 500, -90, 0, -45,
];
export const CORE_POSE_UPPER: readonly [number, number, number, number, number, number] = [
  0, 300, 800, 90, 90, 45,
];

const PIVOTS: readonly [readonly Point3[], readonly Point3[]] = [
  [
    [0.295577838, 0.523617394, -0.829987111],
    [0.455046302, 0.619617392, -0.755625746],
    [0.391074364, 1.249309471, -0.621438995],
    [0.119964335, 0.879088603, -0.226186196],
    [0.215383011, 0.922392602, -0.181691682],
    [0.253565403, 0.981388581, -0.144216926],
  ],
  [
    [-0.299806066, 0.523617394, 0.826057118],
    [-0.459274529, 0.619617392, 0.751695752],
    [-0.395302592, 1.249309471, 0.617509002],
    [-0.124192562, 0.879088603, 0.222256202],
    [-0.219611239, 0.922392602, 0.177761688],
    [-0.25779363, 0.981388581, 0.140286932],
  ],
];

const AXES: readonly [readonly Point3[], readonly Point3[]] = [
  [
    [0, 1, 0],
    [0.906307787, 0, 0.422618261],
    [0.906307787, 0, 0.422618261],
    [0.906307787, 0, 0.422618261],
    [0, 1, 0],
    [0.713690063, 0, 0.700461629],
  ],
  [
    [0, 1, 0],
    [-0.906307787, 0, -0.422618261],
    [-0.906307787, 0, -0.422618261],
    [-0.906307787, 0, -0.422618261],
    [0, 1, 0],
    [-0.713690063, 0, -0.700461629],
  ],
];

export const CORE_SOCKET_FACE: readonly [Point3, Point3] = [
  [0.47552352, 0.8, 0.07293926],
  [-0.47975175, 0.8, -0.07686925],
];
export const CORE_LOCAL_X: readonly [Point3, Point3] = [AXES[0][5], AXES[1][5]];
export const CORE_LOCAL_Y: readonly [Point3, Point3] = [
  [0.700461629, 0, -0.713690063],
  [-0.700461629, 0, 0.713690063],
];
const COORD_Z: Point3 = [0, 1, 0];
const ORIGIN: readonly [Point3, Point3] = [
  [0.4781692068, 0, 0.3557695984],
  [-0.4823974368, 0, -0.3596995884],
];

const ZERO_PT: Point3 = [0, 0, 0];

function remainder2Pi(rad: number): number {
  const twoPi = 2 * Math.PI;
  let r = rad % twoPi;
  if (r > Math.PI) r -= twoPi;
  if (r <= -Math.PI) r += twoPi;
  return r;
}

export function rotatePoint3(
  point: Point3,
  direction: Point3,
  angleRad: number,
  origin: Point3 = ZERO_PT,
): Point3 {
  const px = point[0] - origin[0];
  const py = point[1] - origin[1];
  const pz = point[2] - origin[2];
  const dx = direction[0];
  const dy = direction[1];
  const dz = direction[2];
  const proj = px * dx + py * dy + pz * dz;
  const c = Math.cos(angleRad);
  const s = Math.sin(angleRad);
  const k = proj * (1 - c);
  return [
    origin[0] + px * c + dx * k + (dy * pz - dz * py) * s,
    origin[1] + py * c + dy * k + (dz * px - dx * pz) * s,
    origin[2] + pz * c + dz * k + (dx * py - dy * px) * s,
  ];
}

function forwardKinematics(anglesRad: readonly number[], team: 0 | 1): Frame4 {
  const frame: Frame4 = [
    [...CORE_SOCKET_FACE[team]],
    [...CORE_LOCAL_X[team]],
    [...CORE_LOCAL_Y[team]],
    [0, 1, 0],
  ];
  const teamAxes = AXES[team];
  const teamPivots = PIVOTS[team];
  for (let joint = 5; joint >= 0; --joint) {
    const axis = teamAxes[joint];
    const angle = anglesRad[joint];
    frame[0] = rotatePoint3(frame[0], axis, angle, teamPivots[joint]);
    frame[1] = rotatePoint3(frame[1], axis, angle, ZERO_PT);
    frame[2] = rotatePoint3(frame[2], axis, angle, ZERO_PT);
    frame[3] = rotatePoint3(frame[3], axis, angle, ZERO_PT);
  }
  return frame;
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
    let v = rotatePoint3(goal[idx], lx, roll, ZERO_PT);
    v = rotatePoint3(v, ly, pitch, ZERO_PT);
    v = rotatePoint3(v, COORD_Z, yaw, ZERO_PT);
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

// =============================================================================
// Exact 1:1 Port of `backend/render/core/core_clearance.hpp` (OBB Clearance Checker)
// =============================================================================

interface ObbBox {
  center: Point3;
  radius: Point3;
  axis: [Point3, Point3, Point3];
}

interface BaseObbBox {
  box: ObbBox;
  yMin: number;
  yMax: number;
}

interface ArmObbSet {
  links: ObbBox[];
  forearm: ObbBox[];
  dial: ObbBox[];
  socket: ObbBox[];
}

export interface CoreClearanceState {
  team: 0 | 1;
  turn: number;
  shoulder: number;
  elbow: number;
  wrist: number;
  transfer: number;
  spin: number;
  lift: number;
  pitch: number;
  roll: number;
}

function dot3(a: Point3, b: Point3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function extentBox(box: ObbBox, dir: Point3): number {
  return (
    Math.abs(dot3(box.axis[0], dir)) * box.radius[0] +
    Math.abs(dot3(box.axis[1], dir)) * box.radius[1] +
    Math.abs(dot3(box.axis[2], dir)) * box.radius[2]
  );
}

function boxesOverlap(a: ObbBox, b: ObbBox): boolean {
  const diff: Point3 = [
    a.center[0] - b.center[0],
    a.center[1] - b.center[1],
    a.center[2] - b.center[2],
  ];
  for (let i = 0; i < 3; ++i) {
    const n = a.axis[i];
    if (Math.abs(dot3(diff, n)) > extentBox(a, n) + extentBox(b, n) + 0.0005) return false;
  }
  for (let i = 0; i < 3; ++i) {
    const n = b.axis[i];
    if (Math.abs(dot3(diff, n)) > extentBox(a, n) + extentBox(b, n) + 0.0005) return false;
  }
  for (let i = 0; i < 3; ++i) {
    const aa = a.axis[i];
    for (let j = 0; j < 3; ++j) {
      const bb = b.axis[j];
      const n: Point3 = [
        aa[1] * bb[2] - aa[2] * bb[1],
        aa[2] * bb[0] - aa[0] * bb[2],
        aa[0] * bb[1] - aa[1] * bb[0],
      ];
      if (Math.abs(dot3(diff, n)) > extentBox(a, n) + extentBox(b, n) + 0.0005) return false;
    }
  }
  return true;
}

const LINK_LIMITS: readonly (readonly [number, number, number, number, number, number])[] = [
  [-450, 720, 662, -254, 904, 864],
  [946, -51, -1255, 1116, 170, -463],
  [588, -153, 780, 704, -6, 1489],
  [-49, 217, 956, 69, 323, 1067],
  [-38, 239, 1065, 72, 323, 1180],
  [70, 54, 868, 272, 509, 1439],
  [196, 228, 992, 271, 335, 1063],
  [202, 237, 895, 278, 326, 1016],
  [242, 230, 881, 391, 332, 996],
];

const BASIS_LINK1: readonly [Point3, Point3, Point3] = [
  [-0.26175, 0.938813, 0.223868],
  [0.963598, 0.267295, 0.005725],
  [-0.054464, 0.217217, -0.974603],
];

const BASIS_LINK2: readonly [Point3, Point3, Point3] = [
  [0.218872, -0.577014, 0.786861],
  [0.955127, 0.291627, -0.051824],
  [-0.199567, 0.762895, 0.61495],
];

const FOREARM_LIMITS: readonly [
  readonly [number, number, number, number, number, number],
  readonly [number, number, number, number, number, number],
] = [
  [597, -147, 778, 694, -4, 923],
  [586, -155, 916, 706, -42, 1491],
];

const S3 = 0.8660254037844386;
const DIAL_SPECS: readonly { c: Point3; r: Point3; ax: [Point3, Point3, Point3] }[] = [
  { c: [0.20525, 0.28104, 1.153285], r: [0.06775, 0.229, 0.161], ax: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] },
  { c: [0.20525, 0.28104, 1.153285], r: [0.06775, 0.25, 0.148], ax: [[1, 0, 0], [0, 0.5, S3], [0, -S3, 0.5]] },
  { c: [0.20525, 0.28104, 1.153285], r: [0.06775, 0.25, 0.148], ax: [[1, 0, 0], [0, -0.5, S3], [0, -S3, -0.5]] },
  { c: [0.1005, 0.281, 1.1505], r: [0.0315, 0.065, 0.0815], ax: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] },
  { c: [0.14, 0.281, 1.153], r: [0.012, 0.089, 0.239], ax: [[1, 0, 0], [0, 1, 0], [0, 0, 1]] },
];

const SOCKET_SPECS: readonly [
  readonly [number, number, number, number, number, number],
  readonly [number, number, number, number, number, number],
] = [
  [0.29, 0.281, 0.9385, 0.027, 0.052, 0.0585],
  [0.31675, 0.281, 0.942, 0.07575, 0.02, 0.02],
];

let cachedBaseBoxes: BaseObbBox[] | null = null;

function getBaseBoxes(): readonly BaseObbBox[] {
  if (cachedBaseBoxes) return cachedBaseBoxes;
  const half: Array<{
    c: Point3;
    r: Point3;
    ax: [Point3, Point3, Point3];
    yMin: number;
    yMax: number;
  }> = [
    { c: [1.373, 0, 0.447], r: [0.827, 1.72, 0.157], ax: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], yMin: 0.29, yMax: 0.604 },
    { c: [0, 1.345, 0.447], r: [0.56, 0.375, 0.157], ax: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], yMin: 0.29, yMax: 0.604 },
    { c: [0.4895, -0.34, 0.447], r: [0.0665, 0.645, 0.157], ax: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], yMin: 0.29, yMax: 0.604 },
    { c: [0.395469, 0.72025, 0.447], r: [0.2725, 0.51, 0.157], ax: [[0.882755, 0.469834, 0], [-0.469834, 0.882755, 0], [0, 0, 1]], yMin: 0.29, yMax: 0.604 },
    { c: [0.153719, 0.56235, 0.398119], r: [0.14889, 0.065137, 0.173893], ax: [[0.421214, 0.224185, 0.878817], [-0.77578, -0.412898, 0.477159], [-0.469834, 0.882755, 0]], yMin: 0.2362, yMax: 0.56 },
    { c: [0.499855, -0.056138, 0.6125], r: [0.056137, 0.295092, 0.0165], ax: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], yMin: 0.596, yMax: 0.629 },
    { c: [0.350789, 0.624121, 0.6125], r: [0.121591, 0.4545, 0.0165], ax: [[0.882755, 0.469834, 0], [-0.469834, 0.882755, 0], [0, 0, 1]], yMin: 0.596, yMax: 0.629 },
    { c: [0.119887, 0.89394, 0.6125], r: [0.033529, 0.136065, 0.0165], ax: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], yMin: 0.596, yMax: 0.629 },
    { c: [0.503154, -0.056163, 0.6375], r: [0.049522, 0.295041, 0.0165], ax: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], yMin: 0.621, yMax: 0.654 },
    { c: [0.347234, 0.620798, 0.6375], r: [0.102874, 0.450556, 0.0165], ax: [[0.882755, 0.469834, 0], [-0.469834, 0.882755, 0], [0, 0, 1]], yMin: 0.621, yMax: 0.654 },
    { c: [0.120116, 0.90306, 0.6375], r: [0.033575, 0.119785, 0.0165], ax: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], yMin: 0.621, yMax: 0.654 },
    { c: [0.506454, -0.056527, 0.6625], r: [0.042908, 0.294646, 0.0165], ax: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], yMin: 0.646, yMax: 0.679 },
    { c: [0.343408, 0.613014, 0.6625], r: [0.086494, 0.444216, 0.0165], ax: [[0.882755, 0.469834, 0], [-0.469834, 0.882755, 0], [0, 0, 1]], yMin: 0.646, yMax: 0.679 },
    { c: [0.120344, 0.91164, 0.6625], r: [0.033529, 0.100978, 0.0165], ax: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], yMin: 0.646, yMax: 0.679 },
    { c: [0.509852, -0.05617, 0.6875], r: [0.036194, 0.294971, 0.0165], ax: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], yMin: 0.671, yMax: 0.704 },
    { c: [0.340821, 0.607872, 0.6875], r: [0.067777, 0.439479, 0.0165], ax: [[0.882755, 0.469834, 0], [-0.469834, 0.882755, 0], [0, 0, 1]], yMin: 0.671, yMax: 0.704 },
    { c: [0.120449, 0.921187, 0.6875], r: [0.033359, 0.081205, 0.0165], ax: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], yMin: 0.671, yMax: 0.704 },
    { c: [0.513251, -0.048011, 0.7125], r: [0.02948, 0.286932, 0.0165], ax: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], yMin: 0.696, yMax: 0.729 },
    { c: [0.338292, 0.602478, 0.7125], r: [0.049129, 0.434492, 0.0165], ax: [[0.882755, 0.469834, 0], [-0.469834, 0.882755, 0], [0, 0, 1]], yMin: 0.696, yMax: 0.729 },
    { c: [0.120662, 0.930304, 0.7125], r: [0.033298, 0.06186, 0.0165], ax: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], yMin: 0.696, yMax: 0.729 },
    { c: [0.51675, -0.02776, 0.7375], r: [0.022666, 0.26674, 0.0165], ax: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], yMin: 0.721, yMax: 0.754 },
    { c: [0.334731, 0.596452, 0.7375], r: [0.031689, 0.429578, 0.0165], ax: [[0.882755, 0.469834, 0], [-0.469834, 0.882755, 0], [0, 0, 1]], yMin: 0.721, yMax: 0.754 },
    { c: [0.120818, 0.938694, 0.7375], r: [0.03318, 0.044254, 0.0165], ax: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], yMin: 0.721, yMax: 0.754 },
  ];
  const lx = CORE_LOCAL_X[0];
  const ly = CORE_LOCAL_Y[0];
  const result: BaseObbBox[] = [];
  for (const side of [1, -1] as const) {
    for (const s of half) {
      const center: Point3 = [0, 0, 0];
      for (let j = 0; j < 3; ++j) {
        center[j] = side * s.c[0] * lx[j] + side * s.c[1] * ly[j] + s.c[2] * COORD_Z[j];
      }
      const axis: [Point3, Point3, Point3] = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
      for (let k = 0; k < 3; ++k) {
        for (let j = 0; j < 3; ++j) {
          axis[k][j] = side * s.ax[k][0] * lx[j] + side * s.ax[k][1] * ly[j] + s.ax[k][2] * COORD_Z[j];
        }
      }
      result.push({
        box: { center, radius: [...s.r], axis },
        yMin: s.yMin,
        yMax: s.yMax,
      });
    }
  }
  cachedBaseBoxes = result;
  return result;
}

function buildArmBounds(c: CoreClearanceState): ArmObbSet {
  const t = c.team;
  const lx = CORE_LOCAL_X[t];
  const ly = CORE_LOCAL_Y[t];
  const degrees = [c.turn, c.shoulder, c.elbow, c.wrist, c.transfer, c.spin];
  const teamPivots = PIVOTS[t];
  const teamAxes = AXES[t];
  const pitchPivot: Point3 = t ? [-0.413634, 1.01968, 0.061597] : [0.409406, 1.01968, -0.065527];

  const applyChain = (
    b: ObbBox,
    maxJoint: number,
    withLift: boolean,
    withPitch: boolean,
    withRoll: boolean,
  ) => {
    const turnBox = (p: Point3, axis: Point3, deg: number) => {
      if (!deg) return;
      const rad = deg * CORE_RADIANS;
      b.center = rotatePoint3(b.center, axis, rad, p);
      b.axis[0] = rotatePoint3(b.axis[0], axis, rad, ZERO_PT);
      b.axis[1] = rotatePoint3(b.axis[1], axis, rad, ZERO_PT);
      b.axis[2] = rotatePoint3(b.axis[2], axis, rad, ZERO_PT);
    };
    if (withPitch) turnBox(pitchPivot, ly, -c.pitch);
    if (withLift) b.center[1] += c.lift * 0.001;
    for (let j = maxJoint; j >= 0; --j) {
      const p: Point3 = [teamPivots[j][0], teamPivots[j][1] + 0.14213893, teamPivots[j][2]];
      turnBox(p, teamAxes[j], degrees[j] + (j === 5 && withRoll ? c.roll : 0));
    }
  };

  const links: ObbBox[] = new Array(9);
  for (let i = 0; i < 9; ++i) {
    let axis: [Point3, Point3, Point3] = [[...lx], [...ly], [...COORD_Z]];
    if (i === 1 || i === 2) {
      const basis = i === 1 ? BASIS_LINK1 : BASIS_LINK2;
      axis = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
      for (let k = 0; k < 3; ++k) {
        for (let j = 0; j < 3; ++j) {
          axis[k][j] = basis[k][0] * lx[j] + basis[k][1] * ly[j] + basis[k][2] * COORD_Z[j];
        }
      }
    }
    const center: Point3 = t ? [-0.00422823, 0, -0.00392999] : [0, 0, 0];
    const radius: Point3 = [0, 0, 0];
    const lim = LINK_LIMITS[i];
    for (let k = 0; k < 3; ++k) {
      radius[k] = (lim[k + 3] - lim[k]) * 0.0005;
      const mid = (lim[k + 3] + lim[k]) * 0.0005;
      for (let j = 0; j < 3; ++j) center[j] += axis[k][j] * mid;
    }
    const box: ObbBox = { center, radius, axis };
    applyChain(box, Math.min(i, 5), i >= 6, i >= 7, i >= 6);
    links[i] = box;
  }

  const forearm: ObbBox[] = new Array(2);
  for (let f = 0; f < 2; ++f) {
    const axis: [Point3, Point3, Point3] = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (let k = 0; k < 3; ++k) {
      for (let j = 0; j < 3; ++j) {
        axis[k][j] = BASIS_LINK2[k][0] * lx[j] + BASIS_LINK2[k][1] * ly[j] + BASIS_LINK2[k][2] * COORD_Z[j];
      }
    }
    const center: Point3 = t ? [-0.00422823, 0, -0.00392999] : [0, 0, 0];
    const radius: Point3 = [0, 0, 0];
    const lim = FOREARM_LIMITS[f];
    for (let k = 0; k < 3; ++k) {
      radius[k] = (lim[k + 3] - lim[k]) * 0.0005;
      const mid = (lim[k + 3] + lim[k]) * 0.0005;
      for (let j = 0; j < 3; ++j) center[j] += axis[k][j] * mid;
    }
    const box: ObbBox = { center, radius, axis };
    applyChain(box, 2, false, false, false);
    forearm[f] = box;
  }

  const dial: ObbBox[] = new Array(5);
  for (let d = 0; d < 5; ++d) {
    const spec = DIAL_SPECS[d];
    const center: Point3 = t ? [-0.00422823, 0, -0.00392999] : [0, 0, 0];
    for (let j = 0; j < 3; ++j) {
      center[j] += spec.c[0] * lx[j] + spec.c[1] * ly[j] + spec.c[2] * COORD_Z[j];
    }
    const axis: [Point3, Point3, Point3] = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (let k = 0; k < 3; ++k) {
      for (let j = 0; j < 3; ++j) {
        axis[k][j] = spec.ax[k][0] * lx[j] + spec.ax[k][1] * ly[j] + spec.ax[k][2] * COORD_Z[j];
      }
    }
    const box: ObbBox = { center, radius: [...spec.r], axis };
    applyChain(box, 5, false, false, false);
    dial[d] = box;
  }

  const socket: ObbBox[] = new Array(2);
  for (let s = 0; s < 2; ++s) {
    const spec = SOCKET_SPECS[s];
    const center: Point3 = t ? [-0.00422823, 0, -0.00392999] : [0, 0, 0];
    for (let j = 0; j < 3; ++j) {
      center[j] += spec[0] * lx[j] + spec[1] * ly[j] + spec[2] * COORD_Z[j];
    }
    const box: ObbBox = {
      center,
      radius: [spec[3], spec[4], spec[5]],
      axis: [[...lx], [...ly], [...COORD_Z]],
    };
    applyChain(box, 5, true, true, true);
    socket[s] = box;
  }

  return { links, forearm, dial, socket };
}

function hitsBase(box: ObbBox, low: number, high: number): boolean {
  if (low > 0.754) return false;
  const bases = getBaseBoxes();
  for (let i = 0; i < bases.length; ++i) {
    const part = bases[i];
    if (low > part.yMax || high < part.yMin) continue;
    if (boxesOverlap(box, part.box)) return true;
  }
  return false;
}

function linkOverlaps(a: ArmObbSet, i: number, b: ArmObbSet, j: number): boolean {
  if (!boxesOverlap(a.links[i], b.links[j])) return false;
  const pa = i === 2 ? a.forearm : i === 5 ? a.dial : i === 8 ? a.socket : [a.links[i]];
  const pb = j === 2 ? b.forearm : j === 5 ? b.dial : j === 8 ? b.socket : [b.links[j]];
  if (pa.length === 1 && pb.length === 1) return true;
  for (let ia = 0; ia < pa.length; ++ia) {
    for (let ib = 0; ib < pb.length; ++ib) {
      if (boxesOverlap(pa[ia], pb[ib])) return true;
    }
  }
  return false;
}

export function isSingleCoreArmClear(c: CoreClearanceState): boolean {
  return isArmBoundsClear(buildArmBounds(c), c);
}

function isArmBoundsClear(arm: ArmObbSet, c: CoreClearanceState): boolean {
  const t = c.team;
  if (c.roll < -30 || c.roll > 90) return false;
  const lx = CORE_LOCAL_X[t];
  const orig = ORIGIN[t];
  const checkFront = (box: ObbBox) =>
    dot3([box.center[0] - orig[0], box.center[1] - orig[1], box.center[2] - orig[2]], lx) +
      extentBox(box, lx) >
    0;

  for (let i = 0; i < 9; ++i) {
    const box = arm.links[i];
    const yExt = extentBox(box, COORD_Z);
    const low = box.center[1] - yExt;
    const high = box.center[1] + yExt;
    const parts = i === 2 ? arm.forearm : i === 5 ? arm.dial : i === 8 ? arm.socket : [box];

    if (checkFront(box)) {
      if (parts.length === 1) return false;
      for (let p = 0; p < parts.length; ++p) {
        if (checkFront(parts[p])) return false;
      }
    }
    if (low < 0.305) {
      if (parts.length === 1) {
        if (low < 0.302) return false;
      } else {
        for (let p = 0; p < parts.length; ++p) {
          if (parts[p].center[1] - extentBox(parts[p], COORD_Z) < 0.302) return false;
        }
      }
    }
    if (i >= 2 && low <= 0.754 && hitsBase(box, low, high)) {
      if (parts.length === 1) return false;
      for (let p = 0; p < parts.length; ++p) {
        const pe = extentBox(parts[p], COORD_Z);
        if (hitsBase(parts[p], parts[p].center[1] - pe, parts[p].center[1] + pe)) return false;
      }
    }
    for (let j = 0; j < i - 1; ++j) {
      if (j >= 5 || (i === 5 && j === 3) || (i === 4 && j === 2)) continue;
      if (linkOverlaps(arm, i, arm, j)) return false;
    }
  }
  return true;
}

export function areBothCoreArmsClear(red: CoreClearanceState, blue: CoreClearanceState): boolean {
  const redArm = buildArmBounds(red);
  if (!isArmBoundsClear(redArm, red)) return false;
  const blueArm = buildArmBounds(blue);
  if (!isArmBoundsClear(blueArm, blue)) return false;
  for (let i = 0; i < 9; ++i) {
    for (let k = 0; k < 9; ++k) {
      if (linkOverlaps(blueArm, i, redArm, k)) return false;
    }
  }
  return true;
}

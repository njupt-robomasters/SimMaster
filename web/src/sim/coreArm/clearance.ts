/** Conservative glTF-space OBB checks matching backend/render/core/core_clearance.hpp. */
import {
  AXES, COORD_Z, CORE_LOCAL_X, CORE_LOCAL_Y, CORE_RADIANS, ORIGIN, PIVOTS, rotatePoint3, type Point3,
} from './geometry';

type LocalBasis = readonly [Point3, Point3, Point3];
type BoxLimits = readonly [number, number, number, number, number, number];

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

// The last three links follow the six rotary joints and carry the moving socket.
const FOREARM_LINK = 2;
const DIAL_LINK = 5;
const LIFT_LINK = 6;
const PITCH_LINK = 7;
const SOCKET_LINK = 8;
const LINK_LIMITS: readonly BoxLimits[] = [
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

const BASIS_LINK1: LocalBasis = [
  [-0.26175, 0.938813, 0.223868],
  [0.963598, 0.267295, 0.005725],
  [-0.054464, 0.217217, -0.974603],
];

const BASIS_LINK2: LocalBasis = [
  [0.218872, -0.577014, 0.786861],
  [0.955127, 0.291627, -0.051824],
  [-0.199567, 0.762895, 0.61495],
];

const FOREARM_LIMITS: readonly [BoxLimits, BoxLimits] = [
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

/** Arm geometry uses the team's local basis and a small blue-side mounting offset. */
function mountOrigin(team: 0 | 1): Point3 {
  return team ? [-0.00422823, 0, -0.00392999] : [0, 0, 0];
}

function mountedCenter(team: 0 | 1, x: number, y: number, z: number): Point3 {
  const center = mountOrigin(team);
  const lx = CORE_LOCAL_X[team];
  const ly = CORE_LOCAL_Y[team];
  for (let j = 0; j < 3; ++j) center[j] += x * lx[j] + y * ly[j] + z * COORD_Z[j];
  return center;
}

function mountedAxes(team: 0 | 1, basis?: LocalBasis): ObbBox['axis'] {
  const lx = CORE_LOCAL_X[team];
  const ly = CORE_LOCAL_Y[team];
  if (!basis) return [[...lx], [...ly], [...COORD_Z]];
  const axis: ObbBox['axis'] = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let k = 0; k < 3; ++k) {
    for (let j = 0; j < 3; ++j) {
      axis[k][j] = basis[k][0] * lx[j] + basis[k][1] * ly[j] + basis[k][2] * COORD_Z[j];
    }
  }
  return axis;
}

/** Link limits encode min/max corners in millimetres along the rotated axes. */
function linkBox(team: 0 | 1, limits: BoxLimits, basis?: LocalBasis): ObbBox {
  const axis = mountedAxes(team, basis);
  const center = mountOrigin(team);
  const radius: Point3 = [0, 0, 0];
  for (let k = 0; k < 3; ++k) {
    radius[k] = (limits[k + 3] - limits[k]) * 0.0005;
    const mid = (limits[k + 3] + limits[k]) * 0.0005;
    for (let j = 0; j < 3; ++j) center[j] += axis[k][j] * mid;
  }
  return { center, radius, axis };
}

function buildArmBounds(c: CoreClearanceState): ArmObbSet {
  const t = c.team;
  const ly = CORE_LOCAL_Y[t];
  const degrees = [c.turn, c.shoulder, c.elbow, c.wrist, c.transfer, c.spin];
  const teamPivots = PIVOTS[t];
  const teamAxes = AXES[t];
  const pitchPivot: Point3 = t ? [-0.413634, 1.01968, 0.061597] : [0.409406, 1.01968, -0.065527];

  // Apply the same chain to a link and to each of its finer collision boxes.
  const applyChain = (b: ObbBox, link: number) => {
    const turnBox = (p: Point3, axis: Point3, deg: number) => {
      if (!deg) return;
      const rad = deg * CORE_RADIANS;
      b.center = rotatePoint3(b.center, axis, rad, p);
      b.axis[0] = rotatePoint3(b.axis[0], axis, rad);
      b.axis[1] = rotatePoint3(b.axis[1], axis, rad);
      b.axis[2] = rotatePoint3(b.axis[2], axis, rad);
    };
    if (link >= PITCH_LINK) turnBox(pitchPivot, ly, -c.pitch);
    if (link >= LIFT_LINK) b.center[1] += c.lift * 0.001;
    for (let j = Math.min(link, DIAL_LINK); j >= 0; --j) {
      const p: Point3 = [teamPivots[j][0], teamPivots[j][1] + 0.14213893, teamPivots[j][2]];
      turnBox(p, teamAxes[j], degrees[j] + (j === DIAL_LINK && link >= LIFT_LINK ? c.roll : 0));
    }
  };

  const links: ObbBox[] = [];
  for (let i = 0; i < LINK_LIMITS.length; ++i) {
    const basis = i === 1 ? BASIS_LINK1 : i === FOREARM_LINK ? BASIS_LINK2 : undefined;
    const box = linkBox(t, LINK_LIMITS[i], basis);
    applyChain(box, i);
    links.push(box);
  }

  const forearm: ObbBox[] = [];
  for (const limits of FOREARM_LIMITS) {
    const box = linkBox(t, limits, BASIS_LINK2);
    applyChain(box, FOREARM_LINK);
    forearm.push(box);
  }

  const dial: ObbBox[] = [];
  for (const spec of DIAL_SPECS) {
    const box: ObbBox = {
      center: mountedCenter(t, ...spec.c),
      radius: [...spec.r],
      axis: mountedAxes(t, spec.ax),
    };
    applyChain(box, DIAL_LINK);
    dial.push(box);
  }

  const socket: ObbBox[] = [];
  for (const [x, y, z, rx, ry, rz] of SOCKET_SPECS) {
    const box: ObbBox = {
      center: mountedCenter(t, x, y, z),
      radius: [rx, ry, rz],
      axis: mountedAxes(t),
    };
    applyChain(box, SOCKET_LINK);
    socket.push(box);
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

/** Only the forearm, dial and socket need a second pass with finer bounds. */
function linkParts(arm: ArmObbSet, index: number): ObbBox[] {
  switch (index) {
    case FOREARM_LINK: return arm.forearm;
    case DIAL_LINK: return arm.dial;
    case SOCKET_LINK: return arm.socket;
    default: return [arm.links[index]];
  }
}

function linkOverlaps(a: ArmObbSet, i: number, b: ArmObbSet, j: number): boolean {
  if (!boxesOverlap(a.links[i], b.links[j])) return false;
  const pa = linkParts(a, i);
  const pb = linkParts(b, j);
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

  for (let i = 0; i < LINK_LIMITS.length; ++i) {
    const box = arm.links[i];
    const yExt = extentBox(box, COORD_Z);
    const low = box.center[1] - yExt;
    const high = box.center[1] + yExt;
    const parts = linkParts(arm, i);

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
  for (let i = 0; i < LINK_LIMITS.length; ++i) {
    for (let k = 0; k < LINK_LIMITS.length; ++k) {
      if (linkOverlaps(blueArm, i, redArm, k)) return false;
    }
  }
  return true;
}

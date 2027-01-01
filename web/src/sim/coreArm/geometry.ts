/** Shared glTF Y-up geometry for the socket solver and collision bounds. */
export type Point3 = [number, number, number];
export type Frame4 = [Point3, Point3, Point3, Point3];

export const CORE_RADIANS = 0.017453292519943295;

export const PIVOTS: readonly [readonly Point3[], readonly Point3[]] = [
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

export const AXES: readonly [readonly Point3[], readonly Point3[]] = [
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
export const COORD_Z: Point3 = [0, 1, 0];
export const ORIGIN: readonly [Point3, Point3] = [
  [0.4781692068, 0, 0.3557695984],
  [-0.4823974368, 0, -0.3596995884],
];

const ZERO_PT: Point3 = [0, 0, 0];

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

/** Convert the six joint angles in radians into a socket center in metres and three basis directions. */
export function forwardKinematics(anglesRad: readonly number[], team: 0 | 1): Frame4 {
  const frame: Frame4 = [
    [...CORE_SOCKET_FACE[team]],
    [...CORE_LOCAL_X[team]],
    [...CORE_LOCAL_Y[team]],
    [...COORD_Z],
  ];
  const teamAxes = AXES[team];
  const teamPivots = PIVOTS[team];
  for (let joint = 5; joint >= 0; --joint) {
    const axis = teamAxes[joint];
    const angle = anglesRad[joint];
    frame[0] = rotatePoint3(frame[0], axis, angle, teamPivots[joint]);
    for (let i = 1; i < frame.length; ++i) frame[i] = rotatePoint3(frame[i], axis, angle);
  }
  return frame;
}

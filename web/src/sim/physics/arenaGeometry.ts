import type { SerializedPropKinematics } from './PropColliderKinematics';
import type { SweepBounds } from './SweepBounds';

/** MuJoCo 3.x mjtGeom numeric enum values (matches mujoco_wasm.d.ts). */
export const enum ArenaGeomType {
  Plane = 0,
  Hfield = 1,
  Sphere = 2,
  Capsule = 3,
  Ellipsoid = 4,
  Cylinder = 5,
  Box = 6,
  Mesh = 7,
}

export interface SerializedArenaGeom {
  geomId: number;
  name: string;
  type: ArenaGeomType;
  group: number;
  isDynamicProp: boolean;
  /** World-space center position [x, y, z]. */
  pos: [number, number, number];
  /** World-space 3x3 row-major rotation matrix (local -> world). */
  mat: [number, number, number, number, number, number, number, number, number];
  /** MuJoCo geom_size [s0, s1, s2]. */
  size: [number, number, number];
  /** Index into `meshes[]` when `type === ArenaGeomType.Mesh`, else -1. */
  meshIndex: number;
}

export interface SerializedArenaMesh {
  /**
   * Deduplicated outward unit half-space planes in local mesh space:
   * packed [nx, ny, nz, d] where interior satisfies n · x <= d.
   * Non-empty for convex meshes (Cyrus-Beck watertight raycast).
   */
  planes: Float32Array;
  /** Local-space AABB [minX, minY, minZ, maxX, maxY, maxZ]. */
  localAabb: [number, number, number, number, number, number];
  /** Optional triangle geometry for non-convex meshes (unused when `planes.length > 0`). */
  vertices?: Float32Array;
  indices?: Uint32Array;
}

export interface SerializedArenaColliderSnapshot {
  arenaId: string;
  geoms: SerializedArenaGeom[];
  meshes: SerializedArenaMesh[];
  propKinematics?: SerializedPropKinematics;
}

/**
 * Native `MujocoArenaPhysicsWorld.Scene.cs:126-133` projectile group mask:
 * Groups 0, 1, 3, 4 are ballistic solids (group 4 holds the inset Base/Outpost surfaces);
 * Groups 2 and 5 are wide driving hulls and MUST be excluded so shots reach armor plates.
 */
export function isBallisticGeomGroup(group: number): boolean {
  return group >= 0 && group <= 4 && group !== 2;
}

export function addDeduplicatedPlane(
  planes: number[],
  nx: number,
  ny: number,
  nz: number,
  d: number,
): void {
  for (let i = 0; i < planes.length; i += 4) {
    const dot = planes[i] * nx + planes[i + 1] * ny + planes[i + 2] * nz;
    if (dot > 0.9999 && Math.abs(planes[i + 3] - d) < 2e-4) {
      if (d > planes[i + 3]) planes[i + 3] = d;
      return;
    }
  }
  planes.push(nx, ny, nz, d);
}

export interface InternalGeom extends SweepBounds {
  geomId: number;
  name: string;
  type: ArenaGeomType;
  group: number;
  isDynamicProp: boolean;
  px: number;
  py: number;
  pz: number;
  r0: number;
  r1: number;
  r2: number;
  r3: number;
  r4: number;
  r5: number;
  r6: number;
  r7: number;
  r8: number;
  s0: number;
  s1: number;
  s2: number;
  mesh: SerializedArenaMesh | null;
}

export function compileArenaGeom(
  g: SerializedArenaGeom,
  meshes: readonly SerializedArenaMesh[],
): InternalGeom | null {
  if (!isBallisticGeomGroup(g.group)) return null;
  const mesh = g.type === ArenaGeomType.Mesh && g.meshIndex >= 0
    ? (meshes[g.meshIndex] ?? null)
    : null;
  if (g.type === ArenaGeomType.Mesh && !mesh) return null;

  const ig: InternalGeom = {
    geomId: g.geomId,
    name: g.name,
    type: g.type,
    group: g.group,
    isDynamicProp: g.isDynamicProp,
    px: g.pos[0],
    py: g.pos[1],
    pz: g.pos[2],
    r0: g.mat[0],
    r1: g.mat[1],
    r2: g.mat[2],
    r3: g.mat[3],
    r4: g.mat[4],
    r5: g.mat[5],
    r6: g.mat[6],
    r7: g.mat[7],
    r8: g.mat[8],
    s0: g.size[0],
    s1: g.size[1],
    s2: g.size[2],
    mesh,
    minX: 0,
    minY: 0,
    minZ: 0,
    maxX: 0,
    maxY: 0,
    maxZ: 0,
  };
  computeGeomWorldAabb(ig);
  return ig;
}

export function computeGeomWorldAabb(g: InternalGeom): void {
  if (g.type === ArenaGeomType.Plane) {
    g.minX = -1e6;
    g.minY = -1e6;
    g.minZ = -1e6;
    g.maxX = 1e6;
    g.maxY = 1e6;
    g.maxZ = 1e6;
    return;
  }

  let lMinX = 0;
  let lMinY = 0;
  let lMinZ = 0;
  let lMaxX = 0;
  let lMaxY = 0;
  let lMaxZ = 0;

  if (g.type === ArenaGeomType.Box) {
    lMinX = -g.s0; lMaxX = g.s0;
    lMinY = -g.s1; lMaxY = g.s1;
    lMinZ = -g.s2; lMaxZ = g.s2;
  } else if (g.type === ArenaGeomType.Sphere) {
    lMinX = -g.s0; lMaxX = g.s0;
    lMinY = -g.s0; lMaxY = g.s0;
    lMinZ = -g.s0; lMaxZ = g.s0;
  } else if (g.type === ArenaGeomType.Ellipsoid) {
    lMinX = -g.s0; lMaxX = g.s0;
    lMinY = -g.s1; lMaxY = g.s1;
    lMinZ = -g.s2; lMaxZ = g.s2;
  } else if (g.type === ArenaGeomType.Cylinder) {
    lMinX = -g.s0; lMaxX = g.s0;
    lMinY = -g.s0; lMaxY = g.s0;
    lMinZ = -g.s1; lMaxZ = g.s1;
  } else if (g.type === ArenaGeomType.Capsule) {
    const hz = g.s1 + g.s0;
    lMinX = -g.s0; lMaxX = g.s0;
    lMinY = -g.s0; lMaxY = g.s0;
    lMinZ = -hz; lMaxZ = hz;
  } else if (g.type === ArenaGeomType.Mesh && g.mesh) {
    const a = g.mesh.localAabb;
    lMinX = a[0]; lMinY = a[1]; lMinZ = a[2];
    lMaxX = a[3]; lMaxY = a[4]; lMaxZ = a[5];
  }

  // Exact world AABB of rotated local AABB using center + abs(R) * halfExtents
  const cx = 0.5 * (lMinX + lMaxX);
  const cy = 0.5 * (lMinY + lMaxY);
  const cz = 0.5 * (lMinZ + lMaxZ);
  const hx = 0.5 * (lMaxX - lMinX);
  const hy = 0.5 * (lMaxY - lMinY);
  const hz = 0.5 * (lMaxZ - lMinZ);

  const wcx = g.px + g.r0 * cx + g.r1 * cy + g.r2 * cz;
  const wcy = g.py + g.r3 * cx + g.r4 * cy + g.r5 * cz;
  const wcz = g.pz + g.r6 * cx + g.r7 * cy + g.r8 * cz;

  const whx = Math.abs(g.r0) * hx + Math.abs(g.r1) * hy + Math.abs(g.r2) * hz + 1e-4;
  const why = Math.abs(g.r3) * hx + Math.abs(g.r4) * hy + Math.abs(g.r5) * hz + 1e-4;
  const whz = Math.abs(g.r6) * hx + Math.abs(g.r7) * hy + Math.abs(g.r8) * hz + 1e-4;

  g.minX = wcx - whx;
  g.minY = wcy - why;
  g.minZ = wcz - whz;
  g.maxX = wcx + whx;
  g.maxY = wcy + why;
  g.maxZ = wcz + whz;
}

export interface RawPrimHit {
  t: number;
  nx: number;
  ny: number;
  nz: number;
  inside: boolean;
}

export const INSIDE_EXIT_MIN_M = 0.002;

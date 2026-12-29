import type { MainModule, MjData, MjModel } from 'mujoco-js';
import type { RenderPropState, Vec3Tuple } from '@/contracts';
import { overlaps, sweepRayMargin, type SweepBounds } from './SweepBounds';
import { PropColliderKinematics, type SerializedPropKinematics } from './PropColliderKinematics';
import { clamp, dotVec3, lengthVec3, lerpVec3, normalizeVec3, subVec3, vec3 } from '../math3d';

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

export interface ArenaRaycastHit {
  distance: number;
  position: Vec3Tuple;
  normal: Vec3Tuple;
  geomId: number;
  geomName: string;
  isDynamicProp: boolean;
  inside: boolean;
}

export interface ArenaSweepHit {
  fraction: number;
  position: Vec3Tuple;
  normal: Vec3Tuple;
  material: 'ground' | 'wall';
  isDynamicProp: boolean;
  geomId: number;
  geomName: string;
}

export interface IArenaBallisticsCollider {
  readonly arenaId: string;
  readonly geomCount: number;
  /** A false result proves that no ray in the supplied volume can hit this arena. */
  intersectsSweepBounds?(box: SweepBounds): boolean;
  raycast(origin: Vec3Tuple, direction: Vec3Tuple, maxDistance?: number): ArenaRaycastHit | null;
  sweepSegment(start: Vec3Tuple, end: Vec3Tuple, radiusM: number): ArenaSweepHit | null;
  hasClearLineOfSight(from: Vec3Tuple, to: Vec3Tuple, targetId?: number): boolean;
}

interface InternalGeom {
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
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

interface BvhNode {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  /** Positive -> child node index (`left`); negative -> `-(start + 1)` into `bvhIndices`. */
  left: number;
  /** When leaf (`left < 0`): count of geoms; when internal: right child node index. */
  right: number;
}

interface RawPrimHit {
  t: number;
  nx: number;
  ny: number;
  nz: number;
  inside: boolean;
}

/**
 * Native `MujocoArenaPhysicsWorld.Scene.cs:126-133` projectile group mask:
 * Groups 0, 1, 3, 4 are ballistic solids (group 4 holds narrow Base/Outpost shafts);
 * Groups 2 and 5 are wide driving hulls and MUST be excluded so shots reach armor plates.
 */
export function isBallisticGeomGroup(group: number): boolean {
  return group >= 0 && group <= 4 && group !== 2;
}

/**
 * Exact 1:1 MuJoCo arena + dynamic-prop ballistics collision world with a zero-allocation
 * binary AABB BVH, watertight Cyrus-Beck convex polyhedron raycasting, exact OBB / cylinder /
 * capsule / sphere / ellipsoid / plane raycasting, and live dynamic-prop transform updates.
 */
export class ArenaBallisticsCollider implements IArenaBallisticsCollider {
  readonly arenaId: string;
  private readonly planeGeoms: InternalGeom[] = [];
  private readonly staticGeoms: InternalGeom[] = [];
  private readonly dynamicGeoms: InternalGeom[] = [];
  private readonly dynamicByGeomId = new Map<number, InternalGeom>();
  private readonly propKinematics?: PropColliderKinematics;
  private pendingProps?: RenderPropState;
  private readonly bvhNodes: BvhNode[] = [];
  private readonly bvhGeomOrder: number[] = [];
  private readonly stack = new Int32Array(64);
  private readonly scratchHit: RawPrimHit = { t: 0, nx: 0, ny: 0, nz: 1, inside: false };

  constructor(snapshot: SerializedArenaColliderSnapshot) {
    this.arenaId = snapshot.arenaId;
    if (snapshot.propKinematics) {
      this.propKinematics = new PropColliderKinematics(snapshot.propKinematics, snapshot.geoms);
    }
    for (const g of snapshot.geoms) {
      if (!isBallisticGeomGroup(g.group)) continue;
      const mesh = g.type === ArenaGeomType.Mesh && g.meshIndex >= 0
        ? (snapshot.meshes[g.meshIndex] ?? null)
        : null;
      if (g.type === ArenaGeomType.Mesh && !mesh) continue;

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

      if (ig.type === ArenaGeomType.Plane) {
        this.planeGeoms.push(ig);
      } else if (ig.isDynamicProp) {
        this.dynamicGeoms.push(ig);
        this.dynamicByGeomId.set(ig.geomId, ig);
      } else {
        this.staticGeoms.push(ig);
      }
    }

    if (this.staticGeoms.length > 0) {
      for (let i = 0; i < this.staticGeoms.length; i++) this.bvhGeomOrder.push(i);
      this.buildBvhNode(0, this.staticGeoms.length);
    }
  }

  static fromSnapshot(snapshot: SerializedArenaColliderSnapshot): ArenaBallisticsCollider {
    return new ArenaBallisticsCollider(snapshot);
  }

  get geomCount(): number {
    return this.planeGeoms.length + this.staticGeoms.length + this.dynamicGeoms.length;
  }

  setExternalProps(props: RenderPropState | undefined): void {
    this.pendingProps = props;
    if (!props) this.propKinematics?.invalidate();
  }

  /** Applies packed [geomId, px, py, pz, r0..r8] from the worker or HIL joint frames. */
  updateDynamicPropTransforms(packed: Float32Array | Float64Array): void {
    const stride = 13;
    const count = Math.floor(packed.length / stride);
    for (let i = 0; i < count; i++) {
      const off = i * stride;
      const geomId = Math.round(packed[off]);
      const ig = this.dynamicByGeomId.get(geomId);
      if (!ig) continue;
      ig.px = packed[off + 1];
      ig.py = packed[off + 2];
      ig.pz = packed[off + 3];
      ig.r0 = packed[off + 4];
      ig.r1 = packed[off + 5];
      ig.r2 = packed[off + 6];
      ig.r3 = packed[off + 7];
      ig.r4 = packed[off + 8];
      ig.r5 = packed[off + 9];
      ig.r6 = packed[off + 10];
      ig.r7 = packed[off + 11];
      ig.r8 = packed[off + 12];
      computeGeomWorldAabb(ig);
    }
  }

  private applyPendingProps(): void {
    if (this.pendingProps) {
      const transforms = this.propKinematics?.evaluate(this.pendingProps);
      this.pendingProps = undefined;
      if (transforms) this.updateDynamicPropTransforms(transforms);
    }
  }

  intersectsSweepBounds(box: SweepBounds): boolean {
    this.applyPendingProps();
    for (const g of this.planeGeoms) {
      // Signed distance of the closest corner along the plane normal (local +Z).
      const x = g.r2 >= 0 ? box.minX : box.maxX;
      const y = g.r5 >= 0 ? box.minY : box.maxY;
      const z = g.r8 >= 0 ? box.minZ : box.maxZ;
      if (g.r2 * (x - g.px) + g.r5 * (y - g.py) + g.r8 * (z - g.pz) <= 1e-6) return true;
    }
    for (const geom of this.dynamicGeoms) if (overlaps(box, geom)) return true;
    const stack = this.stack;
    let count = 0;
    if (this.bvhNodes.length) stack[count++] = 0;
    while (count > 0) {
      const node = this.bvhNodes[stack[--count]];
      if (!overlaps(box, node)) continue;
      if (node.left < 0) {
        const start = -node.left - 1;
        for (let i = start; i < start + node.right; i++) {
          if (overlaps(box, this.staticGeoms[this.bvhGeomOrder[i]])) return true;
        }
      } else {
        stack[count++] = node.left;
        stack[count++] = node.right;
      }
    }
    return false;
  }

  raycast(
    origin: Vec3Tuple,
    direction: Vec3Tuple,
    maxDistance = Number.POSITIVE_INFINITY,
  ): ArenaRaycastHit | null {
    const dLen = Math.hypot(direction.x, direction.y, direction.z);
    if (dLen < 1e-10 || !Number.isFinite(dLen)) return null;
    const dx = direction.x / dLen;
    const dy = direction.y / dLen;
    const dz = direction.z / dLen;
    const ox = origin.x;
    const oy = origin.y;
    const oz = origin.z;

    let bestT = maxDistance;
    let bestNx = 0;
    let bestNy = 0;
    let bestNz = 1;
    let bestGeom: InternalGeom | null = null;
    let bestInside = false;
    const out = this.scratchHit;

    // 1. Infinite / finite plane geoms (e.g., lab_floor)
    for (let i = 0; i < this.planeGeoms.length; i++) {
      const g = this.planeGeoms[i];
      if (intersectRayGeom(g, ox, oy, oz, dx, dy, dz, bestT, out)) {
        if (out.t < bestT || (out.t === bestT && out.inside && !bestInside)) {
          bestT = out.t;
          bestNx = out.nx;
          bestNy = out.ny;
          bestNz = out.nz;
          bestGeom = g;
          bestInside = out.inside;
        }
      }
    }

    // 2. Dynamic prop geoms (typically <= 21 in 7v7, 0 in other arenas)
    this.applyPendingProps();
    const invDx = Math.abs(dx) > 1e-12 ? 1 / dx : (dx >= 0 ? 1e12 : -1e12);
    const invDy = Math.abs(dy) > 1e-12 ? 1 / dy : (dy >= 0 ? 1e12 : -1e12);
    const invDz = Math.abs(dz) > 1e-12 ? 1 / dz : (dz >= 0 ? 1e12 : -1e12);

    for (let i = 0; i < this.dynamicGeoms.length; i++) {
      const g = this.dynamicGeoms[i];
      if (!rayIntersectsAabb(ox, oy, oz, invDx, invDy, invDz, bestT, g.minX, g.minY, g.minZ, g.maxX, g.maxY, g.maxZ)) {
        continue;
      }
      if (intersectRayGeom(g, ox, oy, oz, dx, dy, dz, bestT, out)) {
        if (out.t < bestT || (out.t === bestT && out.inside && !bestInside)) {
          bestT = out.t;
          bestNx = out.nx;
          bestNy = out.ny;
          bestNz = out.nz;
          bestGeom = g;
          bestInside = out.inside;
        }
      }
    }

    // 3. Static arena BVH traversal (iterative stack, zero heap allocations)
    if (this.bvhNodes.length > 0) {
      const nodes = this.bvhNodes;
      const order = this.bvhGeomOrder;
      const geoms = this.staticGeoms;
      const stack = this.stack;
      let sp = 0;
      if (
        rayIntersectsAabb(
          ox, oy, oz, invDx, invDy, invDz, bestT,
          nodes[0].minX, nodes[0].minY, nodes[0].minZ,
          nodes[0].maxX, nodes[0].maxY, nodes[0].maxZ,
        )
      ) {
        stack[sp++] = 0;
      }

      while (sp > 0) {
        const node = nodes[stack[--sp]];
        if (node.left < 0) {
          const start = -node.left - 1;
          const end = start + node.right;
          for (let i = start; i < end; i++) {
            const g = geoms[order[i]];
            if (
              !rayIntersectsAabb(
                ox, oy, oz, invDx, invDy, invDz, bestT,
                g.minX, g.minY, g.minZ, g.maxX, g.maxY, g.maxZ,
              )
            ) {
              continue;
            }
            if (intersectRayGeom(g, ox, oy, oz, dx, dy, dz, bestT, out)) {
              if (out.t < bestT || (out.t === bestT && out.inside && !bestInside)) {
                bestT = out.t;
                bestNx = out.nx;
                bestNy = out.ny;
                bestNz = out.nz;
                bestGeom = g;
                bestInside = out.inside;
              }
            }
          }
        } else {
          const leftIdx = node.left;
          const rightIdx = node.right;
          const ln = nodes[leftIdx];
          const rn = nodes[rightIdx];
          const tLeft = rayAabbEntryT(
            ox, oy, oz, invDx, invDy, invDz, bestT,
            ln.minX, ln.minY, ln.minZ, ln.maxX, ln.maxY, ln.maxZ,
          );
          const tRight = rayAabbEntryT(
            ox, oy, oz, invDx, invDy, invDz, bestT,
            rn.minX, rn.minY, rn.minZ, rn.maxX, rn.maxY, rn.maxZ,
          );
          // Push farther child first so nearer child is popped first -> tighter bestT pruning
          if (tLeft >= 0 && tRight >= 0) {
            if (tLeft < tRight) {
              stack[sp++] = rightIdx;
              stack[sp++] = leftIdx;
            } else {
              stack[sp++] = leftIdx;
              stack[sp++] = rightIdx;
            }
          } else if (tLeft >= 0) {
            stack[sp++] = leftIdx;
          } else if (tRight >= 0) {
            stack[sp++] = rightIdx;
          }
        }
      }
    }

    if (!bestGeom) return null;
    const nLen = Math.hypot(bestNx, bestNy, bestNz);
    const nx = nLen > 1e-8 ? bestNx / nLen : 0;
    const ny = nLen > 1e-8 ? bestNy / nLen : 0;
    const nz = nLen > 1e-8 ? bestNz / nLen : 1;

    return {
      distance: bestT,
      position: vec3(ox + dx * bestT, oy + dy * bestT, oz + dz * bestT),
      normal: vec3(nx, ny, nz),
      geomId: bestGeom.geomId,
      geomName: bestGeom.name,
      isDynamicProp: bestGeom.isDynamicProp,
      inside: bestInside,
    };
  }

  /**
   * 1:1 Native `MujocoProjectileCollisionWorld.TrySweep` segment sweep with exact sphere radius
   * contact offset (clamped against false early triggers on distant grazing corners) and
   * immediate bounce when a close-range muzzle spawns inside a wall solid.
   */
  sweepSegment(start: Vec3Tuple, end: Vec3Tuple, radiusM: number): ArenaSweepHit | null {
    const seg = subVec3(end, start);
    const length = lengthVec3(seg);
    if (length < 1e-8) return null;
    const dir = vec3(seg.x / length, seg.y / length, seg.z / length);
    const safeRadius = Math.max(0, radiusM);
    const maxRayDist = length + sweepRayMargin(safeRadius);

    const hit = this.raycast(start, dir, maxRayDist);
    if (!hit) return null;

    if (hit.inside) {
      const material: 'ground' | 'wall' =
        !hit.isDynamicProp && hit.normal.z >= 0.7 ? 'ground' : 'wall';
      return {
        fraction: 0,
        position: { ...start },
        normal: hit.normal,
        material,
        isDynamicProp: hit.isDynamicProp,
        geomId: hit.geomId,
        geomName: hit.geomName,
      };
    }

    const approach = -dotVec3(dir, hit.normal);
    if (approach <= 1e-7) return null;

    // Exact sphere-plane contact offset: radius / sin(theta), bounded to 3*radius so shallow
    // grazing rays never prematurely bounce off a finite pillar far ahead of the segment.
    const radiusOffset = approach > 1e-4 ? Math.min(safeRadius / approach, safeRadius * 3.0) : safeRadius;
    const distanceToContact = hit.distance - radiusOffset;
    if (distanceToContact > length) return null;

    const frac = clamp(distanceToContact, 0, length) / length;
    const material: 'ground' | 'wall' =
      !hit.isDynamicProp && hit.normal.z >= 0.7 ? 'ground' : 'wall';

    return {
      fraction: frac,
      position: lerpVec3(start, end, frac),
      normal: hit.normal,
      material,
      isDynamicProp: hit.isDynamicProp,
      geomId: hit.geomId,
      geomName: hit.geomName,
    };
  }

  /**
   * 1:1 Native `MujocoAimVisibilityQuery.HasClearLineOfSight`:
   * Returns `false` if any static arena wall or ballistic prop occludes `[from, to]`.
   */
  hasClearLineOfSight(from: Vec3Tuple, to: Vec3Tuple, targetId = 0): boolean {
    const offset = subVec3(to, from);
    const distance = lengthVec3(offset);
    if (distance < 1e-5) return false;
    const dir = vec3(offset.x / distance, offset.y / distance, offset.z / distance);
    const hit = this.raycast(from, dir, distance);
    if (!hit || hit.distance >= distance - 0.005) return true;
    if (targetId === 10 || targetId === 110 || targetId === 11 || targetId === 111) {
      if (hit.distance >= distance - 0.06) return true;
      if (isTargetPropGeomName(hit.geomName, targetId) && hit.distance >= distance - 0.16) {
        return true;
      }
    }
    return false;
  }

  private buildBvhNode(start: number, end: number): number {
    const nodeIndex = this.bvhNodes.length;
    const geoms = this.staticGeoms;
    const order = this.bvhGeomOrder;

    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let minZ = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    let maxZ = Number.NEGATIVE_INFINITY;

    for (let i = start; i < end; i++) {
      const g = geoms[order[i]];
      if (g.minX < minX) minX = g.minX;
      if (g.minY < minY) minY = g.minY;
      if (g.minZ < minZ) minZ = g.minZ;
      if (g.maxX > maxX) maxX = g.maxX;
      if (g.maxY > maxY) maxY = g.maxY;
      if (g.maxZ > maxZ) maxZ = g.maxZ;
    }

    const count = end - start;
    if (count <= 4) {
      this.bvhNodes.push({ minX, minY, minZ, maxX, maxY, maxZ, left: -(start + 1), right: count });
      return nodeIndex;
    }

    const spanX = maxX - minX;
    const spanY = maxY - minY;
    const spanZ = maxZ - minZ;
    const axis = spanX >= spanY && spanX >= spanZ ? 0 : spanY >= spanZ ? 1 : 2;

    const slice = order.slice(start, end);
    slice.sort((ia, ib) => {
      const a = geoms[ia];
      const b = geoms[ib];
      if (axis === 0) return (a.minX + a.maxX) - (b.minX + b.maxX);
      if (axis === 1) return (a.minY + a.maxY) - (b.minY + b.maxY);
      return (a.minZ + a.maxZ) - (b.minZ + b.maxZ);
    });
    for (let i = 0; i < count; i++) order[start + i] = slice[i];

    const mid = start + (count >> 1);
    this.bvhNodes.push({ minX, minY, minZ, maxX, maxY, maxZ, left: 0, right: 0 });
    const leftChild = this.buildBvhNode(start, mid);
    const rightChild = this.buildBvhNode(mid, end);
    this.bvhNodes[nodeIndex].left = leftChild;
    this.bvhNodes[nodeIndex].right = rightChild;
    return nodeIndex;
  }
}

function isTargetPropGeomName(geomName: string, targetId: number): boolean {
  if (targetId === 10) return geomName.startsWith('prop_base_red');
  if (targetId === 110) return geomName.startsWith('prop_base_blue');
  if (targetId === 11) return geomName.startsWith('prop_outpost_red');
  if (targetId === 111) return geomName.startsWith('prop_outpost_blue');
  return false;
}

function computeGeomWorldAabb(g: InternalGeom): void {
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

function rayAabbEntryT(
  ox: number, oy: number, oz: number,
  invDx: number, invDy: number, invDz: number,
  maxT: number,
  minX: number, minY: number, minZ: number,
  maxX: number, maxY: number, maxZ: number,
): number {
  const tx1 = (minX - ox) * invDx;
  const tx2 = (maxX - ox) * invDx;
  let tMin = tx1 < tx2 ? tx1 : tx2;
  let tMax = tx1 > tx2 ? tx1 : tx2;

  const ty1 = (minY - oy) * invDy;
  const ty2 = (maxY - oy) * invDy;
  const tyMin = ty1 < ty2 ? ty1 : ty2;
  const tyMax = ty1 > ty2 ? ty1 : ty2;
  if (tyMin > tMin) tMin = tyMin;
  if (tyMax < tMax) tMax = tyMax;

  const tz1 = (minZ - oz) * invDz;
  const tz2 = (maxZ - oz) * invDz;
  const tzMin = tz1 < tz2 ? tz1 : tz2;
  const tzMax = tz1 > tz2 ? tz1 : tz2;
  if (tzMin > tMin) tMin = tzMin;
  if (tzMax < tMax) tMax = tzMax;

  if (tMax < 0 || tMin > tMax || tMin > maxT) return -1;
  return tMin > 0 ? tMin : 0;
}

function rayIntersectsAabb(
  ox: number, oy: number, oz: number,
  invDx: number, invDy: number, invDz: number,
  maxT: number,
  minX: number, minY: number, minZ: number,
  maxX: number, maxY: number, maxZ: number,
): boolean {
  return rayAabbEntryT(ox, oy, oz, invDx, invDy, invDz, maxT, minX, minY, minZ, maxX, maxY, maxZ) >= 0;
}

const INSIDE_EXIT_MIN_M = 0.002;

function intersectRayGeom(
  g: InternalGeom,
  ox: number, oy: number, oz: number,
  dx: number, dy: number, dz: number,
  maxT: number,
  out: RawPrimHit,
): boolean {
  // Transform ray into geom local space: lo = R^T * (o - pos), ld = R^T * d
  const rx = ox - g.px;
  const ry = oy - g.py;
  const rz = oz - g.pz;

  const lox = g.r0 * rx + g.r3 * ry + g.r6 * rz;
  const loy = g.r1 * rx + g.r4 * ry + g.r7 * rz;
  const loz = g.r2 * rx + g.r5 * ry + g.r8 * rz;

  const ldx = g.r0 * dx + g.r3 * dy + g.r6 * dz;
  const ldy = g.r1 * dx + g.r4 * dy + g.r7 * dz;
  const ldz = g.r2 * dx + g.r5 * dy + g.r8 * dz;

  let hit = false;
  switch (g.type) {
    case ArenaGeomType.Plane:
      hit = intersectLocalPlane(lox, loy, loz, ldx, ldy, ldz, g.s0, g.s1, maxT, out);
      break;
    case ArenaGeomType.Box:
      hit = intersectLocalBox(lox, loy, loz, ldx, ldy, ldz, g.s0, g.s1, g.s2, maxT, out);
      break;
    case ArenaGeomType.Sphere:
      hit = intersectLocalSphere(lox, loy, loz, ldx, ldy, ldz, g.s0, maxT, out);
      break;
    case ArenaGeomType.Ellipsoid:
      hit = intersectLocalEllipsoid(lox, loy, loz, ldx, ldy, ldz, g.s0, g.s1, g.s2, maxT, out);
      break;
    case ArenaGeomType.Cylinder:
      hit = intersectLocalCylinder(lox, loy, loz, ldx, ldy, ldz, g.s0, g.s1, maxT, out);
      break;
    case ArenaGeomType.Capsule:
      hit = intersectLocalCapsule(lox, loy, loz, ldx, ldy, ldz, g.s0, g.s1, maxT, out);
      break;
    case ArenaGeomType.Mesh:
      if (g.mesh) {
        hit = g.mesh.planes.length > 0
          ? intersectLocalConvexPlanes(lox, loy, loz, ldx, ldy, ldz, g.mesh.planes, maxT, out)
          : intersectLocalTriangleMesh(lox, loy, loz, ldx, ldy, ldz, g.mesh, maxT, out);
      }
      break;
    default:
      return false;
  }

  if (!hit) return false;

  // Transform local outward normal back to world space: wn = R * ln
  const lnx = out.nx;
  const lny = out.ny;
  const lnz = out.nz;
  out.nx = g.r0 * lnx + g.r1 * lny + g.r2 * lnz;
  out.ny = g.r3 * lnx + g.r4 * lny + g.r5 * lnz;
  out.nz = g.r6 * lnx + g.r7 * lny + g.r8 * lnz;
  return true;
}

function intersectLocalPlane(
  lox: number, loy: number, loz: number,
  ldx: number, ldy: number, ldz: number,
  hx: number, hy: number,
  maxT: number,
  out: RawPrimHit,
): boolean {
  if (ldz >= -1e-12) return false;
  const t = -loz / ldz;
  if (t < -1e-6 || t > maxT) return false;
  const tClamped = t > 0 ? t : 0;
  if (hx > 0 && Math.abs(lox + tClamped * ldx) > hx) return false;
  if (hy > 0 && Math.abs(loy + tClamped * ldy) > hy) return false;
  out.t = tClamped;
  out.nx = 0;
  out.ny = 0;
  out.nz = 1;
  out.inside = false;
  return true;
}

function intersectLocalBox(
  lox: number, loy: number, loz: number,
  ldx: number, ldy: number, ldz: number,
  hx: number, hy: number, hz: number,
  maxT: number,
  out: RawPrimHit,
): boolean {
  let tEnter = Number.NEGATIVE_INFINITY;
  let tExit = Number.POSITIVE_INFINITY;
  let enterAxis = 0;
  let enterSign = 1;

  // X slab
  if (Math.abs(ldx) < 1e-12) {
    if (lox < -hx || lox > hx) return false;
  } else {
    const inv = 1 / ldx;
    let t1 = (-hx - lox) * inv;
    let t2 = (hx - lox) * inv;
    let sign = -1;
    if (t1 > t2) {
      const tmp = t1; t1 = t2; t2 = tmp;
      sign = 1;
    }
    if (t1 > tEnter) { tEnter = t1; enterAxis = 0; enterSign = sign; }
    if (t2 < tExit) tExit = t2;
    if (tEnter > tExit) return false;
  }

  // Y slab
  if (Math.abs(ldy) < 1e-12) {
    if (loy < -hy || loy > hy) return false;
  } else {
    const inv = 1 / ldy;
    let t1 = (-hy - loy) * inv;
    let t2 = (hy - loy) * inv;
    let sign = -1;
    if (t1 > t2) {
      const tmp = t1; t1 = t2; t2 = tmp;
      sign = 1;
    }
    if (t1 > tEnter) { tEnter = t1; enterAxis = 1; enterSign = sign; }
    if (t2 < tExit) tExit = t2;
    if (tEnter > tExit) return false;
  }

  // Z slab
  if (Math.abs(ldz) < 1e-12) {
    if (loz < -hz || loz > hz) return false;
  } else {
    const inv = 1 / ldz;
    let t1 = (-hz - loz) * inv;
    let t2 = (hz - loz) * inv;
    let sign = -1;
    if (t1 > t2) {
      const tmp = t1; t1 = t2; t2 = tmp;
      sign = 1;
    }
    if (t1 > tEnter) { tEnter = t1; enterAxis = 2; enterSign = sign; }
    if (t2 < tExit) tExit = t2;
    if (tEnter > tExit) return false;
  }

  if (tExit < 0 || tEnter > maxT) return false;

  if (tEnter >= 0) {
    out.t = tEnter;
    out.nx = enterAxis === 0 ? enterSign : 0;
    out.ny = enterAxis === 1 ? enterSign : 0;
    out.nz = enterAxis === 2 ? enterSign : 0;
    out.inside = false;
    return true;
  }

  // Origin strictly inside box: find nearest face to escape; block if moving deeper/through wall
  if (tExit > INSIDE_EXIT_MIN_M) {
    let minPen = hx - lox;
    let enx = 1; let eny = 0; let enz = 0;
    const checks: Array<[number, number, number, number]> = [
      [lox + hx, -1, 0, 0],
      [hy - loy, 0, 1, 0],
      [loy + hy, 0, -1, 0],
      [hz - loz, 0, 0, 1],
      [loz + hz, 0, 0, -1],
    ];
    for (const [pen, nx, ny, nz] of checks) {
      if (pen < minPen) {
        minPen = pen;
        enx = nx; eny = ny; enz = nz;
      }
    }
    // If already traveling outward through the nearest exit face, allow clean escape
    if (enx * ldx + eny * ldy + enz * ldz > 0.05 && tExit <= minPen + 0.015) {
      return false;
    }
    out.t = 0;
    out.inside = true;
    if (enx * ldx + eny * ldy + enz * ldz < -0.05) {
      out.nx = enx; out.ny = eny; out.nz = enz;
    } else {
      out.nx = -ldx; out.ny = -ldy; out.nz = -ldz;
    }
    return true;
  }

  return false;
}

function intersectLocalConvexPlanes(
  lox: number, loy: number, loz: number,
  ldx: number, ldy: number, ldz: number,
  planes: Float32Array,
  maxT: number,
  out: RawPrimHit,
): boolean {
  let tEnter = Number.NEGATIVE_INFINITY;
  let tExit = Number.POSITIVE_INFINITY;
  let enterNx = 0;
  let enterNy = 0;
  let enterNz = 1;

  for (let i = 0; i < planes.length; i += 4) {
    const nx = planes[i];
    const ny = planes[i + 1];
    const nz = planes[i + 2];
    const d = planes[i + 3];
    const dist = nx * lox + ny * loy + nz * loz - d;
    const denom = nx * ldx + ny * ldy + nz * ldz;

    if (Math.abs(denom) < 1e-12) {
      if (dist > 1e-7) return false;
    } else if (denom < 0) {
      const t = -dist / denom;
      if (t > tEnter) {
        tEnter = t;
        enterNx = nx;
        enterNy = ny;
        enterNz = nz;
      }
    } else {
      const t = -dist / denom;
      if (t < tExit) tExit = t;
    }
    if (tEnter > tExit + 1e-9) return false;
  }

  if (tExit < 0 || tEnter > maxT) return false;

  if (tEnter >= 0) {
    out.t = tEnter;
    out.nx = enterNx;
    out.ny = enterNy;
    out.nz = enterNz;
    out.inside = false;
    return true;
  }

  if (tExit > INSIDE_EXIT_MIN_M) {
    // Find shallowest face (nearest exit) from interior origin
    let minPen = Number.POSITIVE_INFINITY;
    let enx = -ldx; let eny = -ldy; let enz = -ldz;
    for (let i = 0; i < planes.length; i += 4) {
      const nx = planes[i];
      const ny = planes[i + 1];
      const nz = planes[i + 2];
      const d = planes[i + 3];
      const pen = d - (nx * lox + ny * loy + nz * loz); // >= 0 inside
      if (pen < minPen) {
        minPen = pen;
        enx = nx; eny = ny; enz = nz;
      }
    }
    // If already escaping cleanly outward through the nearest face, do not re-trap
    const exitDot = enx * ldx + eny * ldy + enz * ldz;
    if (exitDot > 0.05 && tExit <= minPen + 0.015) {
      return false;
    }
    out.t = 0;
    out.inside = true;
    if (exitDot < -0.05) {
      out.nx = enx; out.ny = eny; out.nz = enz;
    } else {
      out.nx = -ldx; out.ny = -ldy; out.nz = -ldz;
    }
    return true;
  }

  return false;
}

function intersectLocalTriangleMesh(
  lox: number, loy: number, loz: number,
  ldx: number, ldy: number, ldz: number,
  mesh: SerializedArenaMesh,
  maxT: number,
  out: RawPrimHit,
): boolean {
  const verts = mesh.vertices;
  const idx = mesh.indices;
  if (!verts || !idx || idx.length < 3) return false;

  let bestT = maxT;
  let hit = false;
  let bnx = 0;
  let bny = 0;
  let bnz = 1;

  for (let i = 0; i < idx.length; i += 3) {
    const i0 = idx[i] * 3;
    const i1 = idx[i + 1] * 3;
    const i2 = idx[i + 2] * 3;
    const v0x = verts[i0]; const v0y = verts[i0 + 1]; const v0z = verts[i0 + 2];
    const e1x = verts[i1] - v0x; const e1y = verts[i1 + 1] - v0y; const e1z = verts[i1 + 2] - v0z;
    const e2x = verts[i2] - v0x; const e2y = verts[i2 + 1] - v0y; const e2z = verts[i2 + 2] - v0z;

    const px = ldy * e2z - ldz * e2y;
    const py = ldz * e2x - ldx * e2z;
    const pz = ldx * e2y - ldy * e2x;
    const det = e1x * px + e1y * py + e1z * pz;
    if (det <= 1e-12) continue; // front-facing triangles only

    const invDet = 1 / det;
    const tx = lox - v0x; const ty = loy - v0y; const tz = loz - v0z;
    const u = (tx * px + ty * py + tz * pz) * invDet;
    if (u < -1e-6 || u > 1 + 1e-6) continue;

    const qx = ty * e1z - tz * e1y;
    const qy = tz * e1x - tx * e1z;
    const qz = tx * e1y - ty * e1x;
    const v = (ldx * qx + ldy * qy + ldz * qz) * invDet;
    if (v < -1e-6 || u + v > 1 + 1e-6) continue;

    const t = (e2x * qx + e2y * qy + e2z * qz) * invDet;
    if (t >= 0 && t < bestT) {
      const nx = e1y * e2z - e1z * e2y;
      const ny = e1z * e2x - e1x * e2z;
      const nz = e1x * e2y - e1y * e2x;
      const nLen = Math.hypot(nx, ny, nz);
      if (nLen > 1e-12) {
        bestT = t;
        bnx = nx / nLen;
        bny = ny / nLen;
        bnz = nz / nLen;
        hit = true;
      }
    }
  }

  if (!hit) return false;
  out.t = bestT;
  out.nx = bnx;
  out.ny = bny;
  out.nz = bnz;
  out.inside = false;
  return true;
}

function intersectLocalSphere(
  lox: number, loy: number, loz: number,
  ldx: number, ldy: number, ldz: number,
  radius: number,
  maxT: number,
  out: RawPrimHit,
): boolean {
  const b = lox * ldx + loy * ldy + loz * ldz;
  const c = lox * lox + loy * loy + loz * loz - radius * radius;
  const disc = b * b - c;
  if (disc < 0) return false;
  const sqrtD = Math.sqrt(disc);
  const tEnter = -b - sqrtD;
  const tExit = -b + sqrtD;
  if (tExit < 0 || tEnter > maxT) return false;
  if (tEnter >= 0) {
    out.t = tEnter;
    const invR = radius > 1e-8 ? 1 / radius : 1;
    out.nx = (lox + tEnter * ldx) * invR;
    out.ny = (loy + tEnter * ldy) * invR;
    out.nz = (loz + tEnter * ldz) * invR;
    out.inside = false;
    return true;
  }
  if (tExit > INSIDE_EXIT_MIN_M) {
    out.t = 0;
    out.nx = -ldx;
    out.ny = -ldy;
    out.nz = -ldz;
    out.inside = true;
    return true;
  }
  return false;
}

function intersectLocalEllipsoid(
  lox: number, loy: number, loz: number,
  ldx: number, ldy: number, ldz: number,
  rx: number, ry: number, rz: number,
  maxT: number,
  out: RawPrimHit,
): boolean {
  if (rx <= 1e-8 || ry <= 1e-8 || rz <= 1e-8) return false;
  const irx = 1 / rx; const iry = 1 / ry; const irz = 1 / rz;
  const sox = lox * irx; const soy = loy * iry; const soz = loz * irz;
  const sdx = ldx * irx; const sdy = ldy * iry; const sdz = ldz * irz;
  const a = sdx * sdx + sdy * sdy + sdz * sdz;
  if (a < 1e-12) return false;
  const b = sox * sdx + soy * sdy + soz * sdz;
  const c = sox * sox + soy * soy + soz * soz - 1;
  const disc = b * b - a * c;
  if (disc < 0) return false;
  const sqrtD = Math.sqrt(disc);
  const tEnter = (-b - sqrtD) / a;
  const tExit = (-b + sqrtD) / a;
  if (tExit < 0 || tEnter > maxT) return false;
  if (tEnter >= 0) {
    out.t = tEnter;
    const hx = lox + tEnter * ldx;
    const hy = loy + tEnter * ldy;
    const hz = loz + tEnter * ldz;
    const nx = hx * irx * irx;
    const ny = hy * iry * iry;
    const nz = hz * irz * irz;
    const nLen = Math.hypot(nx, ny, nz);
    out.nx = nLen > 1e-12 ? nx / nLen : 0;
    out.ny = nLen > 1e-12 ? ny / nLen : 0;
    out.nz = nLen > 1e-12 ? nz / nLen : 1;
    out.inside = false;
    return true;
  }
  if (tExit > INSIDE_EXIT_MIN_M) {
    out.t = 0;
    out.nx = -ldx;
    out.ny = -ldy;
    out.nz = -ldz;
    out.inside = true;
    return true;
  }
  return false;
}

function intersectLocalCylinder(
  lox: number, loy: number, loz: number,
  ldx: number, ldy: number, ldz: number,
  radius: number, halfHeight: number,
  maxT: number,
  out: RawPrimHit,
): boolean {
  // Z-slab [-halfHeight, +halfHeight]
  let tZEnter = Number.NEGATIVE_INFINITY;
  let tZExit = Number.POSITIVE_INFINITY;
  let zSign = 1;
  if (Math.abs(ldz) < 1e-12) {
    if (loz < -halfHeight || loz > halfHeight) return false;
  } else {
    const inv = 1 / ldz;
    let t1 = (-halfHeight - loz) * inv;
    let t2 = (halfHeight - loz) * inv;
    zSign = -1;
    if (t1 > t2) {
      const tmp = t1; t1 = t2; t2 = tmp;
      zSign = 1;
    }
    tZEnter = t1;
    tZExit = t2;
  }

  // Infinite cylinder x^2 + y^2 <= radius^2
  let tSEnter = Number.NEGATIVE_INFINITY;
  let tSExit = Number.POSITIVE_INFINITY;
  const a = ldx * ldx + ldy * ldy;
  if (a < 1e-12) {
    if (lox * lox + loy * loy > radius * radius) return false;
  } else {
    const b = lox * ldx + loy * ldy;
    const c = lox * lox + loy * loy - radius * radius;
    const disc = b * b - a * c;
    if (disc < 0) return false;
    const sqrtD = Math.sqrt(disc);
    tSEnter = (-b - sqrtD) / a;
    tSExit = (-b + sqrtD) / a;
  }

  const tEnter = tSEnter > tZEnter ? tSEnter : tZEnter;
  const tExit = tSExit < tZExit ? tSExit : tZExit;
  if (tEnter > tExit || tExit < 0 || tEnter > maxT) return false;

  if (tEnter >= 0) {
    out.t = tEnter;
    out.inside = false;
    if (tZEnter >= tSEnter) {
      out.nx = 0;
      out.ny = 0;
      out.nz = zSign;
    } else {
      const hx = lox + tEnter * ldx;
      const hy = loy + tEnter * ldy;
      const invR = radius > 1e-8 ? 1 / radius : 1;
      out.nx = hx * invR;
      out.ny = hy * invR;
      out.nz = 0;
    }
    return true;
  }

  if (tExit > INSIDE_EXIT_MIN_M) {
    out.t = 0;
    out.nx = -ldx;
    out.ny = -ldy;
    out.nz = -ldz;
    out.inside = true;
    return true;
  }
  return false;
}

function intersectLocalCapsule(
  lox: number, loy: number, loz: number,
  ldx: number, ldy: number, ldz: number,
  radius: number, halfHeight: number,
  maxT: number,
  out: RawPrimHit,
): boolean {
  let bestT = maxT;
  let found = false;
  let bnx = 0;
  let bny = 0;
  let bnz = 1;
  let bInside = false;
  const tmp: RawPrimHit = { t: 0, nx: 0, ny: 0, nz: 1, inside: false };

  // Side cylinder [-halfHeight, +halfHeight]
  if (intersectLocalCylinder(lox, loy, loz, ldx, ldy, ldz, radius, halfHeight, bestT, tmp)) {
    // Only keep cylinder hit if it's side or inside (caps belong to hemispheres)
    if (tmp.inside || Math.abs(tmp.nz) < 0.5) {
      bestT = tmp.t; bnx = tmp.nx; bny = tmp.ny; bnz = tmp.nz; bInside = tmp.inside;
      found = true;
    }
  }
  // Top hemisphere sphere centered at (0, 0, +halfHeight)
  if (intersectLocalSphere(lox, loy, loz - halfHeight, ldx, ldy, ldz, radius, bestT, tmp)) {
    if (tmp.t < bestT || !found) {
      bestT = tmp.t; bnx = tmp.nx; bny = tmp.ny; bnz = tmp.nz; bInside = tmp.inside;
      found = true;
    }
  }
  // Bottom hemisphere sphere centered at (0, 0, -halfHeight)
  if (intersectLocalSphere(lox, loy, loz + halfHeight, ldx, ldy, ldz, radius, bestT, tmp)) {
    if (tmp.t < bestT || !found) {
      bestT = tmp.t; bnx = tmp.nx; bny = tmp.ny; bnz = tmp.nz; bInside = tmp.inside;
      found = true;
    }
  }

  if (!found) return false;
  out.t = bestT;
  out.nx = bnx;
  out.ny = bny;
  out.nz = bnz;
  out.inside = bInside;
  return true;
}

/**
 * Extracts a 1:1 authoritative `SerializedArenaColliderSnapshot` directly from a live
 * compiled MuJoCo `MjModel` + `MjData` (excluding robot bodies, enforcing exact Native
 * `projectileQuery` group mask `0, 1, 3, 4` and excluding driving hulls `2, 5`).
 */
export function extractArenaColliderFromMujoco(
  _mj: MainModule,
  model: MjModel,
  data: MjData,
  arenaId: string,
  ownedRobotBodyIds: ReadonlySet<number>,
  propJointBodyIds: ReadonlySet<number>,
): {
  snapshot: SerializedArenaColliderSnapshot;
  dynamicPropGeomIds: number[];
} {
  // Propagate dynamic prop bodies down the kinematic tree (matches MujocoArenaPhysicsWorld.Scene.cs:54-56)
  const dynamicBodies = new Set<number>(propJointBodyIds);
  const bodyParent = model.body_parentid;
  for (let b = 1; b < model.nbody; b++) {
    if (dynamicBodies.has(bodyParent[b])) dynamicBodies.add(b);
  }

  const geoms: SerializedArenaGeom[] = [];
  const meshes: SerializedArenaMesh[] = [];
  const meshIdToIndex = new Map<number, number>();
  const dynamicPropGeomIds: number[] = [];

  const ngeom = model.ngeom | 0;
  for (let g = 0; g < ngeom; g++) {
    const bodyId = model.geom_bodyid[g];
    if (ownedRobotBodyIds.has(bodyId)) continue;
    const group = model.geom_group[g];
    if (!isBallisticGeomGroup(group)) continue;

    const type = model.geom_type[g] as ArenaGeomType;
    if (
      type !== ArenaGeomType.Plane &&
      type !== ArenaGeomType.Sphere &&
      type !== ArenaGeomType.Capsule &&
      type !== ArenaGeomType.Ellipsoid &&
      type !== ArenaGeomType.Cylinder &&
      type !== ArenaGeomType.Box &&
      type !== ArenaGeomType.Mesh
    ) {
      continue;
    }

    let meshIndex = -1;
    if (type === ArenaGeomType.Mesh) {
      const mjMeshId = model.geom_dataid[g];
      if (mjMeshId < 0) continue;
      const existing = meshIdToIndex.get(mjMeshId);
      if (existing !== undefined) {
        meshIndex = existing;
      } else {
        const extracted = extractCompiledMujocoMesh(model, mjMeshId);
        if (!extracted) continue;
        meshIndex = meshes.length;
        meshes.push(extracted);
        meshIdToIndex.set(mjMeshId, meshIndex);
      }
    }

    const isDynamicProp = dynamicBodies.has(bodyId);
    if (isDynamicProp) dynamicPropGeomIds.push(g);

    const pOff = g * 3;
    const mOff = g * 9;
    const sOff = g * 3;
    geoms.push({
      geomId: g,
      name: readGeomName(model, g),
      type,
      group,
      isDynamicProp,
      pos: [data.geom_xpos[pOff], data.geom_xpos[pOff + 1], data.geom_xpos[pOff + 2]],
      mat: [
        data.geom_xmat[mOff + 0], data.geom_xmat[mOff + 1], data.geom_xmat[mOff + 2],
        data.geom_xmat[mOff + 3], data.geom_xmat[mOff + 4], data.geom_xmat[mOff + 5],
        data.geom_xmat[mOff + 6], data.geom_xmat[mOff + 7], data.geom_xmat[mOff + 8],
      ],
      size: [model.geom_size[sOff], model.geom_size[sOff + 1], model.geom_size[sOff + 2]],
      meshIndex,
    });
  }

  return {
    snapshot: { arenaId, geoms, meshes },
    dynamicPropGeomIds,
  };
}

/**
 * Packs live dynamic prop transforms (`[geomId, px, py, pz, r0..r8]` = 13 floats/geom)
 * from MuJoCo `data.geom_xpos` & `data.geom_xmat`.
 */
export function packDynamicPropTransforms(
  data: MjData,
  dynamicPropGeomIds: readonly number[],
): Float32Array {
  const out = new Float32Array(dynamicPropGeomIds.length * 13);
  const { geom_xpos: positions, geom_xmat: rotations } = data;
  for (let i = 0; i < dynamicPropGeomIds.length; i++) {
    const g = dynamicPropGeomIds[i];
    const off = i * 13;
    const pOff = g * 3;
    const mOff = g * 9;
    out[off] = g;
    out[off + 1] = positions[pOff];
    out[off + 2] = positions[pOff + 1];
    out[off + 3] = positions[pOff + 2];
    for (let k = 0; k < 9; k++) out[off + 4 + k] = rotations[mOff + k];
  }
  return out;
}

/** Collects transferable ArrayBuffers owned by a `SerializedArenaColliderSnapshot`. */
export function collectColliderTransferables(
  snapshot: SerializedArenaColliderSnapshot | undefined,
): Transferable[] {
  if (!snapshot) return [];
  const buffers = new Set<ArrayBuffer>();
  for (const m of snapshot.meshes) {
    if (m.planes.buffer instanceof ArrayBuffer) buffers.add(m.planes.buffer);
    if (m.vertices?.buffer instanceof ArrayBuffer) buffers.add(m.vertices.buffer);
    if (m.indices?.buffer instanceof ArrayBuffer) buffers.add(m.indices.buffer);
  }
  return Array.from(buffers);
}

function extractCompiledMujocoMesh(model: MjModel, meshId: number): SerializedArenaMesh | null {
  const vertAdr = model.mesh_vertadr[meshId];
  const vertNum = model.mesh_vertnum[meshId];
  const faceAdr = model.mesh_faceadr[meshId];
  const faceNum = model.mesh_facenum[meshId];
  if (vertNum < 3 || faceNum < 1) return null;

  const mjVert = model.mesh_vert;
  const mjFace = model.mesh_face;

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  let cx = 0;
  let cy = 0;
  let cz = 0;

  const verts = new Float32Array(vertNum * 3);
  for (let i = 0; i < vertNum; i++) {
    const src = (vertAdr + i) * 3;
    const x = mjVert[src];
    const y = mjVert[src + 1];
    const z = mjVert[src + 2];
    verts[i * 3] = x;
    verts[i * 3 + 1] = y;
    verts[i * 3 + 2] = z;
    cx += x; cy += y; cz += z;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }
  cx /= vertNum;
  cy /= vertNum;
  cz /= vertNum;

  const indices = new Uint32Array(faceNum * 3);
  const rawPlanes: number[] = [];
  let isConvex = true;

  for (let f = 0; f < faceNum; f++) {
    const fSrc = (faceAdr + f) * 3;
    const a = mjFace[fSrc];
    const b = mjFace[fSrc + 1];
    const c = mjFace[fSrc + 2];
    indices[f * 3] = a;
    indices[f * 3 + 1] = b;
    indices[f * 3 + 2] = c;

    const ax = verts[a * 3]; const ay = verts[a * 3 + 1]; const az = verts[a * 3 + 2];
    const e1x = verts[b * 3] - ax; const e1y = verts[b * 3 + 1] - ay; const e1z = verts[b * 3 + 2] - az;
    const e2x = verts[c * 3] - ax; const e2y = verts[c * 3 + 1] - ay; const e2z = verts[c * 3 + 2] - az;
    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const nLen = Math.hypot(nx, ny, nz);
    if (nLen < 1e-12) continue;
    nx /= nLen; ny /= nLen; nz /= nLen;

    // Ensure outward normal relative to interior centroid
    if (nx * (ax - cx) + ny * (ay - cy) + nz * (az - cz) < 0) {
      nx = -nx; ny = -ny; nz = -nz;
    }
    const d = nx * ax + ny * ay + nz * az;

    // Verify all vertices satisfy n · v <= d + eps (convexity proof)
    if (isConvex) {
      let maxExcess = 0;
      for (let i = 0; i < vertNum; i++) {
        const excess = nx * verts[i * 3] + ny * verts[i * 3 + 1] + nz * verts[i * 3 + 2] - d;
        if (excess > maxExcess) maxExcess = excess;
      }
      if (maxExcess > 1e-3) {
        isConvex = false;
      } else {
        addDeduplicatedPlane(rawPlanes, nx, ny, nz, d + Math.max(0, maxExcess));
      }
    }
  }

  const localAabb: [number, number, number, number, number, number] = [
    minX, minY, minZ, maxX, maxY, maxZ,
  ];

  if (isConvex && rawPlanes.length >= 16) {
    return { planes: new Float32Array(rawPlanes), localAabb };
  }
  return { planes: new Float32Array(0), localAabb, vertices: verts, indices };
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

function readGeomName(model: MjModel, geomId: number): string {
  try {
    const adr = model.name_geomadr?.[geomId];
    const names = model.names;
    if (adr === undefined || !names) return `geom_${geomId}`;
    let out = '';
    for (let i = adr; i < names.length; i++) {
      const ch = names[i];
      if (ch === 0) break;
      out += String.fromCharCode(ch);
    }
    return out || `geom_${geomId}`;
  } catch {
    return `geom_${geomId}`;
  }
}

/**
 * Shared per-arena registry populated automatically by `PhysicsBridge` upon XML fetch &
 * MuJoCo scene load so `computeBallisticsWorldBounds(arenaId)` and `BallisticsEngine`
 * immediately resolve authoritative arena wall/obstacle colliders without extra plumbing.
 */
const registeredColliders = new Map<string, ArenaBallisticsCollider>();

export function registerArenaBallisticsCollider(
  arenaId: string,
  collider: ArenaBallisticsCollider,
): void {
  if (collider.geomCount > 0) {
    registeredColliders.set(arenaId, collider);
  }
}

export function getRegisteredArenaBallisticsCollider(
  arenaId: string,
): ArenaBallisticsCollider | null {
  return registeredColliders.get(arenaId) ?? null;
}

export function unregisterArenaBallisticsCollider(
  arenaId: string,
  expectedInstance?: ArenaBallisticsCollider | null,
): void {
  if (!expectedInstance) {
    registeredColliders.delete(arenaId);
    return;
  }
  if (registeredColliders.get(arenaId) === expectedInstance) {
    registeredColliders.delete(arenaId);
  }
}

/**
 * Convenience adapter wrapping any `IArenaBallisticsCollider` into an Auto-Aim
 * `hasClearLineOfSight` callback compatible with `AutoAimRequest` & `WebSimpleAutoAim`.
 */
export function createArenaLineOfSightQuery(
  collider: IArenaBallisticsCollider | null | undefined,
): ((from: Vec3Tuple, to: Vec3Tuple, targetId: number, armorId: number) => boolean) | undefined {
  if (!collider) return undefined;
  return (from, to, targetId) => collider.hasClearLineOfSight(from, to, targetId);
}

export { normalizeVec3 };

import type { RenderPropState, Vec3Tuple } from '@/contracts';
import { overlaps, sweepRayMargin, type SweepBounds } from './SweepBounds';
import { PropColliderKinematics } from './PropColliderKinematics';
import {
  ArenaGeomType,
  compileArenaGeom,
  computeGeomWorldAabb,
  type InternalGeom,
  type RawPrimHit,
  type SerializedArenaColliderSnapshot,
} from './arenaGeometry';
import { buildArenaBvh, rayAabbEntryT, rayIntersectsAabb, type ArenaBvh } from './arenaBvh';
import { intersectRayGeom } from './arenaRaycast';
import { clamp, dotVec3, lengthVec3, lerpVec3, normalizeVec3, subVec3, vec3 } from '../math3d';

export {
  addDeduplicatedPlane,
  ArenaGeomType,
  isBallisticGeomGroup,
  type SerializedArenaColliderSnapshot,
  type SerializedArenaGeom,
  type SerializedArenaMesh,
} from './arenaGeometry';
export {
  collectColliderTransferables,
  extractArenaColliderFromMujoco,
  packDynamicPropTransforms,
} from './mujocoArenaSnapshot';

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
  private readonly bvh: ArenaBvh;
  private readonly stack = new Int32Array(64);
  private readonly scratchHit: RawPrimHit = { t: 0, nx: 0, ny: 0, nz: 1, inside: false };

  constructor(snapshot: SerializedArenaColliderSnapshot) {
    this.arenaId = snapshot.arenaId;
    if (snapshot.propKinematics) {
      this.propKinematics = new PropColliderKinematics(snapshot.propKinematics, snapshot.geoms);
    }
    for (const g of snapshot.geoms) {
      const ig = compileArenaGeom(g, snapshot.meshes);
      if (!ig) continue;
      if (ig.type === ArenaGeomType.Plane) {
        this.planeGeoms.push(ig);
      } else if (ig.isDynamicProp) {
        this.dynamicGeoms.push(ig);
        this.dynamicByGeomId.set(ig.geomId, ig);
      } else {
        this.staticGeoms.push(ig);
      }
    }

    this.bvh = buildArenaBvh(this.staticGeoms);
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
    if (this.bvh.nodes.length) stack[count++] = 0;
    while (count > 0) {
      const node = this.bvh.nodes[stack[--count]];
      if (!overlaps(box, node)) continue;
      if (node.left < 0) {
        const start = -node.left - 1;
        for (let i = start; i < start + node.right; i++) {
          if (overlaps(box, this.staticGeoms[this.bvh.order[i]])) return true;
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
    if (this.bvh.nodes.length > 0) {
      const nodes = this.bvh.nodes;
      const order = this.bvh.order;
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
}

function isTargetPropGeomName(geomName: string, targetId: number): boolean {
  if (targetId === 10) return geomName.startsWith('prop_base_red');
  if (targetId === 110) return geomName.startsWith('prop_base_blue');
  if (targetId === 11) return geomName.startsWith('prop_outpost_red');
  if (targetId === 111) return geomName.startsWith('prop_outpost_blue');
  return false;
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

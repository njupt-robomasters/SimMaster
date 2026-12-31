import type { SweepBounds } from './SweepBounds';

interface BvhNode extends SweepBounds {
  /** Positive -> child node index (`left`); negative -> `-(start + 1)` into `order`. */
  left: number;
  /** When leaf (`left < 0`): count of geoms; when internal: right child node index. */
  right: number;
}

export interface ArenaBvh {
  readonly nodes: readonly BvhNode[];
  readonly order: readonly number[];
}

/** Median split on the longest axis. Leaf ranges index the original static geometry array. */
export function buildArenaBvh(geoms: readonly SweepBounds[]): ArenaBvh {
  const nodes: BvhNode[] = [];
  const order = geoms.map((_, index) => index);

  function buildNode(start: number, end: number): number {
    const nodeIndex = nodes.length;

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
      nodes.push({ minX, minY, minZ, maxX, maxY, maxZ, left: -(start + 1), right: count });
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
    nodes.push({ minX, minY, minZ, maxX, maxY, maxZ, left: 0, right: 0 });
    const leftChild = buildNode(start, mid);
    const rightChild = buildNode(mid, end);
    nodes[nodeIndex].left = leftChild;
    nodes[nodeIndex].right = rightChild;
    return nodeIndex;
  }
  if (geoms.length) buildNode(0, geoms.length);
  return { nodes, order };
}

export function rayAabbEntryT(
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

export function rayIntersectsAabb(
  ox: number, oy: number, oz: number,
  invDx: number, invDy: number, invDz: number,
  maxT: number,
  minX: number, minY: number, minZ: number,
  maxX: number, maxY: number, maxZ: number,
): boolean {
  return rayAabbEntryT(ox, oy, oz, invDx, invDy, invDz, maxT, minX, minY, minZ, maxX, maxY, maxZ) >= 0;
}

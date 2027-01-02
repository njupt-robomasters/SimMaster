import { ArenaGeomType } from '@/sim/physics/arenaGeometry';
import type { CollisionShape } from '@/sim/physics/collisionDebug';
import type { ArmorPlateDef, CombatTarget } from '@/sim/combat/BallisticsEngine';
import { predictArmorPlateFrame } from '@/sim/combat/combatTargetBuilders';
import { addVec3, scaleVec3 } from '@/sim/math3d';

const STEPS = 16;
const angles = Array.from({ length: STEPS }, (_, i) => i * Math.PI * 2 / STEPS);

/** Preserve sharp edges of the compiled convex mesh, removing coplanar triangle diagonals. */
function hullEdges({ vertices, faces }: NonNullable<CollisionShape['mesh']>): Float32Array {
  const edges = new Map<number, [number, number, number]>();
  const stride = vertices.length;
  for (let i = 0; i < faces.length; i += 3) {
    const a = faces[i] * 3, b = faces[i + 1] * 3, c = faces[i + 2] * 3;
    const x = vertices[b] - vertices[a], y = vertices[b + 1] - vertices[a + 1], z = vertices[b + 2] - vertices[a + 2];
    const u = vertices[c] - vertices[a], v = vertices[c + 1] - vertices[a + 1], w = vertices[c + 2] - vertices[a + 2];
    const nx = y*w - z*v, ny = z*u - x*w, nz = x*v - y*u;
    const length = Math.hypot(nx, ny, nz);
    if (!length) continue;
    const normal: [number, number, number] = [nx / length, ny / length, nz / length];
    for (const [p, q] of [[a,b], [b,c], [c,a]]) {
      const key = Math.min(p, q) * stride + Math.max(p, q);
      const last = edges.get(key);
      if (last && Math.abs(last[0]*nx + last[1]*ny + last[2]*nz) > .99999 * length) edges.delete(key);
      else edges.set(key, normal);
    }
  }
  const result = new Float32Array(edges.size * 6);
  let i = 0;
  for (const key of edges.keys()) {
    const a = Math.floor(key / stride), b = key % stride;
    result.set(vertices.subarray(a, a + 3), i);
    result.set(vertices.subarray(b, b + 3), i + 3);
    i += 6;
  }
  return result;
}

export function wireEdges({ type, mesh, size: [x, y, z] }: CollisionShape): Float32Array {
  if (mesh) return hullEdges(mesh);
  const edges: number[] = [];
  const ring = (point: (angle: number) => number[]) => {
    for (let i = 0; i < STEPS; i++) edges.push(...point(angles[i]), ...point(angles[(i + 1) % STEPS]));
  };
  if (type === ArenaGeomType.Box || type === ArenaGeomType.Plane) {
    const w = x || 15, d = y || 8, h = type === ArenaGeomType.Box ? z : 0;
    for (const s of [-1, 1]) for (const t of [-1, 1]) {
      edges.push(-w, s*d, t*h, w, s*d, t*h, s*w, -d, t*h, s*w, d, t*h);
      if (h) edges.push(s*w, t*d, -h, s*w, t*d, h);
    }
  } else if (type === ArenaGeomType.Capsule || type === ArenaGeomType.Cylinder) {
    for (const sign of [-1, 1]) ring(a => [Math.cos(a)*x, Math.sin(a)*x, sign*y]);
    for (let i = 0; i < STEPS; i += 4) {
      const dx = x * Math.cos(angles[i]), dy = x * Math.sin(angles[i]);
      edges.push(dx, dy, -y, dx, dy, y);
      if (type === ArenaGeomType.Capsule) {
        for (const s of [-1, 1]) for (let j = 0; j < STEPS / 4; j++) {
          for (const a of [angles[j], angles[j + 1]]) edges.push(dx*Math.cos(a), dy*Math.cos(a), s*(y+x*Math.sin(a)));
        }
      }
    }
  } else if (type === ArenaGeomType.Sphere || type === ArenaGeomType.Ellipsoid) {
    ring(a => [x*Math.cos(a), (y || x)*Math.sin(a), 0]);
    ring(a => [x*Math.cos(a), 0, (z || x)*Math.sin(a)]);
    ring(a => [0, (y || x)*Math.cos(a), (z || x)*Math.sin(a)]);
  }
  return Float32Array.from(edges);
}

export function contactPolygon(target: CombatTarget, plate: ArmorPlateDef) {
  const { center, right, up } = predictArmorPlateFrame(target, plate, 0);
  const w = plate.widthM / 2, h = plate.heightM / 2;
  const c = plate.chamferM ?? 0, bottom = (plate.coveredHeightM ?? 0) - h;
  const rim = [[-w+c,-h], [w-c,-h], [w,-h+c], [w,h-c], [w-c,h], [-w+c,h], [-w,h-c], [-w,-h+c]];
  const outline: number[][] = [];
  if (target.kind === 'power-rune-blade') {
    for (const a of angles) outline.push([w*Math.cos(a), h*Math.sin(a)]);
  } else {
    for (let i = 0; i < rim.length; i++) {
      const [x, y] = rim[i], [u, v] = rim[(i + 1) % rim.length];
      if (y >= bottom) outline.push([x,y]);
      if ((y >= bottom) !== (v >= bottom)) outline.push([x + (bottom-y)*(u-x)/(v-y), bottom]);
    }
  }
  return outline.map(([x,y]) => addVec3(center, addVec3(scaleVec3(right, x), scaleVec3(up, y))));
}

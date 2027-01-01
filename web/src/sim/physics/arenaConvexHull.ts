import { addDeduplicatedPlane } from './arenaGeometry';

type Vec3 = [number, number, number];

interface HullFace {
  a: number;
  b: number;
  c: number;
  nx: number;
  ny: number;
  nz: number;
  d: number;
  outside: number[];
  alive: boolean;
}

/**
 * Deterministic 3D QuickHull returning deduplicated outward unit half-space planes
 * `[nx, ny, nz, d]` where interior satisfies `n · p <= d`.
 */
export function computeConvexHullPlanes(rawVerts: ArrayLike<number>): Float32Array {
  const nRaw = Math.floor(rawVerts.length / 3);
  if (nRaw < 4) return new Float32Array(0);

  // Deduplicate near-identical points
  const pts: Vec3[] = [];
  for (let i = 0; i < nRaw; i++) {
    const x = rawVerts[i * 3];
    const y = rawVerts[i * 3 + 1];
    const z = rawVerts[i * 3 + 2];
    let dup = false;
    for (let j = 0; j < pts.length; j++) {
      const dx = pts[j][0] - x;
      const dy = pts[j][1] - y;
      const dz = pts[j][2] - z;
      if (dx * dx + dy * dy + dz * dz < 1e-12) {
        dup = true;
        break;
      }
    }
    if (!dup) pts.push([x, y, z]);
  }
  const n = pts.length;
  if (n < 4) return new Float32Array(0);

  // Compute spatial scale & extreme axis candidates
  let minXi = 0; let maxXi = 0; let minYi = 0; let maxYi = 0; let minZi = 0; let maxZi = 0;
  for (let i = 1; i < n; i++) {
    if (pts[i][0] < pts[minXi][0]) minXi = i;
    if (pts[i][0] > pts[maxXi][0]) maxXi = i;
    if (pts[i][1] < pts[minYi][1]) minYi = i;
    if (pts[i][1] > pts[maxYi][1]) maxYi = i;
    if (pts[i][2] < pts[minZi][2]) minZi = i;
    if (pts[i][2] > pts[maxZi][2]) maxZi = i;
  }
  const scale = Math.max(
    pts[maxXi][0] - pts[minXi][0],
    pts[maxYi][1] - pts[minYi][1],
    pts[maxZi][2] - pts[minZi][2],
    1e-3,
  );
  const eps = Math.max(1e-7, scale * 1e-6);

  // Step 1: farthest pair among the 6 axis extremes
  const extremes = [minXi, maxXi, minYi, maxYi, minZi, maxZi];
  let i0 = extremes[0];
  let i1 = extremes[1];
  let maxDistSq = -1;
  for (let a = 0; a < extremes.length; a++) {
    for (let b = a + 1; b < extremes.length; b++) {
      const pa = pts[extremes[a]];
      const pb = pts[extremes[b]];
      const dSq =
        (pa[0] - pb[0]) * (pa[0] - pb[0]) +
        (pa[1] - pb[1]) * (pa[1] - pb[1]) +
        (pa[2] - pb[2]) * (pa[2] - pb[2]);
      if (dSq > maxDistSq) {
        maxDistSq = dSq;
        i0 = extremes[a];
        i1 = extremes[b];
      }
    }
  }
  if (maxDistSq < eps * eps) return new Float32Array(0);

  // Step 2: farthest point from line (i0, i1)
  const p0 = pts[i0];
  const p1 = pts[i1];
  const lx = p1[0] - p0[0];
  const ly = p1[1] - p0[1];
  const lz = p1[2] - p0[2];
  let i2 = -1;
  let maxCrossSq = -1;
  for (let i = 0; i < n; i++) {
    if (i === i0 || i === i1) continue;
    const vx = pts[i][0] - p0[0];
    const vy = pts[i][1] - p0[1];
    const vz = pts[i][2] - p0[2];
    const cx = ly * vz - lz * vy;
    const cy = lz * vx - lx * vz;
    const cz = lx * vy - ly * vx;
    const cSq = cx * cx + cy * cy + cz * cz;
    if (cSq > maxCrossSq) {
      maxCrossSq = cSq;
      i2 = i;
    }
  }
  if (i2 < 0 || maxCrossSq < (eps * scale) * (eps * scale)) return new Float32Array(0);

  // Step 3: farthest point from plane (i0, i1, i2)
  const p2 = pts[i2];
  let fnx = ly * (p2[2] - p0[2]) - lz * (p2[1] - p0[1]);
  let fny = lz * (p2[0] - p0[0]) - lx * (p2[2] - p0[2]);
  let fnz = lx * (p2[1] - p0[1]) - ly * (p2[0] - p0[0]);
  const fnLen = Math.hypot(fnx, fny, fnz);
  fnx /= fnLen; fny /= fnLen; fnz /= fnLen;
  const fd = fnx * p0[0] + fny * p0[1] + fnz * p0[2];

  let i3 = -1;
  let maxPlaneDist = -1;
  for (let i = 0; i < n; i++) {
    if (i === i0 || i === i1 || i === i2) continue;
    const dist = Math.abs(fnx * pts[i][0] + fny * pts[i][1] + fnz * pts[i][2] - fd);
    if (dist > maxPlaneDist) {
      maxPlaneDist = dist;
      i3 = i;
    }
  }
  if (i3 < 0 || maxPlaneDist < eps) return new Float32Array(0);

  const p3 = pts[i3];
  const cx = 0.25 * (p0[0] + p1[0] + p2[0] + p3[0]);
  const cy = 0.25 * (p0[1] + p1[1] + p2[1] + p3[1]);
  const cz = 0.25 * (p0[2] + p1[2] + p2[2] + p3[2]);

  const makeFace = (a: number, b: number, c: number): HullFace | null => {
    const pa = pts[a];
    const pb = pts[b];
    const pc = pts[c];
    const e1x = pb[0] - pa[0]; const e1y = pb[1] - pa[1]; const e1z = pb[2] - pa[2];
    const e2x = pc[0] - pa[0]; const e2y = pc[1] - pa[1]; const e2z = pc[2] - pa[2];
    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-14) return null;
    nx /= len; ny /= len; nz /= len;
    if (nx * (pa[0] - cx) + ny * (pa[1] - cy) + nz * (pa[2] - cz) < 0) {
      const tmp = b; b = c; c = tmp;
      nx = -nx; ny = -ny; nz = -nz;
    }
    const d = nx * pa[0] + ny * pa[1] + nz * pa[2];
    return { a, b, c, nx, ny, nz, d, outside: [], alive: true };
  };

  const faces: HullFace[] = [];
  for (const [a, b, c] of [
    [i0, i1, i2],
    [i0, i2, i3],
    [i0, i3, i1],
    [i1, i3, i2],
  ] as const) {
    const f = makeFace(a, b, c);
    if (f) faces.push(f);
  }

  const assignPointsToFaces = (pointIndices: number[], candidateFaces: HullFace[]) => {
    for (let k = 0; k < pointIndices.length; k++) {
      const pi = pointIndices[k];
      const p = pts[pi];
      let bestFace: HullFace | null = null;
      let bestDist = eps;
      for (let j = 0; j < candidateFaces.length; j++) {
        const f = candidateFaces[j];
        if (!f.alive) continue;
        const dist = f.nx * p[0] + f.ny * p[1] + f.nz * p[2] - f.d;
        if (dist > bestDist) {
          bestDist = dist;
          bestFace = f;
        }
      }
      if (bestFace) bestFace.outside.push(pi);
    }
  };

  const initialRemaining: number[] = [];
  for (let i = 0; i < n; i++) {
    if (i !== i0 && i !== i1 && i !== i2 && i !== i3) initialRemaining.push(i);
  }
  assignPointsToFaces(initialRemaining, faces);

  const maxIterations = Math.max(256, n * 4);
  for (let iter = 0; iter < maxIterations; iter++) {
    // Pick face with a remaining outside point
    let seedFace: HullFace | null = null;
    for (let j = 0; j < faces.length; j++) {
      if (faces[j].alive && faces[j].outside.length > 0) {
        seedFace = faces[j];
        break;
      }
    }
    if (!seedFace) break;

    // Pick farthest outside point on seedFace
    let apexIdx = seedFace.outside[0];
    let apexDist = -1;
    for (let k = 0; k < seedFace.outside.length; k++) {
      const pi = seedFace.outside[k];
      const p = pts[pi];
      const d = seedFace.nx * p[0] + seedFace.ny * p[1] + seedFace.nz * p[2] - seedFace.d;
      if (d > apexDist) {
        apexDist = d;
        apexIdx = pi;
      }
    }

    const apex = pts[apexIdx];
    const visible: HullFace[] = [];
    const visibleEdges = new Set<number>();
    const orphaned: number[] = [];

    for (let j = 0; j < faces.length; j++) {
      const f = faces[j];
      if (!f.alive) continue;
      const dist = f.nx * apex[0] + f.ny * apex[1] + f.nz * apex[2] - f.d;
      if (dist > eps * 0.5) {
        visible.push(f);
        visibleEdges.add(f.a * n + f.b);
        visibleEdges.add(f.b * n + f.c);
        visibleEdges.add(f.c * n + f.a);
      }
    }
    if (visible.length === 0) {
      seedFace.outside.length = 0;
      continue;
    }

    const horizon: Array<[number, number]> = [];
    for (let j = 0; j < visible.length; j++) {
      const f = visible[j];
      f.alive = false;
      for (let k = 0; k < f.outside.length; k++) {
        if (f.outside[k] !== apexIdx) orphaned.push(f.outside[k]);
      }
      f.outside.length = 0;
      if (!visibleEdges.has(f.b * n + f.a)) horizon.push([f.a, f.b]);
      if (!visibleEdges.has(f.c * n + f.b)) horizon.push([f.b, f.c]);
      if (!visibleEdges.has(f.a * n + f.c)) horizon.push([f.c, f.a]);
    }

    const newFaces: HullFace[] = [];
    for (let j = 0; j < horizon.length; j++) {
      const [u, v] = horizon[j];
      const nf = makeFace(u, v, apexIdx);
      if (nf) {
        faces.push(nf);
        newFaces.push(nf);
      }
    }

    assignPointsToFaces(orphaned, newFaces);
  }

  // Extract deduplicated outward half-space planes, tightening each plane's d to max vertex support
  const packedPlanes: number[] = [];
  for (let j = 0; j < faces.length; j++) {
    const f = faces[j];
    if (!f.alive) continue;
    let maxSupport = f.d;
    for (let i = 0; i < n; i++) {
      const proj = f.nx * pts[i][0] + f.ny * pts[i][1] + f.nz * pts[i][2];
      if (proj > maxSupport) maxSupport = proj;
    }
    addDeduplicatedPlane(packedPlanes, f.nx, f.ny, f.nz, maxSupport);
  }

  return new Float32Array(packedPlanes);
}

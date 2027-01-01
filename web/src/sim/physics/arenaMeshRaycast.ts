import { INSIDE_EXIT_MIN_M, type RawPrimHit, type SerializedArenaMesh } from './arenaGeometry';

export function intersectLocalConvexPlanes(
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

export function intersectLocalTriangleMesh(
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

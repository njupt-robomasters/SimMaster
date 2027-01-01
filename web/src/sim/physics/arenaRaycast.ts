import { ArenaGeomType, INSIDE_EXIT_MIN_M, type InternalGeom, type RawPrimHit } from './arenaGeometry';
import { intersectLocalConvexPlanes, intersectLocalTriangleMesh } from './arenaMeshRaycast';

export function intersectRayGeom(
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

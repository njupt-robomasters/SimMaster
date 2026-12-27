import {
  addDeduplicatedPlane,
  ArenaBallisticsCollider,
  ArenaGeomType,
  isBallisticGeomGroup,
  type SerializedArenaColliderSnapshot,
  type SerializedArenaGeom,
  type SerializedArenaMesh,
} from './ArenaBallisticsCollider';

type Mat3 = [number, number, number, number, number, number, number, number, number];
type Vec3 = [number, number, number];

interface RigidTransform {
  pos: Vec3;
  mat: Mat3;
}

const IDENTITY_MAT3: Mat3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];

/**
 * Pure-TypeScript MJCF XML Arena Collider Parser & Exact 3D Convex Hull Builder.
 * Parses `mujoco.xml` + optional `props.xml` (including nested `<body>` hierarchies,
 * `pos`, `quat`, `euler`, `zaxis`, `axisangle`, `xyaxes`, all MuJoCo geom types, and
 * inline `vertex="..."` convex meshes) so ballistics wall collision is active immediately
 * upon XML fetch and in headless/non-WASM environments.
 */
export function parseArenaColliderSnapshotFromXml(
  arenaId: string,
  arenaXml: string,
  propsXml?: string,
): SerializedArenaColliderSnapshot {
  const meshes: SerializedArenaMesh[] = [];
  const meshNameToIndex = new Map<string, number>();
  const geoms: SerializedArenaGeom[] = [];
  let nextGeomId = 0;

  const ingestDocument = (xml: string, isPropsDoc: boolean) => {
    if (!xml || !xml.trim()) return;
    const cleaned = xml.replace(/<!--[\s\S]*?-->/g, '');
    const compilerMatch = /<compiler\b([^>]*)\/?>/i.exec(cleaned);
    const compilerAttrs = compilerMatch ? parseAttributes(compilerMatch[1]) : {};
    const useDegrees = (compilerAttrs.angle ?? 'degree').toLowerCase() === 'degree';
    const eulerSeq = (compilerAttrs.eulerseq ?? 'xyz').toLowerCase();

    // 1. Parse all `<mesh>` entries in `<asset>`
    const meshTagRegex = /<mesh\b([^>]*)\/?>/gi;
    let m: RegExpExecArray | null;
    while ((m = meshTagRegex.exec(cleaned)) !== null) {
      const attrs = parseAttributes(m[1]);
      const name = attrs.name;
      if (!name || !attrs.vertex) continue;
      const rawVerts = parseNumberList(attrs.vertex);
      if (rawVerts.length < 9) continue;
      const scale = attrs.scale ? parseNumberList(attrs.scale) : null;
      if (scale && scale.length === 3) {
        for (let i = 0; i < rawVerts.length; i += 3) {
          rawVerts[i] *= scale[0];
          rawVerts[i + 1] *= scale[1];
          rawVerts[i + 2] *= scale[2];
        }
      }
      const built = buildSerializedMeshFromVertices(rawVerts, attrs.face ? parseNumberList(attrs.face) : null);
      if (built) {
        meshNameToIndex.set(name, meshes.length);
        meshes.push(built);
      }
    }

    // 2. Walk `<worldbody>` hierarchy tracking nested `<body>` transforms & slide joints
    const worldMatch = /<worldbody\b[^>]*>([\s\S]*?)<\/worldbody>/i.exec(cleaned);
    if (!worldMatch) return;
    const worldInner = worldMatch[1];

    interface BodyFrame {
      worldTransform: RigidTransform;
      isDynamic: boolean;
    }

    const bodyStack: BodyFrame[] = [
      { worldTransform: { pos: [0, 0, 0], mat: [...IDENTITY_MAT3] as Mat3 }, isDynamic: false },
    ];

    const tokenRegex = /<(\/?)(body|geom|joint)\b([^>]*?)(\/?)>/gi;
    let tok: RegExpExecArray | null;
    while ((tok = tokenRegex.exec(worldInner)) !== null) {
      const isClose = tok[1] === '/';
      const tag = tok[2].toLowerCase();
      const attrStr = tok[3];
      const selfClosing = tok[4] === '/';

      if (tag === 'body') {
        if (isClose) {
          if (bodyStack.length > 1) bodyStack.pop();
          continue;
        }
        const attrs = parseAttributes(attrStr);
        const parent = bodyStack[bodyStack.length - 1];
        const localTf = parseLocalTransform(attrs, useDegrees, eulerSeq);
        const worldTf = composeTransform(parent.worldTransform, localTf);
        if (!selfClosing) {
          bodyStack.push({ worldTransform: worldTf, isDynamic: parent.isDynamic });
        }
        continue;
      }

      if (tag === 'joint' && !isClose) {
        const frame = bodyStack[bodyStack.length - 1];
        if (bodyStack.length > 1) {
          frame.isDynamic = true;
          const attrs = parseAttributes(attrStr);
          // Match `classifyPropJoint` + `restorePropJoints`: station doors start closed at `rangeLow`.
          if (
            isPropsDoc &&
            (attrs.name === 'station_red_door' || attrs.name === 'station_blue_door') &&
            (attrs.type ?? 'hinge') === 'slide' &&
            attrs.axis &&
            attrs.range
          ) {
            const axis = parseNumberList(attrs.axis);
            const range = parseNumberList(attrs.range);
            if (axis.length === 3 && range.length === 2) {
              const aLen = Math.hypot(axis[0], axis[1], axis[2]);
              if (aLen > 1e-8) {
                const offset = range[0];
                const dx = (axis[0] / aLen) * offset;
                const dy = (axis[1] / aLen) * offset;
                const dz = (axis[2] / aLen) * offset;
                const m = frame.worldTransform.mat;
                frame.worldTransform = {
                  pos: [
                    frame.worldTransform.pos[0] + m[0] * dx + m[1] * dy + m[2] * dz,
                    frame.worldTransform.pos[1] + m[3] * dx + m[4] * dy + m[5] * dz,
                    frame.worldTransform.pos[2] + m[6] * dx + m[7] * dy + m[8] * dz,
                  ],
                  mat: frame.worldTransform.mat,
                };
              }
            }
          }
        }
        continue;
      }

      if (tag === 'geom' && !isClose) {
        const attrs = parseAttributes(attrStr);
        const group = attrs.group !== undefined ? Number.parseInt(attrs.group, 10) : 0;
        if (!isBallisticGeomGroup(group)) continue;

        const geomType = parseGeomType(attrs.type ?? (attrs.mesh ? 'mesh' : 'sphere'));
        if (geomType === null) continue;

        let meshIndex = -1;
        if (geomType === ArenaGeomType.Mesh) {
          const mName = attrs.mesh;
          if (!mName) continue;
          const idx = meshNameToIndex.get(mName);
          if (idx === undefined) continue;
          meshIndex = idx;
        }

        const frame = bodyStack[bodyStack.length - 1];
        const localTf = parseLocalTransform(attrs, useDegrees, eulerSeq);
        const worldTf = composeTransform(frame.worldTransform, localTf);
        const sizeNums = attrs.size ? parseNumberList(attrs.size) : [];
        const size: Vec3 = [sizeNums[0] ?? 0, sizeNums[1] ?? 0, sizeNums[2] ?? 0];

        geoms.push({
          geomId: nextGeomId++,
          name: attrs.name ?? `geom_${nextGeomId}`,
          type: geomType,
          group,
          isDynamicProp: isPropsDoc && frame.isDynamic,
          pos: worldTf.pos,
          mat: worldTf.mat,
          size,
          meshIndex,
        });
      }
    }
  };

  ingestDocument(arenaXml, false);
  if (propsXml) ingestDocument(propsXml, true);

  return { arenaId, geoms, meshes };
}

export function buildArenaColliderFromXml(
  arenaId: string,
  arenaXml: string,
  propsXml?: string,
): ArenaBallisticsCollider {
  const snapshot = parseArenaColliderSnapshotFromXml(arenaId, arenaXml, propsXml);
  return ArenaBallisticsCollider.fromSnapshot(snapshot);
}

function parseGeomType(raw: string): ArenaGeomType | null {
  switch (raw.toLowerCase()) {
    case 'plane': return ArenaGeomType.Plane;
    case 'sphere': return ArenaGeomType.Sphere;
    case 'capsule': return ArenaGeomType.Capsule;
    case 'ellipsoid': return ArenaGeomType.Ellipsoid;
    case 'cylinder': return ArenaGeomType.Cylinder;
    case 'box': return ArenaGeomType.Box;
    case 'mesh': return ArenaGeomType.Mesh;
    default: return null;
  }
}

function parseAttributes(attrStr: string): Record<string, string> {
  const out: Record<string, string> = {};
  const regex = /([a-zA-Z_][\w:-]*)\s*=\s*"([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(attrStr)) !== null) {
    out[m[1]] = m[2];
  }
  return out;
}

function parseNumberList(raw: string): number[] {
  const parts = raw.trim().split(/\s+/);
  const nums: number[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (!parts[i]) continue;
    const v = Number(parts[i]);
    if (Number.isFinite(v)) nums.push(v);
  }
  return nums;
}

function parseLocalTransform(
  attrs: Record<string, string>,
  useDegrees: boolean,
  eulerSeq: string,
): RigidTransform {
  const posNums = attrs.pos ? parseNumberList(attrs.pos) : [];
  const pos: Vec3 = [posNums[0] ?? 0, posNums[1] ?? 0, posNums[2] ?? 0];
  let mat: Mat3 = [...IDENTITY_MAT3] as Mat3;

  if (attrs.quat) {
    const q = parseNumberList(attrs.quat);
    if (q.length === 4) mat = mat3FromQuatWxyz(q[0], q[1], q[2], q[3]);
  } else if (attrs.euler) {
    const e = parseNumberList(attrs.euler);
    if (e.length === 3) {
      const scale = useDegrees ? Math.PI / 180 : 1;
      mat = mat3FromEuler(e[0] * scale, e[1] * scale, e[2] * scale, eulerSeq);
    }
  } else if (attrs.zaxis) {
    const z = parseNumberList(attrs.zaxis);
    if (z.length === 3) mat = mat3FromZAxis(z[0], z[1], z[2]);
  } else if (attrs.axisangle) {
    const aa = parseNumberList(attrs.axisangle);
    if (aa.length === 4) {
      const scale = useDegrees ? Math.PI / 180 : 1;
      mat = mat3FromAxisAngle(aa[0], aa[1], aa[2], aa[3] * scale);
    }
  } else if (attrs.xyaxes) {
    const xy = parseNumberList(attrs.xyaxes);
    if (xy.length === 6) mat = mat3FromXYAxes(xy);
  }

  return { pos, mat };
}

function composeTransform(parent: RigidTransform, local: RigidTransform): RigidTransform {
  const pm = parent.mat;
  const lm = local.mat;
  const px = parent.pos[0] + pm[0] * local.pos[0] + pm[1] * local.pos[1] + pm[2] * local.pos[2];
  const py = parent.pos[1] + pm[3] * local.pos[0] + pm[4] * local.pos[1] + pm[5] * local.pos[2];
  const pz = parent.pos[2] + pm[6] * local.pos[0] + pm[7] * local.pos[1] + pm[8] * local.pos[2];
  return {
    pos: [px, py, pz],
    mat: mulMat3(pm, lm),
  };
}

function mulMat3(a: Mat3, b: Mat3): Mat3 {
  return [
    a[0] * b[0] + a[1] * b[3] + a[2] * b[6],
    a[0] * b[1] + a[1] * b[4] + a[2] * b[7],
    a[0] * b[2] + a[1] * b[5] + a[2] * b[8],
    a[3] * b[0] + a[4] * b[3] + a[5] * b[6],
    a[3] * b[1] + a[4] * b[4] + a[5] * b[7],
    a[3] * b[2] + a[4] * b[5] + a[5] * b[8],
    a[6] * b[0] + a[7] * b[3] + a[8] * b[6],
    a[6] * b[1] + a[7] * b[4] + a[8] * b[7],
    a[6] * b[2] + a[7] * b[5] + a[8] * b[8],
  ];
}

function mat3FromQuatWxyz(w: number, x: number, y: number, z: number): Mat3 {
  const n = Math.hypot(w, x, y, z);
  if (n < 1e-12) return [...IDENTITY_MAT3] as Mat3;
  const iw = w / n; const ix = x / n; const iy = y / n; const iz = z / n;
  const xx = ix * ix; const yy = iy * iy; const zz = iz * iz;
  const xy = ix * iy; const xz = ix * iz; const yz = iy * iz;
  const wx = iw * ix; const wy = iw * iy; const wz = iw * iz;
  return [
    1 - 2 * (yy + zz), 2 * (xy - wz),     2 * (xz + wy),
    2 * (xy + wz),     1 - 2 * (xx + zz), 2 * (yz - wx),
    2 * (xz - wy),     2 * (yz + wx),     1 - 2 * (xx + yy),
  ];
}

function mat3FromAxisAngle(ax: number, ay: number, az: number, angleRad: number): Mat3 {
  const len = Math.hypot(ax, ay, az);
  if (len < 1e-12) return [...IDENTITY_MAT3] as Mat3;
  const half = angleRad * 0.5;
  const s = Math.sin(half) / len;
  return mat3FromQuatWxyz(Math.cos(half), ax * s, ay * s, az * s);
}

function mat3FromEuler(a0: number, a1: number, a2: number, seq: string): Mat3 {
  const angles = [a0, a1, a2];
  let m: Mat3 = [...IDENTITY_MAT3] as Mat3;
  const cleanSeq = seq.length === 3 ? seq : 'xyz';
  for (let i = 0; i < 3; i++) {
    const ch = cleanSeq[i];
    const c = Math.cos(angles[i]);
    const s = Math.sin(angles[i]);
    let r: Mat3;
    if (ch === 'x') {
      r = [1, 0, 0, 0, c, -s, 0, s, c];
    } else if (ch === 'y') {
      r = [c, 0, s, 0, 1, 0, -s, 0, c];
    } else {
      r = [c, -s, 0, s, c, 0, 0, 0, 1];
    }
    // MuJoCo lowercase eulerseq="xyz" is intrinsic R = Rx * Ry * Rz
    m = mulMat3(m, r);
  }
  return m;
}

function mat3FromZAxis(zx: number, zy: number, zz: number): Mat3 {
  const len = Math.hypot(zx, zy, zz);
  if (len < 1e-12) return [...IDENTITY_MAT3] as Mat3;
  const ux = zx / len;
  const uy = zy / len;
  const uz = zz / len;
  // Minimal-angle rotation mapping (0, 0, 1) -> (ux, uy, uz)
  if (uz > 0.999999) return [...IDENTITY_MAT3] as Mat3;
  if (uz < -0.999999) return [1, 0, 0, 0, -1, 0, 0, 0, -1];
  const ax = -uy;
  const ay = ux;
  const angle = Math.acos(Math.max(-1, Math.min(1, uz)));
  return mat3FromAxisAngle(ax, ay, 0, angle);
}

function mat3FromXYAxes(xy: number[]): Mat3 {
  const xLen = Math.hypot(xy[0], xy[1], xy[2]);
  if (xLen < 1e-12) return [...IDENTITY_MAT3] as Mat3;
  const x0 = xy[0] / xLen; const x1 = xy[1] / xLen; const x2 = xy[2] / xLen;
  // Orthogonalize Y against X
  const dot = x0 * xy[3] + x1 * xy[4] + x2 * xy[5];
  let y0 = xy[3] - dot * x0;
  let y1 = xy[4] - dot * x1;
  let y2 = xy[5] - dot * x2;
  const yLen = Math.hypot(y0, y1, y2);
  if (yLen < 1e-12) return [...IDENTITY_MAT3] as Mat3;
  y0 /= yLen; y1 /= yLen; y2 /= yLen;
  const z0 = x1 * y2 - x2 * y1;
  const z1 = x2 * y0 - x0 * y2;
  const z2 = x0 * y1 - x1 * y0;
  return [x0, y0, z0, x1, y1, z1, x2, y2, z2];
}

function buildSerializedMeshFromVertices(
  rawVerts: number[],
  rawFaces: number[] | null,
): SerializedArenaMesh | null {
  const vertCount = Math.floor(rawVerts.length / 3);
  if (vertCount < 3) return null;

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;

  for (let i = 0; i < vertCount; i++) {
    const x = rawVerts[i * 3];
    const y = rawVerts[i * 3 + 1];
    const z = rawVerts[i * 3 + 2];
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
  }

  const localAabb: [number, number, number, number, number, number] = [
    minX, minY, minZ, maxX, maxY, maxZ,
  ];

  // If explicit faces are provided, use exact triangle mesh (or convex planes if convex)
  if (rawFaces && rawFaces.length >= 3) {
    const vertices = new Float32Array(vertCount * 3);
    for (let i = 0; i < vertCount * 3; i++) vertices[i] = rawVerts[i];
    const indices = new Uint32Array(rawFaces.length);
    for (let i = 0; i < rawFaces.length; i++) indices[i] = rawFaces[i];
    return { planes: new Float32Array(0), localAabb, vertices, indices };
  }

  // Otherwise build exact 3D convex hull outward half-space planes (matches MuJoCo Qhull)
  const planes = computeConvexHullPlanes(rawVerts);
  if (planes.length < 16) return null;
  return { planes, localAabb };
}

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

import { ArenaBallisticsCollider } from './ArenaBallisticsCollider';
import { computeConvexHullPlanes } from './arenaConvexHull';
import {
  ArenaGeomType,
  isBallisticGeomGroup,
  type SerializedArenaColliderSnapshot,
  type SerializedArenaGeom,
  type SerializedArenaMesh,
} from './arenaGeometry';

export { computeConvexHullPlanes };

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

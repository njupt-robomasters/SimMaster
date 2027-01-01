import type { MainModule, MjData, MjModel } from 'mujoco-js';
import type { Vec3Tuple } from '@/contracts';
import type { RobotModelBindings } from './mujocoWorkerTypes';
import {
  addDeduplicatedPlane,
  ArenaGeomType,
  isBallisticGeomGroup,
  type SerializedArenaColliderSnapshot,
  type SerializedArenaGeom,
  type SerializedArenaMesh,
} from './arenaGeometry';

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

/** Exclude the local robot and all remote proxies before classifying moving prop bodies. */
export function extractBoundArenaCollider(
  mj: MainModule,
  model: MjModel,
  data: MjData,
  arenaId: string,
  bindings: RobotModelBindings,
) {
  const nonArenaBodyIds = new Set<number>(bindings.ownedBodyIds);
  for (const rBid of bindings.remoteProxyBodyIds) {
    nonArenaBodyIds.add(rBid);
  }
  const propJointBodyIds = new Set<number>();
  for (let j = 0; j < model.njnt; j++) {
    const jBody = model.jnt_bodyid[j];
    if (!nonArenaBodyIds.has(jBody)) {
      propJointBodyIds.add(jBody);
    }
  }
  return extractArenaColliderFromMujoco(mj, model, data, arenaId, nonArenaBodyIds, propJointBodyIds);
}

export function castProjectileRay(
  mj: MainModule,
  model: MjModel,
  data: MjData,
  bindings: RobotModelBindings,
  origin: Vec3Tuple,
  direction: Vec3Tuple,
): { hit: boolean; distance: number; geomId: number } {
  const len = Math.hypot(direction.x, direction.y, direction.z);
  if (len < 1e-8) return { hit: false, distance: -1, geomId: -1 };
  const dx = direction.x / len;
  const dy = direction.y / len;
  const dz = direction.z / len;
  const geomIdOut = new Int32Array(1);
  const geomGroup = [1, 1, 0, 1, 1, 0];
  let ox = origin.x;
  let oy = origin.y;
  let oz = origin.z;
  let totalDist = 0;

  for (let attempt = 0; attempt < 8; attempt++) {
    geomIdOut[0] = -1;
    const dist = mj.mj_ray(
      model,
      data,
      [ox, oy, oz],
      [dx, dy, dz],
      geomGroup,
      1,
      bindings.baseBodyId,
      geomIdOut,
    );
    if (!Number.isFinite(dist) || dist < 0) {
      return { hit: false, distance: -1, geomId: -1 };
    }
    totalDist += dist;
    const gid = geomIdOut[0];
    if (gid >= 0 && bindings.ownedBodyIds.has(model.geom_bodyid[gid])) {
      totalDist += 0.002;
      ox = origin.x + dx * totalDist;
      oy = origin.y + dy * totalDist;
      oz = origin.z + dz * totalDist;
      continue;
    }
    return { hit: true, distance: totalDist, geomId: gid };
  }
  return { hit: false, distance: -1, geomId: -1 };
}

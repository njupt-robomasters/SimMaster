import type { MainModule, MjData, MjModel } from 'mujoco-js';
import type { RenderPropState, RenderRobotState } from '@/contracts';
import { ArenaGeomType } from './arenaGeometry';
import type { RobotModelBindings } from './mujocoWorkerTypes';
import { restorePropJoints, updatePropTargets } from './mujocoPropJoints';
import { packDynamicPropTransforms } from './mujocoArenaSnapshot';

export interface CollisionDebugRequest {
  type: 'collision-debug';
  sceneId: number;
  requestId: number;
  includeGeometry: boolean;
  pose?: Pick<RenderRobotState, 'position' | 'orientation' | 'joints'>;
  props?: RenderPropState;
}

export interface CollisionShape {
  type: ArenaGeomType;
  size: number[];
  layer: 'arena' | 'ballistic' | 'robot';
  mesh?: { vertices: Float32Array; faces: Int32Array };
}

export interface CollisionDebugFrame {
  type: 'collision-debug';
  sceneId: number;
  requestId: number;
  shapes?: CollisionShape[];
  transforms: Float32Array;
}

function meshShape(model: MjModel, id: number) {
  const start = 3 * model.mesh_vertadr[id];
  const vertices = model.mesh_vert.slice(start, start + 3 * model.mesh_vertnum[id]);
  const graph = model.mesh_graphadr[id];
  // MuJoCo's convex graph stores the global vertex triplets after the vertex
  // addresses, global IDs and edge adjacency (3 entries/face plus -1 per vertex).
  if (graph >= 0) {
    const hull = model.mesh_graph;
    const vertexCount = hull[graph];
    const count = 3 * hull[graph + 1];
    const faces = graph + 2 + 3 * vertexCount + count;
    return { vertices, faces: hull.slice(faces, faces + count) };
  }
  const faces = 3 * model.mesh_faceadr[id];
  return { vertices, faces: model.mesh_face.slice(faces, faces + 3 * model.mesh_facenum[id]) };
}

/** Read-only probe of the exact compiled model. No diagnostic buffers survive in the worker. */
export function sampleCollisionDebug(
  mj: MainModule, model: MjModel, data: MjData, probe: MjData,
  bindings: RobotModelBindings, request: CollisionDebugRequest,
): CollisionDebugFrame {
  const { pose, props, requestId, sceneId } = request;
  const position = probe.qpos;
  position.set(data.qpos);
  probe.mocap_pos.set(data.mocap_pos);
  probe.mocap_quat.set(data.mocap_quat);
  if (pose) {
    const p = pose.position, q = pose.orientation;
    position.set([p.x, p.y, p.z, q.w, q.x, q.y, q.z], bindings.rootQposAdr);
    for (const j of bindings.jointMappings) position[j.qposAdr] = pose.joints[j.name] ?? position[j.qposAdr];
  }
  if (props) {
    const joints = bindings.propJoints.map(joint => ({ ...joint }));
    updatePropTargets(joints, props);
    restorePropJoints(joints, position, probe.qvel);
  }
  mj.mj_fwdPosition(model, probe);
  const shapes = request.includeGeometry ? [] as CollisionShape[] : undefined;
  const ids: number[] = [];
  const { geom_bodyid, geom_group, geom_type, geom_contype, geom_conaffinity, geom_size, geom_dataid } = model;
  for (let id = 0; id < model.ngeom; id++) {
    const body = geom_bodyid[id];
    const robot = bindings.ownedBodyIds.has(body);
    const ballistic = !robot && geom_group[id] === 4;
    if (bindings.remoteProxyBodyIds.has(body) || (!ballistic && !geom_contype[id] && !geom_conaffinity[id])) continue;
    ids.push(id);
    if (!shapes) continue;
    const type = geom_type[id];
    shapes.push({
      type, size: Array.from(geom_size.subarray(id * 3, id * 3 + 3)),
      layer: robot ? 'robot' : ballistic ? 'ballistic' : 'arena',
      mesh: type === ArenaGeomType.Mesh ? meshShape(model, geom_dataid[id]) : undefined,
    });
  }
  return { type: 'collision-debug', sceneId, requestId, shapes, transforms: packDynamicPropTransforms(probe, ids) };
}

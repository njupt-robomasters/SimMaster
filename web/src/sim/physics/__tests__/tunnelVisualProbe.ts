import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MeshoptDecoder } from 'meshoptimizer';
import type { MainModule, MjData, MjModel } from 'mujoco-js';
import { Box3, DoubleSide, Matrix4, Mesh, MeshBasicMaterial, type Object3D, Vector3 } from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { MujocoDirectEngine } from '../MujocoDirectCore';
import { MJ_OBJ_BODY, type RobotModelBindings } from '../mujocoWorkerTypes';

export async function loadGeometry(file: string) {
  const data = readFileSync(fileURLToPath(new URL('../../../../../assets/' + file, import.meta.url)));
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  loader.register(() => ({
    name: 'collision-check',
    loadMaterial: async () => new MeshBasicMaterial({ side: DoubleSide }),
  }));
  const { scene } = await loader.parseAsync(Uint8Array.from(data).buffer, '');
  scene.updateMatrixWorld(true);
  return scene;
}

export function disposeGeometry(scene: Object3D) {
  scene.traverse((mesh) => {
    if (!(mesh instanceof Mesh)) return;
    mesh.geometry.dispose();
    for (const material of [mesh.material].flat()) material.dispose();
  });
}

type Physics = { mujoco: MainModule; model: MjModel; data: MjData; bindings: RobotModelBindings };
export function physics(engine: MujocoDirectEngine) {
  return engine as unknown as Physics;
}

const visualLinks = [
  'base_link', 'pitch1_link', 'pitch2_link', 'uwb_link', 'yaw1_link', 'yaw2_link',
  'wheel_fl', 'wheel_fr', 'wheel_rl', 'wheel_rr',
];
let vertexData: Awaited<ReturnType<typeof loadLinkVertices>> | undefined;

/** Decode the actual display mesh. Quantization offsets may live on a child
 * mesh or directly on the link, so subtract the original MuJoCo body origin. */
async function loadLinkVertices({ mujoco, model }: Physics) {
  const scene = await loadGeometry('robots/tunnel_sentry/model/robot.glb');
  const result = visualLinks.map((name) => {
    const node = scene.getObjectByName(name)!;
    const body = mujoco.mj_name2id(model, MJ_OBJ_BODY, name);
    const points: number[] = [];
    const box = new Box3();
    // The free base uses its own world pose, not the spawn transform twice.
    const origin = name === 'base_link' ? [0, 0, 0] : model.body_pos.slice(3 * body, 3 * body + 3);
    node.traverse((child) => {
      if (!(child instanceof Mesh)) return;
      for (let parent: Object3D | null = child; parent && parent !== node; parent = parent.parent) {
        if (visualLinks.includes(parent.name) || parent.name.startsWith('susp_')) return;
      }
      const matrix = node.parent!.matrixWorld.clone().invert().multiply(child.matrixWorld);
      const attribute = child.geometry.getAttribute('position');
      const p = new Vector3();
      for (let i = 0; i < attribute.count; i++) {
        p.fromBufferAttribute(attribute, i).applyMatrix4(matrix);
        p.set(p.x - origin[0], -p.z - origin[1], p.y - origin[2]);
        box.expandByPoint(p);
        points.push(p.x, p.y, p.z);
      }
    });
    if (!points.length) throw new Error('Missing visual vertices for ' + name);
    return { name, box, points: new Float32Array(points) };
  });
  disposeGeometry(scene);
  return result;
}

export function makeLintelProbe(engine: MujocoDirectEngine, side: number) {
  return makeVisualProbe(engine, new Box3().setFromCenterAndSize(
    new Vector3(6 - side * 2.5, 4 + side * 3.46, 0.26), new Vector3(0.35, 0.8, 0.02),
  ));
}

/** Test live display vertices inside a solid box, even when the collider itself clears it. */
export async function makeVisualProbe(engine: MujocoDirectEngine, solid: Box3) {
  const { mujoco, model, data } = physics(engine);
  vertexData ??= await loadLinkVertices(physics(engine));
  const links = vertexData.map((link) => ({
    ...link, id: mujoco.mj_name2id(model, MJ_OBJ_BODY, link.name),
  }));
  const transform = new Matrix4();
  const bounds = new Box3();
  const { min, max } = solid;
  return function firstIntrudingLink() {
    mujoco.mj_kinematics(model, data);
    const pos = data.xpos, rot = data.xmat;
    for (const { name, points, box, id } of links) {
      const r = id * 9;
      const x = pos[id * 3], y = pos[id * 3 + 1], z = pos[id * 3 + 2];
      transform.set(
        rot[r], rot[r + 1], rot[r + 2], x,
        rot[r + 3], rot[r + 4], rot[r + 5], y,
        rot[r + 6], rot[r + 7], rot[r + 8], z,
        0, 0, 0, 1,
      );
      if (!bounds.copy(box).applyMatrix4(transform).intersectsBox(solid)) continue;
      for (let p = 0; p < points.length; p += 3) {
        const a = points[p], b = points[p + 1], c = points[p + 2];
        const u = x + rot[r] * a + rot[r + 1] * b + rot[r + 2] * c;
        if (u <= min.x || u >= max.x) continue;
        const v = y + rot[r + 3] * a + rot[r + 4] * b + rot[r + 5] * c;
        if (v <= min.y || v >= max.y) continue;
        const h = z + rot[r + 6] * a + rot[r + 7] * b + rot[r + 8] * c;
        if (h > min.z && h < max.z) return name;
      }
    }
    return null;
  };
}

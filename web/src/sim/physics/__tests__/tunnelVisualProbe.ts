import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MeshoptDecoder } from 'meshoptimizer';
import type { MainModule, MjData, MjModel } from 'mujoco-js';
import { Box3, DoubleSide, Mesh, MeshBasicMaterial, type Object3D, Vector3 } from 'three';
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

type Physics = { mujoco: MainModule; model: MjModel; data: MjData; bindings: RobotModelBindings };
export function physics(engine: MujocoDirectEngine) {
  return engine as unknown as Physics;
}

const movingLinks = ['pitch1_link', 'pitch2_link', 'uwb_link', 'yaw1_link', 'yaw2_link'];
let vertexData: Awaited<ReturnType<typeof loadLinkVertices>> | undefined;

/** Decode the actual display mesh. Quantization offsets may live on a child
 * mesh or directly on the link, so subtract the original MuJoCo body origin. */
async function loadLinkVertices({ mujoco, model }: Physics) {
  const scene = await loadGeometry('robots/tunnel_sentry/model/robot.glb');
  return movingLinks.map((name) => {
    const node = scene.getObjectByName(name)!;
    const body = mujoco.mj_name2id(model, MJ_OBJ_BODY, name);
    const points: number[] = [];
    const box = new Box3();
    const origin = model.body_pos;
    node.traverse((child) => {
      if (!(child instanceof Mesh)) return;
      for (let parent: Object3D | null = child; parent && parent !== node; parent = parent.parent) {
        if (movingLinks.includes(parent.name)) return;
      }
      const matrix = node.parent!.matrixWorld.clone().invert().multiply(child.matrixWorld);
      const attribute = child.geometry.getAttribute('position');
      const p = new Vector3();
      for (let i = 0; i < attribute.count; i++) {
        p.fromBufferAttribute(attribute, i).applyMatrix4(matrix);
        p.set(p.x - origin[3 * body], -p.z - origin[3 * body + 1], p.y - origin[3 * body + 2]);
        box.expandByPoint(p);
        points.push(p.x, p.y, p.z);
      }
    });
    if (!points.length) throw new Error('Missing visual vertices for ' + name);
    return { name, box, points: new Float32Array(points) };
  });
}

export async function makeLintelProbe(engine: MujocoDirectEngine, side: number) {
  const { mujoco, model, data } = physics(engine);
  vertexData ??= await loadLinkVertices(physics(engine));
  const links = vertexData.map((link) => ({
    ...link, id: mujoco.mj_name2id(model, MJ_OBJ_BODY, link.name),
  }));
  return function firstIntrudingLink() {
    mujoco.mj_kinematics(model, data);
    const pos = data.xpos, rot = data.xmat;
    for (const { name, points, box, id } of links) {
      const r = id * 9;
      const x = pos[id * 3] - side * 2.5, y = pos[id * 3 + 1] + side * 3.46, z = pos[id * 3 + 2];
      const high = z + rot[r + 6] * (rot[r + 6] > 0 ? box.max.x : box.min.x)
        + rot[r + 7] * (rot[r + 7] > 0 ? box.max.y : box.min.y)
        + rot[r + 8] * (rot[r + 8] > 0 ? box.max.z : box.min.z);
      if (high < 0.25) continue;
      for (let p = 0; p < points.length; p += 3) {
        const a = points[p], b = points[p + 1], c = points[p + 2];
        const h = z + rot[r + 6] * a + rot[r + 7] * b + rot[r + 8] * c;
        if (h > 0.25 && h < 0.27 &&
          Math.abs(x + rot[r] * a + rot[r + 1] * b + rot[r + 2] * c) < 0.175 &&
          Math.abs(y + rot[r + 3] * a + rot[r + 4] * b + rot[r + 5] * c) < 0.4) return name;
      }
    }
    return null;
  };
}

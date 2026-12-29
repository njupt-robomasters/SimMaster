import type { MjData, MjModel } from 'mujoco-js';
import type { RenderPropState } from '@/contracts';
import type { SerializedArenaGeom } from './ArenaBallisticsCollider';
import { updatePropTargets } from './mujocoSceneComposer';
import type { PropJointBinding } from './mujocoWorkerTypes';

interface ColliderJoint extends PropJointBinding {
  slide: boolean;
  initial: number;
  axis: [number, number, number];
  anchor: [number, number, number];
}

export interface SerializedPropKinematics {
  joints: ColliderJoint[];
  /** Joint indices, leaf first, in dynamic geom order. */
  chains: number[][];
}

/** Capture the compiled world-space joint frames once, including nonzero initial door offsets. */
export function extractPropKinematics(
  model: MjModel,
  data: MjData,
  bindings: readonly PropJointBinding[],
  dynamicGeomIds: readonly number[],
): SerializedPropKinematics | undefined {
  if (!dynamicGeomIds.length) return;
  const { body_parentid, body_jntadr, body_jntnum, geom_bodyid, jnt_qposadr, jnt_type } = model;
  const { xanchor, xaxis, qpos } = data;
  const byAddress = new Map(bindings.map((binding) => [binding.qposAdr, binding]));
  const joints: ColliderJoint[] = [];
  const indices = new Map<number, number>();
  const chains = dynamicGeomIds.map((geomId) => {
    const chain: number[] = [];
    for (let body = geom_bodyid[geomId]; body > 0; body = body_parentid[body]) {
      const first = body_jntadr[body];
      for (let j = first + body_jntnum[body] - 1; j >= first; j--) {
        const binding = byAddress.get(jnt_qposadr[j]);
        if (!binding || binding.channel === 'static') continue;
        let index = indices.get(j);
        if (index === undefined) {
          index = joints.length;
          indices.set(j, index);
          const p = 3 * j;
          joints.push({
            ...binding,
            slide: jnt_type[j] === 2, // mjJNT_SLIDE, other driven joints are mjJNT_HINGE
            initial: qpos[binding.qposAdr],
            axis: [xaxis[p], xaxis[p + 1], xaxis[p + 2]],
            anchor: [xanchor[p], xanchor[p + 1], xanchor[p + 2]],
          });
        }
        chain.push(index);
      }
    }
    return chain;
  });
  if (joints.length) return { joints, chains };
}

/**
 * HIL owns the robot and all physics integration. At the first projectile or visibility ray,
 * replay only the scene's prescribed joint displacements from the immutable compiled pose.
 * In reverse joint order each parent moves its entire subtree, including child joint axes.
 */
export class PropColliderKinematics {
  private readonly joints: ColliderJoint[];
  private readonly initial: Float64Array;
  private readonly packed: Float64Array;
  private valid = false;

  constructor(private readonly model: SerializedPropKinematics, geoms: readonly SerializedArenaGeom[]) {
    // Cached scenes can be shared between sessions. Only targets and the output are mutable.
    this.joints = model.joints.map((joint) => ({ ...joint }));
    this.initial = new Float64Array(model.chains.length * 13);
    this.packed = new Float64Array(this.initial.length);
    let offset = 0;
    for (const geom of geoms) {
      if (!geom.isDynamicProp) continue;
      this.initial[offset] = geom.geomId;
      this.initial.set(geom.pos, offset + 1);
      this.initial.set(geom.mat, offset + 4);
      offset += 13;
    }
  }

  invalidate(): void {
    this.valid = false;
  }

  evaluate(props: RenderPropState): Float64Array | undefined {
    if (!updatePropTargets(this.joints, props) && this.valid) return;
    this.valid = true;
    const out = this.packed;
    out.set(this.initial);
    for (let i = 0; i < this.model.chains.length; i++) {
      const p = i * 13 + 1;
      for (const index of this.model.chains[i]) {
        const joint = this.joints[index];
        const delta = joint.target - joint.initial;
        if (delta === 0) continue;
        const [ax, ay, az] = joint.axis;
        if (joint.slide) {
          out[p] += ax * delta;
          out[p + 1] += ay * delta;
          out[p + 2] += az * delta;
          continue;
        }
        const c = Math.cos(delta), s = Math.sin(delta);
        // Rotate the center around the anchor, then each column of the orientation matrix.
        for (let col = -1; col < 3; col++) {
          const b = col < 0 ? p : p + 3 + col;
          const stride = col < 0 ? 1 : 3;
          const ox = col < 0 ? joint.anchor[0] : 0;
          const oy = col < 0 ? joint.anchor[1] : 0;
          const oz = col < 0 ? joint.anchor[2] : 0;
          const x = out[b] - ox, y = out[b + stride] - oy, z = out[b + 2 * stride] - oz;
          const d = (ax * x + ay * y + az * z) * (1 - c);
          out[b] = ox + c * x + s * (ay * z - az * y) + ax * d;
          out[b + stride] = oy + c * y + s * (az * x - ax * z) + ay * d;
          out[b + 2 * stride] = oz + c * z + s * (ax * y - ay * x) + az * d;
        }
      }
    }
    return out;
  }
}

import { Group, Matrix4, Mesh, Scene, Vector3 } from 'three';
import { describe, expect, it, vi } from 'vitest';
import { bakeLocalMatrices, setJointMatrix } from '../RigidTransforms';

function fixture() {
  const scene = new Scene();
  const props = new Group(), joint = new Group(), child = new Group(), mesh = new Mesh();
  const tracker = new Group();
  scene.add(props, tracker);
  props.add(joint);
  joint.add(child);
  child.add(mesh);
  joint.matrixAutoUpdate = false;
  joint.matrix.makeTranslation(3.41, -2.7, 8);
  child.position.set(-2, .4, 9);
  child.rotation.set(.4, -.5, .9);
  mesh.scale.set(1, .25, 4);
  mesh.position.set(1.3, -1, 2.4);
  return { scene, props, joint, child, mesh, tracker };
}

describe('rigid field and prop transforms', () => {
  it('keeps each joint, child and live sibling identical across repeated passes and a forced refresh', () => {
    const a = fixture(), b = fixture();
    b.scene.matrixAutoUpdate = false;
    bakeLocalMatrices(b.props);
    expect(b.joint.matrix.elements).toEqual(a.joint.matrix.elements);
    const local = vi.spyOn(b.mesh, 'updateMatrix');
    const world = vi.spyOn(b.mesh.matrixWorld, 'multiplyMatrices');
    const next = new Matrix4();
    let dirtyFrames = 0;
    for (let i = 0; i < 240; ++i) {
      const t = Math.floor(i / 7);
      next.makeRotationZ(t * .07).setPosition(new Vector3(.2, t * .005, -1));
      if (i % 7 === 0) dirtyFrames++;
      a.joint.matrix.copy(next);
      a.joint.matrixWorldNeedsUpdate = true;
      setJointMatrix(b.joint, next);
      a.tracker.position.x = b.tracker.position.x = i;
      for (let pass = 0; pass < 3; pass++) {
        a.scene.updateMatrixWorld();
        b.scene.updateMatrixWorld();
        for (const name of ['joint', 'child', 'mesh', 'tracker'] as const) {
          expect(b[name].matrix.elements).toEqual(a[name].matrix.elements);
          expect(b[name].matrixWorld.elements).toEqual(a[name].matrixWorld.elements);
        }
      }
    }
    expect(local).not.toHaveBeenCalled();
    expect(world).toHaveBeenCalledTimes(dirtyFrames);
    b.scene.updateMatrixWorld(true);
    expect(world).toHaveBeenCalledTimes(dirtyFrames + 1);
    expect(b.mesh.matrixWorld.elements).toEqual(a.mesh.matrixWorld.elements);
  });

  it('retains externally supplied matrices and propagates even tiny movements', () => {
    const { scene, props, joint, mesh } = fixture();
    scene.matrixAutoUpdate = false;
    scene.updateMatrixWorld();
    const previous = mesh.matrixWorld.clone();
    bakeLocalMatrices(props);
    const matrix = joint.matrix.clone();
    matrix.elements[12] += 1e-12;
    setJointMatrix(joint, matrix);
    setJointMatrix(joint, matrix);
    scene.updateMatrixWorld();
    expect(mesh.matrixWorld.equals(previous)).toBe(false);
    expect(mesh.matrixWorld.elements[12] - previous.elements[12]).toBeCloseTo(1e-12, 14);
  });
});

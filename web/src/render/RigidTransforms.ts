import type { Matrix4, Object3D } from 'three';

// Only apply to cloned rigid geometry. Motion is represented by a parent
// matrix. Keep world updates enabled so reparenting and forced passes work.
export function bakeLocalMatrices(root: Object3D): void {
  root.traverse(node => {
    if (node.matrixAutoUpdate) node.updateMatrix();
    node.matrixAutoUpdate = false;
    node.matrixWorldNeedsUpdate = true;
  });
}

export function setJointMatrix(joint: Object3D, next: Matrix4): void {
  if (joint.matrix.equals(next)) return;
  joint.matrix.copy(next);
  joint.matrixWorldNeedsUpdate = true;
}

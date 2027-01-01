import { Box3, Mesh, Vector3, type Matrix4, type Object3D } from 'three';
import { expect, it } from 'vitest';
import { loadManifest } from './physicsFixture';
import { disposeGeometry, loadGeometry } from './tunnelVisualProbe';

/** CAD components can share a material and have duplicated vertices at normal seams. */
function componentBoxes(mesh: Mesh, toHub: Matrix4) {
  const index = mesh.geometry.getIndex()!;
  const position = mesh.geometry.getAttribute('position');
  const parents = new Int32Array(position.count).fill(-1);
  const points = new Map<string, number>();
  const root = (i: number): number => parents[i] < 0 ? i : (parents[i] = root(parents[i]));
  const join = (a: number, b: number) => {
    a = root(a);
    b = root(b);
    if (a === b) return;
    if (parents[a] > parents[b]) [a, b] = [b, a];
    parents[a] += parents[b];
    parents[b] = a;
  };
  for (let i = 0; i < position.count; i++) {
    const key = [position.getX(i), position.getY(i), position.getZ(i)].join(',');
    const previous = points.get(key);
    if (previous === undefined) points.set(key, i);
    else join(previous, i);
  }
  for (let i = 0; i < index.count; i += 3) {
    join(index.getX(i), index.getX(i + 1));
    join(index.getX(i), index.getX(i + 2));
  }
  const boxes = new Map<number, Box3>();
  const p = new Vector3();
  for (let i = 0; i < position.count; i++) {
    const id = root(i);
    const box = boxes.get(id) ?? new Box3();
    box.expandByPoint(p.fromBufferAttribute(position, i).applyMatrix4(toHub));
    boxes.set(id, box);
  }
  return boxes.values();
}

it('keeps the fixed chassis clear of the ground and both fastener rings on each moving wheel', async () => {
  const manifest = loadManifest('tunnel_sentry');
  const scene = await loadGeometry('robots/tunnel_sentry/model/robot.glb');
  try {
    const base = scene.getObjectByName('base_link')!;
    const fixed = new Box3();
    base.traverse((mesh) => {
      if (!(mesh instanceof Mesh)) return;
      for (let p: Object3D | null = mesh; p && p !== base; p = p.parent) {
        if (p.name.startsWith('susp_') || p.name.endsWith('_link')) return;
      }
      fixed.expandByObject(mesh);
    });
    expect(fixed.isEmpty()).toBe(false);
    // The standing pose compresses another ~6 mm as the suspension settles.
    expect(fixed.min.y + manifest.standingPose.baseHeightM).toBeGreaterThan(0.006);
    for (const suffix of ['fl', 'fr', 'rl', 'rr']) {
      const wheel = scene.getObjectByName('wheel_' + suffix)!;
      const hub = wheel.parent!;
      expect(hub.name).toBe('susp_' + suffix);
      const axis = hub.position.clone().setY(0).normalize();
      const counts = [0, 0];
      wheel.traverse((mesh) => {
        if (!(mesh instanceof Mesh)) return;
        const toHub = hub.matrixWorld.clone().invert().multiply(mesh.matrixWorld);
        for (const box of componentBoxes(mesh, toHub)) {
          // Each of the two staggered 11-pin rings has a head and a shaft per
          // roller. Dimensions measured in the shipped wheel CAD, in mm.
          const center = box.getCenter(new Vector3()).multiplyScalar(1000);
          const axial = axis.dot(center);
          const radius = center.addScaledVector(axis, -axial).length();
          if (Math.abs(radius - 52.5) < 1 && Math.abs(axial) > 3.8 && Math.abs(axial) < 11) {
            counts[axial > 0 ? 1 : 0]++;
          }
        }
      });
      expect(counts, wheel.name).toEqual([22, 22]);
    }
  } finally {
    disposeGeometry(scene);
  }
});

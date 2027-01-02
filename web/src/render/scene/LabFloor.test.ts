import * as THREE from 'three';
import { afterEach, expect, it, vi } from 'vitest';
import * as nodeMaterials from '../WebGpuNodeMaterials';
import { ArenaSurfaces } from './ArenaSurfaces';
import { LabFloor } from './LabFloor';
import { SceneDisposals } from './SceneResources';

afterEach(() => vi.restoreAllMocks());

it('moves the lab sky continuously and snaps the lit PBR ground and frustum together', async () => {
  const group = new THREE.Group();
  const surfaces = new ArenaSurfaces(8, new SceneDisposals(false));
  const moveFrustum = vi.fn();
  const floor = new LabFloor(moveFrustum);
  try {
    await floor.build(group, surfaces, false, 8, () => true);
    const sky = group.getObjectByName('LabSkyDome');
    const planes = group.children.filter(node =>
      node instanceof THREE.Mesh && node.geometry instanceof THREE.PlaneGeometry) as THREE.Mesh[];
    expect(planes).toHaveLength(1);
    const ground = planes[0];
    expect(ground.receiveShadow).toBe(true);
    expect(ground.material).toBeInstanceOf(THREE.MeshStandardMaterial);
    expect(ground.material).toMatchObject({ roughness: 0.72, metalness: 0.04, fog: true });
    const camera = new THREE.Vector3(17, 3, -1);
    floor.update(camera, 80);
    expect(sky?.position.toArray()).toEqual(camera.toArray());
    expect(sky?.scale.x).toBeCloseTo(0.425);
    expect(ground.position.toArray()).toEqual([10, 0, -10]);
    expect(moveFrustum).toHaveBeenCalledExactlyOnceWith(10, -10);

    camera.x = 19;
    floor.update(camera, 400);
    expect(sky?.position.x).toBe(19);
    expect(sky?.scale.x).toBe(1);
    expect(moveFrustum).toHaveBeenCalledOnce();
    floor.resetSnap();
    floor.update(camera);
    expect(moveFrustum).toHaveBeenCalledTimes(2);
  } finally {
    surfaces.dispose();
  }
});

it('releases resolved WebGPU lab materials when a newer arena owns the scene roots', async () => {
  const group = new THREE.Group();
  const disposals = new SceneDisposals(true);
  const surfaces = new ArenaSurfaces(8, disposals);
  const sky = new THREE.MeshBasicMaterial();
  const grid = new THREE.MeshStandardMaterial();
  const freeSky = vi.spyOn(sky, 'dispose');
  const freeGrid = vi.spyOn(grid, 'dispose');
  vi.spyOn(nodeMaterials, 'createWebGpuLabSkyMaterial').mockResolvedValue(sky);
  vi.spyOn(nodeMaterials, 'createWebGpuLabGridMaterial').mockResolvedValue(grid);

  const floor = new LabFloor(vi.fn());
  let current = true;
  const building = floor.build(group, surfaces, true, 8, () => current);
  current = false;
  await building;
  expect(group.children).toHaveLength(0);
  surfaces.dispose();
  disposals.dispose();
  expect(freeSky).toHaveBeenCalledOnce();
  expect(freeGrid).toHaveBeenCalledOnce();
});

it.each([false, true])('handles a rejected lab shader without leaking materials, current = %s', async current => {
  const group = new THREE.Group();
  const surfaces = new ArenaSurfaces(8, new SceneDisposals(false));
  const sky = new THREE.MeshBasicMaterial();
  const freeSky = vi.spyOn(sky, 'dispose');
  const freePlane = vi.spyOn(THREE.PlaneGeometry.prototype, 'dispose');
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(nodeMaterials, 'createWebGpuLabSkyMaterial').mockResolvedValue(sky);
  vi.spyOn(nodeMaterials, 'createWebGpuLabGridMaterial').mockRejectedValue(new Error('unavailable TSL'));
  const floor = new LabFloor(vi.fn());
  let active = true;
  const building = floor.build(group, surfaces, true, 8, () => active);
  active = current;
  await building;
  try {
    expect(group.children).toHaveLength(current ? 1 : 0);
    expect(warning).toHaveBeenCalledTimes(current ? 1 : 0);
    expect(freeSky).toHaveBeenCalledOnce();
    expect(freePlane).toHaveBeenCalledTimes(current ? 0 : 1);
  } finally {
    surfaces.dispose();
  }
  expect(freePlane).toHaveBeenCalledOnce();
});

import * as THREE from 'three';
import { expect, it } from 'vitest';
import { ScenePrewarmCache } from '../ScenePrewarmCache';

function fixture() {
  const scene = new THREE.Scene();
  const cache = new ScenePrewarmCache();
  const mesh = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshStandardMaterial());
  const createRoot = (name: string) => {
    const root = new THREE.Group();
    root.name = name;
    root.add(mesh.clone());
    scene.add(root);
    return root;
  };
  const arena = createRoot('ArenaRoot');
  const props = createRoot('PropsRoot');
  const venue = createRoot('VenueRoot');
  const robots = createRoot('RobotsRoot');
  const light = new THREE.PointLight();
  props.add(light);
  let generation = 1;
  const metadata = {
    getVenueGeneration: () => generation,
    wasLastVenueReused: () => true,
    wasLastArenaLoadFromCache: () => true,
  };
  return {
    scene, cache, arena, props, venue, robots, light,
    plan: (msaa = true) => cache.plan(scene, metadata, true, msaa),
    replaceVenue() { generation++; },
    dispose() { mesh.geometry.dispose(); mesh.material.dispose(); scene.environment?.dispose(); },
  };
}

it('commits only complete plans and invalidates venue and robot signatures independently', () => {
  const f = fixture();
  try {
    const first = f.plan();
    expect(first.batches.flatMap(batch => batch.nodes)).toEqual([f.venue, f.robots]);
    expect(first.skipped).toEqual([f.arena, f.props.children[0]]);
    expect(first.skipped).not.toContain(f.light);
    expect(f.plan().batches).toHaveLength(2);
    first.commit();
    expect(f.plan().batches).toHaveLength(0);

    f.replaceVenue();
    const venue = f.plan();
    expect(venue.batches.flatMap(batch => batch.nodes)).toEqual([f.venue]);
    venue.commit();
    f.cache.invalidateRobots();
    expect(f.plan().batches.flatMap(batch => batch.nodes)).toEqual([f.robots]);
  } finally {
    f.dispose();
  }
});

it('recompiles cached meshes under new environment textures or MSAA layouts while retaining lights', () => {
  const f = fixture();
  try {
    f.plan().commit();
    for (const [msaa, changeEnvironment] of [[false, false], [true, false], [true, true]]) {
      if (changeEnvironment) f.scene.environment = new THREE.Texture();
      const plan = f.plan(msaa);
      const compiled = plan.batches.flatMap(batch => batch.nodes);
      expect(compiled).toEqual([f.arena, f.props.children[0], f.venue, f.robots]);
      expect(compiled).not.toContain(f.light);
      expect(plan.skipped).toHaveLength(0);
      plan.commit();
      expect(f.plan(msaa).batches).toHaveLength(0);
    }
  } finally {
    f.dispose();
  }
});

import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { afterEach, expect, it, vi } from 'vitest';
import { ArenaSceneManager, type ArenaAssetSource } from '../ArenaSceneManager';
import { AssetModelLoader } from '../AssetModelLoader';
import { waitForSceneInitialHdrReady } from '../ArenaEnvironmentAndLighting';
import { positionCamera } from '../three/ViewportSettings';
import { assignVenueLayers, selectVenueLayers } from './VenueLayers';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function field(name: string): Promise<GLTF> {
  return new GLTFLoader().parseAsync(JSON.stringify({
    asset: { version: '2.0' }, scene: 0, scenes: [{ name, nodes: [] }],
  }), '');
}

it.each([true, false])('switches venue without rebuilding the court, same HDR = %s', async sameHdr => {
  const scene = new THREE.Scene();
  const loader = new AssetModelLoader();
  const venues = [
    { id: 'basic_studio', labelKey: 'classic', assetPath: 'old.glb', envPath: 'old.hdr' },
    { id: 'shenzhen_bay_sports_center_gymnasium', labelKey: 'default', assetPath: 'new.glb', envPath: 'new.hdr' },
    { id: 'none', labelKey: 'none', envPath: 'new.hdr' },
  ];
  const files = [
    { path: 'arenas/court/field.glb' },
    { path: 'old.hdr', sha256: 'a'.repeat(64) },
    { path: 'new.hdr', sha256: (sameHdr ? 'a' : 'b').repeat(64) },
  ];
  const manager = new ArenaSceneManager(scene, loader, true, 1, {
    getManifest: () => ({ venues, files }),
  });
  const load = vi.spyOn(loader, 'loadGlb').mockImplementation(path =>
    field(path.endsWith('field.glb') ? 'Court' : path.split('.')[0]));
  const probes = new Map<string, THREE.DataTexture>();
  vi.spyOn(loader, 'loadHdr').mockImplementation(async path => {
    const hdr = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
    probes.set(path, hdr);
    return hdr;
  });
  vi.spyOn(loader, 'canSkipProceduralPmremFallback').mockReturnValue(true);
  const generator = {
    fromScene: vi.fn(), fromEquirectangular: (texture: THREE.Texture) => ({ texture, dispose: vi.fn() }),
    dispose: vi.fn(),
  };
  try {
    manager.initEnvironment(generator, 'basic_studio');
    await manager.loadArena('court', 'basic_studio');
    const court = scene.getObjectByName('Court');
    const venue = scene.getObjectByName('VenueRoot')!;
    expect(court).toBeDefined();
    expect(venue.children[0].name).toBe('old');
    expect(scene.environment).toBe(probes.get('old.hdr'));
    expect(probes.has('new.hdr')).toBe(false);
    await manager.loadArena('court', 'none');
    await waitForSceneInitialHdrReady(scene);
    expect(venue.visible).toBe(false);
    expect(scene.environment).toBe(probes.get(sameHdr ? 'old.hdr' : 'new.hdr'));
    await manager.loadArena('court', 'shenzhen_bay_sports_center_gymnasium');
    expect(venue.visible).toBe(true);
    expect(venue.children.map(child => child.name)).toEqual(['new']);
    expect(scene.getObjectByName('Court')).toBe(court);
    expect(load.mock.calls.map(([path]) => path)).toEqual(['arenas/court/field.glb', 'old.glb', 'new.glb']);
    expect(loader.loadHdr).toHaveBeenCalledTimes(sameHdr ? 1 : 2);
  } finally {
    manager.dispose();
    loader.dispose();
    for (const probe of probes.values()) probe.dispose();
  }
});

it('clips only the near stands and hanging rig for each camera, preserving authored screen emission', async () => {
  const scene = new THREE.Scene();
  const loader = new AssetModelLoader();
  const manager = new ArenaSceneManager(scene, loader, false, 1, {
    getManifest: () => ({ files: [{ path: 'arenas/court/field.glb' }] }),
  });
  const venue = await field('Hall');
  const geometry = new THREE.BoxGeometry();
  const material = new THREE.MeshStandardMaterial({ name: 'Venue screen', emissive: new THREE.Color(.014, .004, .002) });
  const sectors = Array.from({ length: 8 }, (_, i) => 'Venue_Bowl_' + i);
  const sides = [0, 2, 4, 6].map(i => 'Venue_Sideline_' + i);
  const layers = [...sectors, ...sides, 'Venue_Sideline', 'Venue_Overhead_Scoreboard', 'Venue_Overhead_Flags', 'Venue_Overhead_Ceiling'];
  for (const name of layers) {
    const group = new THREE.Group();
    group.name = name;
    group.add(new THREE.Mesh(geometry, material));
    venue.scene.add(group);
  }
  vi.spyOn(loader, 'loadGlb').mockImplementation(async path => path.endsWith('stadium.glb') ? venue : field('Court'));
  const high = new THREE.PerspectiveCamera();
  const low = new THREE.PerspectiveCamera();
  const visible = (camera: THREE.Camera) => layers.filter(name =>
    camera.layers.test(scene.getObjectByName(name)!.children[0].layers));
  try {
    await manager.loadArena('court', 'shenzhen_bay_sports_center_gymnasium');
    const screen = scene.getObjectByName('Venue_Overhead_Scoreboard')!.children[0] as THREE.Mesh;
    expect(screen.castShadow).toBe(false);
    expect(screen.material).toMatchObject({ emissive: material.emissive, emissiveIntensity: 1 });
    const sensorColor = material.emissive.clone().multiplyScalar(0.4);
    for (let pass = 0; pass < 3; pass++) {
      manager.setIndustrialView(true);
      manager.setIndustrialView(true);
      expect(screen.material).toMatchObject({ emissive: sensorColor, emissiveIntensity: 1 });
      manager.setIndustrialView(false);
      expect(screen.material).toMatchObject({ emissive: material.emissive, emissiveIntensity: 1 });
    }
    positionCamera({
      position: { x: 0, y: 34.93, z: 9.06 }, target: { x: 0, y: 0, z: 0 }, up: { x: 0, y: 0, z: 1 },
      fovDeg: 60, nearM: 0.04, farM: 120,
    }, high);
    low.position.set(0, 1, 0);
    selectVenueLayers(low);
    expect(visible(low)).toEqual(layers);
    expect(visible(high)).toEqual([...sectors.slice(0, 5), ...sides.slice(0, 3), 'Venue_Sideline']);
    high.position.set(0, 48, 0);
    selectVenueLayers(high);
    expect(visible(high)).toEqual([...sectors, ...sides, 'Venue_Sideline']);
    high.position.set(24.5, 7.5, 10);
    selectVenueLayers(high);
    expect(visible(high)).toEqual([...sectors.slice(2), ...sides.slice(1), 'Venue_Sideline']);
    high.position.set(-20.16, 9.52, 0);
    selectVenueLayers(high);
    expect(visible(high)).toEqual([...sectors, ...sides, 'Venue_Sideline']);
    expect(visible(low)).toEqual(layers);
  } finally {
    manager.dispose();
    loader.dispose();
    material.dispose();
    geometry.dispose();
  }
});

it('keeps the selected hall in free flight while the industrial and overview cameras cut obstructions', () => {
  const main = new THREE.PerspectiveCamera();
  const sensor = new THREE.PerspectiveCamera();
  main.layers.enable(30);
  main.layers.disable(0);
  for (const x of [-41, 0, 41]) for (const z of [-34, 0, 34]) {
    for (const height of [1, 7.49, 7.5, 15, 30]) {
      main.position.set(x, height, z);
      sensor.position.copy(main.position);
      for (const mode of [5, 3, 4, 5, 2, 1] as const) {
        selectVenueLayers(main, mode);
        selectVenueLayers(sensor);
        for (const layer of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 14, 16, 18, 20, 24]) {
          expect(main.layers.isEnabled(layer)).toBe(mode === 5 || sensor.layers.isEnabled(layer));
        }
        expect(main.layers.isEnabled(30)).toBe(true);
        expect(main.layers.isEnabled(0)).toBe(false);
      }
    }
  }
});

it.each([1, -1])('cuts only the near radar platform behind the camera sightline, side %i', side => {
  const venue = new THREE.Group();
  const platforms = [0, 4].map(i => {
    const group = new THREE.Group();
    group.name = 'Venue_Radar_' + i;
    const child = new THREE.Object3D();
    group.add(child);
    venue.add(group);
    return child;
  });
  assignVenueLayers(venue);
  const near = side > 0 ? platforms[0] : platforms[1];
  const far = side > 0 ? platforms[1] : platforms[0];
  const broadcast = new THREE.PerspectiveCamera();
  const industrial = new THREE.PerspectiveCamera();
  function nearVisible(x: number, height: number, targetX: number, targetZ = 0, z = 0) {
    broadcast.position.set(side * x, height, z);
    broadcast.lookAt(side * targetX, height, targetZ);
    selectVenueLayers(broadcast);
    expect(broadcast.layers.test(far.layers)).toBe(true);
    return broadcast.layers.test(near.layers);
  }
  expect(nearVisible(14.40, 2, 0)).toBe(true);
  expect(nearVisible(14.41, 2, 0)).toBe(false);
  expect(nearVisible(15, 8.6, 0)).toBe(true);
  expect(nearVisible(16, 3, 18)).toBe(true);
  expect(nearVisible(16, 3, 15, 3)).toBe(true);
  expect(nearVisible(17.35, 5.4, 15.63, .1, 7.5)).toBe(true);
  expect(nearVisible(19.5, 5.4, 12.6, -7.2, 11.7)).toBe(false);
  expect(nearVisible(18, 23.52, 18, -10.4, -38.43)).toBe(false);
  expect(nearVisible(21, 3, 20, 3)).toBe(false);
  expect(nearVisible(16, 3, 15, 2)).toBe(false);
  selectVenueLayers(industrial);
  expect(industrial.layers.test(near.layers)).toBe(true);
  expect(broadcast.layers.test(near.layers)).toBe(false);
});

it('keeps the studio stands from above but cuts the roof and low views from behind seats', () => {
  const studio = new THREE.Group();
  studio.name = 'Studio';
  const seats = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({ name: 'Stadium seats' }));
  const roof = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({ name: 'Venue roof structure' }));
  studio.add(seats, roof);
  assignVenueLayers(studio);
  const camera = new THREE.PerspectiveCamera();
  function visible(y: number, z: number) {
    camera.position.set(0, y, z);
    selectVenueLayers(camera);
    return [camera.layers.test(seats.layers), camera.layers.test(roof.layers)];
  }
  expect(visible(9.52, -15.72)).toEqual([true, true]);
  expect(visible(48, 0)).toEqual([true, false]);
  expect(visible(9.06, -34.93)).toEqual([false, false]);
  expect(visible(14, -34.93)).toEqual([true, false]);
  for (const mesh of [seats, roof]) {
    mesh.material.dispose();
    mesh.geometry.dispose();
  }
});

it.each(['switch', 'dispose'])('closes a stale preloaded floor bitmap once after %s', async action => {
  const scene = new THREE.Scene();
  const loader = new AssetModelLoader();
  const source: ArenaAssetSource = {
    getManifest: () => ({
      arenas: [], venues: [],
      files: [
        { path: 'arenas/old/floor-print.json' },
        { path: 'arenas/old/floor-print.png' },
      ],
    }),
    getBlob: async () => new Blob(['atlas']),
  };
  const close = vi.fn();
  const decode = vi.fn(async () => ({ width: 16, height: 8, close }));
  vi.stubGlobal('createImageBitmap', decode);
  let complete!: (value: GLTF) => void;
  const pending = new Promise<GLTF>(resolve => { complete = resolve; });
  vi.spyOn(loader, 'loadGlb').mockImplementation(path =>
    path === 'arenas/old/field.glb' ? pending : field('NewField'));
  vi.spyOn(loader, 'loadJson').mockResolvedValue({
    version: 1, pixelsPerMetre: 128,
    patches: [{ plane: [0, 0, 0], offset: [0, 0], vertices: [[0, 0], [0, 1], [1, 0]] }],
  });

  const manager = new ArenaSceneManager(scene, loader, false, 1, source);
  const progress = vi.fn();
  try {
    const loading = manager.loadArena('old', 'none', progress);
    if (action === 'switch') await manager.loadArena('new', 'none');
    else manager.dispose();
    complete(await field('OldField'));
    await loading;
    expect(decode).toHaveBeenCalledOnce();
    expect(progress).not.toHaveBeenCalledWith(1, 'arenas/old/field.glb');
    expect(close).toHaveBeenCalledOnce();
    expect(scene.getObjectByName('OldField')).toBeUndefined();
    expect(scene.getObjectByName('FloorPrintDecals')).toBeUndefined();
    if (action === 'switch') {
      expect(manager.getActiveArenaId()).toBe('new');
      expect(scene.getObjectByName('NewField')?.parent?.name).toBe('ArenaRoot');
    }
  } finally {
    if (action === 'switch') manager.dispose();
    loader.dispose();
  }
  expect(close).toHaveBeenCalledOnce();
});

it('keeps a working venue on a failed hot switch and allows retrying the same target', async () => {
  const scene = new THREE.Scene();
  const loader = new AssetModelLoader();
  const manager = new ArenaSceneManager(scene, loader, false, 1, {
    getManifest: () => ({ files: [{ path: 'arenas/court/field.glb' }] }),
  });
  const load = vi.spyOn(loader, 'loadGlb').mockImplementation(path =>
    field(path.split('/')[1]));
  try {
    await manager.loadArena('court', 'shenzhen_bay_sports_center_gymnasium');
    const venue = scene.getObjectByName('VenueRoot')!;
    load.mockRejectedValueOnce(new Error('decode failed'));
    await expect(manager.loadArena('court', 'basic_studio')).rejects.toThrow('decode failed');
    expect(venue.children.map(child => child.name)).toEqual(['shenzhen_bay_sports_center_gymnasium']);
    await manager.loadArena('court', 'basic_studio');
    expect(venue.children.map(child => child.name)).toEqual(['basic_studio']);
  } finally {
    manager.dispose();
    loader.dispose();
  }
});

it.each(['none', 'studio'])('retires a pending venue decode when returning to %s', async requested => {
  const scene = new THREE.Scene();
  const loader = new AssetModelLoader();
  const manager = new ArenaSceneManager(scene, loader, false, 1, {
    getManifest: () => ({ arenas: [], venues: [], files: [{ path: 'arenas/court/field.glb' }] }),
  });
  let finish!: (venue: GLTF) => void;
  const delayed = new Promise<GLTF>(resolve => { finish = resolve; });
  const load = vi.spyOn(loader, 'loadGlb').mockImplementation(path => {
    if (path.includes('/delayed/')) return delayed;
    return field(path.includes('/studio/') ? 'OriginalStudio' : 'Court');
  });
  try {
    await manager.loadArena('court', 'studio');
    const studio = scene.getObjectByName('OriginalStudio');
    const court = scene.getObjectByName('Court');
    expect(studio).toBeDefined();
    expect(court).toBeDefined();
    const generation = manager.getVenueGeneration();
    const pending = manager.loadArena('court', 'delayed');
    await manager.loadArena('court', requested);
    finish(await field('StaleVenue'));
    await pending;
    expect(scene.getObjectByName('StaleVenue')).toBeUndefined();
    expect(scene.getObjectByName('VenueRoot')?.visible).toBe(requested !== 'none');
    expect(scene.getObjectByName('OriginalStudio')).toBe(studio);
    expect(scene.getObjectByName('Court')).toBe(court);
    expect(manager.getVenueGeneration()).toBe(generation);
    expect(manager.wasLastVenueReused()).toBe(true);
    await manager.loadArena('court', 'studio');
    expect(load).toHaveBeenCalledTimes(3);
    expect(scene.getObjectByName('VenueRoot')?.visible).toBe(true);
  } finally {
    manager.dispose();
    loader.dispose();
  }
});

it('waits for an identical in-flight request instead of declaring its empty roots ready', async () => {
  const scene = new THREE.Scene();
  const loader = new AssetModelLoader();
  const manager = new ArenaSceneManager(scene, loader, false, 1, {
    getManifest: () => ({ arenas: [], venues: [], files: [{ path: 'arenas/court/field.glb' }] }),
  });
  let finish!: (venue: GLTF) => void;
  const pending = new Promise<GLTF>(resolve => { finish = resolve; });
  const load = vi.spyOn(loader, 'loadGlb').mockReturnValue(pending);
  const ready = vi.fn();
  try {
    const first = manager.loadArena('court', 'none');
    const duplicate = manager.loadArena('court', 'none').then(ready);
    await Promise.resolve();
    await Promise.resolve();
    expect(ready).not.toHaveBeenCalled();
    finish(await field('Court'));
    await Promise.all([first, duplicate]);
    expect(ready).toHaveBeenCalledOnce();
    expect(load).toHaveBeenCalledOnce();
    expect(scene.getObjectByName('Court')?.parent?.visible).toBe(true);
  } finally {
    manager.dispose();
    loader.dispose();
  }
});

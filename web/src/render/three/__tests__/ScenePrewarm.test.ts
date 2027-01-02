import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_RENDER_QUALITY } from '@/contracts';
import { mockRenderer, mockScene, mockScenePassRt, pipelines, resetWebGpuFixture } from './webGpuFixture';
import { ArenaSceneManager } from '../../ArenaSceneManager';
import { AssetModelLoader } from '../../AssetModelLoader';
import { ThreeJsRenderBackend } from '../../ThreeJsRenderBackend';
import * as nodeMaterials from '../../WebGpuNodeMaterials';
import { createSampleFrame } from '../../__tests__/renderFrameFixture';
import { createMockCanvas } from './mockCanvas';

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

let backend: ThreeJsRenderBackend;
let field: THREE.Mesh;
let venue: THREE.Object3D;

beforeEach(async () => {
  resetWebGpuFixture();
  vi.stubGlobal('navigator', { gpu: {}, userAgent: 'vitest' });
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1; });
  vi.spyOn(AssetModelLoader.prototype, 'loadHdr').mockResolvedValue(null);
  backend = new ThreeJsRenderBackend();
  await backend.init(createMockCanvas(), DEFAULT_RENDER_QUALITY);
  field = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
  field.layers.enable(3);
  mockScene.getObjectByName('ArenaRoot')!.add(field);
  venue = mockScene.getObjectByName('VenueRoot')!;
  venue.add(field.clone());
});

afterEach(() => {
  backend.dispose();
  field.geometry.dispose();
  const materials = Array.isArray(field.material) ? field.material : [field.material];
  for (const material of materials) material.dispose();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function draw(arena = '') {
  backend.render({ ...createSampleFrame(arena), robots: [], projectiles: [] });
}

it.each([false, true])('restores the full viewport before awaiting compilation, sliced = %s', async sliced => {
  const entered = deferred();
  const pending = deferred();
  const mrt = {};
  const detail = field.clone();
  field.add(detail);
  mockRenderer.setMRT(mrt);
  const observe = () => ({
    target: mockRenderer.getRenderTarget()?.texture.id,
    mrt: mockRenderer.getMRT(),
    tone: mockRenderer.toneMapping,
    space: mockRenderer.outputColorSpace,
    culled: field.frustumCulled,
    mask: field.layers.mask,
    detailMask: detail.layers.mask,
    venue: venue.visible,
  });
  const original = observe();
  let compiling: ReturnType<typeof observe> | undefined;
  vi.spyOn(mockRenderer, 'compileAsync').mockImplementationOnce(() => {
    compiling = observe();
    entered.resolve();
    return pending.promise;
  });
  const warm = backend.prewarmSceneAsync(sliced ? { yieldForBudget: async () => {} } : {});
  await entered.promise;
  try {
    expect(compiling).toEqual({
      target: mockScenePassRt!.texture.id, mrt: null, tone: THREE.NoToneMapping, space: THREE.LinearSRGBColorSpace,
      culled: false, mask: 9, detailMask: sliced ? 0 : 9, venue: false,
    });
    expect(observe()).toEqual(original);
  } finally {
    pending.resolve();
    await warm;
  }
  expect(observe()).toEqual(original);
});

it.each(['old', 'new'])('only the latest arena can present when %s compilation completes first', async first => {
  const oldEntered = deferred();
  const nextEntered = deferred();
  const oldDone = deferred();
  const nextDone = deferred();
  const oldProgress = vi.fn();
  const currentProgress = vi.fn();
  const draws: Array<THREE.RenderTarget | null> = [];
  vi.mocked(pipelines[0].postProcessing.render).mockImplementation(() => {
    draws.push(mockRenderer.getRenderTarget());
  });
  vi.spyOn(ArenaSceneManager.prototype, 'loadArena').mockResolvedValue(undefined);
  vi.spyOn(mockRenderer, 'compileAsync')
    .mockImplementationOnce(() => { oldEntered.resolve(); return oldDone.promise; })
    .mockImplementationOnce(() => { nextEntered.resolve(); return nextDone.promise; });

  const old = backend.prewarmSceneAsync({ onStage: oldProgress });
  await oldEntered.promise;
  await backend.loadArena('replacement', 'shenzhen_bay_sports_center_gymnasium');
  const next = backend.prewarmSceneAsync({ onStage: currentProgress });
  await nextEntered.promise;
  if (first === 'old') {
    oldDone.resolve();
    await old;
    nextDone.resolve();
    await next;
  } else {
    nextDone.resolve();
    await next;
    oldDone.resolve();
    await old;
  }
  expect(oldProgress).not.toHaveBeenCalled();
  expect(currentProgress).toHaveBeenLastCalledWith(1, '渲染管线预热完成', '渲染管线已就绪');
  expect(mockRenderer.getRenderTarget()).toBeNull();
  expect(mockRenderer.outputColorSpace).toBe(THREE.SRGBColorSpace);
  expect(venue.visible).toBe(true);
  expect(draws).toEqual([null]);
  expect(backend.hasPresentedFrame()).toBe(false);
  draw('replacement');
  expect(draws).toEqual([null, null]);
  expect(backend.hasPresentedFrame()).toBe(true);
});

it('restores synchronous state if the driver throws before returning a compilation promise', async () => {
  const original = new THREE.RenderTarget(2, 2);
  mockRenderer.setRenderTarget(original);
  const compile = vi.spyOn(mockRenderer, 'compileAsync').mockImplementation(() => {
    throw new Error('synchronous validation failure');
  });
  try {
    await backend.prewarmSceneAsync({ yieldForBudget: async () => {} });
    expect(compile).toHaveBeenCalled();
    expect(mockRenderer.getRenderTarget()).toBe(original);
    expect(mockRenderer.outputColorSpace).toBe(THREE.SRGBColorSpace);
    expect(mockRenderer.toneMapping).toBe(THREE.ACESFilmicToneMapping);
    expect(venue.visible).toBe(true);
    expect(field.frustumCulled).toBe(true);
    expect(field.layers.mask).toBe(9);
  } finally {
    mockRenderer.setRenderTarget(null);
    original.dispose();
  }
});

it('leaves live edits untouched when a retired driver task rejects', async () => {
  const entered = deferred();
  const pending = deferred();
  const progress = vi.fn();
  vi.spyOn(mockRenderer, 'compileAsync').mockImplementationOnce(() => {
    entered.resolve();
    return pending.promise;
  });
  const warm = backend.prewarmSceneAsync({ onStage: progress });
  await entered.promise;
  vi.spyOn(ArenaSceneManager.prototype, 'loadArena').mockResolvedValue(undefined);
  await backend.loadArena('other', 'none');
  venue.visible = false;
  field.frustumCulled = false;
  const replacement = new THREE.RenderTarget(8, 8);
  try {
    mockRenderer.setRenderTarget(replacement);
    pending.reject(new Error('retired pipeline'));
    await warm;
    expect(progress).not.toHaveBeenCalled();
    expect(pipelines[0].postProcessing.render).not.toHaveBeenCalled();
    expect(mockRenderer.getRenderTarget()).toBe(replacement);
    expect(venue.visible).toBe(false);
    expect(field.frustumCulled).toBe(false);
  } finally {
    mockRenderer.setRenderTarget(null);
    replacement.dispose();
  }
});

it('requires a new presentation receipt after changing the arena or drawing buffer', async () => {
  const prior = deferred(), current = deferred(), resized = deferred();
  const submitted = vi.fn()
    .mockReturnValueOnce(prior.promise)
    .mockReturnValueOnce(current.promise)
    .mockReturnValueOnce(resized.promise);
  Object.assign(mockRenderer.backend.device, { queue: { onSubmittedWorkDone: submitted } });
  draw();
  expect(submitted).toHaveBeenCalledOnce();
  const assembling = deferred();
  vi.spyOn(ArenaSceneManager.prototype, 'loadArena').mockReturnValueOnce(assembling.promise);
  const loading = backend.loadArena('new', 'shenzhen_bay_sports_center_gymnasium');
  prior.resolve();
  await prior.promise;
  expect(backend.hasPresentedFrame()).toBe(false);
  const freeze = Object.assign(createMockCanvas(), { getContext: () => ({ drawImage: vi.fn() }) });
  expect(backend.drawLastFrameToCanvas(freeze)).toBe(false);
  draw('new');
  expect(submitted).toHaveBeenCalledOnce();
  assembling.resolve();
  await loading;
  expect(backend.hasPresentedFrame()).toBe(false);
  draw('new');
  draw('new');
  expect(submitted).toHaveBeenCalledTimes(2);
  expect(backend.hasPresentedFrame()).toBe(false);
  current.resolve();
  await current.promise;
  expect(backend.hasPresentedFrame()).toBe(true);
  backend.resize(1280, 720, 1);
  expect(backend.hasPresentedFrame()).toBe(true);
  backend.resize(1024, 768, 1);
  expect(backend.hasPresentedFrame()).toBe(false);
  expect(backend.drawLastFrameToCanvas(freeze)).toBe(false);
  draw('new');
  expect(submitted).toHaveBeenCalledTimes(3);
  resized.resolve();
  await resized.promise;
  expect(backend.hasPresentedFrame()).toBe(true);
});

it('cannot freeze an unconfirmed first submission or one rendered into a texture', async () => {
  const pending = deferred();
  const submitted = vi.fn(() => pending.promise);
  Object.assign(mockRenderer.backend.device, { queue: { onSubmittedWorkDone: submitted } });
  const target = new THREE.RenderTarget(8, 8);
  const drawImage = vi.fn();
  const freeze = Object.assign(createMockCanvas(), { getContext: () => ({ drawImage }) });
  try {
    mockRenderer.setRenderTarget(target);
    draw();
    expect(submitted).not.toHaveBeenCalled();
    expect(backend.hasPresentedFrame()).toBe(false);
    mockRenderer.setRenderTarget(null);
    draw();
    expect(submitted).toHaveBeenCalledOnce();
    expect(backend.drawLastFrameToCanvas(freeze)).toBe(false);
    expect(drawImage).not.toHaveBeenCalled();
    pending.resolve();
    await pending.promise;
    expect(backend.drawLastFrameToCanvas(freeze)).toBe(true);
    mockRenderer.setRenderTarget(target);
    expect(backend.drawLastFrameToCanvas(freeze)).toBe(false);
    expect(drawImage).toHaveBeenCalledOnce();
  } finally {
    mockRenderer.setRenderTarget(null);
    target.dispose();
  }
});

it('lets the latest load present even if an earlier decode is still pending', async () => {
  const first = deferred();
  const latest = deferred();
  vi.spyOn(ArenaSceneManager.prototype, 'loadArena')
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(latest.promise);
  const quality = vi.spyOn(ArenaSceneManager.prototype, 'applyQuality');
  const old = backend.loadArena('old', 'shenzhen_bay_sports_center_gymnasium');
  const replacement = backend.loadArena('latest', 'shenzhen_bay_sports_center_gymnasium');
  latest.resolve();
  await replacement;
  draw('latest');
  expect(backend.hasPresentedFrame()).toBe(true);
  expect(quality).toHaveBeenCalledOnce();
  first.resolve();
  await old;
  expect(backend.hasPresentedFrame()).toBe(true);
  expect(quality).toHaveBeenCalledOnce();
});

it('keeps the cached 7v7 court and studio when 3v3 and lab compilation overlap', async () => {
  const home = 'rmuc2027_7v7', away = 'rmul2027_3v3';
  vi.spyOn(AssetModelLoader.prototype, 'loadJson').mockResolvedValue({
    arenas: [], venues: [], files: [home, away].map(id => ({ path: 'arenas/' + id + '/field.glb' })),
  });
  const decode = vi.spyOn(AssetModelLoader.prototype, 'loadGlb').mockImplementation(async path => {
    const model = await new GLTFLoader().parseAsync(JSON.stringify({
      asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [] }],
    }), '');
    model.scene.name = path.includes(home) ? 'HomeCourt' : path.includes(away) ? 'AwayCourt' : 'Studio';
    model.scene.add(field.clone());
    return model;
  });
  vi.spyOn(nodeMaterials, 'createWebGpuLabSkyMaterial').mockResolvedValue(new THREE.MeshBasicMaterial());
  vi.spyOn(nodeMaterials, 'createWebGpuLabGridMaterial').mockResolvedValue(new THREE.MeshStandardMaterial());

  const draws: Array<THREE.RenderTarget | null> = [];
  vi.mocked(pipelines[0].postProcessing.render).mockImplementation(() => {
    draws.push(mockRenderer.getRenderTarget());
  });
  await backend.loadArena(home, 'shenzhen_bay_sports_center_gymnasium');
  await backend.prewarmSceneAsync();
  draw(home);
  const court = mockScene.getObjectByName('HomeCourt');
  const studio = mockScene.getObjectByName('Studio');
  expect(court).toBeDefined();
  expect(studio).toBeDefined();
  expect(backend.hasPresentedFrame()).toBe(true);
  draws.length = 0;

  const suspend = async (arena: string) => {
    await backend.loadArena(arena, 'shenzhen_bay_sports_center_gymnasium');
    const started = deferred(), linked = deferred();
    vi.mocked(mockRenderer.compileAsync).mockImplementationOnce(() => {
      started.resolve();
      return linked.promise;
    });
    const task = backend.prewarmSceneAsync();
    await started.promise;
    expect(backend.hasPresentedFrame()).toBe(false);
    expect(mockRenderer.getRenderTarget()).toBeNull();
    return async () => { linked.resolve(); await task; };
  };
  const finishAway = await suspend(away);
  const finishLab = await suspend('lab_flat');
  // Returning to the already-compiled home arena hits prewarmCache without re-running compileAsync.
  const compilesBeforeReturn = vi.mocked(mockRenderer.compileAsync).mock.calls.length;
  await backend.loadArena(home, 'shenzhen_bay_sports_center_gymnasium');
  await backend.prewarmSceneAsync();
  expect(vi.mocked(mockRenderer.compileAsync).mock.calls.length).toBe(compilesBeforeReturn);
  await finishAway();
  draw(home);
  await finishLab();
  draw(home);
  expect(draws).toEqual([null, null, null]);
  expect(backend.hasPresentedFrame()).toBe(true);
  expect(backend.getStats().activeArenaId).toBe(home);
  expect(mockScene.getObjectByName('HomeCourt')).toBe(court);
  expect(mockScene.getObjectByName('Studio')).toBe(studio);
  expect(court?.parent?.visible).toBe(true);
  expect(studio?.parent?.visible).toBe(true);
  expect(mockScene.getObjectByName('AwayCourt')).toBeUndefined();
  expect(mockScene.getObjectByName('LabSkyDome')).toBeUndefined();
  expect(decode).toHaveBeenCalledTimes(3);
});

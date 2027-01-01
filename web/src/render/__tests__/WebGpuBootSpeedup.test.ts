import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RENDER_QUALITY, type RenderFrameState } from '@/contracts';
import {
  compileObservations, pipelines, mockScene, mockRenderer,
  mockScenePassSizeCalls, mockScenePassPixelRatioCalls, mockScenePassRt, resetWebGpuFixture,
} from '../three/__tests__/webGpuFixture';
import { createMockCanvas } from '../three/__tests__/mockCanvas';
import { ArenaEnvironmentAndLighting } from '../ArenaEnvironmentAndLighting';
import { ArenaSceneManager } from '../ArenaSceneManager';
import { AssetModelLoader } from '../AssetModelLoader';
import { MAX_PROP_COMPILE_BATCH_NODES, ThreeJsRenderBackend } from '../ThreeJsRenderBackend';
import { createSampleFrame } from './renderFrameFixture';

function drawViewport(backend: ThreeJsRenderBackend, quality: RenderFrameState['quality']): void {
  backend.render({ ...createSampleFrame(''), robots: [], projectiles: [], quality });
}

const projectilePools = [
  'ProjectileFlyingBalls', 'ProjectileRestingBalls', 'ProjectileMotionStreaks',
  'ProjectileLuminous42mmFlyingBalls', 'ProjectileLuminous42mmRestingBalls',
  'ProjectileHeavy42mmFlyingBalls', 'ProjectileHeavy42mmRestingBalls', 'ProjectileHeavy42mmMotionStreaks',
];

describe('ThreeJsRenderBackend WebGPU preparation and presentation', () => {
  const origNavigatorGpuDescriptor = Object.getOwnPropertyDescriptor(navigator, 'gpu');
  const origRaf = globalThis.requestAnimationFrame;

  beforeEach(resetWebGpuFixture);

  afterEach(() => {
    vi.restoreAllMocks();
    if (origNavigatorGpuDescriptor) {
      Object.defineProperty(navigator, 'gpu', origNavigatorGpuDescriptor);
    } else {
      delete (navigator as unknown as Record<string, unknown>).gpu;
    }
    globalThis.requestAnimationFrame = origRaf;
  });

  it('freezes the latest viewport, redrawing only after the original draw tick', async () => {
    Object.defineProperty(navigator, 'gpu', { configurable: true, value: {} });
    const backend = new ThreeJsRenderBackend({ preferredBackend: 'three-webgpu' });
    const drawImage = vi.fn();
    const target = Object.assign(createMockCanvas(), {
      width: 1, height: 1, getContext: () => ({ drawImage }),
    });
    const canvas = createMockCanvas();
    canvas.toDataURL = vi.fn(() => 'data:image/png;base64,AA==');
    await backend.init(canvas, DEFAULT_RENDER_QUALITY);
    try {
      const render = vi.mocked(pipelines[0].postProcessing.render);
      expect(backend.drawLastFrameToCanvas(target)).toBe(false);
      expect(backend.captureFreezeFrameDataUrl()).toBeNull();

      drawViewport(backend, DEFAULT_RENDER_QUALITY);
      expect(backend.drawLastFrameToCanvas(target)).toBe(true);
      expect(drawImage).toHaveBeenCalledWith(canvas, 0, 0, canvas.width, canvas.height);
      expect(target.width).toBe(canvas.width);
      expect(target.height).toBe(canvas.height);
      expect(render).toHaveBeenCalledOnce();

      await Promise.resolve();
      expect(backend.captureFreezeFrameDataUrl('image/png', 0.8)).toBe('data:image/png;base64,AA==');
      expect(canvas.toDataURL).toHaveBeenCalledWith('image/png', 0.8);
      expect(render).toHaveBeenCalledTimes(2);

      render.mockImplementationOnce(() => { throw new Error('device unavailable'); });
      expect(backend.drawLastFrameToCanvas(target)).toBe(false);
      expect(drawImage).toHaveBeenCalledOnce();
    } finally {
      backend.dispose();
    }
    expect(backend.drawLastFrameToCanvas(target)).toBe(false);
    expect(backend.captureFreezeFrameDataUrl()).toBeNull();
  });

  it('retains the WebGPU passes when a new drawing buffer size is the only change', async () => {
    Object.defineProperty(navigator, 'gpu', { configurable: true, value: {} });
    globalThis.requestAnimationFrame = cb => { cb(0); return 1; };
    const backend = new ThreeJsRenderBackend({ preferredBackend: 'three-webgpu' });
    await backend.init(createMockCanvas(), DEFAULT_RENDER_QUALITY);
    const before = pipelines[0];
    const scaled = { ...DEFAULT_RENDER_QUALITY, renderScale: 0.75 };
    await backend.prepareQuality(scaled, new AbortController().signal);
    backend.setQuality(scaled);
    drawViewport(backend, scaled);
    expect(pipelines).toHaveLength(1);
    expect(before.postProcessing.render).toHaveBeenCalledOnce();
    expect(before.warm).not.toHaveBeenCalled();
    backend.dispose();
  });

  it('restores the live target while the next MSAA layout is still compiling', async () => {
    Object.defineProperty(navigator, 'gpu', { configurable: true, value: {} });
    globalThis.requestAnimationFrame = cb => { cb(0); return 1; };
    const backend = new ThreeJsRenderBackend({ preferredBackend: 'three-webgpu' });
    await backend.init(createMockCanvas(), { ...DEFAULT_RENDER_QUALITY, msaa: false });
    const live = pipelines[0];
    const scene = mockScene;
    const objects = Array.from({ length: 9 }, () => new THREE.Mesh());
    scene.add(...objects);
    const renderer = mockRenderer;
    const { toneMapping, outputColorSpace } = renderer;
    const cancel = new AbortController();
    let finish!: () => void;
    let started!: () => void;
    const inProgress = new Promise<void>(resolve => { started = resolve; });
    let active: THREE.Mesh[] = [];
    const compile = vi.spyOn(renderer, 'compileAsync').mockImplementation(() => new Promise<void>(resolve => {
      active = objects.filter(node => node.layers.mask !== 0 && !node.frustumCulled);
      finish = resolve;
      started();
      expect(renderer.getRenderTarget()?.samples).toBe(4);
      expect(renderer.toneMapping).toBe(THREE.NoToneMapping);
    }));
    const preparing = backend.prepareQuality({ ...DEFAULT_RENDER_QUALITY, msaa: true }, cancel.signal);
    await inProgress;
    expect(active.length).toBeGreaterThan(0);
    expect(active.length).toBeLessThan(objects.length);
    expect(objects.every(node => node.layers.mask === 1 && node.frustumCulled)).toBe(true);
    expect(renderer.getRenderTarget()).toBeNull();
    expect(renderer.toneMapping).toBe(toneMapping);
    expect(renderer.outputColorSpace).toBe(outputColorSpace);
    cancel.abort();
    finish();
    await preparing;
    expect(compile).toHaveBeenCalledOnce();
    drawViewport(backend, { ...DEFAULT_RENDER_QUALITY, msaa: false });
    expect(live.postProcessing.render).toHaveBeenCalledOnce();
    expect(pipelines[1].disposeResources).toHaveBeenCalledOnce();
    expect(live.disposeResources).not.toHaveBeenCalled();
    backend.dispose();
  });

  it('warms WebGPU offscreen, refreshes every shadow binding once and handles rejected queue submissions', async () => {
    Object.defineProperty(navigator, 'gpu', { configurable: true, value: {} });
    globalThis.requestAnimationFrame = cb => { cb(0); return 1; };
    const backend = new ThreeJsRenderBackend({ preferredBackend: 'three-webgpu' });
    const lost = vi.fn();
    backend.onDeviceLost(lost);
    await backend.init(createMockCanvas(), DEFAULT_RENDER_QUALITY);
    const before = pipelines[0];
    const ultra = { ...DEFAULT_RENDER_QUALITY, preset: 'ultra' as const, renderScale: 1.25 };
    const texture = { isDepthTexture: true, version: 1 };
    const target = () => {
      const binding = { isSampledTexture: true, texture, generation: 1 };
      return { binding, getBindings: () => [{ bindings: [binding] }] };
    };
    const visible = target(), offCamera = target();
    const nodes = mockRenderer._nodes;
    expect(nodes.needsRefresh(visible)).toBe(false);
    await backend.prepareQuality(ultra, new AbortController().signal);
    drawViewport(backend, DEFAULT_RENDER_QUALITY);
    expect(before.postProcessing.render).toHaveBeenCalledOnce();
    expect(pipelines[1].postProcessing.render).not.toHaveBeenCalled();
    // The reflection camera can see the old map until the main shadow draw.
    expect(nodes.needsRefresh(visible)).toBe(false);
    texture.version++;
    expect(nodes.needsRefresh(visible)).toBe(true);
    visible.binding.generation = texture.version;
    expect(nodes.needsRefresh(visible)).toBe(false);
    backend.setQuality(ultra);
    expect(nodes.needsRefresh(offCamera)).toBe(true);
    drawViewport(backend, ultra);
    expect(pipelines[1].postProcessing.render).toHaveBeenCalledOnce();
    expect(before.postProcessing.render).toHaveBeenCalledOnce();
    expect(pipelines[1].smaaEnabled).toBe(true);
    expect(pipelines[1].warm).toHaveBeenCalledWith(1600, 900, 1.25);
    const device = mockRenderer.backend.device;
    const dispose = vi.spyOn(device, 'removeEventListener');
    const event = Object.assign(new Event('uncapturederror'), { error: new Error('invalid command buffer') });
    device.dispatchEvent(event);
    device.dispatchEvent(event);
    expect(lost).toHaveBeenCalledOnce();
    expect(lost.mock.calls[0][0].message).toBe('invalid command buffer');
    expect(backend.hasPresentedFrame()).toBe(false);
    backend.dispose();
    expect(dispose).toHaveBeenCalledWith('uncapturederror', expect.any(Function));
  });

  it('FIX #1: prewarmSceneAsync binds PassNode HalfFloatType (rgba16float) RenderTarget, preserves all lights & RobotsRoot, and restores state cleanly', async () => {
    Object.defineProperty(navigator, 'gpu', {
      configurable: true,
      value: { requestAdapter: vi.fn() },
    });
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });

    let releaseAssets!: () => void;
    const bootAssetsReady = new Promise<void>((resolve) => { releaseAssets = resolve; });
    const loadHdr = vi.spyOn(AssetModelLoader.prototype, 'loadHdr').mockResolvedValue(null);
    const backend = new ThreeJsRenderBackend({ preferredBackend: 'three-webgpu', bootAssetsReady });
    const init = backend.init(createMockCanvas(), { ...DEFAULT_RENDER_QUALITY, msaa: true });
    await vi.waitFor(() => expect(mockScenePassRt).not.toBeNull());
    expect(loadHdr).not.toHaveBeenCalled();
    releaseAssets();
    await init;
    expect(loadHdr).toHaveBeenCalledTimes(1);

    // Populate synthetic ArenaRoot, PropsRoot (with embedded PointLight), and RobotsRoot meshes
    const scene = mockScene;
    const arenaRoot = scene.getObjectByName('ArenaRoot')!;
    const propsRoot = scene.getObjectByName('PropsRoot')!;
    const robotsRoot = scene.getObjectByName('RobotsRoot')!;

    const fieldGroup = new THREE.Group();
    fieldGroup.name = 'field';
    const fieldMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
    fieldMesh.name = 'CourtMesh';
    fieldGroup.add(fieldMesh);

    const decalGroup = new THREE.Group();
    decalGroup.name = 'FloorPrintDecals';
    const decalMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshStandardMaterial());
    decalMesh.name = 'FloorPrintMesh';
    decalGroup.add(decalMesh);
    arenaRoot.add(fieldGroup, decalGroup);

    const propMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
    propMesh.name = 'BasePropMesh';
    const chamberLamp = new THREE.PointLight(0xfff0dd, 0, 1.25, 2.0);
    chamberLamp.name = 'StationChamberLamp_Red';
    propsRoot.add(propMesh, chamberLamp);

    const robotMesh = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), new THREE.MeshStandardMaterial());
    robotMesh.name = 'HeroRobotMesh';
    robotsRoot.add(robotMesh);

    const stageLabels: string[] = [];
    const waitForHdr = vi.spyOn(ArenaEnvironmentAndLighting.prototype, 'waitForInitialHdrReady');
    await backend.prewarmSceneAsync({
      coldBoot: true,
      onStage: (_frac, label) => stageLabels.push(label),
    });
    expect(waitForHdr).toHaveBeenCalledWith(800);
    const post = pipelines[0];
    expect(post.postProcessing.render).toHaveBeenCalledTimes(1);
    expect(stageLabels.slice(-2)).toEqual(['预热后处理管线', '渲染管线预热完成']);

    // PassNode renderTarget must be pre-sized BEFORE compileAsync
    expect(mockScenePassSizeCalls.length).toBeGreaterThanOrEqual(1);
    expect(mockScenePassSizeCalls[0]).toEqual({ w: 1280, h: 720 });
    expect(mockScenePassPixelRatioCalls.length).toBeGreaterThanOrEqual(1);

    // Field, floor decals, props, robots, and the six pooled projectile meshes.
    expect(compileObservations.length).toBe(5);
    const compiledMeshes = new Set<string>();
    for (const obs of compileObservations) {
      // Compiles this.scene directly with PassNode's rgba16float HalfFloatType + depthTexture + 4x MSAA target
      expect(obs.compiledRootIsScene).toBe(true);
      expect(obs.renderTarget).toBe(mockScenePassRt);
      expect(obs.renderTargetType).toBe(THREE.HalfFloatType);
      expect(obs.renderTargetSamples).toBe(4);
      expect(obs.hasDepthTexture).toBe(true);
      // Matches PostProcessing.render() linear HDR output state
      expect(obs.toneMapping).toBe(THREE.NoToneMapping);
      expect(obs.outputColorSpace).toBe(THREE.LinearSRGBColorSpace);
      // StationChamberLamp_Red inside PropsRoot MUST stay visible across EVERY batch!
      expect(obs.visibleLightNames).toContain('StationChamberLamp_Red');
      // frustumCulled temporarily disabled to bypass three@0.175.0 stale _frustum bug
      expect(obs.frustumCulledFlags.every((f) => f === false)).toBe(true);
      for (const m of obs.visibleMeshNames) compiledMeshes.add(m);
    }

    expect(compiledMeshes).toEqual(
      new Set(['CourtMesh', 'FloorPrintMesh', 'BasePropMesh', 'HeroRobotMesh', ...projectilePools]),
    );
    expect(stageLabels).toContain('编译战车着色器管线');

    // Renderer state & mesh visibility/frustumCulled MUST be restored cleanly after prewarm
    const renderer = mockRenderer;
    expect(renderer.getRenderTarget()).toBeNull();
    expect(renderer.toneMapping).toBe(THREE.ACESFilmicToneMapping);
    expect(renderer.outputColorSpace).toBe(THREE.SRGBColorSpace);
    expect(fieldGroup.visible).toBe(true);
    expect(decalGroup.visible).toBe(true);
    expect(propMesh.visible).toBe(true);
    expect(robotsRoot.visible).toBe(true);
    expect(fieldMesh.frustumCulled).toBe(true);
    expect(robotMesh.frustumCulled).toBe(true);

    backend.dispose();
  });

  it('reuses the venue and robot pipelines when switching fields', async () => {
    Object.defineProperty(navigator, 'gpu', {
      configurable: true,
      value: { requestAdapter: vi.fn() },
    });
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    const gpuBackend = new ThreeJsRenderBackend({ preferredBackend: 'three-webgpu' });
    await gpuBackend.init(createMockCanvas(), { ...DEFAULT_RENDER_QUALITY, msaa: true });
    const scene = mockScene;
    const arenaRoot = scene.getObjectByName('ArenaRoot')!;
    const venueRoot = scene.getObjectByName('VenueRoot')!;
    const robotsRoot = scene.getObjectByName('RobotsRoot')!;

    const fieldMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
    fieldMesh.name = 'Court7v7';
    arenaRoot.add(fieldMesh);
    const venueMesh = new THREE.Mesh(new THREE.BoxGeometry(2, 1, 2), new THREE.MeshStandardMaterial());
    venueMesh.name = 'StudioVenue';
    venueRoot.add(venueMesh);
    const robotMesh = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), new THREE.MeshStandardMaterial());
    robotMesh.name = 'WheelLeg';
    robotsRoot.add(robotMesh);

    // Initial boot includes the projectile pools shared by all arenas.
    compileObservations.length = 0;
    await gpuBackend.prewarmSceneAsync();
    const pass1Meshes = new Set(compileObservations.flatMap((o) => o.visibleMeshNames));
    expect(pass1Meshes).toEqual(new Set(['Court7v7', 'StudioVenue', 'WheelLeg', ...projectilePools]));

    // Pass 2 (cached 7V7 -> 3V3 switch with reused VenueRoot & unchanged RobotsRoot):
    // ONLY compiles the new ArenaRoot mesh — skips VenueRoot & RobotsRoot!
    vi.spyOn(ArenaSceneManager.prototype, 'wasLastVenueReused').mockReturnValue(true);
    arenaRoot.clear();
    const field3v3 = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
    field3v3.name = 'Court3v3';
    arenaRoot.add(field3v3);

    compileObservations.length = 0;
    await gpuBackend.prewarmSceneAsync();
    const pass2Meshes = new Set(compileObservations.flatMap((o) => o.visibleMeshNames));
    expect(pass2Meshes).toEqual(new Set(['Court3v3']));

    gpuBackend.dispose();
  });

  it('prewarmSceneAsync coalesces 7V7 props into ~3-4 batches and emits ONLY human-readable labels with ZERO internal scene graph names', async () => {
    Object.defineProperty(navigator, 'gpu', {
      configurable: true,
      value: { requestAdapter: vi.fn() },
    });
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });

    const backend = new ThreeJsRenderBackend({ preferredBackend: 'three-webgpu' });
    await backend.init(createMockCanvas(), { ...DEFAULT_RENDER_QUALITY, msaa: true });

    const scene = mockScene;
    const arenaRoot = scene.getObjectByName('ArenaRoot')!;
    const venueRoot = scene.getObjectByName('VenueRoot')!;
    const propsRoot = scene.getObjectByName('PropsRoot')!;
    const robotsRoot = scene.getObjectByName('RobotsRoot')!;

    const fieldGroup = new THREE.Group();
    fieldGroup.name = 'field';
    fieldGroup.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial()));
    const perimeterGroup = new THREE.Group();
    perimeterGroup.name = 'perimeter';
    perimeterGroup.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial()));
    const decalsMesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshStandardMaterial());
    decalsMesh.name = 'FloorPrintDecals';
    arenaRoot.add(fieldGroup, perimeterGroup, decalsMesh);

    const venueMesh = new THREE.Mesh(new THREE.BoxGeometry(2, 1, 2), new THREE.MeshStandardMaterial());
    venueMesh.name = 'VenueGrandstand';
    venueRoot.add(venueMesh);

    const lamp = new THREE.PointLight(0xfff0dd, 0, 1.25, 2.0);
    lamp.name = 'StationChamberLamp_Red';
    propsRoot.add(lamp);
    // Realistic 7V7 prop count (~58 wrappers) should coalesce into 4 smooth batches instead of 10 tiny ones
    for (let i = 0; i < 58; i += 1) {
      const wrapper = new THREE.Group();
      wrapper.name = `PropGroup_${i}`;
      wrapper.add(new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), new THREE.MeshStandardMaterial()));
      propsRoot.add(wrapper);
    }

    const robotMesh = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), new THREE.MeshStandardMaterial());
    robotMesh.name = 'Robot_3';
    robotsRoot.add(robotMesh);

    const customInternalGroup = new THREE.Group();
    customInternalGroup.name = 'InternalDebugRoot';
    customInternalGroup.add(new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.1, 0.1), new THREE.MeshStandardMaterial()));
    scene.add(customInternalGroup);

    const stages: Array<{ fraction: number; label: string; file?: string }> = [];
    await backend.prewarmSceneAsync({
      onStage: (fraction, label, file) => stages.push({ fraction, label, file }),
    });

    const expectedPropBatches = Math.ceil(58 / MAX_PROP_COMPILE_BATCH_NODES);
    expect(expectedPropBatches).toBeGreaterThanOrEqual(3);
    expect(expectedPropBatches).toBeLessThanOrEqual(4);

    const propStages = stages.filter((s) => s.label === '编译赛场道具着色器');
    expect(propStages).toHaveLength(expectedPropBatches);
    expect(propStages[0].file).toBe(`编译赛场道具材质 · 1 / ${expectedPropBatches}`);
    expect(propStages[propStages.length - 1].file).toBe(
      `编译赛场道具材质 · ${expectedPropBatches} / ${expectedPropBatches}`,
    );

    const allFiles = stages.map((s) => s.file ?? '');
    const allLabels = stages.map((s) => s.label);
    expect(allFiles).toContain('编译赛场几何与贴图');
    expect(allFiles).toContain('编译围栏与结构材质');
    expect(allFiles).toContain('上传赛场地贴与贴花');
    expect(allFiles).toContain('编译体育馆光照管线');
    expect(allFiles).toContain('编译战车材质管线');

    // Strictly ZERO internal Three.js scene graph names leaked into ANY stageLabel or currentFile!
    const internalNameRe = /PropsRoot|VenueRoot|RobotsRoot|ArenaRoot|FloorPrintDecals|PropGroup_|InternalDebugRoot|\[\d+\/\d+\]/i;
    for (const text of [...allLabels, ...allFiles]) {
      expect(text).not.toMatch(internalNameRe);
    }

    backend.dispose();
  });
});

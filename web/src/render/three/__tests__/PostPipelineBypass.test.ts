import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RENDER_QUALITY, type RenderQualityConfig } from '@/contracts';
import { displayRenderQuality } from '@/app/UserPreferencesStore';
import {
  compileObservations, mockRenderer, pipelines, resetWebGpuFixture,
} from './webGpuFixture';
import { AssetModelLoader } from '../../AssetModelLoader';
import { shouldUsePostPipeline } from '../../PostProcessingSettings';
import { ThreeJsRenderBackend } from '../../ThreeJsRenderBackend';
import * as nodeMaterials from '../../WebGpuNodeMaterials';
import { createSampleFrame } from '../../__tests__/renderFrameFixture';
import { createMockCanvas } from './mockCanvas';

const mobileLowQuality = (): RenderQualityConfig => displayRenderQuality(true, undefined, 2);

describe('shouldUsePostPipeline predicate', () => {
  it('bypasses post-processing for mobile default Low and desktop bloom-off defaults', () => {
    const mobileLow = mobileLowQuality();
    expect(mobileLow.bloom).toBe(false);
    expect(shouldUsePostPipeline(mobileLow)).toBe(false);

    expect(shouldUsePostPipeline({ ...DEFAULT_RENDER_QUALITY, bloom: false })).toBe(false);
    expect(shouldUsePostPipeline({ ...DEFAULT_RENDER_QUALITY, preset: 'ultra', msaa: false, bloom: false })).toBe(false);
    expect(shouldUsePostPipeline({
      ...mobileLow,
      mainImaging: { ...mobileLow.mainImaging, exposureEv: -0.75 },
    })).toBe(false);
    expect(shouldUsePostPipeline(DEFAULT_RENDER_QUALITY, DEFAULT_RENDER_QUALITY.aimbotImaging, true)).toBe(false);
    expect(shouldUsePostPipeline({
      ...DEFAULT_RENDER_QUALITY, mainImaging: DEFAULT_RENDER_QUALITY.aimbotImaging, bloom: true,
    })).toBe(false);
  });

  it('enables post-processing for bloom, Ultra MSAA SMAA, or explicit custom ISP grading', () => {
    const mobileLow = mobileLowQuality();
    expect(shouldUsePostPipeline(DEFAULT_RENDER_QUALITY)).toBe(true);
    expect(shouldUsePostPipeline({ ...mobileLow, bloom: true })).toBe(true);
    expect(shouldUsePostPipeline({ ...DEFAULT_RENDER_QUALITY, preset: 'ultra', msaa: true, bloom: false })).toBe(true);

    expect(shouldUsePostPipeline({
      ...mobileLow,
      mainImaging: { ...mobileLow.mainImaging, contrast: 1.2 },
    })).toBe(true);
    expect(shouldUsePostPipeline({
      ...mobileLow,
      mainImaging: { ...mobileLow.mainImaging, saturation: 1.35 },
    })).toBe(true);
    expect(shouldUsePostPipeline({
      ...mobileLow,
      mainImaging: { ...mobileLow.mainImaging, gamma: 1.25 },
    })).toBe(true);
    expect(shouldUsePostPipeline({
      ...mobileLow,
      mainImaging: { ...mobileLow.mainImaging, temperature: 0.1 },
    })).toBe(true);
    expect(shouldUsePostPipeline({
      ...mobileLow,
      mainImaging: { ...mobileLow.mainImaging, tint: -0.08 },
    })).toBe(true);
    expect(shouldUsePostPipeline({
      ...mobileLow,
      mainImaging: { ...mobileLow.mainImaging, ispProfile: 'fpv-link', saturation: 1.35, temperature: 0.047 },
    })).toBe(true);
  });
});

describe('WebGPU ThreePostPipeline bypass and toggle lifecycle', () => {
  beforeEach(() => {
    resetWebGpuFixture();
    vi.stubGlobal('navigator', { gpu: {}, userAgent: 'vitest' });
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 1; });
    vi.spyOn(AssetModelLoader.prototype, 'loadHdr').mockResolvedValue(null);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function draw(backend: ThreeJsRenderBackend, quality: RenderQualityConfig) {
    backend.render({ ...createSampleFrame(''), robots: [], projectiles: [], quality });
  }

  it('bypasses PostProcessing/BloomNode/RCAS on mobile default Low and prewarms direct render cleanly', async () => {
    const low = mobileLowQuality();
    const backend = new ThreeJsRenderBackend({ preferredBackend: 'three-webgpu' });
    const canvas = createMockCanvas();
    canvas.toDataURL = vi.fn(() => 'data:image/jpeg;base64,AA==');
    await backend.init(canvas, low);
    try {
      expect(pipelines).toHaveLength(0);
      expect(nodeMaterials.createWebGpuPostSharpPipeline).not.toHaveBeenCalled();

      const scene = (backend as unknown as { scene: THREE.Scene }).scene;
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial());
      mesh.name = 'MobileCourt';
      scene.getObjectByName('ArenaRoot')!.add(mesh);

      const stages: string[] = [];
      await backend.prewarmSceneAsync({ onStage: (_f, label) => stages.push(label) });
      expect(stages).not.toContain('预热后处理管线');
      expect(stages.at(-1)).toBe('渲染管线预热完成');
      expect(compileObservations.length).toBeGreaterThan(0);
      expect(compileObservations[0].renderTarget).toBeNull();
      expect(compileObservations[0].toneMapping).toBe(THREE.CustomToneMapping);
      expect(compileObservations[0].outputColorSpace).toBe(THREE.SRGBColorSpace);

      const renderSpy = vi.mocked((mockRenderer as unknown as { render: ReturnType<typeof vi.fn> }).render);
      expect(renderSpy).not.toHaveBeenCalled();

      draw(backend, low);
      expect(renderSpy).toHaveBeenCalledTimes(1);
      expect(pipelines).toHaveLength(0);

      // Freeze-frame redraw after draw tick also uses direct render without touching post pipeline.
      await Promise.resolve();
      expect(backend.captureFreezeFrameDataUrl()).toBe('data:image/jpeg;base64,AA==');
      expect(renderSpy).toHaveBeenCalledTimes(2);
      expect(pipelines).toHaveLength(0);

      mesh.geometry.dispose();
      mesh.material.dispose();
    } finally {
      backend.dispose();
    }
  });

  it('transitions cleanly across bloom: false -> true -> false via prepareQuality and setQuality', async () => {
    const low = mobileLowQuality();
    const high: RenderQualityConfig = { ...DEFAULT_RENDER_QUALITY, preset: 'high', bloom: true, msaa: true };
    const backend = new ThreeJsRenderBackend({ preferredBackend: 'three-webgpu' });
    await backend.init(createMockCanvas(), low);
    try {
      const directRender = vi.mocked((mockRenderer as unknown as { render: ReturnType<typeof vi.fn> }).render);
      draw(backend, low);
      expect(directRender).toHaveBeenCalledTimes(1);
      expect(pipelines).toHaveLength(0);

      // 1. Leave bypass via prepareQuality -> setQuality
      await backend.prepareQuality(high, new AbortController().signal);
      expect(pipelines).toHaveLength(1);
      expect(pipelines[0].bloomEnabled).toBe(true);
      // Still presenting bypassed direct render until commit()
      draw(backend, low);
      expect(directRender).toHaveBeenCalledTimes(2);
      expect(pipelines[0].postProcessing.render).not.toHaveBeenCalled();

      backend.setQuality(high);
      draw(backend, high);
      expect(pipelines[0].postProcessing.render).toHaveBeenCalledTimes(1);
      expect(directRender).toHaveBeenCalledTimes(2);

      // 2. Re-enter bypass via prepareQuality -> setQuality (must NOT allocate a new post pipeline!)
      await backend.prepareQuality(low, new AbortController().signal);
      expect(pipelines).toHaveLength(1);
      backend.setQuality(low);
      draw(backend, low);
      expect(directRender).toHaveBeenCalledTimes(3);
      expect(pipelines[0].postProcessing.render).toHaveBeenCalledTimes(1);

      await Promise.resolve();
      expect(pipelines[0].disposeResources).toHaveBeenCalledTimes(1);
    } finally {
      backend.dispose();
    }
  });

  it('renders directly without black frame during async bloom: false -> true toggle and cancels stale init on rapid revert', async () => {
    const low = mobileLowQuality();
    const bloomOn: RenderQualityConfig = { ...low, bloom: true };
    let resolvePost!: (pipeline: nodeMaterials.WebGpuPostSharpPipelineHandle) => void;
    const stalePipeline: nodeMaterials.WebGpuPostSharpPipelineHandle = {
      postProcessing: { render: vi.fn(), dispose: vi.fn() },
      scenePass: { dispose: vi.fn() },
      warm: vi.fn(),
      disposeResources: vi.fn(),
      bloomStrengthUniform: { value: 0.068 },
      bloomThresholdUniform: { value: 2.55 },
      bloomRadiusUniform: { value: 0.16 },
      contrastUniform: { value: 1 },
      saturationUniform: { value: 1 },
      gammaUniform: { value: 1 },
      temperatureUniform: { value: 0 },
      tintUniform: { value: 0 },
      exposureUniform: { value: 1 },
      sharpnessUniform: { value: 0.26 },
      bloomEnabled: true,
      msaaEnabled: false,
      smaaEnabled: false,
    };
    const backend = new ThreeJsRenderBackend({ preferredBackend: 'three-webgpu' });
    await backend.init(createMockCanvas(), low);
    try {
      const directRender = vi.mocked((mockRenderer as unknown as { render: ReturnType<typeof vi.fn> }).render);

      vi.mocked(nodeMaterials.createWebGpuPostSharpPipeline).mockImplementationOnce(
        () => new Promise((resolve) => { resolvePost = resolve; }),
      );

      backend.setQuality(bloomOn);
      // Before async WebGPU post pipeline finishes, draw() falls back to direct render (zero black frame).
      draw(backend, bloomOn);
      expect(directRender).toHaveBeenCalledTimes(1);

      // Rapidly revert to bloom: false while post pipeline init is still in-flight.
      backend.setQuality(low);
      resolvePost(stalePipeline);
      await Promise.resolve();
      await Promise.resolve();

      expect(stalePipeline.disposeResources).toHaveBeenCalledTimes(1);
      draw(backend, low);
      expect(directRender).toHaveBeenCalledTimes(2);
      expect(stalePipeline.postProcessing.render).not.toHaveBeenCalled();
    } finally {
      backend.dispose();
    }
  });

  it('builds WebGPU post pipeline with bloomEnabled=false when Ultra MSAA SMAA runs without bloom', async () => {
    const ultraNoBloom: RenderQualityConfig = {
      ...DEFAULT_RENDER_QUALITY,
      preset: 'ultra',
      msaa: true,
      bloom: false,
    };
    const backend = new ThreeJsRenderBackend({ preferredBackend: 'three-webgpu' });
    await backend.init(createMockCanvas(), ultraNoBloom);
    try {
      expect(pipelines).toHaveLength(1);
      expect(pipelines[0].smaaEnabled).toBe(true);
      expect(pipelines[0].bloomEnabled).toBe(false);
    } finally {
      backend.dispose();
    }
  });
});

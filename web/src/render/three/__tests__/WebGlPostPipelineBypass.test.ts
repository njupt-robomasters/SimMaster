import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RENDER_QUALITY, type RenderQualityConfig } from '@/contracts';
import { displayRenderQuality } from '@/app/UserPreferencesStore';
import { AssetModelLoader } from '../../AssetModelLoader';
import { ThreeJsRenderBackend } from '../../ThreeJsRenderBackend';
import * as webGlPostMod from '../../WebGlPostPipeline';
import { createSampleFrame } from '../../__tests__/renderFrameFixture';
import { createMockCanvas } from './mockCanvas';

let lastRenderer: {
  render: ReturnType<typeof vi.fn>;
  compileAsync: ReturnType<typeof vi.fn>;
  toneMapping: THREE.ToneMapping;
  toneMappingExposure: number;
  outputColorSpace: string;
};

vi.mock('three', async () => {
  const actual = await vi.importActual<typeof import('three')>('three');

  class MockWebGLRenderer {
    domElement: HTMLCanvasElement;
    toneMapping: THREE.ToneMapping = actual.ACESFilmicToneMapping;
    toneMappingExposure = 1;
    outputColorSpace = actual.SRGBColorSpace;
    shadowMap = {
      enabled: true,
      type: actual.PCFSoftShadowMap,
      autoUpdate: true,
      needsUpdate: false,
    };
    capabilities = { isWebGL2: true, getMaxAnisotropy: () => 16 };
    info = { render: { calls: 0, triangles: 0 } };
    private pixelRatio = 1;
    private width = 1280;
    private height = 720;
    private clearColor = new actual.Color(0x000000);
    private clearAlpha = 1;
    autoClear = true;

    setPixelRatio = vi.fn((r: number) => { this.pixelRatio = r; });
    getPixelRatio = vi.fn(() => this.pixelRatio);
    setSize = vi.fn((w: number, h: number) => { this.width = w; this.height = h; });
    getSize = vi.fn((target: THREE.Vector2) => target.set(this.width, this.height));
    getDrawingBufferSize = vi.fn((target: THREE.Vector2) =>
      target.set(Math.floor(this.width * this.pixelRatio), Math.floor(this.height * this.pixelRatio)),
    );
    getClearColor = vi.fn((target: THREE.Color) => target.copy(this.clearColor));
    setClearColor = vi.fn((c: THREE.ColorRepresentation, alpha?: number) => {
      this.clearColor.set(c);
      if (alpha !== undefined) this.clearAlpha = alpha;
    });
    getClearAlpha = vi.fn(() => this.clearAlpha);
    setClearAlpha = vi.fn((alpha: number) => { this.clearAlpha = alpha; });
    getRenderTarget = vi.fn(() => null);
    setRenderTarget = vi.fn();
    initTexture = vi.fn();
    compileAsync = vi.fn(async () => {});
    clear = vi.fn();
    render = vi.fn();
    dispose = vi.fn();
    forceContextLoss = vi.fn();
    getContext = vi.fn(() => ({
      getExtension: () => null,
      getParameter: () => 'Mock WebGL2 GPU',
      RENDERER: 0x1f01,
    }));

    constructor(params?: { canvas?: HTMLCanvasElement }) {
      this.domElement = params?.canvas ?? ({} as HTMLCanvasElement);
      lastRenderer = this;
    }
  }

  class MockPMREMGenerator {
    fromScene = vi.fn(() => {
      const tex = new actual.Texture();
      tex.mapping = actual.CubeUVReflectionMapping;
      return { texture: tex, dispose: vi.fn() };
    });
    fromEquirectangular = vi.fn(() => {
      const tex = new actual.Texture();
      tex.mapping = actual.CubeUVReflectionMapping;
      return { texture: tex, dispose: vi.fn() };
    });
    dispose = vi.fn();
  }

  return {
    ...actual,
    WebGLRenderer: MockWebGLRenderer,
    PMREMGenerator: MockPMREMGenerator,
  };
});

const mobileLowQuality = (): RenderQualityConfig => displayRenderQuality(true, undefined, 2);

describe('WebGL2 ThreePostPipeline bypass and toggle lifecycle', () => {
  beforeEach(() => {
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

  it('completely bypasses EffectComposer/UnrealBloomPass/RCAS when bloom is false and toggles false -> true -> false cleanly', async () => {
    const createPostSpy = vi.spyOn(webGlPostMod, 'createWebGlPost');
    const composerRenderSpy = vi.spyOn(EffectComposer.prototype, 'render').mockImplementation(() => {});
    const composerDisposeSpy = vi.spyOn(EffectComposer.prototype, 'dispose');

    const low = mobileLowQuality();
    const bloomOn: RenderQualityConfig = { ...low, bloom: true };
    const backend = new ThreeJsRenderBackend({ preferredBackend: 'three-webgl2' });
    await backend.init(createMockCanvas(), low);
    try {
      // 1. Mobile default Low: zero EffectComposer allocation on init, prewarm, or draw
      expect(createPostSpy).not.toHaveBeenCalled();
      const stages: string[] = [];
      await backend.prewarmSceneAsync({ onStage: (_f, label) => stages.push(label) });
      expect(stages).not.toContain('预热后处理管线');
      expect(stages.at(-1)).toBe('渲染管线预热完成');
      expect(composerRenderSpy).not.toHaveBeenCalled();

      draw(backend, low);
      expect(lastRenderer.render).toHaveBeenCalledTimes(1);
      expect(lastRenderer.toneMapping).toBe(THREE.CustomToneMapping);
      expect(THREE.ShaderChunk.tonemapping_pars_fragment).toContain('vec3 lit = emitterColor(');
      expect(lastRenderer.outputColorSpace).toBe(THREE.SRGBColorSpace);
      expect(composerRenderSpy).not.toHaveBeenCalled();
      expect(createPostSpy).not.toHaveBeenCalled();

      // 2. Toggle bloom: false -> true via setQuality
      backend.setQuality(bloomOn);
      expect(createPostSpy).toHaveBeenCalledTimes(1);
      draw(backend, bloomOn);
      expect(composerRenderSpy).toHaveBeenCalledTimes(1);
      expect(lastRenderer.render).toHaveBeenCalledTimes(1);

      // 3. Toggle bloom: true -> false via setQuality -> disposes EffectComposer and returns to direct render
      backend.setQuality(low);
      expect(composerDisposeSpy).toHaveBeenCalledTimes(1);
      draw(backend, low);
      expect(lastRenderer.render).toHaveBeenCalledTimes(2);
      expect(composerRenderSpy).toHaveBeenCalledTimes(1);

      // 4. Toggle bloom: false -> true -> false via prepareQuality + setQuality
      await backend.prepareQuality(bloomOn, new AbortController().signal);
      expect(createPostSpy).toHaveBeenCalledTimes(2);
      // Warm ran offscreen while live render still draws directly until commit
      const rendersAfterWarm = composerRenderSpy.mock.calls.length;
      backend.setQuality(bloomOn);
      draw(backend, bloomOn);
      expect(composerRenderSpy.mock.calls.length).toBe(rendersAfterWarm + 1);

      await backend.prepareQuality(low, new AbortController().signal);
      expect(createPostSpy).toHaveBeenCalledTimes(2); // No new EffectComposer when preparing bypass!
      backend.setQuality(low);
      expect(composerDisposeSpy).toHaveBeenCalledTimes(2);
      draw(backend, low);
      expect(lastRenderer.render).toHaveBeenCalledTimes(3);
    } finally {
      backend.dispose();
    }
  });

  it('disables UnrealBloomPass and RCAS inside EffectComposer when bloomStrength or rcasSharpness is zero', () => {
    const addPassSpy = vi.spyOn(EffectComposer.prototype, 'addPass');
    const renderer = new THREE.WebGLRenderer();
    const post = webGlPostMod.createWebGlPost(
      renderer, new THREE.Scene(), new THREE.PerspectiveCamera(), 640, 360,
      {
        msaaEnabled: false, bloomEnabled: false, bloomStrength: 0,
        bloomRadius: 0.16, bloomThreshold: 2.55, sharpness: 0.26,
      },
    );
    try {
      const addedPasses = addPassSpy.mock.calls.map(([pass]) => pass);
      const bloomPass = addedPasses[1];
      const rcasPass = addedPasses[3];
      expect(bloomPass.enabled).toBe(false);
      expect(rcasPass.enabled).toBe(true);

      post.setImaging({
        bloomStrength: 0,
        bloomThreshold: 2.55,
        gamma: 1,
        saturation: 1,
        contrast: 1.2,
        temperature: 0,
        tint: 0,
        exposure: 1,
        rcasSharpness: 0,
      });
      expect(bloomPass.enabled).toBe(false);
      expect(rcasPass.enabled).toBe(false);

      post.setImaging({
        bloomStrength: 0.068,
        bloomThreshold: 2.55,
        gamma: 1.03,
        saturation: 1.08,
        contrast: 1.035,
        temperature: -0.029,
        tint: 0.012,
        exposure: 1,
        rcasSharpness: 0.26,
      });
      expect(bloomPass.enabled).toBe(true);
      expect(rcasPass.enabled).toBe(true);
    } finally {
      post.dispose();
      renderer.dispose();
    }
  });

  it('uses EffectComposer without bloom when custom ISP color grading is requested with bloom: false', async () => {
    const createPostSpy = vi.spyOn(webGlPostMod, 'createWebGlPost');
    const composerRenderSpy = vi.spyOn(EffectComposer.prototype, 'render').mockImplementation(() => {});
    const gradedNoBloom: RenderQualityConfig = {
      ...DEFAULT_RENDER_QUALITY,
      preset: 'low',
      msaa: false,
      bloom: false,
      mainImaging: { ...DEFAULT_RENDER_QUALITY.mainImaging, contrast: 1.25 },
    };
    const backend = new ThreeJsRenderBackend({ preferredBackend: 'three-webgl2' });
    await backend.init(createMockCanvas(), gradedNoBloom);
    try {
      expect(createPostSpy).toHaveBeenCalledTimes(1);
      expect(createPostSpy.mock.calls[0][5].bloomEnabled).toBe(false);
      draw(backend, gradedNoBloom);
      expect(composerRenderSpy).toHaveBeenCalledTimes(1);
      expect(lastRenderer.render).not.toHaveBeenCalled();
    } finally {
      backend.dispose();
    }
  });
});

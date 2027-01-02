import type * as THREE from 'three';
import { vi } from 'vitest';
import type { PostPipelineOptions } from '../../PostProcessingSettings';
import type { WebGpuPostSharpPipelineHandle } from '../../WebGpuNodeMaterials';

interface CompileObservation {
  compiledRootIsScene: boolean;
  renderTarget: THREE.RenderTarget | null;
  renderTargetType: number | null;
  renderTargetSamples: number | null;
  hasDepthTexture: boolean;
  toneMapping: THREE.ToneMapping;
  outputColorSpace: string;
  visibleMeshNames: string[];
  visibleLightNames: string[];
  frustumCulledFlags: boolean[];
}

export const compileObservations: CompileObservation[] = [];
export const pipelines: WebGpuPostSharpPipelineHandle[] = [];
export let mockScene: THREE.Scene;
export let mockRenderer: {
  compileAsync(scene: THREE.Object3D, camera: THREE.Camera): Promise<void>;
  getRenderTarget(): THREE.RenderTarget | null;
  setRenderTarget(target: THREE.RenderTarget | null): void;
  getMRT(): unknown;
  setMRT(value: unknown): void;
  toneMapping: THREE.ToneMapping;
  outputColorSpace: string;
  backend: { device: EventTarget };
  _nodes: { needsRefresh(object: object): boolean };
};

export const mockScenePassSizeCalls: Array<{ w: number; h: number }> = [];
export const mockScenePassPixelRatioCalls: number[] = [];
export let mockScenePassRt: THREE.RenderTarget | null = null;

export function resetWebGpuFixture(): void {
  compileObservations.length = 0;
  mockScenePassSizeCalls.length = 0;
  mockScenePassPixelRatioCalls.length = 0;
  mockScenePassRt = null;
  pipelines.length = 0;
}

vi.mock('../../WebGpuNodeMaterials', async () => {
  const actual = await vi.importActual<typeof import('../../WebGpuNodeMaterials')>(
    '../../WebGpuNodeMaterials',
  );
  const actualThree = await vi.importActual<typeof import('three')>('three');
  return {
    ...actual,
    createWebGpuPostSharpPipeline: vi.fn(
      async (
        _renderer: unknown,
        _scene: THREE.Scene,
        _camera: THREE.Camera,
        options: PostPipelineOptions,
      ) => {
        const depthTex = new actualThree.DepthTexture(1, 1);
        (depthTex as THREE.DepthTexture & { isRenderTargetTexture?: boolean }).isRenderTargetTexture = true;
        const rt = new actualThree.RenderTarget(1, 1, {
          type: actualThree.HalfFloatType,
          samples: options.msaaEnabled ? 4 : 0,
        });
        rt.depthTexture = depthTex;
        mockScenePassRt = rt;

        let pixelRatio = 1;
        const scenePass = {
          renderTarget: rt,
          setPixelRatio: vi.fn((r: number) => {
            pixelRatio = r;
            mockScenePassPixelRatioCalls.push(r);
          }),
          setSize: vi.fn((w: number, h: number) => {
            mockScenePassSizeCalls.push({ w, h });
            rt.setSize(Math.round(w * pixelRatio), Math.round(h * pixelRatio));
          }),
          getMRT: vi.fn(() => null),
          dispose: vi.fn(() => rt.dispose()),
        };

        mockScene = _scene;
        const pipeline: WebGpuPostSharpPipelineHandle = {
          postProcessing: { render: vi.fn(), dispose: vi.fn() },
          warm: vi.fn(),
          scenePass,
          disposeResources: vi.fn(() => rt.dispose()),
          bloomStrengthUniform: { value: options.bloomStrength },
          bloomThresholdUniform: { value: options.bloomThreshold },
          bloomRadiusUniform: { value: options.bloomRadius },
          contrastUniform: { value: 1 },
          saturationUniform: { value: 1 },
          gammaUniform: { value: 1 },
          temperatureUniform: { value: 0 },
          tintUniform: { value: 0 },
          exposureUniform: { value: 1 },
          sharpnessUniform: { value: options.sharpness },
          bloomEnabled: options.bloomEnabled !== false,
          msaaEnabled: options.msaaEnabled,
          smaaEnabled: !!options.smaaEnabled,
        };
        pipelines.push(pipeline);
        return pipeline;
      },
    ),
  };
});

vi.mock('three/webgpu', async () => {
  const actualThree = await vi.importActual<typeof import('three')>('three');

  class MockWebGPURenderer {
    library = { addToneMapping: vi.fn() };
    domElement: HTMLCanvasElement;
    outputColorSpace = actualThree.SRGBColorSpace;
    toneMapping: THREE.ToneMapping = actualThree.ACESFilmicToneMapping;
    toneMappingExposure = 1;
    shadowMap = { enabled: true, type: actualThree.PCFSoftShadowMap };
    onDeviceLost: ((info: unknown) => void) | null = vi.fn();
    dispose = vi.fn();
    setPixelRatio = vi.fn();
    setSize = vi.fn();
    render = vi.fn();

    private currentRt: THREE.RenderTarget | null = null;
    private currentMrt: unknown = null;

    getRenderTarget = vi.fn(() => this.currentRt);
    setRenderTarget = vi.fn((rt: THREE.RenderTarget | null) => {
      this.currentRt = rt;
    });
    getMRT = vi.fn(() => this.currentMrt);
    setMRT = vi.fn((mrt: unknown) => {
      this.currentMrt = mrt;
    });

    compileAsync = vi.fn(async (obj: THREE.Object3D, _cam: THREE.Camera) => {
      const visibleMeshNames: string[] = [];
      const visibleLightNames: string[] = [];
      const frustumCulledFlags: boolean[] = [];

      const visit = (node: THREE.Object3D) => {
        if (!node.visible) return;
        if ((node as THREE.Light).isLight) {
          visibleLightNames.push(node.name || node.type);
        } else if ((node as THREE.Mesh).isMesh) {
          visibleMeshNames.push(node.name || node.type);
          frustumCulledFlags.push(node.frustumCulled);
        }
        for (const c of node.children) visit(c);
      };
      visit(obj);

      compileObservations.push({
        compiledRootIsScene: (obj as THREE.Scene).isScene === true,
        renderTarget: this.currentRt,
        renderTargetType: this.currentRt?.texture.type ?? null,
        renderTargetSamples: this.currentRt?.samples ?? null,
        hasDepthTexture: Boolean(this.currentRt?.depthTexture),
        toneMapping: this.toneMapping,
        outputColorSpace: this.outputColorSpace,
        visibleMeshNames,
        visibleLightNames,
        frustumCulledFlags,
      });
    });

    _nodes = { needsRefresh: () => false };
    backend = {
      isWebGPUBackend: true,
      context: { unconfigure: vi.fn() },
      device: Object.assign(new EventTarget(), {
        adapterInfo: { description: 'Mock WebGPU Adapter' },
        destroy: vi.fn(),
      }),
    };

    constructor(params?: { canvas?: HTMLCanvasElement }) {
      this.domElement = params?.canvas ?? ({} as HTMLCanvasElement);
      mockRenderer = this;
    }

    async init(): Promise<void> {}
  }

  class MockWebGpuPMREMGenerator {
    fromScene = vi.fn(() => {
      const tex = new actualThree.Texture();
      tex.mapping = actualThree.CubeUVReflectionMapping;
      return { texture: tex, dispose: vi.fn() };
    });
    fromEquirectangular = vi.fn(() => {
      const tex = new actualThree.Texture();
      tex.mapping = actualThree.CubeUVReflectionMapping;
      return { texture: tex, dispose: vi.fn() };
    });
    dispose = vi.fn();
  }

  return {
    WebGPURenderer: MockWebGPURenderer,
    PMREMGenerator: MockWebGpuPMREMGenerator,
  };
});

import * as THREE from 'three';
import type { PostPipelineOptions } from '../PostProcessingSettings';
import type { WebGpuPostSharpPipelineHandle } from '../WebGpuNodeMaterials';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RENDER_QUALITY,
  RobotLedState,
  type IRenderBackend,
  type RenderFrameState,
  type RenderRobotState,
} from '@/contracts';
import { ArenaViewportController } from '@/app/ArenaViewportController';
import type { SimMasterRuntime } from '@/app/SimMasterRuntime';
import type { InputAdapter } from '@/input';
import { useAppStore } from '@/store';
import {
  ArenaEnvironmentAndLighting,
  waitForSceneInitialHdrReady,
  type PmremGeneratorLike,
} from '../ArenaEnvironmentAndLighting';
import { AssetModelLoader, detectWebpSupportOnce } from '../AssetModelLoader';
import {
  MAX_PROP_COMPILE_BATCH_NODES,
  ThreeJsRenderBackend,
  normalizeRenderPropState,
} from '../ThreeJsRenderBackend';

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

const compileObservations: CompileObservation[] = [];
const projectilePools = [
  'ProjectileFlyingBalls', 'ProjectileRestingBalls', 'ProjectileMotionStreaks',
  'ProjectileLuminous42mmFlyingBalls', 'ProjectileLuminous42mmRestingBalls',
  'ProjectileHeavy42mmFlyingBalls', 'ProjectileHeavy42mmRestingBalls', 'ProjectileHeavy42mmMotionStreaks',
];
const mockScenePassSizeCalls: Array<{ w: number; h: number }> = [];
const mockScenePassPixelRatioCalls: number[] = [];
let mockScenePassRt: THREE.RenderTarget | null = null;

vi.mock('../WebGpuNodeMaterials', async () => {
  const actual = await vi.importActual<typeof import('../WebGpuNodeMaterials')>(
    '../WebGpuNodeMaterials',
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

        return {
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
          msaaEnabled: options.msaaEnabled,
          smaaEnabled: !!options.smaaEnabled,
        };
      },
    ),
  };
});

vi.mock('three/webgpu', async () => {
  const actualThree = await vi.importActual<typeof import('three')>('three');

  class MockWebGPURenderer {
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

function createMockCanvas(): HTMLCanvasElement {
  return {
    width: 1280,
    height: 720,
    style: { filter: '' },
    getBoundingClientRect: () => ({ width: 1280, height: 720 }),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    getContext: () => null,
  } as unknown as HTMLCanvasElement;
}

/** Build a valid GLB with an embedded WebP bufferView image and EXT_texture_webp extension. */
function buildGlbWithEmbeddedWebp(webpBytes: Uint8Array, extraLabel = 'mat'): ArrayBuffer {
  const binPad = (4 - (webpBytes.byteLength % 4)) % 4;
  const binLen = webpBytes.byteLength + binPad;

  const gltfJson = {
    asset: { version: '2.0' },
    extensionsUsed: ['EXT_texture_webp'],
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: `${extraLabel}_node`, mesh: 0 }],
    meshes: [{ primitives: [{ attributes: {}, material: 0 }] }],
    materials: [
      {
        name: extraLabel,
        pbrMetallicRoughness: {
          baseColorTexture: { index: 0 },
        },
      },
    ],
    textures: [{ extensions: { EXT_texture_webp: { source: 0 } } }],
    images: [{ mimeType: 'image/webp', bufferView: 0 }],
    bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: webpBytes.byteLength }],
    buffers: [{ byteLength: binLen }],
  };

  const jsonRaw = new TextEncoder().encode(JSON.stringify(gltfJson));
  const jsonPad = (4 - (jsonRaw.byteLength % 4)) % 4;
  const jsonLen = jsonRaw.byteLength + jsonPad;

  const totalLen = 12 + 8 + jsonLen + 8 + binLen;
  const buf = new ArrayBuffer(totalLen);
  const dv = new DataView(buf);
  dv.setUint32(0, 0x46546c67, true); // 'glTF'
  dv.setUint32(4, 2, true);
  dv.setUint32(8, totalLen, true);
  dv.setUint32(12, jsonLen, true);
  dv.setUint32(16, 0x4e4f534a, true); // 'JSON'
  const u8 = new Uint8Array(buf);
  u8.set(jsonRaw, 20);
  u8.fill(0x20, 20 + jsonRaw.byteLength, 20 + jsonLen);

  const binHeaderOffset = 20 + jsonLen;
  dv.setUint32(binHeaderOffset, binLen, true);
  dv.setUint32(binHeaderOffset + 4, 0x004e4942, true); // 'BIN\0'
  u8.set(webpBytes, binHeaderOffset + 8);
  return buf;
}

describe('Speedup Part 2A: WebGPU Prewarm Target, Shared Texture Cache, HDR Wait & Parallel Boot', () => {
  const origNavigatorGpuDescriptor = Object.getOwnPropertyDescriptor(navigator, 'gpu');
  const origRaf = globalThis.requestAnimationFrame;
  const origCreateImageBitmap = (globalThis as { createImageBitmap?: unknown }).createImageBitmap;

  beforeEach(() => {
    compileObservations.length = 0;
    mockScenePassSizeCalls.length = 0;
    mockScenePassPixelRatioCalls.length = 0;
    mockScenePassRt = null;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (origNavigatorGpuDescriptor) {
      Object.defineProperty(navigator, 'gpu', origNavigatorGpuDescriptor);
    } else {
      delete (navigator as unknown as Record<string, unknown>).gpu;
    }
    globalThis.requestAnimationFrame = origRaf;
    if (origCreateImageBitmap !== undefined) {
      (globalThis as { createImageBitmap?: unknown }).createImageBitmap = origCreateImageBitmap;
    } else {
      delete (globalThis as { createImageBitmap?: unknown }).createImageBitmap;
    }
  });

  it('retains the WebGPU passes when a new drawing buffer size is the only change', async () => {
    Object.defineProperty(navigator, 'gpu', { configurable: true, value: {} });
    globalThis.requestAnimationFrame = cb => { cb(0); return 1; };
    const backend = new ThreeJsRenderBackend({ preferredBackend: 'three-webgpu' });
    await backend.init(createMockCanvas(), DEFAULT_RENDER_QUALITY);
    const state = backend as unknown as { webGpuBloom: WebGpuPostSharpPipelineHandle };
    const before = state.webGpuBloom;
    const scaled = { ...DEFAULT_RENDER_QUALITY, renderScale: 0.75 };
    await backend.prepareQuality(scaled, new AbortController().signal);
    backend.setQuality(scaled);
    expect(state.webGpuBloom).toBe(before);
    expect(before.warm).not.toHaveBeenCalled();
    backend.dispose();
  });

  it('restores the live target while the next MSAA layout is still compiling', async () => {
    Object.defineProperty(navigator, 'gpu', { configurable: true, value: {} });
    globalThis.requestAnimationFrame = cb => { cb(0); return 1; };
    const backend = new ThreeJsRenderBackend({ preferredBackend: 'three-webgpu' });
    await backend.init(createMockCanvas(), { ...DEFAULT_RENDER_QUALITY, msaa: false });
    const state = backend as unknown as {
      webgpuRenderer: { compileAsync(): Promise<void>; getRenderTarget(): THREE.RenderTarget | null;
        toneMapping: THREE.ToneMapping; outputColorSpace: string };
      webGpuBloom: WebGpuPostSharpPipelineHandle;
    };
    const live = state.webGpuBloom;
    const scene = (backend as unknown as { scene: THREE.Scene }).scene;
    const objects = Array.from({ length: 9 }, () => new THREE.Mesh());
    scene.add(...objects);
    const renderer = state.webgpuRenderer;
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
    expect(state.webGpuBloom).toBe(live);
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
    const state = backend as unknown as {
      webgpuRenderer: { backend: { device: EventTarget }; _nodes: { needsRefresh(object: object): boolean } };
      webGpuBloom: WebGpuPostSharpPipelineHandle;
    };
    const before = state.webGpuBloom;
    const ultra = { ...DEFAULT_RENDER_QUALITY, preset: 'ultra' as const, renderScale: 1.25 };
    const texture = { isDepthTexture: true, version: 1 };
    const target = () => {
      const binding = { isSampledTexture: true, texture, generation: 1 };
      return { binding, getBindings: () => [{ bindings: [binding] }] };
    };
    const visible = target(), offCamera = target();
    const nodes = state.webgpuRenderer._nodes;
    expect(nodes.needsRefresh(visible)).toBe(false);
    await backend.prepareQuality(ultra, new AbortController().signal);
    expect(state.webGpuBloom).toBe(before);
    // The reflection camera can see the old map until the main shadow draw.
    expect(nodes.needsRefresh(visible)).toBe(false);
    texture.version++;
    expect(nodes.needsRefresh(visible)).toBe(true);
    visible.binding.generation = texture.version;
    expect(nodes.needsRefresh(visible)).toBe(false);
    backend.setQuality(ultra);
    expect(nodes.needsRefresh(offCamera)).toBe(true);
    expect(state.webGpuBloom).not.toBe(before);
    expect(state.webGpuBloom.smaaEnabled).toBe(true);
    expect(state.webGpuBloom.warm).toHaveBeenCalledWith(1600, 900, 1.25);
    const device = state.webgpuRenderer.backend.device;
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
    const scene = (backend as unknown as { scene: THREE.Scene }).scene;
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
    const post = (backend as unknown as { webGpuBloom: { postProcessing: { render: () => void } } }).webGpuBloom;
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
    const renderer = (backend as unknown as {
      renderer: {
        getRenderTarget: () => THREE.RenderTarget | null;
        toneMapping: THREE.ToneMapping;
        outputColorSpace: string;
      };
    }).renderer;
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

  it('normalizes menu props independently of the lens and never overrides an empty live arena', () => {
    const menuFrame = {
      menuOrbit: true,
      timestampMs: 0,
      arenaId: 'rmuc2027_7v7',
      venueId: 'default_studio',
      cameraMode: 3,
      mainCamera: {
        position: { x: 10, y: 10, z: 6 },
        target: { x: 0, y: 0, z: 1 },
        up: { x: 0, y: 0, z: 1 },
        fovDeg: 68,
        nearM: 0.04,
        farM: 240,
      },
      robots: [],
      projectiles: [],
      quality: DEFAULT_RENDER_QUALITY,
      props: {
        redBaseOpening: 0,
        blueBaseOpening: 0,
        redBaseHp: 5000,
        blueBaseHp: 5000,
        redOutpostAngleRad: 0,
        blueOutpostAngleRad: 0,
        redOutpostHp: 1000,
        blueOutpostHp: 1000,
        redOutpostOwner: 'red',
        blueOutpostOwner: 'blue',
        powerRuneAngleRad: 0,
        powerRuneLitMask: 0x1f,
        powerRuneLockedMask: 0x03,
        powerRuneTeam: 'red',
        stationDoorOpenRed: 0,
        stationDoorOpenBlue: 0,
        redCoreStage: 3,
        blueCoreStage: 2,
      },
    } as unknown as RenderFrameState;

    const normalizedMenu = normalizeRenderPropState(menuFrame) as unknown as Record<string, unknown>;
    expect(normalizedMenu.powerRuneTeam).toBe('none');
    expect(normalizedMenu.powerRuneLitMask).toBe(0);
    expect(normalizedMenu.powerRuneLockedMask).toBe(0);
    expect(normalizedMenu.redCoreStage).toBe(0);
    expect(normalizedMenu.blueCoreStage).toBe(0);

    expect(normalizeRenderPropState({
      ...menuFrame, mainCamera: { ...menuFrame.mainCamera, fovDeg: 82 },
    })).toMatchObject({ redCoreStage: 0, blueCoreStage: 0, powerRuneLitMask: 0 });
    expect(normalizeRenderPropState({ ...menuFrame, menuOrbit: false })).toBe(menuFrame.props);

    // Live arena frame with a robot must NOT be overridden
    const liveFrame = {
      ...menuFrame,
      robots: [{ robotId: 1 } as RenderRobotState],
    };
    const normalizedLive = normalizeRenderPropState(liveFrame) as unknown as Record<string, unknown>;
    expect(normalizedLive.powerRuneTeam).toBe('red');
    expect(normalizedLive.redCoreStage).toBe(3);
    expect(normalizedLive.blueCoreStage).toBe(2);
  });

  it('FIX #2: deduplicates shared embedded WebP textures across GLBs, reads GLBs directly via getArrayBuffer, and decodes loadTextureBitmap off-main-thread', async () => {
    const sharedWebpPayload = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
      0x56, 0x50, 0x38, 0x20, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88,
    ]);
    const fieldGlb = buildGlbWithEmbeddedWebp(sharedWebpPayload, 'field_metal');
    const baseGlb = buildGlbWithEmbeddedWebp(sharedWebpPayload, 'base_metal');
    const stationGlb = buildGlbWithEmbeddedWebp(sharedWebpPayload, 'station_metal');
    const floorPrintBlob = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4])], {
      type: 'image/png',
    });

    const closedBitmaps: number[] = [];
    let bitmapId = 0;
    const createImageBitmapMock = vi.fn(async (_blob: Blob, _opts?: ImageBitmapOptions) => {
      const id = ++bitmapId;
      return {
        width: 1024,
        height: 1024,
        close: vi.fn(() => closedBitmaps.push(id)),
      } as unknown as ImageBitmap;
    });
    (globalThis as { createImageBitmap?: unknown }).createImageBitmap = createImageBitmapMock;

    const urlResolver = vi.fn(async (rel: string) => `blob:should-not-be-used/${rel}`);
    const getArrayBufferMock = vi.fn(async (rel: string) => {
      if (rel === 'arenas/rmuc/field.glb') return fieldGlb.slice(0);
      if (rel === 'arenas/rmuc/props/base.glb') return baseGlb.slice(0);
      if (rel === 'arenas/rmuc/props/station.glb') return stationGlb.slice(0);
      return null;
    });
    const getBlobMock = vi.fn(async (rel: string) => {
      if (rel === 'arenas/rmuc/floor-print.png') return floorPrintBlob;
      return null;
    });

    // Verify module-level WebP probe returns the exact same Promise singleton
    const webpA = detectWebpSupportOnce();
    const webpB = detectWebpSupportOnce();
    expect(webpA).toBe(webpB);

    const loader = new AssetModelLoader({
      assetUrlResolver: urlResolver,
      corruptAssetRecovery: {
        evictCachedAsset: vi.fn(async () => {}),
        getArrayBuffer: getArrayBufferMock,
        getBlob: getBlobMock,
      },
    });

    // Load 3 separate GLBs that share identical embedded WebP texture bytes concurrently
    const [gltf1, gltf2, gltf3] = await Promise.all([
      loader.loadGlb('arenas/rmuc/field.glb'),
      loader.loadGlb('arenas/rmuc/props/base.glb'),
      loader.loadGlb('arenas/rmuc/props/station.glb'),
    ]);

    // Direct ArrayBuffer path bypassed assetUrlResolver completely!
    expect(urlResolver).not.toHaveBeenCalled();
    expect(getArrayBufferMock).toHaveBeenCalledTimes(3);

    // 3 GLBs shared the exact same decoded ImageBitmap -> createImageBitmap called ONLY ONCE!
    expect(createImageBitmapMock).toHaveBeenCalledTimes(1);

    // Extract baseColor map from each GLTF and confirm they share the same underlying Source
    const getFirstMap = (root: THREE.Object3D): THREE.Texture | null => {
      let found: THREE.Texture | null = null;
      root.traverse((o) => {
        if (o instanceof THREE.Mesh && o.material instanceof THREE.MeshStandardMaterial && o.material.map) {
          found = o.material.map;
        }
      });
      return found;
    };
    const map1 = getFirstMap(gltf1.scene);
    const map2 = getFirstMap(gltf2.scene);
    const map3 = getFirstMap(gltf3.scene);
    expect(map1).toBeInstanceOf(THREE.Texture);
    expect(map2).toBeInstanceOf(THREE.Texture);
    expect(map3).toBeInstanceOf(THREE.Texture);
    expect(map1!.source).toBe(map2!.source);
    expect(map2!.source).toBe(map3!.source);
    // Cloned wrappers have distinct identities so per-material settings stay isolated
    expect(map1).not.toBe(map2);

    // Off-main-thread loadTextureBitmap for lossless floor-print.png (direct getBlob, no WebP rewrite)
    const fpTex = await loader.loadTextureBitmap('arenas/rmuc/floor-print.png', {
      srgb: false,
      flipY: false,
      preserveFormat: true,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
    });
    expect(getBlobMock).toHaveBeenCalledWith('arenas/rmuc/floor-print.png');
    expect(createImageBitmapMock).toHaveBeenCalledTimes(2);
    expect(fpTex.colorSpace).toBe(THREE.NoColorSpace);
    expect(fpTex.flipY).toBe(false);
    expect(fpTex.wrapS).toBe(THREE.ClampToEdgeWrapping);

    // Dispose cleans up and closes every cached ImageBitmap
    loader.dispose();
    expect(closedBitmaps).toEqual([1, 2]);
  });

  it('FIX #3: waitForInitialHdrReady resolves fast when cached HDR completes and caps slow cold networks at timeoutMs', async () => {
    const procTex = new THREE.Texture();
    const hdrTex = new THREE.Texture();
    let resolveFastHdr!: (tex: THREE.DataTexture | null) => void;

    const fastLoader = {
      loadHdr: vi.fn(
        () =>
          new Promise<THREE.DataTexture | null>((resolve) => {
            resolveFastHdr = resolve;
          }),
      ),
    } as unknown as AssetModelLoader;
    const pmremGen: PmremGeneratorLike = {
      fromScene: vi.fn(() => ({ texture: procTex, dispose: vi.fn() })),
      fromEquirectangular: vi.fn(() => ({ texture: hdrTex, dispose: vi.fn() })),
      dispose: vi.fn(),
    };

    const sceneA = new THREE.Scene();
    const envA = new ArenaEnvironmentAndLighting(sceneA, fastLoader, true, () => ({
      venue: [],
      court: [],
      prop: [],
    }));
    envA.initEnvironment(pmremGen);

    const waitA = waitForSceneInitialHdrReady(sceneA, 150);
    const hdrData = new THREE.DataTexture(new Uint16Array(4 * 4 * 4), 4, 4, THREE.RGBAFormat, THREE.HalfFloatType);
    resolveFastHdr(hdrData);
    expect(await waitA).toBe(true);
    expect(sceneA.environment).toBe(hdrTex);
    // Subsequent wait returns immediately once settled
    expect(await envA.waitForInitialHdrReady(10)).toBe(true);
    envA.dispose();

    // Slow cold network case: never resolves -> strictly capped at timeoutMs (25 ms)
    const slowLoader = {
      loadHdr: vi.fn(() => new Promise<THREE.DataTexture | null>(() => {})),
    } as unknown as AssetModelLoader;
    const sceneB = new THREE.Scene();
    const envB = new ArenaEnvironmentAndLighting(sceneB, slowLoader, true, () => ({
      venue: [],
      court: [],
      prop: [],
    }));
    envB.initEnvironment(pmremGen);
    vi.useFakeTimers();
    try {
      const settled = vi.fn();
      const slowWait = waitForSceneInitialHdrReady(sceneB, 25).then(settled);
      await vi.advanceTimersByTimeAsync(24);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledWith(false);
      await slowWait;
    } finally {
      vi.useRealTimers();
      envB.dispose();
    }

    hdrData.dispose();
    procTex.dispose();
    hdrTex.dispose();
  });

  it('FIX #4: ArenaViewportController overlaps backend.init with waitForBootAssetsReady AND overlaps loadArena with ensureRobotModel on arena screen', async () => {
    const prevState = useAppStore.getState();
    useAppStore.setState({
      screen: 'arena',
      arenaId: 'rmuc2027_7v7',
      venueId: 'default_studio',
      selectedProfileId: 'wheel_leg',
    });

    let resolveInit!: () => void;
    let resolveBootAssets!: () => void;
    let resolveLoadArena!: () => void;
    let resolveEnsureRobot!: () => void;

    const events: string[] = [];
    const prewarmCalls: Array<{ robots?: RenderFrameState['robots'] }> = [];

    const mockBackend: IRenderBackend & {
      prewarmSceneAsync: (opts?: { robots?: RenderFrameState['robots'] }) => Promise<void>;
    } = {
      id: 'three-webgpu',
      init: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            events.push('init:start');
            resolveInit = () => {
              events.push('init:done');
              resolve();
            };
          }),
      ),
      loadArena: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            events.push('loadArena:start');
            resolveLoadArena = () => {
              events.push('loadArena:done');
              resolve();
            };
          }),
      ),
      ensureRobotModel: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            events.push('ensureRobot:start');
            resolveEnsureRobot = () => {
              events.push('ensureRobot:done');
              resolve();
            };
          }),
      ),
      prewarmSceneAsync: vi.fn(async (opts?: { robots?: RenderFrameState['robots'] }) => {
        events.push('prewarm:start');
        prewarmCalls.push({ robots: opts?.robots });
      }),
      setQuality: vi.fn(),
      resize: vi.fn(),
      render: vi.fn(),
      getIndustrialCameraSource: () => null,
      getStats: () => ({
        backendId: 'three-webgpu',
        backendBadge: 'Three.js · WebGPU',
        gpuName: 'Mock GPU',
        fps: 60,
        frameTimeMs: 16.6,
        drawCalls: 0,
        triangles: 0,
        activeArenaId: 'rmuc2027_7v7',
      }),
      dispose: vi.fn(),
    };

    const hydratedRobot: RenderRobotState = {
      robotId: 3,
      team: 'red',
      profileId: 'wheel_leg',
      armorNumber: 3,
      position: { x: 0, y: 0, z: 0.2 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
      joints: {},
      gimbalYawRad: 0,
      gimbalPitchRad: 0,
      hp: 200,
      maxHp: 200,
      hpRatio: 1,
      respawnProgress: 0,
      ledState: RobotLedState.Normal,
      isLocalPlayer: true,
      isAlive: true,
    };

    const mockRuntime = {
      attachViewportBootDriver: vi.fn(() => () => {}),
      subscribeArenaAssetsReady: vi.fn(() => () => {}),
      resolveAssetUrl: vi.fn(async (rel: string) => rel),
      reportRestoreProgress: vi.fn(),
      waitForBootAssetsReady: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            events.push('bootAssets:start');
            resolveBootAssets = () => {
              events.push('bootAssets:done');
              resolve();
            };
          }),
      ),
      isArenaRestoreSessionPending: () => false,
      invalidateArenaVisualReady: vi.fn(),
      notifyArenaVisualReady: vi.fn(),
      localEngine: { isConnected: () => false, sendSmicFrame: vi.fn() },
      session: {
        getLatestRenderFrame: () => ({
          mainCamera: {
            position: { x: 1, y: 2, z: 3 },
            target: { x: 0, y: 0, z: 0 },
            up: { x: 0, y: 0, z: 1 },
            fovDeg: 68,
            nearM: 0.04,
            farM: 140,
          },
          robots: [hydratedRobot],
        }),
      },
    } as unknown as SimMasterRuntime;

    try {
      const ctrl = new ArenaViewportController(
        {},
        {
          runtime: mockRuntime,
          backendFactory: () => mockBackend,
        },
      );
      ctrl.mount(createMockCanvas(), 'three-webgpu', {} as InputAdapter);

      // 1. Both init AND waitForBootAssetsReady MUST have started concurrently BEFORE either resolves!
      await vi.waitFor(() => {
        expect(events).toContain('init:start');
        expect(events).toContain('bootAssets:start');
      });
      expect(events).not.toContain('init:done');
      expect(events).not.toContain('bootAssets:done');

      resolveBootAssets();
      resolveInit();

      // 2. Both loadArena AND ensureRobotModel MUST have started concurrently BEFORE either resolves!
      await vi.waitFor(() => {
        expect(events).toContain('loadArena:start');
        expect(events).toContain('ensureRobot:start');
      });
      expect(events).not.toContain('loadArena:done');
      expect(events).not.toContain('ensureRobot:done');

      resolveEnsureRobot();
      resolveLoadArena();

      // 3. Prewarm runs after both settle and receives the hydrated initial robot
      await vi.waitFor(() => {
        expect(events).toContain('prewarm:start');
      });
      expect(prewarmCalls).toHaveLength(1);
      expect(prewarmCalls[0].robots).toEqual([hydratedRobot]);

      ctrl.dispose();
    } finally {
      useAppStore.setState({
        screen: prevState.screen,
        arenaId: prevState.arenaId,
        venueId: prevState.venueId,
        selectedProfileId: prevState.selectedProfileId,
      });
    }
  });

  it('pauses rendering during arena switches, prewarms, and commits only after two rendered frames', async () => {
    const prevState = useAppStore.getState();
    useAppStore.setState({
      screen: 'arena',
      arenaId: 'rmuc2027_7v7',
      venueId: 'default_studio',
      selectedProfileId: 'wheel_leg',
    });

    let arenaReadyCb: ((a: string, v: string) => void) | undefined;
    let resolveSwitchLoad!: () => void;
    let switchLoadCount = 0;
    const renderCalls: Array<{ arenaId: string; venueId: string }> = [];
    const progressReports: Array<{ key: string; percent?: number; phaseLabel?: string }> = [];

    const mockBackend: IRenderBackend & {
      prewarmSceneAsync: (opts?: {
        onStage?: (fraction01: number, stageLabel: string, currentFile?: string) => void;
      }) => Promise<void>;
    } = {
      id: 'three-webgpu',
      init: vi.fn(async () => {}),
      loadArena: vi.fn((arenaId: string) => {
        if (arenaId === 'rmul2027_3v3') {
          switchLoadCount += 1;
          return new Promise<void>((resolve) => {
            resolveSwitchLoad = resolve;
          });
        }
        return Promise.resolve();
      }),
      ensureRobotModel: vi.fn(async () => {}),
      prewarmSceneAsync: vi.fn(async (opts) => {
        opts?.onStage?.(0.5, '编译场地着色器', 'field');
        opts?.onStage?.(1, '渲染管线预热完成');
      }),
      setQuality: vi.fn(),
      resize: vi.fn(),
      render: vi.fn((frame: RenderFrameState) => {
        renderCalls.push({ arenaId: frame.arenaId, venueId: frame.venueId });
      }),
      getIndustrialCameraSource: () => null,
      getStats: () => ({
        backendId: 'three-webgpu',
        backendBadge: 'Three.js · WebGPU',
        gpuName: 'Mock GPU',
        fps: 60,
        frameTimeMs: 16.6,
        drawCalls: 0,
        triangles: 0,
        activeArenaId: 'rmul2027_3v3',
      }),
      dispose: vi.fn(),
    };

    const visualReadyKeys: Array<string | null> = [];
    const notifyVisualReady = vi.fn();
    let currentSessionArena = 'rmuc2027_7v7';
    const mockRuntime = {
      attachViewportBootDriver: vi.fn(() => () => {}),
      subscribeArenaAssetsReady: vi.fn((cb: (a: string, v: string) => void) => {
        arenaReadyCb = cb;
        return () => {
          arenaReadyCb = undefined;
        };
      }),
      resolveAssetUrl: vi.fn(async (rel: string) => rel),
      reportRestoreProgress: vi.fn(),
      reportArenaSwitchProgress: vi.fn((key: string, patch: { percent?: number; phaseLabel?: string }) => {
        progressReports.push({ key, percent: patch.percent, phaseLabel: patch.phaseLabel });
      }),
      waitForBootAssetsReady: vi.fn(async () => {}),
      isArenaRestoreSessionPending: () => false,
      isArenaSwitchSessionPending: () => false,
      isTestSlowdownEnabled: () => false,
      invalidateArenaVisualReady: vi.fn(),
      notifyArenaVisualReady: notifyVisualReady,
      engineBridge: { isMcuHilActive: () => false },
      localEngine: { isConnected: () => false, sendSmicFrame: vi.fn() },
      session: {
        stepFrame: vi.fn(),
        pushInput: vi.fn(),
        getLatestMatchSnapshot: () => ({
          arenaId: currentSessionArena,
          stage: 0,
          robots: [],
          elapsedSeconds: 0,
        }),
        getPerformanceStats: () => ({
          localRobotTimeScale: 1,
          physicsStepMs: 1,
          physicsHz: 250,
          isLocalSlowdownActive: false,
          engineBackend: 'wasm-mujoco',
        }),
        getLatestRenderFrame: () => ({
          timestampMs: 100,
          arenaId: currentSessionArena,
          venueId: 'default_studio',
          cameraMode: 3,
          mainCamera: {
            position: { x: 1, y: 2, z: 3 },
            target: { x: 0, y: 0, z: 0 },
            up: { x: 0, y: 0, z: 1 },
            fovDeg: 68,
            nearM: 0.04,
            farM: 140,
          },
          robots: [],
          projectiles: [],
          quality: DEFAULT_RENDER_QUALITY,
          props: {} as RenderFrameState['props'],
        }),
      },
    } as unknown as SimMasterRuntime;

    try {
      const ctrl = new ArenaViewportController(
        { onVisualReadyKeyChange: (k) => visualReadyKeys.push(k) },
        { runtime: mockRuntime, backendFactory: () => mockBackend },
      );
      ctrl.mount(createMockCanvas(), 'three-webgpu', { poll: () => null } as unknown as InputAdapter);

      // Wait for initial boot to finish
      await vi.waitFor(() => {
        expect(mockBackend.prewarmSceneAsync).toHaveBeenCalledTimes(1);
      });
      // A duplicate assets-ready event cannot bypass either frame.
      arenaReadyCb!('rmuc2027_7v7', 'default_studio');
      expect(mockRuntime.invalidateArenaVisualReady).not.toHaveBeenCalled();
      ctrl.stepFrameTick(16);
      expect(notifyVisualReady).not.toHaveBeenCalled();
      ctrl.stepFrameTick(36);
      expect(notifyVisualReady).toHaveBeenCalledWith('rmuc2027_7v7', 'default_studio');
      expect(mockBackend.ensureRobotModel).toHaveBeenCalledTimes(1);

      // Now trigger an arena switch to 3V3 while 60Hz ticks continue firing
      renderCalls.length = 0;
      progressReports.length = 0;
      notifyVisualReady.mockClear();
      expect(arenaReadyCb).toBeDefined();
      arenaReadyCb!('rmul2027_3v3', 'default_studio');

      await vi.waitFor(() => {
        expect(switchLoadCount).toBe(1);
      });
      expect(mockRuntime.invalidateArenaVisualReady).toHaveBeenCalledOnce();
      expect(vi.mocked(mockRuntime.invalidateArenaVisualReady).mock.invocationCallOrder[0])
        .toBeLessThan(vi.mocked(mockBackend.loadArena).mock.invocationCallOrder[1]);

      // While arenaSwitchInFlight is true, stepFrameTick MUST NOT call backend.render() with stale 7V7 frame!
      ctrl.stepFrameTick(56);
      ctrl.stepFrameTick(76);
      expect(renderCalls).toHaveLength(0);

      // Resolve 3V3 loadArena -> prewarmSceneAsync runs and emits 55% -> 80%..96%
      currentSessionArena = 'rmul2027_3v3';
      resolveSwitchLoad();
      await vi.waitFor(() => {
        expect(mockBackend.prewarmSceneAsync).toHaveBeenCalledTimes(2);
      });

      expect(progressReports.some((r) => r.percent === 55 && r.phaseLabel === '正在装配 3D 赛场与材质…')).toBe(true);
      expect(progressReports.some((r) => r.percent === 80 && r.phaseLabel === '正在预热渲染管线…')).toBe(true);
      // Switching arenas MUST NOT re-parse the already-loaded robot GLB
      expect(mockBackend.ensureRobotModel).toHaveBeenCalledTimes(1);

      ctrl.stepFrameTick(96);
      expect(renderCalls).toHaveLength(1);
      expect(notifyVisualReady).not.toHaveBeenCalled();
      ctrl.stepFrameTick(116);
      expect(renderCalls).toHaveLength(2);
      expect(renderCalls[0]).toEqual({ arenaId: 'rmul2027_3v3', venueId: 'default_studio' });
      expect(notifyVisualReady).toHaveBeenCalledWith('rmul2027_3v3', 'default_studio');
      expect(visualReadyKeys[visualReadyKeys.length - 1]).toBe('rmul2027_3v3|default_studio');

      ctrl.dispose();

      // Verify ThreeJsRenderBackend.prewarmSceneAsync skips already-compiled VenueRoot & RobotsRoot on cached switch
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
      const scene = (gpuBackend as unknown as { scene: THREE.Scene }).scene;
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
      const arenaMgr = (gpuBackend as unknown as { arenaManager: { lastVenueReused: boolean } }).arenaManager;
      arenaMgr.lastVenueReused = true;
      arenaRoot.clear();
      const field3v3 = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
      field3v3.name = 'Court3v3';
      arenaRoot.add(field3v3);

      compileObservations.length = 0;
      await gpuBackend.prewarmSceneAsync();
      const pass2Meshes = new Set(compileObservations.flatMap((o) => o.visibleMeshNames));
      expect(pass2Meshes).toEqual(new Set(['Court3v3']));

      gpuBackend.dispose();
    } finally {
      useAppStore.setState({
        screen: prevState.screen,
        arenaId: prevState.arenaId,
        venueId: prevState.venueId,
        selectedProfileId: prevState.selectedProfileId,
      });
    }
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

    const scene = (backend as unknown as { scene: THREE.Scene }).scene;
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

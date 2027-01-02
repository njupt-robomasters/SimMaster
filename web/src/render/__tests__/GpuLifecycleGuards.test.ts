import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { ShaderPass } from 'three/examples/jsm/postprocessing/ShaderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { RGBELoader } from 'three/examples/jsm/loaders/RGBELoader.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { robotBodyPaths, robotBodyXml } from './robotBodyFixture';
import {
  DEFAULT_RENDER_QUALITY,
  RobotLedState,
  type IIndustrialCameraSource,
  type IRenderBackend,
  type IndustrialCameraConfig,
  type RenderFrameState,
} from '@/contracts';
import {
  ArenaViewportController,
  applyVideoOrientationToFrame,
} from '@/app/ArenaViewportController';
import type { SimMasterRuntime } from '@/app/SimMasterRuntime';
import type { InputAdapter } from '@/input';
import { useAppStore } from '@/store';
import {
  ArenaSceneManager,
  suppressLegacyFloorMarkingsForPatches,
  type FloorPrintManifestJson,
} from '../ArenaSceneManager';
import { AssetModelLoader } from '../AssetModelLoader';
import { mujocoCameraToThree } from '../CoordinateTransform';
import { RobotVisualRigManager } from '../RobotVisualRig';
import { ThreeJsRenderBackend } from '../ThreeJsRenderBackend';

// Controllable hooks for mocking Three.js WebGLRenderer & WebGPURenderer in headless Vitest
const webglRendererInstances: Array<{
  dispose: ReturnType<typeof vi.fn>;
  forceContextLoss: ReturnType<typeof vi.fn>;
}> = [];

const webgpuMockControl: {
  initImpl: (() => Promise<void>) | null;
  instances: Array<{
    dispose: ReturnType<typeof vi.fn>;
    unconfigure: ReturnType<typeof vi.fn>;
    deviceDestroy: ReturnType<typeof vi.fn>;
    onDeviceLost: ((info: unknown) => void) | null;
  }>;
} = {
  initImpl: null,
  instances: [],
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
    capabilities = {
      isWebGL2: true,
      getMaxAnisotropy: () => 16,
    };
    info = { render: { calls: 0, triangles: 0 } };
    private pixelRatio = 1;
    private width = 1280;
    private height = 720;
    private renderTarget: THREE.RenderTarget | null = null;

    dispose = vi.fn();
    forceContextLoss = vi.fn();
    setPixelRatio = vi.fn((r: number) => {
      this.pixelRatio = r;
    });
    getPixelRatio = vi.fn(() => this.pixelRatio);
    setSize = vi.fn((w: number, h: number) => {
      this.width = w;
      this.height = h;
    });
    getSize = vi.fn((target: THREE.Vector2) => target.set(this.width, this.height));
    getDrawingBufferSize = vi.fn((target: THREE.Vector2) =>
      target.set(Math.floor(this.width * this.pixelRatio), Math.floor(this.height * this.pixelRatio)),
    );
    getRenderTarget = vi.fn(() => this.renderTarget);
    setRenderTarget = vi.fn((t: THREE.RenderTarget | null) => {
      this.renderTarget = t;
    });
    clear = vi.fn();
    render = vi.fn();
    getContext = vi.fn(() => ({
      getExtension: () => null,
      getParameter: () => 'Mock WebGL2 GPU',
      RENDERER: 0x1f01,
    }));

    constructor(params?: { canvas?: HTMLCanvasElement }) {
      this.domElement = params?.canvas ?? ({} as HTMLCanvasElement);
      webglRendererInstances.push({
        dispose: this.dispose,
        forceContextLoss: this.forceContextLoss,
      });
    }
  }

  class MockPMREMGenerator {
    fromScene = vi.fn(() => ({ texture: new actual.Texture(), dispose: vi.fn() }));
    fromEquirectangular = vi.fn(() => ({ texture: new actual.Texture(), dispose: vi.fn() }));
    dispose = vi.fn();
  }

  return {
    ...actual,
    WebGLRenderer: MockWebGLRenderer,
    PMREMGenerator: MockPMREMGenerator,
  };
});

vi.mock('three/webgpu', async () => {
  const actualThree = await vi.importActual<typeof import('three')>('three');

  class MockWebGPURenderer {
    library = { addToneMapping: vi.fn() };
    domElement: HTMLCanvasElement;
    outputColorSpace = actualThree.SRGBColorSpace;
    toneMapping = actualThree.ACESFilmicToneMapping;
    toneMappingExposure = 1;
    shadowMap = { enabled: true, type: actualThree.PCFSoftShadowMap };
    onDeviceLost: ((info: unknown) => void) | null = vi.fn();
    dispose = vi.fn();
    setPixelRatio = vi.fn();
    setSize = vi.fn();
    render = vi.fn();
    backend: {
      isWebGPUBackend: boolean;
      context: { unconfigure: ReturnType<typeof vi.fn> };
      device: {
        adapterInfo: { description: string };
        destroy: ReturnType<typeof vi.fn>;
      };
    };

    constructor(params?: { canvas?: HTMLCanvasElement }) {
      this.domElement = params?.canvas ?? ({} as HTMLCanvasElement);
      const unconfigure = vi.fn();
      const deviceDestroy = vi.fn();
      this.backend = {
        isWebGPUBackend: true,
        context: { unconfigure },
        device: {
          adapterInfo: { description: 'Mock WebGPU Adapter' },
          destroy: deviceDestroy,
        },
      };
      webgpuMockControl.instances.push({
        dispose: this.dispose,
        unconfigure,
        deviceDestroy,
        onDeviceLost: this.onDeviceLost,
      });
    }

    async init(): Promise<void> {
      if (webgpuMockControl.initImpl) {
        await webgpuMockControl.initImpl();
      }
    }
  }

  return {
    WebGPURenderer: MockWebGPURenderer,
  };
});

function createMockCanvas() {
  const listeners = new Map<string, Set<EventListener>>();
  const canvas = {
    width: 1280,
    height: 720,
    style: { filter: '' },
    getBoundingClientRect: () => ({ width: 1280, height: 720 }),
    addEventListener: vi.fn((type: string, fn: EventListener) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    }),
    removeEventListener: vi.fn((type: string, fn: EventListener) => {
      listeners.get(type)?.delete(fn);
    }),
    getContext: () => null,
  } as unknown as HTMLCanvasElement;
  return { canvas, listeners };
}

function buildMinimalGlbBuffer(): ArrayBuffer {
  const gltfJsonStr = JSON.stringify({ asset: { version: '2.0' }, scenes: [{}], scene: 0 });
  const gltfJsonRaw = new TextEncoder().encode(gltfJsonStr);
  const pad = (4 - (gltfJsonRaw.byteLength % 4)) % 4;
  const gltfJsonPadded = new Uint8Array(gltfJsonRaw.byteLength + pad);
  gltfJsonPadded.set(gltfJsonRaw);
  gltfJsonPadded.fill(0x20, gltfJsonRaw.byteLength);
  const validGlb = new ArrayBuffer(12 + 8 + gltfJsonPadded.byteLength);
  const dv = new DataView(validGlb);
  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, validGlb.byteLength, true);
  dv.setUint32(12, gltfJsonPadded.byteLength, true);
  dv.setUint32(16, 0x4e4f534a, true);
  new Uint8Array(validGlb, 20).set(gltfJsonPadded);
  return validGlb;
}

function makeSampleFrame(overrides: Partial<RenderFrameState> = {}): RenderFrameState {
  return {
    timestampMs: 1000,
    arenaId: 'rmuc2027_7v7',
    venueId: 'shenzhen_bay_sports_center_gymnasium',
    cameraMode: 1,
    mainCamera: {
      position: { x: 0, y: 0, z: 0.6 },
      target: { x: 4, y: 0, z: 0.6 },
      up: { x: 0, y: 0, z: 1 },
      fovDeg: 68,
      nearM: 0.04,
      farM: 140,
    },
    industrialCamera: {
      position: { x: 0.1, y: 0, z: 0.65 },
      target: { x: 4.1, y: 0, z: 0.65 },
      up: { x: 0, y: 0, z: 1 },
      fovDeg: 52,
      nearM: 0.04,
      farM: 120,
    },
    robots: [],
    projectiles: [],
    props: {
      redBaseOpening: 0,
      blueBaseOpening: 0,
      redBaseHp: 5000,
      blueBaseHp: 5000,
      redOutpostAngleRad: 0,
      blueOutpostAngleRad: 0,
      redOutpostHp: 1500,
      blueOutpostHp: 1500,
      redOutpostOwner: 'red',
      blueOutpostOwner: 'blue',
      powerRuneAngleRad: 0,
      powerRuneLitMask: 0,
      powerRuneLockedMask: 0,
      powerRuneTeam: 'none',
      stationDoorOpenRed: 0,
      stationDoorOpenBlue: 0,
    },
    quality: { ...DEFAULT_RENDER_QUALITY },
    ...overrides,
  };
}

describe('GPU Lifecycle Guards, Leak Fixes & Video Orientation', () => {
  const origNavigatorGpuDescriptor = Object.getOwnPropertyDescriptor(navigator, 'gpu');

  beforeEach(() => {
    webglRendererInstances.length = 0;
    webgpuMockControl.initImpl = null;
    webgpuMockControl.instances.length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (origNavigatorGpuDescriptor) {
      Object.defineProperty(navigator, 'gpu', origNavigatorGpuDescriptor);
    } else {
      delete (navigator as unknown as Record<string, unknown>).gpu;
    }
  });

  it('GPU-1: mid-init dispose() aborts ThreeJsRenderBackend.init() cleanly, destroys partial WebGPU device, and leaks 0 canvas listeners', async () => {
    Object.defineProperty(navigator, 'gpu', {
      configurable: true,
      value: { requestAdapter: vi.fn() },
    });

    let resolveWebGpuInit!: () => void;
    webgpuMockControl.initImpl = () =>
      new Promise<void>((resolve) => {
        resolveWebGpuInit = resolve;
      });

    const { canvas, listeners } = createMockCanvas();
    const backend = new ThreeJsRenderBackend({ preferredBackend: 'three-webgpu' });

    const initPromise = backend.init(canvas, DEFAULT_RENDER_QUALITY);

    // Wait until MockWebGPURenderer.init() is in-flight
    await vi.waitFor(() => {
      expect(webgpuMockControl.instances.length).toBe(1);
    });

    // Dispose mid-init (e.g. rapid backend switch or fast unmount)
    backend.dispose();
    resolveWebGpuInit();
    await initPromise;

    const webgpuInst = webgpuMockControl.instances[0];
    expect(webgpuInst.dispose).toHaveBeenCalledTimes(1);
    expect(webgpuInst.unconfigure).toHaveBeenCalledTimes(1);
    expect(webgpuInst.deviceDestroy).toHaveBeenCalledTimes(1);
    // Must never fall back to WebGL2 or attach canvas listeners after mid-init abort
    expect(webglRendererInstances.length).toBe(0);
    expect(canvas.addEventListener).not.toHaveBeenCalled();
    expect(listeners.size).toBe(0);

    // Calling dispose() again (like ArenaViewportController.stale()) is completely safe & idempotent
    expect(() => backend.dispose()).not.toThrow();
    expect(webgpuInst.dispose).toHaveBeenCalledTimes(1);
  });

  it('GPU-1: ArenaViewportController stale() teardown disposes backend and aborts boot when disposed mid-init', async () => {
    let resolveInit!: () => void;
    const backendDispose = vi.fn();
    const loadArena = vi.fn(async () => {});
    const prewarmSceneAsync = vi.fn(async () => {});
    const render = vi.fn();

    const mockBackend: IRenderBackend & { prewarmSceneAsync: typeof prewarmSceneAsync } = {
      id: 'three-webgpu',
      init: () =>
        new Promise<void>((resolve) => {
          resolveInit = resolve;
        }),
      loadArena,
      ensureRobotModel: vi.fn(async () => {}),
      setQuality: vi.fn(),
      resize: vi.fn(),
      render,
      getIndustrialCameraSource: () => null,
      getStats: () => ({
        backendId: 'three-webgpu',
        backendBadge: 'Three.js · WebGPU',
        gpuName: 'Mock GPU',
        fps: 60,
        frameTimeMs: 16.6,
        drawCalls: 0,
        triangles: 0,
        activeArenaId: '',
      }),
      dispose: backendDispose,
      prewarmSceneAsync,
    };

    const mockRuntime = {
      attachViewportBootDriver: vi.fn(() => () => {}),
      subscribeArenaAssetsReady: vi.fn(() => () => {}),
      resolveAssetUrl: vi.fn(async (rel: string) => rel),
      reportRestoreProgress: vi.fn(),
      waitForBootAssetsReady: vi.fn(async () => {}),
      notifyArenaVisualReady: vi.fn(),
      localEngine: { isConnected: () => false, sendSmicFrame: vi.fn() },
    } as unknown as SimMasterRuntime;

    const { canvas } = createMockCanvas();
    const ctrl = new ArenaViewportController(
      {},
      {
        runtime: mockRuntime,
        backendFactory: () => mockBackend,
      },
    );

    ctrl.mount(canvas, 'three-webgpu', {} as InputAdapter);
    ctrl.dispose();
    resolveInit();
    await new Promise((r) => setTimeout(r, 10));

    expect(backendDispose).toHaveBeenCalled();
    expect(loadArena).not.toHaveBeenCalled();
    expect(prewarmSceneAsync).not.toHaveBeenCalled();
    expect(render).not.toHaveBeenCalled();
  });

  it('keeps foreground FPS through long gaps and short visibility interruptions', async () => {
    const { canvas } = createMockCanvas();
    const page = new EventTarget();
    Object.assign(canvas, { ownerDocument: page });
    const remove = vi.spyOn(page, 'removeEventListener');
    const backend = new ThreeJsRenderBackend({ preferredBackend: 'three-webgl2' });
    vi.spyOn(EffectComposer.prototype, 'render').mockImplementation(() => {});
    vi.spyOn(ArenaSceneManager.prototype, 'updateFrame').mockImplementation(() => {});
    await backend.init(canvas, DEFAULT_RENDER_QUALITY);
    const clock = vi.spyOn(performance, 'now');
    const frame = makeSampleFrame({ arenaId: '' });
    const draw = (time: number) => {
      clock.mockReturnValue(time);
      backend.render(frame);
      return backend.getStats();
    };
    draw(0);
    const stats = draw(20);
    expect(stats.frameTimeMs).toBeGreaterThan(16.67);
    expect(draw(6020)).toMatchObject({ fps: stats.fps, frameTimeMs: stats.frameTimeMs });
    page.dispatchEvent(new Event('visibilitychange'));
    expect(draw(6220)).toMatchObject({ fps: stats.fps, frameTimeMs: stats.frameTimeMs });
    expect(draw(6250).frameTimeMs).toBeGreaterThan(stats.frameTimeMs);
    backend.dispose();
    expect(remove).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
  });

  it('compiles the candidate WebGL scene in linear HDR and restores its previous target', async () => {
    const backend = new ThreeJsRenderBackend({ preferredBackend: 'three-webgl2' });
    vi.spyOn(EffectComposer.prototype, 'render').mockImplementation(() => {});
    await backend.init(createMockCanvas().canvas, DEFAULT_RENDER_QUALITY);
    const { webglRenderer: gl, scene } = backend as unknown as {
      webglRenderer: THREE.WebGLRenderer; scene: THREE.Scene;
    };
    const targets: Array<THREE.RenderTarget | null> = [];
    gl.initTexture = vi.fn();
    gl.compileAsync = vi.fn(async () => {
      targets.push(gl.getRenderTarget());
      return scene;
    });
    const previous = new THREE.WebGLRenderTarget(2, 2);
    const map = new THREE.Texture();
    const material = new THREE.MeshBasicMaterial({ map, alphaMap: previous.texture });
    scene.add(new THREE.Mesh(new THREE.BoxGeometry(), material), new THREE.Mesh(new THREE.BoxGeometry(), material));
    gl.setRenderTarget(previous);
    await backend.prewarmSceneAsync({ yieldForBudget: async () => {} });
    expect(targets.length).toBeGreaterThan(0);
    expect(targets.every(t => t?.texture.type === THREE.HalfFloatType)).toBe(true);
    expect(gl.getRenderTarget()).toBe(previous);
    const uploads = vi.mocked(gl.initTexture).mock.calls.map(([texture]) => texture);
    expect(uploads.filter(texture => texture === map)).toHaveLength(1);
    expect(uploads).not.toContain(previous.texture);
    previous.dispose();
    backend.dispose();
  });

  it('GPU-2 & GPU-5c: WebGL2 UnrealBloomPass & OutputPass are disposed on MSAA toggle and backend dispose (with forceContextLoss)', async () => {
    const bloomDisposeSpy = vi.spyOn(UnrealBloomPass.prototype, 'dispose');
    const outputDisposeSpy = vi.spyOn(OutputPass.prototype, 'dispose');
    const rcasDisposeSpy = vi.spyOn(ShaderPass.prototype, 'dispose');

    const { canvas } = createMockCanvas();
    const backend = new ThreeJsRenderBackend({ preferredBackend: 'three-webgl2' });
    await backend.init(canvas, { ...DEFAULT_RENDER_QUALITY, msaa: true });

    expect(webglRendererInstances.length).toBe(1);
    expect(bloomDisposeSpy).toHaveBeenCalledTimes(0);
    expect(outputDisposeSpy).toHaveBeenCalledTimes(0);

    // Toggle MSAA -> rebuilds WebGL2 bloom pipeline and MUST dispose previous bloom/output/rcas passes
    // (ShaderPass.dispose is called twice: once for EffectComposer.copyPass + once for webglRcasPass)
    backend.setQuality({ ...DEFAULT_RENDER_QUALITY, msaa: false });
    expect(bloomDisposeSpy).toHaveBeenCalledTimes(1);
    expect(outputDisposeSpy).toHaveBeenCalledTimes(1);
    expect(rcasDisposeSpy).toHaveBeenCalledTimes(2);

    // Dispose backend -> MUST dispose active bloom/output/rcas passes and force WebGL context loss
    backend.dispose();
    expect(bloomDisposeSpy).toHaveBeenCalledTimes(2);
    expect(outputDisposeSpy).toHaveBeenCalledTimes(2);
    expect(rcasDisposeSpy).toHaveBeenCalledTimes(4);
    expect(webglRendererInstances[0].dispose).toHaveBeenCalledTimes(1);
    expect(webglRendererInstances[0].forceContextLoss).toHaveBeenCalledTimes(1);
  });

  it('resizes the current WebGL compositor without rebuilding or warming passes on scale changes', async () => {
    const { canvas } = createMockCanvas();
    const backend = new ThreeJsRenderBackend({ preferredBackend: 'three-webgl2' });
    await backend.init(canvas, DEFAULT_RENDER_QUALITY);
    const dispose = vi.spyOn(EffectComposer.prototype, 'dispose');
    const render = vi.spyOn(EffectComposer.prototype, 'render');
    const resize = vi.spyOn(EffectComposer.prototype, 'setSize');
    const scaled = { ...DEFAULT_RENDER_QUALITY, renderScale: 0.75 };
    await backend.prepareQuality(scaled, new AbortController().signal);
    expect(resize).not.toHaveBeenCalled();
    backend.setQuality(scaled);
    expect(resize).toHaveBeenCalledExactlyOnceWith(960, 540);
    expect(dispose).not.toHaveBeenCalled();
    expect(render).not.toHaveBeenCalled();
    backend.dispose();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('stages WebGL targets offscreen, releases a reversal and resizes the canvas once on commit', async () => {
    const { canvas } = createMockCanvas();
    const backend = new ThreeJsRenderBackend({ preferredBackend: 'three-webgl2' });
    await backend.init(canvas, { ...DEFAULT_RENDER_QUALITY, renderScale: 1, preset: 'high', msaa: true });
    const { scene, webglRenderer: gl } = backend as unknown as {
      scene: THREE.Scene; webglRenderer: THREE.WebGLRenderer;
    };
    gl.setDrawingBufferSize = vi.fn();
    gl.initRenderTarget = vi.fn();
    const shadow = (scene.children.find(child => child instanceof THREE.DirectionalLight) as THREE.DirectionalLight).shadow;
    const oldMap = shadow.map = new THREE.WebGLRenderTarget(2048, 2048);
    const oldDispose = vi.spyOn(oldMap, 'dispose');
    const rendering = vi.spyOn(EffectComposer.prototype, 'render').mockImplementation(function (this: EffectComposer) {
      expect(this.renderToScreen).toBe(false);
      expect(this.renderTarget1.width).toBe(960);
      expect(this.renderTarget1.samples).toBe(0);
    });
    const retire = vi.spyOn(EffectComposer.prototype, 'dispose');
    const low = { ...DEFAULT_RENDER_QUALITY, preset: 'low' as const, renderScale: 0.75, msaa: false };
    const turn = new AbortController();
    await backend.prepareQuality(low, turn.signal);
    expect(rendering).toHaveBeenCalledOnce();
    expect(gl.setDrawingBufferSize).not.toHaveBeenCalled();
    expect(gl.initRenderTarget).toHaveBeenCalledWith(expect.objectContaining({ width: 1024 }));
    expect(oldDispose).not.toHaveBeenCalled();
    expect(retire).not.toHaveBeenCalled();
    turn.abort();
    expect(retire).toHaveBeenCalledOnce();
    expect(shadow.map).toBe(oldMap);
    await backend.prepareQuality(low, new AbortController().signal);
    backend.setQuality(low);
    backend.resize(1280, 720, 1);
    expect(gl.setDrawingBufferSize).toHaveBeenCalledOnce();
    expect(gl.setDrawingBufferSize).toHaveBeenCalledWith(1280, 720, 0.75);
    expect(oldDispose).toHaveBeenCalledOnce();
    expect(shadow.map.width).toBe(1024);
    expect(retire).toHaveBeenCalledTimes(2);
    backend.dispose();
    expect(retire).toHaveBeenCalledTimes(3);
  });

  it('GPU-3 & GPU-5a: cloned Floor markings geometries are tracked for disposal and procedural PMREM scene is disposed immediately', async () => {
    // 1. GPU-3: suppressLegacyFloorMarkingsForPatches pushes cloned geometry into disposableSink
    const manifest: FloorPrintManifestJson = {
      version: 1,
      pixelsPerMetre: 128,
      patches: [
        {
          material: 'Matte PVC court',
          plane: [0, 0, 0],
          offset: [0, 0],
          vertices: [
            [-5, -5],
            [5, -5],
            [5, 5],
            [-5, -5],
            [5, 5],
            [-5, 5],
          ],
        },
      ],
    };

    const root = new THREE.Group();
    const geo = new THREE.BufferGeometry();
    geo.setAttribute(
      'position',
      new THREE.Float32BufferAttribute(
        [
          // Tri 0: coplanar floor marking inside patch (removed)
          0, 0.001, 0, 1, 0.001, 0, 0.5, 0.001, 1,
          // Tri 1: elevated barrier marking (kept)
          0, 0.6, 0, 1, 0.6, 0, 0.5, 0.6, 1,
        ],
        3,
      ),
    );
    geo.setIndex([0, 1, 2, 3, 4, 5]);
    const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ name: 'Floor markings red' }));
    root.add(mesh);

    const sink: Array<{ dispose(): void }> = [];
    const clonedGeos = suppressLegacyFloorMarkingsForPatches(root, manifest, sink);
    expect(clonedGeos.length).toBe(1);
    expect(sink).toContain(clonedGeos[0]);
    expect(mesh.geometry).toBe(clonedGeos[0]);

    let clonedDisposed = false;
    clonedGeos[0].addEventListener('dispose', () => {
      clonedDisposed = true;
    });
    for (const res of sink) res.dispose();
    expect(clonedDisposed).toBe(true);
    geo.dispose();
    (mesh.material as THREE.Material).dispose();

    // 2. GPU-5a: ArenaSceneManager.initEnvironment() disposes envSceneProcedural immediately and guards post-dispose HDR callback
    const envGeometries = new Set<THREE.BufferGeometry>();
    const envMaterials = new Set<THREE.Material>();
    let disposedGeoCount = 0;
    let disposedMatCount = 0;

    let resolveHdr!: (tex: THREE.DataTexture | null) => void;
    const mockLoader = {
      loadHdr: vi.fn(
        () =>
          new Promise<THREE.DataTexture | null>((resolve) => {
            resolveHdr = resolve;
          }),
      ),
      dispose: vi.fn(),
    } as unknown as AssetModelLoader;

    const fromEquirectangular = vi.fn(() => ({
      texture: new THREE.Texture(),
      dispose: vi.fn(),
    }));
    const pmremGen = {
      fromScene: vi.fn((envScene: THREE.Scene) => {
        envScene.traverse((obj) => {
          if (obj instanceof THREE.Mesh) {
            if (!envGeometries.has(obj.geometry)) {
              envGeometries.add(obj.geometry);
              obj.geometry.addEventListener('dispose', () => {
                disposedGeoCount += 1;
              });
            }
            const mat = obj.material as THREE.Material;
            if (!envMaterials.has(mat)) {
              envMaterials.add(mat);
              mat.addEventListener('dispose', () => {
                disposedMatCount += 1;
              });
            }
          }
        });
        return { texture: new THREE.Texture(), dispose: vi.fn() };
      }),
      fromEquirectangular,
      dispose: vi.fn(),
    };

    const scene = new THREE.Scene();
    const mgr = new ArenaSceneManager(scene, mockLoader, false, 4);
    mgr.initEnvironment(pmremGen);

    expect(envGeometries.size).toBeGreaterThanOrEqual(3);
    expect(envMaterials.size).toBeGreaterThanOrEqual(5);
    expect(disposedGeoCount).toBe(envGeometries.size);
    expect(disposedMatCount).toBe(envMaterials.size);

    // Dispose manager before HDR finishes -> callback must NOT call fromEquirectangular
    mgr.dispose();
    const lateHdr = new THREE.DataTexture(new Uint8Array(4), 1, 1);
    resolveHdr(lateHdr);
    await new Promise((r) => setTimeout(r, 10));
    expect(fromEquirectangular).not.toHaveBeenCalled();
    lateHdr.dispose();
  });

  it.each([true, false])('GPU-4: a robot owns screen UVs but the shared loader owns the atlas and module (isWebGpu = %s)', async (isWebGpu) => {
    const atlas = new THREE.Texture();
    const screen = new THREE.Mesh(new THREE.PlaneGeometry(0.115, 0.100),
      new THREE.MeshStandardMaterial({ name: 'armor_screen' }));
    screen.name = 'Screen';
    const body = new THREE.Group();
    body.name = 'base_link';
    body.scale.setScalar(0.25);
    body.position.set(0.025, 0.010, -0.1);
    const sharedLoader = {
      loadGlb: vi.fn(async () => ({ scene: new THREE.Group().add(screen) })),
      loadTexture: vi.fn(async () => atlas),
    } as unknown as AssetModelLoader;
    const mockLoader = {
      loadJson: vi.fn(async (rel: string) => rel.endsWith('robot.json') ? {
        profileId: 'test_bot', ...robotBodyPaths, mounts: { armor: [
          { id: 0, parentLink: 'base_link', localPosMj: [0.3, 0.01, 0.1], outwardNormalMj: [1, 0, 0.2] },
          { id: 1, parentLink: 'base_link', localPosMj: [0.02, -0.3, 0.1], outwardNormalMj: [0, -1, 0.2] },
        ] },
      } : { materials: {}, links: {} }),
      loadGlb: vi.fn(async () => ({ scene: body })),
      loadText: vi.fn(async () => robotBodyXml), dispose: vi.fn(),
    } as unknown as AssetModelLoader;
    const scene = new THREE.Scene();
    const rig = new RobotVisualRigManager(sharedLoader, scene, isWebGpu, 4, () => mockLoader);
    await rig.ensureRobotModel('test_bot');
    expect(sharedLoader.loadGlb).toHaveBeenCalledWith('robots/shared/armor-module.glb');
    expect(sharedLoader.loadTexture).toHaveBeenCalledWith('robots/shared/armor-matrix.png', expect.objectContaining({
      srgb: false, flipY: false, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter,
    }));
    const sharedDisposed = vi.fn();
    atlas.addEventListener('dispose', sharedDisposed);
    screen.geometry.addEventListener('dispose', sharedDisposed);

    const baseRobot = {
      robotId: 3,
      team: 'red' as const,
      profileId: 'test_bot',
      armorNumber: 3,
      position: { x: 0, y: 0, z: 0 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
      joints: {},
      gimbalYawRad: 0,
      gimbalPitchRad: 0,
      hp: 200,
      maxHp: 200,
      hpRatio: 1,
      heatRatio: 0,
      isHeatLocked: false,
      respawnProgress: 0,
      ledState: RobotLedState.Normal,
      isLocalPlayer: false,
      isAlive: true,
    };

    const blue = { ...baseRobot, team: 'blue' as const, robotId: 107, armorNumber: 7 };
    rig.syncRobots([baseRobot, blue], 100, false, 3, false);
    scene.updateMatrixWorld(true);
    const mounted = (id: number, mount: number) => scene.getObjectByName('Robot_' + id)!
      .getObjectByName('Armor_' + mount)!.getObjectByName('Screen') as THREE.Mesh<THREE.BufferGeometry, THREE.MeshStandardMaterial>;
    const front = mounted(3, 0), right = mounted(3, 1), other = mounted(107, 0);
    expect(front.getWorldPosition(new THREE.Vector3()).distanceTo(new THREE.Vector3(0.3, 0.1, -0.01))).toBeLessThan(1e-8);
    expect(right.getWorldPosition(new THREE.Vector3()).distanceTo(new THREE.Vector3(0.02, 0.1, 0.3))).toBeLessThan(1e-8);
    expect(front.getWorldDirection(new THREE.Vector3()).distanceTo(new THREE.Vector3(1, 0.2, 0).normalize())).toBeLessThan(1e-8);
    expect(front.geometry).toBe(right.geometry);
    expect(front.geometry).not.toBe(other.geometry);
    expect(front.material).toBe(right.material);
    expect(front.material.emissiveMap).toBe(atlas);
    expect(other.material.emissiveMap).toBe(atlas);
    if (isWebGpu) {
      expect(front.material.customProgramCacheKey()).not.toEqual(other.material.customProgramCacheKey());
    } else {
      expect(front.material.customProgramCacheKey()).toEqual(other.material.customProgramCacheKey());
    }
    const disposed = vi.fn();
    front.geometry.addEventListener('dispose', disposed);
    const retired = vi.fn();
    front.material.addEventListener('dispose', retired);
    rig.syncRobots([blue], 200, false, 3, false);
    expect(disposed).toHaveBeenCalledOnce();
    expect(retired).toHaveBeenCalledOnce();
    expect(other.material.emissive.b).toBe(1);
    rig.invalidateRobotModel('test_bot');
    expect(mockLoader.dispose).toHaveBeenCalledOnce();
    expect(sharedDisposed).not.toHaveBeenCalled();
    rig.dispose();
    atlas.dispose();
    screen.geometry.dispose();
    screen.material.dispose();
  });

  it('GPU-5b: AssetModelLoader.dispose() disposes cached GLB geometries/materials/textures AND post-dispose in-flight textures/HDR/GLBs', async () => {
    const validGlbBuf = buildMinimalGlbBuffer();
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => new Response(validGlbBuf, { status: 200 })) as typeof fetch;

    try {
      // 1. Cached GLB resource cleanup on dispose()
      const embeddedTex = new THREE.Texture();
      const glbMat = new THREE.MeshStandardMaterial({ map: embeddedTex });
      const glbGeo = new THREE.BoxGeometry(1, 1, 1);
      const glbScene = new THREE.Group();
      glbScene.add(new THREE.Mesh(glbGeo, glbMat));

      let texDisposed = false;
      let matDisposed = false;
      let geoDisposed = false;
      embeddedTex.addEventListener('dispose', () => {
        texDisposed = true;
      });
      glbMat.addEventListener('dispose', () => {
        matDisposed = true;
      });
      glbGeo.addEventListener('dispose', () => {
        geoDisposed = true;
      });

      let resolveDeferredGlb!: (gltf: GLTF) => void;
      let parseCallCount = 0;
      vi.spyOn(GLTFLoader.prototype, 'parseAsync').mockImplementation(() => {
        parseCallCount += 1;
        if (parseCallCount === 1) {
          return Promise.resolve({ scene: glbScene, scenes: [glbScene] } as unknown as GLTF);
        }
        return new Promise<GLTF>((resolve) => {
          resolveDeferredGlb = resolve;
        });
      });

      let resolveLateTex!: (tex: THREE.Texture) => void;
      vi.spyOn(THREE.TextureLoader.prototype, 'loadAsync').mockImplementation(
        () =>
          new Promise<THREE.Texture>((resolve) => {
            resolveLateTex = resolve;
          }),
      );

      let resolveLateHdr!: (hdr: THREE.DataTexture) => void;
      vi.spyOn(RGBELoader.prototype, 'loadAsync').mockImplementation(
        () =>
          new Promise<THREE.DataTexture>((resolve) => {
            resolveLateHdr = resolve;
          }),
      );

      const loader = new AssetModelLoader({ assetBaseUrl: './assets', corruptAssetRecovery: null });
      await loader.loadGlb('arenas/test/cached.glb');

      // Kick off in-flight GLB, Texture, and HDR before dispose()
      const lateGlbPromise = loader.loadGlb('arenas/test/inflight.glb');
      const lateTexPromise = loader.loadTexture('arenas/test/late.png');
      const lateHdrPromise = loader.loadHdr('environments/shenzhen_bay_sports_center_gymnasium/env.hdr');

      await vi.waitFor(() => {
        expect(resolveDeferredGlb).toBeTypeOf('function');
        expect(resolveLateTex).toBeTypeOf('function');
        expect(resolveLateHdr).toBeTypeOf('function');
      });

      // Dispose loader -> cached GLB resources MUST be disposed synchronously
      loader.dispose();
      expect(texDisposed).toBe(true);
      expect(matDisposed).toBe(true);
      expect(geoDisposed).toBe(true);

      // Now settle all 3 in-flight promises AFTER dispose() -> each MUST immediately dispose its GPU resources
      const lateGlbTex = new THREE.Texture();
      const lateGlbMat = new THREE.MeshStandardMaterial({ map: lateGlbTex });
      const lateGlbGeo = new THREE.BoxGeometry(1, 1, 1);
      const lateGlbScene = new THREE.Group();
      lateGlbScene.add(new THREE.Mesh(lateGlbGeo, lateGlbMat));
      let lateGlbTexDisposed = false;
      let lateGlbMatDisposed = false;
      let lateGlbGeoDisposed = false;
      lateGlbTex.addEventListener('dispose', () => {
        lateGlbTexDisposed = true;
      });
      lateGlbMat.addEventListener('dispose', () => {
        lateGlbMatDisposed = true;
      });
      lateGlbGeo.addEventListener('dispose', () => {
        lateGlbGeoDisposed = true;
      });

      const lateTex = new THREE.Texture();
      let lateTexDisposed = false;
      lateTex.addEventListener('dispose', () => {
        lateTexDisposed = true;
      });

      const lateHdr = new THREE.DataTexture(new Uint8Array(4), 1, 1);
      let lateHdrDisposed = false;
      lateHdr.addEventListener('dispose', () => {
        lateHdrDisposed = true;
      });

      resolveDeferredGlb({ scene: lateGlbScene, scenes: [lateGlbScene] } as unknown as GLTF);
      resolveLateTex(lateTex);
      resolveLateHdr(lateHdr);

      await lateGlbPromise;
      await lateTexPromise;
      const hdrResult = await lateHdrPromise;

      expect(lateGlbTexDisposed).toBe(true);
      expect(lateGlbMatDisposed).toBe(true);
      expect(lateGlbGeoDisposed).toBe(true);
      expect(lateTexDisposed).toBe(true);
      expect(lateHdrDisposed).toBe(true);
      expect(hdrResult).toBeNull();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('GPU-6: ArenaViewportController re-applies active industrial camera config after backend init / WebGPU<->WebGL2 switch', async () => {
    const prevState = useAppStore.getState();
    useAppStore.setState({
      capabilities: { ...prevState.capabilities, localEngineConnected: true },
      lease: { ...prevState.lease, isSelfActiveController: true },
      sensorsStatus: {
        ...prevState.sensorsStatus,
        enabled: true,
        cameraWidth: 1280,
        cameraHeight: 720,
        cameraFps: 45,
        cameraLiveSettings: {
          streaming: true, width: 1280, height: 720, frameRate: 45,
          gainDb: 0, exposureUs: 2000, autoExposure: false, revision: 1,
        },
      },
      renderQuality: {
        ...prevState.renderQuality,
        aimbotImaging: { ...prevState.renderQuality.aimbotImaging, exposureEv: -3.5 },
      },
    });

    const configuredCalls: IndustrialCameraConfig[] = [];
    const subscribeCalls = vi.fn(() => () => {});
    const mockCamSource: IIndustrialCameraSource = {
      configure: vi.fn((cfg) => configuredCalls.push(cfg)),
      subscribe: subscribeCalls,
      getBandwidthMbps: () => 0,
    };

    const mockBackend: IRenderBackend = {
      id: 'three-webgl2',
      init: vi.fn(async () => {}),
      loadArena: vi.fn(async () => {}),
      ensureRobotModel: vi.fn(async () => {}),
      setQuality: vi.fn(),
      resize: vi.fn(),
      render: vi.fn(),
      getIndustrialCameraSource: () => mockCamSource,
      getStats: () => ({
        backendId: 'three-webgl2',
        backendBadge: 'Three.js · WebGL2',
        gpuName: 'Mock WebGL2 GPU',
        fps: 60,
        frameTimeMs: 16.6,
        drawCalls: 10,
        triangles: 1000,
        activeArenaId: 'rmuc2027_7v7',
      }),
      dispose: vi.fn(),
    };

    const mockRuntime = {
      attachViewportBootDriver: vi.fn(() => () => {}),
      subscribeArenaAssetsReady: vi.fn(() => () => {}),
      resolveAssetUrl: vi.fn(async (rel: string) => rel),
      reportRestoreProgress: vi.fn(),
      waitForBootAssetsReady: vi.fn(async () => {}),
      notifyArenaVisualReady: vi.fn(),
      localEngine: { isConnected: () => true, sendSmicFrame: vi.fn() },
    } as unknown as SimMasterRuntime;

    try {
      const { canvas } = createMockCanvas();
      const ctrl = new ArenaViewportController(
        {},
        {
          runtime: mockRuntime,
          backendFactory: () => mockBackend,
        },
      );

      ctrl.mount(canvas, 'three-webgl2', {} as InputAdapter);
      await vi.waitFor(() => {
        expect(subscribeCalls).toHaveBeenCalledTimes(1);
      });

      expect(configuredCalls.length).toBeGreaterThanOrEqual(1);
      const lastCfg = configuredCalls[configuredCalls.length - 1];
      expect(lastCfg.enabled).toBe(true);
      expect(lastCfg.width).toBe(1280);
      expect(lastCfg.height).toBe(720);
      expect(lastCfg.targetFps).toBe(45);
      expect(lastCfg.exposureEv).toBeCloseTo(-3.5, 4);

      ctrl.dispose();
    } finally {
      useAppStore.setState({
        capabilities: prevState.capabilities,
        lease: prevState.lease,
        sensorsStatus: prevState.sensorsStatus,
        renderQuality: prevState.renderQuality,
      });
    }
  });

  it('UI-1 (videoOrientation): reversed orientation applies a genuine 180-degree camera roll in FPV/aimbot preview and propagates through ArenaViewportController', async () => {
    const fpvFrame = makeSampleFrame({ cameraMode: 1 });
    const broadcastFrame = makeSampleFrame({ cameraMode: 3 });
    const aimbotPreviewFrame = makeSampleFrame({
      cameraMode: 3,
      quality: { ...DEFAULT_RENDER_QUALITY, previewAimbotCamera: true },
    });

    // 1. Pure transform helper checks
    expect(applyVideoOrientationToFrame(fpvFrame, 'normal').mainCamera.up).toEqual({ x: 0, y: 0, z: 1 });

    const reversedFpv = applyVideoOrientationToFrame(fpvFrame, 'reversed');
    expect(reversedFpv.mainCamera.up).toEqual({ x: -0, y: -0, z: -1 });
    // Input frame must not be mutated in place
    expect(fpvFrame.mainCamera.up).toEqual({ x: 0, y: 0, z: 1 });

    // Non-FPV spectator camera stays upright when aimbot preview is off
    expect(applyVideoOrientationToFrame(broadcastFrame, 'reversed').mainCamera.up).toEqual({
      x: 0,
      y: 0,
      z: 1,
    });

    // Aimbot preview flips industrialCamera.up 180 degrees
    const reversedAimbot = applyVideoOrientationToFrame(aimbotPreviewFrame, 'reversed');
    expect(reversedAimbot.industrialCamera?.up).toEqual({ x: -0, y: -0, z: -1 });

    // 2. Verify Three.js PerspectiveCamera undergoes a true 180-degree roll around viewing axis
    const camNormal = new THREE.PerspectiveCamera(68, 16 / 9, 0.04, 140);
    const camReversed = new THREE.PerspectiveCamera(68, 16 / 9, 0.04, 140);
    mujocoCameraToThree(fpvFrame.mainCamera, camNormal);
    mujocoCameraToThree(reversedFpv.mainCamera, camReversed);
    camNormal.updateMatrixWorld(true);
    camReversed.updateMatrixWorld(true);

    const normalUp = new THREE.Vector3(0, 1, 0).applyQuaternion(camNormal.quaternion);
    const reversedUp = new THREE.Vector3(0, 1, 0).applyQuaternion(camReversed.quaternion);
    const normalFwd = new THREE.Vector3(0, 0, -1).applyQuaternion(camNormal.quaternion);
    const reversedFwd = new THREE.Vector3(0, 0, -1).applyQuaternion(camReversed.quaternion);
    expect(normalUp.dot(reversedUp)).toBeCloseTo(-1, 5);
    expect(normalFwd.dot(reversedFwd)).toBeCloseTo(1, 5);

    // 3. End-to-end propagation through ArenaViewportController.stepFrameTick()
    const prevState = useAppStore.getState();
    useAppStore.setState({ screen: 'arena' });

    const renderedFrames: RenderFrameState[] = [];
    const mockBackend: IRenderBackend = {
      id: 'three-webgl2',
      init: vi.fn(async () => {}),
      loadArena: vi.fn(async () => {}),
      ensureRobotModel: vi.fn(async () => {}),
      setQuality: vi.fn(),
      resize: vi.fn(),
      render: vi.fn((f) => renderedFrames.push(f)),
      getIndustrialCameraSource: () => null,
      getStats: () => ({
        backendId: 'three-webgl2',
        backendBadge: 'Three.js · WebGL2',
        gpuName: 'Mock GPU',
        fps: 60,
        frameTimeMs: 16.6,
        drawCalls: 0,
        triangles: 0,
        activeArenaId: 'rmuc2027_7v7',
      }),
      dispose: vi.fn(),
    };

    const mockRuntime = {
      attachViewportBootDriver: vi.fn(() => () => {}),
      subscribeArenaAssetsReady: vi.fn(() => () => {}),
      resolveAssetUrl: vi.fn(async (rel: string) => rel),
      reportRestoreProgress: vi.fn(),
      waitForBootAssetsReady: vi.fn(async () => {}),
      notifyArenaVisualReady: vi.fn(),
      isTestSlowdownEnabled: () => false,
      localEngine: { isConnected: () => false, sendSmicFrame: vi.fn() },
      session: {
        pushInput: vi.fn(),
        stepFrame: vi.fn(),
        getLatestRenderFrame: () => makeSampleFrame({ cameraMode: 1 }),
        getLatestMatchSnapshot: () => ({ elapsedSeconds: 0, robots: [] }),
        getPerformanceStats: () => ({ localRobotTimeScale: 1 }),
      },
    } as unknown as SimMasterRuntime;

    try {
      const { canvas } = createMockCanvas();
      const ctrl = new ArenaViewportController(
        {},
        {
          runtime: mockRuntime,
          backendFactory: () => mockBackend,
          now: () => 1000,
        },
      );
      ctrl.mount(canvas, 'three-webgl2', { poll: () => null } as unknown as InputAdapter);
      // The controller must never submit on a surface that is still initializing.
      expect(renderedFrames).toHaveLength(0);
      await vi.waitFor(() => expect(mockRuntime.reportRestoreProgress)
        .toHaveBeenCalledWith(expect.objectContaining({ percent: 96 })));

      ctrl.setVideoOrientation('reversed');
      expect(ctrl.getVideoOrientation()).toBe('reversed');
      ctrl.stepFrameTick(1050);

      expect(renderedFrames.length).toBe(1);
      expect(renderedFrames[0].mainCamera.up.z).toBe(-1);

      ctrl.setVideoOrientation('normal');
      ctrl.stepFrameTick(1100);
      expect(renderedFrames.length).toBe(2);
      expect(renderedFrames[1].mainCamera.up.z).toBe(1);

      ctrl.dispose();
    } finally {
      useAppStore.setState({ screen: prevState.screen });
    }
  });
});

import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RENDER_QUALITY, RobotLedState, type RenderRobotState } from '@/contracts';
import {
  ArenaEnvironmentAndLighting,
  COURT_SURFACE_PROFILES,
  DEFAULT_SCENE_ENV_INTENSITY,
  SIMULATED_RT_SCENE_ENV_INTENSITY,
  bindMaterialEnvMap,
  shadowMapSizeForPreset,
  type PmremGeneratorLike,
} from '../ArenaEnvironmentAndLighting';
import {
  ArenaSceneManager,
  STATION_CHAMBER_LAMP_DECAY,
  STATION_CHAMBER_LAMP_DISTANCE,
  STATION_CHAMBER_LAMP_MAX_INTENSITY,
  computeStationChamberLampIntensity,
} from '../ArenaSceneManager';
import type { AssetModelLoader } from '../AssetModelLoader';
import { RobotVisualRigManager } from '../RobotVisualRig';
import {
  SIMULATED_REFLECTION_GLSL_FRAG,
  SimulatedFloorReflector,
  applyObliqueNearClipPlane,
  computeSimulatedReflectionSize,
  type ReflectorRendererLike,
} from '../SimulatedFloorReflector';
import { ThreeJsRenderBackend } from '../ThreeJsRenderBackend';

const callTimeline: string[] = [];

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

    setPixelRatio = vi.fn((r: number) => {
      this.pixelRatio = r;
      callTimeline.push('webgl.setPixelRatio');
    });
    getPixelRatio = vi.fn(() => this.pixelRatio);
    setSize = vi.fn((w: number, h: number) => {
      this.width = w;
      this.height = h;
      callTimeline.push('webgl.setSize');
    });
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
    setClearAlpha = vi.fn((alpha: number) => {
      this.clearAlpha = alpha;
    });
    getRenderTarget = vi.fn(() => null);
    setRenderTarget = vi.fn();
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
    }
  }

  class MockPMREMGenerator {
    fromScene = vi.fn(() => {
      callTimeline.push('webgl.pmrem.fromScene');
      const tex = new actual.Texture();
      tex.mapping = actual.CubeUVReflectionMapping;
      return { texture: tex, dispose: vi.fn() };
    });
    fromEquirectangular = vi.fn(() => {
      callTimeline.push('webgl.pmrem.fromEquirectangular');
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

vi.mock('three/webgpu', async () => {
  const actualThree = await vi.importActual<typeof import('three')>('three');

  class MockWebGPURenderer {
    domElement: HTMLCanvasElement;
    outputColorSpace = actualThree.SRGBColorSpace;
    toneMapping = actualThree.ACESFilmicToneMapping;
    toneMappingExposure = 1;
    shadowMap = { enabled: true, type: actualThree.PCFSoftShadowMap };
    onDeviceLost: ((info: unknown) => void) | null = vi.fn();
    dispose = vi.fn();
    setPixelRatio = vi.fn(() => {
      callTimeline.push('webgpu.setPixelRatio');
    });
    setSize = vi.fn(() => {
      callTimeline.push('webgpu.setSize');
    });
    render = vi.fn();
    backend = {
      isWebGPUBackend: true,
      context: { unconfigure: vi.fn() },
      device: {
        adapterInfo: { description: 'Mock WebGPU Adapter' },
        destroy: vi.fn(),
      },
    };

    constructor(params?: { canvas?: HTMLCanvasElement }) {
      this.domElement = params?.canvas ?? ({} as HTMLCanvasElement);
    }

    async init(): Promise<void> {
      callTimeline.push('webgpu.init');
    }
  }

  class MockWebGpuPMREMGenerator {
    fromScene = vi.fn(() => {
      callTimeline.push('webgpu.pmrem.fromScene');
      const tex = new actualThree.Texture();
      tex.mapping = actualThree.CubeUVReflectionMapping;
      (tex as THREE.Texture & { isPMREMTexture?: boolean }).isPMREMTexture = true;
      return { texture: tex, dispose: vi.fn() };
    });
    fromEquirectangular = vi.fn(() => {
      callTimeline.push('webgpu.pmrem.fromEquirectangular');
      const tex = new actualThree.Texture();
      tex.mapping = actualThree.CubeUVReflectionMapping;
      (tex as THREE.Texture & { isPMREMTexture?: boolean }).isPMREMTexture = true;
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

function makeFakePmremTex(): THREE.Texture {
  const tex = new THREE.Texture();
  tex.mapping = THREE.CubeUVReflectionMapping;
  (tex as THREE.Texture & { isPMREMTexture?: boolean }).isPMREMTexture = true;
  return tex;
}

describe('WebGPU IBL / PMREM Parity & Deferred RenderTarget Lifecycle', () => {
  const origNavigatorGpuDescriptor = Object.getOwnPropertyDescriptor(navigator, 'gpu');
  const origRaf = globalThis.requestAnimationFrame;
  const origCancelRaf = globalThis.cancelAnimationFrame;

  beforeEach(() => {
    callTimeline.length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (origNavigatorGpuDescriptor) {
      Object.defineProperty(navigator, 'gpu', origNavigatorGpuDescriptor);
    } else {
      delete (navigator as unknown as Record<string, unknown>).gpu;
    }
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCancelRaf;
  });

  it('initializes renderer quality and resize strictly BEFORE PMREM initEnvironment on both WebGPU and WebGL2', async () => {
    Object.defineProperty(navigator, 'gpu', {
      configurable: true,
      value: { requestAdapter: vi.fn() },
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    // 1. WebGPU path
    const webgpuBackend = new ThreeJsRenderBackend({ preferredBackend: 'three-webgpu' });
    await webgpuBackend.init(createMockCanvas(), DEFAULT_RENDER_QUALITY);

    const gpuSetPixelRatioIdx = callTimeline.indexOf('webgpu.setPixelRatio');
    const gpuSetSizeIdx = callTimeline.indexOf('webgpu.setSize');
    const gpuPmremIdx = callTimeline.indexOf('webgpu.pmrem.fromScene');
    expect(gpuSetPixelRatioIdx).toBeGreaterThanOrEqual(0);
    expect(gpuSetSizeIdx).toBeGreaterThanOrEqual(0);
    expect(gpuPmremIdx).toBeGreaterThan(gpuSetPixelRatioIdx);
    expect(gpuPmremIdx).toBeGreaterThan(gpuSetSizeIdx);
    webgpuBackend.dispose();

    // 2. WebGL2 path
    callTimeline.length = 0;
    const renderPost = vi.spyOn(EffectComposer.prototype, 'render').mockImplementation(() => {});
    let release!: () => void;
    const bootAssetsReady = new Promise<void>((resolve) => { release = resolve; });
    const webglBackend = new ThreeJsRenderBackend({ preferredBackend: 'three-webgl2', bootAssetsReady });
    const webglInit = webglBackend.init(createMockCanvas(), DEFAULT_RENDER_QUALITY);
    expect(callTimeline).toContain('webgl.setSize');
    expect(callTimeline).not.toContain('webgl.pmrem.fromScene');
    release();
    await webglInit;

    const glSetPixelRatioIdx = callTimeline.indexOf('webgl.setPixelRatio');
    const glSetSizeIdx = callTimeline.indexOf('webgl.setSize');
    const glPmremIdx = callTimeline.indexOf('webgl.pmrem.fromScene');
    expect(glSetPixelRatioIdx).toBeGreaterThanOrEqual(0);
    expect(glSetSizeIdx).toBeGreaterThanOrEqual(0);
    expect(glPmremIdx).toBeGreaterThan(glSetPixelRatioIdx);
    expect(glPmremIdx).toBeGreaterThan(glSetSizeIdx);
    expect(renderPost).not.toHaveBeenCalled();
    await webglBackend.prewarmSceneAsync({ coldBoot: true });
    expect(renderPost).toHaveBeenCalledTimes(1);
    webglBackend.dispose();
  });

  it('bindMaterialEnvMap invalidates WebGPU RenderObject cache keys across same-mapping PMREM swaps without churning WebGL2', () => {
    const texA = makeFakePmremTex();
    const texB = makeFakePmremTex();
    expect(texA.mapping).toBe(texB.mapping);
    expect(texA.id).not.toBe(texB.id);

    // WebGPU material: cache key changes on texA -> texB even though both have CubeUVReflectionMapping
    const gpuMat = new THREE.MeshPhysicalMaterial({ clearcoat: 1.0, ior: 1.49 });
    const v0 = gpuMat.version;
    expect(bindMaterialEnvMap(gpuMat, texA, true)).toBe(true);
    const keyA = gpuMat.customProgramCacheKey();
    const v1 = gpuMat.version;
    expect(gpuMat.envMap).toBe(texA);
    expect(keyA).toContain(`|env:${texA.id}`);
    expect(v1).toBeGreaterThan(v0);

    // Idempotent re-bind with same texture must NOT bump material version
    expect(bindMaterialEnvMap(gpuMat, texA, true)).toBe(false);
    expect(gpuMat.version).toBe(v1);

    // Upgrade to HDR PMREM texture B -> distinct cache key + version bump
    expect(bindMaterialEnvMap(gpuMat, texB, true)).toBe(true);
    const keyB = gpuMat.customProgramCacheKey();
    expect(gpuMat.envMap).toBe(texB);
    expect(keyB).toContain(`|env:${texB.id}`);
    expect(keyB).not.toBe(keyA);
    expect(gpuMat.version).toBeGreaterThan(v1);

    // Preserves any pre-existing customProgramCacheKey prefix
    const customMat = new THREE.MeshStandardMaterial();
    customMat.customProgramCacheKey = () => 'custom-prefix-v1';
    bindMaterialEnvMap(customMat, texA, true);
    expect(customMat.customProgramCacheKey()).toBe(`custom-prefix-v1|env:${texA.id}`);
    bindMaterialEnvMap(customMat, texB, true);
    expect(customMat.customProgramCacheKey()).toBe(`custom-prefix-v1|env:${texB.id}`);

    // WebGL2 material: updates envMap & needsUpdate without mutating customProgramCacheKey
    const glMat = new THREE.MeshStandardMaterial();
    const origGlKey = glMat.customProgramCacheKey();
    expect(bindMaterialEnvMap(glMat, texA, false)).toBe(true);
    expect(glMat.customProgramCacheKey()).toBe(origGlKey);
    expect(bindMaterialEnvMap(glMat, texB, false)).toBe(true);
    expect(glMat.customProgramCacheKey()).toBe(origGlKey);

    gpuMat.dispose();
    customMat.dispose();
    glMat.dispose();
    texA.dispose();
    texB.dispose();
  });

  it('defers disposal of replaced PMREM RenderTarget by 2 animation frames and flushes cleanly on early dispose()', async () => {
    const rafQueue = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    });
    globalThis.cancelAnimationFrame = vi.fn((id: number) => {
      rafQueue.delete(id);
    });
    const flushOneRaf = () => {
      const entries = Array.from(rafQueue.entries());
      rafQueue.clear();
      for (const [, cb] of entries) cb(performance.now());
    };

    const proceduralTex = makeFakePmremTex();
    const hdrTex = makeFakePmremTex();
    const proceduralDispose = vi.fn();
    const hdrDispose = vi.fn();

    let resolveHdr!: (tex: THREE.DataTexture | null) => void;
    const mockLoader = {
      loadHdr: vi.fn(
        () =>
          new Promise<THREE.DataTexture | null>((resolve) => {
            resolveHdr = resolve;
          }),
      ),
    } as unknown as AssetModelLoader;

    const pmremGen: PmremGeneratorLike = {
      fromScene: vi.fn(() => ({ texture: proceduralTex, dispose: proceduralDispose })),
      fromEquirectangular: vi.fn(() => ({ texture: hdrTex, dispose: hdrDispose })),
      fromEquirectangularAsync: vi.fn(async () => ({ texture: hdrTex, dispose: hdrDispose })),
      dispose: vi.fn(),
    };

    // Case A: normal 2-rAF deferred disposal lifecycle
    const sceneA = new THREE.Scene();
    const envA = new ArenaEnvironmentAndLighting(sceneA, mockLoader, true, () => ({
      venue: [],
      court: [],
      prop: [],
    }));
    envA.initEnvironment(pmremGen);
    expect(sceneA.environment).toBe(proceduralTex);
    expect((sceneA as THREE.Scene & { environmentIntensity: number }).environmentIntensity).toBe(
      DEFAULT_SCENE_ENV_INTENSITY,
    );

    const hdrDataTex = new THREE.DataTexture(new Uint16Array(4 * 4 * 4), 4, 4, THREE.RGBAFormat, THREE.HalfFloatType);
    resolveHdr(hdrDataTex);
    await vi.waitFor(() => {
      expect(sceneA.environment).toBe(hdrTex);
    });

    // MUST NOT dispose previous PMREM RenderTarget synchronously!
    expect(proceduralDispose).toHaveBeenCalledTimes(0);
    expect(pmremGen.fromEquirectangularAsync).toHaveBeenCalledTimes(1);

    // After 1 rAF -> STILL alive for in-flight WebGPU command buffers!
    flushOneRaf();
    expect(proceduralDispose).toHaveBeenCalledTimes(0);

    // After 2nd rAF -> safely disposed exactly once!
    flushOneRaf();
    expect(proceduralDispose).toHaveBeenCalledTimes(1);

    envA.dispose();
    expect(hdrDispose).toHaveBeenCalledTimes(1);
    expect(proceduralDispose).toHaveBeenCalledTimes(1);

    // Case B: early dispose() BEFORE 2 rAFs elapse -> cancels rAFs & flushes immediately with 0 leaks
    const procDisposeB = vi.fn();
    const hdrDisposeB = vi.fn();
    let resolveHdrB!: (tex: THREE.DataTexture | null) => void;
    const loaderB = {
      loadHdr: vi.fn(
        () =>
          new Promise<THREE.DataTexture | null>((resolve) => {
            resolveHdrB = resolve;
          }),
      ),
    } as unknown as AssetModelLoader;
    const pmremGenB: PmremGeneratorLike = {
      fromScene: vi.fn(() => ({ texture: makeFakePmremTex(), dispose: procDisposeB })),
      fromEquirectangular: vi.fn(() => ({ texture: makeFakePmremTex(), dispose: hdrDisposeB })),
      dispose: vi.fn(),
    };

    const sceneB = new THREE.Scene();
    const envB = new ArenaEnvironmentAndLighting(sceneB, loaderB, true, () => ({
      venue: [],
      court: [],
      prop: [],
    }));
    envB.initEnvironment(pmremGenB);
    resolveHdrB(hdrDataTex);
    await vi.waitFor(() => {
      expect(pmremGenB.fromEquirectangular).toHaveBeenCalledTimes(1);
    });
    expect(procDisposeB).toHaveBeenCalledTimes(0);

    // Dispose immediately before any rAF fires
    envB.dispose();
    expect(procDisposeB).toHaveBeenCalledTimes(1);
    expect(hdrDisposeB).toHaveBeenCalledTimes(1);

    // Flushing queued frames later must never double-dispose
    flushOneRaf();
    flushOneRaf();
    expect(procDisposeB).toHaveBeenCalledTimes(1);

    hdrDataTex.dispose();
    proceduralTex.dispose();
    hdrTex.dispose();
  });

  it('rebinds Crystal sleeve, metallic props, perimeter net, stickers, venue fast-path, and robots cleanly on WebGPU HDR upgrade', async () => {
    const proceduralTex = makeFakePmremTex();
    const hdrTex = makeFakePmremTex();
    const proceduralDispose = vi.fn();
    const hdrDispose = vi.fn();

    const rafQueue = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    });
    globalThis.cancelAnimationFrame = vi.fn((id: number) => {
      rafQueue.delete(id);
    });

    let resolveHdr!: (tex: THREE.DataTexture | null) => void;

    // Synthetic arena & prop scenes
    const normalTex = new THREE.Texture();
    const fieldScene = new THREE.Group();
    fieldScene.add(
      new THREE.Mesh(
        new THREE.BoxGeometry(28, 0.1, 15),
        new THREE.MeshStandardMaterial({ name: 'Matte PVC court', color: 0x202428, normalMap: normalTex }),
      ),
    );
    const perimScene = new THREE.Group();
    perimScene.add(
      new THREE.Mesh(
        new THREE.BoxGeometry(1, 1, 1),
        new THREE.MeshStandardMaterial({ name: 'Perimeter rails', color: 0x11151a }),
      ),
      new THREE.Mesh(
        new THREE.PlaneGeometry(2, 1),
        new THREE.MeshStandardMaterial({ name: 'Perimeter filtered net', transparent: true, opacity: 0.74 }),
      ),
    );
    const venueScene = new THREE.Group();
    venueScene.add(
      new THREE.Mesh(
        new THREE.BoxGeometry(2, 1, 2),
        new THREE.MeshStandardMaterial({ name: 'Grandstand tiers', color: 0x181818 }),
      ),
    );
    const basePropScene = new THREE.Group();
    const joint0 = new THREE.Group();
    joint0.name = 'joint_0';
    const crystalSrcMat = new THREE.MeshStandardMaterial({
      name: 'Crystal sleeve',
      transparent: true,
      opacity: 0.34,
      roughness: 0.18,
    });
    crystalSrcMat.userData = { lightRole: 10, team: 0, slot: 0, joint: 0 };
    const metalFrameMat = new THREE.MeshStandardMaterial({
      name: 'Revised frame',
      color: new THREE.Color(0.025, 0.028, 0.032),
      roughness: 0.65,
      metalness: 0.35,
    });
    joint0.add(
      new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), crystalSrcMat),
      new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), metalFrameMat),
    );
    basePropScene.add(joint0);

    // Synthetic robot GLB
    const robotGlbScene = new THREE.Group();
    robotGlbScene.add(
      new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), new THREE.MeshStandardMaterial({ name: 'base.cnc' })),
      new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), new THREE.MeshStandardMaterial({ name: 'base.plate' })),
    );

    const mockLoader = {
      loadJson: vi.fn(async (relPath: string) => {
        if (relPath === 'manifest.json') {
          return {
            arenas: [{ id: 'rmuc2027_7v7', assetPath: 'arenas/rmuc2027_7v7/field.glb' }],
            venues: [{ id: 'default_studio', assetPath: 'environments/default_studio/stadium.glb' }],
            files: [
              { path: 'environments/default_studio/stadium.glb' },
              { path: 'arenas/rmuc2027_7v7/field.glb' },
              { path: 'arenas/rmuc2027_7v7/perimeter.glb' },
              { path: 'arenas/rmuc2027_7v7/physics/props.xml' },
              { path: 'arenas/rmuc2027_7v7/props/base.glb' },
              { path: 'arenas/rmuc2027_7v7/stickers/base_armor_sticker.png' },
            ],
          };
        }
        if (relPath.endsWith('robot.json')) {
          return { profileId: 'test_bot', standingPose: { bodyHeightM: 0.5 } };
        }
        return {
          materials: {
            'base.cnc': { partId: 'base', materialGroup: 'cnc' },
            'base.plate': { partId: 'base', materialGroup: 'plate' },
          },
          links: {},
        };
      }),
      loadText: vi.fn(async () => '<mujoco model="props"><worldbody/></mujoco>'),
      loadGlb: vi.fn(async (relPath: string) => {
        if (relPath.endsWith('field.glb')) return { scene: fieldScene } as unknown as GLTF;
        if (relPath.endsWith('perimeter.glb')) return { scene: perimScene } as unknown as GLTF;
        if (relPath.endsWith('stadium.glb')) return { scene: venueScene } as unknown as GLTF;
        if (relPath.endsWith('base.glb')) return { scene: basePropScene } as unknown as GLTF;
        return { scene: robotGlbScene } as unknown as GLTF;
      }),
      loadTexture: vi.fn(async () => new THREE.Texture()),
      loadHdr: vi.fn(
        () =>
          new Promise<THREE.DataTexture | null>((resolve) => {
            resolveHdr = resolve;
          }),
      ),
      resolveUrl: vi.fn(async (relPath: string) => relPath),
      dispose: vi.fn(),
    } as unknown as AssetModelLoader;

    const pmremGen: PmremGeneratorLike = {
      fromScene: vi.fn(() => ({ texture: proceduralTex, dispose: proceduralDispose })),
      fromEquirectangular: vi.fn(() => ({ texture: hdrTex, dispose: hdrDispose })),
      dispose: vi.fn(),
    };

    const scene = new THREE.Scene();
    const arenaMgr = new ArenaSceneManager(scene, mockLoader, true, 16);
    const robotMgr = new RobotVisualRigManager(mockLoader, scene, true, 16);
    arenaMgr.setEnvironmentListener((env) => robotMgr.setEnvironment(env));

    // 1. Init environment with procedural PMREM, then load arena (without venue first) & spawn robot
    arenaMgr.initEnvironment(pmremGen);
    await arenaMgr.loadArena('rmuc2027_7v7', 'none');
    await robotMgr.ensureRobotModel('test_bot');
    const robotState: RenderRobotState = {
      robotId: 1,
      team: 'red',
      profileId: 'test_bot',
      stickerNumber: 3,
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
      isLocalPlayer: false,
      isAlive: true,
    };
    robotMgr.syncRobots([robotState], 1000, false, 2, false);

    // Collect every PBR material across ArenaRoot, PropsRoot, and RobotsRoot
    const collectPbrMaterials = (rootName: string): THREE.MeshStandardMaterial[] => {
      const root = scene.getObjectByName(rootName);
      const mats: THREE.MeshStandardMaterial[] = [];
      root?.traverse((obj) => {
        if (obj instanceof THREE.Mesh && obj.material instanceof THREE.MeshStandardMaterial) {
          mats.push(obj.material);
        }
      });
      return mats;
    };

    const arenaMatsBefore = collectPbrMaterials('ArenaRoot');
    const propMatsBefore = collectPbrMaterials('PropsRoot');
    const robotMatsBefore = collectPbrMaterials('RobotsRoot');
    expect(arenaMatsBefore.length).toBeGreaterThanOrEqual(3); // PVC court + rails + net
    expect(propMatsBefore.length).toBeGreaterThanOrEqual(3); // Crystal sleeve + Revised frame + sticker
    expect(robotMatsBefore.length).toBe(2); // cnc + plate

    for (const mat of [...arenaMatsBefore, ...propMatsBefore, ...robotMatsBefore]) {
      expect(mat.envMap).toBe(proceduralTex);
      expect(mat.customProgramCacheKey()).toContain(`|env:${proceduralTex.id}`);
    }

    const crystalMat = propMatsBefore.find((m) => m.name === 'Crystal sleeve')!;
    expect(crystalMat).toBeInstanceOf(THREE.MeshPhysicalMaterial);
    expect((crystalMat as THREE.MeshPhysicalMaterial).clearcoat).toBe(1.0);
    expect(crystalMat.envMapIntensity).toBeCloseTo(0.68, 2);

    // 2. Async env.hdr resolves -> ALL arena, crystal, metallic prop, sticker, and robot materials upgrade
    const hdrDataTex = new THREE.DataTexture(new Uint16Array(4 * 4 * 4), 4, 4, THREE.RGBAFormat, THREE.HalfFloatType);
    resolveHdr(hdrDataTex);
    await vi.waitFor(() => {
      expect(arenaMgr.getEnvironmentTexture()).toBe(hdrTex);
    });

    expect(scene.environment).toBe(hdrTex);
    expect(proceduralDispose).not.toHaveBeenCalled(); // Deferred, NOT synchronous!

    for (const mat of [...arenaMatsBefore, ...propMatsBefore, ...robotMatsBefore]) {
      expect(mat.envMap).toBe(hdrTex);
      expect(mat.customProgramCacheKey()).toContain(`|env:${hdrTex.id}`);
    }

    // 3. Venue-Only Fast Path ('none' -> 'default_studio'): newly loaded venue grandstands MUST immediately bind hdrTex!
    await arenaMgr.loadArena('rmuc2027_7v7', 'default_studio');
    const venueMats = collectPbrMaterials('VenueRoot');
    expect(venueMats.length).toBe(1);
    expect(venueMats[0].name).toBe('Grandstand tiers');
    expect(venueMats[0].envMap).toBe(hdrTex);
    expect(venueMats[0].envMapIntensity).toBeCloseTo(0.002, 5);
    expect(venueMats[0].customProgramCacheKey()).toContain(`|env:${hdrTex.id}`);

    // 4. Clearing environment on RobotVisualRigManager unbinds disposed envMap cleanly
    robotMgr.setEnvironment(null);
    for (const mat of robotMatsBefore) {
      expect(mat.envMap).toBeNull();
      expect(mat.customProgramCacheKey()).toContain('|env:0');
    }

    robotMgr.dispose();
    arenaMgr.dispose();
    expect(proceduralDispose).toHaveBeenCalledTimes(1);
    expect(hdrDispose).toHaveBeenCalledTimes(1);

    hdrDataTex.dispose();
    proceduralTex.dispose();
    hdrTex.dispose();
    normalTex.dispose();
  });

  it('upgrades PBR court/prop reflections, shadow map/penumbra/frustum, and GI bounce under simulatedRayTracing and reverts bit-for-bit cleanly', () => {
    const rafQueue = new Map<number, FrameRequestCallback>();
    let nextRafId = 1;
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      const id = nextRafId++;
      rafQueue.set(id, cb);
      return id;
    });
    globalThis.cancelAnimationFrame = vi.fn((id: number) => {
      rafQueue.delete(id);
    });
    const flushOneRaf = () => {
      const entries = Array.from(rafQueue.entries());
      rafQueue.clear();
      for (const [, cb] of entries) cb(performance.now());
    };

    const scene = new THREE.Scene();
    const courtMat = new THREE.MeshStandardMaterial({
      name: 'Matte PVC court',
      roughness: COURT_SURFACE_PROFILES.planar.roughness,
      envMapIntensity: COURT_SURFACE_PROFILES.planar.envMapIntensity,
    });
    const glossyProp = new THREE.MeshPhysicalMaterial({
      name: 'Crystal sleeve',
      roughness: 0.2,
      envMapIntensity: 0.68,
    });
    const matteProp = new THREE.MeshStandardMaterial({
      name: 'Industrial field concrete',
      roughness: 0.94,
      envMapIntensity: 0.24,
    });
    const netProp = new THREE.MeshStandardMaterial({
      name: 'Perimeter filtered net',
      transparent: true,
      roughness: 0.9,
      envMapIntensity: 0.1,
    });

    const mockLoader = { loadHdr: vi.fn(async () => null) } as unknown as AssetModelLoader;
    const env = new ArenaEnvironmentAndLighting(scene, mockLoader, true, () => ({
      venue: [],
      court: [courtMat],
      prop: [glossyProp, matteProp, netProp],
    }));

    const keyLight = scene.children.find(
      (c): c is THREE.DirectionalLight => c instanceof THREE.DirectionalLight && c.castShadow,
    )!;
    const rimLights = scene.children.filter(
      (c): c is THREE.DirectionalLight => c instanceof THREE.DirectionalLight && !c.castShadow,
    );
    const hemiLight = scene.children.find((c): c is THREE.HemisphereLight => c instanceof THREE.HemisphereLight)!;

    // 1. Planar baseline ('high' preset)
    env.applyQuality(
      { ...DEFAULT_RENDER_QUALITY, preset: 'high', planarReflections: true, simulatedRayTracing: false },
      false,
      14,
      7.5,
    );
    expect(shadowMapSizeForPreset('high', false)).toBe(2048);
    expect(shadowMapSizeForPreset('high', true)).toBe(4096);
    expect(shadowMapSizeForPreset('low', true)).toBe(2048);
    expect(keyLight.shadow.mapSize.x).toBe(2048);
    expect(keyLight.shadow.radius).toBeCloseTo(3.2, 3);
    expect(keyLight.shadow.bias).toBeCloseTo(-0.00035, 6);
    expect(keyLight.shadow.camera.right).toBeCloseTo(15.4, 3);
    expect(courtMat.roughness).toBeCloseTo(COURT_SURFACE_PROFILES.planar.roughness, 3);
    expect(courtMat.envMapIntensity).toBeCloseTo(COURT_SURFACE_PROFILES.planar.envMapIntensity, 3);
    expect(glossyProp.envMapIntensity).toBeCloseTo(0.68, 4);
    expect(glossyProp.roughness).toBeCloseTo(0.2, 4);
    expect(hemiLight.intensity).toBeCloseTo(0.24, 3);
    expect((scene as THREE.Scene & { environmentIntensity: number }).environmentIntensity).toBeCloseTo(
      DEFAULT_SCENE_ENV_INTENSITY,
      3,
    );

    // Attach mock shadow map: on WebGPU, ShadowNode holds `this.shadowMap` internally and calls
    // `shadowMap.setSize(...)` in-place; disposing `shadow.map` out from under it destroys live
    // textures and triggers `Bindings._update: binding should be available: false`.
    const oldShadowDispose = vi.fn();
    const mockShadowMap = { dispose: oldShadowDispose } as unknown as THREE.WebGLRenderTarget;
    keyLight.shadow.map = mockShadowMap;

    // 2. Enable Simulated Ray Tracing ('sim')
    env.applyQuality(
      { ...DEFAULT_RENDER_QUALITY, preset: 'high', planarReflections: true, simulatedRayTracing: true },
      false,
      14,
      7.5,
    );
    expect(env.simulatedRayTracingEnabled).toBe(true);
    expect(keyLight.shadow.mapSize.x).toBe(4096);
    flushOneRaf();
    flushOneRaf();
    expect(oldShadowDispose).toHaveBeenCalledTimes(0);
    expect(keyLight.shadow.map).toBe(mockShadowMap);

    expect(keyLight.shadow.radius).toBeCloseTo(4.4, 3);
    expect(keyLight.shadow.bias).toBeCloseTo(-0.0002, 6);
    expect(keyLight.shadow.normalBias).toBeCloseTo(0.015, 4);
    expect(keyLight.shadow.camera.right).toBeCloseTo(14.6, 3);
    expect(courtMat.roughness).toBeCloseTo(COURT_SURFACE_PROFILES.sim.roughness, 3);
    expect(courtMat.envMapIntensity).toBeCloseTo(COURT_SURFACE_PROFILES.sim.envMapIntensity, 3);
    expect(glossyProp.envMapIntensity).toBeGreaterThan(0.85);
    expect(glossyProp.roughness).toBeLessThan(0.19);
    expect(matteProp.envMapIntensity).toBeGreaterThan(0.27);
    expect(matteProp.roughness).toBeCloseTo(0.94, 4);
    // Transparent matte safety net must stay untouched
    expect(netProp.envMapIntensity).toBeCloseTo(0.1, 4);
    expect(netProp.roughness).toBeCloseTo(0.9, 4);
    expect(hemiLight.intensity).toBeGreaterThan(0.3);
    expect(rimLights[0].intensity).toBeGreaterThan(0.7);
    expect((scene as THREE.Scene & { environmentIntensity: number }).environmentIntensity).toBeCloseTo(
      SIMULATED_RT_SCENE_ENV_INTENSITY,
      3,
    );

    // 3. Revert back to Planar -> restores exact baseline values bit-for-bit
    env.applyQuality(
      { ...DEFAULT_RENDER_QUALITY, preset: 'high', planarReflections: true, simulatedRayTracing: false },
      false,
      14,
      7.5,
    );
    expect(env.simulatedRayTracingEnabled).toBe(false);
    expect(keyLight.shadow.mapSize.x).toBe(2048);
    expect(keyLight.shadow.radius).toBeCloseTo(3.2, 3);
    expect(keyLight.shadow.camera.right).toBeCloseTo(15.4, 3);
    expect(courtMat.roughness).toBeCloseTo(COURT_SURFACE_PROFILES.planar.roughness, 3);
    expect(courtMat.envMapIntensity).toBeCloseTo(COURT_SURFACE_PROFILES.planar.envMapIntensity, 3);
    expect(glossyProp.envMapIntensity).toBeCloseTo(0.68, 4);
    expect(glossyProp.roughness).toBeCloseTo(0.2, 4);
    expect(matteProp.envMapIntensity).toBeCloseTo(0.24, 4);
    expect(hemiLight.intensity).toBeCloseTo(0.24, 3);
    expect((scene as THREE.Scene & { environmentIntensity: number }).environmentIntensity).toBeCloseTo(
      DEFAULT_SCENE_ENV_INTENSITY,
      3,
    );

    // 4. Switch to Off -> matte court baseline
    env.applyQuality(
      { ...DEFAULT_RENDER_QUALITY, preset: 'high', planarReflections: false, simulatedRayTracing: false },
      false,
      14,
      7.5,
    );
    expect(courtMat.roughness).toBeCloseTo(COURT_SURFACE_PROFILES.off.roughness, 3);
    expect(courtMat.envMapIntensity).toBeCloseTo(COURT_SURFACE_PROFILES.off.envMapIntensity, 3);

    env.dispose();
    courtMat.dispose();
    glossyProp.dispose();
    matteProp.dispose();
    netProp.dispose();
  });

  it('SimulatedFloorReflector computes WebGPU/WebGL2 oblique clip planes, runs zero-shadow-cost reflection pass, and disposes cleanly', () => {
    // 1. Resolution bucket sizing (8px aligned, ultra > high cap)
    const highSize = computeSimulatedReflectionSize(1920, 1080, 'high');
    const ultraSize = computeSimulatedReflectionSize(1920, 1080, 'ultra');
    expect(highSize.width % 8).toBe(0);
    expect(highSize.height % 8).toBe(0);
    expect(highSize.width).toBe(512);
    expect(ultraSize.width).toBe(640);
    expect(SIMULATED_REFLECTION_GLSL_FRAG).toContain('sampleKaris');
    expect(SIMULATED_REFLECTION_GLSL_FRAG).toContain('fresnel');
    // WebGL2 EffectComposer uses linear HDR HalfFloatType target -> OutputPass performs ACES + sRGB once
    expect(SIMULATED_REFLECTION_GLSL_FRAG).not.toContain('#include <tonemapping_fragment>');
    expect(SIMULATED_REFLECTION_GLSL_FRAG).not.toContain('#include <colorspace_fragment>');

    // 2. Oblique clip plane maps floor plane point to exact near NDC Z: -1 (WebGL) vs 0 (WebGPU)
    for (const isWebGpu of [false, true]) {
      const cam = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 240);
      cam.coordinateSystem = isWebGpu ? THREE.WebGPUCoordinateSystem : THREE.WebGLCoordinateSystem;
      cam.position.set(0, -3, 10);
      cam.up.set(0, -1, 0);
      cam.lookAt(0, 0, 0);
      cam.updateMatrixWorld();
      cam.updateProjectionMatrix();

      const plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0).applyMatrix4(cam.matrixWorldInverse);
      applyObliqueNearClipPlane(cam.projectionMatrix, plane, isWebGpu, 0);

      // A point strictly on y=0 in world space must map to NDC z = 0 (WebGPU) or -1 (WebGL)
      const worldPt = new THREE.Vector4(1.5, 0, 2.0, 1);
      const viewPt = worldPt.clone().applyMatrix4(cam.matrixWorldInverse);
      const clipPt = viewPt.clone().applyMatrix4(cam.projectionMatrix);
      const ndcZ = clipPt.z / clipPt.w;
      expect(ndcZ).toBeCloseTo(isWebGpu ? 0.0 : -1.0, 4);
    }

    // 3. WebGL2 reflector renders with shadowMap.autoUpdate paused & restored, and disposes cleanly
    const scene = new THREE.Scene();
    const arenaRoot = new THREE.Group();
    arenaRoot.name = 'ArenaRoot';
    const courtMesh = new THREE.Mesh(
      new THREE.BoxGeometry(28, 0.02, 15),
      new THREE.MeshStandardMaterial({ name: 'Matte PVC court' }),
    );
    arenaRoot.add(courtMesh);
    scene.add(arenaRoot);

    const keyLight = new THREE.DirectionalLight(0xffffff, 2);
    keyLight.castShadow = true;
    keyLight.shadow.autoUpdate = true;
    scene.add(keyLight);

    const reflector = new SimulatedFloorReflector(scene, false);
    reflector.syncArenaBounds('rmuc2027_7v7');

    const cam = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 240);
    cam.position.set(0, 4, 12);
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld();

    let shadowAutoDuringRender: boolean | undefined;
    let lightAutoDuringRender: boolean | undefined;
    let currentTarget: THREE.RenderTarget | null = null;
    const mockRenderer: ReflectorRendererLike = {
      autoClear: true,
      shadowMap: { enabled: true, autoUpdate: true, needsUpdate: false },
      getRenderTarget: () => currentTarget,
      setRenderTarget: vi.fn((t) => {
        currentTarget = t;
      }),
      render: vi.fn(() => {
        shadowAutoDuringRender = mockRenderer.shadowMap.autoUpdate;
        lightAutoDuringRender = keyLight.shadow.autoUpdate;
      }),
    };

    const ok = reflector.updateAndRender(mockRenderer, cam, {
      isLabFlat: false,
      isWebGpu: false,
      viewportWidth: 1280,
      viewportHeight: 720,
      preset: 'high',
      previewAimbot: false,
    });
    expect(ok).toBe(true);
    expect(shadowAutoDuringRender).toBe(false);
    expect(lightAutoDuringRender).toBe(false);
    expect(mockRenderer.shadowMap.autoUpdate).toBe(true);
    expect(keyLight.shadow.autoUpdate).toBe(true);
    expect(currentTarget).toBeNull();
    expect(reflector.mesh?.visible).toBe(true);
    const webglReflMat = reflector.mesh?.material as THREE.ShaderMaterial;
    expect(webglReflMat.blending).toBe(THREE.AdditiveBlending);
    expect(webglReflMat.toneMapped).toBe(false);

    // Disabling hides overlay immediately with 0 extra draws
    reflector.setEnabled(false);
    expect(reflector.mesh?.visible).toBe(false);

    // Disposal frees RenderTarget, geometry & material cleanly
    const rt = reflector.activeRenderTarget!;
    const geo = reflector.mesh!.geometry;
    const mat = reflector.mesh!.material as THREE.Material;
    let rtDisposed = false;
    let geoDisposed = false;
    let matDisposed = false;
    rt.addEventListener('dispose', () => { rtDisposed = true; });
    geo.addEventListener('dispose', () => { geoDisposed = true; });
    mat.addEventListener('dispose', () => { matDisposed = true; });

    reflector.dispose();
    expect(rtDisposed).toBe(true);
    expect(geoDisposed).toBe(true);
    expect(matDisposed).toBe(true);
    expect(scene.getObjectByName('SimulatedFloorReflector')).toBeUndefined();

    courtMesh.geometry.dispose();
    (courtMesh.material as THREE.Material).dispose();
  });

  it('ThreeJsRenderBackend runs zero floor-reflection passes in off/planar modes and activates SimulatedFloorReflector cleanly in sim mode', async () => {
    const backend = new ThreeJsRenderBackend({ preferredBackend: 'three-webgl2' });
    await backend.init(createMockCanvas(), {
      ...DEFAULT_RENDER_QUALITY,
      planarReflections: true,
      simulatedRayTracing: false,
    });

    const baseFrame = {
      timestampMs: 1000,
      arenaId: '',
      venueId: 'default_studio',
      cameraMode: 3 as const,
      mainCamera: {
        position: { x: 0, y: -12, z: 5 },
        target: { x: 0, y: 0, z: 0.5 },
        up: { x: 0, y: 0, z: 1 },
        fovDeg: 58,
        nearM: 0.04,
        farM: 240,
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
        redOutpostHp: 1000,
        blueOutpostHp: 1000,
        redOutpostOwner: 'red' as const,
        blueOutpostOwner: 'blue' as const,
        powerRuneAngleRad: 0,
        powerRuneLitMask: 0,
        powerRuneLockedMask: 0,
        powerRuneTeam: 'none' as const,
        stationDoorOpenRed: 0,
        stationDoorOpenBlue: 0,
      },
      quality: {
        ...DEFAULT_RENDER_QUALITY,
        planarReflections: true,
        simulatedRayTracing: false,
      },
    };

    const internalScene = (backend as unknown as { scene: THREE.Scene }).scene;
    // In lightweight planar mode: SimulatedFloorReflector is never allocated
    backend.render(baseFrame);
    expect(internalScene.getObjectByName('SimulatedFloorReflector')).toBeUndefined();

    // Switching to simulatedRayTracing allocates and activates the reflector mesh
    const simQuality = {
      ...DEFAULT_RENDER_QUALITY,
      planarReflections: true,
      simulatedRayTracing: true,
    };
    backend.setQuality(simQuality);
    backend.render({ ...baseFrame, quality: simQuality });
    const reflMesh = internalScene.getObjectByName('SimulatedFloorReflector') as THREE.Mesh | undefined;
    expect(reflMesh).toBeDefined();
    expect(reflMesh!.visible).toBe(true);

    // Reverting to planar hides the overlay immediately with zero extra reflection passes
    const planarQuality = {
      ...DEFAULT_RENDER_QUALITY,
      planarReflections: true,
      simulatedRayTracing: false,
    };
    backend.setQuality(planarQuality);
    expect(reflMesh!.visible).toBe(false);

    backend.dispose();
    expect(internalScene.getObjectByName('SimulatedFloorReflector')).toBeUndefined();
  });

  it('gates dart station interior chamber PointLights smoothly by door opening with tight <= 1.35m cutoff so closed doors emit zero bleed', async () => {
    expect(STATION_CHAMBER_LAMP_DISTANCE).toBeLessThanOrEqual(1.35);
    expect(STATION_CHAMBER_LAMP_DECAY).toBeGreaterThanOrEqual(2.0);
    expect(computeStationChamberLampIntensity(0)).toBe(0);
    expect(computeStationChamberLampIntensity(0.02)).toBe(0);
    const midIntensity = computeStationChamberLampIntensity(0.25);
    expect(midIntensity).toBeGreaterThan(0);
    expect(midIntensity).toBeLessThan(STATION_CHAMBER_LAMP_MAX_INTENSITY);
    expect(computeStationChamberLampIntensity(1.0)).toBeCloseTo(STATION_CHAMBER_LAMP_MAX_INTENSITY, 5);

    const fieldScene = new THREE.Group();
    fieldScene.add(
      new THREE.Mesh(
        new THREE.BoxGeometry(28, 0.1, 15),
        new THREE.MeshStandardMaterial({ name: 'Matte PVC court', color: 0x202428 }),
      ),
    );
    const stationScene = new THREE.Group();
    const joint0 = new THREE.Group();
    joint0.name = 'joint_0';
    joint0.add(new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), new THREE.MeshStandardMaterial()));
    stationScene.add(joint0);

    const mockLoader = {
      loadJson: vi.fn(async (relPath: string) => {
        return {
          arenas: [{ id: 'rmuc2027_7v7', assetPath: 'arenas/rmuc2027_7v7/field.glb' }],
          venues: [],
          files: [
            { path: 'arenas/rmuc2027_7v7/field.glb' },
            { path: 'arenas/rmuc2027_7v7/physics/props.xml' },
            { path: 'arenas/rmuc2027_7v7/props/station.glb' },
          ],
        };
      }),
      loadText: vi.fn(async () => '<mujoco model="props"><worldbody/></mujoco>'),
      loadGlb: vi.fn(async (relPath: string) => {
        if (relPath.endsWith('station.glb')) return { scene: stationScene } as unknown as GLTF;
        return { scene: fieldScene } as unknown as GLTF;
      }),
      loadTexture: vi.fn(async () => new THREE.Texture()),
      loadHdr: vi.fn(async () => null),
      resolveUrl: vi.fn(async (relPath: string) => relPath),
      dispose: vi.fn(),
    } as unknown as AssetModelLoader;

    const scene = new THREE.Scene();
    const arenaMgr = new ArenaSceneManager(scene, mockLoader, false, 16);
    await arenaMgr.loadArena('rmuc2027_7v7', 'none');

    const redLamp = scene.getObjectByName('StationChamberLamp_Red') as THREE.PointLight | undefined;
    const blueLamp = scene.getObjectByName('StationChamberLamp_Blue') as THREE.PointLight | undefined;
    expect(redLamp).toBeInstanceOf(THREE.PointLight);
    expect(blueLamp).toBeInstanceOf(THREE.PointLight);
    expect(redLamp!.castShadow).toBe(false);
    expect(blueLamp!.castShadow).toBe(false);
    expect(redLamp!.distance).toBeLessThanOrEqual(1.35);
    expect(blueLamp!.distance).toBeLessThanOrEqual(1.35);
    expect(redLamp!.decay).toBeGreaterThanOrEqual(2.0);
    expect(blueLamp!.decay).toBeGreaterThanOrEqual(2.0);
    expect(redLamp!.position.x).toBeGreaterThan(0);
    expect(blueLamp!.position.x).toBeLessThan(0);
    // Initial intensity MUST be 0 so zero warm light bleeds through solid closed doors
    expect(redLamp!.intensity).toBe(0);
    expect(blueLamp!.intensity).toBe(0);

    const baseProps = {
      redBaseOpening: 0,
      blueBaseOpening: 0,
      redBaseHp: 5000,
      blueBaseHp: 5000,
      redOutpostAngleRad: 0,
      blueOutpostAngleRad: 0,
      redOutpostHp: 1000,
      blueOutpostHp: 1000,
      redOutpostOwner: 'red' as const,
      blueOutpostOwner: 'blue' as const,
      powerRuneAngleRad: 0,
      powerRuneLitMask: 0,
      powerRuneLockedMask: 0,
      powerRuneTeam: 'none' as const,
      stationDoorOpenRed: 0,
      stationDoorOpenBlue: 0,
    };
    const camPos = new THREE.Vector3(0, 5, 10);

    // Closed doors -> strictly 0 intensity on both lamps
    arenaMgr.updateFrame(camPos, baseProps, [], 1000);
    expect(redLamp!.intensity).toBe(0);
    expect(blueLamp!.intensity).toBe(0);

    // Opening Red door illuminates only Red chamber while Blue stays strictly 0
    arenaMgr.updateFrame(camPos, { ...baseProps, stationDoorOpenRed: 1.0, stationDoorOpenBlue: 0 }, [], 1100);
    expect(redLamp!.intensity).toBeCloseTo(STATION_CHAMBER_LAMP_MAX_INTENSITY, 5);
    expect(blueLamp!.intensity).toBe(0);

    // Closing Red door and partially opening Blue door smoothly ramps only Blue
    arenaMgr.updateFrame(camPos, { ...baseProps, stationDoorOpenRed: 0, stationDoorOpenBlue: 0.25 }, [], 1200);
    expect(redLamp!.intensity).toBe(0);
    expect(blueLamp!.intensity).toBeGreaterThan(0);
    expect(blueLamp!.intensity).toBeLessThan(STATION_CHAMBER_LAMP_MAX_INTENSITY);

    arenaMgr.dispose();
    expect(scene.getObjectByName('StationChamberLamp_Red')).toBeUndefined();
    expect(scene.getObjectByName('StationChamberLamp_Blue')).toBeUndefined();
  });
});

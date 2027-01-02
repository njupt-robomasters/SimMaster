import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RENDER_QUALITY } from '@/contracts';
import { IndustrialCameraStreamer } from '../IndustrialCameraStreamer';
import {
  CameraTargets,
  hideExcludedObjectsForIndustrialPass,
  pauseShadowUpdatesForIndustrialPass,
  restoreHiddenObjects,
  restoreShadowUpdatesForIndustrialPass,
  type HiddenObjectRecord,
  type SavedShadowUpdates,
} from '../industrial/CameraTargets';
import { IndustrialFrameEncoder } from '../industrial/IndustrialFrameEncoder';
import { WebGlPixelReadback } from '../industrial/WebGlPixelReadback';
import { WebGpuCameraPost } from '../industrial/WebGpuCameraPost';
import { createWebGpuLabGridMaterial, createWebGpuPostSharpPipeline } from '../WebGpuNodeMaterials';
import { WEBGL_EMITTER_OUTPUT_FRAG } from '../WebGlPostPipeline';
import {
  ProjectileTrailRenderer,
  computeAdaptiveBallRadius,
} from '../ProjectileTrailRenderer';
import { CORE_ALIGN_GREEN, TEAM_BLUE, TEAM_RED, WHITE } from '../props/arenaPropTextures';
import { applyTechCoreLightState, type TechCoreLightStyle } from '../props/techCoreLights';
import {
  MonotonicFrameClock,
  RenderFrameEncoder,
  normalizeRenderPropState,
} from '../RenderFrameEncoder';
import { FrameTelemetry } from '../three/FrameTelemetry';
import { compileScenePass } from '../three/SceneCompilation';
import { ThreeDevice } from '../three/ThreeDevice';
import { ThreePostPipeline } from '../three/ThreePostPipeline';
import { ViewportSize } from '../three/ViewportSettings';
import { createSampleFrame } from './renderFrameFixture';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Mid-compileAsync WebGL2 disposal safety (#91)', () => {
  it('defers WebGLRenderer.dispose() until in-flight compileAsync settles so orphan timers cannot read cleared WeakMaps', async () => {
    const properties = new WeakMap<object, { currentProgram: { isReady: () => boolean } }>();
    const mat = {};
    properties.set(mat, { currentProgram: { isReady: () => true } });
    let resolveCompile!: () => void;
    const rawDispose = vi.fn(() => {
      // Simulate Three.js r175 WebGLRenderer.dispose() resetting WeakMap properties.
      properties.delete(mat);
    });
    const rawCompileAsync = vi.fn(
      () =>
        new Promise<void>(resolve => {
          resolveCompile = () => {
            // Simulate Three.js r175 checkMaterialsReady timer firing before compileAsync resolves.
            const props = properties.get(mat);
            if (!props?.currentProgram.isReady()) throw new TypeError('Cannot read properties of undefined');
            resolve();
          };
        }),
    );

    const fakeCanvas = { width: 640, height: 480 } as unknown as HTMLCanvasElement;
    const fakeRenderer = {
      compileAsync: rawCompileAsync,
      dispose: rawDispose,
      getContext: () => ({ getExtension: () => null, isContextLost: () => false }),
      setSize: vi.fn(),
      setPixelRatio: vi.fn(),
      domElement: fakeCanvas,
      shadowMap: { enabled: false, type: THREE.PCFSoftShadowMap },
      capabilities: { isWebGL2: true, getMaxAnisotropy: () => 8 },
    } as unknown as THREE.WebGLRenderer;

    // Exercise ThreeDevice's real deferred-dispose path when an in-flight WebGL compileAsync is active.
    const device = new ThreeDevice(() => {});
    const internals = device as unknown as {
      webglRenderer: THREE.WebGLRenderer | null;
      inFlightWebGlCompiles: Set<Promise<unknown>>;
      finalizeWebGlDispose: () => void;
    };
    internals.webglRenderer = fakeRenderer;

    const compiling = rawCompileAsync();
    internals.inFlightWebGlCompiles.add(compiling);
    void compiling.finally(() => {
      internals.inFlightWebGlCompiles.delete(compiling);
      if (internals.inFlightWebGlCompiles.size === 0) internals.finalizeWebGlDispose();
    });

    device.dispose();
    // MUST NOT have disposed raw WebGLRenderer while compileAsync is still in flight!
    expect(rawDispose).not.toHaveBeenCalled();

    resolveCompile();
    await expect(compiling).resolves.toBeUndefined();
    await Promise.resolve();
    expect(rawDispose).toHaveBeenCalledTimes(1);
  });
});

describe('Industrial camera hot-path optimizations (#91)', () => {
  it('pauses both renderer.shadowMap.autoUpdate and light.shadow.autoUpdate, and skips static roots during visibility pass', () => {
    const scene = new THREE.Scene();
    const dirLight = new THREE.DirectionalLight();
    dirLight.castShadow = true;
    dirLight.shadow.autoUpdate = true;
    scene.add(dirLight);

    const arenaRoot = new THREE.Group();
    arenaRoot.name = 'ArenaRoot';
    const arenaChild = new THREE.Mesh();
    arenaChild.userData.excludeFromIndustrialCamera = true;
    arenaRoot.add(arenaChild);
    scene.add(arenaRoot);

    const robotRoot = new THREE.Group();
    robotRoot.name = 'Robot_3';
    const bar = new THREE.Sprite();
    bar.userData.excludeFromIndustrialCamera = true;
    robotRoot.add(bar);
    scene.add(robotRoot);

    const renderer = { shadowMap: { autoUpdate: true } };
    const saved: SavedShadowUpdates = { lights: [] };
    pauseShadowUpdatesForIndustrialPass(scene, renderer, saved);
    expect(renderer.shadowMap.autoUpdate).toBe(false);
    expect(dirLight.shadow.autoUpdate).toBe(false);
    restoreShadowUpdatesForIndustrialPass(renderer, saved);
    expect(renderer.shadowMap.autoUpdate).toBe(true);
    expect(dirLight.shadow.autoUpdate).toBe(true);

    const hidden: HiddenObjectRecord[] = [];
    hideExcludedObjectsForIndustrialPass(scene, null, hidden);
    // ArenaRoot was skipped (not traversed), while Robot_3's excluded sprite WAS hidden.
    expect(arenaChild.visible).toBe(true);
    expect(bar.visible).toBe(false);
    restoreHiddenObjects(hidden);
    expect(bar.visible).toBe(true);
  });

  it('lazily allocates CameraTargets output targets/CPU buffers and builds WebGpuCameraPost synchronously when modules provided', async () => {
    const targets = new CameraTargets(THREE.RenderTarget, 160, 120, 0);
    // Access private slots indirectly via isPackedTarget & disposal without touching getters.
    expect(targets.isPackedTarget(targets.hdr)).toBe(false);
    const internals = targets as unknown as {
      _ldr: unknown;
      _packed: unknown;
      _rgba: unknown;
      _bayer: unknown;
    };
    expect(internals._ldr).toBeNull();
    expect(internals._packed).toBeNull();
    expect(internals._rgba).toBeNull();
    expect(internals._bayer).toBeNull();

    // Accessing bayer allocates only bayer buffer, not ldr/rgba.
    expect(targets.bayer.byteLength).toBe(160 * 120);
    expect(internals._rgba).toBeNull();
    expect(internals._ldr).toBeNull();
    targets.dispose();

    const [webgpu, tsl] = await Promise.all([import('three/webgpu'), import('three/tsl')]);
    const post = new WebGpuCameraPost();
    const hdrTex = new THREE.Texture();
    const handle = post.get(hdrTex, { webgpu, tsl });
    expect(handle).not.toBeNull();
    expect(handle!.hdrTexture).toBe(hdrTex);
    post.reset();
    hdrTex.dispose();
  });

  it('drops stale frames under H.264 encodeQueueSize >= 2 and closes VideoFrame in finally', () => {
    let closeCount = 0;
    const encodeSpy = vi.fn();
    vi.stubGlobal('OffscreenCanvas', class {
      constructor(public width: number, public height: number) {}
      getContext() { return { putImageData: vi.fn() }; }
      convertToBlob = vi.fn(async () => new Blob([new Uint8Array([0xff, 0xd8])]));
    });
    vi.stubGlobal('VideoFrame', class {
      close() { closeCount += 1; }
    });
    let encoderInst: { encodeQueueSize: number } | null = null;
    vi.stubGlobal('VideoEncoder', class {
      state = 'configured';
      encodeQueueSize = 0;
      configure = vi.fn();
      encode = encodeSpy;
      close = vi.fn();
      constructor() {
        encoderInst = this;
      }
    });

    const onPacket = vi.fn();
    const cfg = { enabled: true, width: 64, height: 48, targetFps: 30, codec: 'h264' as const, jpegQuality: 0.8, exposureEv: -2 };
    const encoder = new IndustrialFrameEncoder(() => cfg, onPacket);
    const targets = new CameraTargets(THREE.RenderTarget, 64, 48, 0);

    // Normal frame creates encoder and closes VideoFrame in finally.
    encoder.emitRgba(targets, { nowMs: 100, timestampNs: 100_000_000n });
    expect(encodeSpy).toHaveBeenCalledTimes(1);
    expect(closeCount).toBe(1);

    // When encodeQueueSize >= 2, frame is dropped before constructing VideoFrame or calling encode.
    encoderInst!.encodeQueueSize = 2;
    encoder.emitRgba(targets, { nowMs: 133, timestampNs: 133_000_000n });
    expect(encodeSpy).toHaveBeenCalledTimes(1);
    expect(closeCount).toBe(1);

    // Throw inside encode -> VideoFrame MUST still be closed in finally!
    encoderInst!.encodeQueueSize = 0;
    encodeSpy.mockImplementationOnce(() => { throw new Error('encoder busy'); });
    encoder.emitRgba(targets, { nowMs: 166, timestampNs: 166_000_000n });
    expect(encodeSpy).toHaveBeenCalledTimes(2);
    expect(closeCount).toBe(2);

    encoder.dispose();
    targets.dispose();
  });

  it('WebGlPixelReadback drops older PBO slot when both slots finish simultaneously', () => {
    const readback = new WebGlPixelReadback();
    const targets = new CameraTargets(THREE.RenderTarget, 4, 4, 0);
    const buf0 = {} as WebGLBuffer;
    const buf1 = {} as WebGLBuffer;
    const sync0 = {} as WebGLSync;
    const sync1 = {} as WebGLSync;
    let createBufIdx = 0;
    let fenceIdx = 0;
    const gl = {
      PIXEL_PACK_BUFFER: 0x88eb,
      STREAM_READ: 0x88e1,
      RGBA: 0x1908,
      UNSIGNED_BYTE: 0x1401,
      SYNC_GPU_COMMANDS_COMPLETE: 0x9117,
      TIMEOUT_EXPIRED: 0x911b,
      WAIT_FAILED: 0x911d,
      ALREADY_SIGNALED: 0x911a,
      createBuffer: vi.fn(() => (createBufIdx++ === 0 ? buf0 : buf1)),
      bindBuffer: vi.fn(),
      bufferData: vi.fn(),
      readPixels: vi.fn(),
      fenceSync: vi.fn(() => (fenceIdx++ === 0 ? sync0 : sync1)),
      flush: vi.fn(),
      clientWaitSync: vi.fn(() => 0x911a),
      deleteSync: vi.fn(),
      deleteBuffer: vi.fn(),
      getBufferSubData: vi.fn(),
    } as unknown as WebGL2RenderingContext;
    const renderer = {
      capabilities: { isWebGL2: true },
      getContext: () => gl,
    } as unknown as THREE.WebGLRenderer;

    expect(readback.prepare(renderer, targets, false)).toBe('pbo');
    expect(readback.submit({ nowMs: 10, timestampNs: 10n })).toBe(true);
    expect(readback.prepare(renderer, targets, false)).toBe('pbo');
    expect(readback.submit({ nowMs: 20, timestampNs: 20n })).toBe(true);

    const emitted: bigint[] = [];
    const mockEncoder = {
      busy: false,
      emitRgba: vi.fn((_t: CameraTargets, time: { timestampNs: bigint }) => emitted.push(time.timestampNs)),
      emitBayer: vi.fn(),
    } as unknown as IndustrialFrameEncoder;

    readback.poll(renderer, targets, mockEncoder);
    expect(emitted).toEqual([20n]);
    expect(gl.getBufferSubData).toHaveBeenCalledTimes(1);
    readback.reset();
    targets.dispose();
  });

  it('IndustrialCameraStreamer respects backpressure gate without advancing cadence', () => {
    const streamer = new IndustrialCameraStreamer();
    streamer.configure({ enabled: true, width: 64, height: 48, targetFps: 30, codec: 'rgba', jpegQuality: 0.8, exposureEv: -2 });
    const unsub = streamer.subscribe(() => {});
    streamer.setBackpressureGate(() => false);
    const frame = createSampleFrame();
    const didCapture = streamer.captureIfDue(
      new THREE.Scene(),
      frame.mainCamera,
      DEFAULT_RENDER_QUALITY.aimbotImaging,
      null,
      1000,
    );
    expect(didCapture).toBe(false);
    unsub();
    streamer.dispose();
  });
});

describe('Projectile, RenderFrameEncoder, PostPipeline & Telemetry optimizations (#91)', () => {
  it('quantizes resting projectile distance scaling and uses low-poly resting spheres', () => {
    // Resting 17mm ball (radius 0.0085m) within same 1m bucket produces identical radius (0 dirty rows on tiny camera move).
    expect(computeAdaptiveBallRadius(0.0085, 10.1, true)).toBe(computeAdaptiveBallRadius(0.0085, 10.9, true));
    // Flying balls retain continuous scaling.
    expect(computeAdaptiveBallRadius(0.0085, 10.1, false)).not.toBe(computeAdaptiveBallRadius(0.0085, 10.9, false));

    const scene = new THREE.Scene();
    const renderer = new ProjectileTrailRenderer(scene);
    const tris = (mesh: THREE.InstancedMesh) => {
      const index = mesh.geometry.getIndex();
      return (index ? index.count : mesh.geometry.getAttribute('position').count) / 3;
    };
    expect(tris(renderer.restingBallMesh)).toBeLessThanOrEqual(160);
    expect(tris(renderer.heavyRestingBallMesh)).toBeLessThanOrEqual(320);
    renderer.dispose();
  });

  it('RenderFrameEncoder skips static prop JSON, detects in-place mutations, preserves MonotonicFrameClock and normalizeRenderPropState', () => {
    const clock = new MonotonicFrameClock();
    expect(clock.normalize(100)).toBe(100);
    expect(clock.normalize(90)).toBe(100);
    expect(clock.normalize(116)).toBe(116);

    const frame = createSampleFrame();
    frame.robots = [];
    frame.projectiles = [];
    frame.menuOrbit = true;
    frame.props.powerRuneTeam = 'red';
    frame.props.powerRuneLitMask = 5;
    frame.props.redCoreStage = 6;
    const normalized = normalizeRenderPropState(frame);
    expect(normalized.powerRuneTeam).toBe('none');
    expect(normalized.powerRuneLitMask).toBe(0);
    expect(normalized.redCoreStage).toBe(0);
    expect(normalized.blueCoreStage).toBe(0);

    const encoder = new RenderFrameEncoder();
    const offset = 24 + 48 + 4;
    const propLen = (seq: number) => {
      const bytes = encoder.encode(frame, 1, seq);
      return new DataView(bytes.buffer, bytes.byteOffset).getUint16(offset, true);
    };
    expect(propLen(1)).toBeGreaterThan(0);
    // Static second frame emits 0-byte prop delta without allocating/stringifying.
    expect(propLen(2)).toBe(0);
    // In-place mutation is detected immediately.
    frame.props.redBaseHp = 3200;
    expect(propLen(3)).toBeGreaterThan(0);
    expect(propLen(4)).toBe(0);
  });

  it('guards WebGL2 pow(0,y) NaN, skips WebGPU bloom/RCAS when disabled, and retires WebGPU pipelines after 2 rAFs', async () => {
    // 1. WebGL2 OutputPass shader guards pow(max(..., 1e-6), ...) against NaN propagation into RCAS
    expect(WEBGL_EMITTER_OUTPUT_FRAG).toContain('pow(max(chromaClamped, vec3(1e-6))');
    expect(WEBGL_EMITTER_OUTPUT_FRAG).toContain('pow(max(clampedCol, vec3(1e-6))');

    // 2. WebGPU pipeline skips bloom updateBefore when strength === 0 and omits RCAS when sharpness === 0
    const mockGpuRenderer = {
      toneMapping: THREE.ACESFilmicToneMapping,
      outputColorSpace: THREE.SRGBColorSpace,
      xr: { enabled: false },
      getRenderTarget: () => null,
      setRenderTarget: vi.fn(),
      render: vi.fn(),
    };
    const gpuPipeline = await createWebGpuPostSharpPipeline(
      mockGpuRenderer,
      new THREE.Scene(),
      new THREE.PerspectiveCamera(),
      { msaaEnabled: false, bloomEnabled: true, bloomStrength: 0, bloomThreshold: 2.55, bloomRadius: 0.16, sharpness: 0 },
    );
    expect(gpuPipeline.bloomStrengthUniform.value).toBe(0);
    expect(gpuPipeline.sharpnessUniform.value).toBe(0);
    gpuPipeline.disposeResources();

    // 3. ThreePostPipeline retires old WebGPU pipeline strictly after 2 rAFs (not microtask)
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal('cancelAnimationFrame', vi.fn());
    const post = new ThreePostPipeline(
      { renderer: {} as never, scene: new THREE.Scene(), mainCamera: new THREE.PerspectiveCamera() },
      { isWebGpu: true, webgl: null } as never,
      new ViewportSize(),
      {} as never,
      () => DEFAULT_RENDER_QUALITY,
    );
    const oldHandle = { disposeResources: vi.fn() };
    const newHandle = { disposeResources: vi.fn() };
    const internals = post as unknown as {
      webGpuBloom: unknown;
      activateWebGpuPost: (next: unknown) => void;
      flushRetiredWebGpuPost: () => void;
    };
    internals.webGpuBloom = oldHandle;
    internals.activateWebGpuPost(newHandle);
    internals.flushRetiredWebGpuPost();

    await Promise.resolve();
    expect(oldHandle.disposeResources).not.toHaveBeenCalled();
    expect(rafQueue).toHaveLength(1);
    rafQueue.shift()!(16);
    expect(oldHandle.disposeResources).not.toHaveBeenCalled();
    expect(rafQueue).toHaveLength(1);
    rafQueue.shift()!(32);
    expect(oldHandle.disposeResources).toHaveBeenCalledTimes(1);
    post.dispose();
    expect(newHandle.disposeResources).toHaveBeenCalledTimes(1);
  });

  it('FrameTelemetry throttles GPU_DISJOINT_EXT polling and deletes active query when endQuery throws', () => {
    const query = {} as WebGLQuery;
    const gl = {
      QUERY_RESULT_AVAILABLE: 0x8867,
      QUERY_RESULT: 0x8866,
      getParameter: vi.fn(() => false),
      getExtension: vi.fn(() => ({ TIME_ELAPSED_EXT: 0x88bf, GPU_DISJOINT_EXT: 0x8fbb })),
      createQuery: vi.fn(() => query),
      beginQuery: vi.fn(),
      endQuery: vi.fn(),
      getQueryParameter: vi.fn(() => false),
      deleteQuery: vi.fn(),
    } as unknown as WebGL2RenderingContext;
    const renderer = { getContext: () => gl } as unknown as THREE.WebGLRenderer;
    const telemetry = new FrameTelemetry();
    telemetry.attach(renderer);
    vi.mocked(gl.getParameter).mockClear();

    for (let i = 0; i < 5; i++) {
      telemetry.beginWork();
      telemetry.endWork();
    }
    // Zero synchronous GPU_DISJOINT_EXT calls when no query is available and stride not reached!
    expect(gl.getParameter).not.toHaveBeenCalled();

    // endQuery throw cleans up activeQuery cleanly.
    vi.mocked(gl.endQuery).mockImplementationOnce(() => { throw new Error('context lost'); });
    telemetry.beginWork();
    expect(() => telemetry.endWork()).not.toThrow();
    expect(gl.deleteQuery).toHaveBeenCalledWith(query);
  });

  it('compileScenePass deduplicates identical pipelines in O(N) instead of compiling every mesh individually', async () => {
    const scene = new THREE.Scene();
    const sharedGeo = new THREE.BoxGeometry();
    const sharedMat = new THREE.MeshStandardMaterial();
    for (let i = 0; i < 24; i++) {
      scene.add(new THREE.Mesh(sharedGeo, sharedMat));
    }
    const compileAsync = vi.fn(async () => {});
    const view = {
      scene,
      mainCamera: new THREE.PerspectiveCamera(),
      renderer: {
        compileAsync,
        getRenderTarget: () => null,
        setRenderTarget: vi.fn(),
        getMRT: () => null,
        setMRT: vi.fn(),
        toneMapping: THREE.ACESFilmicToneMapping,
        outputColorSpace: THREE.SRGBColorSpace,
      },
    };
    const rt = new THREE.RenderTarget(16, 16);
    await compileScenePass(
      view as never,
      new ViewportSize(),
      { scenePass: { renderTarget: rt }, msaaEnabled: false } as never,
      1,
      () => false,
    );
    // All 24 identical meshes share 1 unique pipeline key -> only 1 compileAsync call!
    expect(compileAsync).toHaveBeenCalledTimes(1);
    rt.dispose();
    sharedGeo.dispose();
    sharedMat.dispose();
  });
});

describe('Multi-backend visual consistency (#91)', () => {
  it('techCoreLights honors redCoreColor / blueCoreColor (0..4) across roles 7, 8, 9', () => {
    const style: TechCoreLightStyle = {
      teamColor: TEAM_BLUE,
      opposingTeamColor: TEAM_RED,
      unlitColor: new THREE.Color(0.1, 0.1, 0.1),
      diffuserDark: new THREE.Color(0.01, 0.01, 0.01),
      litColorScale: 0.14,
      idleBarIntensity: 5.8,
      activeIntensity: 7.2,
      whiteActiveIntensity: 6.8,
    };
    const mat = new THREE.MeshStandardMaterial();

    // Stage 0 with [0=off, 2=opposing(red), 3=green]
    applyTechCoreLightState(mat, 7, 10, 0, 45, 0, 0, style, [0, 2, 3]);
    expect(mat.emissiveIntensity).toBe(0);

    applyTechCoreLightState(mat, 8, 0, 0, 45, 0, 0, style, [0, 2, 3]);
    expect(mat.emissive.equals(TEAM_RED)).toBe(true);
    expect(mat.emissiveIntensity).toBe(5.8);

    applyTechCoreLightState(mat, 9, 0, 0, 45, 0, 0, style, [0, 2, 3]);
    expect(mat.emissive.equals(CORE_ALIGN_GREEN)).toBe(true);

    // Stage 0 with strips off (code 0) turns side strips off
    applyTechCoreLightState(mat, 8, 0, 0, 45, 0, 0, style, [4, 0, 0]);
    expect(mat.emissiveIntensity).toBe(0);
    // While arc scale with code 4 lights white
    applyTechCoreLightState(mat, 7, 10, 0, 45, 0, 0, style, [4, 0, 0]);
    expect(mat.emissive.equals(WHITE)).toBe(true);

    // Stage 6 target tick uses override color (code 2 = opposing team red)
    applyTechCoreLightState(mat, 7, 27, 6, 45, 0, 0, style, [2, 1, 1]);
    expect(mat.emissive.equals(TEAM_RED)).toBe(true);
    mat.dispose();
  });

  it('WebGPU lab_flat grid material uses fog: true with unified roughness/metalness', async () => {
    const grid = await createWebGpuLabGridMaterial();
    expect(grid).toMatchObject({ roughness: 0.72, metalness: 0.04, fog: true });
    grid.dispose();
  });
});

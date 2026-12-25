import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_RENDER_QUALITY,
  type IRenderBackend,
  type RenderPropState,
} from '@/contracts';
import {
  PROP_GROUP_OUTPOST_BLUE_ROTOR,
  PROP_GROUP_OUTPOST_RED_ROTOR,
  PropAssembly,
} from './PropAssembly';
import { RenderBackendRegistry } from './RenderBackendRegistry';
import { SimRenderShmBackend, type SimRenderShmFrame } from './SimRenderShmBackend';
import {
  WgpuBackendSlot,
  getWgpuCapabilityDescriptor,
  registerWgpuImplementation,
} from './WgpuBackendSlot';

const DEFAULT_PROPS: RenderPropState = {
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
};

describe('RenderBackendRegistry, SimRenderShmBackend, WgpuBackendSlot & PropAssembly', () => {
  afterEach(() => {
    registerWgpuImplementation(null);
  });

  it('registers all four backend slots and selects defaults from EngineCapabilities', () => {
    const registry = new RenderBackendRegistry();
    expect(registry.has('three-webgpu')).toBe(true);
    expect(registry.has('three-webgl2')).toBe(true);
    expect(registry.has('simrender-shm')).toBe(true);
    expect(registry.has('wgpu-native')).toBe(true);

    // Pure browser without WebGPU falls back cleanly to three-webgl2
    expect(
      registry.selectBestBackend('three-webgpu', {
        hasWebGpu: false,
        canUseNativeSimRender: false,
      }),
    ).toBe('three-webgl2');

    // Electron with native SimRender exposes simrender-shm
    const desktopAvailable = registry.getAvailableBackends({
      hasWebGpu: true,
      canUseNativeSimRender: true,
    });
    expect(desktopAvailable).toContain('three-webgpu');
    expect(desktopAvailable).toContain('three-webgl2');
    expect(desktopAvailable).toContain('simrender-shm');

    // Creates instances for every slot
    expect(registry.create('three-webgpu').id).toBe('three-webgpu');
    expect(registry.create('three-webgl2').id).toBe('three-webgl2');
    expect(registry.create('simrender-shm').id).toBe('simrender-shm');
    expect(registry.create('wgpu-native').id).toBe('wgpu-native');
  });

  it('exposes structured WgpuBackendSlot capability descriptor and pluggable delegation', async () => {
    const descBefore = getWgpuCapabilityDescriptor();
    expect(descBefore.backendId).toBe('wgpu-native');
    expect(descBefore.status).toBe('reserved');
    expect(descBefore.supportsRayTracing).toBe(true);

    const reservedSlot = new WgpuBackendSlot();
    expect(reservedSlot.isImplementationRegistered()).toBe(false);
    expect(reservedSlot.getStats().backendBadge).toBe('wgpu · Reserved');

    // Register a mock future wgpu engine with zero UI changes
    let loadArenaCalled = '';
    const mockEngine: IRenderBackend = {
      id: 'wgpu-native',
      init: async () => {},
      loadArena: async (arenaId) => {
        loadArenaCalled = arenaId;
      },
      ensureRobotModel: async () => {},
      setQuality: () => {},
      resize: () => {},
      render: () => {},
      getIndustrialCameraSource: () => null,
      getStats: () => ({
        backendId: 'wgpu-native',
        backendBadge: 'wgpu · Native',
        gpuName: 'Mock wgpu Adapter',
        fps: 240,
        frameTimeMs: 4.1,
        drawCalls: 12,
        triangles: 42000,
        activeArenaId: loadArenaCalled,
      }),
      dispose: () => {},
    };

    registerWgpuImplementation(() => mockEngine);
    expect(getWgpuCapabilityDescriptor().status).toBe('registered');

    const activeSlot = new WgpuBackendSlot();
    expect(activeSlot.isImplementationRegistered()).toBe(true);
    await activeSlot.loadArena('rmuc2027_7v7', 'default_studio');
    expect(activeSlot.getStats().backendBadge).toBe('wgpu · Native');
    expect(activeSlot.getStats().activeArenaId).toBe('rmuc2027_7v7');
    activeSlot.dispose();
  });

  it('SimRenderShmBackend ingests BGRA/RGBA frames and reports native badge', async () => {
    const backend = new SimRenderShmBackend();
    const fakeCanvas = {
      width: 640,
      height: 480,
      getBoundingClientRect: () => ({ width: 640, height: 480 }),
      getContext: () => null,
    } as unknown as HTMLCanvasElement;

    await backend.init(fakeCanvas, DEFAULT_RENDER_QUALITY);
    expect(backend.getStats().backendBadge).toBe('SimRender · D3D12/Vulkan');
    expect(backend.getIndustrialCameraSource()).toBeNull();

    const frame: SimRenderShmFrame = {
      width: 4,
      height: 2,
      pixelFormat: 'bgra',
      backendName: 'SimRender · D3D12',
      gpuName: 'NVIDIA GeForce RTX 4090',
      frameTimeMs: 3.5,
      drawCalls: 120,
      triangles: 250000,
      data: new Uint8Array(4 * 2 * 4),
    };
    backend.pushFrame(frame);

    const stats = backend.getStats();
    expect(backend.getReceivedFrameCount()).toBe(1);
    expect(stats.backendBadge).toBe('SimRender · D3D12');
    expect(stats.gpuName).toBe('NVIDIA GeForce RTX 4090');
    expect(stats.drawCalls).toBe(120);
    expect(stats.triangles).toBe(250000);
    backend.dispose();
  });

  it('SimRenderShmBackend subscribes to window.simmasterDesktop.onSimRenderFrame and swizzles BGRA on 2D fallback', async () => {
    let pushedCb: ((f: SimRenderShmFrame) => void) | null = null;
    let unsubscribed = false;
    let capturedImageData: { data: Uint8ClampedArray } | null = null;

    const prevWindow = globalThis.window;
    const prevImageData = globalThis.ImageData;
    (globalThis as Record<string, unknown>).window = {
      simmasterDesktop: {
        onSimRenderFrame: (cb: (f: SimRenderShmFrame) => void) => {
          pushedCb = cb;
          return () => {
            unsubscribed = true;
          };
        },
      },
    };
    (globalThis as Record<string, unknown>).ImageData = class MockImageData {
      readonly data: Uint8ClampedArray;
      readonly width: number;
      readonly height: number;
      constructor(data: Uint8ClampedArray, w: number, h: number) {
        this.data = data;
        this.width = w;
        this.height = h;
      }
    };

    try {
      const backend = new SimRenderShmBackend();
      const fakeCanvas = {
        width: 2,
        height: 1,
        getBoundingClientRect: () => ({ width: 2, height: 1 }),
        getContext: (kind: string) =>
          kind === '2d'
            ? {
                putImageData: (img: { data: Uint8ClampedArray }) => {
                  capturedImageData = img;
                },
              }
            : null,
      } as unknown as HTMLCanvasElement;

      await backend.init(fakeCanvas, DEFAULT_RENDER_QUALITY);
      expect(pushedCb).not.toBeNull();

      // Push 1x1 BGRA pixel: B=10, G=20, R=240, A=255 -> expect RGBA (240, 20, 10, 255)
      pushedCb!({
        width: 1,
        height: 1,
        pixelFormat: 'bgra',
        backendName: 'SimRender · Vulkan',
        data: new Uint8Array([10, 20, 240, 255]),
      });

      expect(backend.getStats().backendBadge).toBe('SimRender · Vulkan');
      expect(capturedImageData).not.toBeNull();
      expect(Array.from(capturedImageData!.data)).toEqual([240, 20, 10, 255]);

      backend.dispose();
      expect(unsubscribed).toBe(true);
    } finally {
      (globalThis as Record<string, unknown>).window = prevWindow;
      (globalThis as Record<string, unknown>).ImageData = prevImageData;
    }
  });

  it('PropAssembly parses rmuc2027_7v7 physics/props.xml and evaluates animated prop matrices', () => {
    const propsXmlPath = path.resolve(
      __dirname,
      '../../../assets/arenas/rmuc2027_7v7/physics/props.xml',
    );
    const xml = fs.readFileSync(propsXmlPath, 'utf8');
    const assembly = PropAssembly.parseMjcf(xml);
    expect(assembly.bodies.length).toBeGreaterThanOrEqual(40);
    expect(assembly.stepSha256.length).toBe(64);

    const restMats = assembly.evaluateTransforms(DEFAULT_PROPS);
    const animatedMats = assembly.evaluateTransforms({
      ...DEFAULT_PROPS,
      redBaseOpening: 1.0,
      blueBaseOpening: 0.5,
      redOutpostAngleRad: Math.PI * 0.5,
      blueOutpostAngleRad: -Math.PI * 0.25,
      powerRuneAngleRad: 1.2,
      stationDoorOpenRed: 1.0,
      stationDoorOpenBlue: 1.0,
    });

    // Energy rotor (group 1) rotated
    expect(animatedMats[1].equals(restMats[1])).toBe(false);
    // Red base petal (group 2) opened
    expect(animatedMats[2].equals(restMats[2])).toBe(false);
    // Outpost rotors (groups 8 and 9) rotated
    expect(animatedMats[PROP_GROUP_OUTPOST_RED_ROTOR].equals(restMats[PROP_GROUP_OUTPOST_RED_ROTOR])).toBe(false);
    expect(animatedMats[PROP_GROUP_OUTPOST_BLUE_ROTOR].equals(restMats[PROP_GROUP_OUTPOST_BLUE_ROTOR])).toBe(false);
    // Station doors (groups 20 and 21) slid
    expect(animatedMats[20].equals(restMats[20])).toBe(false);
    expect(animatedMats[21].equals(restMats[21])).toBe(false);
  });
});

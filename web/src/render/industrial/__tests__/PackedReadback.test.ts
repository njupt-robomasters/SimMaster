import * as THREE from 'three';
import { afterEach, expect, it, vi } from 'vitest';
import {
  INDUSTRIAL_BAYER_POST_FRAGMENT_SHADER,
  IndustrialCameraStreamer,
  packRgbaToBayerRg8,
  type WebGpuBufferLike,
  type WebGpuDeviceLike,
  type WebGpuOffscreenCaptureHandle,
} from '../../IndustrialCameraStreamer';
import { WebGpuCameraPost } from '../WebGpuCameraPost';
import { HIKVISION_LOW_EXP, SAMPLE_POSE } from './cameraFixture';

afterEach(() => {
  vi.restoreAllMocks();
});

it('WT-86 WebGL2 async double-buffered PBO readback: uses GPU uFlipY, non-blocking clientWaitSync, zero sync readRenderTargetPixels stall, and cleans up PBO/syncs on resize & dispose', () => {
  const w = 160;
  const h = 120;
  const streamer = new IndustrialCameraStreamer();
  streamer.configure({
    enabled: true,
    width: w,
    height: h,
    targetFps: 60,
    codec: 'rgba',
    jpegQuality: 0.8,
    exposureEv: -3.0,
    reusePayloadBuffer: true,
  });

  const receivedFirstPixels: Array<[number, number, number, number]> = [];
  streamer.subscribe((pkt) => {
    receivedFirstPixels.push([pkt.payload[0], pkt.payload[1], pkt.payload[2], pkt.payload[3]]);
  });

  interface FakePbo {
    id: number;
    data: Uint8Array;
    deleted: boolean;
  }
  interface FakeSync {
    id: number;
    ready: boolean;
    deleted: boolean;
  }

  const pbos: FakePbo[] = [];
  const syncs: FakeSync[] = [];
  let boundPbo: FakePbo | null = null;
  let frameCounter = 0;

  const mockGl2 = {
    PIXEL_PACK_BUFFER: 0x88eb,
    STREAM_READ: 0x88e1,
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    SYNC_GPU_COMMANDS_COMPLETE: 0x9117,
    ALREADY_SIGNALED: 0x911a,
    CONDITION_SATISFIED: 0x911c,
    TIMEOUT_EXPIRED: 0x911b,
    WAIT_FAILED: 0x911d,
    createBuffer: vi.fn(() => {
      const pbo: FakePbo = { id: pbos.length + 1, data: new Uint8Array(0), deleted: false };
      pbos.push(pbo);
      return pbo;
    }),
    deleteBuffer: vi.fn((b: FakePbo) => {
      b.deleted = true;
    }),
    bindBuffer: vi.fn((_target: number, b: FakePbo | null) => {
      boundPbo = b;
    }),
    bufferData: vi.fn((_target: number, size: number) => {
      if (boundPbo) boundPbo.data = new Uint8Array(size);
    }),
    readPixels: vi.fn((_x: number, _y: number, rw: number, rh: number, _fmt: number, _type: number, offset: number) => {
      expect(offset).toBe(0);
      expect(boundPbo).not.toBeNull();
      frameCounter += 1;
      boundPbo!.data.fill(0);
      // Tag pixel 0 with frameCounter so we verify exact slot order & top-down data
      boundPbo!.data[0] = frameCounter * 40;
      boundPbo!.data[1] = 15;
      boundPbo!.data[2] = 200;
      boundPbo!.data[3] = 255;
      expect(boundPbo!.data.byteLength).toBe(rw * rh * 4);
    }),
    fenceSync: vi.fn(() => {
      const s: FakeSync = { id: syncs.length + 1, ready: false, deleted: false };
      syncs.push(s);
      return s;
    }),
    clientWaitSync: vi.fn((s: FakeSync, _flags: number, timeout: number) => {
      expect(timeout).toBe(0); // Strictly non-blocking!
      return s.ready ? 0x911a : 0x911b;
    }),
    deleteSync: vi.fn((s: FakeSync) => {
      s.deleted = true;
    }),
    getBufferSubData: vi.fn((_target: number, _offset: number, dst: Uint8ClampedArray) => {
      expect(boundPbo).not.toBeNull();
      dst.set(boundPbo!.data);
    }),
    flush: vi.fn(),
  };

  const readRenderTargetPixelsSpy = vi.fn();
  let currentTarget: THREE.WebGLRenderTarget | null = null;
  let lastPostFlipY = -1;
  const mockWebGlRenderer = {
    toneMapping: THREE.ACESFilmicToneMapping,
    toneMappingExposure: 1.0,
    getContext: () => mockGl2,
    getRenderTarget: () => currentTarget,
    setRenderTarget: (t: THREE.WebGLRenderTarget | null) => {
      currentTarget = t;
    },
    clear: vi.fn(),
    render: vi.fn((sc: THREE.Scene) => {
      const mesh = sc.children[0] as THREE.Mesh | undefined;
      const mat = mesh?.material as THREE.ShaderMaterial | undefined;
      if (mat?.uniforms?.uFlipY) {
        lastPostFlipY = mat.uniforms.uFlipY.value as number;
      }
    }),
    readRenderTargetPixels: readRenderTargetPixelsSpy,
  } as unknown as THREE.WebGLRenderer;

  const scene = new THREE.Scene();

  try {
    // Tick 1 (1000 ms): submits async DMA into PBO[0] with GPU uFlipY=1.0, zero sync stall
    streamer.captureIfDue(scene, SAMPLE_POSE, HIKVISION_LOW_EXP, mockWebGlRenderer, 1000, null, 3);
    expect(pbos).toHaveLength(2);
    expect(syncs).toHaveLength(1);
    expect(lastPostFlipY).toBe(1.0);
    expect(boundPbo).toBeNull(); // PIXEL_PACK_BUFFER cleanly unbound!
    expect(readRenderTargetPixelsSpy).not.toHaveBeenCalled();
    expect(receivedFirstPixels).toHaveLength(0);

    // Tick 2 (1016.0 ms — 0.67 ms early VSync jitter at 60 FPS!):
    // Sync 0 completes -> drains PBO[0] AND submits PBO[1] without skipping a beat!
    syncs[0].ready = true;
    streamer.captureIfDue(scene, SAMPLE_POSE, HIKVISION_LOW_EXP, mockWebGlRenderer, 1016.0, null, 3);
    expect(syncs[0].deleted).toBe(true);
    expect(syncs).toHaveLength(2);
    expect(receivedFirstPixels).toEqual([[40, 15, 200, 255]]);
    expect(boundPbo).toBeNull();

    // Tick 3 (1032.2 ms): Sync 1 completes -> drains PBO[1] & reuses PBO[0]
    syncs[1].ready = true;
    streamer.captureIfDue(scene, SAMPLE_POSE, HIKVISION_LOW_EXP, mockWebGlRenderer, 1032.2, null, 3);
    expect(syncs[1].deleted).toBe(true);
    expect(receivedFirstPixels).toEqual([
      [40, 15, 200, 255],
      [80, 15, 200, 255],
    ]);
    expect(readRenderTargetPixelsSpy).not.toHaveBeenCalled();
  } finally {
    streamer.dispose();
  }

  // All PBO buffers and pending sync objects are cleanly deleted on dispose()
  expect(pbos.every((b) => b.deleted)).toBe(true);
  expect(syncs.every((s) => s.deleted)).toBe(true);
});

it('WT-91 WebGPU 2-slot double-buffered overlapping readback + 4x packed BayerRG8 at 1440x1080', async () => {
  // 1. Verify CPU packRgbaToBayerRg8 exact RGGB pattern
  const rgba = new Uint8Array([
    // row 0 (even): R0, G1, R2, G3
    11, 12, 13, 255, 21, 22, 23, 255, 31, 32, 33, 255, 41, 42, 43, 255,
    // row 1 (odd): G0, B1, G2, B3
    51, 52, 53, 255, 61, 62, 63, 255, 71, 72, 73, 255, 81, 82, 83, 255,
  ]);
  const bayer = new Uint8Array(8);
  packRgbaToBayerRg8(rgba, bayer, 4, 2);
  expect(Array.from(bayer)).toEqual([11, 22, 31, 42, 52, 63, 72, 83]);
  expect(INDUSTRIAL_BAYER_POST_FRAGMENT_SHADER).toContain('vec4 evenOut = vec4(c0.r, c1.g, c2.r, c3.g)');
  expect(INDUSTRIAL_BAYER_POST_FRAGMENT_SHADER).toContain('vec4 oddOut = vec4(c0.g, c1.b, c2.g, c3.b)');

  // 2. Verify WebGPU 2-slot double-buffered staging ring overlaps Frame 2 while Frame 1 mapAsync is still in flight
  //    AND reads 4x smaller 360x1080 rgba8unorm (1536 bytesPerRow = 1.66 MB instead of 6.36 MB!) for 1440x1080 BayerRG8.
  const w = 1440;
  const h = 1080;
  const streamer = new IndustrialCameraStreamer();
  const emitted: Array<{ seq: number; codec: string; len: number; firstByte: number; lastByte: number }> = [];
  streamer.subscribe((pkt) => {
    emitted.push({
      seq: pkt.seq,
      codec: pkt.codec,
      len: pkt.payload.byteLength,
      firstByte: pkt.payload[0],
      lastByte: pkt.payload[pkt.payload.byteLength - 1],
    });
  });

  streamer.configure({
    enabled: true,
    width: w,
    height: h,
    targetFps: 60,
    codec: 'bayer_rg8',
    jpegQuality: 0.8,
    exposureEv: -3.0,
    reusePayloadBuffer: true,
  });

  const pendingMaps: Array<{ resolve: () => void }> = [];
  const createdBuffers: Array<{ size: number; backing: ArrayBuffer; destroyed: boolean; unmapCount: number; buffer: WebGpuBufferLike }> = [];
  const copyLog: Array<{ width: number; height: number; bytesPerRow: number }> = [];
  let submitIdx = 0;

  const mockDevice: WebGpuDeviceLike = {
    createBuffer: vi.fn(({ size }) => {
      const rec = {
        size,
        backing: new ArrayBuffer(size),
        destroyed: false,
        unmapCount: 0,
        buffer: null as unknown as WebGpuBufferLike,
      };
      rec.buffer = {
        mapAsync: vi.fn(() => new Promise<void>((resolve) => pendingMaps.push({ resolve }))),
        getMappedRange: vi.fn((offset = 0, len = size - offset) => rec.backing.slice(offset, offset + len)),
        unmap: vi.fn(() => {
          rec.unmapCount += 1;
        }),
        destroy: vi.fn(() => {
          rec.destroyed = true;
        }),
      };
      createdBuffers.push(rec);
      return rec.buffer;
    }),
    createCommandEncoder: vi.fn(() => ({
      copyTextureToBuffer: vi.fn((_src, dest, copySize) => {
        submitIdx += 1;
        copyLog.push({ width: copySize.width, height: copySize.height, bytesPerRow: dest.bytesPerRow });
        const rec = createdBuffers.find((b) => b.buffer === dest.buffer)!;
        const u8 = new Uint8Array(rec.backing);
        u8.fill(0xee);
        // Write tag byte on row 0 col 0 and last row last col
        u8[0] = submitIdx * 30;
        u8[(copySize.height - 1) * dest.bytesPerRow + copySize.width * 4 - 1] = submitIdx * 30 + 7;
      }),
      finish: vi.fn(() => ({})),
    })),
    queue: { submit: vi.fn() },
  };

  const webGpuHandle: WebGpuOffscreenCaptureHandle = {
    canvas: {} as HTMLCanvasElement,
    isPreviewingAimbot: false,
    renderer: {
      toneMapping: THREE.ACESFilmicToneMapping,
      toneMappingExposure: 1.0,
      backend: {
        isWebGPUBackend: true,
        device: mockDevice,
        get: vi.fn(() => ({
          texture: { format: 'rgba8unorm' },
          textureDescriptorGPU: { format: 'rgba8unorm' },
          format: 'rgba8unorm',
        })),
      },
      getRenderTarget: vi.fn(() => null),
      setRenderTarget: vi.fn(),
      render: vi.fn(),
    },
  };

  const renderBayerSpy = vi.fn();
  vi.spyOn(WebGpuCameraPost.prototype, 'get').mockImplementation(hdrTexture => ({
    hdrTexture,
    exposureUniform: { value: 0.125 },
    temperatureUniform: { value: 0 },
    tintUniform: { value: 0 },
    gammaUniform: { value: 1 },
    saturationUniform: { value: 1 },
    contrastUniform: { value: 1 },
    invWidthUniform: { value: 1 / w },
    heightUniform: { value: h },
    render: vi.fn(),
    renderBayer: renderBayerSpy,
    dispose: vi.fn(),
  }));

  const scene = new THREE.Scene();
  try {
    // Frame 1 submitted into Slot 0 (mapAsync stays pending)
    streamer.captureIfDue(scene, SAMPLE_POSE, HIKVISION_LOW_EXP, null, 1000, webGpuHandle, 3);
    expect(pendingMaps).toHaveLength(1);
    expect(createdBuffers).toHaveLength(1);

    // Frame 2 submitted 16.7ms later WHILE Frame 1 is STILL in flight -> overlaps cleanly into Slot 1!
    streamer.captureIfDue(scene, SAMPLE_POSE, HIKVISION_LOW_EXP, null, 1016.7, webGpuHandle, 3);
    expect(pendingMaps).toHaveLength(2);
    expect(createdBuffers).toHaveLength(2);

    // Frame 3 while BOTH slots are busy -> skipped cleanly (backpressure, no 3rd buffer!)
    streamer.captureIfDue(scene, SAMPLE_POSE, HIKVISION_LOW_EXP, null, 1033.4, webGpuHandle, 3);
    expect(pendingMaps).toHaveLength(2);
    expect(createdBuffers).toHaveLength(2);

    // Verify 4x smaller GPU copy dimensions: 360x1080 rgba8unorm, bytesPerRow=1536 (1.66 MB vs 6.36 MB!)
    expect(renderBayerSpy).toHaveBeenCalledTimes(2);
    expect(copyLog).toEqual([
      { width: 360, height: 1080, bytesPerRow: 1536 },
      { width: 360, height: 1080, bytesPerRow: 1536 },
    ]);

    // Resolve Slot 0 then Slot 1 -> both emit full 1440x1080 BayerRG8 frames (1,555,200 bytes)
    pendingMaps[0].resolve();
    await vi.waitFor(() => expect(emitted).toHaveLength(1));
    pendingMaps[1].resolve();
    await vi.waitFor(() => expect(emitted).toHaveLength(2));

    expect(emitted).toEqual([
      { seq: 1, codec: 'bayer_rg8', len: 1440 * 1080, firstByte: 30, lastByte: 37 },
      { seq: 2, codec: 'bayer_rg8', len: 1440 * 1080, firstByte: 60, lastByte: 67 },
    ]);
    expect(createdBuffers[0].unmapCount).toBe(1);
    expect(createdBuffers[1].unmapCount).toBe(1);
  } finally {
    streamer.dispose();
  }
  expect(createdBuffers.every((b) => b.destroyed)).toBe(true);
});

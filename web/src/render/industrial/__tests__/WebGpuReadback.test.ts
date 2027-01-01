import * as THREE from 'three';
import { afterEach, expect, it, vi } from 'vitest';
import type { IndustrialFramePacket } from '@/contracts';
import {
  IndustrialCameraStreamer,
  computeWebGpuCopyLayout,
  resolveIndustrialGradingParams,
  resolveWebGpuTexelFormat,
  toneMapLinearHdrToSrgbRgba,
  unpackAlignedWebGpuRows,
  type WebGpuBufferLike,
  type WebGpuDeviceLike,
  type WebGpuOffscreenCaptureHandle,
} from '../../IndustrialCameraStreamer';
import { WebGpuCameraPost } from '../WebGpuCameraPost';
import { HIKVISION_LOW_EXP, SAMPLE_POSE } from './cameraFixture';

afterEach(() => {
  vi.restoreAllMocks();
});

it('P0-5 WebGPU resize/stale-epoch readback rejection does not permanently disable capture and configure() resets failure state', async () => {
  const streamer = new IndustrialCameraStreamer();
  const packets: IndustrialFramePacket[] = [];
  streamer.subscribe((pkt) => packets.push(pkt));

  streamer.configure({
    enabled: true,
    width: 160,
    height: 120,
    targetFps: 30,
    codec: 'rgba',
    jpegQuality: 0.85,
    exposureEv: -3.0,
  });

  let rejectFirstReadback!: (err: Error) => void;
  let callCount = 0;

  const webGpuHandle: WebGpuOffscreenCaptureHandle = {
    canvas: {} as HTMLCanvasElement,
    isPreviewingAimbot: false,
    renderer: {
      toneMapping: THREE.ACESFilmicToneMapping,
      toneMappingExposure: 1.0,
      getRenderTarget: vi.fn(() => null),
      setRenderTarget: vi.fn(),
      render: vi.fn(),
      readRenderTargetPixelsAsync: vi.fn((_rt, _x, _y, w, h) => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise<ArrayBufferView>((_resolve, reject) => {
            rejectFirstReadback = reject;
          });
        }
        const buf = new Uint16Array(w * h * 4);
        buf.fill(THREE.DataUtils.toHalfFloat(0.5));
        return Promise.resolve(buf);
      }),
    },
  };

  const scene = new THREE.Scene();
  try {
    // 1. Start capture #1 at 160x120 (readback stays pending)
    streamer.captureIfDue(scene, SAMPLE_POSE, HIKVISION_LOW_EXP, null, 1000, webGpuHandle, 3);
    expect(callCount).toBe(1);

    // 2. Resize to 320x240 while capture #1 is still in flight -> bumps captureEpoch & disposes old targets
    streamer.configure({
      enabled: true,
      width: 320,
      height: 240,
      targetFps: 30,
      codec: 'rgba',
      jpegQuality: 0.85,
      exposureEv: -3.0,
    });

    // 3. Stale capture #1 rejects because its old target was disposed -> MUST NOT trip webGpuOffscreenFailed!
    rejectFirstReadback(new Error('Disposed render target readback cancelled'));
    await Promise.resolve();
    await Promise.resolve();

    // 4. Next capture at 320x240 MUST still use WebGPU offscreen readback and emit a 320x240 packet
    streamer.captureIfDue(scene, SAMPLE_POSE, HIKVISION_LOW_EXP, null, 1100, webGpuHandle, 3);
    await Promise.resolve();
    await Promise.resolve();

    expect(callCount).toBe(2);
    expect(packets).toHaveLength(1);
    expect(packets[0].width).toBe(320);
    expect(packets[0].height).toBe(240);

    // 5. Real in-epoch failure disables offscreen temporarily, and re-running configure() recovers it
    const failingReadback = vi.mocked(webGpuHandle.renderer.readRenderTargetPixelsAsync!);
    failingReadback.mockRejectedValueOnce(new Error('Transient GPU device glitch'));
    streamer.captureIfDue(scene, SAMPLE_POSE, HIKVISION_LOW_EXP, null, 1200, webGpuHandle, 3);
    await Promise.resolve();
    await Promise.resolve();
    expect(callCount).toBe(2); // mockRejectedValueOnce bypassed custom impl

    // Re-configuring resets webGpuOffscreenFailed = false so offscreen capture resumes
    streamer.configure({
      enabled: true,
      width: 320,
      height: 240,
      targetFps: 30,
      codec: 'rgba',
      jpegQuality: 0.85,
      exposureEv: -3.0,
    });
    streamer.captureIfDue(scene, SAMPLE_POSE, HIKVISION_LOW_EXP, null, 1300, webGpuHandle, 3);
    await Promise.resolve();
    await Promise.resolve();
    expect(packets).toHaveLength(2);
    expect(packets[1].width).toBe(320);
    expect(packets[1].height).toBe(240);
  } finally {
    streamer.dispose();
  }
});

it('WT-84 WebGPU copy layout & unpadding: aligns bytesPerRow to 256 bytes and strips row padding for 1440x1080 / 800x600 / 720x540 without shearing', () => {
  // 1440x1080 rgba8unorm: 1440 * 4 = 5760 -> padded bytesPerRow = 5888, bufferSize = 6,359,040
  // (three@0.175.0 wrongly allocated 6,220,800 < required 6,358,912 -> solid-black frames!)
  const layout1440Ldr = computeWebGpuCopyLayout(1440, 1080, 4);
  expect(layout1440Ldr).toEqual({
    unpaddedBytesPerRow: 5760,
    bytesPerRow: 5888,
    bufferSize: 5888 * 1080,
  });
  expect(layout1440Ldr.bufferSize).toBeGreaterThanOrEqual(5888 * 1079 + 5760);

  // 800x600 rgba8unorm: 800 * 4 = 3200 -> padded bytesPerRow = 3328
  const layout800Ldr = computeWebGpuCopyLayout(800, 600, 4);
  expect(layout800Ldr).toEqual({
    unpaddedBytesPerRow: 3200,
    bytesPerRow: 3328,
    bufferSize: 3328 * 600,
  });

  // 720x540 rgba16float: 720 * 8 = 5760 -> padded bytesPerRow = 5888
  const layout720Hdr = computeWebGpuCopyLayout(720, 540, 8);
  expect(layout720Hdr).toEqual({
    unpaddedBytesPerRow: 5760,
    bytesPerRow: 5888,
    bufferSize: 5888 * 540,
  });

  // 640x480 rgba8unorm: 640 * 4 = 2560 (already 256-aligned)
  const layout640Ldr = computeWebGpuCopyLayout(640, 480, 4);
  expect(layout640Ldr).toEqual({
    unpaddedBytesPerRow: 2560,
    bytesPerRow: 2560,
    bufferSize: 2560 * 480,
  });

  expect(resolveWebGpuTexelFormat('rgba8unorm', THREE.UnsignedByteType)).toEqual({
    bytesPerTexel: 4,
    kind: 'u8',
    isBgra: false,
  });
  expect(resolveWebGpuTexelFormat('bgra8unorm', THREE.UnsignedByteType)).toEqual({
    bytesPerTexel: 4,
    kind: 'u8',
    isBgra: true,
  });
  expect(resolveWebGpuTexelFormat('rgba16float', THREE.HalfFloatType)).toEqual({
    bytesPerTexel: 8,
    kind: 'u16',
    isBgra: false,
  });

  // Unpack 70x3 rgba8unorm rows (unpadded = 280, bytesPerRow = 512) with 0xDE padding garbage
  const w = 70;
  const h = 3;
  const { bytesPerRow, bufferSize } = computeWebGpuCopyLayout(w, h, 4);
  expect(bytesPerRow).toBe(512);
  const alignedSrc = new Uint8Array(bufferSize).fill(0xde);
  for (let y = 0; y < h; y++) {
    const rowStart = y * bytesPerRow;
    for (let x = 0; x < w; x++) {
      alignedSrc[rowStart + x * 4] = (y * 50 + x) & 0xff;
      alignedSrc[rowStart + x * 4 + 1] = 10 + y;
      alignedSrc[rowStart + x * 4 + 2] = 200 - y * 20;
      alignedSrc[rowStart + x * 4 + 3] = 255;
    }
  }
  const unpacked = new Uint8ClampedArray(w * h * 4);
  unpackAlignedWebGpuRows(alignedSrc, unpacked, w, h, 4, bytesPerRow, false);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      expect(unpacked[o]).toBe((y * 50 + x) & 0xff);
      expect(unpacked[o + 1]).toBe(10 + y);
      expect(unpacked[o + 2]).toBe(200 - y * 20);
      expect(unpacked[o + 3]).toBe(255);
    }
  }

  // BGRA swap unpadding check
  const bgraOut = new Uint8ClampedArray(w * h * 4);
  unpackAlignedWebGpuRows(alignedSrc, bgraOut, w, h, 4, bytesPerRow, true);
  expect(bgraOut[0]).toBe(200);
  expect(bgraOut[1]).toBe(10);
  expect(bgraOut[2]).toBe(0);
  expect(bgraOut[3]).toBe(255);

  // Padded HalfFloatType HDR tone-mapping skips 256-byte row padding garbage cleanly
  const hdrLayout = computeWebGpuCopyLayout(w, h, 8); // 560 -> 768 bytesPerRow (384 uint16s)
  expect(hdrLayout.bytesPerRow).toBe(768);
  const paddedHdr = new Uint16Array(hdrLayout.bufferSize / 2).fill(0xffff); // NaN in padding
  const strideElems = hdrLayout.bytesPerRow / 2;
  for (let y = 0; y < h; y++) {
    const base = y * strideElems;
    for (let x = 0; x < w; x++) {
      const isRed = y === 0;
      paddedHdr[base + x * 4] = THREE.DataUtils.toHalfFloat(isRed ? 4.0 : 0.02);
      paddedHdr[base + x * 4 + 1] = THREE.DataUtils.toHalfFloat(0.02);
      paddedHdr[base + x * 4 + 2] = THREE.DataUtils.toHalfFloat(isRed ? 0.02 : 4.0);
      paddedHdr[base + x * 4 + 3] = THREE.DataUtils.toHalfFloat(1.0);
    }
  }
  const gradedOut = new Uint8ClampedArray(w * h * 4);
  const params = resolveIndustrialGradingParams(HIKVISION_LOW_EXP);
  toneMapLinearHdrToSrgbRgba(paddedHdr, gradedOut, w, h, false, params, strideElems);
  // Row 0 -> bright red LED, Row 2 -> bright blue LED, zero NaN/0 leakage from padding
  expect(gradedOut[0]).toBeGreaterThan(175);
  expect(gradedOut[2]).toBeLessThan(40);
  const row2Start = 2 * w * 4;
  expect(gradedOut[row2Start]).toBeLessThan(40);
  expect(gradedOut[row2Start + 2]).toBeGreaterThan(175);
});

it('WT-84 WebGPU direct aligned readback: enforces Dawn 256-byte buffer sizing, reuses & unmaps staging GPUBuffer (zero VRAM leak), and unpacks non-64-aligned widths', async () => {
  // 72x64: NOT divisible by 64 (rgba8unorm: 288 -> 512) and NOT divisible by 32 (rgba16float: 576 -> 768)
  const w = 72;
  const h = 64;
  const streamer = new IndustrialCameraStreamer();
  const packets: IndustrialFramePacket[] = [];
  streamer.subscribe((pkt) => packets.push(pkt));

  streamer.configure({
    enabled: true,
    width: w,
    height: h,
    targetFps: 30,
    codec: 'rgba',
    jpegQuality: 0.85,
    exposureEv: -3.0,
  });

  interface FakeBufferRecord {
    size: number;
    backing: ArrayBuffer;
    mapped: boolean;
    destroyed: boolean;
    unmapCount: number;
    buffer: WebGpuBufferLike;
  }

  const createdBuffers: FakeBufferRecord[] = [];
  const copyCalls: Array<{ bytesPerRow: number; width: number; height: number; bufferSize: number }> = [];

  const mockDevice: WebGpuDeviceLike = {
    createBuffer: vi.fn(({ size }) => {
      const rec: FakeBufferRecord = {
        size,
        backing: new ArrayBuffer(size),
        mapped: false,
        destroyed: false,
        unmapCount: 0,
        buffer: null as unknown as WebGpuBufferLike,
      };
      rec.buffer = {
        mapAsync: vi.fn(async () => {
          if (rec.destroyed) throw new Error('AbortError: buffer destroyed');
          rec.mapped = true;
        }),
        getMappedRange: vi.fn((offset = 0, len = size - offset) => {
          if (!rec.mapped || rec.destroyed) throw new Error('Buffer not mapped');
          return rec.backing.slice(offset, offset + len);
        }),
        unmap: vi.fn(() => {
          rec.mapped = false;
          rec.unmapCount += 1;
        }),
        destroy: vi.fn(() => {
          rec.destroyed = true;
          rec.mapped = false;
        }),
      };
      createdBuffers.push(rec);
      return rec.buffer;
    }),
    createCommandEncoder: vi.fn(() => ({
      copyTextureToBuffer: vi.fn((source, dest, copySize) => {
        const rec = createdBuffers.find((b) => b.buffer === dest.buffer);
        expect(rec).toBeDefined();
        const tex = source.texture as { format: string };
        const bpp = tex.format === 'rgba16float' ? 8 : 4;
        const unpaddedRow = copySize.width * bpp;
        // Strict WebGPU Dawn validation assertions!
        expect(dest.bytesPerRow % 256).toBe(0);
        expect(dest.bytesPerRow).toBeGreaterThanOrEqual(unpaddedRow);
        const minRequired = dest.bytesPerRow * (copySize.height - 1) + unpaddedRow;
        expect(rec!.size).toBeGreaterThanOrEqual(minRequired);

        copyCalls.push({
          bytesPerRow: dest.bytesPerRow,
          width: copySize.width,
          height: copySize.height,
          bufferSize: rec!.size,
        });

        // Fill backing buffer with garbage padding + true pixel rows (left=red LED, right=blue LED)
        new Uint8Array(rec!.backing).fill(0xde);
        if (tex.format === 'rgba16float') {
          const u16 = new Uint16Array(rec!.backing);
          const strideElems = dest.bytesPerRow / 2;
          for (let y = 0; y < copySize.height; y++) {
            const rowBase = y * strideElems;
            for (let x = 0; x < copySize.width; x++) {
              const isLeft = x < copySize.width / 2;
              u16[rowBase + x * 4] = THREE.DataUtils.toHalfFloat(isLeft ? 4.0 : 0.02);
              u16[rowBase + x * 4 + 1] = THREE.DataUtils.toHalfFloat(0.02);
              u16[rowBase + x * 4 + 2] = THREE.DataUtils.toHalfFloat(isLeft ? 0.02 : 4.0);
              u16[rowBase + x * 4 + 3] = THREE.DataUtils.toHalfFloat(1.0);
            }
          }
        } else {
          const u8 = new Uint8Array(rec!.backing);
          for (let y = 0; y < copySize.height; y++) {
            const rowBase = y * dest.bytesPerRow;
            for (let x = 0; x < copySize.width; x++) {
              const isLeft = x < copySize.width / 2;
              u8[rowBase + x * 4] = isLeft ? 240 : 12;
              u8[rowBase + x * 4 + 1] = 18;
              u8[rowBase + x * 4 + 2] = isLeft ? 12 : 240;
              u8[rowBase + x * 4 + 3] = 255;
            }
          }
        }
      }),
      finish: vi.fn(() => ({ __cmdBuf: true })),
    })),
    queue: {
      submit: vi.fn(),
    },
  };

  const readRenderTargetPixelsAsync = vi.fn(async () => {
    throw new Error('three@0.175.0 broken readRenderTargetPixelsAsync must be bypassed!');
  });

  // The device grades HDR on the CPU until the asynchronous TSL pass is ready.
  const post = vi.spyOn(WebGpuCameraPost.prototype, 'get').mockReturnValue(null);

  const webGpuHandle: WebGpuOffscreenCaptureHandle = {
    canvas: {} as HTMLCanvasElement,
    isPreviewingAimbot: false,
    renderer: {
      toneMapping: THREE.ACESFilmicToneMapping,
      toneMappingExposure: 1.0,
      backend: {
        isWebGPUBackend: true,
        device: mockDevice,
        get: vi.fn((tex: unknown) => {
          const t = tex as THREE.Texture;
          const fmt = t.type === THREE.HalfFloatType ? 'rgba16float' : 'rgba8unorm';
          return {
            texture: { format: fmt },
            textureDescriptorGPU: { format: fmt },
            format: fmt,
          };
        }),
      },
      getRenderTarget: vi.fn(() => null),
      setRenderTarget: vi.fn(),
      render: vi.fn(),
      readRenderTargetPixelsAsync,
    },
  };

  const scene = new THREE.Scene();

  try {
    // Capture 3 consecutive frames at 72x64 (rgba16float -> bytesPerRow = 768)
    streamer.captureIfDue(scene, SAMPLE_POSE, HIKVISION_LOW_EXP, null, 1000, webGpuHandle, 3);
    await vi.waitFor(() => expect(packets).toHaveLength(1));

    streamer.captureIfDue(scene, SAMPLE_POSE, HIKVISION_LOW_EXP, null, 1100, webGpuHandle, 3);
    await vi.waitFor(() => expect(packets).toHaveLength(2));

    streamer.captureIfDue(scene, SAMPLE_POSE, HIKVISION_LOW_EXP, null, 1200, webGpuHandle, 3);
    await vi.waitFor(() => expect(packets).toHaveLength(3));

    // Bypassed broken three@0.175.0 readRenderTargetPixelsAsync
    expect(readRenderTargetPixelsAsync).not.toHaveBeenCalled();

    // Single pooled GPUBuffer created once and unmapped after every frame (zero VRAM leak!)
    expect(createdBuffers).toHaveLength(1);
    expect(createdBuffers[0].size).toBe(768 * h);
    expect(createdBuffers[0].unmapCount).toBe(3);
    expect(createdBuffers[0].mapped).toBe(false);
    expect(createdBuffers[0].destroyed).toBe(false);

    // Verify bottom-row pixels too (proves zero row-stride drift across all 64 rows!)
    const lastPkt = packets[2].payload;
    const lastRowLeft = (h - 1) * w * 4;
    const lastRowRight = ((h - 1) * w + (w - 1)) * 4;
    expect(lastPkt[lastRowLeft]).toBeGreaterThan(175); // Red LED
    expect(lastPkt[lastRowLeft + 2]).toBeLessThan(40);
    expect(lastPkt[lastRowRight]).toBeLessThan(40);
    expect(lastPkt[lastRowRight + 2]).toBeGreaterThan(175); // Blue LED

    // Now simulate active GPU post-pass outputting rgba8unorm at 1440x1080 (5760 -> 5888 bytesPerRow)
    streamer.configure({
      enabled: true,
      width: 1440,
      height: 1080,
      targetFps: 30,
      codec: 'rgba',
      jpegQuality: 0.85,
      exposureEv: -3.0,
    });
    // Old 72x64 pooled staging buffer was destroyed on resize!
    expect(createdBuffers[0].destroyed).toBe(true);

    // Enable the device post-pass without reaching into the streamer's private targets.
    post.mockImplementation(hdrTexture => ({
      hdrTexture,
      exposureUniform: { value: 0.125 },
      temperatureUniform: { value: 0 },
      tintUniform: { value: 0 },
      gammaUniform: { value: 1 },
      saturationUniform: { value: 1 },
      contrastUniform: { value: 1 },
      render: vi.fn(),
      dispose: vi.fn(),
    }));

    streamer.captureIfDue(scene, SAMPLE_POSE, HIKVISION_LOW_EXP, null, 1300, webGpuHandle, 3);
    await vi.waitFor(() => expect(packets).toHaveLength(4));

    const ldrCopy = copyCalls[copyCalls.length - 1];
    expect(ldrCopy).toEqual({
      bytesPerRow: 5888,
      width: 1440,
      height: 1080,
      bufferSize: 5888 * 1080,
    });
    const ldrPkt = packets[3].payload;
    expect(ldrPkt.byteLength).toBe(1440 * 1080 * 4);
    // Verify bottom-right pixel on row 1079 is uncorrupted blue (12, 18, 240, 255)
    const br = (1079 * 1440 + 1439) * 4;
    expect(ldrPkt[br]).toBe(12);
    expect(ldrPkt[br + 1]).toBe(18);
    expect(ldrPkt[br + 2]).toBe(240);
    expect(ldrPkt[br + 3]).toBe(255);
  } finally {
    streamer.dispose();
  }

  // Every allocated GPUBuffer is destroyed on dispose()
  expect(createdBuffers.every((b) => b.destroyed)).toBe(true);
});

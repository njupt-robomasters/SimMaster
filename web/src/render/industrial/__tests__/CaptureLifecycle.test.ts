import * as THREE from 'three';
import { expect, it, vi } from 'vitest';
import { DEFAULT_RENDER_QUALITY, type IndustrialFramePacket } from '@/contracts';
import { IndustrialCameraStreamer, type WebGpuOffscreenCaptureHandle } from '../../IndustrialCameraStreamer';
import { createSampleFrame } from '../../__tests__/renderFrameFixture';
import { CameraTargets } from '../CameraTargets';

it('keeps MSAA in linear HDR and packs Bayer only for complete four-pixel groups', () => {
  const rgbaOnly = new CameraTargets(THREE.RenderTarget, 66, 64, 4);
  const packed = new CameraTargets(THREE.RenderTarget, 68, 64, 4);
  try {
    expect(rgbaOnly.packed).toBeNull();
    expect(packed.matches(68, 64, 4)).toBe(true);
    expect(packed.matches(68, 64, 0)).toBe(false);
    expect(packed.hdr.samples).toBe(4);
    expect(packed.hdr.texture.type).toBe(THREE.HalfFloatType);
    expect(packed.hdr.texture.colorSpace).toBe(THREE.LinearSRGBColorSpace);
    expect(packed.ldr.texture.colorSpace).toBe(THREE.NoColorSpace);
    expect(packed.packed?.width).toBe(17);
    expect(packed.packed?.height).toBe(64);
    expect(packed.packed?.texture.magFilter).toBe(THREE.NearestFilter);
  } finally {
    rgbaOnly.dispose();
    packed.dispose();
  }
});

it('ignores retired WebGPU reads without unlocking the replacement frame', async () => {
  const scene = new THREE.Scene();
  const streamer = new IndustrialCameraStreamer();
  const packets: IndustrialFramePacket[] = [];
  const resolve: Array<(view: ArrayBufferView) => void> = [];
  const handle: WebGpuOffscreenCaptureHandle = {
    canvas: {} as HTMLCanvasElement,
    isPreviewingAimbot: false,
    renderer: {
      toneMapping: THREE.ACESFilmicToneMapping,
      toneMappingExposure: 1,
      setRenderTarget: vi.fn(),
      render: vi.fn(),
      readRenderTargetPixelsAsync: () => new Promise(done => resolve.push(done)),
    },
  };
  const configure = (width: number) => streamer.configure({
    enabled: true, codec: 'rgba', width, height: 64, exposureEv: -3, targetFps: 60, jpegQuality: 0.88,
  });
  const pose = createSampleFrame().mainCamera;
  const draw = (time: number) => streamer.captureIfDue(
    scene, pose, DEFAULT_RENDER_QUALITY.aimbotImaging, null, time, handle,
  );
  streamer.subscribe(packet => packets.push(packet));
  configure(64);
  try {
    draw(100);
    configure(128);
    draw(200);
    expect(resolve).toHaveLength(2);

    resolve[0](new Uint16Array(64 * 64 * 4));
    await Promise.resolve();
    draw(300);
    expect(resolve).toHaveLength(2);
    expect(packets).toHaveLength(0);

    resolve[1](new Uint16Array(128 * 64 * 4));
    await Promise.resolve();
    expect(packets).toHaveLength(1);
    expect(packets[0]).toMatchObject({ seq: 1, width: 128, height: 64, timestampNs: 200_000_000n });
    draw(400);
    expect(resolve).toHaveLength(3);
  } finally {
    streamer.dispose();
  }
  resolve[2](new Uint16Array(128 * 64 * 4));
  await Promise.resolve();
  expect(packets).toHaveLength(1);
});

it.each(['rgba', 'bayer_rg8'] as const)('recovers %s rows when WebGL cannot signal the readback fence', codec => {
  const scene = new THREE.Scene();
  const streamer = new IndustrialCameraStreamer();
  const packets: IndustrialFramePacket[] = [];
  const flips: number[] = [];
  const gl = {
    PIXEL_PACK_BUFFER: 1, STREAM_READ: 2, SYNC_GPU_COMMANDS_COMPLETE: 3,
    createBuffer: () => ({}), bindBuffer: vi.fn(), bufferData: vi.fn(), deleteBuffer: vi.fn(),
    fenceSync: vi.fn(() => null), clientWaitSync: vi.fn(), deleteSync: vi.fn(), readPixels: vi.fn(),
    getBufferSubData: vi.fn(), flush: vi.fn(),
  };
  const read = vi.fn((_rt: THREE.RenderTarget, _x: number, _y: number, w: number, h: number, dst: Uint8Array) => {
    for (let y = 0; y < h; y++) dst.fill(y, y * w * 4, (y + 1) * w * 4);
  });
  const renderer = {
    getContext: () => gl, getRenderTarget: () => null, setRenderTarget: vi.fn(),
    render(pass: THREE.Scene) {
      if (pass === scene) return;
      const quad = pass.children[0] as THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
      flips.push(quad.material.uniforms.uFlipY.value);
    },
    readRenderTargetPixels: read,
    toneMapping: THREE.ACESFilmicToneMapping, toneMappingExposure: 1,
  } as unknown as THREE.WebGLRenderer;
  const width = 68;
  const height = 64;
  const pitch = codec === 'rgba' ? width * 4 : width;
  streamer.configure({ enabled: true, codec, width, height, exposureEv: -3, targetFps: 60, jpegQuality: 0.88 });
  streamer.subscribe(packet => packets.push(packet));
  try {
    const pose = createSampleFrame().mainCamera;
    streamer.captureIfDue(scene, pose, DEFAULT_RENDER_QUALITY.aimbotImaging, renderer, 100);
    expect(gl.fenceSync).toHaveBeenCalledOnce();
    expect(gl.flush).not.toHaveBeenCalled();
    expect(flips).toEqual([1, 0]);
    expect(read).toHaveBeenCalledOnce();
    expect(read.mock.calls[0][3]).toBe(pitch / 4);
    expect(packets).toHaveLength(1);
    const [packet] = packets;
    expect(packet.codec).toBe(codec);
    expect(packet.payload).toHaveLength(pitch * height);
    expect(packet.payload[0]).toBe(height - 1);
    expect(packet.payload[pitch]).toBe(height - 2);
    expect(packet.payload.at(-1)).toBe(0);
  } finally {
    streamer.dispose();
  }
  expect(gl.deleteBuffer).toHaveBeenCalledTimes(2);
});

import * as THREE from 'three';
import { afterEach, expect, it, vi } from 'vitest';
import type { IndustrialCameraConfig, IndustrialFramePacket } from '@/contracts';
import { CameraTargets } from '../CameraTargets';
import { IndustrialFrameEncoder } from '../IndustrialFrameEncoder';

const capture = { nowMs: 67.5, timestampNs: 67_500_000n };

function fixture(codec: IndustrialCameraConfig['codec']) {
  const config: IndustrialCameraConfig = {
    enabled: true, width: 4, height: 2, codec, exposureEv: -3, jpegQuality: 0.88, targetFps: 30,
  };
  const packets: IndustrialFramePacket[] = [];
  const encoder = new IndustrialFrameEncoder(() => config, packet => packets.push(packet));
  const targets = new CameraTargets(THREE.RenderTarget, config.width, config.height, 4);
  return {
    config, packets, encoder, targets,
    dispose() { encoder.dispose(); targets.dispose(); },
  };
}

afterEach(() => vi.unstubAllGlobals());

it('uses one sequence across raw formats and only lends the backing buffer on explicit request', () => {
  const { config, packets, encoder, targets, dispose } = fixture('rgba');
  try {
    targets.rgba.fill(24);
    encoder.emitRgba(targets, capture);
    config.reusePayloadBuffer = true;
    targets.rgba.fill(56);
    encoder.emitRgba(targets, capture);
    config.codec = 'bayer_rg8';
    encoder.emitRgba(targets, capture);
    config.reusePayloadBuffer = false;
    encoder.emitBayer(targets, capture);
    targets.bayer.fill(19);

    expect(packets.map(p => [p.seq, p.codec, p.payload.length, p.payload[0]])).toEqual([
      [1, 'rgba', 32, 24], [2, 'rgba', 32, 56], [3, 'bayer_rg8', 8, 19], [4, 'bayer_rg8', 8, 56],
    ]);
    expect(packets[1].payload.buffer).toBe(targets.rgba.buffer);
    expect(packets[2].payload.buffer).toBe(targets.bayer.buffer);
    expect(packets.every(packet => packet.timestampNs === capture.timestampNs)).toBe(true);
  } finally {
    dispose();
  }
});

it('does not release the new MJPEG encode when the retired canvas completes', async () => {
  const jobs: Array<(blob: Blob) => void> = [];
  const convert = vi.fn(() => new Promise<Blob>(resolve => jobs.push(resolve)));
  vi.stubGlobal('OffscreenCanvas', class {
    getContext() { return null; }
    convertToBlob = convert;
  });
  vi.stubGlobal('VideoEncoder', undefined);
  const { encoder, packets, targets, dispose } = fixture('h264');
  try {
    // Missing WebCodecs falls back to JPEG with the configured quality.
    encoder.createCanvas(4, 2);
    encoder.emitRgba(targets, capture);
    expect(convert).toHaveBeenCalledWith({ type: 'image/jpeg', quality: 0.88 });
    expect(encoder.busy).toBe(true);
    encoder.releaseCanvas();
    expect(encoder.busy).toBe(false);
    encoder.createCanvas(4, 2);
    encoder.emitRgba(targets, capture);
    jobs[0](new Blob([new Uint8Array([1])]));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(packets).toHaveLength(0);
    expect(encoder.busy).toBe(true);
    jobs[1](new Blob([new Uint8Array([2, 3])]));
    await vi.waitFor(() => expect(encoder.busy).toBe(false));
    expect(packets).toEqual([{
      seq: 1, codec: 'mjpeg', timestampNs: capture.timestampNs, width: 4, height: 2,
      payload: new Uint8Array([2, 3]),
    }]);
  } finally {
    dispose();
  }
});

it('reconfigures Annex-B on cadence changes, requests keyframes and preserves microsecond timestamps', () => {
  const configure = vi.fn();
  const encode = vi.fn();
  const closeFrame = vi.fn();
  const closeEncoder = vi.fn();
  vi.stubGlobal('OffscreenCanvas', class { getContext() { return null; } });
  vi.stubGlobal('VideoFrame', class {
    close = closeFrame;
    constructor(_canvas: unknown, readonly init: { timestamp: number }) {}
  });
  vi.stubGlobal('VideoEncoder', class {
    state = 'configured';
    configure = configure;
    close = closeEncoder;
    constructor(private readonly handlers: VideoEncoderInit) {}
    encode(frame: { init: { timestamp: number } }, options: VideoEncoderEncodeOptions) {
      encode(frame.init.timestamp, options.keyFrame);
      this.handlers.output({
        type: 'key', timestamp: frame.init.timestamp, duration: null, byteLength: 2,
        copyTo(output: AllowSharedBufferSource) {
          if (output instanceof Uint8Array) output.set([5, 6]);
        },
      });
    }
  });
  const { config, encoder, packets, targets, dispose } = fixture('h264');
  try {
    encoder.createCanvas(4, 2);
    encoder.emitRgba(targets, capture);
    encoder.emitRgba(targets, capture);
    config.targetFps = 60;
    encoder.emitRgba(targets, capture);

    expect(configure).toHaveBeenCalledTimes(2);
    expect(configure).toHaveBeenLastCalledWith(expect.objectContaining({
      codec: 'avc1.42001f', framerate: 60, latencyMode: 'realtime', avc: { format: 'annexb' },
    }));
    expect(encode.mock.calls).toEqual([[67_500, true], [67_500, false], [67_500, true]]);
    expect(closeFrame).toHaveBeenCalledTimes(3);
    expect(closeEncoder).toHaveBeenCalledOnce();
    expect(packets[2]).toEqual({
      seq: 3, codec: 'h264', timestampNs: capture.timestampNs, width: 4, height: 2,
      payload: new Uint8Array([5, 6]),
    });
    expect(encoder.busy).toBe(false);
  } finally {
    dispose();
  }
  expect(closeEncoder).toHaveBeenCalledTimes(2);
});

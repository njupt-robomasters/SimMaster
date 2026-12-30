import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RENDER_QUALITY } from '@/contracts';
import { RenderShmBackend } from '../RenderShmBackend';
import { canvasFixture, RenderPeer } from './nativeRenderFixture';
import { createSampleFrame } from './renderFrameFixture';

const avc = 'avc1.640034';
const surface = { format: 'annex-b', codec: avc, encoder: 'hardware' };

async function setup() {
  let callbacks!: VideoDecoderInit;
  const close = vi.fn();
  const configure = vi.fn();
  const decode = vi.fn();
  vi.stubGlobal('EncodedVideoChunk', class {
    constructor(init: EncodedVideoChunkInit) { Object.assign(this, init); }
  });
  vi.stubGlobal('VideoDecoder', class {
    static async isConfigSupported(config: VideoDecoderConfig) { return { supported: config.codec === avc }; }
    constructor(init: VideoDecoderInit) { callbacks = init; }
    configure = configure;
    decode = decode;
    close = close;
  });
  const peer = new RenderPeer();
  const { canvas, ctx } = canvasFixture(97, 65);
  const backend = new RenderShmBackend(() => peer.host);
  const frame = createSampleFrame();
  await backend.init(canvas, DEFAULT_RENDER_QUALITY);
  const render = () => backend.render(frame);
  render();
  expect(peer.init).toMatchObject({ width: 96, height: 64, codecs: [avc] });
  peer.ready({}, surface);
  expect(configure).toHaveBeenCalledWith(expect.objectContaining({
    codec: avc, hardwareAcceleration: 'prefer-hardware', optimizeForLatency: true,
  }));
  const packet = (seq: number, generation = 1) => {
    const data = new ArrayBuffer(36);
    new Uint32Array(data).set([0x534d5643, 2, generation, Number(seq === 1), seq, peer.init.switchEpoch, seq, 4]);
    peer.onmessage!({ data });
  };
  const output = (timestamp: number) => {
    const image = { timestamp, displayWidth: 96, displayHeight: 64, close: vi.fn() } as unknown as VideoFrame;
    callbacks.output(image);
    return image;
  };
  return { backend, ctx, render, packet, output, peer, close, decode, callbacks };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('WebCodecs presentation', () => {
  it('only acknowledges decoded images and releases stale or superseded surfaces', async () => {
    const { backend, ctx, render, packet, output, peer, close, decode } = await setup();
    packet(1, 5);
    expect(decode).not.toHaveBeenCalled();
    packet(1);
    render();
    expect(peer.scenes).toHaveLength(1);
    expect(backend.hasPresentedFrame()).toBe(false);
    const first = output(1);
    render();
    expect(ctx.drawImage).toHaveBeenCalledWith(first, 0, 0, 96, 64);
    expect(backend.hasPresentedFrame()).toBe(true);
    render();
    packet(2);
    packet(3);
    const older = output(2);
    const newer = output(3);
    expect(older.close).toHaveBeenCalledOnce();
    render();
    expect(ctx.drawImage).toHaveBeenLastCalledWith(newer, 0, 0, 96, 64);
    expect(first.close).toHaveBeenCalledOnce();
    backend.dispose();
    expect(newer.close).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(output(4).close).toHaveBeenCalledOnce();
  });

  it.each(['encoder', 'decoder', 'stall'])('recovers in the same session from %s failure before first display', async mode => {
    vi.useFakeTimers();
    const { backend, render, peer, close, packet, callbacks } = await setup();
    packet(1);
    if (mode === 'encoder') peer.notify('render.videoFallback', { surfaceSeq: 1 });
    if (mode === 'decoder') callbacks.error(new DOMException('Unsupported'));
    if (mode === 'stall') vi.advanceTimersByTime(1600);
    expect(close).toHaveBeenCalledOnce();
    expect(peer.commands('transport.select')[0]).toEqual({ width: 96, height: 64, transport: 'ws', surfaceSeq: 2 });
    peer.surface();
    render();
    peer.surface();
    peer.image(2, peer.init.switchEpoch, { width: 97, height: 65 });
    render();
    expect(backend.hasPresentedFrame()).toBe(true);
    expect(peer.host.launch).toHaveBeenCalledOnce();
    backend.dispose();
  });
});

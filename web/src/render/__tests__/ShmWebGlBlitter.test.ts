import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_RENDER_QUALITY } from '@/contracts';
import { RenderShmBackend } from '../RenderShmBackend';
import { RenderPeer } from './nativeRenderFixture';
import { createSampleFrame } from './renderFrameFixture';

function createSurface(direct = true) {
  const gl = {
    createShader: () => ({}), shaderSource: vi.fn(), compileShader: vi.fn(), getShaderParameter: () => true,
    createProgram: () => ({}), attachShader: vi.fn(), linkProgram: vi.fn(), deleteShader: vi.fn(),
    getProgramParameter: () => true, createVertexArray: () => ({}), createTexture: () => ({}),
    bindTexture: vi.fn(), texParameteri: vi.fn(), pixelStorei: vi.fn(), getUniformLocation: () => ({}),
    activeTexture: vi.fn(), viewport: vi.fn(), useProgram: vi.fn(), bindVertexArray: vi.fn(),
    texImage2D: vi.fn(), texSubImage2D: vi.fn(), drawArrays: vi.fn(), uniform1f: vi.fn(),
    deleteTexture: vi.fn(), deleteProgram: vi.fn(), deleteVertexArray: vi.fn(),
    isContextLost: vi.fn(() => false),
  };
  const events = new EventTarget();
  const canvas = Object.assign(events, {
    width: 640, height: 320, getContext: () => gl,
  }) as unknown as HTMLCanvasElement;
  const poll = vi.fn();
  const open = vi.fn(() => ({ ok: true }));
  const close = vi.fn();
  const peer = new RenderPeer(direct ? {
    hasDirectRenderShm: true, openDirectRenderShm: open, closeDirectRenderShm: close, pollRenderFrame: poll,
  } : undefined);
  const backend = new RenderShmBackend(() => peer.host);
  const drawImage = vi.fn();
  const frozen = { getContext: () => ({ drawImage }) } as unknown as HTMLCanvasElement;
  const frame = createSampleFrame();
  const render = () => backend.render(frame);
  const init = async () => {
    await backend.init(canvas, DEFAULT_RENDER_QUALITY);
    render();
    peer.ready();
  };
  const publish = (seq: number, width = 640, height = 320, format = 'bgra8') => {
    const stamp = (BigInt(peer.init.switchEpoch) << 32n) | BigInt(seq);
    poll.mockReturnValueOnce({ width, height, textureUploaded: true, format, timestampNs: String(stamp) });
  };
  return { gl, canvas, backend, frame, init, render, drawImage, frozen, peer, poll, open, close, publish };
}

afterEach(() => { vi.unstubAllGlobals(); });

it('draws a verified upload once, retains its texture through resize and freezes without re-uploading', async () => {
  const { gl, canvas, backend, init, render, drawImage, frozen, peer, poll, publish, close } = createSurface();
  await init();
  const name = 'simmaster_fb_0000000000000001';
  publish(1);
  render();
  expect(poll).toHaveBeenCalledWith(name, {
    switchEpoch: peer.init.switchEpoch, minCameraSeq: 1, maxCameraSeq: 1,
    replayIfNoNew: false, textureWidth: 0, textureHeight: 0,
  }, canvas);
  expect(gl.uniform1f).toHaveBeenLastCalledWith(expect.anything(), 1);
  render();
  expect(gl.drawArrays).toHaveBeenCalledTimes(1);
  backend.resize(800, 300, 1);
  render();
  expect(close).toHaveBeenCalledExactlyOnceWith(name);
  peer.surface();
  publish(4, 800, 300, 'rgba8');
  render();
  expect(poll).toHaveBeenLastCalledWith('simmaster_fb_0000000000000002',
    expect.objectContaining({ replayIfNoNew: false, textureWidth: 640, textureHeight: 320 }), canvas);
  expect(gl.uniform1f).toHaveBeenLastCalledWith(expect.anything(), 0);
  expect(backend.drawLastFrameToCanvas(frozen)).toBe(true);
  expect(drawImage).toHaveBeenCalledWith(canvas, 0, 0, 800, 300);
  expect(gl.drawArrays).toHaveBeenCalledTimes(3);
  expect(gl.texImage2D).not.toHaveBeenCalled();
  expect(gl.texSubImage2D).not.toHaveBeenCalled();
  backend.dispose();
  expect(close).toHaveBeenCalledTimes(2);
});

it('can freeze the last confirmed texture after the WS closes without reporting a healthy stream', async () => {
  const { backend, init, peer, render, frozen, drawImage, gl } = createSurface(false);
  await init();
  expect(backend.drawLastFrameToCanvas(frozen)).toBe(false);
  peer.image();
  render();
  peer.onclose!();
  expect(backend.hasPresentedFrame()).toBe(false);
  expect(backend.drawLastFrameToCanvas(frozen)).toBe(true);
  expect(drawImage).toHaveBeenCalledOnce();
  expect(gl.texImage2D).toHaveBeenCalledOnce();
  backend.dispose();
  expect(backend.drawLastFrameToCanvas(frozen)).toBe(false);
});

it('blocks reads while lost, then recreates all resources before replaying the direct frame', async () => {
  const { gl, canvas, backend, init, render, frozen, poll, publish } = createSurface();
  await init();
  publish(1);
  render();
  const oldTexture = gl.bindTexture.mock.calls[0][1];
  gl.isContextLost.mockReturnValue(true);
  render();
  const loss = new Event('webglcontextlost', { cancelable: true });
  canvas.dispatchEvent(loss);
  expect(loss.defaultPrevented).toBe(true);
  render();
  expect(backend.hasPresentedFrame()).toBe(false);
  expect(backend.isPresentationLost()).toBe(true);
  expect(backend.drawLastFrameToCanvas(frozen)).toBe(false);
  expect(poll).toHaveBeenCalledOnce();
  gl.isContextLost.mockReturnValue(false);
  canvas.dispatchEvent(new Event('webglcontextrestored'));
  expect(backend.isPresentationLost()).toBe(true);
  publish(1);
  render();
  expect(poll).toHaveBeenLastCalledWith(expect.any(String),
    expect.objectContaining({ replayIfNoNew: true, textureWidth: 0, textureHeight: 0 }), canvas);
  expect(gl.bindTexture.mock.lastCall![1]).not.toBe(oldTexture);
  expect(gl.linkProgram).toHaveBeenCalledTimes(2);
  expect(gl.drawArrays).toHaveBeenCalledTimes(2);
  expect(backend.hasPresentedFrame()).toBe(true);
  expect(backend.isPresentationLost()).toBe(false);
  backend.dispose();
  expect(gl.deleteTexture).toHaveBeenCalledOnce();
  expect(gl.deleteVertexArray).toHaveBeenCalledOnce();
  expect(gl.deleteProgram).toHaveBeenCalledOnce();
  canvas.dispatchEvent(new Event('webglcontextrestored'));
  expect(poll).toHaveBeenCalledTimes(2);
});

it('allocates a fresh texture for a WS readback after context restoration', async () => {
  const { gl, canvas, backend, init, peer, render } = createSurface(false);
  await init();
  peer.image();
  render();
  peer.image(2);
  render();
  canvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
  peer.image(3);
  render();
  canvas.dispatchEvent(new Event('webglcontextrestored'));
  render();
  expect(gl.texImage2D).toHaveBeenCalledTimes(2);
  expect(gl.texSubImage2D).toHaveBeenCalledOnce();
  backend.dispose();
});

it('distinguishes an in-flight camera change from a lost presentation context', async () => {
  const { backend, frame, init, render, publish, frozen } = createSurface();
  await init();
  publish(1);
  render();
  expect(backend.hasPresentedFrame()).toBe(true);
  frame.viewedRobotId = 103;
  publish(2);
  render();
  expect(backend.hasPresentedFrame()).toBe(false);
  expect(backend.isPresentationLost()).toBe(false);
  expect(backend.drawLastFrameToCanvas(frozen)).toBe(false);
  publish(3);
  render();
  expect(backend.hasPresentedFrame()).toBe(true);
  backend.dispose();
});

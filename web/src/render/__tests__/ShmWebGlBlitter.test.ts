import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_RENDER_QUALITY, type RenderFrameState } from '@/contracts';
import { RenderShmBackend, type SimMasterDesktopBridge } from '../RenderShmBackend';

function createSurface() {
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
  const backend = new RenderShmBackend({
    engineClient: { isConnected: () => false, sendRequest: vi.fn(), onStatePush: () => () => {} },
  });
  const drawImage = vi.fn();
  const frozen = { getContext: () => ({ drawImage }) } as unknown as HTMLCanvasElement;
  const render = () => backend.render({ arenaId: 'rmuc2027_7v7', venueId: 'default_studio' } as RenderFrameState);
  const init = async (bridge: SimMasterDesktopBridge) => {
    vi.stubGlobal('window', { simmasterDesktop: bridge });
    await backend.init(canvas, DEFAULT_RENDER_QUALITY);
  };
  return { gl, canvas, backend, init, render, drawImage, frozen };
}

afterEach(() => { vi.unstubAllGlobals(); });

it('draws uploaded frames once, retains the texture through resize and freezes without uploading again', async () => {
  const { gl, canvas, backend, init, render, drawImage, frozen } = createSurface();
  const poll = vi.fn()
    .mockReturnValueOnce({ width: 4, height: 2, textureUploaded: true, format: 'bgra8' })
    .mockReturnValueOnce(null)
    .mockReturnValueOnce({ width: 8, height: 3, textureUploaded: true, format: 'rgba8' });
  await init({ isDirectRenderShmOpen: () => true, pollRenderFrame: poll });
  expect(poll).toHaveBeenCalledWith({ replayIfNoNew: true, textureWidth: 0, textureHeight: 0 }, canvas);
  expect(gl.uniform1f).toHaveBeenLastCalledWith(expect.anything(), 1);
  render();
  expect(gl.drawArrays).toHaveBeenCalledTimes(1);
  backend.resize(800, 300, 1);
  render();
  expect(poll).toHaveBeenLastCalledWith({ replayIfNoNew: false, textureWidth: 4, textureHeight: 2 }, canvas);
  expect(gl.uniform1f).toHaveBeenLastCalledWith(expect.anything(), 0);
  expect(backend.drawLastFrameToCanvas(frozen)).toBe(true);
  expect(drawImage).toHaveBeenCalledWith(canvas, 0, 0, 800, 300);
  expect(gl.drawArrays).toHaveBeenCalledTimes(3);
  expect(gl.texImage2D).not.toHaveBeenCalled();
  expect(gl.texSubImage2D).not.toHaveBeenCalled();
  expect(backend.getReceivedFrameCount()).toBe(2);
  backend.dispose();
});

it('blocks reads while lost, then recreates all resources before replaying the direct frame', async () => {
  const { gl, canvas, backend, init, render, frozen } = createSurface();
  const poll = vi.fn().mockReturnValue({ width: 4, height: 2, textureUploaded: true, format: 'bgra8' });
  const ack = vi.fn();
  await init({ pollRenderFrame: poll, ackRenderFrame: ack });
  const oldTexture = gl.bindTexture.mock.calls[0][1];
  gl.isContextLost.mockReturnValue(true);
  render(); // Loss can precede the event.
  const loss = new Event('webglcontextlost', { cancelable: true });
  canvas.dispatchEvent(loss);
  expect(loss.defaultPrevented).toBe(true);
  render();
  expect(backend.drawLastFrameToCanvas(frozen)).toBe(false);
  backend.pushFrame({ width: 4, height: 2, pixels: new Uint8Array(32) });
  expect(ack).toHaveBeenCalledOnce();
  expect(poll).toHaveBeenCalledOnce();
  expect(backend.getReceivedFrameCount()).toBe(1);

  gl.isContextLost.mockReturnValue(false);
  canvas.dispatchEvent(new Event('webglcontextrestored'));
  expect(poll).toHaveBeenLastCalledWith({ replayIfNoNew: true, textureWidth: 0, textureHeight: 0 }, canvas);
  expect(gl.bindTexture.mock.lastCall![1]).not.toBe(oldTexture);
  expect(gl.linkProgram).toHaveBeenCalledTimes(2);
  expect(gl.drawArrays).toHaveBeenCalledTimes(2);
  backend.dispose();
  expect(gl.deleteTexture).toHaveBeenCalledOnce();
  expect(gl.deleteVertexArray).toHaveBeenCalledOnce();
  expect(gl.deleteProgram).toHaveBeenCalledOnce();
  canvas.dispatchEvent(new Event('webglcontextrestored'));
  expect(poll).toHaveBeenCalledTimes(2);
});

it('asks the IPC producer to replay after restoration and allocates a fresh texture', async () => {
  const { gl, canvas, backend, init } = createSurface();
  const replay = vi.fn();
  const ack = vi.fn();
  await init({ onRenderFrame: vi.fn(), requestRenderFrameReplay: replay, ackRenderFrame: ack });
  const frame = { width: 4, height: 2, pixels: new Uint8Array(32) };
  backend.pushFrame(frame);
  backend.pushFrame(frame);
  canvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true }));
  backend.pushFrame(frame);
  canvas.dispatchEvent(new Event('webglcontextrestored'));
  expect(replay).toHaveBeenCalledTimes(2);
  backend.pushFrame(frame);
  expect(ack).toHaveBeenCalledTimes(4);
  expect(gl.texImage2D).toHaveBeenCalledTimes(2);
  expect(gl.texSubImage2D).toHaveBeenCalledOnce();
  backend.dispose();
});

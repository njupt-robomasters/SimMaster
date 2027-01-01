// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ViewportSurfaces } from '../ViewportSurfaces';

const frames: FrameRequestCallback[] = [];
function paint() {
  for (const callback of frames.splice(0)) callback(0);
}

function fixture() {
  const host = document.createElement('div');
  const freeze = document.createElement('canvas');
  document.body.append(host, freeze);
  const visible = vi.fn((show: boolean) => { freeze.style.opacity = show ? '1' : '0'; });
  const copy = vi.fn(() => true);
  const layers = new ViewportSurfaces(host, freeze, visible, copy);
  const front = layers.create('three-webgpu');
  layers.reveal(front);
  layers.markReady(true);
  const candidate = layers.create('three-webgl2');
  return { host, freeze, visible, copy, layers, front, candidate };
}

beforeEach(() => {
  vi.stubGlobal('navigator', { deviceMemory: 4 });
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => frames.push(cb));
});
afterEach(() => {
  frames.length = 0;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it('prefers the latest image on failure and uses the independent backup on device loss', () => {
  const { layers, front, copy, freeze } = fixture();
  const drawImage = vi.fn();
  const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext')
    .mockReturnValue({ drawImage } as never);
  try {
    layers.remember(front);
    expect(copy).not.toHaveBeenCalled();
    layers.markReady(false);
    expect(copy).toHaveBeenCalledExactlyOnceWith(freeze);
    expect(freeze.style.opacity).toBe('1');
    expect(drawImage).toHaveBeenCalledOnce();
    layers.markReady(true);
    copy.mockReturnValueOnce(false);
    layers.markReady(false);
    expect(freeze.style.opacity).toBe('1');
    expect(drawImage).toHaveBeenCalledTimes(2);
    expect(drawImage.mock.lastCall![0]).not.toBe(front);
  } finally {
    context.mockRestore();
  }
});

it('retains the live layer if copying or presenting a constrained-device freeze fails', async () => {
  const { layers, copy, front, candidate, freeze } = fixture();
  const cancel = new AbortController();
  copy.mockReturnValueOnce(false);
  expect(await layers.freeze(cancel.signal)).toBe(false);
  expect(freeze.style.opacity).toBe('0');
  const pending = layers.freeze(cancel.signal);
  expect(front.dataset.arenaVisualReady).toBe('true');
  expect(candidate.hasAttribute('data-arena-visual-ready')).toBe(false);
  paint();
  freeze.remove();
  paint();
  expect(await pending).toBe(false);
  expect(front.isConnected).toBe(true);
  expect(front.style.visibility).toBe('visible');
});

it('preserves the last confirmed image across interrupted map and backend loads', async () => {
  const { layers, freeze, copy } = fixture();
  layers.markReady(false);
  layers.syncArenaReady(false);
  layers.markReady(false);
  expect(copy).toHaveBeenCalledOnce();
  const abort = new AbortController();
  const pending = layers.freeze(abort.signal);
  abort.abort();
  paint(); paint();
  expect(await pending).toBe(false);
  expect(copy).toHaveBeenCalledOnce();
  expect(freeze.style.opacity).toBe('1');
  layers.markReady(true);
  expect(freeze.style.opacity).toBe('0');
  layers.markReady(false);
  expect(copy).toHaveBeenCalledTimes(2);
});

it('does not let stale requests hide a replacement freeze or claim readiness before reveal', async () => {
  const { layers, front, candidate, freeze, host } = fixture();
  const previous = new AbortController();
  const first = layers.freeze(previous.signal);
  previous.abort();
  const second = layers.freeze(new AbortController().signal);
  paint(); paint();
  expect(await first).toBe(false);
  expect(await second).toBe(true);
  layers.markReady(false);
  layers.discard(front);
  expect(freeze.style.opacity).toBe('1');
  expect(candidate.dataset.arenaVisualReady).toBe('false');
  expect(candidate.style.visibility).toBe('hidden');
  layers.reveal(candidate);
  layers.markReady(true);
  expect(host.querySelectorAll('canvas')).toHaveLength(1);
  expect(candidate.dataset.arenaVisualReady).toBe('true');
  expect(freeze.style.opacity).toBe('0');
});

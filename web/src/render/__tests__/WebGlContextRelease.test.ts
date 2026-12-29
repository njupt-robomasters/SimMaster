// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cancelWebGlRelease, releaseWebGlContext } from '../WebGlContextRelease';

const frames = new Map<number, FrameRequestCallback>();
function paint() {
  const current = [...frames.values()];
  frames.clear();
  current.forEach(callback => callback(0));
}

beforeEach(() => {
  vi.useFakeTimers();
  let id = 0;
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation(callback => {
    frames.set(++id, callback);
    return id;
  });
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(key => { frames.delete(key); });
});

afterEach(() => {
  frames.clear();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('keeps the retired WebGL image alive for the compositor, then releases it once', () => {
  const release = vi.fn();
  releaseWebGlContext(document.createElement('canvas'), release);
  expect(release).not.toHaveBeenCalled();
  paint();
  expect(release).not.toHaveBeenCalled();
  paint();
  expect(release).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
  window.dispatchEvent(new Event('pagehide'));
  expect(release).toHaveBeenCalledOnce();
});

it('leaves a reattached canvas and a new detached owner intact', () => {
  const canvas = document.createElement('canvas');
  const original = vi.fn();
  releaseWebGlContext(canvas, original);
  paint();
  document.body.append(canvas);
  paint();
  expect(original).not.toHaveBeenCalled();

  canvas.remove();
  releaseWebGlContext(canvas, original);
  paint();
  cancelWebGlRelease(canvas);
  expect(frames.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  const next = vi.fn();
  releaseWebGlContext(canvas, next);
  paint();
  paint();
  expect(original).not.toHaveBeenCalled();
  expect(next).toHaveBeenCalledOnce();
});

it('closes connected and already hidden surfaces synchronously', () => {
  const canvas = document.createElement('canvas');
  document.body.append(canvas);
  const release = vi.fn();
  releaseWebGlContext(canvas, release);
  expect(release).toHaveBeenCalledOnce();
  canvas.remove();
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  releaseWebGlContext(canvas, release);
  expect(release).toHaveBeenCalledTimes(2);
  expect(frames.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['visibilitychange', 'pagehide', 'stalled frames'])('finishes once on %s without another paint', event => {
  const release = vi.fn();
  releaseWebGlContext(document.createElement('canvas'), release);
  paint();
  expect(release).not.toHaveBeenCalled();
  if (event === 'visibilitychange') document.dispatchEvent(new Event(event));
  else if (event === 'pagehide') window.dispatchEvent(new Event(event));
  else vi.advanceTimersByTime(1000);
  expect(frames.size).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  expect(release).toHaveBeenCalledOnce();
  paint();
  expect(release).toHaveBeenCalledOnce();
});

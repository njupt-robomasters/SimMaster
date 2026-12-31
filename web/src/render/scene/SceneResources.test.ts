import { afterEach, expect, it, vi } from 'vitest';
import { SceneCache, SceneDisposals } from './SceneResources';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('refreshes recency only on a completed switch and releases each displaced entry exactly once', () => {
  const release = vi.fn();
  const cache = new SceneCache<{ id: string }>(release);
  const a = { id: 'a' };
  const b = { id: 'b' };
  const c = { id: 'c' };
  const next = { id: 'c2' };
  cache.set('a', a);
  cache.set('b', b);
  expect(cache.touch('a')).toBe(a);
  expect(cache.peek('b')).toBe(b);
  cache.set('c', c);
  cache.set('c', c);
  expect(release.mock.calls).toEqual([[b]]);
  cache.set('c', next);
  cache.clear();
  expect(release.mock.calls).toEqual([[b], [c], [a], [next]]);
});

it('limits the background timeout to its own uncommitted resources', () => {
  vi.useFakeTimers();
  vi.stubGlobal('requestAnimationFrame', undefined);
  const queue = new SceneDisposals(true);
  const first = { dispose: vi.fn() };
  const second = { dispose: vi.fn() };
  queue.retire([first]);
  vi.advanceTimersByTime(499);
  queue.retire([second]);
  expect(first.dispose).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(first.dispose).toHaveBeenCalledOnce();
  expect(second.dispose).not.toHaveBeenCalled();

  queue.notifyFrameRendered();
  vi.advanceTimersByTime(33);
  expect(second.dispose).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(second.dispose).toHaveBeenCalledOnce();
  vi.runAllTimers();
  queue.dispose();
  expect(first.dispose).toHaveBeenCalledOnce();
  expect(second.dispose).toHaveBeenCalledOnce();
});

it('flushes both committed and waiting WebGPU batches when torn down between frames', () => {
  vi.useFakeTimers();
  const frames: FrameRequestCallback[] = [];
  const cancel = vi.fn();
  vi.stubGlobal('requestAnimationFrame', (fn: FrameRequestCallback) => frames.push(fn));
  vi.stubGlobal('cancelAnimationFrame', cancel);

  const queue = new SceneDisposals(true);
  const committed = { dispose: vi.fn() };
  const waiting = { dispose: vi.fn() };
  const late = { dispose: vi.fn() };
  queue.retire([committed]);
  queue.notifyFrameRendered();
  frames[0](0);
  queue.retire([waiting]);
  expect(committed.dispose).not.toHaveBeenCalled();
  queue.dispose();
  expect(cancel).toHaveBeenCalledWith(2);
  expect(vi.getTimerCount()).toBe(0);
  frames[1](16);
  queue.retire([late]);
  queue.dispose();
  for (const item of [committed, waiting, late]) expect(item.dispose).toHaveBeenCalledOnce();
});

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_RENDER_QUALITY, type IRenderBackend, type RenderQualityConfig } from '@/contracts';
import { RenderQualityTransition } from '../runtime/RenderQualityTransition';

const high: RenderQualityConfig = { ...DEFAULT_RENDER_QUALITY, preset: 'high', msaa: true, renderScale: 1 };
const low: RenderQualityConfig = { ...high, preset: 'low', msaa: false, renderScale: 0.75 };
const ultra: RenderQualityConfig = { ...high, preset: 'ultra', renderScale: 1.25 };

function fixture() {
  const progress = vi.fn();
  const fail = vi.fn();
  const setQuality = vi.fn();
  const prepareQuality = vi.fn(async (_q: RenderQualityConfig, _signal: AbortSignal) => {});
  const transition = new RenderQualityTransition(
    { setQuality, prepareQuality } as unknown as IRenderBackend, high, progress, fail,
  );
  return { transition, setQuality, prepareQuality, progress, fail };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it('coalesces a burst, forwards ISP updates and commits the latest preset only at its draw boundary', async () => {
  const { transition, prepareQuality, setQuality, progress } = fixture();
  transition.request(low);
  await vi.advanceTimersByTimeAsync(100);
  transition.request(ultra);
  const preview = { ...ultra, previewAimbotCamera: true, shadows: false };
  const current = transition.beforeDraw(preview);
  expect(current).toMatchObject({ preset: 'high', renderScale: 1, previewAimbotCamera: true, shadows: false });
  await vi.advanceTimersByTimeAsync(149);
  expect(prepareQuality).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(prepareQuality).toHaveBeenCalledOnce();
  expect(prepareQuality.mock.calls[0][0]).toBe(ultra);
  expect(setQuality).not.toHaveBeenCalled();
  expect(transition.beforeDraw(preview)).toBe(preview);
  expect(transition.beforeDraw(preview)).toBe(preview);
  expect(setQuality).toHaveBeenCalledOnce();
  expect(setQuality).toHaveBeenCalledWith(preview);
  expect(progress.mock.lastCall).toEqual([null]);
});

it('retires obsolete work and ignores a late rejection from an aborted shader preparation', async () => {
  const { transition, prepareQuality, setQuality, fail } = fixture();
  let reject!: (error: Error) => void;
  prepareQuality.mockReturnValueOnce(new Promise<void>((_, fail) => { reject = fail; }));
  transition.request(ultra);
  await vi.advanceTimersByTimeAsync(150);
  transition.request(low);
  expect(prepareQuality.mock.calls[0][1].aborted).toBe(true);
  reject(new Error('obsolete shader'));
  await vi.advanceTimersByTimeAsync(150);
  expect(fail).not.toHaveBeenCalled();
  transition.beforeDraw(low);
  expect(setQuality).toHaveBeenCalledOnce();
  expect(setQuality).toHaveBeenCalledWith(low);
});

it('cancels an already-prepared preset on reversal and reports active failures', async () => {
  const { transition, prepareQuality, setQuality, fail } = fixture();
  transition.request(ultra);
  await vi.advanceTimersByTimeAsync(150);
  transition.request(high);
  expect(prepareQuality.mock.calls[0][1].aborted).toBe(true);
  expect(setQuality).toHaveBeenCalledWith(high);
  const failure = new Error('lost during warmup');
  prepareQuality.mockRejectedValueOnce(failure);
  transition.request(low);
  await vi.advanceTimersByTimeAsync(150);
  expect(fail).toHaveBeenCalledWith(failure);
  transition.cancel();
  expect(prepareQuality.mock.calls[1][1].aborted).toBe(true);
});

it('reuses the pipeline for scale-only changes and resizes just once on the next visible draw', async () => {
  const { transition, prepareQuality, setQuality } = fixture();
  transition.request({ ...high, renderScale: 0.75 });
  const latest = { ...high, renderScale: 1.25 };
  transition.request(latest);
  expect(setQuality).not.toHaveBeenCalled();
  expect(transition.beforeDraw(latest)).toBe(latest);
  await vi.advanceTimersByTimeAsync(200);
  expect(setQuality).toHaveBeenCalledExactlyOnceWith(latest);
  expect(prepareQuality).not.toHaveBeenCalled();
});

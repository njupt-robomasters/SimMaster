import { expect, it, vi } from 'vitest';
import { FramePresentation } from '../FramePresentation';

it('uses a nonblocking WebGL fence and never presents a lost context', () => {
  const receipt = new FramePresentation();
  const gl = {
    fenceSync: vi.fn(() => ({})), flush: vi.fn(), deleteSync: vi.fn(),
    clientWaitSync: vi.fn().mockReturnValueOnce(2).mockReturnValue(3),
    isContextLost: vi.fn(() => false), WAIT_FAILED: 1, TIMEOUT_EXPIRED: 2,
  };
  const context = gl as unknown as WebGL2RenderingContext;
  receipt.submitted(context);
  expect(receipt.presented(context)).toBe(false);
  receipt.submitted(context);
  expect(receipt.presented(context)).toBe(true);
  expect(gl.fenceSync).toHaveBeenCalledOnce();
  expect(gl.deleteSync).toHaveBeenCalledOnce();
  expect(gl.clientWaitSync).toHaveBeenCalledWith(expect.anything(), 0, 0);
  gl.isContextLost.mockReturnValue(true);
  expect(receipt.presented(context)).toBe(false);
});

it('ignores late WebGPU completion after device loss or retirement', async () => {
  const receipt = new FramePresentation();
  const lost = vi.fn();
  receipt.watch(lost);
  let submit!: () => void;
  const queue = { onSubmittedWorkDone: () => new Promise<undefined>(resolve => { submit = () => resolve(undefined); }) };
  receipt.submitted(undefined, queue);
  expect(receipt.presented()).toBe(false);
  receipt.fail(new Error('lost'));
  receipt.fail(new Error('duplicate'));
  submit();
  await Promise.resolve();
  expect(lost).toHaveBeenCalledOnce();
  expect(receipt.presented()).toBe(false);
  receipt.reset();
  receipt.submitted(undefined, queue);
  receipt.reset();
  submit();
  await Promise.resolve();
  expect(receipt.presented()).toBe(false);
  receipt.submitted(undefined, queue);
  submit();
  await Promise.resolve();
  expect(receipt.presented()).toBe(true);
});

it('ignores a retired queue failure while the next arena is waiting on its own submission', async () => {
  const receipt = new FramePresentation();
  const lost = vi.fn();
  receipt.watch(lost);
  let rejectOld!: (error: Error) => void;
  let completeNew!: () => void;
  const oldQueue = { onSubmittedWorkDone: () => new Promise<undefined>((_, reject) => { rejectOld = reject; }) };
  const newQueue = {
    onSubmittedWorkDone: vi.fn(() => new Promise<undefined>(resolve => { completeNew = () => resolve(undefined); })),
  };
  receipt.submitted(undefined, oldQueue);
  receipt.reset();
  receipt.submitted(undefined, newQueue);
  rejectOld(new Error('old pipeline retired'));
  await Promise.resolve();
  expect(lost).not.toHaveBeenCalled();
  expect(receipt.presented()).toBe(false);
  receipt.submitted(undefined, newQueue);
  expect(newQueue.onSubmittedWorkDone).toHaveBeenCalledOnce();
  completeNew();
  await Promise.resolve();
  expect(receipt.presented()).toBe(true);
});

it('releases a pending WebGL fence once and polls only its replacement', () => {
  const receipt = new FramePresentation();
  const first = {}, second = {};
  const gl = {
    fenceSync: vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second),
    flush: vi.fn(), deleteSync: vi.fn(), clientWaitSync: vi.fn(() => 3),
    WAIT_FAILED: 1, TIMEOUT_EXPIRED: 2,
  };
  const context = gl as unknown as WebGL2RenderingContext;
  receipt.submitted(context);
  receipt.reset(context);
  expect(receipt.presented(context)).toBe(false);
  expect(gl.clientWaitSync).not.toHaveBeenCalled();
  expect(gl.deleteSync).toHaveBeenCalledExactlyOnceWith(first);
  receipt.submitted(context);
  expect(receipt.presented(context)).toBe(true);
  expect(gl.clientWaitSync).toHaveBeenCalledExactlyOnceWith(second, 0, 0);
  expect(gl.deleteSync).toHaveBeenNthCalledWith(2, second);
  receipt.reset(context);
  expect(gl.deleteSync).toHaveBeenCalledTimes(2);
});

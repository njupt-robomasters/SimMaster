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

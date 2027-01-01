// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createUiTestRoot } from '@/ui/__tests__/uiTestRoot';
import { EjectedPlayerFrame } from '../EjectedPlayerFrame';

const { mount, unmount } = createUiTestRoot();
beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); });
afterEach(async () => { await unmount(); vi.unstubAllGlobals(); });

it('keeps the last eligible image as telemetry advances and the renderer changes', async () => {
  const drawLastFrameToCanvas = vi.fn(() => true);
  const source = { current: { drawLastFrameToCanvas } };
  const host = await mount(<EjectedPlayerFrame source={source} ready ejected={false} />, null);
  expect(host.querySelector('canvas')).toBeNull();
  await mount(<EjectedPlayerFrame source={source} ready ejected />, null);
  const image = host.querySelector('canvas');
  expect(image?.dataset.ejectedFrame).toBe('held');
  source.current = { drawLastFrameToCanvas: vi.fn(() => true) };
  await mount(<EjectedPlayerFrame source={source} ready={false} ejected />, null);
  expect(drawLastFrameToCanvas).toHaveBeenCalledExactlyOnceWith(image);
  expect(source.current.drawLastFrameToCanvas).not.toHaveBeenCalled();
});

it('does not expose new video when a fresh session cannot copy the last frame', async () => {
  const source = { current: { drawLastFrameToCanvas: vi.fn(() => true) } };
  await mount(<EjectedPlayerFrame key="old" source={source} ready ejected={false} />, null);
  const host = await mount(<EjectedPlayerFrame key="new" source={source} ready ejected />, null);
  expect(source.current.drawLastFrameToCanvas).not.toHaveBeenCalled();
  const canvas = host.querySelector('canvas');
  expect(canvas?.dataset.ejectedFrame).toBe('disconnected');
  expect(canvas?.width).toBe(1);
});

it('cannot pick up a later frame if ejected before first presentation', async () => {
  const source = { current: { drawLastFrameToCanvas: vi.fn(() => true) } };
  await mount(<EjectedPlayerFrame source={source} ready={false} ejected={false} />, null);
  const host = await mount(<EjectedPlayerFrame source={source} ready={false} ejected />, null);
  await mount(<EjectedPlayerFrame source={source} ready ejected />, null);
  expect(source.current.drawLastFrameToCanvas).not.toHaveBeenCalled();
  expect(host.querySelector('canvas')?.dataset.ejectedFrame).toBe('disconnected');
});

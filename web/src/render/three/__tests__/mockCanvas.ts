import { vi } from 'vitest';

export function createMockCanvas(): HTMLCanvasElement {
  return {
    width: 1280,
    height: 720,
    style: { filter: '' },
    getBoundingClientRect: () => ({ width: 1280, height: 720 }),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    getContext: () => null,
  } as unknown as HTMLCanvasElement;
}

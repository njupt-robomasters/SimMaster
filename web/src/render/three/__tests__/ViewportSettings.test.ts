// @vitest-environment jsdom
import * as THREE from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RENDER_QUALITY } from '@/contracts';
import { isLandscapeFallback, requestPhoneLandscape } from '@/app/PhoneViewport';
import type { UnifiedRenderer } from '../ThreeDevice';
import { ViewportSize } from '../ViewportSettings';

describe('ViewportSize.measure under html[data-landscape-fallback] 90° rotation', () => {
  beforeEach(() => {
    vi.stubGlobal('innerWidth', 390);
    vi.stubGlobal('innerHeight', 844);
    vi.stubGlobal('devicePixelRatio', 2);
  });

  afterEach(() => {
    requestPhoneLandscape(false);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('prefers untransformed clientWidth/clientHeight over rotated getBoundingClientRect() with zero resize thrashing', () => {
    requestPhoneLandscape(true);
    expect(isLandscapeFallback()).toBe(true);

    const canvas = document.createElement('canvas');
    Object.defineProperty(canvas, 'clientWidth', { configurable: true, value: 844 });
    Object.defineProperty(canvas, 'clientHeight', { configurable: true, value: 390 });
    // Post-transform screen rect reported by browsers when #root is rotated 90deg clockwise
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 844));

    const size = new ViewportSize();
    size.measure(canvas);
    expect(size.width).toBe(844);
    expect(size.height).toBe(390);

    const setDrawingBufferSize = vi.fn();
    const renderer = { setDrawingBufferSize, setPixelRatio: vi.fn(), setSize: vi.fn() } as unknown as UnifiedRenderer;
    const camera = new THREE.PerspectiveCamera(68, 1, 0.04, 240);

    // Initial resize commits 844x390 landscape aspect ratio
    expect(size.resize(size.width, size.height, size.dpr, DEFAULT_RENDER_QUALITY, renderer, camera)).toBe(true);
    expect(camera.aspect).toBeCloseTo(844 / 390, 5);
    expect(setDrawingBufferSize).toHaveBeenCalledExactlyOnceWith(844, 390, 2);

    // Subsequent ResizeObserver.contentRect (also 844x390) is a clean no-op with zero thrashing
    expect(size.resize(844, 390, 2, DEFAULT_RENDER_QUALITY, renderer, camera)).toBe(false);
    expect(setDrawingBufferSize).toHaveBeenCalledTimes(1);
  });

  it('un-rotates getBoundingClientRect() when clientWidth/clientHeight are unavailable (jsdom)', () => {
    requestPhoneLandscape(true);
    expect(isLandscapeFallback()).toBe(true);

    const canvas = document.createElement('canvas');
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 844));

    const size = new ViewportSize();
    size.measure(canvas);
    expect(size.width).toBe(844);
    expect(size.height).toBe(390);
  });

  it('keeps normal bounding dimensions when landscape fallback is inactive', () => {
    expect(isLandscapeFallback()).toBe(false);

    const canvas = document.createElement('canvas');
    vi.spyOn(canvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 844));

    const size = new ViewportSize();
    size.measure(canvas);
    expect(size.width).toBe(390);
    expect(size.height).toBe(844);
  });
});

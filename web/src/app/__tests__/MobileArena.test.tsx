// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '@/store';
import { createInitialDataState } from '@/store/useAppStore';
import { createUiTestRoot } from '@/ui/__tests__/uiTestRoot';
import { isLandscapeFallback, measureLogicalViewportSize } from '@/app/PhoneViewport';
import { isMobileArena, MobileRotationPrompt, useMobileArena, useMobileArenaSession } from '@/mobileArena';
import { displayRenderQuality, patchUserPreferences, readUserPreferences } from '../UserPreferencesStore';

const root = document.documentElement;
const view = createUiTestRoot();
const state = useAppStore.getState;
const pointer = Object.assign(new EventTarget(), { matches: true });
const lock = vi.fn(async (_mode: string) => {});
const unlock = vi.fn();

function resize(width: number, height: number) {
  vi.stubGlobal('innerWidth', width);
  vi.stubGlobal('innerHeight', height);
  act(() => { window.dispatchEvent(new Event('resize')); });
}

function Screen({ inArena = true }: { inArena?: boolean }) {
  const phone = useMobileArena();
  const { handheld, portrait } = useMobileArenaSession(inArena);
  return (
    <main data-phone={phone} data-playing={handheld}>
      {portrait && <MobileRotationPrompt />}
    </main>
  );
}

function gesturePrevented() {
  const zoom = new Event('gesturestart', { cancelable: true });
  document.dispatchEvent(zoom);
  return zoom.defaultPrevented;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  pointer.matches = true;
  vi.stubGlobal('matchMedia', (query: string) => query === '(pointer: coarse)' ? pointer : { matches: false });
  vi.stubGlobal('screen', { orientation: { lock, unlock } });
  vi.stubGlobal('devicePixelRatio', 2);
  resize(844, 390);
  localStorage.clear();
  state().resetStore();
});

afterEach(async () => {
  await view.unmount();
  expect(root.hasAttribute('data-mobile-arena')).toBe(false);
  expect(root.hasAttribute('data-landscape-fallback')).toBe(false);
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  for (const key of ['fullscreenEnabled', 'fullscreenElement', 'exitFullscreen']) Reflect.deleteProperty(document, key);
  Reflect.deleteProperty(root, 'requestFullscreen');
  localStorage.clear();
  state().resetStore();
});

describe('Phone viewport and browser ownership', () => {
  it('uses a coarse primary pointer and the short CSS edge in either orientation', async () => {
    const host = await view.mount(<Screen inArena={false} />);
    expect(host.querySelector('[data-phone="true"][data-playing="false"]')).not.toBeNull();
    for (const [w, h] of [[667, 375], [915, 412], [390, 844], [540, 1100]]) {
      resize(w, h);
      expect(isMobileArena()).toBe(true);
    }
    for (const [w, h] of [[768, 1024], [1100, 541], [0, 844]]) {
      resize(w, h);
      expect(isMobileArena()).toBe(false);
    }
    resize(844, 390);
    pointer.matches = false;
    act(() => { pointer.dispatchEvent(new Event('change')); });
    expect(host.querySelector('[data-phone="false"]')).not.toBeNull();
    expect(lock).not.toHaveBeenCalled();
    expect(gesturePrevented()).toBe(false);
  });

  it('owns the lock and gesture listeners only during play, including a rotation', async () => {
    const host = await view.mount(<Screen />);
    host.id = 'root';
    expect(lock).toHaveBeenCalledWith('landscape');
    expect(gesturePrevented()).toBe(true);
    resize(390, 844);
    const prompt = document.querySelector('[data-mobile-rotation]');
    expect(prompt?.parentElement).toBe(document.body);
    expect(prompt?.textContent).toContain('横屏');
    expect(host.hasAttribute('inert')).toBe(true);
    resize(844, 390);
    expect(document.querySelector('[data-mobile-rotation]')).toBeNull();
    expect(host.hasAttribute('inert')).toBe(false);
    expect(lock).toHaveBeenCalledTimes(1);
    await view.mount(<Screen inArena={false} />);
    expect(unlock).toHaveBeenCalledTimes(1);
    expect(gesturePrevented()).toBe(false);
    expect(root.hasAttribute('data-mobile-arena')).toBe(false);
  });

  it('keeps the English manual rotation hint if the orientation API is missing', async () => {
    vi.stubGlobal('screen', {});
    resize(390, 844);
    await view.mount(<Screen />, 'en-US');
    const prompt = document.querySelector('[data-mobile-rotation]');
    expect(prompt?.textContent).toContain('Rotate your phone');
    await act(async () => prompt!.querySelector('button')!.click());
    expect(root.hasAttribute('data-landscape-fallback')).toBe(true);
    resize(844, 390);
    expect(document.querySelector('[data-mobile-rotation]')).toBeNull();
  });

  it('allows manual rotation after fullscreen is denied and respects existing app locks', async () => {
    const requestFullscreen = vi.fn().mockRejectedValue(new DOMException('Fullscreen unavailable'));
    Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, value: true });
    Object.defineProperty(root, 'requestFullscreen', { configurable: true, value: requestFullscreen });
    const host = await view.mount(<Screen />);
    host.id = 'root';
    host.setAttribute('inert', '');
    resize(390, 844);
    const button = document.querySelector<HTMLButtonElement>('[data-mobile-rotation] button');
    await act(async () => button!.click());
    expect(requestFullscreen).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-mobile-rotation] button')).toBeNull();
    expect(document.querySelector('[data-mobile-rotation]')).toBeNull();
    expect(root.hasAttribute('data-landscape-fallback')).toBe(true);
    resize(844, 390);
    expect(document.querySelector('[data-mobile-rotation]')).toBeNull();
    expect(host.hasAttribute('inert')).toBe(true);
  });

  it('shares pointer detection across hooks and releases it after a tablet transition and unmount', async () => {
    const add = vi.spyOn(pointer, 'addEventListener');
    const remove = vi.spyOn(pointer, 'removeEventListener');
    try {
      const host = await view.mount(<Screen />);
      expect(add).toHaveBeenCalledTimes(1);
      resize(1024, 768);
      expect(host.querySelector('[data-playing="false"]')).not.toBeNull();
      expect(unlock).toHaveBeenCalledTimes(1);
      expect(gesturePrevented()).toBe(false);
      resize(667, 375);
      expect(host.querySelector('[data-playing="true"]')).not.toBeNull();
      expect(lock).toHaveBeenCalledTimes(2);
      await view.unmount();
      expect(remove).toHaveBeenCalledExactlyOnceWith('change', add.mock.calls[0][1]);
    } finally {
      add.mockRestore();
      remove.mockRestore();
    }
  });

  it('retries a denied lock only after the user enters fullscreen and releases that fullscreen', async () => {
    resize(390, 844);
    lock.mockRejectedValueOnce(new DOMException('Fullscreen required'));
    const enter = vi.fn(async () => {
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: root });
      document.dispatchEvent(new Event('fullscreenchange'));
    });
    const exit = vi.fn(async () => {});
    Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, value: true });
    Object.defineProperty(document, 'exitFullscreen', { configurable: true, value: exit });
    Object.defineProperty(root, 'requestFullscreen', { configurable: true, value: enter });
    await view.mount(<Screen />);
    expect(enter).not.toHaveBeenCalled();
    await act(async () => document.querySelector<HTMLButtonElement>('[data-mobile-rotation] button')!.click());
    expect(enter).toHaveBeenCalledTimes(1);
    resize(1280, 720);
    expect(isMobileArena()).toBe(true);
    expect(root.hasAttribute('data-landscape-fallback')).toBe(false);
    expect(lock).toHaveBeenCalledTimes(2);
    resize(844, 390);
    expect(exit).not.toHaveBeenCalled();
    await view.unmount();
    expect(unlock).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it('releases a late lock without closing a pre-existing fullscreen document', async () => {
    let finish!: () => void;
    const deferred = new Promise<void>(resolve => { finish = resolve; });
    const exit = vi.fn();
    Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: root });
    Object.defineProperty(document, 'exitFullscreen', { configurable: true, value: exit });
    lock.mockImplementationOnce(() => deferred);
    await view.mount(<Screen />);
    await view.unmount();
    expect(unlock).not.toHaveBeenCalled();
    finish();
    await deferred;
    expect(unlock).toHaveBeenCalledTimes(1);
    expect(exit).not.toHaveBeenCalled();
  });

  it('keeps rotated landscape fallback active in Chrome F12 portrait emulation when fullscreen succeeds without rotating viewport', async () => {
    lock.mockRejectedValue(new DOMException('screen.orientation.lock() is not available on this device', 'NotSupportedError'));
    const enter = vi.fn(async () => {
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: root });
      document.dispatchEvent(new Event('fullscreenchange'));
    });
    const exit = vi.fn(async () => {
      Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: null });
      document.dispatchEvent(new Event('fullscreenchange'));
    });
    Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, value: true });
    Object.defineProperty(document, 'exitFullscreen', { configurable: true, value: exit });
    Object.defineProperty(root, 'requestFullscreen', { configurable: true, value: enter });

    const host = await view.mount(<Screen />);
    host.id = 'root';
    resize(390, 844);
    expect(host.hasAttribute('inert')).toBe(true);
    expect(document.querySelector('[data-mobile-rotation]')).not.toBeNull();

    await act(async () => document.querySelector<HTMLButtonElement>('[data-mobile-rotation] button')!.click());

    expect(enter).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-mobile-rotation]')).toBeNull();
    expect(host.hasAttribute('inert')).toBe(false);
    expect(isLandscapeFallback()).toBe(true);
    expect(root.hasAttribute('data-landscape-fallback')).toBe(true);

    // Measure untransformed CSS layout dimensions under 90° fallback rotation
    const rotatedCanvas = document.createElement('canvas');
    Object.defineProperty(rotatedCanvas, 'clientWidth', { configurable: true, value: 844 });
    Object.defineProperty(rotatedCanvas, 'clientHeight', { configurable: true, value: 390 });
    vi.spyOn(rotatedCanvas, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 390, 844));
    expect(measureLogicalViewportSize(rotatedCanvas)).toEqual({ width: 844, height: 390 });

    // Exiting fullscreen while still in portrait emulation keeps fallback active
    await act(async () => { await exit(); });
    expect(root.hasAttribute('data-landscape-fallback')).toBe(true);

    // Native landscape rotation turns off CSS fallback rotation cleanly
    resize(844, 390);
    expect(isLandscapeFallback()).toBe(false);
    expect(root.hasAttribute('data-landscape-fallback')).toBe(false);
  });
});

describe('Phone graphics and global overlays', () => {
  it('applies a profile change exactly once and restores a separate desktop scale', () => {
    const applyRenderQuality = vi.fn();
    useAppStore.setState({ commands: { ...state().commands, applyRenderQuality } });
    patchUserPreferences({ renderQuality: { renderScale: 1.25 }, mobileRenderQuality: { renderScale: 0.5 } });
    state().openOverlay('touchEditor');
    state().setHandheld(false);
    state().setHandheld(false);
    expect(state().openOverlays.touchEditor).toBe(false);
    expect(applyRenderQuality).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ renderScale: 1.25 }));
    state().setHandheld(true);
    expect(applyRenderQuality).toHaveBeenCalledTimes(2);
    expect(applyRenderQuality).toHaveBeenLastCalledWith(expect.objectContaining({ renderScale: 0.5 }));
  });

  it('limits the initial render targets before the first frame and respects explicit overrides', () => {
    for (const [dpr, renderScale] of [[1, 1], [2, 0.75], [3, 0.5]]) {
      expect(displayRenderQuality(true, undefined, dpr)).toMatchObject({
        renderScale, preset: 'low', msaa: false, planarReflections: false, bloom: false, shadows: false,
      });
    }
    patchUserPreferences({ renderQuality: { preset: 'ultra', renderScale: 1.25 } });
    expect(createInitialDataState(true).renderQuality).toMatchObject({ preset: 'low', renderScale: 0.75 });
    state().patchRenderQuality({ preset: 'high', shadows: true });
    state().patchMainImaging({ contrast: 1.2 });
    state().setHandheld(false);
    expect(state().renderQuality).toMatchObject({ preset: 'ultra', renderScale: 1.25 });
    state().patchRenderQuality({ maxFps: 120 });
    state().setHandheld(true);
    expect(state().renderQuality).toMatchObject({ preset: 'high', maxFps: 60, shadows: true, mainImaging: { contrast: 1.2 } });
    expect(readUserPreferences().renderQuality).toMatchObject({ preset: 'ultra', maxFps: 120 });
    expect(createInitialDataState(true).renderQuality).toEqual(state().renderQuality);
  });

  it('rejects new device tools and MCU selections without changing actual engine capabilities', () => {
    state().setScreen('arena');
    state().patchCapabilities({ localEngineConnected: true, availableMcuBackends: ['qemu'] });
    const tools = ['vt13', 'oscilloscope', 'positionIndicators'] as const;
    for (const tool of tools) {
      state().openOverlay(tool);
      expect(state().openOverlays[tool]).toBe(false);
      state().toggleOverlay(tool);
      expect(state().openOverlays[tool]).toBe(false);
    }
    state().setControlSource('mcu');
    expect(state().controlSource).toBe('direct');
    expect(state().capabilities.availableMcuBackends).toEqual(['qemu']);
    state().setHandheld(false);
    state().setControlSource('mcu');
    expect(state().controlSource).toBe('mcu');
    for (const tool of tools) {
      state().openOverlay(tool);
      expect(state().openOverlays[tool]).toBe(true);
    }
    state().setHandheld(true);
    for (const tool of tools) expect(state().openOverlays[tool]).toBe(false);
    expect(state().controlSource).toBe('mcu');
    state().setPlayerSelection({ team: 'blue', robotId: 103, controlSource: 'mcu' });
    expect(state().controlSource).toBe('direct');
    expect(state().mcuRuntime.phase).toBe('idle');
    expect(state().capabilities.availableMcuBackends).toEqual(['qemu']);
  });
});

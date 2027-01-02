// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArenaViewportControllerCallbacks } from '@/app/ArenaViewportController';
import { InputAdapter } from '@/input';
import { useAppStore } from '@/store';
import { ArenaViewport } from '@/ui/ArenaViewport';

const renderer = vi.hoisted(() => ({
  callbacks: {} as ArenaViewportControllerCallbacks,
  requestArenaSwitch: vi.fn(),
  drawLastFrameToCanvas: vi.fn(() => true),
  dispose: vi.fn(),
}));

vi.mock('@/app/ArenaViewportController', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/ArenaViewportController')>();
  return {
    ...actual,
    ArenaViewportController: class {
      constructor(callbacks: ArenaViewportControllerCallbacks) {
        renderer.callbacks = callbacks;
      }
      mount(canvas: HTMLCanvasElement) {
        renderer.callbacks.layers!.reveal(canvas);
      }
      requestArenaSwitch = renderer.requestArenaSwitch;
      drawLastFrameToCanvas = renderer.drawLastFrameToCanvas;
      dispose = renderer.dispose;
      bindArmorHitFeedback() {}
      syncOrbitMenuMode() {}
      ensureSelectedRobotModel() {}
      applyRenderQuality() {}
      configureIndustrialCamera() {}
      setVideoOrientation() {}
    },
  };
});

vi.mock('@/app/SimMasterRuntime', async () => {
  const { WebLocalSession } = await import('@/sim/WebLocalSession');
  const session = new WebLocalSession({
    enableWasmWorker: false, autoRunLoop: false, initialArenaId: 'rmuc2027_7v7', initialRobotId: 3,
  });
  return { simMasterRuntime: { session, getActiveVisualReadyKey: () => null } };
});

// Exercise the real viewport, input adapter and surface swap without a GPU or HUD timers.
vi.mock('@/ui/hud', () => ({ ArenaHudRoot: () => null }));
vi.mock('@/ui/common', () => ({ ControlHintStrip: () => null }));
vi.mock('@/ui/arena/GlobalTopChromeView', () => ({ GlobalTopChromeView: () => null }));

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.clearAllMocks();
  useAppStore.getState().resetStore();
  useAppStore.setState({
    screen: 'arena', arenaId: 'rmuc2027_7v7', venueId: 'shenzhen_bay_sports_center_gymnasium',
    selectedTeam: 'red', selectedRobotId: 3,
  });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useAppStore.getState().resetStore();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function reportReady(key: string) {
  act(() => renderer.callbacks.onVisualReadyKeyChange!(key));
}

describe('ArenaViewport renderer lifecycle', () => {
  it('keeps a single input target and last frame until the requested arena is ready', async () => {
    const attach = vi.spyOn(InputAdapter.prototype, 'attach');
    const detach = vi.spyOn(InputAdapter.prototype, 'detach');
    await act(async () => root.render(<ArenaViewport />));
    const viewport = host.querySelector('[data-arena-viewport]')!;
    const canvas = viewport.querySelector('canvas')!;
    const freeze = host.querySelector('canvas[aria-hidden=true]')!;
    expect(attach).toHaveBeenCalledWith(viewport);
    expect(viewport.classList.contains('opacity-0')).toBe(true);
    expect(canvas.dataset.arenaVisualReady).toBe('false');
    expect(renderer.requestArenaSwitch).toHaveBeenCalledTimes(1);

    reportReady('rmuc2027_7v7|shenzhen_bay_sports_center_gymnasium');
    expect(viewport.classList.contains('opacity-100')).toBe(true);
    expect(canvas.dataset.arenaVisualReady).toBe('true');
    act(() => useAppStore.setState({ arenaId: 'lab_flat' }));
    expect(renderer.drawLastFrameToCanvas).toHaveBeenCalledWith(freeze);
    expect(renderer.requestArenaSwitch).toHaveBeenLastCalledWith('lab_flat', 'shenzhen_bay_sports_center_gymnasium');
    expect(canvas.dataset.arenaVisualReady).toBe('false');
    expect(freeze.classList.contains('opacity-100')).toBe(true);

    reportReady('lab_flat|none');
    expect(canvas.dataset.arenaVisualReady).toBe('false');
    expect(freeze.classList.contains('opacity-100')).toBe(true);
    reportReady('lab_flat|shenzhen_bay_sports_center_gymnasium');
    expect(canvas.dataset.arenaVisualReady).toBe('true');
    expect(freeze.classList.contains('opacity-0')).toBe(true);

    act(() => useAppStore.setState({ selectedRobotId: 4, cameraMode: 3 }));
    act(() => root.render(<ArenaViewport roomDialogOpen />));
    expect(renderer.requestArenaSwitch).toHaveBeenCalledTimes(2);
    expect(attach).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[data-arena-viewport]')).toBe(viewport);
    expect(renderer.dispose).not.toHaveBeenCalled();
    detach.mockClear();
    act(() => root.render(null));
    expect(renderer.dispose).toHaveBeenCalledTimes(1);
    expect(detach).toHaveBeenCalledTimes(1);
  });

  it('leaves menu arena selection to preload but updates the live background on venue changes', async () => {
    useAppStore.setState({ screen: 'menu' });
    await act(async () => root.render(<ArenaViewport />));
    act(() => useAppStore.setState({ arenaId: 'lab_flat' }));
    expect(renderer.requestArenaSwitch).not.toHaveBeenCalled();
    expect(renderer.drawLastFrameToCanvas).not.toHaveBeenCalled();
    act(() => useAppStore.setState({ venueId: 'none' }));
    expect(renderer.requestArenaSwitch).toHaveBeenCalledExactlyOnceWith('lab_flat', 'none');
    reportReady('lab_flat|none');
    act(() => useAppStore.setState({ screen: 'arena' }));
    expect(renderer.requestArenaSwitch).toHaveBeenCalledTimes(1);
  });
});

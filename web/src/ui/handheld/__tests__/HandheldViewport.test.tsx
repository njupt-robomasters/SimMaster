// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MatchStage, MinimapVisibilityMode } from '@/contracts';
import type { InputAdapter } from '@/input';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { useAppStore } from '@/store';
import { ArenaViewport } from '@/ui/ArenaViewport';
import { click, createUiTestRoot } from '@/ui/__tests__/uiTestRoot';
import { dispatchPointer } from '@/ui/mobile/__tests__/touchFixtures';
import { useEscapeRouting } from '@/ui/useEscapeRouting';

let input: InputAdapter;
// Keep the real HUD, session, orientation hooks, phone panels and input, without allocating a GPU.
vi.mock('@/app/SimMasterRuntime', async () => {
  const { WebLocalSession } = await import('@/sim/WebLocalSession');
  const session = new WebLocalSession({
    enableWasmWorker: false, autoRunLoop: false, initialArenaId: 'rmuc2027_7v7', initialRobotId: 3,
  });
  const multiplayer = {
    getSnapshot: () => ({ status: 'idle', allowJoin: true, publicVisible: false }),
    subscribe: () => () => {},
  };
  return { simMasterRuntime: { session, multiplayer, getActiveVisualReadyKey: () => 'rmuc2027_7v7|default_studio' } };
});

vi.mock('@/ui/viewport/useViewportRenderer', async (load) => ({
  ...await load<typeof import('@/ui/viewport/useViewportRenderer')>(),
  useViewportRenderer(_visibility: unknown, adapter: InputAdapter) {
    input = adapter;
    return {
      controllerRef: { current: null }, renderQuality: useAppStore.getState().renderQuality, isLocalController: true,
    };
  },
}));

const { mount, unmount } = createUiTestRoot();
const get = (selector: string) => document.querySelector<HTMLElement>(selector);
const open = (page: string) => click(get(`[data-handheld-open="${page}"]`));
const controls = () => get('[data-handheld-preset]');
const state = useAppStore.getState;

function resize(width: number, height: number) {
  vi.stubGlobal('innerWidth', width);
  vi.stubGlobal('innerHeight', height);
  act(() => { window.dispatchEvent(new Event('resize')); });
}

function Arena() {
  useEscapeRouting(noHandoff);
  return <ArenaViewport />;
}

const noHandoff = () => {};

function holdFire() {
  const fire = get('[data-touch-id="btn-fire"]');
  expect(fire).not.toBeNull();
  act(() => dispatchPointer(fire!, 'pointerdown', { pointerId: 9, clientX: 754, clientY: 304 }));
  expect(input.getTouchState().firePrimary).toBe(true);
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)' }));
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  resize(844, 390);
  state().resetStore();
  const snapshot = simMasterRuntime.session.getLatestMatchSnapshot();
  useAppStore.setState({
    screen: 'arena', selectedTeam: 'red', selectedRobotId: 3, arenaId: snapshot.arenaId,
    venueId: 'default_studio', cameraMode: 1, controlSource: 'direct',
    lobbyRules: { ...state().lobbyRules, allowDirectControl: true, minimapVisibility: MinimapVisibilityMode.Both },
    matchSnapshot: {
      ...snapshot, stage: MatchStage.InProgress, redGold: 500,
      robots: snapshot.robots.map(robot => ({ ...robot, isOnline: true, isAlive: true, hasParticipated: true, inSupplyZone: true })),
    },
  });
  // Preload the same chunks the viewport resolves lazily when entering the arena or a drawer.
  await Promise.all([
    import('@/ui/mobile/MobileTouchControls'), import('@/ui/arena/HandheldDrawers'),
    import('@/ui/arena/PlayerSettingsPanelView'),
  ]);
});

afterEach(async () => {
  await unmount();
  state().resetStore();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('Phone arena and input ownership', () => {
  it('clears live fire on opening the map, routes Escape once, and cancels a quote across orientation changes', async () => {
    await mount(<Arena />);
    expect(controls()).not.toBeNull();
    expect(get('[data-official-minimap-dock]')).toBeNull();
    holdFire();
    const original = input;
    await open('map');
    expect(get('[data-handheld-map]')).not.toBeNull();
    expect(controls()).toBeNull();
    expect(input).toBe(original);
    expect(input.isSuspended()).toBe(true);
    expect(input.getTouchState().firePrimary).toBe(false);
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Escape', key: 'Escape', cancelable: true })); });
    expect(get('[data-handheld-map]')).toBeNull();
    expect(state().openOverlays.settings).toBe(false);
    expect(input.isSuspended()).toBe(false);
    expect(input.getTouchState().firePrimary).toBe(false);
    await open('actions');
    await click(get('[data-handheld-action="O"]'));
    await click(get('[data-handheld-quote]'));
    expect(get('[data-handheld-confirm="supply"]')).not.toBeNull();
    resize(390, 844);
    expect(get('[data-mobile-rotation]')).not.toBeNull();
    expect(get('[data-handheld-arena], [data-handheld-drawer]')).toBeNull();
    expect(input.isSuspended()).toBe(true);
    resize(915, 412);
    expect(get('[data-mobile-rotation], [data-handheld-drawer]')).toBeNull();
    expect(input.isSuspended()).toBe(false);
    expect(controls()).not.toBeNull();
    expect(input).toBe(original);
  });

  it('keeps one active drawer, including robot to seat and system to layout editor handoffs', async () => {
    await mount(<Arena />);
    for (const panel of ['room', 'graphics', 'system', 'robot', 'score', 'referee']) {
      await open(panel);
      expect(get(`[data-handheld-drawer="${panel}"]`)).not.toBeNull();
      expect(document.querySelectorAll('[data-handheld-drawer]')).toHaveLength(1);
      expect(get('[data-handheld-arena], [data-official-minimap-dock]')).toBeNull();
      expect(controls()).toBeNull();
      expect(input.isSuspended()).toBe(true);
      await click(get('[data-handheld-close]'));
      expect(controls()).not.toBeNull();
      expect(input.isSuspended()).toBe(false);
    }
    await open('robot');
    await click(get('[data-handheld-player]'));
    expect(get('[data-handheld-drawer="player"]')).not.toBeNull();
    expect(get('[data-handheld-drawer="robot"]')).toBeNull();
    expect(controls()).toBeNull();
    await click(get('[data-handheld-close]'));
    await open('system');
    await click(get('[data-handheld-touch-editor]'));
    expect(state().openOverlays.touchEditor).toBe(true);
    expect(get('[data-handheld-drawer]')).toBeNull();
    expect(controls()).toBeNull();
    act(() => state().closeOverlay('touchEditor'));
    expect(controls()).not.toBeNull();
  });

  it('releases a held trigger when room permissions change and keeps the spectator camera accessible', async () => {
    await mount(<Arena />);
    holdFire();
    const rules = state().lobbyRules;
    act(() => useAppStore.setState({ lobbyRules: {
      ...rules, allowDirectControl: false, allowRobotUpright: false,
      allowExtraCameras: false, minimapVisibility: MinimapVisibilityMode.Off,
    } }));
    expect(input.getTouchState().firePrimary).toBe(false);
    expect(get('[data-touch-id="move-stick"], [data-touch-id="btn-fire"], [data-touch-id="btn-camera"]')).toBeNull();
    expect(get('[data-handheld-open="map"]')).toBeNull();
    await open('actions');
    expect(get('[data-handheld-action="R"]')).toBeNull();
    act(() => useAppStore.setState({ selectedTeam: 'spectator', selectedRobotId: 0, cameraMode: 3 }));
    expect(get('[data-handheld-drawer]')).toBeNull();
    expect(get('[data-touch-id="aim-pad"]')).not.toBeNull();
    expect(get('[data-touch-id="btn-camera"]')).not.toBeNull();
    expect(get('[data-touch-id="move-stick"], [data-touch-id="btn-fire"]')).toBeNull();
    expect(get('[data-handheld-open="map"]')).not.toBeNull();
    act(() => useAppStore.setState({ selectedTeam: 'red', selectedRobotId: 3, cameraMode: 1, lobbyRules: rules }));
    expect(get('[data-touch-id="btn-fire"]')).not.toBeNull();
    expect(input.getTouchState().firePrimary).toBe(false);
  });

  it('returns to the tablet HUD beyond the short-edge threshold without carrying an old phone page', async () => {
    await mount(<Arena />);
    const original = input;
    await open('map');
    expect(input.isSuspended()).toBe(true);
    resize(1180, 820);
    expect(get('[data-handheld-map], [data-handheld-arena], [data-handheld-preset]')).toBeNull();
    expect(get('[data-official-scoreboard]')).not.toBeNull();
    expect(get('[data-official-minimap-dock]')).not.toBeNull();
    expect(input.isSuspended()).toBe(false);
    resize(667, 375);
    expect(get('[data-handheld-arena]')).not.toBeNull();
    expect(get('[data-handheld-map], [data-official-minimap-dock]')).toBeNull();
    expect(controls()).not.toBeNull();
    expect(input).toBe(original);
  });
});

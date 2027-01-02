// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearUserPreferences } from '@/app/UserPreferencesStore';
import { requestPhoneLandscape } from '@/app/PhoneViewport';
import { MatchStage, MinimapVisibilityMode, type RobotControllerActionSpec } from '@/contracts';
import type { InputAdapter } from '@/input';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { useAppStore } from '@/store';
import { ArenaViewport } from '@/ui/ArenaViewport';
import { click, createUiTestRoot } from '@/ui/__tests__/uiTestRoot';
import { dispatchPointer, mockElementRect } from '@/ui/mobile/__tests__/touchFixtures';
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
  return { simMasterRuntime: { session, multiplayer, getActiveVisualReadyKey: () => 'rmuc2027_7v7|shenzhen_bay_sports_center_gymnasium' } };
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
  mockElementRect(fire!, { left: 680, top: 300, width: 152, height: 74 });
  act(() => dispatchPointer(fire!, 'pointerdown', { pointerId: 9, clientX: 705, clientY: 336 }));
  expect(input.getTouchState().firePrimary).toBe(true);
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === '(pointer: coarse)' }));
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  clearUserPreferences();
  resize(844, 390);
  state().resetStore();
  const snapshot = simMasterRuntime.session.getLatestMatchSnapshot();
  useAppStore.setState({
    screen: 'arena', selectedTeam: 'red', selectedRobotId: 3, arenaId: snapshot.arenaId,
    venueId: 'shenzhen_bay_sports_center_gymnasium', cameraMode: 1, controlSource: 'direct',
    lobbyRules: { ...state().lobbyRules, allowDirectControl: true, allowRobotUpright: true, minimapVisibility: MinimapVisibilityMode.Both },
    matchSnapshot: {
      ...snapshot, stage: MatchStage.InProgress, redGold: 500,
      rune: { ...snapshot.rune, redOpportunities: 1, blueOpportunities: 1 },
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
  clearUserPreferences();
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
    await click(get('[data-handheld-ref-btn="O"]'));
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

  it('keeps one active drawer, opens touch editor and seat settings from Robot drawer, and updates autoAimMode and FOV preview live', async () => {
    await mount(<Arena />);
    for (const panel of ['room', 'graphics', 'robot', 'score', 'referee']) {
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

    // Robot drawer -> Seat settings handoff
    await open('robot');
    await click(get('[data-handheld-player]'));
    expect(get('[data-handheld-drawer="player"]')).not.toBeNull();
    expect(get('[data-handheld-drawer="robot"]')).toBeNull();
    expect(controls()).toBeNull();
    await click(get('[data-handheld-close]'));

    // Robot drawer -> FOV slider preview transparently reveals arena + raises FOV overlay above drawer
    await open('robot');
    const fovSlider = document.querySelector<HTMLInputElement>('[data-sim-card="aim"] input[type="range"]')!;
    expect(fovSlider).not.toBeNull();
    act(() => {
      fovSlider.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    });
    expect(get('[data-handheld-drawer="robot"]')?.getAttribute('data-fov-preview-active')).toBe('true');
    expect(get('[data-heat-reticle-canvas]')?.getAttribute('data-autoaim-fov-preview')).not.toBeNull();
    expect(get('[data-arena-hud-root]')?.className).toContain('z-[75]');
    act(() => {
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    expect(get('[data-handheld-drawer="robot"]')?.getAttribute('data-fov-preview-active')).toBeNull();

    // Switching autoAimMode to 'off' in Robot drawer immediately propagates to InputAdapter.getTouchAccess().autoAim
    expect(input.getTouchAccess().autoAim).toBe(true);
    const offBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-sim-card="aim"] button'))
      .find((b) => b.textContent?.includes('关闭') || b.textContent?.includes('Off'))!;
    await click(offBtn);
    expect(input.getTouchAccess().autoAim).toBe(false);

    // Robot drawer -> Touch layout editor handoff
    await click(get('[data-handheld-touch-editor]'));
    expect(state().openOverlays.touchEditor).toBe(true);
    expect(get('[data-handheld-drawer]')).toBeNull();
    expect(controls()).toBeNull();
    act(() => state().closeOverlay('touchEditor'));
    expect(controls()).not.toBeNull();
    expect(get('[data-touch-id="btn-fire"]')?.getAttribute('data-autoaim-available')).toBe('false');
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
    await open('robot');
    expect(get('[data-handheld-upright]')?.hasAttribute('disabled')).toBe(true);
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

  it('syncs robotCatalog controllerActions into InputAdapter and keeps landscape layout under data-landscape-fallback', async () => {
    const customActions: readonly RobotControllerActionSpec[] = [
      { id: 'jump', label: { 'zh-CN': '跳跃', 'en-US': 'Jump' }, kind: 'momentary', defaultKey: 'Space', mobileIcon: 'jump' },
      { id: 'flip_arm', label: { 'zh-CN': '翻臂', 'en-US': 'Flip' }, kind: 'toggle', defaultKey: 'KeyG' },
    ];
    const catalog = state().robotCatalog;
    act(() => useAppStore.setState({
      selectedProfileId: catalog[0].profileId,
      robotCatalog: catalog.map((entry, idx) => idx === 0 ? { ...entry, controllerActions: customActions } : entry),
    }));

    await mount(<Arena />);
    expect(input.getRobotActions().map((a) => a.id)).toEqual(['jump', 'flip_arm']);
    expect(get('[data-touch-id="action:jump"]')).not.toBeNull();
    expect(get('[data-touch-id="action:flip_arm"]')).not.toBeNull();

    // Portrait emulation + manual "Enter landscape" (`data-landscape-fallback`): stage & HUD measure 844x390 landscape!
    resize(390, 844);
    act(() => requestPhoneLandscape(true));
    try {
      expect(document.documentElement.hasAttribute('data-landscape-fallback')).toBe(true);
      const stage = get('[data-handheld-preset]')!;
      expect(stage.dataset.viewportWidth).toBe('844');
      expect(stage.dataset.viewportHeight).toBe('390');
    } finally {
      act(() => requestPhoneLandscape(false));
    }
  });
});

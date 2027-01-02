// @vitest-environment jsdom
import { act, Profiler } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MatchStage, MinimapVisibilityMode, type RobotControllerActionSpec } from '@/contracts';
import { DEFAULT_TOUCH_SENSITIVITY, InputAdapter } from '@/input';
import { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
import { useAppStore } from '@/store';
import { handheldAccess } from '@/ui/handheld/handheldAccess';
import { HandheldScoreSheet } from '@/ui/handheld/HandheldScoreSheet';
import { PowerRuneHudCluster } from '@/ui/hud/overlays/PowerRuneHudCluster';
import { Oscilloscope3dMarkerTab } from '@/ui/panels/oscilloscope/Oscilloscope3dMarkerTab';
import { SoloSetupPanel } from '@/ui/panels/SoloSetupPanel';
import { LobbyRoomBrowserView } from '@/ui/panels/lobby/LobbyRoomBrowserView';
import { derivePlayerView } from '@/ui/viewport/playerView';
import { HANDHELD_LAYOUT_KEY, HandheldLayoutStore, handheldLayoutStore } from '../handheldLayoutStore';
import { MobileTouchControls } from '../MobileTouchControls';
import { TouchLayoutEditor } from '../TouchLayoutEditor';
import { dispatchPointer, mockElementRect } from './touchFixtures';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const WHEEL_LEG_ACTIONS: readonly RobotControllerActionSpec[] = [
  { id: 'jump', label: { 'zh-CN': '跳跃', 'en-US': 'Jump' }, kind: 'momentary', defaultKey: 'Space', mobileIcon: 'jump' },
  { id: 'leg_low', label: { 'zh-CN': '低腿', 'en-US': 'Low' }, kind: 'trigger', defaultKey: 'KeyZ', mobileIcon: 'leg-low', group: 'stance', initialActive: true },
  { id: 'leg_mid', label: { 'zh-CN': '中腿', 'en-US': 'Mid' }, kind: 'trigger', defaultKey: 'KeyX', mobileIcon: 'leg-mid', group: 'stance' },
  { id: 'leg_high', label: { 'zh-CN': '高腿', 'en-US': 'High' }, kind: 'trigger', defaultKey: 'KeyC', mobileIcon: 'leg-high', group: 'stance' },
];

describe('Issue #97 — Unified Tablet/Phone Touch Controls, Hot-Path Perf & Responsive Regressions', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('innerWidth', 1024);
    vi.stubGlobal('innerHeight', 768);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    useAppStore.getState().resetStore();
    handheldLayoutStore.save(new HandheldLayoutStore(null).getState());
    window.localStorage.removeItem(HANDHELD_LAYOUT_KEY);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    useAppStore.getState().resetStore();
    window.localStorage.removeItem(HANDHELD_LAYOUT_KEY);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('unifies tablet controls onto HandheldGestures with full spectator/suspended/blur/autoAim/capability gating and zero backdrop-blur or btn-cap', () => {
    const onOpenEditor = vi.fn();
    const adapter = new InputAdapter({ isLoggedInPlayer: true, allowExtraCameras: false });
    // Infantry with NO jump/leg actions must NOT get fake jump/stance buttons
    adapter.setRobotActions('standard_infantry', []);

    act(() => {
      root.render(
        <MobileTouchControls
          inputAdapter={adapter}
          handheld={false}
          viewportSize={{ width: 1024, height: 768 }}
          onOpenEditor={onOpenEditor}
        />,
      );
    });

    const stage = container.querySelector<HTMLElement>('[data-testid="mobile-touch-controls"]')!;
    expect(stage.dataset.touchSurface).toBe('tablet');
    expect(stage.dataset.handheldPreset).toBeUndefined();
    expect(container.querySelector('[data-touch-id="btn-cap"]')).toBeNull();
    expect(container.querySelector('[data-touch-id="btn-jump"]')).toBeNull();
    expect(container.querySelector('[data-touch-id="btn-stance"]')).toBeNull();
    expect(container.querySelector('[data-touch-id="btn-camera"]')).toBeNull();
    // Zero backdrop-blur anywhere on touch controls
    expect(container.innerHTML).not.toContain('backdrop-blur');

    // Tablet edit button uses accessible click semantics
    const editBtn = container.querySelector<HTMLButtonElement>('[data-touch-open-editor]')!;
    expect(editBtn).not.toBeNull();
    act(() => editBtn.click());
    expect(onOpenEditor).toHaveBeenCalledTimes(1);

    // Suspended hides all tablet controls cleanly
    act(() => adapter.setSuspended(true));
    expect(container.querySelector('[data-testid="mobile-touch-controls"]')).toBeNull();
    act(() => adapter.setSuspended(false));

    // Spectator hides drive/fire/spin widgets and unlocks camera button
    act(() => adapter.setDriverContext({ isLoggedInPlayer: false }));
    expect(container.querySelector('[data-touch-id="move-stick"]')).toBeNull();
    expect(container.querySelector('[data-touch-id="btn-fire"]')).toBeNull();
    expect(container.querySelector('[data-touch-id="btn-camera"]')).not.toBeNull();

    // Re-enabling driving + autoAimMode='off' collapses dual pod; blur cleans up held fire
    act(() => adapter.setDriverContext({ isLoggedInPlayer: true, allowExtraCameras: true, autoAimMode: 'off' }));
    const fire = container.querySelector<HTMLButtonElement>('[data-touch-id="btn-fire"]')!;
    expect(fire.dataset.autoaimAvailable).toBe('false');
    mockElementRect(fire, { left: 840, top: 410, width: 76, height: 76 });
    act(() => dispatchPointer(fire, 'pointerdown', { pointerId: 1, clientX: 870, clientY: 440 }));
    expect(adapter.poll().firePrimary).toBe(true);
    act(() => window.dispatchEvent(new Event('blur')));
    expect(adapter.poll().firePrimary).toBe(false);

    // Dynamic robot actions (wheel_leg) drive jump & stance cleanly on tablet too, blocked in camera modes 3/4/5
    act(() => adapter.setRobotActions('wheel_leg', WHEEL_LEG_ACTIONS));
    const highBtn = container.querySelector<HTMLButtonElement>('[data-touch-id="action:leg_high"]')!;
    expect(highBtn).not.toBeNull();
    for (const mode of [3, 4, 5] as const) {
      act(() => adapter.setCameraMode(mode));
      expect(container.querySelector('[data-touch-id="action:leg_high"]')).toBeNull();
      expect(container.querySelector('[data-touch-id="btn-spin"]')).toBeNull();
    }
    act(() => adapter.setCameraMode(1));
    act(() => {
      dispatchPointer(container.querySelector('[data-touch-id="action:leg_high"]')!, 'pointerdown', { pointerId: 5 });
      dispatchPointer(container.querySelector('[data-touch-id="action:leg_high"]')!, 'pointerup', { pointerId: 5 });
    });
    expect(adapter.poll().robotActions).toMatchObject({ leg_high: true, leg_low: false });
  });

  it('performs 0 React re-renders during 60Hz joystick drag while updating DOM transform and InputAdapter live', () => {
    const adapter = new InputAdapter({ touchSensitivity: DEFAULT_TOUCH_SENSITIVITY });
    adapter.setRobotActions('wheel_leg', WHEEL_LEG_ACTIONS);
    let renderCount = 0;

    act(() => {
      root.render(
        <Profiler id="touch" onRender={() => { renderCount += 1; }}>
          <MobileTouchControls
            inputAdapter={adapter}
            handheld
            stickMode="fixed"
            viewportSize={{ width: 844, height: 390 }}
          />
        </Profiler>,
      );
    });

    const stick = container.querySelector<HTMLButtonElement>('[data-touch-id="move-stick"]')!;
    const knob = stick.querySelector<HTMLElement>('.htc-knob')!;
    mockElementRect(stick, { left: 20, top: 200, width: 132, height: 132 });

    // 1 render on pointerdown (pressed=true)
    act(() => dispatchPointer(stick, 'pointerdown', { pointerId: 1, clientX: 86, clientY: 266 }));
    const rendersAfterPress = renderCount;

    // 60 consecutive pointermove frames -> EXACTLY ZERO React re-renders!
    act(() => {
      for (let i = 1; i <= 60; i++) {
        dispatchPointer(stick, 'pointermove', { pointerId: 1, clientX: 86 + i, clientY: 266 - i * 0.5 });
      }
    });
    expect(renderCount).toBe(rendersAfterPress);
    expect(knob.style.transform).toContain('translate3d(');
    expect(Number(stick.dataset.stickVx)).toBeGreaterThan(0.5);
    expect(Number(stick.dataset.stickVy)).toBeGreaterThan(0.2);

    const frame = adapter.poll(1 / 60, 16);
    expect(frame.moveRight).toBeGreaterThan(0.5);
    expect(frame.moveForward).toBeGreaterThan(0.2);

    // Release resets knob transform & InputAdapter to 0
    act(() => dispatchPointer(stick, 'pointerup', { pointerId: 1, clientX: 86, clientY: 266 }));
    expect(knob.style.transform).toBe('translate3d(0.00px, 0.00px, 0)');
    expect(stick.dataset.stickVx).toBe('0.000');
    expect(adapter.poll(1 / 60, 32)).toMatchObject({ moveForward: 0, moveRight: 0 });
  });

  it('previews TouchLayoutEditor drag with 0 React re-renders and 0 localStorage writes until Done, and closes on Escape', () => {
    const onClose = vi.fn();
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');
    let renderCount = 0;

    act(() => {
      root.render(
        <Profiler id="editor" onRender={() => { renderCount += 1; }}>
          <TouchLayoutEditor open onClose={onClose} viewportSize={{ width: 1024, height: 768 }} actions={WHEEL_LEG_ACTIONS} />
        </Profiler>,
      );
    });

    const dialog = container.querySelector<HTMLElement>('[data-testid="touch-layout-editor"]')!;
    expect(dialog.getAttribute('role')).toBe('dialog');
    expect(dialog.getAttribute('aria-modal')).toBe('true');

    const fire = container.querySelector<HTMLButtonElement>('[data-editor-widget-id="btn-fire"]')!;
    act(() => dispatchPointer(fire, 'pointerdown', { pointerId: 4, clientX: 900, clientY: 440 }));
    act(() => dispatchPointer(fire, 'pointermove', { pointerId: 4, clientX: 890, clientY: 430 }));
    const rendersDuringDragStart = renderCount;

    // 30 pixel-level drag moves -> 0 React re-renders & 0 localStorage.setItem calls!
    act(() => {
      for (let i = 1; i <= 30; i++) {
        dispatchPointer(fire, 'pointermove', { pointerId: 4, clientX: 890 - i * 2, clientY: 430 - i });
      }
    });
    expect(renderCount).toBe(rendersDuringDragStart);
    expect(setItemSpy).not.toHaveBeenCalled();
    expect(fire.style.transform).toContain('translate3d(');

    // pointerup commits draft in memory (still 0 localStorage writes until Done)
    act(() => dispatchPointer(fire, 'pointerup', { pointerId: 4, clientX: 830, clientY: 400 }));
    expect(fire.style.transform).toBe('');
    expect(setItemSpy).not.toHaveBeenCalled();

    // Done writes localStorage ONCE
    const done = container.querySelector<HTMLButtonElement>('[data-action="done"]')!;
    act(() => done.click());
    expect(setItemSpy).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    // Escape closes editor cleanly
    act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('preserves active touch across mobile address-bar height-only resize while interrupting width/orientation changes', () => {
    vi.stubGlobal('innerWidth', 844);
    vi.stubGlobal('innerHeight', 360);
    const adapter = new InputAdapter();

    act(() => {
      root.render(
        <MobileTouchControls inputAdapter={adapter} handheld viewportSize={{ width: 844, height: 360 }} />,
      );
    });

    const fire = container.querySelector<HTMLButtonElement>('[data-touch-id="btn-fire"]')!;
    mockElementRect(fire, { left: 680, top: 280, width: 152, height: 74 });
    act(() => dispatchPointer(fire, 'pointerdown', { pointerId: 1, clientX: 705, clientY: 315 }));
    expect(adapter.getTouchState().firePrimary).toBe(true);

    // Address bar hides: width unchanged (844), height +52px (<= 120px), same orientation -> touch stays active!
    vi.stubGlobal('innerHeight', 412);
    act(() => window.dispatchEvent(new Event('resize')));
    expect(adapter.getTouchState().firePrimary).toBe(true);

    // Orientation flip (390x844) -> interrupts touch cleanly!
    vi.stubGlobal('innerWidth', 390);
    vi.stubGlobal('innerHeight', 844);
    act(() => window.dispatchEvent(new Event('resize')));
    expect(adapter.getTouchState().firePrimary).toBe(false);
  });

  it('shows combat/referee message logs to mobile spectators in HandheldScoreSheet and uses hasHeavyLauncher in handheldAccess', () => {
    const snap = new RefereeEngine2027('rmuc2027_7v7', () => 0.5).getSnapshot();
    const notices = [
      { id: 'n1', timestamp24h: '12:00:01', message: '红方 3 号击毁蓝方 103 号', tone: 'info' as const },
    ];
    act(() => {
      root.render(
        <HandheldScoreSheet
          snapshot={snap}
          viewerTeam="spectator"
          localRobotId={null}
          attachedRobotId={3}
          showBothTeams
          notices={notices}
          onAttachRobot={vi.fn()}
          onClose={vi.fn()}
        />,
      );
    });
    const list = container.querySelector('[data-handheld-score-notices]');
    expect(list).not.toBeNull();
    expect(list?.textContent).toContain('红方 3 号击毁蓝方 103 号');

    // handheldAccess uses hasHeavyLauncher(robot) rather than hardcoded slot ID
    const customHeavyOnInfantrySlot = {
      ...snap,
      stage: MatchStage.InProgress,
      robots: snap.robots.map((r) =>
        r.robotId === 3 ? { ...r, isOnline: true, isAlive: true, launcherCaliberMm: 42 as const }
          : r.robotId === 1 ? { ...r, isOnline: true, isAlive: true, launcherCaliberMm: 17 as const }
            : r,
      ),
    };
    const rules = { minimapVisibility: MinimapVisibilityMode.Both, allowRobotUpright: true };
    const heavyOn3 = handheldAccess(customHeavyOnInfantrySlot, derivePlayerView(customHeavyOnInfantrySlot, true, 'red', 3), rules, false);
    const lightOn1 = handheldAccess(customHeavyOnInfantrySlot, derivePlayerView(customHeavyOnInfantrySlot, true, 'red', 1), rules, false);
    expect(heavyOn3.refereeButtons.ammo.label).toBe('I');
    expect(lightOn1.refereeButtons.ammo.label).toBe('O');
  });

  it('applies narrow-desktop responsive fixes on SoloSetupPanel, LobbyRoomBrowserView, PowerRuneHudCluster and Oscilloscope3dMarkerTab', () => {
    const snap = new RefereeEngine2027('rmuc2027_7v7', () => 0.5).getSnapshot();
    const infantry = { ...snap.robots.find((r) => r.robotId === 3)!, isOnline: true, isAlive: true };
    const liveSnap = {
      ...snap,
      stage: MatchStage.InProgress,
      rune: { ...snap.rune, redOpportunities: 1 },
      robots: snap.robots.map((r) => (r.robotId === 3 ? infantry : r)),
    };

    // 1. PowerRuneHudCluster shifts down below TopScoreboardBar at <=960px
    act(() => {
      root.render(<PowerRuneHudCluster snapshot={liveSnap} robot={infantry} viewerTeam="red" hudScale={0.5} />);
    });
    expect(container.querySelector('[data-power-rune-panel]')?.className).toContain('max-[960px]:mt-12');

    // 2. Oscilloscope3dMarkerTab uses adaptive h-full instead of fixed h-[472px]
    act(() => {
      root.render(<Oscilloscope3dMarkerTab profileId="wheel_leg" robotId={3} liveRobotOverride={null} />);
    });
    const markerTab = container.querySelector('[data-scope-3d-marker-tab]')!;
    expect(markerTab.className).toContain('h-full');
    expect(markerTab.className).not.toContain('h-[472px]');

    // 3. SoloSetupPanel allows vertical scroll below lg (<1024px) instead of clipping 4th arena card
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
    act(() => root.render(<SoloSetupPanel />));
    const soloGrid = container.querySelector('[data-menu-grid]')!;
    expect(soloGrid.className).toContain('overflow-y-auto');
    expect(soloGrid.className).toContain('lg:overflow-hidden');

    // 4. LobbyRoomBrowserView allows vertical scroll below lg (<1024px) instead of clipping direct join card
    act(() => {
      root.render(
        <LobbyRoomBrowserView
          copiedKey={null}
          onCopyText={vi.fn()}
          onRequestRoomPassword={vi.fn()}
        />,
      );
    });
    const lobbyGrid = container.querySelector('[data-menu-grid]')!;
    expect(lobbyGrid.className).toContain('overflow-y-auto');
    expect(lobbyGrid.className).toContain('lg:overflow-hidden');
  });
});

// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_KEY_BINDINGS,
  NATIVE_KEY_BINDINGS,
  type ArenaId,
  type CameraMode,
  type MatchSnapshot,
  type RenderStats,
  type SimPerformanceStats,
} from '@/contracts';
import { InputAdapter } from '@/input';
import { RefereeEngine2027, SpectatorCameraStateMachine, WebLocalSession } from '@/sim';
import { useAppStore } from '@/store';
import { I18nProvider } from '@/i18n';
import { isRobotOnlineForSpectator } from '@/ui/ArenaViewport';
import { AlgorithmPeripheralsSection } from '@/ui/arena/AlgorithmPeripheralsSection';
import { QuickSimPopover } from '@/ui/arena/QuickSimPopover';
import { ControlHintStrip } from '@/ui/common/ControlHintStrip';
import { MinimapOverlay } from '@/ui/hud/MinimapOverlay';
import { BigMapOverlay } from '@/ui/hud/overlays/BigMapOverlay';
import { F12ShortcutsHelpModal, OFFICIAL_SHORTCUTS_REFERENCE } from '@/ui/hud/overlays/F12ShortcutsHelpModal';
import { TopScoreboardBar } from '@/ui/hud/TopScoreboardBar';
import { OscilloscopeOverlay } from '@/ui/panels/OscilloscopeOverlay';
import { PositionIndicatorsOverlay } from '@/ui/panels/PositionIndicatorsOverlay';
import { DEFAULT_SENSORS_STATUS } from '@/store/catalog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TEST_RENDER_STATS: RenderStats = {
  backendId: 'three-webgpu',
  backendBadge: 'WebGPU',
  gpuName: 'Test GPU',
  fps: 60,
  frameTimeMs: 16.6,
  drawCalls: 10,
  triangles: 4000,
  activeArenaId: 'rmuc2027_7v7',
};

const TEST_PERF: SimPerformanceStats = {
  worldTimeScale: 1,
  localRobotTimeScale: 1,
  physicsStepMs: 2,
  physicsHz: 200,
  isLocalSlowdownActive: false,
  engineBackend: 'mujoco-wasm',
};

let hostEl: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(node: React.ReactElement): HTMLDivElement {
  hostEl = document.createElement('div');
  document.body.appendChild(hostEl);
  root = createRoot(hostEl);
  act(() => {
    root!.render(React.createElement(I18nProvider, null, node));
  });
  return hostEl;
}

function unmount(): void {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  if (hostEl) {
    hostEl.remove();
    hostEl = null;
  }
}

function makeSnapshot(arenaId: ArenaId = 'rmuc2027_7v7', onlineIds: readonly number[] = []): MatchSnapshot {
  const ref = new RefereeEngine2027(arenaId, Math.random, { defaultRobotsOffline: true });
  for (const id of onlineIds) {
    ref.setRobotOnline(id, true);
  }
  return ref.getSnapshot();
}

beforeEach(() => {
  useAppStore.getState().resetStore();
});

afterEach(() => {
  unmount();
  vi.restoreAllMocks();
});

describe('WT-56 #1: Spectator Camera Gate (1 FPV / 2 TPV requires clicking an ONLINE robot)', () => {
  it('blocks Digit1 / Digit2 in InputAdapter when spectator has no followed target, unlocks after attaching, and re-locks on 3/4/5', () => {
    const modeEvents: CameraMode[] = [];
    const adapter = new InputAdapter({
      initialCameraMode: 3,
      isLoggedInPlayer: false,
      hasSpectatorFollowTarget: false,
      callbacks: {
        onCameraModeChange: (m) => modeEvents.push(m),
      },
    });

    // Without a clicked online robot: pressing 1 or 2 is a complete no-op
    adapter.injectKeyDown('Digit1', 10);
    adapter.injectKeyUp('Digit1');
    adapter.injectKeyDown('Digit2', 20);
    adapter.injectKeyUp('Digit2');
    expect(adapter.getCameraMode()).toBe(3);
    expect(modeEvents).toEqual([]);

    // Modes 3 / 4 / 5 remain freely switchable
    adapter.injectKeyDown('Digit4', 30);
    adapter.injectKeyUp('Digit4');
    adapter.injectKeyDown('Digit5', 40);
    adapter.injectKeyUp('Digit5');
    adapter.injectKeyDown('Digit3', 50);
    adapter.injectKeyUp('Digit3');
    expect(modeEvents).toEqual([4, 5, 3]);

    // Gamepad cycleCameraMode stays strictly within 3 -> 4 -> 5 -> 3
    expect(adapter.cycleCameraMode()).toBe(4);
    expect(adapter.cycleCameraMode()).toBe(5);
    expect(adapter.cycleCameraMode()).toBe(3);

    // After clicking an ONLINE robot -> enters FPV (1) with hasSpectatorFollowTarget=true
    modeEvents.length = 0;
    adapter.setDriverContext({ hasSpectatorFollowTarget: true });
    adapter.setCameraMode(1);

    // Now 2 (TPV) and 1 (FPV) toggle cleanly!
    adapter.injectKeyDown('Digit2', 60);
    adapter.injectKeyUp('Digit2');
    adapter.injectKeyDown('Digit1', 70);
    adapter.injectKeyUp('Digit1');
    expect(modeEvents).toEqual([2, 1]);

    // Switching away to 3 (Broadcast) clears follow target -> 1 & 2 immediately blocked again!
    adapter.injectKeyDown('Digit3', 80);
    adapter.injectKeyUp('Digit3');
    adapter.injectKeyDown('Digit1', 90);
    adapter.injectKeyUp('Digit1');
    adapter.injectKeyDown('Digit2', 100);
    adapter.injectKeyUp('Digit2');
    expect(adapter.getCameraMode()).toBe(3);
    expect(modeEvents).toEqual([2, 1, 3]);
  });

  it('enforces online-only attachment, FPV->TPV toggle, 3/4/5 detach, and mid-match offline fallback in WebLocalSession & SpectatorCameraStateMachine', async () => {
    const specSm = new SpectatorCameraStateMachine();
    // Even when online robots [1, 3] exist on field, pressing 1/2 while unattached (observed=0) is rejected!
    expect(specSm.resolveModeChange(false, 1, 3, 0, [1, 3]).allowed).toBe(false);
    expect(specSm.resolveModeChange(false, 2, 3, 0, [1, 3]).allowed).toBe(false);
    // Once attached to online robot 3, 1<->2 works
    expect(specSm.resolveModeChange(false, 2, 1, 3, [1, 3])).toMatchObject({
      allowed: true,
      targetMode: 2,
      targetObservedRobotId: 3,
    });
    expect(specSm.resolveModeChange(false, 1, 2, 3, [1, 3])).toMatchObject({
      allowed: true,
      targetMode: 1,
      targetObservedRobotId: 3,
    });

    const session = new WebLocalSession({
      enableWasmWorker: false,
      autoRunLoop: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 0, // Spectator
    });
    await session.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 0);

    expect(session.isSpectatorMode()).toBe(true);
    expect(session.getCameraStateMachine().currentMode).toBe(3);
    expect(session.getObservedRobotId()).toBe(0);

    // 1. Pressing 1/2 with zero online robots -> stays 3
    session.setCameraMode(1);
    expect(session.getCameraStateMachine().currentMode).toBe(3);
    session.setCameraMode(2);
    expect(session.getCameraStateMachine().currentMode).toBe(3);

    // 2. Trying to attach to offline robot Red 1 -> rejected
    session.setObservedRobotId(1);
    expect(session.getObservedRobotId()).toBe(0);
    session.setCameraMode(1);
    expect(session.getCameraStateMachine().currentMode).toBe(3);

    // 3. Bring Red 3 ONLINE, click/attach -> enters FPV (1), then switches cleanly to TPV (2) and back to FPV (1)
    session.setRemotePlayerOnline(3, true, 'wheel_leg');
    expect(isRobotOnlineForSpectator(session.getLatestMatchSnapshot(), 3)).toBe(true);
    expect(isRobotOnlineForSpectator(session.getLatestMatchSnapshot(), 1)).toBe(false);

    session.setObservedRobotId(3);
    expect(session.getObservedRobotId()).toBe(3);
    session.setCameraMode(1);
    expect(session.getCameraStateMachine().currentMode).toBe(1);
    session.setCameraMode(2);
    expect(session.getCameraStateMachine().currentMode).toBe(2);
    session.setCameraMode(1);
    expect(session.getCameraStateMachine().currentMode).toBe(1);

    // 4. Switching to 4 (TopDown) clears observed target -> 1/2 blocked again
    session.setCameraMode(4);
    expect(session.getCameraStateMachine().currentMode).toBe(4);
    expect(session.getObservedRobotId()).toBe(0);
    session.setCameraMode(1);
    expect(session.getCameraStateMachine().currentMode).toBe(4);
    session.setCameraMode(2);
    expect(session.getCameraStateMachine().currentMode).toBe(4);

    // 5. Re-attach to Red 3 in FPV (1), then Red 3 goes OFFLINE mid-match -> immediately clears & falls back to Broadcast (3)!
    session.setObservedRobotId(3);
    session.setCameraMode(1);
    expect(session.getCameraStateMachine().currentMode).toBe(1);
    session.setRemotePlayerOnline(3, false);
    expect(session.getObservedRobotId()).toBe(0);
    expect(session.getCameraStateMachine().currentMode).toBe(3);

    // 6. Logged-in player keeps normal 1/2/3/4/5 switching
    await session.setLocalPlayerSeat(3, 'wheel_leg', 1);
    expect(session.isSpectatorMode()).toBe(false);
    for (const mode of [1, 2, 3, 4, 5] as const) {
      session.setCameraMode(mode);
      expect(session.getCameraStateMachine().currentMode).toBe(mode);
    }

    session.dispose();
  });

  it('disables camera pills 1 & 2 on ControlHintStrip when spectator has no followed robot and enables them once attached', () => {
    const onSelect = vi.fn();
    const unattached = mount(
      React.createElement(ControlHintStrip, {
        context: 'arena',
        cameraMode: 3,
        isSpectator: true,
        hasSpectatorTarget: false,
        onSelectCameraMode: onSelect,
      }),
    );
    const cam1 = unattached.querySelector('[data-hint-chip="camera-1"]')!;
    const cam2 = unattached.querySelector('[data-hint-chip="camera-2"]')!;
    const cam3 = unattached.querySelector<HTMLButtonElement>('[data-hint-chip="camera-3"]')!;
    expect(cam1.tagName).toBe('SPAN');
    expect(cam2.tagName).toBe('SPAN');
    expect(cam3.tagName).toBe('BUTTON');
    unmount();

    const attached = mount(
      React.createElement(ControlHintStrip, {
        context: 'arena',
        cameraMode: 1,
        isSpectator: true,
        hasSpectatorTarget: true,
        onSelectCameraMode: onSelect,
      }),
    );
    const btn1 = attached.querySelector<HTMLButtonElement>('[data-hint-chip="camera-1"]')!;
    const btn2 = attached.querySelector<HTMLButtonElement>('[data-hint-chip="camera-2"]')!;
    expect(btn1.tagName).toBe('BUTTON');
    expect(btn2.tagName).toBe('BUTTON');
    act(() => {
      btn2.click();
    });
    expect(onSelect).toHaveBeenCalledWith(2);
  });
});

describe('WT-56 #2: Remove F9 Oscilloscope Hotkey & Gate Oscilloscope to Logged-In Robot via Control Panel ONLY', () => {
  it('removes F9 from keybindings, InputAdapter, ControlHintStrip, and F12ShortcutsHelpModal', () => {
    expect('openOscilloscope' in DEFAULT_KEY_BINDINGS).toBe(false);
    expect('openOscilloscope' in NATIVE_KEY_BINDINGS).toBe(false);
    expect(Object.values(DEFAULT_KEY_BINDINGS)).not.toContain('F9');
    expect(Object.values(NATIVE_KEY_BINDINGS)).not.toContain('F9');
    expect(OFFICIAL_SHORTCUTS_REFERENCE.some((s) => s.keyCap === 'F9')).toBe(false);

    const f12Html = renderToStaticMarkup(React.createElement(F12ShortcutsHelpModal));
    expect(f12Html).not.toContain('data-shortcut-key="F9"');
    expect(f12Html).not.toContain('>F9<');
    expect(f12Html).not.toContain('实时示波器');

    const stripHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(ControlHintStrip, {
          context: 'arena',
          cameraMode: 1,
          isSpectator: false,
          isMcuMode: true,
        }),
      ),
    );
    expect(stripHtml).not.toContain('>F9<');
    expect(stripHtml).not.toContain('示波器');
    expect(stripHtml).not.toContain('data-hint-chip="oscilloscope"');

    // Pressing F9 on InputAdapter does not open oscilloscope or trigger any overlay
    useAppStore.getState().setSelectedTeam('red');
    useAppStore.getState().setSelectedRobotId(3);
    const adapter = new InputAdapter({ isLoggedInPlayer: true });
    adapter.injectKeyDown('F9', 10);
    adapter.injectKeyUp('F9');
    expect(useAppStore.getState().openOverlays.oscilloscope).toBe(false);
  });

  it('blocks oscilloscope & vt13 when spectator, opens via QuickSimPopover when logged in, and auto-closes immediately on logout', () => {
    const st = useAppStore.getState();

    // 1. Spectator cannot open oscilloscope or vt13 via store actions
    st.setSelectedTeam('spectator');
    expect(useAppStore.getState().selectedRobotId).toBe(0);
    st.openOverlay('oscilloscope');
    expect(useAppStore.getState().openOverlays.oscilloscope).toBe(false);
    st.toggleOverlay('oscilloscope');
    expect(useAppStore.getState().openOverlays.oscilloscope).toBe(false);
    st.openOverlay('vt13');
    expect(useAppStore.getState().openOverlays.vt13).toBe(false);

    // QuickSimPopover button is disabled when not logged into a robot
    const specPopover = mount(React.createElement(QuickSimPopover, { onClose: () => {} }));
    const disabledScopeBtn = specPopover.querySelector<HTMLButtonElement>('[data-quick-sim-oscilloscope-btn]')!;
    expect(disabledScopeBtn).not.toBeNull();
    expect(disabledScopeBtn.disabled).toBe(true);
    act(() => {
      disabledScopeBtn.click();
    });
    expect(useAppStore.getState().openOverlays.oscilloscope).toBe(false);
    unmount();

    // 2. Log into Red 3 -> clicking button in QuickSimPopover opens oscilloscope cleanly
    act(() => {
      useAppStore.getState().setSelectedTeam('red');
      useAppStore.getState().setSelectedRobotId(3);
    });
    const onClose = vi.fn();
    const playerPopover = mount(React.createElement(QuickSimPopover, { onClose }));
    const scopeBtn = playerPopover.querySelector<HTMLButtonElement>('[data-quick-sim-oscilloscope-btn]')!;
    expect(scopeBtn.disabled).toBe(false);
    act(() => {
      scopeBtn.click();
    });
    expect(useAppStore.getState().openOverlays.oscilloscope).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);

    // 3. Logging out back to spectator IMMEDIATELY auto-closes oscilloscope!
    act(() => {
      useAppStore.getState().setSelectedTeam('spectator');
    });
    expect(useAppStore.getState().openOverlays.oscilloscope).toBe(false);

    // Also verify auto-close when setSelectedRobotId(0) is called directly
    act(() => {
      useAppStore.getState().setSelectedTeam('red');
      useAppStore.getState().setSelectedRobotId(3);
      useAppStore.getState().openOverlay('oscilloscope');
    });
    expect(useAppStore.getState().openOverlays.oscilloscope).toBe(true);
    act(() => {
      useAppStore.getState().setSelectedRobotId(0);
    });
    expect(useAppStore.getState().openOverlays.oscilloscope).toBe(false);
  });
});

describe('WT-56 #3: Compact Idle Robot Hover Card (No Giant 未登录（空闲席位） Box)', () => {
  it('omits giant bordered 未登录（空闲席位） box for Host/Spectator and renders sleek single line for normal multiplayer player', () => {
    const snap = makeSnapshot('rmuc2027_7v7', []);

    // Spectator hovering idle Red 1 -> header (`空闲`) straight into compact stats with ZERO unoccupied box
    const specEl = mount(
      React.createElement(TopScoreboardBar, {
        snapshot: snap,
        viewerTeam: 'spectator',
        localRobotId: null,
        isSpectator: true,
        canManageRoom: true,
        renderStats: TEST_RENDER_STATS,
        perf: TEST_PERF,
        collapsed: false,
        onToggleCollapse: () => {},
      }),
    );
    act(() => {
      specEl.querySelector<HTMLButtonElement>('[data-roster-card="1"]')!.dispatchEvent(
        new MouseEvent('mouseover', { bubbles: true }),
      );
    });
    const specPopup = specEl.querySelector<HTMLElement>('[data-robot-hover-popup]')!;
    expect(specPopup.querySelector('[data-hover-seat-status]')?.textContent).toBe('空闲');
    expect(specPopup.querySelector('[data-hover-unoccupied]')).toBeNull();
    expect(specPopup.textContent).not.toContain('未登录（空闲席位）');
    expect(specPopup.querySelector('[data-hover-referee-telemetry="true"]')).not.toBeNull();
    unmount();

    // Regular multiplayer combatant hovering idle Red 1 -> sleek single muted text line (no bordered box)
    const playerEl = mount(
      React.createElement(TopScoreboardBar, {
        snapshot: snap,
        viewerTeam: 'red',
        localRobotId: 3,
        isSpectator: false,
        canManageRoom: false,
        renderStats: TEST_RENDER_STATS,
        perf: TEST_PERF,
        collapsed: false,
        onToggleCollapse: () => {},
      }),
    );
    act(() => {
      playerEl.querySelector<HTMLButtonElement>('[data-roster-card="1"]')!.dispatchEvent(
        new MouseEvent('mouseover', { bubbles: true }),
      );
    });
    const playerPopup = playerEl.querySelector<HTMLElement>('[data-robot-hover-popup]')!;
    expect(playerPopup.querySelector('[data-hover-seat-status]')?.textContent).toBe('空闲');
    const unocc = playerPopup.querySelector<HTMLElement>('[data-hover-unoccupied="true"]')!;
    expect(unocc.textContent).toBe('暂无操作手');
    expect(unocc.className).not.toContain('border');
    expect(playerPopup.textContent).not.toContain('未登录（空闲席位）');
    expect(playerPopup.querySelector('[data-hover-referee-telemetry]')).toBeNull();
  });
});

describe('WT-56 #4: Zero Phantom Center Cyan Dot & Triangle FOV Cone on Minimap & BigMap (All 4 Arenas)', () => {
  const ALL_ARENAS: readonly ArenaId[] = ['rmuc2027_7v7', 'rmul2027_3v3', 'rmul2027_1v1', 'lab_flat'];

  it('renders ZERO #00DBFF dot or rgba(0,219,255,...) FOV cone in MinimapOverlay for spectators across all 4 arenas', () => {
    for (const arenaId of ALL_ARENAS) {
      const recordedFills: string[] = [];
      const recordedStrokes: string[] = [];
      const ctx = {
        font: '',
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 1,
        globalAlpha: 1,
        textAlign: 'left',
        textBaseline: 'alphabetic',
        setTransform: vi.fn(),
        clearRect: vi.fn(),
        fillRect: vi.fn(() => { recordedFills.push(String(ctx.fillStyle)); }),
        strokeRect: vi.fn(() => { recordedStrokes.push(String(ctx.strokeStyle)); }),
        drawImage: vi.fn(),
        beginPath: vi.fn(),
        moveTo: vi.fn(),
        lineTo: vi.fn(),
        closePath: vi.fn(),
        arc: vi.fn(),
        fill: vi.fn(() => { recordedFills.push(String(ctx.fillStyle)); }),
        stroke: vi.fn(() => { recordedStrokes.push(String(ctx.strokeStyle)); }),
        fillText: vi.fn(),
      };
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx as never);

      mount(
        React.createElement(MinimapOverlay, {
          snapshot: makeSnapshot(arenaId, []),
          viewerTeam: 'spectator',
          minimapVisibility: 0,
          robots: [],
          observerPose: { x: 0, y: 0, yawRad: 0 },
        }),
      );

      for (const style of [...recordedFills, ...recordedStrokes]) {
        expect(style.toUpperCase(), `${arenaId} fill/stroke`).not.toContain('#00DBFF');
        expect(style.replace(/\s+/g, ''), `${arenaId} fill/stroke`).not.toContain('0,219,255');
      }
      unmount();
    }
  });

  it('renders ZERO observer cyan dot/FOV cone in BigMapOverlay for spectators across all 4 arenas, while keeping green self cone for logged-in players', () => {
    for (const arenaId of ALL_ARENAS) {
      const specHtml = renderToStaticMarkup(
        React.createElement(BigMapOverlay, {
          snapshot: makeSnapshot(arenaId, []),
          viewerTeam: 'spectator',
          minimapVisibility: 0,
          robots: [],
          observerPose: { x: 0, y: 0, yawRad: 0 },
        }),
      );
      expect(specHtml, arenaId).not.toContain('data-bigmap-observer');
      expect(specHtml.toUpperCase(), arenaId).not.toContain('#00DBFF');
      expect(specHtml.replace(/\s+/g, ''), arenaId).not.toContain('0,219,255');
    }

    // Logged-in player at real robot pose STILL shows their green self FOV cone & robot marker (zero cyan observer dot)
    const loggedInHtml = renderToStaticMarkup(
      React.createElement(BigMapOverlay, {
        snapshot: makeSnapshot('rmuc2027_7v7', [3]),
        viewerTeam: 'red',
        minimapVisibility: 0,
        robots: [
          {
            robotId: 3,
            team: 'red',
            x: 8.5,
            y: -2.0,
            yawRad: 0,
            gimbalYawRad: 0,
            isAlive: true,
            isLocalPlayer: true,
          },
        ],
        observerPose: { x: 0, y: 0, yawRad: 0 },
      }),
    );
    expect(loggedInHtml).toContain('data-bigmap-robot="3"');
    expect(loggedInHtml).toContain('data-bigmap-local="true"');
    expect(loggedInHtml).toContain('rgba(168,253,45,0.28)');
    expect(loggedInHtml).not.toContain('data-bigmap-observer');
    expect(loggedInHtml.toUpperCase()).not.toContain('#00DBFF');
  });
});

describe('WT-56 #5 & #6: Independent Oscilloscope vs 3D Position Indicators Windows & Removal of Camera/MID-360 Locate Buttons', () => {
  it('splits OscilloscopeOverlay and PositionIndicatorsOverlay into two independent windows toggled via QuickSimPopover and auto-closed on logout', () => {
    const st = useAppStore.getState();

    // 1. Standalone OscilloscopeOverlay has ZERO tab switcher & ZERO 3D 位置指示 tab
    const scopeHtml = renderToStaticMarkup(React.createElement(OscilloscopeOverlay, { isOpen: true }));
    expect(scopeHtml).toContain('实时示波器');
    expect(scopeHtml).not.toContain('data-scope-tab');
    expect(scopeHtml).not.toContain('3D 位置指示');

    // 2. Standalone PositionIndicatorsOverlay hosts Oscilloscope3dMarkerTab independently
    const posHtml = renderToStaticMarkup(React.createElement(PositionIndicatorsOverlay, { isOpen: true }));
    expect(posHtml).toContain('data-position-indicators-view');
    expect(posHtml).toContain('data-scope-3d-marker-tab');
    expect(posHtml).toContain('3D 位置指示');
    expect(posHtml).toContain('机器人原点');

    // 3. Spectator cannot open positionIndicators; both QuickSimPopover buttons are disabled
    st.setSelectedTeam('spectator');
    st.openOverlay('positionIndicators');
    expect(useAppStore.getState().openOverlays.positionIndicators).toBe(false);
    st.toggleOverlay('positionIndicators');
    expect(useAppStore.getState().openOverlays.positionIndicators).toBe(false);

    const specPop = mount(React.createElement(QuickSimPopover, { onClose: () => {} }));
    const specScopeBtn = specPop.querySelector<HTMLButtonElement>('[data-quick-sim-oscilloscope-btn]')!;
    const specPosBtn = specPop.querySelector<HTMLButtonElement>('[data-quick-sim-position-indicators-btn]')!;
    expect(specScopeBtn.disabled).toBe(true);
    expect(specPosBtn.disabled).toBe(true);
    unmount();

    // 4. Logged-in player opens 3D 位置指示 independently of 实时示波器 via QuickSimPopover
    act(() => {
      useAppStore.getState().setSelectedTeam('red');
      useAppStore.getState().setSelectedRobotId(3);
    });
    const onClose = vi.fn();
    const playerPop = mount(React.createElement(QuickSimPopover, { onClose }));
    const posBtn = playerPop.querySelector<HTMLButtonElement>('[data-quick-sim-position-indicators-btn]')!;
    expect(posBtn.disabled).toBe(false);
    act(() => {
      posBtn.click();
    });
    expect(useAppStore.getState().openOverlays.positionIndicators).toBe(true);
    expect(useAppStore.getState().openOverlays.oscilloscope).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);

    // 5. Logging out immediately auto-closes BOTH positionIndicators and oscilloscope
    act(() => {
      useAppStore.getState().openOverlay('oscilloscope');
    });
    expect(useAppStore.getState().openOverlays.oscilloscope).toBe(true);
    expect(useAppStore.getState().openOverlays.positionIndicators).toBe(true);
    act(() => {
      useAppStore.getState().setSelectedTeam('spectator');
    });
    expect(useAppStore.getState().openOverlays.oscilloscope).toBe(false);
    expect(useAppStore.getState().openOverlays.positionIndicators).toBe(false);
  });

  it('removes 定位 buttons for 工业相机 and MID-360 雷达 in AlgorithmPeripheralsSection', () => {
    const html = renderToStaticMarkup(
      React.createElement(AlgorithmPeripheralsSection, {
        sensorsStatus: {
          ...DEFAULT_SENSORS_STATUS,
          enabled: true,
          mid360UdpEnabled: true,
        },
        unlocked: true,
        profileId: 'wheel_leg',
        onConfigure: () => {},
      }),
    );
    expect(html).toContain('工业相机');
    expect(html).toContain('MID-360 雷达');
    expect(html).not.toContain('data-sensor-locate-btn');
    expect(html).not.toContain('>定位<');
  });
});

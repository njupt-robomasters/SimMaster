// @vitest-environment jsdom
import React, { act } from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MatchStage, type MatchSnapshot } from '@/contracts';
import { I18nProvider } from '@/i18n';
import { InputAdapter } from '@/input';
import { readEcuManifest } from '@/sim/ecuManifest';
import { DEFAULT_VT13_STATE, useAppStore } from '@/store';

vi.mock('@/app/ArenaViewportController', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/ArenaViewportController')>();
  class MockArenaViewportController {
    mount() {}
    dispose() {}
    syncOrbitMenuMode() {}
    bindArmorHitFeedback() { return () => {}; }
    requestArenaSwitch() {}
    ensureSelectedRobotModel() {}
    applyRenderQuality() {}
    configureIndustrialCamera() {}
    setVideoOrientation() {}
    drawLastFrameToCanvas() { return false; }
    applyPlayerVehicleConfig() { return Promise.resolve(); }
    applyRobotPerformance() {}
  }
  return {
    ...actual,
    ArenaViewportController: MockArenaViewportController,
  };
});

vi.mock('@/app/SimMasterRuntime', async () => {
  const { WebLocalSession } = await import('@/sim/WebLocalSession');
  const session = new WebLocalSession({
    enableWasmWorker: false,
    autoRunLoop: false,
    initialArenaId: 'rmuc2027_7v7',
    initialRobotId: 3,
  });
  return {
    simMasterRuntime: {
      getActiveVisualReadyKey: () => 'rmuc2027_7v7|shenzhen_bay_sports_center_gymnasium',
      beginBackendSwitch: vi.fn(),
      session,
      multiplayer: {
        getSnapshot: () => ({
          localConnectionPath: 'local-host',
          status: 'idle',
          members: [],
          directory: [],
          allowJoin: true,
          publicVisible: true,
        }),
        subscribe: () => () => {},
        kickMember: vi.fn(),
        setMemberAdmin: vi.fn(),
      },
    },
  };
});

import { ArenaViewport } from '@/ui/ArenaViewport';
import { ControlHintStrip } from '@/ui/common/ControlHintStrip';
import { Vt13Overlay } from '@/ui/panels/Vt13Overlay';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let hostEl: HTMLDivElement | null = null;
let root: Root | null = null;

async function mount(node: React.ReactElement): Promise<HTMLDivElement> {
  hostEl = document.createElement('div');
  document.body.appendChild(hostEl);
  root = createRoot(hostEl);
  await act(async () => {
    root!.render(<I18nProvider language="zh-CN">{node}</I18nProvider>);
  });
  return hostEl;
}

function firePointer(
  el: Element | Window,
  type: 'pointerdown' | 'pointerup' | 'pointercancel' | 'pointermove' | 'pointerleave',
  init: { button?: number; clientX?: number; clientY?: number; pointerId?: number } = {},
): MouseEvent {
  const ev = new MouseEvent(type, {
    bubbles: type !== 'pointerleave',
    cancelable: true,
    button: init.button ?? 0,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
  });
  Object.defineProperty(ev, 'pointerId', { value: init.pointerId ?? 1 });
  act(() => {
    el.dispatchEvent(ev);
  });
  return ev;
}

function click(el: Element | null): void {
  expect(el).not.toBeNull();
  act(() => {
    el!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

function enableMcuCapabilities(): void {
  useAppStore.getState().patchCapabilities({
    localEngineConnected: true,
    availableMcuBackends: ['qemu'], canUseOpenOcd: true,
  });
}

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  if (typeof globalThis.ResizeObserver === 'undefined') {
    (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  useAppStore.getState().resetStore();
  useAppStore.getState().setLanguage('zh-CN');
});

afterEach(() => {
  vi.restoreAllMocks();
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  if (hostEl) {
    hostEl.remove();
    hostEl = null;
  }
  useAppStore.getState().resetStore();
});

describe('VT13 RemoteDock Auto-Display, Collapse Tab, Momentary/Latch & MCU Input Guard', () => {
  it('tracks the current ECU in the VT13 body and the read-only MCU footer without changing direct controls', async () => {
    enableMcuCapabilities();
    const { robotCatalog, setRobotCatalog } = useAppStore.getState();
    setRobotCatalog(robotCatalog.map(robot => {
      const path = resolve(__dirname, '../../../../../assets/robots', robot.profileId, 'local/ecu.json');
      return { ...robot, local: readEcuManifest(JSON.parse(readFileSync(path, 'utf8'))) };
    }));
    useAppStore.setState({ screen: 'arena', controlSource: 'mcu', selectedTeam: 'red', selectedRobotId: 3,
      selectedProfileId: 'wheel_leg', cameraMode: 1 });
    const container = await mount(<>
      <Vt13Overlay isOpen />
      <ControlHintStrip context="arena" cameraMode={1} isMcuMode />
    </>);
    const caption = (id: string) => container.querySelector(`[data-vt13-label="${id}"]`)?.textContent;
    const bindings = () => Array.from(container.querySelectorAll('[data-hint-chip="firmware"]'), el => el.textContent);
    expect(caption('fn1')).toBe('跳跃');
    expect(caption('pause')).toBe('站立/腿高');
    expect(caption('trigger')).toBe('推杆供弹');
    expect(caption('fn2')).toBe('视觉');
    expect(['C', 'N', 'S'].map(caption)).toEqual(['失能', '使能', '预转']);
    expect(bindings()).toEqual(expect.arrayContaining(['V站立', 'WASD移动', 'Z/X/C腿高', 'E跳跃', '左键发射']));
    expect(container.querySelector('button[data-hint-chip="firmware"]')).toBeNull();
    for (const id of ['player-settings', 'supply', 'exchange', 'vt13']) {
      expect(container.querySelector(`button[data-hint-chip="${id}"]`)).not.toBeNull();
    }
    expect(container.querySelector('[data-vt13-dock]')!.textContent).not.toContain('WASD');
    act(() => useAppStore.getState().setSelectedProfileId('tunnel_sentry'));
    expect(caption('fn1')).toBe('测试');
    expect(caption('pause')).toBe('退出测试');
    expect(bindings()).toEqual(expect.arrayContaining(['WASD移动', 'R掉头', '右键视觉']));
    expect(bindings().join()).not.toMatch(/站立|腿高|跳跃|折叠/);

    await act(async () => root!.render(<I18nProvider language="en-US">
      <Vt13Overlay isOpen />
      <ControlHintStrip context="arena" cameraMode={2} isMcuMode />
    </I18nProvider>));
    expect(caption('fn1')).toBe('Test');
    expect(bindings()).toContain('LMBFire');
    await act(async () => root!.render(<I18nProvider language="zh-CN">
      <ControlHintStrip context="arena" cameraMode={1} hasFold />
    </I18nProvider>));
    expect(bindings()).toEqual([]);
    expect(container.textContent).toContain('E折叠');
    expect(container.textContent).toContain('Q展开');
    expect(container.querySelector('[data-hint-chip="vt13"]')).toBeNull();
  });

  it('auto-shows VT13 expanded in MCU mode for logged-in robot, resets + re-opens on robot/profile switch, auto-hides on direct/spectator, and keeps MCU input capture enabled when allowDirectControl=false', async () => {
    const driverCtxSpy = vi.spyOn(InputAdapter.prototype, 'setDriverContext');

    enableMcuCapabilities();
    const st = useAppStore.getState();
    st.setScreen('arena');
    st.setArenaId('rmuc2027_7v7');
    st.setSelectedTeam('red');
    st.setSelectedRobotId(3);
    st.setSelectedProfileId('wheel_leg');
    st.patchLobbyRules({ allowDirectControl: false });
    st.setControlSource('direct');

    const container = await mount(
      <>
        <ArenaViewport />
        <Vt13Overlay />
      </>,
    );

    // Direct mode: VT13 dock is NOT shown and allowDirectDrive is false (room forbids direct drive)
    expect(useAppStore.getState().openOverlays.vt13).toBe(false);
    expect(container.querySelector('[data-vt13-dock]')).toBeNull();
    expect(container.querySelector('[data-vt13-collapsed-tab]')).toBeNull();
    expect(driverCtxSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ allowDirectDrive: false }),
    );

    // Dirty vt13State prior to entering MCU mode so we prove clean reset on transition
    act(() => {
      useAppStore.getState().patchVt13State({
        leftX: 0.8,
        trigger: true,
        modeSwitch: 'S',
        pressedKeys: { KeyW: true },
      });
    });

    // Switch to MCU mode as logged-in robot -> auto-resets vt13State & auto-opens VT13 expanded!
    act(() => {
      useAppStore.getState().setControlSource('mcu');
    });
    expect(useAppStore.getState().openOverlays.vt13).toBe(true);
    expect(useAppStore.getState().vt13State).toEqual({
      ...DEFAULT_VT13_STATE,
      leds: [true, true, true, true],
      pressedKeys: {},
    });
    expect(container.querySelector('[data-vt13-dock]')).not.toBeNull();

    // Even though lobbyRules.allowDirectControl === false, MCU mode enables viewport capture!
    expect(driverCtxSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ allowDirectDrive: true }),
    );

    // User collapses VT13 and sets custom inputs
    click(container.querySelector('[data-vt13-collapse-btn]'));
    expect(useAppStore.getState().openOverlays.vt13).toBe(false);
    expect(container.querySelector('[data-vt13-collapsed-tab]')).not.toBeNull();
    act(() => {
      useAppStore.getState().patchVt13State({ fn1: true, wheel: 0.5 });
    });

    // Switch robot seat (3 -> 4) -> resets vt13State AND auto-reopens expanded VT13!
    act(() => {
      useAppStore.getState().setSelectedRobotId(4);
    });
    expect(useAppStore.getState().openOverlays.vt13).toBe(true);
    expect(useAppStore.getState().vt13State.fn1).toBe(false);
    expect(useAppStore.getState().vt13State.wheel).toBe(0);
    expect(container.querySelector('[data-vt13-dock]')).not.toBeNull();

    // Collapse again, then switch vehicle profile (wheel_leg -> tunnel_sentry) -> resets + re-opens!
    click(container.querySelector('[data-vt13-collapse-btn]'));
    expect(useAppStore.getState().openOverlays.vt13).toBe(false);
    act(() => {
      useAppStore.getState().patchVt13State({ pause: true });
      useAppStore.getState().setSelectedProfileId('tunnel_sentry');
    });
    expect(useAppStore.getState().openOverlays.vt13).toBe(true);
    expect(useAppStore.getState().vt13State.pause).toBe(false);

    // Switch back to direct -> auto-hides VT13 and collapsed tab
    act(() => {
      useAppStore.getState().setControlSource('direct');
    });
    expect(useAppStore.getState().openOverlays.vt13).toBe(false);
    expect(container.querySelector('[data-vt13-dock]')).toBeNull();
    expect(container.querySelector('[data-vt13-collapsed-tab]')).toBeNull();

    // Re-enter MCU -> auto-opens again; then switch to spectator -> auto-hides completely
    act(() => {
      useAppStore.getState().setControlSource('mcu');
    });
    expect(useAppStore.getState().openOverlays.vt13).toBe(true);
    act(() => {
      useAppStore.getState().setSelectedTeam('spectator');
    });
    expect(useAppStore.getState().openOverlays.vt13).toBe(false);
    expect(container.querySelector('[data-vt13-dock]')).toBeNull();
    expect(container.querySelector('[data-vt13-collapsed-tab]')).toBeNull();
  });

  it('collapses VT13 to centered VT13 ▴ tab, re-expands on click, and stops pointerDown propagation on both dock & tab', async () => {
    enableMcuCapabilities();
    const st = useAppStore.getState();
    st.setScreen('arena');
    st.setSelectedTeam('red');
    st.setSelectedRobotId(3);
    st.setControlSource('mcu');
    st.openOverlay('vt13');

    const parentPointerDownSpy = vi.fn();
    const container = await mount(
      <div onPointerDown={parentPointerDownSpy}>
        <Vt13Overlay />
      </div>,
    );

    // Expanded dock renders bottom-center with 收起 ▾ collapse button and stops pointerDown propagation
    const dock = container.querySelector<HTMLElement>('[data-vt13-dock]');
    expect(dock).not.toBeNull();
    expect(dock!.style.bottom).toBe('44px');
    expect(container.querySelector('[data-vt13-collapse-btn]')?.textContent).toContain('收起 ▾');

    firePointer(dock!, 'pointerdown', { button: 0 });
    expect(parentPointerDownSpy).not.toHaveBeenCalled();

    // Click 收起 ▾ -> collapses to centered VT13 ▴ tab
    click(container.querySelector('[data-vt13-collapse-btn]'));
    expect(useAppStore.getState().openOverlays.vt13).toBe(false);
    expect(container.querySelector('[data-vt13-dock]')).toBeNull();

    const collapsedTab = container.querySelector<HTMLButtonElement>('[data-vt13-collapsed-tab]');
    expect(collapsedTab).not.toBeNull();
    expect(collapsedTab!.textContent?.trim()).toBe('VT13 ▴');
    expect(collapsedTab!.className).toContain('left-1/2');
    expect(collapsedTab!.className).toContain('bottom-[44px]');

    // pointerDown on collapsed tab stops propagation (never triggers viewport pointer lock)
    firePointer(collapsedTab!, 'pointerdown', { button: 0 });
    expect(parentPointerDownSpy).not.toHaveBeenCalled();

    // Clicking VT13 ▴ re-expands VT13
    click(collapsedTab);
    expect(useAppStore.getState().openOverlays.vt13).toBe(true);
    expect(container.querySelector('[data-vt13-dock]')).not.toBeNull();
    expect(container.querySelector('[data-vt13-collapsed-tab]')).toBeNull();
  });

  it('supports momentary left-press + release, right-click amber latch on Trigger/Fn1/Fn2/Pause & wheel, reset center, and all 4 LEDs lit by default when powered ON', async () => {
    // 1. Default catalog state has all 4 LEDs lit when powered ON
    expect(DEFAULT_VT13_STATE.power).toBe(true);
    expect(DEFAULT_VT13_STATE.leds).toEqual([true, true, true, true]);
    expect(DEFAULT_VT13_STATE.modeSwitch).toBe('N');

    const container = await mount(<Vt13Overlay isOpen={true} />);

    // Verify all 4 LEDs are lit (#5AF0C8) when powered ON
    const leds = Array.from(container.querySelectorAll<SVGCircleElement>('[data-vt13-led]'));
    expect(leds).toHaveLength(4);
    for (const led of leds) {
      expect(led.getAttribute('data-vt13-led-lit')).toBe('true');
      expect(led.getAttribute('fill')).toBe('#5AF0C8');
    }

    const triggerBtn = container.querySelector('[data-vt13-control="btn_Trigger"]')!;
    const fn1Btn = container.querySelector('[data-vt13-control="btn_Fn1"]')!;
    const fn2Btn = container.querySelector('[data-vt13-control="btn_Fn2"]')!;
    const pauseBtn = container.querySelector('[data-vt13-control="btn_Pause"]')!;
    const wheelTrack = container.querySelector('[data-vt13-control="wheel_track"]')!;
    const svg = container.querySelector<SVGSVGElement>('[data-vt13-svg]')!;
    vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 432, 288));

    // 2. Momentary left-press + release on btn_Trigger
    firePointer(triggerBtn, 'pointerdown', { button: 0 });
    expect(useAppStore.getState().vt13State.trigger).toBe(true);
    expect(triggerBtn.getAttribute('data-vt13-latched')).toBeNull();
    firePointer(triggerBtn, 'pointerup', { button: 0 });
    expect(useAppStore.getState().vt13State.trigger).toBe(false);

    // Momentary left-press on btn_Fn1 released cleanly when pointer leaves dock
    const dock = container.querySelector('[data-vt13-dock]')!;
    firePointer(fn1Btn, 'pointerdown', { button: 0 });
    expect(useAppStore.getState().vt13State.fn1).toBe(true);
    firePointer(dock, 'pointerleave');
    expect(useAppStore.getState().vt13State.fn1).toBe(false);

    // 3. Right-click amber latch on btn_Fn1 -> stays true after pointerup & pointerleave, amber highlight (#AA5F1B / #FFBD58)
    firePointer(fn1Btn, 'pointerdown', { button: 2 });
    expect(useAppStore.getState().vt13State.fn1).toBe(true);
    expect(fn1Btn.getAttribute('data-vt13-latched')).toBe('true');
    const fn1InnerCircle = fn1Btn.querySelectorAll('circle')[2];
    expect(fn1InnerCircle.getAttribute('fill')).toBe('#AA5F1B');
    expect(fn1InnerCircle.getAttribute('stroke')).toBe('#FFBD58');

    firePointer(fn1Btn, 'pointerup', { button: 2 });
    firePointer(dock, 'pointerleave');
    expect(useAppStore.getState().vt13State.fn1).toBe(true);

    // Right-click again unlatches btn_Fn1
    firePointer(fn1Btn, 'pointerdown', { button: 2 });
    expect(useAppStore.getState().vt13State.fn1).toBe(false);
    expect(fn1Btn.getAttribute('data-vt13-latched')).toBeNull();

    // Right-click amber latch on btn_Trigger, btn_Fn2, btn_Pause, and scroll wheel
    firePointer(triggerBtn, 'pointerdown', { button: 2 });
    firePointer(fn2Btn, 'pointerdown', { button: 2 });
    firePointer(pauseBtn, 'pointerdown', { button: 2 });
    firePointer(wheelTrack, 'pointerdown', { button: 2, clientX: 132, clientY: 13 });
    firePointer(svg, 'pointerup', { button: 2, clientX: 132, clientY: 13 });

    expect(useAppStore.getState().vt13State.trigger).toBe(true);
    expect(useAppStore.getState().vt13State.fn2).toBe(true);
    expect(useAppStore.getState().vt13State.pause).toBe(true);
    expect(useAppStore.getState().vt13State.wheel).toBeCloseTo(1, 2);
    expect(wheelTrack.getAttribute('data-vt13-latched')).toBe('true');

    // No unnecessary refresh/reset icon button in the VT13 title bar
    expect(container.querySelector('[data-vt13-reset-btn]')).toBeNull();

    // Toggling power OFF clears all latches & turns all 4 LEDs dark (#0c141d)
    click(container.querySelector('[data-vt13-control="btn_power"]'));
    expect(useAppStore.getState().vt13State.power).toBe(false);
    expect(triggerBtn.getAttribute('data-vt13-latched')).toBeNull();
    expect(wheelTrack.getAttribute('data-vt13-latched')).toBeNull();
    for (const led of Array.from(container.querySelectorAll<SVGCircleElement>('[data-vt13-led]'))) {
      expect(led.getAttribute('data-vt13-led-lit')).toBe('false');
      expect(led.getAttribute('fill')).toBe('#0c141d');
    }
  });

  it('reconciles latched btn_Pause on external resets, stays operable in cameras 3/4/5, hides collapsed tab in countdown/settlement, and ignores right-click header drag', async () => {
    enableMcuCapabilities();
    const st = useAppStore.getState();
    st.setScreen('arena');
    st.setSelectedTeam('red');
    st.setSelectedRobotId(3);
    st.setControlSource('mcu');
    st.setCameraMode(3);
    st.openOverlay('vt13');

    const parentWheelSpy = vi.fn();
    const container = await mount(
      <div onWheel={parentWheelSpy}>
        <Vt13Overlay />
      </div>,
    );

    const pauseBtn = container.querySelector('[data-vt13-control="btn_Pause"]')!;
    const dock = container.querySelector<HTMLElement>('[data-vt13-dock]')!;
    const dragHandle = container.querySelector<HTMLElement>('[data-vt13-drag-handle]')!;

    // Right-click latch btn_Pause in camera 3
    firePointer(pauseBtn, 'pointerdown', { button: 2 });
    expect(useAppStore.getState().vt13State.pause).toBe(true);
    expect(pauseBtn.getAttribute('data-vt13-latched')).toBe('true');

    // External reset clears vt13State.pause -> local latch must clear so left-click never deadlocks
    act(() => {
      useAppStore.getState().patchVt13State({ pause: false });
    });
    expect(pauseBtn.getAttribute('data-vt13-latched')).toBeNull();
    firePointer(pauseBtn, 'pointerdown', { button: 0 });
    expect(useAppStore.getState().vt13State.pause).toBe(true);
    firePointer(pauseBtn, 'pointerup', { button: 0 });
    expect(useAppStore.getState().vt13State.pause).toBe(false);

    // Wheel on dock does not bubble to viewport; right-click on header handle does not drag dock
    act(() => {
      dock.dispatchEvent(new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY: 100 }));
    });
    expect(parentWheelSpy).not.toHaveBeenCalled();
    firePointer(dragHandle, 'pointerdown', { button: 2, clientX: 200, clientY: 200 });
    firePointer(window, 'pointermove', { button: 2, clientX: 350, clientY: 350 });
    expect(dock.style.left).toBe('50%');

    // Collapsing VT13 shows tab in cameras 3/4/5, but hides tab completely during Countdown5s & Settlement
    click(container.querySelector('[data-vt13-collapse-btn]'));
    expect(container.querySelector('[data-vt13-collapsed-tab]')).not.toBeNull();
    const baseSnap: MatchSnapshot = {
      sequence: 1, resetSequence: 1, arenaId: 'rmuc2027_7v7', stage: MatchStage.Countdown5s,
      phaseRemainingSeconds: 5, elapsedSeconds: 0, redGold: 0, blueGold: 0, redBaseHp: 5000, blueBaseHp: 5000,
      redOutpostHp: 1500, blueOutpostHp: 1500, redScore: 0, blueScore: 0, redControl: 0, blueControl: 0,
      winnerTeam: 0, winReasonCode: 0, currentRound: 1, totalRounds: 1, robots: [], territories: [],
      rune: {
        angleRad: 0, direction: 1, redStage: 0, blueStage: 0, redLitMask: 0, blueLitMask: 0,
        redRemainingSec: 0, blueRemainingSec: 0, isLarge: false, isStopped: true,
      },
      customUiGraphics: [], muzzleSpeedMps: 25,
    };
    act(() => { useAppStore.getState().setMatchSnapshot(baseSnap); });
    expect(container.querySelector('[data-vt13-collapsed-tab]')).toBeNull();
    act(() => { useAppStore.getState().setMatchSnapshot({ ...baseSnap, stage: MatchStage.Settlement }); });
    expect(container.querySelector('[data-vt13-collapsed-tab]')).toBeNull();
    act(() => { useAppStore.getState().setMatchSnapshot({ ...baseSnap, stage: MatchStage.InProgress }); });
    expect(container.querySelector('[data-vt13-collapsed-tab]')).not.toBeNull();
  });
});

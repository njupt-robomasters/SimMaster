// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlayerActionKind } from '@/contracts';
import { DEFAULT_TOUCH_SENSITIVITY, InputAdapter } from '@/input';
import {
  ALL_MOBILE_CONTROL_IDS,
  BUILTIN_COMPACT_PRESET_ID,
  BUILTIN_FOUR_FINGER_PRESET_ID,
  MobileTouchLayoutStore,
  clampDragPctToViewport,
  resolveWidgetViewportRect,
} from '../MobileTouchLayoutConfig';
import { MobileTouchControls } from '../MobileTouchControls';
import { TouchLayoutEditor } from '../TouchLayoutEditor';
import { TouchLayoutStore } from '../TouchLayoutStore';
import { createMemoryStorage, dispatchPointer, mockElementRect } from './touchFixtures';

// React 19 act environment flag for jsdom
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('MobileTouchControls & TouchLayoutEditor — DOM Multi-Touch Isolation & Interactive Editing', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
  });

  it('shows the tablet camera button only when another camera is available', () => {
    const adapter = new InputAdapter({ isLoggedInPlayer: true, allowExtraCameras: false });
    act(() => root.render(<MobileTouchControls inputAdapter={adapter} />));
    const camera = () => container.querySelector('[data-touch-id="btn-camera"]');
    expect(camera()).toBeNull();
    act(() => adapter.setDriverContext({ isLoggedInPlayer: false }));
    expect(camera()).not.toBeNull();
    act(() => adapter.setDriverContext({ isLoggedInPlayer: true, allowExtraCameras: true }));
    expect(camera()).not.toBeNull();
  });

  it('strictly isolates multi-touch pointerIds across stick, aim pad, fire, and auto-aim simultaneously', () => {
    const storage = createMemoryStorage();
    const layoutStore = new MobileTouchLayoutStore(storage);
    layoutStore.setAimSensitivity(1.5);
    const adapter = new InputAdapter({ touchSensitivity: DEFAULT_TOUCH_SENSITIVITY });

    act(() => {
      root.render(
        <MobileTouchControls
          inputAdapter={adapter}
          layoutStore={layoutStore}
          stickMode="fixed"
          viewportSize={{ width: 844, height: 390 }}
          robotCapabilities={{ canJump: true, hasFold: false, hasLegs: true }}
        />,
      );
    });

    const stickEl = container.querySelector('[data-touch-id="move-stick"]')!;
    const aimEl = container.querySelector('[data-touch-id="aim-pad"]')!;
    const fireEl = container.querySelector('[data-touch-id="btn-fire"]')!;
    const autoAimEl = container.querySelector('[data-touch-id="btn-autoaim"]')!;

    expect(stickEl).toBeTruthy();
    expect(aimEl).toBeTruthy();
    expect(fireEl).toBeTruthy();
    expect(autoAimEl).toBeTruthy();

    mockElementRect(stickEl, { left: 40, top: 140, width: 120, height: 120 });

    // Finger 1 (id=1): Move stick top-right (exceeding radius -> clamped)
    act(() => {
      dispatchPointer(stickEl, 'pointerdown', { pointerId: 1, clientX: 100, clientY: 200 });
      dispatchPointer(stickEl, 'pointermove', { pointerId: 1, clientX: 220, clientY: 80 });
    });
    expect(stickEl.querySelector('[data-stick-direction-ring="active"]')).toBeTruthy();

    // Finger 2 (id=2): Swipe right aim pad by (+20, -10) with 1.5x sensitivity
    act(() => {
      dispatchPointer(aimEl, 'pointerdown', { pointerId: 2, clientX: 500, clientY: 200 });
      dispatchPointer(aimEl, 'pointermove', { pointerId: 2, clientX: 520, clientY: 190 });
    });

    // Finger 3 (id=3): Hold Fire; Finger 4 (id=4): Hold Auto-Aim
    act(() => {
      dispatchPointer(fireEl, 'pointerdown', { pointerId: 3 });
      dispatchPointer(autoAimEl, 'pointerdown', { pointerId: 4 });
    });

    // Stray pointerId=99 tries to interfere with stick, aim, and fire -> MUST BE IGNORED
    act(() => {
      dispatchPointer(stickEl, 'pointerup', { pointerId: 99, clientX: 100, clientY: 200 });
      dispatchPointer(aimEl, 'pointermove', { pointerId: 99, clientX: 900, clientY: 900 });
      dispatchPointer(fireEl, 'pointerup', { pointerId: 99 });
    });

    const frameAllActive = adapter.poll(1 / 60, 16);
    expect(frameAllActive.moveRight).toBeCloseTo(Math.SQRT1_2, 2);
    expect(frameAllActive.moveForward).toBeCloseTo(Math.SQRT1_2, 2);
    expect(frameAllActive.firePrimary).toBe(true);
    expect(frameAllActive.fireSecondary).toBe(true);
    expect(frameAllActive.gimbalYawDeltaRad).toBeCloseTo(
      20 * 1.5 * DEFAULT_TOUCH_SENSITIVITY,
      6,
    );
    expect(frameAllActive.gimbalPitchDeltaRad).toBeCloseTo(
      10 * 1.5 * DEFAULT_TOUCH_SENSITIVITY,
      6,
    );

    // Release Finger 3 (fire) ONLY -> stick & auto-aim remain active
    act(() => {
      dispatchPointer(fireEl, 'pointerup', { pointerId: 3 });
    });
    const afterFireRelease = adapter.poll(1 / 60, 32);
    expect(afterFireRelease.firePrimary).toBe(false);
    expect(afterFireRelease.fireSecondary).toBe(true);
    expect(afterFireRelease.moveForward).toBeGreaterThan(0.5);

    // Release Finger 1 (stick) -> stick self-centers back to exact (0, 0)
    act(() => {
      dispatchPointer(stickEl, 'pointerup', { pointerId: 1 });
      dispatchPointer(aimEl, 'pointerup', { pointerId: 2 });
      dispatchPointer(autoAimEl, 'pointerup', { pointerId: 4 });
    });
    const idle = adapter.poll(1 / 60, 48);
    expect(idle.moveForward).toBe(0);
    expect(idle.moveRight).toBe(0);
    expect(idle.firePrimary).toBe(false);
    expect(idle.fireSecondary).toBe(false);
    expect(stickEl.querySelector('[data-stick-direction-ring="active"]')).toBeNull();
  });

  it('supports capability-adaptive jump/fold, high/mid/low leg stance, spin, supply O, remote H, and 1s rune hold F (without supercap toggle)', () => {
    vi.useFakeTimers();
    const actions: PlayerActionKind[] = [];
    const adapter = new InputAdapter({
      callbacks: { onAction: (a) => actions.push(a) },
    });
    adapter.setRobotActions('wheel_leg', [
      { id: 'jump', label: '跳跃', kind: 'trigger', defaultKey: 'KeyE' },
      { id: 'leg_low', label: '低腿', kind: 'trigger', defaultKey: 'KeyZ', group: 'stance', initialActive: true },
      { id: 'leg_mid', label: '中腿', kind: 'trigger', defaultKey: 'KeyX', group: 'stance' },
      { id: 'leg_high', label: '高腿', kind: 'trigger', defaultKey: 'KeyC', group: 'stance' },
    ]);
    const layoutStore = new MobileTouchLayoutStore(createMemoryStorage());

    // 1. Wheel-legged capability: Jump + Leg Stance visible, Fold & SuperCap hidden
    act(() => {
      root.render(
        <MobileTouchControls
          inputAdapter={adapter}
          layoutStore={layoutStore}
          viewportSize={{ width: 844, height: 390 }}
          robotCapabilities={{ canJump: true, hasFold: false, hasLegs: true }}
        />,
      );
    });

    const jumpBtn = container.querySelector('[data-touch-id="btn-jump"]')!;
    expect(jumpBtn.getAttribute('aria-label')).toBe('跳跃');
    expect(container.querySelector('[data-touch-id="btn-fold"]')).toBeNull();
    expect(container.querySelector('[data-touch-id="btn-cap"]')).toBeNull();
    expect(container.querySelector('[data-touch-id="btn-stance"]')).toBeTruthy();

    // Test High / Mid / Low leg stance buttons bridged to dynamic robotActions
    act(() => {
      dispatchPointer(container.querySelector('[data-stance="high"]')!, 'pointerdown', {
        pointerId: 10,
      });
    });
    expect(adapter.poll(1 / 60, 16).robotActions).toMatchObject({ leg_high: true, leg_low: false });

    act(() => {
      dispatchPointer(container.querySelector('[data-stance="low"]')!, 'pointerdown', {
        pointerId: 11,
      });
    });
    expect(adapter.poll(1 / 60, 32).robotActions).toMatchObject({ leg_low: true, leg_high: false });

    // Test Spin Top toggle, Supply O, Remote H, Camera cycle
    act(() => {
      dispatchPointer(container.querySelector('[data-touch-id="btn-spin"]')!, 'pointerdown', {
        pointerId: 12,
      });
      dispatchPointer(container.querySelector('[data-touch-id="btn-supply"]')!, 'pointerdown', {
        pointerId: 13,
      });
      dispatchPointer(container.querySelector('[data-touch-id="btn-remote"]')!, 'pointerdown', {
        pointerId: 14,
      });
      dispatchPointer(container.querySelector('[data-touch-id="btn-camera"]')!, 'pointerdown', {
        pointerId: 15,
      });
    });
    expect(adapter.poll(1 / 60, 48).spinTop).toBe(true);
    expect(actions).toEqual(['buy-ammo', 'buy-hp']);
    expect(adapter.getCameraMode()).toBe(2);

    // Test Power Rune 1s hold (early release cancels; 1000ms hold triggers once)
    const runeBtn = container.querySelector('[data-touch-id="btn-rune"]')!;
    act(() => {
      dispatchPointer(runeBtn, 'pointerdown', { pointerId: 16 });
      vi.advanceTimersByTime(450);
      dispatchPointer(runeBtn, 'pointerup', { pointerId: 16 });
    });
    expect(actions).not.toContain('trigger-power-rune');

    act(() => {
      dispatchPointer(runeBtn, 'pointerdown', { pointerId: 17 });
      vi.advanceTimersByTime(1100);
      dispatchPointer(runeBtn, 'pointerup', { pointerId: 17 });
    });
    expect(actions.filter((a) => a === 'trigger-power-rune')).toHaveLength(1);

    // 2. Folding capability (canJump=false, hasFold=true, hasLegs=false):
    //    btn-jump adapts text to 折叠 -> toggles to 展开, btn-stance hides
    act(() => {
      root.render(
        <MobileTouchControls
          inputAdapter={adapter}
          layoutStore={layoutStore}
          viewportSize={{ width: 844, height: 390 }}
          robotCapabilities={{ canJump: false, hasFold: true, hasLegs: false }}
        />,
      );
    });

    const adaptedFoldBtn = container.querySelector('[data-touch-id="btn-jump"]')!;
    expect(adaptedFoldBtn).toBe(jumpBtn);
    expect(adaptedFoldBtn.getAttribute('aria-label')).toBe('折叠');
    expect(container.querySelector('[data-touch-id="btn-stance"]')).toBeNull();

    act(() => {
      dispatchPointer(adaptedFoldBtn, 'pointerdown', { pointerId: 18 });
    });
    expect(adaptedFoldBtn.getAttribute('aria-label')).toBe('展开');
    expect(adapter.getTouchState().crouchOrFold).toBe(true);
  });

  it('recenters the floating stick on lost capture and cancels held inputs and timers when hidden', () => {
    vi.useFakeTimers();
    const onAction = vi.fn();
    const adapter = new InputAdapter({ callbacks: { onAction } });
    const props = { inputAdapter: adapter, layoutStore: new MobileTouchLayoutStore(null) };
    act(() => root.render(<MobileTouchControls {...props} />));
    const stick = container.querySelector('[data-touch-id="move-stick"]')!;
    const fire = container.querySelector('[data-touch-id="btn-fire"]')!;
    const rune = container.querySelector('[data-touch-id="btn-rune"]')!;
    mockElementRect(stick, { left: 40, top: 140, width: 120, height: 120 });

    act(() => {
      dispatchPointer(stick, 'pointerdown', { pointerId: 0, clientX: 180, clientY: 120 });
      dispatchPointer(fire, 'pointerdown', { pointerId: 1 });
      dispatchPointer(fire, 'pointerdown', { pointerId: 2 });
      dispatchPointer(fire, 'pointercancel', { pointerId: 2 });
      dispatchPointer(rune, 'pointerdown', { pointerId: 3 });
      vi.advanceTimersByTime(975);
    });
    expect((stick.firstElementChild as HTMLElement).style.transform).toBe('translate(24.0px, -24.0px)');
    expect(adapter.getTouchState()).toMatchObject({ moveRight: 0, moveForward: 0, firePrimary: true });
    act(() => dispatchPointer(stick, 'pointermove', { pointerId: 0, clientX: 250, clientY: 176 }));
    expect(adapter.getTouchState().moveRight).toBe(1);
    act(() => dispatchPointer(stick, 'lostpointercapture', { pointerId: 0 }));
    expect(adapter.getTouchState()).toMatchObject({ moveRight: 0, firePrimary: true });
    expect(stick.getAttribute('data-stick-active')).toBe('false');

    act(() => root.render(<MobileTouchControls {...props} visible={false} />));
    act(() => { vi.advanceTimersByTime(1500); });
    expect(onAction).not.toHaveBeenCalled();
    expect(adapter.getTouchState().firePrimary).toBe(false);
    expect(container.firstElementChild).toBeNull();
    act(() => root.render(<MobileTouchControls {...props} />));
    expect(container.querySelector('[data-touch-id="btn-rune"]')?.getAttribute('data-rune-progress')).toBe('0.00');
  });

  it('uses explicit legacy placement without overwriting mobile-only controls or gameplay labels', () => {
    const store = new TouchLayoutStore(null);
    const layoutStore = new MobileTouchLayoutStore(null);
    store.updateWidget('btn-fire', { xPct: 0.4, opacity: 0.6, label: 'custom' });
    layoutStore.updateWidget('btn-remote', { opacity: 0.52 });
    act(() => root.render(
      <MobileTouchControls inputAdapter={new InputAdapter()} store={store} layoutStore={layoutStore} />,
    ));
    const fire = container.querySelector<HTMLElement>('[data-touch-id="btn-fire"]')!;
    const remote = container.querySelector<HTMLElement>('[data-touch-id="btn-remote"]')!;
    expect(fire.style.opacity).toBe('0.6');
    expect(fire.getAttribute('aria-label')).toBe('开火');
    expect(remote.style.opacity).toBe('0.52');
    act(() => store.updateWidget('btn-fire', { visible: false }));
    expect(container.querySelector('[data-touch-id="btn-fire"]')).toBeNull();
    expect(remote.isConnected).toBe(true);
  });

  it('supports TouchLayoutEditor drag clamping, preset switching, visibility toggle, scale/sensitivity tuning & reset', () => {
    const storage = createMemoryStorage();
    const layoutStore = new MobileTouchLayoutStore(storage);
    const onClose = vi.fn();

    act(() => {
      root.render(
        <TouchLayoutEditor
          open
          onClose={onClose}
          layoutStore={layoutStore}
          viewportSize={{ width: 740, height: 360 }}
        />,
      );
    });

    // Switch preset via 1-click pill -> 四指进阶
    const fourFingerBtn = container.querySelector(
      `[data-preset-id="${BUILTIN_FOUR_FINGER_PRESET_ID}"]`,
    )!;
    act(() => {
      fourFingerBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(layoutStore.getActivePreset().id).toBe(BUILTIN_FOUR_FINGER_PRESET_ID);

    // Switch preset via 1-click pill -> 小屏紧凑
    const compactBtn = container.querySelector(
      `[data-preset-id="${BUILTIN_COMPACT_PRESET_ID}"]`,
    )!;
    act(() => {
      compactBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(layoutStore.getActivePreset().id).toBe(BUILTIN_COMPACT_PRESET_ID);

    // Drag fire button violently off the top-right edge -> stays strictly clamped inside 740x360!
    const fireWidget = container.querySelector('[data-editor-widget-id="btn-fire"]')!;
    const initialRect = resolveWidgetViewportRect(
      layoutStore.getActivePreset().widgets['btn-fire'],
      740,
      360,
    );

    act(() => {
      dispatchPointer(fireWidget, 'pointerdown', {
        pointerId: 5,
        clientX: initialRect.cx,
        clientY: initialRect.cy,
      });
      dispatchPointer(fireWidget, 'pointermove', {
        pointerId: 5,
        clientX: 4000,
        clientY: -2000,
      });
      dispatchPointer(fireWidget, 'pointerup', { pointerId: 5 });
    });

    const clampedRect = resolveWidgetViewportRect(
      layoutStore.getActivePreset().widgets['btn-fire'],
      740,
      360,
    );
    expect(clampedRect.left).toBeGreaterThanOrEqual(0);
    expect(clampedRect.top).toBeGreaterThanOrEqual(0);
    expect(clampedRect.right).toBeLessThanOrEqual(740);
    expect(clampedRect.bottom).toBeLessThanOrEqual(360);

    // Verify helper clamps drag percentages consistently for 844x390 too
    const clampedDrag = clampDragPctToViewport('move-stick', -2, 5, 1.5, 844, 390, true);
    const checkRect = resolveWidgetViewportRect(
      {
        ...layoutStore.getActivePreset().widgets['move-stick'],
        xPct: clampedDrag.xPct,
        yPct: clampedDrag.yPct,
        scale: 1.5,
      },
      844,
      390,
    );
    expect(checkRect.left).toBeGreaterThanOrEqual(0);
    expect(checkRect.bottom).toBeLessThanOrEqual(390);

    // Hide the selected fire button via toggle button
    const toggleVisBtn = container.querySelector('[data-action="toggle-visible"]')!;
    act(() => {
      toggleVisBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(layoutStore.getActivePreset().widgets['btn-fire'].visible).toBe(false);

    // Toggle snap-to-grid off
    const snapBtn = container.querySelector('[data-action="toggle-snap"]')!;
    act(() => {
      snapBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(layoutStore.getSnapToGrid()).toBe(false);

    // Reset default restores visibility and coordinates cleanly
    const resetBtn = container.querySelector('[data-action="reset-default"]')!;
    act(() => {
      resetBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(layoutStore.getActivePreset().widgets['btn-fire'].visible).toBe(true);

    // Clicking 完成 closes editor
    const doneBtn = container.querySelector('[data-action="done"]')!;
    act(() => {
      doneBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Escape key also closes editor cleanly
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('updates widget scale (0.7x-1.5x), opacity, and aim sensitivity via editor range sliders and keeps rendered DOM rects in-bounds on 844x390, 1024x768, and 740x360', () => {
    const storage = createMemoryStorage();
    const layoutStore = new MobileTouchLayoutStore(storage);
    const adapter = new InputAdapter();

    act(() => {
      root.render(
        <TouchLayoutEditor
          open
          onClose={() => {}}
          layoutStore={layoutStore}
          viewportSize={{ width: 844, height: 390 }}
        />,
      );
    });

    const setRangeValue = (input: HTMLInputElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    };

    const scaleInput = container.querySelector('input[aria-label="按键大小"]') as HTMLInputElement;
    const opacityInput = container.querySelector('input[aria-label="按键透明度"]') as HTMLInputElement;
    const sensInput = container.querySelector('input[aria-label="瞄准灵敏度"]') as HTMLInputElement;

    act(() => {
      setRangeValue(scaleInput, '1.45');
      setRangeValue(opacityInput, '0.65');
      setRangeValue(sensInput, '1.85');
    });

    expect(layoutStore.getActivePreset().widgets['btn-fire'].scale).toBeCloseTo(1.45, 2);
    expect(layoutStore.getActivePreset().widgets['btn-fire'].opacity).toBeCloseTo(0.65, 2);
    expect(layoutStore.getAimSensitivity()).toBeCloseTo(1.85, 2);

    // Push multiple controls to extreme corners at 1.5x scale, then mount MobileTouchControls across 3 landscape sizes
    act(() => {
      layoutStore.updateWidget('btn-fire', { xPct: 1, yPct: 1, scale: 1.5 });
      layoutStore.updateWidget('move-stick', { xPct: 0, yPct: 1, scale: 1.5 });
      layoutStore.updateWidget('aim-pad', { xPct: 1, yPct: 0, scale: 1.5 });
    });

    for (const vp of [
      { width: 844, height: 390 },
      { width: 1024, height: 768 },
      { width: 740, height: 360 },
    ]) {
      act(() => {
        root.render(
          <MobileTouchControls
            inputAdapter={adapter}
            layoutStore={layoutStore}
            viewportSize={vp}
            robotCapabilities={{ canJump: true, hasFold: true, hasLegs: true }}
          />,
        );
      });

      const rendered = container.querySelectorAll('[data-touch-id]');
      expect(container.querySelector('[data-touch-id="btn-cap"]')).toBeNull();
      expect(rendered.length).toBe(ALL_MOBILE_CONTROL_IDS.filter((id) => id !== 'btn-cap').length);
      for (const el of Array.from(rendered)) {
        const left = Number(el.getAttribute('data-rect-left'));
        const top = Number(el.getAttribute('data-rect-top'));
        const right = Number(el.getAttribute('data-rect-right'));
        const bottom = Number(el.getAttribute('data-rect-bottom'));
        expect(left).toBeGreaterThanOrEqual(0);
        expect(top).toBeGreaterThanOrEqual(0);
        expect(right).toBeLessThanOrEqual(vp.width);
        expect(bottom).toBeLessThanOrEqual(vp.height);
      }
    }
  });

  it('blocks tablet stance and driving toggle taps while observing in camera modes 3, 4, and 5', () => {
    const adapter = new InputAdapter({ initialCameraMode: 1, isLoggedInPlayer: true, robotActiveOnline: true });
    adapter.setRobotActions('wheel_leg', [
      { id: 'leg_low', label: '低腿', kind: 'trigger', defaultKey: 'KeyZ', group: 'stance' },
      { id: 'leg_mid', label: '中腿', kind: 'trigger', defaultKey: 'KeyX', group: 'stance', initialActive: true },
      { id: 'leg_high', label: '高腿', kind: 'trigger', defaultKey: 'KeyC', group: 'stance' },
    ]);
    act(() => {
      root.render(
        <MobileTouchControls
          inputAdapter={adapter}
          robotCapabilities={{ canJump: true, hasFold: true, hasLegs: true }}
        />,
      );
    });
    const highBtn = Array.from(container.querySelectorAll('[data-touch-id="btn-stance"] button'))
      .find((b) => b.textContent?.includes('高'))!;
    const spinBtn = container.querySelector('[data-touch-id="btn-spin"]')!;
    expect(highBtn).toBeTruthy();

    for (const mode of [3, 4, 5] as const) {
      act(() => adapter.setCameraMode(mode));
      act(() => {
        dispatchPointer(highBtn, 'pointerdown', { pointerId: 30 + mode });
        dispatchPointer(spinBtn, 'pointerdown', { pointerId: 40 + mode });
      });
      expect(adapter.getRobotActionState()).toMatchObject({ leg_mid: true, leg_high: false });
      expect(adapter.poll(1 / 60, 200 + mode * 16).spinTop).toBe(false);
    }

    act(() => adapter.setCameraMode(1));
    act(() => dispatchPointer(highBtn, 'pointerdown', { pointerId: 50 }));
    expect(adapter.poll(1 / 60, 300).robotActions).toMatchObject({ leg_high: true, leg_mid: false });
  });
});

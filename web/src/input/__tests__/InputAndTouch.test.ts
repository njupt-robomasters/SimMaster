import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_KEY_BINDINGS,
  NATIVE_KEY_BINDINGS,
  type CameraMode,
  type LegStance,
  type PlayerActionKind,
} from '@/contracts';
import {
  DEFAULT_MOUSE_SENSITIVITY,
  DEFAULT_TOUCH_SENSITIVITY,
  InputAdapter,
  OfficialMouseSensitivity,
  ViewportMouseCapturePolicy,
  ViewportPointerButtonState,
  type MouseButtonState,
} from '@/input';
import {
  ALL_TOUCH_CONTROL_IDS,
  BUILTIN_CLAW_PRESET_ID,
  BUILTIN_DEFAULT_PRESET_ID,
  TOUCH_LAYOUT_STORAGE_KEY,
  TouchLayoutStore,
  buildDefaultLandscapeWidgets,
  type StorageLike,
} from '@/ui/mobile/TouchLayoutStore';

function createMemoryStorage(): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem(key: string) {
      return data.has(key) ? data.get(key)! : null;
    },
    setItem(key: string, value: string) {
      data.set(key, value);
    },
    removeItem(key: string) {
      data.delete(key);
    },
  };
}

describe('InputAdapter — Native Keybinds, Driving Mode Gate, Sensitivity & Pointer Capture', () => {
  it('handles native driving keybinds: WASD, Shift CCW / Ctrl CW spin, E jump/fold, Q unfold, Z/X/C stances', () => {
    const stances: LegStance[] = [];
    const folds: boolean[] = [];
    const adapter = new InputAdapter({
      callbacks: {
        onLegStanceChange: (s) => stances.push(s),
        onFoldChange: (f) => folds.push(f),
      },
    });

    // W + D + Shift (Spin CCW = +1) + E (Jump & Fold latch)
    adapter.injectKeyDown('KeyW', 0);
    adapter.injectKeyDown('KeyD', 0);
    adapter.injectKeyDown('ShiftLeft', 0);
    adapter.injectKeyDown('KeyE', 0);

    const frameCcw = adapter.poll(1 / 60, 16);
    expect(frameCcw.moveForward).toBe(1);
    expect(frameCcw.moveRight).toBe(1);
    expect(frameCcw.spinTop).toBe(true);
    expect(frameCcw.spinDirection).toBe(1);
    expect(frameCcw.jump).toBe(true);
    expect(frameCcw.wantFold).toBe(true);
    expect(frameCcw.crouchOrFold).toBe(true);
    expect(frameCcw.freeFlyUp).toBe(0);
    expect(folds).toEqual([true]);

    // Release Shift & E, press Ctrl (Spin CW = -1) & Q (Unfold) & Z/X/C stances
    adapter.injectKeyUp('ShiftLeft');
    adapter.injectKeyUp('KeyE');
    adapter.injectKeyDown('ControlLeft', 20);
    adapter.injectKeyDown('KeyQ', 20);
    adapter.injectKeyDown('KeyZ', 20);

    const frameCw = adapter.poll(1 / 60, 32);
    expect(frameCw.spinTop).toBe(true);
    expect(frameCw.spinDirection).toBe(-1);
    expect(frameCw.wantFold).toBe(false);
    expect(frameCw.legStance).toBe('low');

    adapter.injectKeyDown('KeyC', 40);
    const frameHigh = adapter.poll(1 / 60, 48);
    expect(frameHigh.legStance).toBe('high');
    expect(stances).toEqual(['low', 'high']);
    expect(folds).toEqual([true, false]);

    adapter.injectKeyUp('KeyW');
    adapter.injectKeyUp('KeyD');
    adapter.injectKeyUp('ControlLeft');
    adapter.injectKeyUp('KeyQ');
    adapter.injectKeyUp('KeyZ');
    adapter.injectKeyUp('KeyC');

    const idle = adapter.poll(1 / 60, 64);
    expect(idle.moveForward).toBe(0);
    expect(idle.spinTop).toBe(false);
    expect(idle.spinDirection).toBe(0);
    expect(idle.jump).toBe(false);
  });

  it('honors Space rebind for Jump, custom spinTop rebind, and keyboard superCap -> boostCap', () => {
    expect(DEFAULT_KEY_BINDINGS.jump).toBe('KeyE');
    expect(DEFAULT_KEY_BINDINGS.spinTop).toBe('ShiftLeft');

    // Rebinding Jump to Space must fire jump + jumpJustPressed (and NOT revert to KeyE)
    const adapter = new InputAdapter({
      robotCapabilities: { canJump: true, hasFold: false, hasLegs: true },
      keyBindings: {
        jump: 'Space',
        spinTop: 'KeyQ',
        superCap: 'KeyV',
      },
    });

    adapter.injectKeyDown('KeyE', 0);
    const oldKeyFrame = adapter.poll(1 / 60, 16);
    expect(oldKeyFrame.jump).toBe(false);
    expect(oldKeyFrame.jumpJustPressed).toBe(false);
    adapter.injectKeyUp('KeyE');

    adapter.injectKeyDown('Space', 20);
    const spaceJumpFrame = adapter.poll(1 / 60, 32);
    expect(spaceJumpFrame.jump).toBe(true);
    expect(spaceJumpFrame.jumpJustPressed).toBe(true);
    adapter.injectKeyUp('Space');

    // Custom spinTop rebind (KeyQ) drives CCW spinTop
    adapter.injectKeyDown('KeyQ', 40);
    const spinFrame = adapter.poll(1 / 60, 48);
    expect(spinFrame.spinTop).toBe(true);
    expect(spinFrame.spinDirection).toBe(1);
    adapter.injectKeyUp('KeyQ');

    // Keyboard superCap rebind (KeyV) drives boostCap when driving, blocked in Mode 3
    adapter.injectKeyDown('KeyV', 60);
    const boostFrame = adapter.poll(1 / 60, 64);
    expect(boostFrame.boostCap).toBe(true);

    adapter.injectKeyDown('Digit3', 70);
    const cam3Frame = adapter.poll(1 / 60, 80);
    expect(cam3Frame.boostCap).toBe(false);

    adapter.injectKeyDown('Digit1', 90);
    adapter.injectKeyUp('KeyV');
    const releasedFrame = adapter.poll(1 / 60, 96);
    expect(releasedFrame.boostCap).toBe(false);
  });

  it('clears all 7 extended keybind overrides when setKeyBindings restores defaults or omits extended keys', () => {
    const adapter = new InputAdapter({
      robotCapabilities: { canJump: false, hasFold: true, hasLegs: false },
    });

    adapter.setKeyBindings({
      spinTopCcw: 'KeyB',
      spinTopCw: 'KeyV',
      fold: 'KeyG',
      unfold: 'KeyT',
      legLow: 'Digit6',
      legMiddle: 'Digit7',
      legHigh: 'Digit8',
    });

    // Verify custom overrides work before reset
    adapter.injectKeyDown('KeyV', 0);
    expect(adapter.poll(1 / 60, 16).spinDirection).toBe(-1);
    adapter.injectKeyUp('KeyV');
    adapter.injectKeyDown('KeyG', 20);
    expect(adapter.getWantFold()).toBe(true);
    adapter.injectKeyUp('KeyG');

    // Calling setKeyBindings with DEFAULT_KEY_BINDINGS (which omits extended keys) MUST clear all 7 overrides!
    adapter.setKeyBindings({ ...DEFAULT_KEY_BINDINGS });
    expect(adapter.getKeyBindings()).toMatchObject({
      spinTopCcw: NATIVE_KEY_BINDINGS.spinTopCcw,
      spinTopCw: NATIVE_KEY_BINDINGS.spinTopCw,
      fold: NATIVE_KEY_BINDINGS.fold,
      unfold: NATIVE_KEY_BINDINGS.unfold,
      legLow: NATIVE_KEY_BINDINGS.legLow,
      legMiddle: NATIVE_KEY_BINDINGS.legMiddle,
      legHigh: NATIVE_KEY_BINDINGS.legHigh,
    });

    // Old custom keys no longer trigger; native keys (ControlLeft CW, KeyQ unfold) work again
    adapter.injectKeyDown('KeyV', 40);
    expect(adapter.poll(1 / 60, 56).spinDirection).toBe(0);
    adapter.injectKeyUp('KeyV');
    adapter.injectKeyDown('ControlLeft', 60);
    expect(adapter.poll(1 / 60, 76).spinDirection).toBe(-1);
    adapter.injectKeyUp('ControlLeft');
    adapter.injectKeyDown('KeyQ', 80);
    expect(adapter.getWantFold()).toBe(false);
    adapter.injectKeyUp('KeyQ');
  });

  it('COMPLETELY blocks robot driving/firing/spin/jump in Camera Modes 3/4/5 and maps Shift/Ctrl to FreeFly Up/Down', () => {
    const modes: CameraMode[] = [];
    const adapter = new InputAdapter({
      callbacks: { onCameraModeChange: (m) => modes.push(m) },
    });

    for (const modeKey of ['Digit3', 'Digit4', 'Digit5'] as const) {
      adapter.injectKeyDown(modeKey, 0);
      adapter.injectKeyDown('KeyW', 0);
      adapter.injectKeyDown('ShiftLeft', 0);
      adapter.injectKeyDown('KeyE', 0);
      adapter.injectMouseButton(0, true);
      adapter.injectMouseButton(2, true);

      const frame = adapter.poll(1 / 60, 16);
      expect(frame.moveForward).toBe(1); // Passes through for camera pan/fly!
      expect(frame.freeFlyUp).toBe(1); // Shift = Camera Up/ZoomOut!
      expect(frame.firePrimary).toBe(false); // Blocked!
      expect(frame.fireSecondary).toBe(false); // Blocked!
      expect(frame.spinTop).toBe(false); // Blocked!
      expect(frame.spinDirection).toBe(0);
      expect(frame.jump).toBe(false); // Blocked!

      adapter.injectKeyUp('ShiftLeft');
      adapter.injectKeyDown('ControlLeft', 20);
      const downFrame = adapter.poll(1 / 60, 32);
      expect(downFrame.freeFlyUp).toBe(-1); // Ctrl = Camera Down!
      adapter.injectKeyUp('ControlLeft');
      adapter.injectKeyUp('KeyW');
      adapter.injectKeyUp('KeyE');
      adapter.injectMouseButton(0, false);
      adapter.injectMouseButton(2, false);
    }

    expect(modes).toEqual([3, 4, 5]);
  });

  it('suppresses accidental shot on LMB capture click and enforces Two-Stage ESC', () => {
    let settingsOpened = 0;
    let locked = false;
    const adapter = new InputAdapter({
      callbacks: {
        onOpenSettings: () => {
          settingsOpened += 1;
        },
        onPointerLockChange: (v) => {
          locked = v;
        },
      },
    });

    // Click LMB to acquire capture -> MUST NOT fire on that click!
    adapter.injectMouseButton(0, true, true);
    expect(locked).toBe(true);
    const clickFrame = adapter.poll(1 / 60, 16);
    expect(clickFrame.firePrimary).toBe(false);

    // Release LMB, then press again while already captured -> NOW fires!
    adapter.injectMouseButton(0, false);
    adapter.poll(1 / 60, 32);
    adapter.injectMouseButton(0, true);
    const shotFrame = adapter.poll(1 / 60, 48);
    expect(shotFrame.firePrimary).toBe(true);

    // 1st ESC while captured releases capture ONLY (does NOT open settings/Pause Rail!)
    adapter.injectKeyDown('Escape', 64);
    expect(locked).toBe(false);
    expect(settingsOpened).toBe(0);

    // 2nd ESC when not captured toggles Settings / Pause Rail!
    adapter.injectKeyDown('Escape', 80);
    expect(settingsOpened).toBe(1);
  });

  it('supports native single-source hotkeys P/O/H/F1/Y/N/F11/Tab, wheel zoom, and 1s F-key rune hold', () => {
    const actions: PlayerActionKind[] = [];
    const events: string[] = [];
    const progressEvents: number[] = [];

    const adapter = new InputAdapter({
      callbacks: {
        onAction: (a) => actions.push(a),
        onRuneHoldProgress: (p) => progressEvents.push(p),
        onCycleSpectatorTarget: () => events.push('tab'),
        onOpenPlayerSettings: () => events.push('player-settings'),
        onConfirm: () => events.push('confirm'),
        onCancel: () => events.push('cancel'),
        onToggleFullscreen: () => events.push('fullscreen'),
        onWheelZoom: (d) => events.push(`wheel:${d}`),
      },
    });

    // Release F early -> must NOT trigger rune
    adapter.injectKeyDown('KeyF', 100);
    adapter.poll(1 / 60, 600);
    expect(actions).not.toContain('trigger-power-rune');
    adapter.injectKeyUp('KeyF');
    expect(adapter.getRuneHoldProgress(700)).toBe(0);

    // Hold F full 1000ms -> triggers once
    adapter.injectKeyDown('KeyF', 1000);
    adapter.poll(1 / 60, 1500);
    expect(actions).toEqual([]);
    adapter.poll(1 / 60, 2005);
    adapter.poll(1 / 60, 2500);
    expect(actions).toEqual(['trigger-power-rune']);
    expect(progressEvents.some((p) => p >= 1)).toBe(true);
    adapter.injectKeyUp('KeyF');

    // Quick edge actions & modal/UI hotkeys
    adapter.injectKeyDown('KeyO', 3000);
    adapter.injectKeyDown('KeyH', 3000);
    adapter.injectKeyDown('F1', 3000);
    adapter.injectKeyDown('KeyR', 3000);
    adapter.injectKeyDown('KeyP', 3000);
    adapter.injectKeyDown('KeyY', 3000);
    adapter.injectKeyDown('KeyN', 3000);
    adapter.injectKeyDown('F11', 3000);
    adapter.injectKeyDown('Tab', 3000);
    adapter.injectKeyDown('KeyO', 3010, true); // repeat ignored
    adapter.injectWheel(2);

    expect(actions).toEqual([
      'trigger-power-rune',
      'buy-ammo',
      'buy-hp',
      'confirm-respawn',
      'upright-robot',
    ]);
    expect(events).toEqual(['player-settings', 'confirm', 'cancel', 'fullscreen', 'tab', 'wheel:2']);
    expect(adapter.poll(1 / 60, 3020).wheelDelta).toBe(2);
  });

  it('tracks live mouse buttons (L/M/R), OfficialMouseSensitivity curve, and mouse + touch fusion', () => {
    const eval60 = OfficialMouseSensitivity.evaluate(36, 60, 60);
    const eval120 = OfficialMouseSensitivity.evaluate(36, 120, 120);
    const evalDrop = OfficialMouseSensitivity.evaluate(36, 120, 40);
    expect(eval60.effectiveDegPerPixel).toBeCloseTo(0.6 * 0.36, 6);
    expect(eval120.effectiveDegPerPixel).toBeCloseTo(eval60.effectiveDegPerPixel * 0.5, 6);
    expect(evalDrop.effectiveDegPerPixel).toBeCloseTo(eval120.effectiveDegPerPixel, 6);

    const btnState = new ViewportPointerButtonState();
    btnState.markCaptureEnteredByLeftButton();
    btnState.sync(true, false, 'left-pressed', true);
    expect(btnState.consumeLeftFireInput()).toBe(false);
    btnState.sync(false, false, 'left-released', true);
    btnState.sync(true, false, 'left-pressed', true);
    expect(btnState.consumeLeftFireInput()).toBe(true);

    expect(ViewportMouseCapturePolicy.isDrivingCameraMode(1)).toBe(true);
    expect(ViewportMouseCapturePolicy.isDrivingCameraMode(2)).toBe(true);
    expect(ViewportMouseCapturePolicy.isDrivingCameraMode(3)).toBe(false);
    expect(ViewportMouseCapturePolicy.isDrivingCameraMode(4)).toBe(false);
    expect(ViewportMouseCapturePolicy.isDrivingCameraMode(5)).toBe(false);

    const snapshots: MouseButtonState[] = [];
    const adapter = new InputAdapter({
      callbacks: {
        onMouseButtonsChange: (b) => snapshots.push(b),
      },
    });

    adapter.injectMouseButton(0, true);
    adapter.injectMouseButton(1, true);
    adapter.injectMouseButton(2, true);
    expect(adapter.getMouseButtons()).toEqual({ left: true, middle: true, right: true });
    expect(snapshots).toHaveLength(3);

    adapter.injectKeyDown('KeyW', 0);
    adapter.setTouchState({ moveForward: 0.7, moveRight: -0.6, spinTop: true, jump: true });
    adapter.injectMouseDelta(10, -5);
    adapter.addTouchAimDelta(5, 10);

    const frame = adapter.poll(1 / 60, 16);
    expect(frame.moveForward).toBe(1);
    expect(frame.moveRight).toBeCloseTo(-0.6, 5);
    expect(frame.firePrimary).toBe(true);
    expect(frame.fireSecondary).toBe(true);
    expect(frame.spinTop).toBe(true);
    expect(frame.jump).toBe(true);
    expect(frame.gimbalYawDeltaRad).toBeCloseTo(
      10 * DEFAULT_MOUSE_SENSITIVITY + 5 * DEFAULT_TOUCH_SENSITIVITY,
      6,
    );
    expect(frame.gimbalPitchDeltaRad).toBeCloseTo(
      5 * DEFAULT_MOUSE_SENSITIVITY - 10 * DEFAULT_TOUCH_SENSITIVITY,
      6,
    );

    const next = adapter.poll(1 / 60, 32);
    expect(next.gimbalYawDeltaRad).toBe(0);
    expect(next.gimbalPitchDeltaRad).toBe(0);

    adapter.setSuspended(true);
    expect(adapter.getMouseButtons()).toEqual({ left: false, middle: false, right: false });
    const suspendedFrame = adapter.poll(1 / 60, 48);
    expect(suspendedFrame.moveForward).toBe(0);
    expect(suspendedFrame.firePrimary).toBe(false);
  });

  it('enforces A/D and W/S last-key-wins opposing-key resolution (zero deadlock) and defaults wheel-leg stance to low', () => {
    const adapter = new InputAdapter();
    expect(adapter.getLegStance()).toBe('low');

    // Hold A (-1), press D while holding A -> +1 (no deadlock!), release D -> immediately reverts to -1
    adapter.injectKeyDown('KeyA', 0);
    expect(adapter.poll(1 / 60, 16).moveRight).toBe(-1);
    adapter.injectKeyDown('KeyD', 20);
    expect(adapter.poll(1 / 60, 32).moveRight).toBe(1);
    adapter.injectKeyDown('KeyA', 35, true); // OS key repeat on older key must NOT steal priority
    expect(adapter.poll(1 / 60, 48).moveRight).toBe(1);
    adapter.injectKeyUp('KeyD');
    expect(adapter.poll(1 / 60, 64).moveRight).toBe(-1);
    adapter.injectKeyUp('KeyA');
    expect(adapter.poll(1 / 60, 80).moveRight).toBe(0);

    // Hold W (+1), press S -> -1, release S -> reverts to +1; diagonal W+D still gives (+1, +1)
    adapter.injectKeyDown('KeyW', 100);
    adapter.injectKeyDown('KeyS', 110);
    expect(adapter.poll(1 / 60, 120).moveForward).toBe(-1);
    adapter.injectKeyUp('KeyS');
    adapter.injectKeyDown('KeyD', 125);
    const diag = adapter.poll(1 / 60, 136);
    expect(diag.moveForward).toBe(1);
    expect(diag.moveRight).toBe(1);
  });

  it('syncs multi-button pointer mask at top of pointerdown/pointermove/mousemove/pointerup/pointercancel, absorbs uncaptured RMB capture click before auto-aim, dual-dispatches KeyF VT13 bit 9, and clears all state on blur/visibilitychange', () => {
    const lockChanges: boolean[] = [];
    const vt13Masks: number[] = [];
    const actions: PlayerActionKind[] = [];
    const runeProgress: number[] = [];

    const adapter = new InputAdapter({
      callbacks: {
        onPointerLockChange: (locked) => lockChanges.push(locked),
        onVt13KeysChange: (mask) => vt13Masks.push(mask),
        onAction: (a) => actions.push(a),
        onRuneHoldProgress: (p) => runeProgress.push(p),
      },
    });

    // Build minimal DOM event target stubs (works cleanly in node vitest environment)
    const winListeners = new Map<string, Set<EventListener>>();
    const docListeners = new Map<string, Set<EventListener>>();
    const targetListeners = new Map<string, Set<EventListener>>();
    const makeEmitter = (map: Map<string, Set<EventListener>>) => ({
      addEventListener: (type: string, fn: EventListener) => {
        if (!map.has(type)) map.set(type, new Set());
        map.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: EventListener) => {
        map.get(type)?.delete(fn);
      },
      dispatch: (type: string, ev: Record<string, unknown>) => {
        for (const fn of map.get(type) ?? []) fn(ev as unknown as Event);
      },
    });
    const winStub = makeEmitter(winListeners);
    const docStub = {
      ...makeEmitter(docListeners),
      hidden: false,
      pointerLockElement: null as unknown,
      exitPointerLock: vi.fn(() => {
        docStub.pointerLockElement = null;
      }),
      documentElement: null as unknown,
    };
    const canvasStub = {
      ...makeEmitter(targetListeners),
      requestPointerLock: vi.fn(() => {
        docStub.pointerLockElement = canvasStub;
        docStub.dispatch('pointerlockchange', {});
      }),
    };
    docStub.documentElement = canvasStub;

    adapter.attach(
      canvasStub as unknown as HTMLElement,
      winStub as unknown as Window,
      docStub as unknown as Document,
    );

    // 1. Uncaptured RMB click acquires pointer lock ONLY and absorbs the capturing press (no premature auto-aim!)
    canvasStub.dispatch('pointerdown', {
      pointerType: 'mouse',
      button: 2,
      buttons: 2,
      pointerId: 1,
      clientX: 100,
      clientY: 100,
      target: canvasStub,
    });
    expect(adapter.isPointerLocked()).toBe(true);
    expect(adapter.getMouseButtons()).toEqual({ left: false, middle: false, right: false });
    expect(adapter.poll(1 / 60, 8).fireSecondary).toBe(false);

    // Release capturing RMB, then press RMB while already locked -> auto-aim activates cleanly!
    winStub.dispatch('pointerup', {
      pointerType: 'mouse',
      button: 2,
      buttons: 0,
      pointerId: 1,
    });
    canvasStub.dispatch('pointerdown', {
      pointerType: 'mouse',
      button: 2,
      buttons: 2,
      pointerId: 1,
      clientX: 100,
      clientY: 100,
      target: canvasStub,
    });
    expect(adapter.getMouseButtons()).toEqual({ left: false, middle: false, right: true });

    // 2. While locked RMB is held, LMB press arrives via pointermove with dx=0, dy=0 (UWP/Chromium multi-button model)
    canvasStub.dispatch('pointermove', {
      pointerType: 'mouse',
      buttons: 3,
      pointerId: 1,
      clientX: 100,
      clientY: 100,
    });
    const firstShot = adapter.poll(1 / 60, 16);
    expect(firstShot.fireSecondary).toBe(true);
    expect(firstShot.firePrimary).toBe(true); // First LMB shot while locked NEVER swallowed!

    // 3. Releasing LMB while holding RMB arrives via mousemove with movementX=0, movementY=0 during pointer lock
    winStub.dispatch('mousemove', { buttons: 2, movementX: 0, movementY: 0 });
    expect(adapter.getMouseButtons()).toEqual({ left: false, middle: false, right: true });
    const afterReleaseLmb = adapter.poll(1 / 60, 32);
    expect(afterReleaseLmb.firePrimary).toBe(false);
    expect(afterReleaseLmb.fireSecondary).toBe(true);

    // 4. pointercancel with button=-1 clears all pressed mouse buttons cleanly
    winStub.dispatch('pointercancel', { pointerType: 'mouse', button: -1, buttons: 0, pointerId: 1 });
    expect(adapter.getMouseButtons()).toEqual({ left: false, middle: false, right: false });

    // 5. KeyF dual-dispatches VT13 bit 9 (0x0200) AND drives 1.0s Power Rune hold without swallowing KeyF
    adapter.injectKeyDown('KeyF', 100);
    expect(adapter.getVt13KeyboardMask() & 0x0200).toBe(0x0200);
    expect(vt13Masks.at(-1)! & 0x0200).toBe(0x0200);
    adapter.poll(1 / 60, 600);
    expect(adapter.getRuneHoldProgress(600)).toBeCloseTo(0.5, 2);
    expect(actions).toEqual([]);

    // 6. Window blur clears ALL held keys, VT13 mask (0), rune hold, mouse buttons, AND releases pointer capture!
    adapter.injectKeyDown('KeyW', 610);
    canvasStub.dispatch('pointerdown', {
      pointerType: 'mouse',
      button: 0,
      buttons: 1,
      pointerId: 2,
      clientX: 100,
      clientY: 100,
      target: canvasStub,
    });
    winStub.dispatch('blur', {});
    expect(adapter.isPointerLocked()).toBe(false);
    expect(docStub.exitPointerLock).toHaveBeenCalled();
    expect(lockChanges.at(-1)).toBe(false);
    expect(adapter.getVt13KeyboardMask()).toBe(0);
    expect(adapter.getRuneHoldProgress(1200)).toBe(0);
    expect(runeProgress.at(-1)).toBe(0);
    expect(adapter.getMouseButtons()).toEqual({ left: false, middle: false, right: false });
    const afterBlur = adapter.poll(1 / 60, 1200);
    expect(afterBlur.moveForward).toBe(0);
    expect(afterBlur.firePrimary).toBe(false);

    // 7. visibilitychange (document.hidden = true) also releases capture & clears keys
    adapter.requestPointerLock();
    adapter.injectKeyDown('KeyD', 1300);
    expect(adapter.isPointerLocked()).toBe(true);
    docStub.hidden = true;
    docStub.dispatch('visibilitychange', {});
    expect(adapter.isPointerLocked()).toBe(false);
    expect(adapter.poll(1 / 60, 1320).moveRight).toBe(0);

    // 8. AutoAimMode 'off' ignores RMB capture & press while NEVER blocking LMB firing
    docStub.hidden = false;
    adapter.setDriverContext({ autoAimMode: 'off' });
    canvasStub.dispatch('pointerdown', {
      pointerType: 'mouse',
      button: 2,
      buttons: 2,
      pointerId: 3,
      clientX: 100,
      clientY: 100,
      target: canvasStub,
    });
    expect(adapter.isPointerLocked()).toBe(false);
    expect(adapter.getMouseButtons().right).toBe(false);
    adapter.injectMouseButton(0, true);
    const offModeShot = adapter.poll(1 / 60, 1340);
    expect(offModeShot.firePrimary).toBe(true);
    expect(offModeShot.fireSecondary).toBe(false);

    adapter.detach();
  });

  it('maps standard dual-stick gamepad input with deadzone filtering', () => {
    const origNavigator = globalThis.navigator;
    const mockGamepad = {
      connected: true,
      axes: [0.0, -0.8, 0.5, 0.0],
      buttons: Array.from({ length: 16 }, (_, idx) => ({
        pressed: idx === 7 || idx === 2 || idx === 5,
        value: idx === 7 ? 0.9 : idx === 2 || idx === 5 ? 1 : 0,
      })),
    };

    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        ...origNavigator,
        getGamepads: vi.fn(() => [mockGamepad]),
      },
    });

    try {
      const adapter = new InputAdapter({ gamepadDeadzone: 0.15, gamepadLookSpeedRadPerSec: 2.0 });
      const frame = adapter.poll(0.05, 100);
      expect(frame.moveForward).toBeGreaterThan(0.7);
      expect(frame.firePrimary).toBe(true);
      expect(frame.spinTop).toBe(true);
      expect(frame.boostCap).toBe(true);
      expect(frame.gimbalYawDeltaRad).toBeGreaterThan(0);
      expect(frame.gimbalPitchDeltaRad).toBeCloseTo(0, 6);
      expect(adapter.getActiveDevice()).toBe('gamepad');

      mockGamepad.axes = [0.06, -0.06, 0.08, 0.05];
      const deadFrame = adapter.poll(0.05, 150);
      expect(deadFrame.moveForward).toBe(0);
      expect(deadFrame.moveRight).toBe(0);
      expect(deadFrame.gimbalYawDeltaRad).toBe(0);
      expect(deadFrame.gimbalPitchDeltaRad).toBe(0);
    } finally {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: origNavigator,
      });
    }
  });
});

describe('TouchLayoutStore', () => {
  it('initializes with ergonomic landscape and claw presets containing all 11 widgets', () => {
    const storage = createMemoryStorage();
    const store = new TouchLayoutStore(storage);

    expect(store.getPresets().map((p) => p.id)).toEqual([
      BUILTIN_DEFAULT_PRESET_ID,
      BUILTIN_CLAW_PRESET_ID,
    ]);
    const active = store.getActivePreset();
    for (const id of ALL_TOUCH_CONTROL_IDS) {
      const w = active.widgets[id];
      expect(w).toBeDefined();
      expect(w.xPct).toBeGreaterThanOrEqual(0.04);
      expect(w.xPct).toBeLessThanOrEqual(0.96);
      expect(w.yPct).toBeGreaterThanOrEqual(0.06);
      expect(w.yPct).toBeLessThanOrEqual(0.94);
      expect(w.scale).toBeGreaterThanOrEqual(0.5);
      expect(w.scale).toBeLessThanOrEqual(2.0);
      expect(w.opacity).toBeGreaterThanOrEqual(0.15);
      expect(w.opacity).toBeLessThanOrEqual(1.0);
    }
  });

  it('persists drag, scale clamping, opacity clamping, visibility, and presets in localStorage key', () => {
    const storage = createMemoryStorage();
    const store1 = new TouchLayoutStore(storage);

    store1.updateWidget('btn-fire', {
      xPct: 1.5,
      yPct: -0.2,
      scale: 3.5,
      opacity: 0.02,
      visible: false,
    });

    const custom = store1.createPreset('竞技三指', true);
    store1.updateWidget('move-stick', { xPct: 0.22, yPct: 0.68, scale: 1.25, opacity: 0.72 });

    expect(storage.data.has(TOUCH_LAYOUT_STORAGE_KEY)).toBe(true);

    const store2 = new TouchLayoutStore(storage);
    expect(store2.getActivePreset().id).toBe(custom.id);
    expect(store2.getActivePreset().name).toBe('竞技三指');

    const fire = store2.getActivePreset().widgets['btn-fire'];
    expect(fire.xPct).toBe(0.96);
    expect(fire.yPct).toBe(0.06);
    expect(fire.scale).toBe(2.0);
    expect(fire.opacity).toBe(0.15);
    expect(fire.visible).toBe(false);

    const stick = store2.getActivePreset().widgets['move-stick'];
    expect(stick.xPct).toBe(0.22);
    expect(stick.yPct).toBe(0.68);
    expect(stick.scale).toBe(1.25);
    expect(stick.opacity).toBe(0.72);

    expect(store2.renamePreset(custom.id, '大赛专用')).toBe(true);
    expect(store2.getActivePreset().name).toBe('大赛专用');
    expect(store2.deletePreset(BUILTIN_DEFAULT_PRESET_ID)).toBe(false);
    expect(store2.deletePreset(custom.id)).toBe(true);
    expect(store2.getActivePreset().id).toBe(BUILTIN_DEFAULT_PRESET_ID);
  });

  it('resets active preset back to factory defaults cleanly', () => {
    const storage = createMemoryStorage();
    const store = new TouchLayoutStore(storage);
    const factory = buildDefaultLandscapeWidgets();

    store.updateWidget('aim-pad', { xPct: 0.5, yPct: 0.3, scale: 1.8, opacity: 0.2, visible: false });
    store.resetActivePresetToDefault();

    expect(store.getActivePreset().widgets['aim-pad']).toEqual(factory['aim-pad']);
  });
});

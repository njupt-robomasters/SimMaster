import { expect, it, vi } from 'vitest';
import { DEFAULT_MOUSE_SENSITIVITY, DEFAULT_TOUCH_SENSITIVITY, InputAdapter } from '../InputAdapter';

it('samples short trigger and jump taps once and drops aborted taps', () => {
  const adapter = new InputAdapter();
  adapter.setTouchState({ jump: true, firePrimary: true }, 'press');
  adapter.setTouchState({ jump: false, firePrimary: false });
  expect(adapter.getTouchState()).toMatchObject({ jump: false, firePrimary: false });
  expect(adapter.poll()).toMatchObject({ jump: true, jumpJustPressed: true, firePrimary: true });
  expect(adapter.poll()).toMatchObject({ jump: false, jumpJustPressed: false, firePrimary: false });
  adapter.setTouchState({ jump: true, firePrimary: true }, 'press');
  adapter.setTouchState({ jump: false, firePrimary: false }, 'cancel');
  expect(adapter.poll()).toMatchObject({ jump: false, firePrimary: false });
  adapter.setTouchState({ firePrimary: true }, 'press');
  expect(adapter.poll().firePrimary).toBe(true);
  expect(adapter.poll().firePrimary).toBe(true);
  adapter.setTouchState({ firePrimary: false });
  expect(adapter.poll().firePrimary).toBe(false);
});

it('clears unfinished touch inputs on loss of driving permission without eating a physical mouse event', () => {
  const adapter = new InputAdapter();
  const changed = vi.fn();
  const unsubscribe = adapter.subscribeTouchAccess(changed);
  adapter.setDriverContext({ isLoggedInPlayer: true, robotActiveOnline: true });
  expect(changed).not.toHaveBeenCalled();
  adapter.setTouchState({ firePrimary: true, moveRight: 1, spinTop: true }, 'press');
  adapter.addTouchAimDelta(30, -20);
  adapter.injectMouseDelta(5, 4);
  adapter.setDriverContext({ robotActiveOnline: false, allowExtraCameras: false });
  expect(adapter.getTouchAccess()).toMatchObject({ drive: false, camera: false });
  expect(changed).toHaveBeenCalledTimes(1);
  adapter.setDriverContext({ robotActiveOnline: true });
  expect(adapter.poll()).toMatchObject({
    moveRight: 0, firePrimary: false, spinTop: false, mouseDxPx: 5, mouseDyPx: 4,
    gimbalYawDeltaRad: 5 * DEFAULT_MOUSE_SENSITIVITY,
  });
  unsubscribe();
  adapter.setSuspended(true);
  expect(changed).toHaveBeenCalledTimes(2);
});

it('maps an overview swipe to pan, keeps spectator look in other cameras and clears unsampled touch deltas', () => {
  const adapter = new InputAdapter({ initialCameraMode: 4, isLoggedInPlayer: false });
  adapter.addTouchAimDelta(35, 25, true);
  expect(adapter.poll()).toMatchObject({ topDownPanDeltaPx: { x: 35, y: 25 }, gimbalYawDeltaRad: 0 });
  expect(adapter.poll().topDownPanDeltaPx).toBeUndefined();
  adapter.addTouchAimDelta(80, 5, true);
  adapter.resetTouchState();
  expect(adapter.poll().topDownPanDeltaPx).toBeUndefined();
  adapter.addTouchAimDelta(10, -10);
  expect(adapter.poll().gimbalPitchDeltaRad).toBeCloseTo(10 * DEFAULT_TOUCH_SENSITIVITY);
  adapter.setCameraMode(5);
  adapter.addTouchAimDelta(10, -30);
  expect(adapter.poll().gimbalPitchDeltaRad).toBeCloseTo(30 * DEFAULT_TOUCH_SENSITIVITY);
});

it('runs one power rune hold clock across touch and physical keys and cancels on reset', () => {
  const onAction = vi.fn();
  const adapter = new InputAdapter({ callbacks: { onAction } });
  adapter.setTouchRuneHeld(true, 0);
  adapter.injectKeyDown('KeyF', 150);
  adapter.injectKeyUp('KeyF');
  adapter.poll(0.01, 999);
  expect(onAction).not.toHaveBeenCalled();
  adapter.poll(0.01, 1000);
  adapter.poll(0.01, 2000);
  expect(onAction.mock.calls).toEqual([['trigger-power-rune']]);
  adapter.setTouchRuneHeld(false);
  adapter.setTouchRuneHeld(true, 2100);
  adapter.resetTouchState();
  adapter.poll(0.01, 4000);
  expect(onAction).toHaveBeenCalledTimes(1);
  adapter.injectKeyDown('KeyF', 4100);
  adapter.setTouchRuneHeld(true, 4200);
  adapter.resetTouchState();
  adapter.poll(0.01, 5100);
  expect(onAction).toHaveBeenCalledTimes(2);
});

it('applies sensitivity and inversion at event time even if preferences change before the frame', () => {
  const adapter = new InputAdapter({ touchSensitivity: 0.012 });
  adapter.addTouchAimDelta(5, 10);
  adapter.setSensitivity({ touchSensitivity: 0.01, invertYaw: true, invertPitch: true });
  adapter.addTouchAimDelta(1, 5);
  const frame = adapter.poll();
  expect(frame.gimbalYawDeltaRad).toBeCloseTo(0.05);
  expect(frame.gimbalPitchDeltaRad).toBeCloseTo(-0.07);
  expect(frame).toMatchObject({ mouseDxPx: 6, mouseDyPx: 15 });
});

// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_TOUCH_SENSITIVITY, InputAdapter, type RobotInputCapabilities } from '@/input';
import { MobileTouchControls } from '../MobileTouchControls';
import { dispatchPointer, mockElementRect } from './touchFixtures';

const viewportSize = { width: 844, height: 390 };
const legs = { canJump: true, hasLegs: true, hasFold: false };
const folding = { canJump: false, hasLegs: false, hasFold: true };
let host: HTMLDivElement;
let root: Root;
let input: InputAdapter;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  input = new InputAdapter();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function show(caps: RobotInputCapabilities = legs, visible = true, canActivatePowerRune = false) {
  act(() => {
    root.render(
      <MobileTouchControls
        inputAdapter={input} handheld robotCapabilities={caps} visible={visible}
        viewportSize={{ ...viewportSize }} canActivatePowerRune={canActivatePowerRune}
      />,
    );
  });
}
function find(id: string) {
  return host.querySelector<HTMLButtonElement>('[data-touch-id="' + id + '"]');
}
function button(id: string) {
  const node = find(id);
  if (!node) throw Error(id);
  return node;
}
function send(id: string, type: Parameters<typeof dispatchPointer>[1], pointerId: number, clientX = 0, clientY = 0) {
  act(() => dispatchPointer(button(id), type, { pointerId, clientX, clientY }));
}
function tap(id: string, pointerId = 10) {
  send(id, 'pointerdown', pointerId);
  send(id, 'pointerup', pointerId);
}

it('lets two thumbs strafe and drag the fire button to aim at the same time', () => {
  show();
  mockElementRect(button('move-stick'), { left: 10, top: 160, width: 140, height: 140 });
  send('move-stick', 'pointerdown', 1, 80, 230);
  send('move-stick', 'pointermove', 1, 155, 230);
  send('btn-fire', 'pointerdown', 2, 750, 300);
  send('btn-fire', 'pointermove', 2, 771, 268);
  expect(button('move-stick').dataset.stickActive).toBe('true');
  expect(button('btn-fire').dataset.pressed).toBe('true');
  expect(input.poll()).toMatchObject({
    moveRight: 1, firePrimary: true, fireSecondary: false,
    gimbalYawDeltaRad: 21 * DEFAULT_TOUCH_SENSITIVITY, gimbalPitchDeltaRad: 32 * DEFAULT_TOUCH_SENSITIVITY,
  });
  send('move-stick', 'lostpointercapture', 1);
  expect(input.poll()).toMatchObject({ moveRight: 0, firePrimary: true });
  send('btn-fire', 'pointerup', 2);
  expect(input.poll().firePrimary).toBe(false);
});

it('gives the swipe pad priority over trigger drift and releases both primary owners independently', () => {
  show();
  send('btn-fire-left', 'pointerdown', 1);
  send('aim-pad', 'pointerdown', 2, 450, 180);
  send('btn-fire', 'pointerdown', 3, 770, 300);
  send('btn-fire', 'pointermove', 3, 780, 275);
  send('aim-pad', 'pointermove', 2, 495, 163);
  send('btn-fire', 'pointerup', 77);
  expect(button('aim-pad').dataset.aimActive).toBe('true');
  expect(input.poll()).toMatchObject({ firePrimary: true, fireSecondary: false, mouseDxPx: 45, mouseDyPx: -17 });
  send('btn-fire-left', 'pointercancel', 1);
  send('aim-pad', 'pointerup', 2);
  send('btn-fire', 'pointermove', 3, 792, 272);
  expect(input.poll()).toMatchObject({ firePrimary: true, mouseDxPx: 12, mouseDyPx: -3 });
  send('btn-fire', 'pointerup', 3);
  expect(input.poll().firePrimary).toBe(false);
  send('btn-fire-left', 'pointerdown', 4);
  send('btn-fire', 'pointerdown', 5);
  send('btn-fire', 'pointerup', 5);
  expect(input.poll().firePrimary).toBe(true);
  send('btn-fire-left', 'lostpointercapture', 4);
  expect(input.poll().firePrimary).toBe(false);
});

it('supports independent three-finger movement, auxiliary fire and swiping while scene props refresh', () => {
  show();
  mockElementRect(button('move-stick'), { left: 10, top: 160, width: 140, height: 140 });
  send('move-stick', 'pointerdown', 7, 80, 230);
  send('move-stick', 'pointermove', 7, 80, 135);
  send('btn-fire-left', 'pointerdown', 8);
  send('aim-pad', 'pointerdown', 9, 500, 140);
  show(legs, true, true);
  send('aim-pad', 'pointermove', 9, 510, 118);
  expect(input.poll()).toMatchObject({ moveForward: 1, firePrimary: true, mouseDxPx: 10, mouseDyPx: -22 });
  send('btn-fire-left', 'pointerup', 8);
  send('aim-pad', 'pointermove', 9, 507, 130);
  expect(input.poll()).toMatchObject({ moveForward: 1, firePrimary: false, mouseDxPx: -3, mouseDyPx: 12 });
});

it('honors equipment, auto-aim and camera restrictions without leaving interrupted holds', () => {
  show();
  expect(find('btn-fold')).toBeNull();
  expect(find('btn-supply')).toBeNull();
  expect(find('btn-remote')).toBeNull();
  tap('btn-stance');
  tap('btn-spin');
  send('btn-autoaim', 'pointerdown', 1);
  send('btn-jump', 'pointerdown', 2);
  expect(input.poll()).toMatchObject({ legStance: 'middle', spinTop: true, jump: true, fireSecondary: true });
  act(() => input.setDriverContext({ autoAimMode: 'off', allowExtraCameras: false }));
  show(folding);
  expect(find('btn-camera')).toBeNull();
  expect(find('btn-autoaim')).toBeNull();
  expect(find('btn-jump')).toBeNull();
  expect(find('btn-stance')).toBeNull();
  expect(input.poll()).toMatchObject({ jump: false, fireSecondary: false });
  send('btn-fold', 'pointerdown', 8);
  send('btn-fold', 'pointercancel', 8);
  expect(input.poll().wantFold).toBe(false);
  tap('btn-fold');
  expect(input.poll().wantFold).toBe(true);
  tap('btn-fold');
  expect(input.poll().wantFold).toBe(false);
});

it('restricts spectators to aiming and camera selection, then requires new fingers on driving again', () => {
  show();
  send('btn-fire', 'pointerdown', 3);
  send('btn-cap', 'pointerdown', 4);
  act(() => input.setDriverContext({ isLoggedInPlayer: false }));
  expect(host.querySelectorAll('[data-touch-id]')).toHaveLength(2);
  expect(find('btn-fire')).toBeNull();
  expect(find('move-stick')).toBeNull();
  tap('btn-camera');
  expect(input.getCameraMode()).toBe(3);
  send('aim-pad', 'pointerdown', 5);
  send('aim-pad', 'pointermove', 5, 20, 1);
  expect(input.poll()).toMatchObject({ mouseDxPx: 20, boostCap: false, firePrimary: false });
  act(() => {
    input.setDriverContext({ isLoggedInPlayer: true });
    input.setCameraMode(1);
  });
  send('btn-fire', 'pointermove', 3, 42, 45);
  expect(input.poll()).toMatchObject({ mouseDxPx: 0, boostCap: false, firePrimary: false });
});

it.each(['hide', 'blur', 'resize', 'suspend', 'reset', 'seat'] as const)('clears controls and rejects stale pointer movement after %s', (reason) => {
  show(legs, true, true);
  tap('btn-spin');
  send('btn-fire', 'pointerdown', 2);
  send('btn-rune', 'pointerdown', 3);
  send('aim-pad', 'pointerdown', 4);
  send('aim-pad', 'pointermove', 4, 12, 10);
  if (reason === 'hide') {
    show(legs, false);
    expect(host.childElementCount).toBe(0);
    show();
  } else if (reason === 'blur' || reason === 'resize') {
    act(() => { window.dispatchEvent(new Event(reason)); });
  } else if (reason === 'suspend') {
    act(() => { input.setSuspended(true); input.setSuspended(false); });
  } else if (reason === 'reset') {
    act(() => input.clearTransientInputs());
  } else {
    act(() => { input.setDriverContext({ robotActiveOnline: false }); input.setDriverContext({ robotActiveOnline: true }); });
  }
  send('aim-pad', 'pointermove', 4, 20, 20);
  expect(input.poll()).toMatchObject({ firePrimary: false, spinTop: false, mouseDxPx: 0, mouseDyPx: 0 });
  expect(input.getRuneHoldProgress(performance.now() + 2000)).toBe(0);
  expect(button('btn-fire').dataset.pressed).toBe('false');
  send('btn-fire', 'pointerdown', 22);
  expect(input.poll().firePrimary).toBe(true);
});

it('aborts a rune hold when permissions disappear and never dispatches the command from a lost pointer', () => {
  const onAction = vi.fn();
  input.setCallbacks({ onAction });
  show(legs, true, true);
  send('btn-rune', 'pointerdown', 1);
  expect(input.getRuneHoldProgress(performance.now() + 500)).toBeGreaterThanOrEqual(0.5);
  show();
  expect(find('btn-rune')).toBeNull();
  input.poll(1 / 60, performance.now() + 1100);
  expect(onAction).not.toHaveBeenCalled();
  show(legs, true, true);
  send('btn-rune', 'pointerdown', 2);
  send('btn-rune', 'lostpointercapture', 2);
  input.poll(1 / 60, performance.now() + 2100);
  expect(onAction).not.toHaveBeenCalled();
});

it('releases outside the button when capture is unavailable without clearing another pointer', () => {
  show();
  send('btn-fire-left', 'pointerdown', 1);
  send('btn-cap', 'pointerdown', 2);
  expect(input.poll()).toMatchObject({ firePrimary: true, boostCap: true });
  act(() => dispatchPointer(document.body, 'pointerup', { pointerId: 1 }));
  expect(input.poll()).toMatchObject({ firePrimary: false, boostCap: true });
  act(() => dispatchPointer(document.body, 'pointercancel', { pointerId: 2 }));
  expect(input.poll().boostCap).toBe(false);
});

it('measures the actual inset stage and invalidates fingers when a notch changes its geometry', () => {
  let measure: () => void = () => { throw Error('ResizeObserver not attached'); };
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { measure = callback; }
    observe() {}
    disconnect() {}
  });
  act(() => root.render(<MobileTouchControls handheld inputAdapter={input} robotCapabilities={legs} />));
  const stage = host.querySelector<HTMLElement>('[data-handheld-preset]')!;
  send('btn-fire', 'pointerdown', 5);
  Object.defineProperties(stage, {
    clientWidth: { value: 915 - 36 - 18 },
    clientHeight: { value: 412 - 12 },
  });
  act(() => measure());
  expect(stage.dataset.viewportWidth).toBe('861');
  expect(stage.dataset.viewportHeight).toBe('400');
  expect(button('btn-fire').dataset.pressed).toBe('false');
  expect(input.poll().firePrimary).toBe(false);
  const bounds = button('btn-fire').style;
  expect(parseFloat(bounds.left) + parseFloat(bounds.width)).toBeLessThan(861);
});

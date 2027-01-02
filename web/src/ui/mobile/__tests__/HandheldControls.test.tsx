// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import type { RobotControllerActionSpec } from '@/contracts';
import { DEFAULT_TOUCH_SENSITIVITY, InputAdapter } from '@/input';
import { MobileTouchControls } from '../MobileTouchControls';
import { dispatchPointer, mockElementRect } from './touchFixtures';

const viewportSize = { width: 844, height: 390 };
const WHEEL_LEG_ACTIONS: readonly RobotControllerActionSpec[] = [
  { id: 'jump', label: { 'zh-CN': '跳跃', 'en-US': 'Jump' }, kind: 'momentary', defaultKey: 'Space', mobileIcon: 'jump' },
  { id: 'leg_low', label: { 'zh-CN': '低腿', 'en-US': 'Low' }, kind: 'trigger', defaultKey: 'KeyZ', mobileIcon: 'leg-low', group: 'stance' },
  { id: 'leg_mid', label: { 'zh-CN': '中腿', 'en-US': 'Mid' }, kind: 'trigger', defaultKey: 'KeyX', mobileIcon: 'leg-mid', group: 'stance', initialActive: true },
  { id: 'leg_high', label: { 'zh-CN': '高腿', 'en-US': 'High' }, kind: 'trigger', defaultKey: 'KeyC', mobileIcon: 'leg-high', group: 'stance' },
];
const FOLD_AND_CUSTOM_ACTIONS: readonly RobotControllerActionSpec[] = [
  {
    id: 'fold',
    label: { 'zh-CN': '折叠', 'en-US': 'Fold' },
    activeLabel: { 'zh-CN': '展开', 'en-US': 'Unfold' },
    kind: 'toggle',
    defaultKey: 'KeyR',
    mobileIcon: 'fold',
  },
  { id: 'flip_arm', label: { 'zh-CN': '翻臂', 'en-US': 'Flip Arm' }, kind: 'momentary', defaultKey: 'KeyG' },
];

let host: HTMLDivElement;
let root: Root;
let input: InputAdapter;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  input = new InputAdapter();
  input.setRobotActions('wheel_leg', WHEEL_LEG_ACTIONS);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function show(visible = true) {
  act(() => {
    root.render(
      <MobileTouchControls
        inputAdapter={input} handheld visible={visible}
        viewportSize={{ ...viewportSize }}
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

it('omits deleted legacy buttons and renders dynamic robot actions cleanly', () => {
  show();
  for (const deleted of ['btn-fire-left', 'btn-cap', 'btn-autoaim', 'btn-jump', 'btn-fold', 'btn-stance', 'btn-rune', 'btn-supply', 'btn-remote']) {
    expect(find(deleted), deleted).toBeNull();
  }
  expect(find('btn-fire')).not.toBeNull();
  expect(find('action:jump')).not.toBeNull();
  expect(find('action:leg_low')).not.toBeNull();
  expect(find('action:leg_mid')?.dataset.pressed).toBe('true');
  expect(find('action:leg_high')).not.toBeNull();
});

it('supports ergonomic right-hand combined Aim+Fire: hold Aim, slide-left for Aim+Fire, slide back, and independent Fire', () => {
  show();
  const fire = button('btn-fire');
  mockElementRect(fire, { left: 680, top: 300, width: 152, height: 74 });
  const aimZone = fire.querySelector<HTMLElement>('[data-fire-zone="aim"]')!;
  const fireZone = fire.querySelector<HTMLElement>('[data-fire-zone="fire"]')!;
  expect(aimZone).not.toBeNull();
  expect(fireZone).not.toBeNull();

  // 1. Press & hold Auto-Aim zone -> engages auto-aim only (fireSecondary=true, firePrimary=false)
  act(() => dispatchPointer(aimZone, 'pointerdown', { pointerId: 1, clientX: 800, clientY: 336 }));
  expect(fire.dataset.aimFireState).toBe('aim');
  expect(input.poll()).toMatchObject({ firePrimary: false, fireSecondary: true, mouseDxPx: 0 });

  // 2. Slide finger left past threshold -> latches Keep Auto-Aim + Fire without injecting stray camera yaw!
  act(() => dispatchPointer(fire, 'pointermove', { pointerId: 1, clientX: 740, clientY: 336 }));
  expect(fire.dataset.aimFireState).toBe('aim-fire');
  expect(input.poll()).toMatchObject({ firePrimary: true, fireSecondary: true, mouseDxPx: 0, mouseDyPx: 0 });

  // 3. Slide back right -> returns to aim-only
  act(() => dispatchPointer(fire, 'pointermove', { pointerId: 1, clientX: 798, clientY: 336 }));
  expect(fire.dataset.aimFireState).toBe('aim');
  expect(input.poll()).toMatchObject({ firePrimary: false, fireSecondary: true });

  // 4. Release -> ends both cleanly
  act(() => dispatchPointer(fire, 'pointerup', { pointerId: 1, clientX: 798, clientY: 336 }));
  expect(fire.dataset.aimFireState).toBe('idle');
  expect(input.poll()).toMatchObject({ firePrimary: false, fireSecondary: false });

  // 5. Press directly on Fire zone -> independent Fire without Auto-Aim + drag to aim!
  act(() => dispatchPointer(fireZone, 'pointerdown', { pointerId: 2, clientX: 710, clientY: 336 }));
  expect(fire.dataset.aimFireState).toBe('fire');
  act(() => dispatchPointer(fire, 'pointermove', { pointerId: 2, clientX: 731, clientY: 304 }));
  expect(input.poll()).toMatchObject({
    firePrimary: true,
    fireSecondary: false,
    gimbalYawDeltaRad: 21 * DEFAULT_TOUCH_SENSITIVITY,
    gimbalPitchDeltaRad: 32 * DEFAULT_TOUCH_SENSITIVITY,
  });
  act(() => dispatchPointer(fire, 'pointerup', { pointerId: 2 }));
  expect(input.poll()).toMatchObject({ firePrimary: false, fireSecondary: false });
});

it('collapses auto-aim half when autoAimMode is off and fires independently anywhere on btn-fire', () => {
  act(() => input.setDriverContext({ autoAimMode: 'off' }));
  show();
  const fire = button('btn-fire');
  expect(fire.dataset.autoaimAvailable).toBe('false');
  expect(fire.querySelector('[data-fire-zone="aim"]')).toBeNull();
  mockElementRect(fire, { left: 750, top: 300, width: 74, height: 74 });
  send('btn-fire', 'pointerdown', 3, 810, 336);
  expect(fire.dataset.aimFireState).toBe('fire');
  expect(input.poll()).toMatchObject({ firePrimary: true, fireSecondary: false });
  send('btn-fire', 'pointerup', 3);
  expect(input.poll()).toMatchObject({ firePrimary: false, fireSecondary: false });
});

it('lets two thumbs strafe and drag the independent fire zone to aim while giving aim-pad priority', () => {
  show();
  mockElementRect(button('move-stick'), { left: 10, top: 160, width: 140, height: 140 });
  mockElementRect(button('btn-fire'), { left: 680, top: 300, width: 152, height: 74 });
  send('move-stick', 'pointerdown', 1, 80, 230);
  send('move-stick', 'pointermove', 1, 155, 230);
  send('aim-pad', 'pointerdown', 2, 450, 180);
  send('btn-fire', 'pointerdown', 3, 705, 336);
  send('btn-fire', 'pointermove', 3, 718, 310);
  send('aim-pad', 'pointermove', 2, 495, 163);
  expect(button('move-stick').dataset.stickActive).toBe('true');
  expect(button('aim-pad').dataset.aimActive).toBe('true');
  expect(input.poll()).toMatchObject({ moveRight: 1, firePrimary: true, fireSecondary: false, mouseDxPx: 45, mouseDyPx: -17 });
  send('aim-pad', 'pointerup', 2);
  send('btn-fire', 'pointermove', 3, 730, 307);
  expect(input.poll()).toMatchObject({ firePrimary: true, mouseDxPx: 12, mouseDyPx: -3 });
  send('move-stick', 'lostpointercapture', 1);
  send('btn-fire', 'pointerup', 3);
  expect(input.poll()).toMatchObject({ moveRight: 0, firePrimary: false });
});

it('routes dynamic momentary, grouped trigger, toggle and custom robot actions via InputAdapter', () => {
  show();
  // Momentary action: jump
  send('action:jump', 'pointerdown', 1);
  expect(button('action:jump').dataset.pressed).toBe('true');
  expect(input.poll().robotActions?.jump).toBe(true);
  send('action:jump', 'pointerup', 1);
  expect(input.poll().robotActions?.jump).toBe(false);

  // Grouped radio trigger actions: leg_low -> leg_high
  tap('action:leg_low', 2);
  expect(button('action:leg_low').getAttribute('aria-pressed')).toBe('true');
  expect(button('action:leg_mid').getAttribute('aria-pressed')).toBe('false');
  expect(input.poll().robotActions).toMatchObject({ leg_low: true, leg_mid: false, leg_high: false });

  // Live robot swap -> new toggle + custom actions replace old ones
  act(() => input.setRobotActions('custom_bot', FOLD_AND_CUSTOM_ACTIONS));
  expect(find('action:jump')).toBeNull();
  expect(find('action:fold')?.textContent).toMatch(/折叠|Fold/);
  expect(find('action:flip_arm')?.textContent).toMatch(/翻臂|Flip Arm/);

  // Toggle action flips state and switches to activeLabel
  tap('action:fold', 3);
  expect(button('action:fold').getAttribute('aria-pressed')).toBe('true');
  expect(button('action:fold').textContent).toMatch(/展开|Unfold/);
  expect(input.poll().robotActions?.fold).toBe(true);

  // Custom momentary action
  send('action:flip_arm', 'pointerdown', 4);
  expect(input.poll().robotActions?.flip_arm).toBe(true);
  send('action:flip_arm', 'pointercancel', 4);
  expect(input.poll().robotActions?.flip_arm).toBe(false);
});

it('restricts spectators to aiming and camera selection, then requires new fingers on driving again', () => {
  show();
  mockElementRect(button('btn-fire'), { left: 680, top: 300, width: 152, height: 74 });
  send('btn-fire', 'pointerdown', 3, 705, 336);
  send('action:jump', 'pointerdown', 4);
  act(() => input.setDriverContext({ isLoggedInPlayer: false }));
  expect(host.querySelectorAll('[data-touch-id]')).toHaveLength(2);
  expect(find('btn-fire')).toBeNull();
  expect(find('move-stick')).toBeNull();
  expect(find('action:jump')).toBeNull();
  tap('btn-camera');
  expect(input.getCameraMode()).toBe(3);
  send('aim-pad', 'pointerdown', 5);
  send('aim-pad', 'pointermove', 5, 20, 1);
  expect(input.poll()).toMatchObject({ mouseDxPx: 20, firePrimary: false });
  act(() => {
    input.setDriverContext({ isLoggedInPlayer: true });
    input.setCameraMode(1);
  });
  send('btn-fire', 'pointermove', 3, 42, 45);
  expect(input.poll()).toMatchObject({ mouseDxPx: 0, firePrimary: false });
});

it.each(['hide', 'blur', 'resize', 'suspend', 'reset', 'seat'] as const)('clears controls and rejects stale pointer movement after %s', (reason) => {
  show(true);
  mockElementRect(button('btn-fire'), { left: 680, top: 300, width: 152, height: 74 });
  tap('btn-spin');
  send('btn-fire', 'pointerdown', 2, 705, 336);
  send('action:jump', 'pointerdown', 3);
  send('aim-pad', 'pointerdown', 4);
  send('aim-pad', 'pointermove', 4, 12, 10);
  if (reason === 'hide') {
    show(false);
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
  expect(input.poll()).toMatchObject({ firePrimary: false, fireSecondary: false, spinTop: false, mouseDxPx: 0, mouseDyPx: 0 });
  expect(input.getRobotActionState().jump).toBe(false);
  expect(button('btn-fire').dataset.pressed).toBe('false');
  mockElementRect(button('btn-fire'), { left: 680, top: 300, width: 152, height: 74 });
  send('btn-fire', 'pointerdown', 22, 705, 336);
  expect(input.poll().firePrimary).toBe(true);
});

it('releases outside the button when capture is unavailable without clearing another pointer', () => {
  show();
  mockElementRect(button('btn-fire'), { left: 680, top: 300, width: 152, height: 74 });
  send('btn-fire', 'pointerdown', 1, 705, 336);
  send('action:jump', 'pointerdown', 2);
  expect(input.poll()).toMatchObject({ firePrimary: true });
  expect(input.getRobotActionState().jump).toBe(true);
  act(() => dispatchPointer(document.body, 'pointerup', { pointerId: 1 }));
  expect(input.poll().firePrimary).toBe(false);
  expect(input.getRobotActionState().jump).toBe(true);
  act(() => dispatchPointer(document.body, 'pointercancel', { pointerId: 2 }));
  expect(input.getRobotActionState().jump).toBe(false);
});

it('measures the actual inset stage and invalidates fingers when a notch changes its geometry', () => {
  let measure: () => void = () => { throw Error('ResizeObserver not attached'); };
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { measure = callback; }
    observe() {}
    disconnect() {}
  });
  act(() => root.render(<MobileTouchControls handheld inputAdapter={input} />));
  const stage = host.querySelector<HTMLElement>('[data-handheld-preset]')!;
  mockElementRect(button('btn-fire'), { left: 680, top: 300, width: 152, height: 74 });
  send('btn-fire', 'pointerdown', 5, 705, 336);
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

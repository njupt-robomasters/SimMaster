import { afterEach, describe, expect, it, vi } from 'vitest';
import { InputAdapter, VT13_KEY_BIT_F } from '@/input';
import { createDomStubs } from './inputDomStubs';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('InputAdapter event order', () => {
  it.each([3, 4, 5] as const)('clears driving edges and routes movement only to camera %i', mode => {
    const onAction = vi.fn();
    const adapter = new InputAdapter({ callbacks: { onAction } });
    adapter.injectKeyDown('KeyW', 0);
    adapter.injectKeyDown('KeyF', 0);
    adapter.injectKeyDown('Digit' + mode, 100);
    expect(adapter.getVt13KeyboardMask()).toBe(0);
    expect(adapter.poll(0.02, 1200).moveForward).toBe(0);
    adapter.injectKeyDown('KeyW', 1300);
    adapter.injectKeyDown('KeyF', 1300);
    adapter.injectMouseButton(0, true);
    expect(adapter.poll(0.02, 2400)).toMatchObject({ moveForward: 1, firePrimary: false });
    expect(adapter.getVt13KeyboardMask()).toBe(0);
    expect(onAction).not.toHaveBeenCalled();
    adapter.injectKeyDown('Digit1');
    adapter.injectKeyDown('KeyW', 2500, true);
    expect(adapter.poll()).toMatchObject({ moveForward: 0, firePrimary: false });
  });

  it('publishes physical keys before rune progress on both press and release', () => {
    class TextField { tagName = 'INPUT'; type = 'text'; }
    vi.stubGlobal('HTMLElement', TextField);
    const events: string[] = [];
    const adapter = new InputAdapter({
      callbacks: {
        onVt13KeysChange: (mask) => events.push(`keys ${mask}`),
        onRuneHoldProgress: (progress) => events.push(`progress ${progress}`),
        onToggleFullscreen: () => events.push('fullscreen'),
      },
    });
    const { attach, winStub } = createDomStubs();
    attach(adapter);
    const target = new TextField();
    const preventDefault = () => events.push('prevent');
    winStub.dispatch('keydown', { code: 'F11', target, preventDefault });
    winStub.dispatch('keydown', { code: 'KeyF', defaultPrevented: true, preventDefault });
    expect(events).toEqual([]);

    winStub.dispatch('keydown', { code: 'KeyF', preventDefault });
    adapter.injectKeyDown('KeyF', 10, true);
    winStub.dispatch('keyup', { code: 'KeyF', target });
    expect(events).toEqual(['prevent', `keys ${VT13_KEY_BIT_F}`, 'progress 0', 'keys 0', 'progress 0']);
    adapter.detach();
  });

  it('shares suspended shortcuts with injected input and respects DOM modifiers and repeats', () => {
    const events: string[] = [];
    const adapter = new InputAdapter({
      callbacks: {
        onOpenSettings: () => events.push('settings'),
        onOpenSupply: () => events.push('supply'),
        onOpenRemoteExchange: () => events.push('exchange'),
        onToggleFullscreen: () => events.push('fullscreen'),
      },
    });
    const { attach, winStub } = createDomStubs();
    attach(adapter);
    adapter.setSuspended(true);
    const preventDefault = () => events.push('prevent');
    winStub.dispatch('keydown', { code: 'KeyO', ctrlKey: true, preventDefault });
    winStub.dispatch('keydown', { code: 'KeyH', metaKey: true, preventDefault });
    winStub.dispatch('keydown', { code: 'Escape', repeat: true, preventDefault });
    adapter.injectKeyDown('KeyO', 0, true);
    expect(events).toEqual([]);

    winStub.dispatch('keydown', { code: 'KeyO', preventDefault });
    adapter.injectKeyDown('KeyH');
    winStub.dispatch('keydown', { code: 'F11', repeat: true, preventDefault });
    adapter.injectKeyDown('Escape');
    expect(events).toEqual(['prevent', 'supply', 'exchange', 'prevent', 'fullscreen', 'settings']);
    adapter.detach();
  });

  it('accepts either side for a left modifier and preserves explicit right-only bindings', () => {
    const adapter = new InputAdapter({ keyBindings: { moveForward: 'ShiftLeft', superCap: 'ShiftLeft' } });
    adapter.injectKeyDown('ShiftRight');
    expect(adapter.poll(1 / 60, 10)).toMatchObject({ moveForward: 1, boostCap: true });
    adapter.injectKeyUp('ShiftRight');
    adapter.setKeyBindings({ moveForward: 'ShiftRight', superCap: 'ShiftRight' });
    adapter.injectKeyDown('ShiftLeft');
    expect(adapter.poll(1 / 60, 20)).toMatchObject({ moveForward: 0, boostCap: false });
    expect(adapter.getVt13KeyboardMask()).toBe(1 << 4);
  });

  it('samples movement before gamepad callbacks and reads camera, touch and boost after them', () => {
    const pad = {
      connected: true,
      axes: [0, 0, 0, 0],
      buttons: Array.from({ length: 10 }, (_, index) => ({ pressed: index === 8 || index === 9, value: 0 })),
    };
    vi.stubGlobal('navigator', { getGamepads: () => [pad] });
    const events: string[] = [];
    const adapter = new InputAdapter({
      callbacks: {
        onOpenSettings: () => {
          events.push('settings');
          adapter.clearTransientInputs();
        },
        onVt13KeysChange: (mask) => events.push(`keys ${mask}`),
        onCameraModeChange: (mode) => events.push(`camera ${mode}`),
      },
    });
    adapter.setTouchState({ firePrimary: true });
    adapter.injectMouseDelta(10, 20);
    adapter.injectKeyDown('KeyW');
    adapter.injectKeyDown('ShiftLeft');
    expect(adapter.poll(1 / 60, 10)).toMatchObject({
      cameraMode: 2, moveForward: 1, spinDirection: 1, boostCap: false, firePrimary: false, mouseDxPx: 0, mouseDyPx: 0,
    });
    expect(events).toEqual(['keys 1', 'keys 17', 'settings', 'keys 0', 'camera 2']);
  });

  it.each(['NotSupportedError', 'TypeError'])('retries raw lock rejection (%s) once and waits for native ownership', async (name) => {
    const changes: boolean[] = [];
    const { attach, requestPointerLock, canvasStub, docStub } = createDomStubs({
      requestPointerLockImpl: (options) => {
        if (options?.unadjustedMovement) return Promise.reject({ name });
        return Promise.resolve();
      },
    });
    const adapter = new InputAdapter({ callbacks: { onPointerLockChange: (locked) => changes.push(locked) } });
    attach(adapter);
    expect(adapter.requestPointerLock()).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(requestPointerLock).toHaveBeenCalledTimes(2);
    expect(requestPointerLock).toHaveBeenNthCalledWith(1, { unadjustedMovement: true });
    expect(requestPointerLock).toHaveBeenNthCalledWith(2);
    expect(adapter.isPointerLocked()).toBe(false);
    expect(changes).toEqual([]);
    docStub.pointerLockElement = canvasStub;
    docStub.dispatch('pointerlockchange', {});
    docStub.dispatch('pointerlockchange', {});
    expect(changes).toEqual([true]);
    adapter.exitPointerLock();
    expect(changes).toEqual([true, false]);
    adapter.detach();
  });

  it('filters acquisition spikes per coalesced sample and drains raw and scaled motion together', () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
    const { attach, winStub } = createDomStubs();
    const adapter = new InputAdapter({ mouseSensitivity: 0.01 });
    attach(adapter);
    adapter.requestPointerLock();
    winStub.dispatch('mousemove', {
      buttons: 3,
      getCoalescedEvents: () => [
        { movementX: 300, movementY: 0 },
        { movementX: 301, movementY: 0 },
        { movementX: 0, movementY: 5 },
      ],
    });
    expect(adapter.poll(1 / 60, 100)).toMatchObject({
      mouseDxPx: 300, mouseDyPx: 5, gimbalYawDeltaRad: 3, gimbalPitchDeltaRad: -0.05,
      firePrimary: true, fireSecondary: true,
    });
    clock.mockReturnValue(220);
    winStub.dispatch('mousemove', { buttons: 0, movementX: 451, movementY: 0 });
    winStub.dispatch('mousemove', { buttons: 0, movementX: 450, movementY: 0, getCoalescedEvents: () => [] });
    expect(adapter.poll(1 / 60, 220)).toMatchObject({
      mouseDxPx: 450, mouseDyPx: 0, gimbalYawDeltaRad: 4.5, firePrimary: false, fireSecondary: false,
    });
    expect(adapter.poll(1 / 60, 240)).toMatchObject({ mouseDxPx: 0, mouseDyPx: 0, gimbalYawDeltaRad: 0 });
    adapter.dispose();
  });

  it('detaches the previous window and canvas before attaching a new viewport', () => {
    const first = createDomStubs();
    const second = createDomStubs();
    const adapter = new InputAdapter();
    first.attach(adapter);
    first.winStub.dispatch('keydown', { code: 'KeyW', preventDefault: vi.fn() });
    second.attach(adapter);
    second.winStub.dispatch('keydown', { code: 'KeyD', preventDefault: vi.fn() });
    const preventDefault = vi.fn();
    first.canvasStub.dispatch('wheel', { deltaY: 200, preventDefault });
    first.winStub.dispatch('keydown', { code: 'KeyW', preventDefault });
    first.winStub.dispatch('blur', {});
    expect(preventDefault).not.toHaveBeenCalled();
    expect(adapter.poll(1 / 60, 20)).toMatchObject({ moveForward: 0, moveRight: 1, wheelDelta: 0 });
    adapter.detach();
  });
});

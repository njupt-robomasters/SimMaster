import { describe, expect, it, vi } from 'vitest';
import type { PlayerActionKind } from '@/contracts';
import { InputAdapter } from '@/input';
import { createDomStubs } from './inputDomStubs';

describe('Pointer button masks and window deactivation', () => {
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

    const { attach, winStub, docStub, canvasStub } = createDomStubs();
    docStub.exitPointerLock.mockImplementation(() => { docStub.pointerLockElement = null; });
    attach(adapter);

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
});

describe('Camera Modes 3/4/5 Drag Continuity (#38)', () => {
  it('keeps spectator drag-look and top-down pan active across repeated setDriverContext and same-mode setCameraMode calls', () => {
    const capturedIds = new Set<number>();
    const setPointerCapture = vi.fn((id: number) => { capturedIds.add(id); });
    const releasePointerCapture = vi.fn((id: number) => { capturedIds.delete(id); });
    const hasPointerCapture = vi.fn((id: number) => capturedIds.has(id));

    const { attach, winStub, canvasStub } = createDomStubs();
    Object.assign(canvasStub, { setPointerCapture, releasePointerCapture, hasPointerCapture });

    const adapter = new InputAdapter({
      initialCameraMode: 3,
      isLoggedInPlayer: false,
      robotActiveOnline: false,
      hasSpectatorFollowTarget: false,
    });
    attach(adapter);

    try {
      // Mode 3 (Broadcast) LMB drag: simulate 40ms HUD sync calling setDriverContext & same-mode setCameraMode mid-drag
      canvasStub.dispatch('pointerdown', {
        pointerType: 'mouse', button: 0, buttons: 1, pointerId: 11,
        clientX: 300, clientY: 200, target: canvasStub,
      });
      expect(setPointerCapture).toHaveBeenCalledWith(11);

      for (let step = 1; step <= 5; step++) {
        adapter.setDriverContext({ hasSpectatorFollowTarget: false });
        adapter.setCameraMode(3);
        canvasStub.dispatch('pointermove', {
          pointerType: 'mouse', buttons: 1, pointerId: 11,
          clientX: 300 + step * 20, clientY: 200 - step * 10,
        });
        const frame = adapter.poll(1 / 60, step * 40);
        expect(frame.isDragLook).toBe(true);
        expect(frame.mouseDxPx).toBe(20);
        expect(frame.mouseDyPx).toBe(-10);
        expect(frame.gimbalYawDeltaRad).not.toBe(0);
        expect(frame.gimbalPitchDeltaRad).not.toBe(0);
      }

      winStub.dispatch('pointerup', {
        pointerType: 'mouse', button: 0, buttons: 0, pointerId: 11,
      });
      expect(releasePointerCapture).toHaveBeenCalledWith(11);

      // Mode 4 (Top-Down) LMB pan across repeated setDriverContext calls
      adapter.setCameraMode(4);
      canvasStub.dispatch('pointerdown', {
        pointerType: 'mouse', button: 0, buttons: 1, pointerId: 12,
        clientX: 400, clientY: 300, target: canvasStub,
      });
      adapter.setDriverContext({ hasSpectatorFollowTarget: false });
      canvasStub.dispatch('pointermove', {
        pointerType: 'mouse', buttons: 1, pointerId: 12,
        clientX: 435, clientY: 315,
      });
      const panFrame = adapter.poll(1 / 60, 240);
      expect(panFrame.topDownPanDeltaPx).toEqual({ x: 35, y: 15 });
      winStub.dispatch('pointerup', {
        pointerType: 'mouse', button: 0, buttons: 0, pointerId: 12,
      });

      // Mode 5 (Free Fly) drag continuity
      adapter.setCameraMode(5);
      canvasStub.dispatch('pointerdown', {
        pointerType: 'mouse', button: 2, buttons: 2, pointerId: 13,
        clientX: 500, clientY: 300, target: canvasStub,
      });
      adapter.setDriverContext({ hasSpectatorFollowTarget: false });
      canvasStub.dispatch('pointermove', {
        pointerType: 'mouse', buttons: 2, pointerId: 13,
        clientX: 470, clientY: 325,
      });
      const freeFrame = adapter.poll(1 / 60, 280);
      expect(freeFrame.mouseDxPx).toBe(-30);
      expect(freeFrame.mouseDyPx).toBe(25);
      winStub.dispatch('pointerup', {
        pointerType: 'mouse', button: 2, buttons: 0, pointerId: 13,
      });
    } finally {
      adapter.detach();
    }
  });

  it('preserves logged-in player camera 3/4/5 drag across context updates while still revoking driving lock/buttons on logout or blur', () => {
    const { attach, winStub, canvasStub } = createDomStubs();
    const adapter = new InputAdapter({
      initialCameraMode: 3,
      isLoggedInPlayer: true,
      robotActiveOnline: true,
      allowDirectDrive: true,
      canActivatePowerRune: true,
    });
    attach(adapter);

    try {
      // Logged-in player dragging in Mode 3: context update (e.g. canActivatePowerRune) must NOT break drag
      canvasStub.dispatch('pointerdown', {
        pointerType: 'mouse', button: 0, buttons: 1, pointerId: 21,
        clientX: 100, clientY: 100, target: canvasStub,
      });
      adapter.setCameraMode(3);
      adapter.setDriverContext({ canActivatePowerRune: false });
      canvasStub.dispatch('pointermove', {
        pointerType: 'mouse', buttons: 1, pointerId: 21,
        clientX: 140, clientY: 115,
      });
      const dragFrame = adapter.poll(1 / 60, 40);
      expect(dragFrame.mouseDxPx).toBe(40);
      expect(dragFrame.mouseDyPx).toBe(15);

      // Window blur must still terminate drag & clear buttons
      winStub.dispatch('blur', {});
      canvasStub.dispatch('pointermove', {
        pointerType: 'mouse', buttons: 1, pointerId: 21,
        clientX: 180, clientY: 130,
      });
      expect(adapter.poll(1 / 60, 80).mouseDxPx).toBe(0);

      // Driving Mode 1 with active pointer lock -> revoking driver context must still release lock & clear buttons
      adapter.setCameraMode(1);
      adapter.requestPointerLock();
      expect(adapter.isPointerLocked()).toBe(true);
      canvasStub.dispatch('pointerdown', {
        pointerType: 'mouse', button: 0, buttons: 1, pointerId: 22,
        clientX: 200, clientY: 200, target: canvasStub,
      });
      expect(adapter.getMouseButtons().left).toBe(true);
      adapter.setDriverContext({ isLoggedInPlayer: false });
      expect(adapter.isPointerLocked()).toBe(false);
      expect(adapter.getMouseButtons().left).toBe(false);

      // In observation cameras (3/4/5), overlay pointerup bubbling to window must NOT pollute viewport buttons,
      // and aux buttons (3/4) must NOT initiate viewport drag.
      adapter.setDriverContext({ isLoggedInPlayer: true, robotActiveOnline: true, allowDirectDrive: true });
      for (const mode of [3, 4, 5] as const) {
        adapter.setCameraMode(mode);
        winStub.dispatch('pointerup', { pointerType: 'mouse', button: 0, buttons: 2, pointerId: 90 });
        expect(adapter.getMouseButtons()).toEqual({ left: false, middle: false, right: false });
        canvasStub.dispatch('pointerdown', {
          pointerType: 'mouse', button: 3, buttons: 8, pointerId: 91,
          clientX: 100, clientY: 100, target: canvasStub,
        });
        canvasStub.dispatch('pointermove', {
          pointerType: 'mouse', buttons: 8, pointerId: 91, clientX: 160, clientY: 130,
        });
        expect(adapter.poll(1 / 60, 120 + mode * 10)).toMatchObject({
          mouseDxPx: 0, mouseDyPx: 0, firePrimary: false, fireSecondary: false,
        });
      }
    } finally {
      adapter.detach();
    }
  });
});

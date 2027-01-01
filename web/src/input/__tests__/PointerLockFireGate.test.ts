import { describe, expect, it } from 'vitest';
import { InputAdapter } from '@/input';
import { createDomStubs } from './inputDomStubs';

describe('PointerLockFireGate — Strict "Lock First, Fire Only on Subsequent Clicks" Gate', () => {
  it('absorbs unlocked FPV LMB click even when requestPointerLock resolves asynchronously while LMB is still held, and fires only on a subsequent locked LMB click', async () => {
    let resolveLock!: () => void;
    const lockChanges: boolean[] = [];

    const { attach, winStub, docStub, canvasStub, requestPointerLock } = createDomStubs({
      requestPointerLockImpl: () =>
        new Promise<void>((resolve) => {
          resolveLock = () => {
            docStub.pointerLockElement = canvasStub;
            docStub.dispatch('pointerlockchange', {});
            resolve();
          };
        }),
    });

    const adapter = new InputAdapter({
      initialCameraMode: 1,
      callbacks: { onPointerLockChange: (l) => lockChanges.push(l) },
    });
    attach(adapter);

    // 1. Unlocked canvas LMB click: requests pointer lock and absorbs the click (0 shots!)
    canvasStub.dispatch('pointerdown', {
      pointerType: 'mouse',
      button: 0,
      buttons: 1,
      pointerId: 1,
      clientX: 400,
      clientY: 300,
      target: canvasStub,
    });
    expect(requestPointerLock).toHaveBeenCalledTimes(1);
    expect(adapter.isPointerLocked()).toBe(false);
    expect(adapter.getMouseButtons().left).toBe(false);
    expect(adapter.getPointerButtonState().hasPendingLeftClick).toBe(false);
    expect(adapter.poll(1 / 60, 16).firePrimary).toBe(false);

    // 2. While lock is still pending and LMB is held, pointermove/mousemove MUST NOT fire or drag-look
    canvasStub.dispatch('pointermove', {
      pointerType: 'mouse',
      buttons: 1,
      pointerId: 1,
      clientX: 420,
      clientY: 300,
    });
    const pendingFrame = adapter.poll(1 / 60, 32);
    expect(pendingFrame.firePrimary).toBe(false);
    expect(pendingFrame.gimbalYawDeltaRad).toBe(0);

    // 3. Pointer lock now completes asynchronously while user is STILL holding LMB from capturing click!
    resolveLock();
    await Promise.resolve();
    expect(adapter.isPointerLocked()).toBe(true);
    expect(lockChanges).toEqual([true]);

    // Still holding the capturing LMB press -> MUST NOT auto-fire, even when moving mouse!
    expect(adapter.poll(1 / 60, 48).firePrimary).toBe(false);
    winStub.dispatch('mousemove', { buttons: 1, movementX: 14, movementY: -4 });
    const heldAfterLockFrame = adapter.poll(1 / 60, 64);
    expect(heldAfterLockFrame.firePrimary).toBe(false);
    expect(heldAfterLockFrame.gimbalYawDeltaRad).not.toBe(0); // Aiming works while locked!
    expect(adapter.getMouseButtons().left).toBe(false);

    // 4. Release the capturing LMB press -> still 0 shots
    winStub.dispatch('pointerup', {
      pointerType: 'mouse',
      button: 0,
      buttons: 0,
      pointerId: 1,
    });
    expect(adapter.poll(1 / 60, 80).firePrimary).toBe(false);

    // 5. Fresh LMB click AFTER pointer lock is active -> fires normally!
    canvasStub.dispatch('pointerdown', {
      pointerType: 'mouse',
      button: 0,
      buttons: 1,
      pointerId: 2,
      clientX: 400,
      clientY: 300,
      target: canvasStub,
    });
    expect(adapter.getMouseButtons().left).toBe(true);
    expect(adapter.poll(1 / 60, 96).firePrimary).toBe(true);

    adapter.detach();
  });

  it('never fires while unlocked during Chromium post-ESC SecurityError cooldown and retries pointer lock cleanly without unhandled rejections', async () => {
    let allowLock = false;
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandledRejections.push(reason);
    process.on('unhandledRejection', onUnhandled);

    const { attach, winStub, docStub, canvasStub, requestPointerLock } = createDomStubs({
      requestPointerLockImpl: () => {
        if (!allowLock) {
          const err = Object.assign(new Error('The user has exited the lock before this request was completed.'), {
            name: 'SecurityError',
          });
          return Promise.reject(err);
        }
        docStub.pointerLockElement = canvasStub;
        docStub.dispatch('pointerlockchange', {});
        return Promise.resolve();
      },
    });

    const adapter = new InputAdapter({ initialCameraMode: 1 });
    attach(adapter);

    try {
      // Click 1 during cooldown -> rejects with SecurityError; MUST NOT fire and MUST NOT leak unhandled rejection
      canvasStub.dispatch('pointerdown', {
        pointerType: 'mouse',
        button: 0,
        buttons: 1,
        pointerId: 1,
        clientX: 200,
        clientY: 200,
        target: canvasStub,
      });
      await new Promise((r) => setTimeout(r, 0));
      expect(adapter.isPointerLocked()).toBe(false);
      expect(adapter.poll(1 / 60, 16).firePrimary).toBe(false);
      winStub.dispatch('pointerup', { pointerType: 'mouse', button: 0, buttons: 0, pointerId: 1 });

      // Click 2 STILL during cooldown -> retries requestPointerLock and MUST STILL NOT fire!
      canvasStub.dispatch('pointerdown', {
        pointerType: 'mouse',
        button: 0,
        buttons: 1,
        pointerId: 2,
        clientX: 200,
        clientY: 200,
        target: canvasStub,
      });
      await new Promise((r) => setTimeout(r, 0));
      expect(requestPointerLock).toHaveBeenCalledTimes(2);
      expect(adapter.isPointerLocked()).toBe(false);
      expect(adapter.poll(1 / 60, 32).firePrimary).toBe(false);
      winStub.dispatch('pointerup', { pointerType: 'mouse', button: 0, buttons: 0, pointerId: 2 });

      // Cooldown expires -> Click 3 acquires lock and STILL absorbs that capturing click (0 shots!)
      allowLock = true;
      canvasStub.dispatch('pointerdown', {
        pointerType: 'mouse',
        button: 0,
        buttons: 1,
        pointerId: 3,
        clientX: 200,
        clientY: 200,
        target: canvasStub,
      });
      await new Promise((r) => setTimeout(r, 0));
      expect(requestPointerLock).toHaveBeenCalledTimes(3);
      expect(adapter.isPointerLocked()).toBe(true);
      expect(adapter.poll(1 / 60, 48).firePrimary).toBe(false);
      winStub.dispatch('pointerup', { pointerType: 'mouse', button: 0, buttons: 0, pointerId: 3 });

      // Click 4 (fresh click while already locked) -> fires normally!
      canvasStub.dispatch('pointerdown', {
        pointerType: 'mouse',
        button: 0,
        buttons: 1,
        pointerId: 4,
        clientX: 200,
        clientY: 200,
        target: canvasStub,
      });
      expect(adapter.poll(1 / 60, 64).firePrimary).toBe(true);
      expect(unhandledRejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      adapter.detach();
    }
  });

  it('enforces the same strict lock-first gate in 3rd-person driving view (Mode 2) and on unlocked RMB auto-aim clicks', async () => {
    let resolveLock!: () => void;
    const { attach, winStub, docStub, canvasStub, requestPointerLock } = createDomStubs({
      requestPointerLockImpl: () =>
        new Promise<void>((resolve) => {
          resolveLock = () => {
            docStub.pointerLockElement = canvasStub;
            docStub.dispatch('pointerlockchange', {});
            resolve();
          };
        }),
    });

    const adapter = new InputAdapter({ initialCameraMode: 2, autoAimMode: 'enemy' });
    attach(adapter);

    // Unlocked RMB click in TPV Mode 2 -> requests lock without prematurely activating auto-aim
    canvasStub.dispatch('pointerdown', {
      pointerType: 'mouse',
      button: 2,
      buttons: 2,
      pointerId: 1,
      clientX: 300,
      clientY: 240,
      target: canvasStub,
    });
    expect(requestPointerLock).toHaveBeenCalledTimes(1);
    expect(adapter.isPointerLocked()).toBe(false);
    expect(adapter.getMouseButtons().right).toBe(false);
    expect(adapter.poll(1 / 60, 16).fireSecondary).toBe(false);

    // Lock resolves while RMB is still held + mouse moves -> STILL suppressed!
    resolveLock();
    await Promise.resolve();
    expect(adapter.isPointerLocked()).toBe(true);
    winStub.dispatch('mousemove', { buttons: 2, movementX: 8, movementY: 0 });
    expect(adapter.poll(1 / 60, 32).fireSecondary).toBe(false);
    expect(adapter.getMouseButtons().right).toBe(false);

    // Release RMB, then press RMB again while locked -> auto-aim activates normally!
    winStub.dispatch('pointerup', { pointerType: 'mouse', button: 2, buttons: 0, pointerId: 1 });
    canvasStub.dispatch('pointerdown', {
      pointerType: 'mouse',
      button: 2,
      buttons: 2,
      pointerId: 2,
      clientX: 300,
      clientY: 240,
      target: canvasStub,
    });
    expect(adapter.getMouseButtons().right).toBe(true);
    expect(adapter.poll(1 / 60, 48).fireSecondary).toBe(true);

    adapter.detach();
  });

  it('immediately clears held LMB/RMB on pointerlockchange exit, blur, modal suspend, or un-notified lock loss (zero stuck fire on re-lock)', () => {
    const mouseEvents: Array<{ left: boolean; middle: boolean; right: boolean }> = [];
    const { attach, winStub, docStub, canvasStub } = createDomStubs();

    const adapter = new InputAdapter({
      initialCameraMode: 1,
      callbacks: { onMouseButtonsChange: (b) => mouseEvents.push(b) },
    });
    attach(adapter);

    // Lock with first click, release, then hold BOTH LMB + RMB while locked
    canvasStub.dispatch('pointerdown', { pointerType: 'mouse', button: 0, buttons: 1, pointerId: 1, target: canvasStub });
    winStub.dispatch('pointerup', { pointerType: 'mouse', button: 0, buttons: 0, pointerId: 1 });
    canvasStub.dispatch('pointerdown', { pointerType: 'mouse', button: 0, buttons: 1, pointerId: 2, target: canvasStub });
    canvasStub.dispatch('pointerdown', { pointerType: 'mouse', button: 2, buttons: 3, pointerId: 2, target: canvasStub });
    const firingFrame = adapter.poll(1 / 60, 16);
    expect(firingFrame.firePrimary).toBe(true);
    expect(firingFrame.fireSecondary).toBe(true);
    expect(adapter.getMouseButtons()).toEqual({ left: true, middle: false, right: true });

    // Exit pointer lock via native pointerlockchange (e.g. browser ESC)
    docStub.pointerLockElement = null;
    docStub.dispatch('pointerlockchange', {});

    expect(adapter.isPointerLocked()).toBe(false);
    expect(adapter.getMouseButtons()).toEqual({ left: false, middle: false, right: false });
    expect(mouseEvents.at(-1)).toEqual({ left: false, middle: false, right: false });
    const afterExit = adapter.poll(1 / 60, 32);
    expect(afterExit.firePrimary).toBe(false);
    expect(afterExit.fireSecondary).toBe(false);

    // Re-locking click must NOT stick-fire!
    canvasStub.dispatch('pointerdown', { pointerType: 'mouse', button: 0, buttons: 1, pointerId: 3, target: canvasStub });
    expect(adapter.isPointerLocked()).toBe(true);
    expect(adapter.poll(1 / 60, 48).firePrimary).toBe(false);
    winStub.dispatch('pointerup', { pointerType: 'mouse', button: 0, buttons: 0, pointerId: 3 });

    // Hold LMB while locked, then simulate un-notified lock drop before poll()
    canvasStub.dispatch('pointerdown', { pointerType: 'mouse', button: 0, buttons: 1, pointerId: 4, target: canvasStub });
    expect(adapter.getMouseButtons().left).toBe(true);
    docStub.pointerLockElement = null; // No pointerlockchange fired yet
    const droppedLockFrame = adapter.poll(1 / 60, 64);
    expect(adapter.isPointerLocked()).toBe(false);
    expect(droppedLockFrame.firePrimary).toBe(false);
    expect(adapter.getMouseButtons().left).toBe(false);

    // Re-lock, hold LMB, then open modal (setSuspended(true)) -> immediately releases lock & clears fire
    canvasStub.dispatch('pointerdown', { pointerType: 'mouse', button: 0, buttons: 1, pointerId: 5, target: canvasStub });
    winStub.dispatch('pointerup', { pointerType: 'mouse', button: 0, buttons: 0, pointerId: 5 });
    canvasStub.dispatch('pointerdown', { pointerType: 'mouse', button: 0, buttons: 1, pointerId: 6, target: canvasStub });
    expect(adapter.getMouseButtons().left).toBe(true);
    adapter.setSuspended(true);
    expect(adapter.isPointerLocked()).toBe(false);
    expect(adapter.getMouseButtons().left).toBe(false);
    expect(adapter.poll(1 / 60, 80).firePrimary).toBe(false);

    adapter.detach();
  });

  it('requires capture-first click even in non-PointerLock environments (e.g. insecure HTTP) before firing', () => {
    const { attach, winStub, canvasStub } = createDomStubs({
      hasPointerLockApi: false,
      isSecureContext: false,
    });
    const adapter = new InputAdapter({ initialCameraMode: 1 });
    attach(adapter);

    // Click 1 enters logical capture and absorbs shot
    canvasStub.dispatch('pointerdown', {
      pointerType: 'mouse',
      button: 0,
      buttons: 1,
      pointerId: 1,
      clientX: 100,
      clientY: 100,
      target: canvasStub,
    });
    expect(adapter.isPointerLocked()).toBe(true);
    expect(adapter.poll(1 / 60, 16).firePrimary).toBe(false);

    // Release and click 2 fires normally
    winStub.dispatch('pointerup', { pointerType: 'mouse', button: 0, buttons: 0, pointerId: 1 });
    canvasStub.dispatch('pointerdown', {
      pointerType: 'mouse',
      button: 0,
      buttons: 1,
      pointerId: 2,
      clientX: 100,
      clientY: 100,
      target: canvasStub,
    });
    expect(adapter.poll(1 / 60, 32).firePrimary).toBe(true);

    adapter.detach();
  });

  it('still allows native requestPointerLock on non-secure LAN HTTP when browser supports the API', () => {
    const { attach, docStub, canvasStub, requestPointerLock } = createDomStubs({
      hasPointerLockApi: true,
      isSecureContext: false,
      requestPointerLockImpl: () => {
        docStub.pointerLockElement = canvasStub;
        docStub.dispatch('pointerlockchange', {});
      },
    });
    const adapter = new InputAdapter({ initialCameraMode: 1 });
    attach(adapter);

    expect(adapter.canUsePointerLock()).toBe(true);
    canvasStub.dispatch('pointerdown', {
      pointerType: 'mouse',
      button: 0,
      buttons: 1,
      pointerId: 1,
      clientX: 100,
      clientY: 100,
      target: canvasStub,
    });
    expect(requestPointerLock).toHaveBeenCalledTimes(1);
    expect(adapter.isPointerLocked()).toBe(true);
    adapter.detach();
  });

  it('never fires when sync void requestPointerLock silently fails to acquire document.pointerLockElement', () => {
    let shouldGrant = false;
    const { attach, winStub, docStub, canvasStub, requestPointerLock } = createDomStubs({
      requestPointerLockImpl: () => {
        if (shouldGrant) {
          docStub.pointerLockElement = canvasStub;
          docStub.dispatch('pointerlockchange', {});
        }
        // Returns undefined (sync void browser behavior) without firing pointerlockerror
      },
    });
    const adapter = new InputAdapter({ initialCameraMode: 1 });
    attach(adapter);

    // Click 1: silent failure -> MUST NOT mark pointerLocked, MUST NOT fire
    canvasStub.dispatch('pointerdown', { pointerType: 'mouse', button: 0, buttons: 1, pointerId: 1, target: canvasStub });
    expect(adapter.isPointerLocked()).toBe(false);
    expect(adapter.poll(1 / 60, 16).firePrimary).toBe(false);
    winStub.dispatch('pointerup', { pointerType: 'mouse', button: 0, buttons: 0, pointerId: 1 });

    // Click 2: still unlocked -> retries requestPointerLock and STILL MUST NOT fire
    canvasStub.dispatch('pointerdown', { pointerType: 'mouse', button: 0, buttons: 1, pointerId: 2, target: canvasStub });
    expect(requestPointerLock).toHaveBeenCalledTimes(2);
    expect(adapter.isPointerLocked()).toBe(false);
    expect(adapter.poll(1 / 60, 32).firePrimary).toBe(false);
    winStub.dispatch('pointerup', { pointerType: 'mouse', button: 0, buttons: 0, pointerId: 2 });

    // Click 3: browser finally grants lock -> absorbs Click 3, then Click 4 fires!
    shouldGrant = true;
    canvasStub.dispatch('pointerdown', { pointerType: 'mouse', button: 0, buttons: 1, pointerId: 3, target: canvasStub });
    expect(adapter.isPointerLocked()).toBe(true);
    expect(adapter.poll(1 / 60, 48).firePrimary).toBe(false);
    winStub.dispatch('pointerup', { pointerType: 'mouse', button: 0, buttons: 0, pointerId: 3 });

    canvasStub.dispatch('pointerdown', { pointerType: 'mouse', button: 0, buttons: 1, pointerId: 4, target: canvasStub });
    expect(adapter.poll(1 / 60, 64).firePrimary).toBe(true);

    adapter.detach();
  });
});

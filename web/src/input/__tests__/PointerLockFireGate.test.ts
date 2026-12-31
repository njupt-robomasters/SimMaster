import { describe, expect, it, vi } from 'vitest';
import type { DirectControlInput } from '@/contracts';
import { InputAdapter } from '@/input';
import { RobotManifestRegistry, WebLocalSession } from '@/sim';
import { isSemiAutoLauncher, resolveWeaponAmmoType } from '@/sim/sessionFrameAssembler';

interface StubEmitter {
  addEventListener: (type: string, fn: EventListener) => void;
  removeEventListener: (type: string, fn: EventListener) => void;
  dispatch: (type: string, ev: Record<string, unknown>) => void;
}

function createDomStubs(options?: {
  requestPointerLockImpl?: (
    canvas: StubEmitter,
    doc: {
      pointerLockElement: unknown;
      dispatch: (type: string, ev: Record<string, unknown>) => void;
    },
    opts?: { unadjustedMovement?: boolean },
  ) => Promise<void> | void;
  hasPointerLockApi?: boolean;
  isSecureContext?: boolean;
}) {
  const winListeners = new Map<string, Set<EventListener>>();
  const docListeners = new Map<string, Set<EventListener>>();
  const targetListeners = new Map<string, Set<EventListener>>();

  const makeEmitter = (map: Map<string, Set<EventListener>>): StubEmitter => ({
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

  const winStub = {
    ...makeEmitter(winListeners),
    isSecureContext: options?.isSecureContext ?? true,
  };
  const docStub = {
    ...makeEmitter(docListeners),
    hidden: false,
    pointerLockElement: null as unknown,
    exitPointerLock: vi.fn(() => {
      const wasLocked = docStub.pointerLockElement !== null;
      docStub.pointerLockElement = null;
      if (wasLocked) docStub.dispatch('pointerlockchange', {});
    }),
    documentElement: null as unknown,
  };

  const canvasEmitter = makeEmitter(targetListeners);
  const requestPointerLock =
    options?.hasPointerLockApi === false
      ? undefined
      : vi.fn((opts?: { unadjustedMovement?: boolean }) => {
          if (options?.requestPointerLockImpl) {
            return options.requestPointerLockImpl(canvasEmitter, docStub, opts);
          }
          docStub.pointerLockElement = canvasStub;
          docStub.dispatch('pointerlockchange', {});
        });

  const canvasStub = {
    ...canvasEmitter,
    ...(requestPointerLock ? { requestPointerLock } : {}),
  };
  docStub.documentElement = canvasStub;

  return { winStub, docStub, canvasStub, requestPointerLock };
}

describe('PointerLockFireGate — Strict "Lock First, Fire Only on Subsequent Clicks" Gate', () => {
  it('absorbs unlocked FPV LMB click even when requestPointerLock resolves asynchronously while LMB is still held, and fires only on a subsequent locked LMB click', async () => {
    let resolveLock!: () => void;
    const lockChanges: boolean[] = [];

    const { winStub, docStub, canvasStub, requestPointerLock } = createDomStubs({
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
    adapter.attach(
      canvasStub as unknown as HTMLElement,
      winStub as unknown as Window,
      docStub as unknown as Document,
    );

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

    const { winStub, docStub, canvasStub, requestPointerLock } = createDomStubs({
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
    adapter.attach(
      canvasStub as unknown as HTMLElement,
      winStub as unknown as Window,
      docStub as unknown as Document,
    );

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
    const { winStub, docStub, canvasStub, requestPointerLock } = createDomStubs({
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
    adapter.attach(
      canvasStub as unknown as HTMLElement,
      winStub as unknown as Window,
      docStub as unknown as Document,
    );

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
    const { winStub, docStub, canvasStub } = createDomStubs();

    const adapter = new InputAdapter({
      initialCameraMode: 1,
      callbacks: { onMouseButtonsChange: (b) => mouseEvents.push(b) },
    });
    adapter.attach(
      canvasStub as unknown as HTMLElement,
      winStub as unknown as Window,
      docStub as unknown as Document,
    );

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

  it('prevents unlocked mousemove/pointermove leaks and fires 0 projectiles in WebLocalSession until a fresh locked click occurs while keeping mobile touch fire unaffected', async () => {
    const { winStub, docStub, canvasStub } = createDomStubs();
    const adapter = new InputAdapter({ initialCameraMode: 1 });
    adapter.attach(
      canvasStub as unknown as HTMLElement,
      winStub as unknown as Window,
      docStub as unknown as Document,
    );

    const session = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      initialArenaId: 'lab_flat',
      initialRobotId: 3,
      initialCameraMode: 1,
    });
    await session.startArena('lab_flat', 'default_studio', 'wheel_leg', 3, 1);

    const shotsFired: number[] = [];
    session.subscribeShotFired((shot) => shotsFired.push(shot.id));

    try {
      // 1. Dragging mouse with LMB held over an unlocked canvas must NEVER leak into firing!
      canvasStub.dispatch('pointermove', {
        pointerType: 'mouse',
        buttons: 1,
        pointerId: 9,
        clientX: 120,
        clientY: 120,
      });
      session.pushInput(adapter.poll(1 / 60, 16));
      session.stepFrame(1 / 60);
      expect(shotsFired).toHaveLength(0);

      // 2. First LMB click acquires pointer lock and fires 0 shots (no buffered fire trigger!)
      canvasStub.dispatch('pointerdown', {
        pointerType: 'mouse',
        button: 0,
        buttons: 1,
        pointerId: 1,
        clientX: 300,
        clientY: 300,
        target: canvasStub,
      });
      for (let i = 0; i < 4; i++) {
        session.pushInput(adapter.poll(1 / 60, 32 + i * 16));
        session.stepFrame(1 / 60);
      }
      expect(adapter.isPointerLocked()).toBe(true);
      expect(shotsFired).toHaveLength(0);

      // 3. Release and click LMB freshly while locked -> fires projectile!
      winStub.dispatch('pointerup', { pointerType: 'mouse', button: 0, buttons: 0, pointerId: 1 });
      canvasStub.dispatch('pointerdown', {
        pointerType: 'mouse',
        button: 0,
        buttons: 1,
        pointerId: 2,
        clientX: 300,
        clientY: 300,
        target: canvasStub,
      });
      session.pushInput(adapter.poll(1 / 60, 120));
      session.stepFrame(1 / 60);
      expect(shotsFired.length).toBeGreaterThanOrEqual(1);

      // 4. Exit pointer lock, then verify dedicated mobile touch fire button still works normally!
      adapter.exitPointerLock();
      expect(adapter.isPointerLocked()).toBe(false);
      adapter.setTouchState({ firePrimary: true, fireSecondary: true });
      const touchFrame = adapter.poll(1 / 60, 140);
      expect(touchFrame.firePrimary).toBe(true);
      expect(touchFrame.fireSecondary).toBe(true);
    } finally {
      session.dispose();
      adapter.detach();
    }
  });

  it('requires capture-first click even in non-PointerLock environments (e.g. insecure HTTP) before firing', () => {
    const { winStub, docStub, canvasStub } = createDomStubs({
      hasPointerLockApi: false,
      isSecureContext: false,
    });
    const adapter = new InputAdapter({ initialCameraMode: 1 });
    adapter.attach(
      canvasStub as unknown as HTMLElement,
      winStub as unknown as Window,
      docStub as unknown as Document,
    );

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
    const { winStub, docStub, canvasStub, requestPointerLock } = createDomStubs({
      hasPointerLockApi: true,
      isSecureContext: false,
      requestPointerLockImpl: () => {
        docStub.pointerLockElement = canvasStub;
        docStub.dispatch('pointerlockchange', {});
      },
    });
    const adapter = new InputAdapter({ initialCameraMode: 1 });
    adapter.attach(
      canvasStub as unknown as HTMLElement,
      winStub as unknown as Window,
      docStub as unknown as Document,
    );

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
    const { winStub, docStub, canvasStub, requestPointerLock } = createDomStubs({
      requestPointerLockImpl: () => {
        if (shouldGrant) {
          docStub.pointerLockElement = canvasStub;
          docStub.dispatch('pointerlockchange', {});
        }
        // Returns undefined (sync void browser behavior) without firing pointerlockerror
      },
    });
    const adapter = new InputAdapter({ initialCameraMode: 1 });
    adapter.attach(
      canvasStub as unknown as HTMLElement,
      winStub as unknown as Window,
      docStub as unknown as Document,
    );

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

function makeDrivingInput(overrides: Partial<DirectControlInput> = {}): DirectControlInput {
  return {
    moveForward: 0,
    moveRight: 0,
    gimbalYawDeltaRad: 0,
    gimbalPitchDeltaRad: 0,
    firePrimary: false,
    fireSecondary: false,
    spinTop: false,
    jump: false,
    crouchOrFold: false,
    boostCap: false,
    cameraMode: 1,
    freeFlyUp: 0,
    freeFlyFast: false,
    ...overrides,
  };
}

describe('Heavy 42mm Semi-Auto Single-Shot Gate vs 17mm Full-Auto', () => {
  it('fires strictly 1 shell when holding LMB for 1.0s on Heavy (42mm) and fires shot #2 only after release + re-press', async () => {
    const session = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      initialArenaId: 'lab_flat',
      initialRobotId: 1, // Heavy / Hero 42mm
      initialCameraMode: 1,
      robotParameters: { directControlFireRateHz: 10, directControlHeatProtectionEnabled: false },
    });
    await session.startArena('lab_flat', 'default_studio', 'wheel_leg', 1, 1);

    const shots: Array<{ id: number; ammoType: string }> = [];
    session.subscribeShotFired((s) => shots.push({ id: s.id, ammoType: s.ammoType }));

    try {
      // Hold LMB continuously for 1.0s (60 frames at 60Hz) -> MUST fire strictly 1 42mm shell!
      for (let i = 0; i < 60; i++) {
        session.pushInput(makeDrivingInput({ firePrimary: true }));
        session.stepFrame(1 / 60);
      }
      expect(shots).toHaveLength(1);
      expect(shots[0].ammoType).toBe('42mm');

      // Release LMB for 2 frames -> still 1 shot
      for (let i = 0; i < 2; i++) {
        session.pushInput(makeDrivingInput({ firePrimary: false }));
        session.stepFrame(1 / 60);
      }
      expect(shots).toHaveLength(1);

      // Press & hold LMB again for 1.0s -> MUST fire strictly shot #2 (total 2)!
      for (let i = 0; i < 60; i++) {
        session.pushInput(makeDrivingInput({ firePrimary: true }));
        session.stepFrame(1 / 60);
      }
      expect(shots).toHaveLength(2);
      expect(shots[1].ammoType).toBe('42mm');
    } finally {
      session.dispose();
    }
  });

  it.each([
    [10, 0, 1], [10, 50, 1], [10, 80, 1], [10, 250, 3],
    [15, 0, 1], [15, 50, 1], [25, 0, 1], [25, 30, 1],
  ])('fires 17mm at %i Hz for %i ms with exactly %i shots and no release tail', async (rate, heldMs, expected) => {
    const session = new WebLocalSession({
      enableWasmWorker: false, autoRunLoop: false, allowKinematicFallback: true,
      robotParameters: { directControlFireRateHz: rate },
    });
    try {
      await session.startArena('lab_flat', 'default_studio', 'wheel_leg', 3, 1);
      let shots = 0;
      session.subscribeShotFired(() => { shots++; });
      // The press and release of a sub-frame click arrive before the first simulation step.
      session.pushInput(makeDrivingInput({ firePrimary: true }));
      for (let ms = 0; ms < heldMs; ms += 10) {
        if (ms > 0) session.pushInput(makeDrivingInput({ firePrimary: true }));
        session.stepFrame(0.01);
      }
      session.pushInput(makeDrivingInput({ firePrimary: false }));
      session.stepFrame(0.01);
      expect(shots).toBe(expected);
      for (let i = 0; i < 25; i++) session.stepFrame(0.01);
      expect(shots).toBe(expected);
    } finally {
      session.dispose();
    }
  });

  it('keeps Infantry (17mm) full-auto hold-to-fire firing multiple shots across 1.0s', async () => {
    const session = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      initialArenaId: 'lab_flat',
      initialRobotId: 3, // Infantry 17mm
      initialCameraMode: 1,
      robotParameters: { directControlFireRateHz: 10, directControlHeatProtectionEnabled: false },
    });
    await session.startArena('lab_flat', 'default_studio', 'wheel_leg', 3, 1);

    const shots: Array<{ id: number; ammoType: string }> = [];
    session.subscribeShotFired((s) => shots.push({ id: s.id, ammoType: s.ammoType }));

    try {
      for (let i = 0; i < 60; i++) {
        session.pushInput(makeDrivingInput({ firePrimary: true }));
        session.stepFrame(1 / 60);
      }
      expect(shots.length).toBeGreaterThanOrEqual(8);
      expect(shots.every((s) => s.ammoType === '17mm')).toBe(true);
    } finally {
      session.dispose();
    }
  });

  it('latches a single 42mm shot while holding RMB auto-aim + LMB until auto-aim converges, then requires LMB release + re-press for shot #2', async () => {
    const session = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      initialArenaId: 'lab_flat',
      initialRobotId: 1, // Red Heavy (42mm)
      initialCameraMode: 1,
      robotParameters: {
        directControlFireRateHz: 10,
        directControlHeatProtectionEnabled: false,
        autoAimMode: 'enemy',
        autoAimFovDeg: 60,
      },
    });
    await session.startArena('lab_flat', 'default_studio', 'wheel_leg', 1, 1);
    session.setRemotePlayerOnline(103, true, 'wheel_leg');

    // Place Blue #103 slightly off-axis in front of Red #1 so auto-aim must slew before converging
    const fb = session.getPhysicsBridge().getFallbackWorld();
    const selfState = session.getPhysicsBridge().getRobotState(1)!;
    fb.setGimbalAngles(1, 0, 0);
    fb.setRobotPoseDirect(
      103,
      { x: selfState.position.x + 3.5, y: selfState.position.y + 0.85, z: selfState.position.z },
      { x: 0, y: 0, z: 0, w: 1 },
      {},
      { x: 0, y: 0, z: 0 },
      { x: 0, y: 0, z: 0 },
    );

    const shots: number[] = [];
    session.subscribeShotFired((s) => shots.push(s.id));

    try {
      // Hold RMB (auto-aim) + hold LMB continuously for 1.5s:
      // Auto-aim slews onto target, permits fire, and MUST discharge strictly 1 shell while LMB stays held!
      for (let i = 0; i < 90; i++) {
        session.pushInput(makeDrivingInput({ firePrimary: true, fireSecondary: true }));
        session.stepFrame(1 / 60);
      }
      expect(shots).toHaveLength(1);

      // Release LMB (keep holding RMB) then press LMB again -> fires strictly shot #2!
      session.pushInput(makeDrivingInput({ firePrimary: false, fireSecondary: true }));
      session.stepFrame(1 / 60);
      for (let i = 0; i < 45; i++) {
        session.pushInput(makeDrivingInput({ firePrimary: true, fireSecondary: true }));
        session.stepFrame(1 / 60);
      }
      expect(shots).toHaveLength(2);
    } finally {
      session.dispose();
    }
  });

  it('derives semi-auto 42mm behavior purely from manifest Launcher42mm capabilitySlots regardless of robot seat or profile name', async () => {
    const baseManifest = new RobotManifestRegistry().getSync('wheel_leg');
    const customHeavyManifest = {
      ...structuredClone(baseManifest),
      profileId: 'custom_42mm_turret',
      capabilitySlots: ['Chassis', 'Gimbal', 'Launcher42mm', 'Armor', 'Camera'],
    };

    expect(resolveWeaponAmmoType(3, customHeavyManifest)).toBe('42mm');
    expect(isSemiAutoLauncher(resolveWeaponAmmoType(3, customHeavyManifest))).toBe(true);
    expect(resolveWeaponAmmoType(3, baseManifest)).toBe('17mm');
    expect(isSemiAutoLauncher(resolveWeaponAmmoType(3, baseManifest))).toBe(false);

    const session = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      initialArenaId: 'lab_flat',
      initialRobotId: 3, // Non-hero seat, but equipped with Launcher42mm capability package!
      initialCameraMode: 1,
      robotParameters: { directControlFireRateHz: 10, directControlHeatProtectionEnabled: false },
    });
    session.registerCustomRobotPackage({
      profileId: customHeavyManifest.profileId,
      manifest: customHeavyManifest,
      materialsJson: {},
      robotXml: '',
      visualBytes: new Uint8Array(),
      collisionMeshes: [],
      visualBlobUrl: '',
      materialsBlobUrl: '',
      physicsBlobUrl: '',
      meshBlobUrls: {},
      warnings: [],
      dispose: () => {},
    });
    await session.startArena('lab_flat', 'default_studio', customHeavyManifest.profileId, 3, 1);

    const shots: Array<{ id: number; ammoType: string }> = [];
    session.subscribeShotFired((s) => shots.push({ id: s.id, ammoType: s.ammoType }));

    try {
      for (let i = 0; i < 60; i++) {
        session.pushInput(makeDrivingInput({ firePrimary: true }));
        session.stepFrame(1 / 60);
      }
      expect(shots).toHaveLength(1);
      expect(shots[0].ammoType).toBe('42mm');

      session.pushInput(makeDrivingInput({ firePrimary: false }));
      session.stepFrame(1 / 60);
      session.pushInput(makeDrivingInput({ firePrimary: true }));
      session.stepFrame(1 / 60);
      expect(shots).toHaveLength(2);
    } finally {
      session.dispose();
    }
  });
});

describe('Camera Modes 3/4/5 Drag Continuity (#38)', () => {
  it('keeps spectator drag-look and top-down pan active across repeated setDriverContext and same-mode setCameraMode calls', () => {
    const capturedIds = new Set<number>();
    const setPointerCapture = vi.fn((id: number) => { capturedIds.add(id); });
    const releasePointerCapture = vi.fn((id: number) => { capturedIds.delete(id); });
    const hasPointerCapture = vi.fn((id: number) => capturedIds.has(id));

    const { winStub, docStub, canvasStub } = createDomStubs();
    Object.assign(canvasStub, { setPointerCapture, releasePointerCapture, hasPointerCapture });

    const adapter = new InputAdapter({
      initialCameraMode: 3,
      isLoggedInPlayer: false,
      robotActiveOnline: false,
      hasSpectatorFollowTarget: false,
    });
    adapter.attach(
      canvasStub as unknown as HTMLElement,
      winStub as unknown as Window,
      docStub as unknown as Document,
    );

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
    const { winStub, docStub, canvasStub } = createDomStubs();
    const adapter = new InputAdapter({
      initialCameraMode: 3,
      isLoggedInPlayer: true,
      robotActiveOnline: true,
      allowDirectDrive: true,
      canActivatePowerRune: true,
    });
    adapter.attach(
      canvasStub as unknown as HTMLElement,
      winStub as unknown as Window,
      docStub as unknown as Document,
    );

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
    } finally {
      adapter.detach();
    }
  });
});

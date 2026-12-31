import type { PointerCaptureController } from './PointerCaptureController';
import type { PointerCaptureCallbacks, PointerDomBridge } from './InputTypes';

type PointerEventHandlers = Pick<PointerCaptureController,
  | 'handleMouseMove'
  | 'handlePointerDown'
  | 'handlePointerMove'
  | 'handlePointerUp'
  | 'handlePointerCancel'
  | 'handleWheel'
  | 'syncPointerLockState'
  | 'onPointerLockError'
>;

export function isEditableElement(target: EventTarget | null): boolean {
  if (!target || typeof HTMLElement === 'undefined') return false;
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    const inputType = (target as HTMLInputElement).type?.toLowerCase() ?? 'text';
    return !['range', 'checkbox', 'radio', 'button'].includes(inputType);
  }
  return false;
}

/** Browser listeners and native lock requests. A fulfilled request alone never implies capture. */
export class PointerDomEvents {
  private hostWindow: Window | null = null;
  private hostDocument: Document | null = null;
  private pointerTarget: HTMLElement | null = null;
  private bridge: PointerDomBridge | null = null;

  constructor(private readonly controller: PointerEventHandlers) {}

  private readonly onMouseMoveBound = (e: MouseEvent) => {
    if (this.bridge) {
      this.controller.handleMouseMove(e, this.bridge.isSuspended(), this.bridge.getDriverContext(), this.bridge.getCallbacks());
    }
  };
  private readonly onPointerDownBound = (e: PointerEvent) => {
    if (this.bridge) {
      this.controller.handlePointerDown(e, this.bridge.isSuspended(), this.bridge.getDriverContext(), this.bridge.getCallbacks());
    }
  };
  private readonly onPointerMoveBound = (e: PointerEvent) => {
    if (this.bridge) {
      this.controller.handlePointerMove(e, this.bridge.isSuspended(), this.bridge.getDriverContext(), this.bridge.getCallbacks());
    }
  };
  private readonly onPointerUpBound = (e: PointerEvent) => {
    if (this.bridge) this.controller.handlePointerUp(e, this.bridge.getDriverContext(), this.bridge.getCallbacks());
  };
  private readonly onPointerCancelBound = (e: PointerEvent) => {
    if (this.bridge) this.controller.handlePointerCancel(e, this.bridge.getCallbacks());
  };
  private readonly onWheelBound = (e: WheelEvent) => {
    if (this.bridge) this.controller.handleWheel(e, this.bridge.isSuspended(), this.bridge.getCallbacks());
  };
  private readonly onContextMenuBound = (e: MouseEvent) => {
    if (this.bridge && !this.bridge.isSuspended()) e.preventDefault();
  };
  private readonly onPointerLockChangeBound = () => {
    if (this.bridge) this.controller.syncPointerLockState(this.bridge.getCallbacks());
  };
  private readonly onPointerLockErrorBound = () => {
    if (this.bridge) this.controller.onPointerLockError(this.bridge.getCallbacks());
  };

  public attach(
    pointerTarget: HTMLElement | null,
    win: Window,
    doc: Document,
    bridge: PointerDomBridge,
  ): void {
    this.pointerTarget = pointerTarget;
    this.hostWindow = win;
    this.hostDocument = doc;
    this.bridge = bridge;

    win.addEventListener('mousemove', this.onMouseMoveBound);
    win.addEventListener('pointerup', this.onPointerUpBound);
    win.addEventListener('pointercancel', this.onPointerCancelBound);
    doc.addEventListener('pointerlockchange', this.onPointerLockChangeBound);
    doc.addEventListener('pointerlockerror', this.onPointerLockErrorBound);

    const target = pointerTarget ?? doc.documentElement;
    if (target) {
      target.addEventListener('pointerdown', this.onPointerDownBound);
      target.addEventListener('pointermove', this.onPointerMoveBound);
      target.addEventListener('wheel', this.onWheelBound, { passive: false });
      target.addEventListener('contextmenu', this.onContextMenuBound);
    }
  }

  public detach(): void {
    this.hostWindow?.removeEventListener('mousemove', this.onMouseMoveBound);
    this.hostWindow?.removeEventListener('pointerup', this.onPointerUpBound);
    this.hostWindow?.removeEventListener('pointercancel', this.onPointerCancelBound);
    this.hostDocument?.removeEventListener('pointerlockchange', this.onPointerLockChangeBound);
    this.hostDocument?.removeEventListener('pointerlockerror', this.onPointerLockErrorBound);

    const target = this.pointerTarget ?? this.hostDocument?.documentElement ?? null;
    if (target) {
      target.removeEventListener('pointerdown', this.onPointerDownBound);
      target.removeEventListener('pointermove', this.onPointerMoveBound);
      target.removeEventListener('wheel', this.onWheelBound);
      target.removeEventListener('contextmenu', this.onContextMenuBound);
    }
    this.pointerTarget = null;
    this.hostWindow = null;
    this.hostDocument = null;
    this.bridge = null;
  }

  get target(): HTMLElement | null {
    return this.pointerTarget ?? this.hostDocument?.documentElement ?? null;
  }

  get driverContext() {
    return this.bridge?.getDriverContext();
  }

  acceptsTarget(target: EventTarget | null): boolean {
    return this.pointerTarget === null || !target || target === this.pointerTarget;
  }

  hasNativeLock(): boolean {
    return Boolean(this.hostDocument?.pointerLockElement);
  }

  ownsNativeLock(): boolean {
    const element = this.hostDocument?.pointerLockElement;
    return Boolean(element && (!this.pointerTarget || element === this.pointerTarget));
  }

  exitNativeLock(): void {
    try {
      this.hostDocument?.exitPointerLock?.();
    } catch {
      // Browsers can revoke capture before dispatching the corresponding change event.
    }
  }

  requestNativeLock(cb: PointerCaptureCallbacks): boolean {
    const target = this.target;
    if (!target) return false;

    const confirm = () => {
      if (this.ownsNativeLock()) this.controller.syncPointerLockState(cb);
    };
    const fail = () => this.controller.onPointerLockError(cb);

    // Older implementations return void and report success through pointerlockchange.
    function observe(result: Promise<void> | void, allowFallback: boolean) {
      if (!result || typeof result.then !== 'function') {
        confirm();
        return;
      }
      void result.then(confirm, (err: unknown) => {
        const name = (err as { name?: string } | null)?.name;
        if (allowFallback && (name === 'NotSupportedError' || name === 'TypeError')) {
          requestStandardLock();
        } else {
          fail();
        }
      });
    }

    const requestStandardLock = (): boolean => {
      try {
        observe(target.requestPointerLock(), false);
        return true;
      } catch {
        fail();
        return false;
      }
    };

    try {
      observe(target.requestPointerLock({ unadjustedMovement: true }), true);
      return true;
    } catch {
      return requestStandardLock();
    }
  }
}

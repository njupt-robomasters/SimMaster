import type { CameraMode } from '@/contracts';
import { ViewportMouseCapturePolicy, type ViewportPointerButtonState } from './NativeInputModels';
import { PointerDomEvents, isEditableElement } from './PointerDomEvents';
import { PointerMotion } from './PointerMotion';
import { PointerMouseButtons, canDrive, shouldIgnoreRightButton } from './PointerMouseButtons';
import type {
  ConsumedPointerDeltas,
  MouseButtonState,
  PointerCaptureCallbacks,
  PointerCaptureOptions,
  PointerDomBridge,
  PointerDriverContext,
} from './InputTypes';

export { DEFAULT_MOUSE_SENSITIVITY, DEFAULT_TOUCH_SENSITIVITY } from './PointerMotion';
export { isEditableElement } from './PointerDomEvents';
export type {
  ConsumedPointerDeltas,
  MouseButtonState,
  PointerCaptureCallbacks,
  PointerCaptureOptions,
  PointerDomBridge,
  PointerDriverContext,
} from './InputTypes';

/** Coordinates native lock, logical capture, drag ownership and the first-click fire gate. */
export class PointerCaptureController {
  private readonly dom = new PointerDomEvents(this);
  private readonly motion: PointerMotion;
  private readonly buttons = new PointerMouseButtons(() => this.isPointerLocked());
  private readonly capturePolicy = new ViewportMouseCapturePolicy();
  private pointerLocked = false;
  private dragPointerId: number | null = null;
  private dragMode: 'none' | 'look' | 'pan' = 'none';
  private lastDragX = 0;
  private lastDragY = 0;
  private lastNativePointerLockExitMs = 0;
  private pointerLockAcquiredAtMs = 0;

  constructor(options: PointerCaptureOptions = {}) {
    this.motion = new PointerMotion(options);
  }

  public attachDomListeners(
    pointerTarget: HTMLElement | null,
    win: Window,
    doc: Document,
    bridge: PointerDomBridge,
  ): void {
    this.dom.attach(pointerTarget, win, doc, bridge);
    this.syncPointerLockState(bridge.getCallbacks());
  }

  public detachDomListeners(): void {
    this.releaseDragPointer();
    this.dom.detach();
  }

  public getPointerButtonState(): ViewportPointerButtonState { return this.buttons.edges; }
  public getCapturePolicy(): ViewportMouseCapturePolicy { return this.capturePolicy; }
  public getMouseButtons(): MouseButtonState { return this.buttons.snapshot(); }

  private isCaptureActiveForInput(canDrive: boolean): boolean {
    if (this.canUsePointerLock(canDrive)) {
      return this.pointerLocked && this.dom.ownsNativeLock();
    }
    return this.pointerLocked || this.capturePolicy.isMouseCaptured;
  }

  public isPointerLocked(): boolean {
    const ctx = this.dom.driverContext;
    return ctx ? this.isCaptureActiveForInput(canDrive(ctx)) : this.pointerLocked || this.capturePolicy.isMouseCaptured;
  }

  public syncNativePointerLockIfLost(cb: PointerCaptureCallbacks): void {
    if (this.pointerLocked && !this.dom.ownsNativeLock()) {
      this.syncPointerLockState(cb);
    }
  }

  public setOfficialMouseSensitivity(slider0To100: number, targetFps?: number, actualFps?: number): void {
    this.motion.setOfficialMouseSensitivity(slider0To100, targetFps, actualFps);
  }

  public updateFrameTiming(actualFps: number, targetFps?: number): void {
    this.motion.updateFrameTiming(actualFps, targetFps);
  }

  public getOfficialSensitivitySlider(): number { return this.motion.getOfficialSensitivitySlider(); }
  public getEffectiveMouseSensitivityRadPerPx(): number { return this.motion.getEffectiveMouseSensitivityRadPerPx(); }
  public setSensitivity(opts: PointerCaptureOptions): void { this.motion.setSensitivity(opts); }

  public canUsePointerLock(canDrive: boolean): boolean {
    if (!canDrive) return false;
    const target = this.dom.target;
    return Boolean(target && typeof target.requestPointerLock === 'function');
  }

  public requestPointerLock(suspended: boolean, ctx: PointerDriverContext, cb: PointerCaptureCallbacks): boolean {
    const driving = canDrive(ctx);
    if (suspended || !driving) return false;
    if (
      !ViewportMouseCapturePolicy.canEnterMouseCapture(
        ctx.isLoggedInPlayer,
        ctx.robotActiveOnline,
        ctx.allowDirectDrive,
        ctx.cameraMode,
      )
    ) {
      return false;
    }
    if (!this.canUsePointerLock(driving)) {
      if (!this.tryEnterCapture(0, ctx)) return false;
      cb.onPointerLockChange?.(true);
      return true;
    }
    return this.dom.requestNativeLock(cb);
  }

  public exitPointerLock(cb: PointerCaptureCallbacks): void {
    const wasCaptured = this.isPointerLocked();
    const hadNativeLock = this.dom.hasNativeLock();
    this.capturePolicy.onEscapeOrPanelOpened();
    this.pointerLocked = false;
    if (wasCaptured || hadNativeLock) {
      this.clearHeldMouseButtonsOnCaptureExit(cb);
    }
    if (hadNativeLock) this.dom.exitNativeLock();
    if (wasCaptured) {
      cb.onPointerLockChange?.(false);
    }
  }

  public togglePointerLock(suspended: boolean, ctx: PointerDriverContext, cb: PointerCaptureCallbacks): boolean {
    if (this.isPointerLocked()) {
      this.exitPointerLock(cb);
      return false;
    }
    return this.requestPointerLock(suspended, ctx, cb);
  }

  public tryConsumeEscapeToReleaseCapture(cb: PointerCaptureCallbacks): boolean {
    if (this.isPointerLocked()) {
      this.exitPointerLock(cb);
      return true;
    }
    if (
      this.lastNativePointerLockExitMs > 0 &&
      performance.now() - this.lastNativePointerLockExitMs < 250
    ) {
      this.lastNativePointerLockExitMs = 0;
      return true;
    }
    return false;
  }

  public onCameraModeChanged(mode: CameraMode, cb: PointerCaptureCallbacks): void {
    this.capturePolicy.onCameraModeChanged(mode);
    if (!ViewportMouseCapturePolicy.isDrivingCameraMode(mode)) this.exitPointerLock(cb);
  }

  public onDriverRevoked(cb: PointerCaptureCallbacks): void {
    this.capturePolicy.onLoggedOutOrEjected();
    this.exitPointerLock(cb);
    this.clearHeldMouseButtonsOnCaptureExit(cb);
  }

  public onPointerLockError(cb: PointerCaptureCallbacks): void {
    this.pointerLocked = false;
    this.capturePolicy.setCapturedFromBrowser(false);
    this.clearHeldMouseButtonsOnCaptureExit(cb);
    cb.onPointerLockChange?.(false);
  }

  public onWindowDeactivated(cb?: PointerCaptureCallbacks): void {
    const wasCaptured = this.isPointerLocked();
    this.capturePolicy.onWindowDeactivated();
    this.pointerLocked = false;
    this.clearHeldMouseButtonsOnCaptureExit(cb);
    if (this.dom.hasNativeLock()) this.dom.exitNativeLock();
    if (wasCaptured) {
      cb?.onPointerLockChange?.(false);
    }
  }

  public syncPointerLockState(cb: PointerCaptureCallbacks): void {
    const locked = this.dom.ownsNativeLock();
    if (this.pointerLocked === locked) return;
    if (this.pointerLocked && !locked) {
      this.lastNativePointerLockExitMs = performance.now();
    } else if (locked) {
      this.lastNativePointerLockExitMs = 0;
      this.pointerLockAcquiredAtMs = performance.now();
    }
    this.pointerLocked = locked;
    this.capturePolicy.setCapturedFromBrowser(locked);
    if (locked) {
      this.releaseDragPointer();
    } else {
      this.clearHeldMouseButtonsOnCaptureExit(cb);
    }
    cb.onPointerLockChange?.(locked);
  }

  private beginDrag(pointerId: number, mode: 'look' | 'pan', clientX: number, clientY: number): void {
    if (this.dragPointerId !== null && this.dragPointerId !== pointerId) {
      this.releaseDragPointer();
    }
    this.dragPointerId = pointerId;
    this.dragMode = mode;
    this.lastDragX = clientX;
    this.lastDragY = clientY;
    const target = this.dom.target;
    if (target && typeof target.setPointerCapture === 'function') {
      try {
        target.setPointerCapture(pointerId);
      } catch { /* intentionally ignored: synthetic or uncapturable pointers */ }
    }
  }

  private releaseDragPointer(): void {
    const id = this.dragPointerId;
    this.dragPointerId = null;
    this.dragMode = 'none';
    if (id === null) return;
    const target = this.dom.target;
    if (target && typeof target.releasePointerCapture === 'function') {
      try {
        if (typeof target.hasPointerCapture !== 'function' || target.hasPointerCapture(id)) {
          target.releasePointerCapture(id);
        }
      } catch { /* intentionally ignored: already-released pointers */ }
    }
  }

  private clearHeldMouseButtonsOnCaptureExit(cb?: PointerCaptureCallbacks): void {
    const hadMouse = this.buttons.onCaptureLost();
    this.releaseDragPointer();
    if (hadMouse) cb?.onMouseButtonsChange?.(this.buttons.snapshot());
  }

  public accumulateLookDelta(dxPx: number, dyPx: number, sensitivity: number): void {
    this.motion.accumulateLookDelta(dxPx, dyPx, sensitivity);
  }

  public addTouchAimDelta(dxPx: number, dyPx: number, suspended: boolean, cb: PointerCaptureCallbacks, pan = false): void {
    this.motion.addTouchAimDelta(dxPx, dyPx, suspended, cb, pan);
  }

  public discardTouchDeltas(): void { this.motion.discardTouchDeltas(); }

  public injectMouseDelta(dxPx: number, dyPx: number, suspended: boolean, cb: PointerCaptureCallbacks): void {
    this.motion.injectMouseDelta(dxPx, dyPx, suspended, cb);
  }

  public injectWheel(deltaNotches: number, suspended: boolean, cb: PointerCaptureCallbacks): void {
    this.motion.injectWheel(deltaNotches, suspended, cb);
  }

  public injectMouseButton(
    button: 0 | 1 | 2,
    pressed: boolean,
    acquireCapture: boolean,
    ctx: PointerDriverContext,
    cb: PointerCaptureCallbacks,
  ): void {
    if (button === 2 && shouldIgnoreRightButton(ctx)) {
      this.buttons.releaseIgnoredRight(cb);
      return;
    }
    if (pressed && acquireCapture && !this.isPointerLocked() && canDrive(ctx) && (button === 0 || button === 2)) {
      if (this.tryEnterCapture(button, ctx)) {
        this.buttons.suppressCaptureClick(button);
        cb.onPointerLockChange?.(true);
      }
    }
    this.buttons.inject(button, pressed, cb);
  }

  public handleWheel(e: WheelEvent, suspended: boolean, cb: PointerCaptureCallbacks): void {
    this.motion.handleWheel(e, suspended, cb);
  }

  public handleMouseMove(
    e: MouseEvent,
    suspended: boolean,
    ctx: PointerDriverContext,
    cb: PointerCaptureCallbacks,
  ): void {
    if (suspended) return;
    this.syncNativePointerLockIfLost(cb);
    const driving = canDrive(ctx);
    const captured = this.isCaptureActiveForInput(driving);
    // A mask change can be the only event for a second button, even at zero movement.
    if (typeof e.buttons === 'number') {
      if (driving && !captured) {
        this.buttons.syncUnlockedDrivingMask(e.buttons, cb);
      } else if (captured || this.dragPointerId !== null || this.buttons.held) {
        this.buttons.syncMask(e.buttons, 'none', ctx, cb);
      }
    }
    if (this.pointerLocked) this.motion.accumulateLockedMouseMove(e, this.pointerLockAcquiredAtMs, cb);
  }

  public handlePointerDown(
    e: PointerEvent,
    suspended: boolean,
    ctx: PointerDriverContext,
    cb: PointerCaptureCallbacks,
  ): void {
    if (suspended || isEditableElement(e.target)) return;
    if (e.pointerType !== 'mouse') {
      if ((e.pointerType === 'touch' || e.pointerType === 'pen') && this.dragPointerId === null) {
        this.beginDrag(e.pointerId, 'look', e.clientX, e.clientY);
        cb.onActiveDevice?.('touch');
      }
      return;
    }

    this.syncNativePointerLockIfLost(cb);
    if (shouldIgnoreRightButton(ctx) && e.button === 2) {
      if (typeof e.buttons === 'number') this.buttons.syncMask(e.buttons, 'right-released', ctx, cb);
      return;
    }

    const driving = canDrive(ctx);
    if (driving) {
      // The first driving click only requests capture. Never buffer it as a shot or auto-aim.
      if (!this.isCaptureActiveForInput(driving)) {
        this.buttons.suppressCaptureClick(e.button);
        if ((e.button === 0 || e.button === 2) && this.dom.acceptsTarget(e.target)) {
          this.requestPointerLock(suspended, ctx, cb);
        }
        return;
      }
      // A fresh locked press also recovers from a dropped pointerup during acquisition.
      this.buttons.clearSuppression(e.button);
    }

    const bit = e.button === 0 ? 1 : e.button === 2 ? 2 : e.button === 1 ? 4 : 0;
    const update = e.button === 0 ? 'left-pressed' : e.button === 2 ? 'right-pressed' : 'none';
    if (typeof e.buttons === 'number' && (bit === 0 || (e.buttons & bit) !== 0)) {
      this.buttons.syncMask(e.buttons, update, ctx, cb);
    } else if (e.button === 0 || e.button === 1 || e.button === 2) {
      this.injectMouseButton(e.button, true, false, ctx, cb);
    }

    if (!this.pointerLocked && !driving) {
      if (e.button === 0 || e.button === 1 || e.button === 2) {
        const mode = ctx.cameraMode === 4 && e.button === 0 ? 'pan' : 'look';
        this.beginDrag(e.pointerId, mode, e.clientX, e.clientY);
      }
    } else if (!this.pointerLocked && driving && !this.canUsePointerLock(driving) && this.capturePolicy.isMouseCaptured) {
      this.beginDrag(e.pointerId, 'look', e.clientX, e.clientY);
    }
  }

  public handlePointerMove(
    e: PointerEvent,
    suspended: boolean,
    ctxOrCameraMode: PointerDriverContext | CameraMode,
    cb: PointerCaptureCallbacks,
  ): void {
    if (suspended) return;
    this.syncNativePointerLockIfLost(cb);
    const ctx: PointerDriverContext =
      typeof ctxOrCameraMode === 'number'
        ? { cameraMode: ctxOrCameraMode, isLoggedInPlayer: true, robotActiveOnline: true, allowDirectDrive: true }
        : ctxOrCameraMode;
    const driving = canDrive(ctx);
    const captured = this.isCaptureActiveForInput(driving);
    if (e.pointerType === 'mouse' && typeof e.buttons === 'number') {
      if (driving && !captured) this.buttons.syncUnlockedDrivingMask(e.buttons, cb);
      else this.buttons.syncMask(e.buttons, 'none', ctx, cb);
    }
    if (this.pointerLocked || this.dragPointerId !== e.pointerId) return;
    if (e.pointerType === 'mouse' && driving && !captured) return;
    const dx = e.clientX - this.lastDragX;
    const dy = e.clientY - this.lastDragY;
    this.lastDragX = e.clientX;
    this.lastDragY = e.clientY;
    const pan = this.dragMode === 'pan' && ctx.cameraMode === 4;
    this.motion.accumulateDrag(dx, dy, pan, e.pointerType === 'touch');
  }

  public handlePointerUp(e: PointerEvent, ctx: PointerDriverContext, cb: PointerCaptureCallbacks): void {
    if (e.pointerType === 'mouse') {
      this.syncNativePointerLockIfLost(cb);
      const driving = canDrive(ctx);
      const captured = this.isCaptureActiveForInput(driving);
      if (driving && !captured) {
        this.buttons.clearSuppression(e.button);
        if (typeof e.buttons === 'number') this.buttons.syncUnlockedDrivingMask(e.buttons, cb);
      } else if (captured || this.dragPointerId !== null || this.buttons.held) {
        const update = e.button === 0 ? 'left-released' : e.button === 2 ? 'right-released' : 'none';
        if (typeof e.buttons === 'number') {
          this.buttons.syncMask(e.buttons, update, ctx, cb);
        } else if (e.button === 0 || e.button === 1 || e.button === 2) {
          this.injectMouseButton(e.button, false, false, ctx, cb);
        }
        if (this.buttons.held) return;
      }
    }
    if (this.dragPointerId === e.pointerId) this.releaseDragPointer();
  }

  public handlePointerCancel(e: PointerEvent, cb: PointerCaptureCallbacks): void {
    if ((e.pointerType === 'mouse' || this.buttons.held) && this.buttons.onCaptureLost()) {
      cb.onMouseButtonsChange?.(this.buttons.snapshot());
    }
    if (this.dragPointerId === e.pointerId || e.pointerType === 'mouse') this.releaseDragPointer();
  }

  public consumeDeltas(): ConsumedPointerDeltas {
    return this.motion.consumeDeltas(this.dragMode === 'look');
  }

  public discardDeltas(): void { this.motion.discardDeltas(); }

  public clearTransient(cb: PointerCaptureCallbacks): void {
    this.releaseDragPointer();
    this.discardDeltas();
    if (this.buttons.reset()) cb.onMouseButtonsChange?.(this.buttons.snapshot());
  }

  private tryEnterCapture(button: 0 | 2, ctx: PointerDriverContext): boolean {
    return button === 0
      ? this.capturePolicy.onViewportLeftClick(ctx.isLoggedInPlayer, ctx.robotActiveOnline, ctx.allowDirectDrive, ctx.cameraMode)
      : this.capturePolicy.onViewportRightClick(ctx.isLoggedInPlayer, ctx.robotActiveOnline, ctx.allowDirectDrive, ctx.cameraMode);
  }
}

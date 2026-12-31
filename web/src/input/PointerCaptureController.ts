import type { CameraMode, InputDeviceKind } from '@/contracts';
import {
  OfficialMouseSensitivity,
  ViewportMouseCapturePolicy,
  ViewportPointerButtonState,
} from './NativeInputModels';

export interface MouseButtonState {
  left: boolean;
  middle: boolean;
  right: boolean;
}

export interface PointerDriverContext {
  cameraMode: CameraMode;
  isLoggedInPlayer: boolean;
  robotActiveOnline: boolean;
  allowDirectDrive: boolean;
  autoAimMode?: 'off' | 'enemy' | 'both';
  isMcuMode?: boolean;
}

export interface PointerCaptureCallbacks {
  onMouseButtonsChange?: (buttons: MouseButtonState) => void;
  onPointerLockChange?: (locked: boolean) => void;
  onWheelZoom?: (deltaY: number) => void;
  onActiveDevice?: (device: InputDeviceKind) => void;
}

export interface PointerCaptureOptions {
  mouseSensitivity?: number;
  officialSensitivitySlider?: number;
  targetFps?: number;
  actualFps?: number;
  touchSensitivity?: number;
  invertYaw?: boolean;
  invertPitch?: boolean;
}

export interface ConsumedPointerDeltas {
  yawDeltaRad: number;
  pitchDeltaRad: number;
  mouseDxPx: number;
  mouseDyPx: number;
  wheelDelta: number;
  topDownPanDeltaPx?: { x: number; y: number };
  isDragLook: boolean;
}

export interface PointerDomBridge {
  isSuspended: () => boolean;
  getDriverContext: () => PointerDriverContext;
  getCallbacks: () => PointerCaptureCallbacks;
}

export const DEFAULT_MOUSE_SENSITIVITY = OfficialMouseSensitivity.evaluate(
  OfficialMouseSensitivity.DEFAULT_SLIDER_VALUE,
  60,
  60,
).effectiveRadPerPixel;
export const DEFAULT_TOUCH_SENSITIVITY = 0.0042;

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

/**
 * Manages browser Pointer Lock acquisition/release, drag-look/top-down pan fallback,
 * simultaneous LMB/MMB/RMB tracking, wheel zoom accumulation, and frame-rate-compensated
 * mouse & touch sensitivity curves.
 */
export class PointerCaptureController {
  private explicitMouseSensitivityOverride: number | null;
  private officialSensitivitySlider: number;
  private targetFps: number;
  private actualFps: number;
  private touchSensitivity: number;
  private invertYaw: boolean;
  private invertPitch: boolean;

  private readonly pointerButtons = new ViewportPointerButtonState();
  private readonly capturePolicy = new ViewportMouseCapturePolicy();
  private readonly mouseButtons: MouseButtonState = { left: false, middle: false, right: false };

  private pointerLocked = false;
  private dragPointerId: number | null = null;
  private dragMode: 'none' | 'look' | 'pan' = 'none';
  private lastDragX = 0;
  private lastDragY = 0;

  private pendingYawDeltaRad = 0;
  private pendingPitchDeltaRad = 0;
  private pendingRawMouseDxPx = 0;
  private pendingRawMouseDyPx = 0;
  private pendingWheelDelta = 0;
  private pendingTopDownPanX = 0;
  private pendingTopDownPanY = 0;

  private hostWindow: Window | null = null;
  private hostDocument: Document | null = null;
  private pointerTarget: HTMLElement | null = null;
  private bridge: PointerDomBridge | null = null;

  private readonly onMouseMoveBound = (e: MouseEvent) => {
    if (this.bridge) {
      this.handleMouseMove(e, this.bridge.isSuspended(), this.bridge.getDriverContext(), this.bridge.getCallbacks());
    }
  };
  private readonly onPointerDownBound = (e: PointerEvent) => {
    if (this.bridge) {
      this.handlePointerDown(e, this.bridge.isSuspended(), this.bridge.getDriverContext(), this.bridge.getCallbacks());
    }
  };
  private readonly onPointerMoveBound = (e: PointerEvent) => {
    if (this.bridge) {
      this.handlePointerMove(e, this.bridge.isSuspended(), this.bridge.getDriverContext(), this.bridge.getCallbacks());
    }
  };
  private readonly onPointerUpBound = (e: PointerEvent) => {
    if (this.bridge) this.handlePointerUp(e, this.bridge.getDriverContext(), this.bridge.getCallbacks());
  };
  private readonly onPointerCancelBound = (e: PointerEvent) => {
    if (this.bridge) this.handlePointerCancel(e, this.bridge.getCallbacks());
  };
  private readonly onWheelBound = (e: WheelEvent) => {
    if (this.bridge) this.handleWheel(e, this.bridge.isSuspended(), this.bridge.getCallbacks());
  };
  private readonly onContextMenuBound = (e: MouseEvent) => {
    if (this.bridge && !this.bridge.isSuspended()) e.preventDefault();
  };
  private readonly onPointerLockChangeBound = () => {
    if (this.bridge) this.syncPointerLockState(this.bridge.getCallbacks());
  };
  private readonly onPointerLockErrorBound = () => {
    if (this.bridge) this.onPointerLockError(this.bridge.getCallbacks());
  };

  constructor(options: PointerCaptureOptions = {}) {
    this.explicitMouseSensitivityOverride = options.mouseSensitivity ?? null;
    this.officialSensitivitySlider = options.officialSensitivitySlider ?? OfficialMouseSensitivity.DEFAULT_SLIDER_VALUE;
    this.targetFps = options.targetFps ?? 60;
    this.actualFps = options.actualFps ?? 60;
    this.touchSensitivity = options.touchSensitivity ?? DEFAULT_TOUCH_SENSITIVITY;
    this.invertYaw = Boolean(options.invertYaw);
    this.invertPitch = Boolean(options.invertPitch);
  }

  public attachDomListeners(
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
      target.addEventListener('pointerdown', this.onPointerDownBound as EventListener);
      target.addEventListener('pointermove', this.onPointerMoveBound as EventListener);
      target.addEventListener('wheel', this.onWheelBound as EventListener, { passive: false });
      target.addEventListener('contextmenu', this.onContextMenuBound as EventListener);
    }
    this.syncPointerLockState(bridge.getCallbacks());
  }

  public detachDomListeners(): void {
    this.releaseDragPointer();
    this.hostWindow?.removeEventListener('mousemove', this.onMouseMoveBound);
    this.hostWindow?.removeEventListener('pointerup', this.onPointerUpBound);
    this.hostWindow?.removeEventListener('pointercancel', this.onPointerCancelBound);
    this.hostDocument?.removeEventListener('pointerlockchange', this.onPointerLockChangeBound);
    this.hostDocument?.removeEventListener('pointerlockerror', this.onPointerLockErrorBound);

    const target = this.pointerTarget ?? this.hostDocument?.documentElement ?? null;
    if (target) {
      target.removeEventListener('pointerdown', this.onPointerDownBound as EventListener);
      target.removeEventListener('pointermove', this.onPointerMoveBound as EventListener);
      target.removeEventListener('wheel', this.onWheelBound as EventListener);
      target.removeEventListener('contextmenu', this.onContextMenuBound as EventListener);
    }
    this.pointerTarget = null;
    this.hostWindow = null;
    this.hostDocument = null;
    this.bridge = null;
  }

  public getPointerButtonState(): ViewportPointerButtonState { return this.pointerButtons; }
  public getCapturePolicy(): ViewportMouseCapturePolicy { return this.capturePolicy; }
  public getMouseButtons(): MouseButtonState { return { ...this.mouseButtons }; }

  private isNativePointerLockActive(): boolean {
    const lockEl = this.hostDocument?.pointerLockElement ?? null;
    if (!lockEl) return false;
    if (this.pointerTarget) {
      return lockEl === this.pointerTarget;
    }
    return true;
  }

  private isCaptureActiveForInput(canDrive: boolean): boolean {
    if (this.canUsePointerLock(canDrive)) {
      return this.pointerLocked && this.isNativePointerLockActive();
    }
    return this.pointerLocked || this.capturePolicy.isMouseCaptured;
  }

  public isPointerLocked(): boolean {
    if (this.hostDocument && this.bridge) {
      const canDrive = this.canDrive(this.bridge.getDriverContext());
      if (this.canUsePointerLock(canDrive)) {
        return this.pointerLocked && this.isNativePointerLockActive();
      }
    }
    return this.pointerLocked || this.capturePolicy.isMouseCaptured;
  }

  public syncNativePointerLockIfLost(cb: PointerCaptureCallbacks): void {
    if (this.pointerLocked && !this.isNativePointerLockActive()) {
      this.syncPointerLockState(cb);
    }
  }

  public setOfficialMouseSensitivity(slider0To100: number, targetFps?: number, actualFps?: number): void {
    this.explicitMouseSensitivityOverride = null;
    this.officialSensitivitySlider = Math.max(0, Math.min(100, slider0To100));
    if (targetFps !== undefined) this.targetFps = targetFps;
    if (actualFps !== undefined) this.actualFps = actualFps;
  }

  public updateFrameTiming(actualFps: number, targetFps?: number): void {
    if (Number.isFinite(actualFps) && actualFps > 0) this.actualFps = actualFps;
    if (targetFps !== undefined && Number.isFinite(targetFps) && targetFps > 0) this.targetFps = targetFps;
  }

  public getOfficialSensitivitySlider(): number {
    return this.officialSensitivitySlider;
  }

  public getEffectiveMouseSensitivityRadPerPx(): number {
    if (this.explicitMouseSensitivityOverride !== null) return this.explicitMouseSensitivityOverride;
    return OfficialMouseSensitivity.evaluate(this.officialSensitivitySlider, this.targetFps, this.actualFps).effectiveRadPerPixel;
  }

  public setSensitivity(opts: PointerCaptureOptions): void {
    if (opts.mouseSensitivity !== undefined) this.explicitMouseSensitivityOverride = opts.mouseSensitivity;
    if (opts.officialSensitivitySlider !== undefined) {
      this.explicitMouseSensitivityOverride = null;
      this.officialSensitivitySlider = opts.officialSensitivitySlider;
    }
    if (opts.targetFps !== undefined) this.targetFps = opts.targetFps;
    if (opts.actualFps !== undefined) this.actualFps = opts.actualFps;
    if (opts.touchSensitivity !== undefined) this.touchSensitivity = opts.touchSensitivity;
    if (opts.invertYaw !== undefined) this.invertYaw = opts.invertYaw;
    if (opts.invertPitch !== undefined) this.invertPitch = opts.invertPitch;
  }

  public canUsePointerLock(canDrive: boolean): boolean {
    if (!canDrive) return false;
    const target = this.pointerTarget ?? this.hostDocument?.documentElement;
    return Boolean(target && typeof target.requestPointerLock === 'function');
  }

  public requestPointerLock(suspended: boolean, ctx: PointerDriverContext, cb: PointerCaptureCallbacks): boolean {
    const canDrive = this.canDrive(ctx);
    if (suspended || !canDrive) return false;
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
    if (!this.canUsePointerLock(canDrive)) {
      if (!this.tryEnterCapture(0, ctx)) return false;
      cb.onPointerLockChange?.(true);
      return true;
    }
    const target = this.pointerTarget ?? this.hostDocument?.documentElement;
    if (!target) return false;
    const handleLockResult = (result: Promise<void> | void, allowFallback: boolean): void => {
      if (result && typeof (result as Promise<void>).then === 'function') {
        void (result as Promise<void>).then(
          () => {
            if (this.isNativePointerLockActive()) {
              this.syncPointerLockState(cb);
            }
          },
          (err: unknown) => {
            const errName = (err as { name?: string } | null)?.name;
            if (allowFallback && (errName === 'NotSupportedError' || errName === 'TypeError')) {
              try {
                const fallback = (target.requestPointerLock as () => Promise<void> | void)();
                handleLockResult(fallback, false);
              } catch {
                this.onPointerLockError(cb);
              }
            } else {
              this.onPointerLockError(cb);
            }
          },
        );
      } else if (this.isNativePointerLockActive()) {
        this.syncPointerLockState(cb);
      }
    };
    try {
      // Request raw unaccelerated mouse input on Windows/Chromium, falling back cleanly if unsupported.
      // Never mark capturePolicy captured optimistically before browser confirms pointerlockchange.
      const lockFn = target.requestPointerLock as (options?: { unadjustedMovement?: boolean }) => Promise<void> | void;
      handleLockResult(lockFn.call(target, { unadjustedMovement: true }), true);
      return true;
    } catch {
      try {
        const fallback = (target.requestPointerLock as () => Promise<void> | void)();
        handleLockResult(fallback, false);
        return true;
      } catch {
        this.onPointerLockError(cb);
        return false;
      }
    }
  }

  public exitPointerLock(cb: PointerCaptureCallbacks): void {
    const wasCaptured = this.isPointerLocked();
    const hadNativeLock = Boolean(this.hostDocument?.pointerLockElement);
    this.capturePolicy.onEscapeOrPanelOpened();
    this.pointerLocked = false;
    if (wasCaptured || hadNativeLock) {
      this.clearHeldMouseButtonsOnCaptureExit(cb);
    }
    if (hadNativeLock) {
      try { this.hostDocument?.exitPointerLock?.(); } catch { /* ignore */ }
    }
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

  private lastNativePointerLockExitMs = 0;
  private pointerLockAcquiredAtMs = 0;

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
    if (this.hostDocument?.pointerLockElement) {
      try { this.hostDocument.exitPointerLock?.(); } catch { /* ignore */ }
    }
    if (wasCaptured) {
      cb?.onPointerLockChange?.(false);
    }
  }

  public syncPointerLockState(cb: PointerCaptureCallbacks): void {
    const locked = this.isNativePointerLockActive();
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
    const target = this.pointerTarget ?? this.hostDocument?.documentElement ?? null;
    if (target && typeof target.setPointerCapture === 'function') {
      try {
        target.setPointerCapture(pointerId);
      } catch {
        /* ignore synthetic or uncapturable pointers */
      }
    }
  }

  private releaseDragPointer(): void {
    const id = this.dragPointerId;
    this.dragPointerId = null;
    this.dragMode = 'none';
    if (id === null) return;
    const target = this.pointerTarget ?? this.hostDocument?.documentElement ?? null;
    if (target && typeof target.releasePointerCapture === 'function') {
      try {
        if (typeof target.hasPointerCapture !== 'function' || target.hasPointerCapture(id)) {
          target.releasePointerCapture(id);
        }
      } catch {
        /* ignore already-released pointers */
      }
    }
  }

  private clearHeldMouseButtonsOnCaptureExit(cb?: PointerCaptureCallbacks): void {
    const hadMouse = this.mouseButtons.left || this.mouseButtons.middle || this.mouseButtons.right;
    this.mouseButtons.left = false;
    this.mouseButtons.middle = false;
    this.mouseButtons.right = false;
    this.pointerButtons.onPointerCaptureLost();
    this.releaseDragPointer();
    if (hadMouse) {
      cb?.onMouseButtonsChange?.({ ...this.mouseButtons });
    }
  }

  public accumulateLookDelta(dxPx: number, dyPx: number, sensitivity: number): void {
    this.pendingRawMouseDxPx += dxPx;
    this.pendingRawMouseDyPx += dyPx;
    this.pendingYawDeltaRad += dxPx * sensitivity * (this.invertYaw ? -1 : 1);
    this.pendingPitchDeltaRad += dyPx * sensitivity * (this.invertPitch ? 1 : -1);
  }

  public addTouchAimDelta(dxPx: number, dyPx: number, suspended: boolean, cb: PointerCaptureCallbacks): void {
    if (suspended || (dxPx === 0 && dyPx === 0)) return;
    this.accumulateLookDelta(dxPx, dyPx, this.touchSensitivity);
    cb.onActiveDevice?.('touch');
  }

  public injectMouseDelta(dxPx: number, dyPx: number, suspended: boolean, cb: PointerCaptureCallbacks): void {
    if (suspended) return;
    this.accumulateLookDelta(dxPx, dyPx, this.getEffectiveMouseSensitivityRadPerPx());
    if (dxPx !== 0 || dyPx !== 0) cb.onActiveDevice?.('keyboard-mouse');
  }

  public injectWheel(deltaNotches: number, suspended: boolean, cb: PointerCaptureCallbacks): void {
    if (suspended || !Number.isFinite(deltaNotches) || deltaNotches === 0) return;
    this.pendingWheelDelta += deltaNotches;
    cb.onWheelZoom?.(deltaNotches);
  }

  public injectMouseButton(
    button: 0 | 1 | 2,
    pressed: boolean,
    acquireCapture: boolean,
    ctx: PointerDriverContext,
    cb: PointerCaptureCallbacks,
  ): void {
    const ignoreRight = this.shouldIgnoreRightButton(ctx);
    if (button === 2 && ignoreRight) {
      if (this.mouseButtons.right || this.pointerButtons.isRawRightPressed) {
        this.mouseButtons.right = false;
        this.pointerButtons.sync(
          this.pointerButtons.isRawLeftPressed,
          false,
          'right-released',
          this.isPointerLocked(),
        );
        cb.onMouseButtonsChange?.({ ...this.mouseButtons });
      }
      return;
    }

    if (pressed && acquireCapture && !this.isPointerLocked() && this.canDrive(ctx) && (button === 0 || button === 2)) {
      if (this.tryEnterCapture(button, ctx)) {
        if (button === 0) this.pointerButtons.markCaptureEnteredByLeftButton();
        else this.pointerButtons.markCaptureEnteredByRightButton();
        cb.onPointerLockChange?.(true);
      }
    }

    let changed = false;
    if (button === 0) {
      const syncRes = this.pointerButtons.sync(
        pressed,
        this.pointerButtons.isRawRightPressed,
        pressed ? 'left-pressed' : 'left-released',
        this.isPointerLocked(),
      );
      changed = this.mouseButtons.left !== syncRes.isLeftPressed;
      this.mouseButtons.left = syncRes.isLeftPressed;
    } else if (button === 1) {
      changed = this.mouseButtons.middle !== pressed;
      this.mouseButtons.middle = pressed;
    } else if (button === 2) {
      const syncRes = this.pointerButtons.sync(
        this.pointerButtons.isRawLeftPressed,
        pressed,
        pressed ? 'right-pressed' : 'right-released',
        this.isPointerLocked(),
      );
      changed = this.mouseButtons.right !== syncRes.isRightPressed;
      this.mouseButtons.right = syncRes.isRightPressed;
    }

    if (pressed) cb.onActiveDevice?.('keyboard-mouse');
    if (changed) cb.onMouseButtonsChange?.({ ...this.mouseButtons });
  }

  public handleWheel(e: WheelEvent, suspended: boolean, cb: PointerCaptureCallbacks): void {
    if (suspended) return;
    e.preventDefault();
    const raw = -e.deltaY / 100;
    const notches = Math.max(-3, Math.min(3, Math.abs(raw) < 0.05 ? -Math.sign(e.deltaY) : raw));
    if (notches !== 0 && Number.isFinite(notches)) {
      this.pendingWheelDelta += notches;
      cb.onWheelZoom?.(notches);
    }
  }

  public handleMouseMove(
    e: MouseEvent,
    suspended: boolean,
    ctx: PointerDriverContext,
    cb: PointerCaptureCallbacks,
  ): void {
    if (suspended) return;
    if (this.pointerLocked && !this.isNativePointerLockActive()) {
      this.syncPointerLockState(cb);
    }
    const canDrive = this.canDrive(ctx);
    const captureActive = this.isCaptureActiveForInput(canDrive);
    // Multi-button pointer mask sync at top BEFORE any movementX/movementY early returns so
    // RMB+LMB simultaneous press/release edges are NEVER dropped during pointer lock or drag!
    if (typeof e.buttons === 'number') {
      if (canDrive && !captureActive) {
        this.syncUnlockedDrivingMouseBitmask(e.buttons, cb);
      } else {
        const hasTrackedMouseInteraction =
          captureActive ||
          this.dragPointerId !== null ||
          this.mouseButtons.left ||
          this.mouseButtons.middle ||
          this.mouseButtons.right;
        if (hasTrackedMouseInteraction) {
          this.syncMouseButtonsFromBitmask(e.buttons, 'none', ctx, cb);
        }
      }
    }
    if (!this.pointerLocked) return;
    const rawEvents: readonly MouseEvent[] =
      typeof (e as PointerEvent).getCoalescedEvents === 'function'
        ? (() => {
            const list = (e as PointerEvent).getCoalescedEvents();
            return list && list.length > 0 ? list : [e];
          })()
        : [e];
    const nowMs = performance.now();
    const recentlyLocked = this.pointerLockAcquiredAtMs > 0 && nowMs - this.pointerLockAcquiredAtMs < 120;
    let totalDx = 0;
    let totalDy = 0;
    for (const sample of rawEvents) {
      const mx = sample.movementX || 0;
      const my = sample.movementY || 0;
      if (mx === 0 && my === 0) continue;
      // Guard Chromium Windows pointer-lock jump spikes on lock acquisition or high-polling mice.
      const mag = Math.hypot(mx, my);
      if (recentlyLocked && mag > 300) continue;
      if (mag > 450) continue;
      totalDx += mx;
      totalDy += my;
    }
    if (totalDx === 0 && totalDy === 0) return;
    this.accumulateLookDelta(totalDx, totalDy, this.getEffectiveMouseSensitivityRadPerPx());
    cb.onActiveDevice?.('keyboard-mouse');
  }

  public handlePointerDown(e: PointerEvent, suspended: boolean, ctx: PointerDriverContext, cb: PointerCaptureCallbacks): void {
    if (suspended || isEditableElement(e.target)) return;
    if (e.pointerType === 'mouse') {
      if (this.pointerLocked && !this.isNativePointerLockActive()) {
        this.syncPointerLockState(cb);
      }

      const ignoreRight = this.shouldIgnoreRightButton(ctx);
      if (ignoreRight && e.button === 2) {
        if (typeof e.buttons === 'number') {
          this.syncMouseButtonsFromBitmask(e.buttons, 'right-released', ctx, cb);
        }
        return;
      }

      const canDrive = this.canDrive(ctx);
      if (canDrive) {
        const isCapturedBeforeClick = this.isCaptureActiveForInput(canDrive);
        if (!isCapturedBeforeClick) {
          // Strict "Lock First, Fire Only on Subsequent Clicks" gate:
          // Never allow an unlocked desktop click in driving views (FPV Mode 1 / TPV Mode 2)
          // to fire, buffer a fire trigger, activate auto-aim, or fall back to unlocked drag-look.
          if (e.button === 0) {
            this.pointerButtons.markCaptureEnteredByLeftButton();
          } else if (e.button === 2) {
            this.pointerButtons.markCaptureEnteredByRightButton();
          }
          if (
            (e.button === 0 || e.button === 2) &&
            (this.pointerTarget === null || !e.target || e.target === this.pointerTarget)
          ) {
            this.requestPointerLock(suspended, ctx, cb);
          }
          return;
        }

        // Fresh press AFTER pointer lock is already active: clear any stale suppression on that button
        // (protects against rare OS/browser dropped pointerup during pointer-lock transition).
        if (e.button === 0) {
          this.pointerButtons.clearLeftSuppression();
        } else if (e.button === 2) {
          this.pointerButtons.clearRightSuppression();
        }
      }

      // Sync full pointer bitmask (falling back to single button merge for synthetic events omitting e.buttons).
      const btnBit = e.button === 0 ? 1 : e.button === 2 ? 2 : e.button === 1 ? 4 : 0;
      const update =
        e.button === 0 ? 'left-pressed' : e.button === 2 ? 'right-pressed' : 'none';
      if (typeof e.buttons === 'number' && (btnBit === 0 || (e.buttons & btnBit) !== 0)) {
        this.syncMouseButtonsFromBitmask(e.buttons, update, ctx, cb);
      } else if (e.button === 0 || e.button === 1 || e.button === 2) {
        this.injectMouseButton(e.button, true, false, ctx, cb);
      }

      if (!this.pointerLocked && !canDrive) {
        this.beginDrag(e.pointerId, ctx.cameraMode === 4 && e.button === 0 ? 'pan' : 'look', e.clientX, e.clientY);
      } else if (
        !this.pointerLocked &&
        canDrive &&
        !this.canUsePointerLock(canDrive) &&
        this.capturePolicy.isMouseCaptured
      ) {
        this.beginDrag(e.pointerId, 'look', e.clientX, e.clientY);
      }
    } else if ((e.pointerType === 'touch' || e.pointerType === 'pen') && this.dragPointerId === null) {
      this.beginDrag(e.pointerId, 'look', e.clientX, e.clientY);
      cb.onActiveDevice?.('touch');
    }
  }

  public handlePointerMove(
    e: PointerEvent,
    suspended: boolean,
    ctxOrCameraMode: PointerDriverContext | CameraMode,
    cb: PointerCaptureCallbacks,
  ): void {
    if (suspended) return;
    if (this.pointerLocked && !this.isNativePointerLockActive()) {
      this.syncPointerLockState(cb);
    }
    const ctx: PointerDriverContext =
      typeof ctxOrCameraMode === 'number'
        ? { cameraMode: ctxOrCameraMode, isLoggedInPlayer: true, robotActiveOnline: true, allowDirectDrive: true }
        : ctxOrCameraMode;
    const canDrive = this.canDrive(ctx);
    const captureActive = this.isCaptureActiveForInput(canDrive);
    // Sync full button bitmask at top BEFORE pointerLocked / dragPointerId / dx=0,dy=0 early returns!
    if (e.pointerType === 'mouse' && typeof e.buttons === 'number') {
      if (canDrive && !captureActive) {
        this.syncUnlockedDrivingMouseBitmask(e.buttons, cb);
      } else {
        this.syncMouseButtonsFromBitmask(e.buttons, 'none', ctx, cb);
      }
    }
    if (this.pointerLocked || this.dragPointerId !== e.pointerId) return;
    if (e.pointerType === 'mouse' && canDrive && !captureActive) return;
    const dx = e.clientX - this.lastDragX;
    const dy = e.clientY - this.lastDragY;
    this.lastDragX = e.clientX;
    this.lastDragY = e.clientY;
    if (dx === 0 && dy === 0) return;
    if (this.dragMode === 'pan' && ctx.cameraMode === 4) {
      this.pendingTopDownPanX += dx;
      this.pendingTopDownPanY += dy;
      return;
    }
    this.accumulateLookDelta(dx, dy, e.pointerType === 'touch' ? this.touchSensitivity : this.getEffectiveMouseSensitivityRadPerPx());
  }

  public handlePointerUp(e: PointerEvent, ctx: PointerDriverContext, cb: PointerCaptureCallbacks): void {
    if (e.pointerType === 'mouse') {
      if (this.pointerLocked && !this.isNativePointerLockActive()) {
        this.syncPointerLockState(cb);
      }
      const canDrive = this.canDrive(ctx);
      const captureActive = this.isCaptureActiveForInput(canDrive);
      if (canDrive && !captureActive) {
        if (e.button === 0) this.pointerButtons.clearLeftSuppression();
        else if (e.button === 2) this.pointerButtons.clearRightSuppression();
        if (typeof e.buttons === 'number') {
          this.syncUnlockedDrivingMouseBitmask(e.buttons, cb);
        }
        if (this.dragPointerId === e.pointerId) {
          this.releaseDragPointer();
        }
        return;
      }
      const update =
        e.button === 0 ? 'left-released' : e.button === 2 ? 'right-released' : 'none';
      if (typeof e.buttons === 'number') {
        this.syncMouseButtonsFromBitmask(e.buttons, update, ctx, cb);
      } else if (e.button === 0 || e.button === 1 || e.button === 2) {
        this.injectMouseButton(e.button, false, false, ctx, cb);
      }
      if (
        this.dragPointerId === e.pointerId &&
        !this.mouseButtons.left &&
        !this.mouseButtons.right &&
        !this.mouseButtons.middle
      ) {
        this.releaseDragPointer();
      }
      return;
    }
    if (this.dragPointerId === e.pointerId) {
      this.releaseDragPointer();
    }
  }

  public handlePointerCancel(e: PointerEvent, cb: PointerCaptureCallbacks): void {
    if (e.pointerType === 'mouse' || this.mouseButtons.left || this.mouseButtons.middle || this.mouseButtons.right) {
      const hadMouse = this.mouseButtons.left || this.mouseButtons.middle || this.mouseButtons.right;
      this.mouseButtons.left = false;
      this.mouseButtons.middle = false;
      this.mouseButtons.right = false;
      this.pointerButtons.onPointerCaptureLost();
      if (hadMouse) cb.onMouseButtonsChange?.({ ...this.mouseButtons });
    }
    if (this.dragPointerId === e.pointerId || e.pointerType === 'mouse') {
      this.releaseDragPointer();
    }
  }

  private shouldIgnoreRightButton(ctx: PointerDriverContext): boolean {
    if (ctx.isMcuMode) return false;
    return ctx.autoAimMode === 'off' && this.canDrive(ctx);
  }

  private syncUnlockedDrivingMouseBitmask(buttonsMask: number, cb: PointerCaptureCallbacks): void {
    if ((buttonsMask & 1) === 0) {
      this.pointerButtons.clearLeftSuppression();
    }
    if ((buttonsMask & 2) === 0) {
      this.pointerButtons.clearRightSuppression();
    }
    const hadMouse = this.mouseButtons.left || this.mouseButtons.middle || this.mouseButtons.right;
    if (
      hadMouse ||
      this.pointerButtons.isRawLeftPressed ||
      this.pointerButtons.isRawRightPressed ||
      this.pointerButtons.hasPendingLeftClick
    ) {
      this.mouseButtons.left = false;
      this.mouseButtons.middle = false;
      this.mouseButtons.right = false;
      const keepLeftSupp = this.pointerButtons.isLeftSuppressedUntilRelease;
      const keepRightSupp = this.pointerButtons.isRightSuppressedUntilRelease;
      this.pointerButtons.reset();
      if (keepLeftSupp) this.pointerButtons.markCaptureEnteredByLeftButton();
      if (keepRightSupp) this.pointerButtons.markCaptureEnteredByRightButton();
      if (hadMouse) cb.onMouseButtonsChange?.({ ...this.mouseButtons });
    }
  }

  private syncMouseButtonsFromBitmask(
    buttonsMask: number,
    update: 'none' | 'left-pressed' | 'left-released' | 'right-pressed' | 'right-released',
    ctx: PointerDriverContext,
    cb: PointerCaptureCallbacks,
  ): void {
    const ignoreRight = this.shouldIgnoreRightButton(ctx);
    const effectiveUpdate =
      ignoreRight && update === 'right-pressed' ? 'right-released' : update;
    const rawLeft = (buttonsMask & 1) !== 0;
    const rawRight = !ignoreRight && (buttonsMask & 2) !== 0;
    const rawMiddle = (buttonsMask & 4) !== 0;

    const nextLeft =
      effectiveUpdate === 'left-pressed'
        ? true
        : effectiveUpdate === 'left-released'
          ? false
          : rawLeft;
    const nextRight =
      effectiveUpdate === 'right-pressed'
        ? true
        : effectiveUpdate === 'right-released'
          ? false
          : rawRight;

    const syncRes = this.pointerButtons.sync(nextLeft, nextRight, effectiveUpdate, this.isPointerLocked());
    const visibleLeft = syncRes.isLeftPressed;
    const visibleRight = syncRes.isRightPressed;

    const changed =
      visibleLeft !== this.mouseButtons.left ||
      visibleRight !== this.mouseButtons.right ||
      rawMiddle !== this.mouseButtons.middle;

    this.mouseButtons.left = visibleLeft;
    this.mouseButtons.right = visibleRight;
    this.mouseButtons.middle = rawMiddle;

    if (syncRes.leftPressedEdge || syncRes.rightPressedEdge || (changed && rawMiddle)) {
      cb.onActiveDevice?.('keyboard-mouse');
    }
    if (changed) cb.onMouseButtonsChange?.({ ...this.mouseButtons });
  }

  public consumeDeltas(): ConsumedPointerDeltas {
    const out: ConsumedPointerDeltas = {
      yawDeltaRad: this.pendingYawDeltaRad,
      pitchDeltaRad: this.pendingPitchDeltaRad,
      mouseDxPx: this.pendingRawMouseDxPx,
      mouseDyPx: this.pendingRawMouseDyPx,
      wheelDelta: this.pendingWheelDelta,
      topDownPanDeltaPx: this.pendingTopDownPanX !== 0 || this.pendingTopDownPanY !== 0
        ? { x: this.pendingTopDownPanX, y: this.pendingTopDownPanY } : undefined,
      isDragLook: this.dragMode === 'look',
    };
    this.discardDeltas();
    return out;
  }

  public discardDeltas(): void {
    this.pendingYawDeltaRad = 0;
    this.pendingPitchDeltaRad = 0;
    this.pendingRawMouseDxPx = 0;
    this.pendingRawMouseDyPx = 0;
    this.pendingWheelDelta = 0;
    this.pendingTopDownPanX = 0;
    this.pendingTopDownPanY = 0;
  }

  public clearTransient(cb: PointerCaptureCallbacks): void {
    this.releaseDragPointer();
    this.discardDeltas();
    const hadMouse = this.mouseButtons.left || this.mouseButtons.middle || this.mouseButtons.right;
    this.mouseButtons.left = false;
    this.mouseButtons.middle = false;
    this.mouseButtons.right = false;
    this.pointerButtons.reset();
    if (hadMouse) cb.onMouseButtonsChange?.({ ...this.mouseButtons });
  }

  private canDrive(ctx: PointerDriverContext): boolean {
    return ViewportMouseCapturePolicy.canDriveRobot(
      ctx.isLoggedInPlayer, ctx.robotActiveOnline, ctx.allowDirectDrive, ctx.cameraMode,
    );
  }

  private tryEnterCapture(button: 0 | 2, ctx: PointerDriverContext): boolean {
    return button === 0
      ? this.capturePolicy.onViewportLeftClick(ctx.isLoggedInPlayer, ctx.robotActiveOnline, ctx.allowDirectDrive, ctx.cameraMode)
      : this.capturePolicy.onViewportRightClick(ctx.isLoggedInPlayer, ctx.robotActiveOnline, ctx.allowDirectDrive, ctx.cameraMode);
  }
}

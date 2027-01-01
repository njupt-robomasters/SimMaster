import { ViewportMouseCapturePolicy, ViewportPointerButtonState, type PointerButtonUpdate } from './NativeInputModels';
import type { MouseButtonState, PointerCaptureCallbacks, PointerDriverContext } from './InputTypes';

export function canDrive(ctx: PointerDriverContext): boolean {
  return ViewportMouseCapturePolicy.canDriveRobot(
    ctx.isLoggedInPlayer, ctx.robotActiveOnline, ctx.allowDirectDrive, ctx.cameraMode,
  );
}

export function shouldIgnoreRightButton(ctx: PointerDriverContext): boolean {
  return !ctx.isMcuMode && ctx.autoAimMode === 'off' && canDrive(ctx);
}

/** Keep raw press edges and the visible button state distinct during lock acquisition. */
export class PointerMouseButtons {
  readonly edges = new ViewportPointerButtonState();
  private readonly visible: MouseButtonState = { left: false, middle: false, right: false };

  constructor(private readonly isPointerLocked: () => boolean) {}

  get held(): boolean {
    return this.visible.left || this.visible.middle || this.visible.right;
  }

  snapshot(): MouseButtonState {
    return { ...this.visible };
  }

  private clearVisible(): void {
    this.visible.left = false;
    this.visible.middle = false;
    this.visible.right = false;
  }

  reset(): boolean {
    const hadMouse = this.held;
    this.clearVisible();
    this.edges.reset();
    return hadMouse;
  }

  onCaptureLost(): boolean {
    const hadMouse = this.held;
    this.clearVisible();
    this.edges.onPointerCaptureLost();
    return hadMouse;
  }

  suppressCaptureClick(button: number): void {
    if (button === 0) this.edges.markCaptureEnteredByLeftButton();
    else if (button === 2) this.edges.markCaptureEnteredByRightButton();
  }

  clearSuppression(button: number): void {
    if (button === 0) this.edges.clearLeftSuppression();
    else if (button === 2) this.edges.clearRightSuppression();
  }

  releaseIgnoredRight(cb: PointerCaptureCallbacks): void {
    if (!this.visible.right && !this.edges.isRawRightPressed) return;
    this.visible.right = false;
    this.edges.sync(this.edges.isRawLeftPressed, false, 'right-released', this.isPointerLocked());
    cb.onMouseButtonsChange?.(this.snapshot());
  }

  inject(button: 0 | 1 | 2, pressed: boolean, cb: PointerCaptureCallbacks): void {
    let changed = false;
    if (button === 0) {
      const syncRes = this.edges.sync(
        pressed,
        this.edges.isRawRightPressed,
        pressed ? 'left-pressed' : 'left-released',
        this.isPointerLocked(),
      );
      changed = this.visible.left !== syncRes.isLeftPressed;
      this.visible.left = syncRes.isLeftPressed;
    } else if (button === 1) {
      changed = this.visible.middle !== pressed;
      this.visible.middle = pressed;
    } else if (button === 2) {
      const syncRes = this.edges.sync(
        this.edges.isRawLeftPressed,
        pressed,
        pressed ? 'right-pressed' : 'right-released',
        this.isPointerLocked(),
      );
      changed = this.visible.right !== syncRes.isRightPressed;
      this.visible.right = syncRes.isRightPressed;
    }

    if (pressed) cb.onActiveDevice?.('keyboard-mouse');
    if (changed) cb.onMouseButtonsChange?.(this.snapshot());
  }

  syncUnlockedDrivingMask(buttonsMask: number, cb: PointerCaptureCallbacks): void {
    if ((buttonsMask & 1) === 0) this.edges.clearLeftSuppression();
    if ((buttonsMask & 2) === 0) this.edges.clearRightSuppression();
    if (!this.held && !this.edges.isRawLeftPressed && !this.edges.isRawRightPressed && !this.edges.hasPendingLeftClick) return;

    // Suppress the click that requested capture even if the browser has not confirmed it yet.
    const keepLeft = this.edges.isLeftSuppressedUntilRelease;
    const keepRight = this.edges.isRightSuppressedUntilRelease;
    const hadMouse = this.reset();
    if (keepLeft) this.edges.markCaptureEnteredByLeftButton();
    if (keepRight) this.edges.markCaptureEnteredByRightButton();
    if (hadMouse) cb.onMouseButtonsChange?.(this.snapshot());
  }

  syncMask(
    buttonsMask: number,
    update: PointerButtonUpdate,
    ctx: PointerDriverContext,
    cb: PointerCaptureCallbacks,
  ): void {
    const ignoreRight = shouldIgnoreRightButton(ctx);
    const effectiveUpdate =
      ignoreRight && update === 'right-pressed' ? 'right-released' : update;
    const rawLeft = (buttonsMask & 1) !== 0;
    const rawRight = !ignoreRight && (buttonsMask & 2) !== 0;
    const rawMiddle = (buttonsMask & 4) !== 0;

    const syncRes = this.edges.sync(rawLeft, rawRight, effectiveUpdate, this.isPointerLocked());
    const visibleLeft = syncRes.isLeftPressed;
    const visibleRight = syncRes.isRightPressed;

    const changed =
      visibleLeft !== this.visible.left ||
      visibleRight !== this.visible.right ||
      rawMiddle !== this.visible.middle;

    this.visible.left = visibleLeft;
    this.visible.right = visibleRight;
    this.visible.middle = rawMiddle;

    if (syncRes.leftPressedEdge || syncRes.rightPressedEdge || (changed && rawMiddle)) {
      cb.onActiveDevice?.('keyboard-mouse');
    }
    if (changed) cb.onMouseButtonsChange?.(this.snapshot());
  }
}

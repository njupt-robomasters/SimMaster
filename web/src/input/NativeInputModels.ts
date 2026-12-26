import type { CameraMode } from '@/contracts';

const DEG_TO_RAD = Math.PI / 180;

/**
 * 1:1 port of native `OfficialMouseSensitivity` (`SimMaster.Core/CameraController.cs`):
 * - Slider range 0..100 (default 36 => 0.36).
 * - Official 33 ms single-frame model scales effective turn rate with `60 / targetFps`.
 * - Frame-drop compensation scales by `actualFps / targetFps` when `actualFps < targetFps`.
 */
export interface OfficialSensitivityResult {
  normalizedSensitivity: number;
  targetFpsFactor: number;
  rawActualFpsFactor: number;
  frameDropCompensation: number;
  effectiveDegPerPixel: number;
  effectiveRadPerPixel: number;
}

export const OfficialMouseSensitivity = {
  DEFAULT_SLIDER_VALUE: 36,
  DEFAULT_NORMALIZED: 0.36,
  BASE_DEG_PER_PIXEL_AT_60FPS: 0.6,

  normalizeTargetFps(targetFps: number): number {
    if (!Number.isFinite(targetFps) || targetFps <= 0) return 60;
    return Math.max(24, Math.min(360, Math.round(targetFps)));
  },

  evaluate(
    sensitivity0To100: number,
    targetFps = 60,
    actualFps = 60,
  ): OfficialSensitivityResult {
    const clampedSlider = Number.isFinite(sensitivity0To100)
      ? Math.max(0, Math.min(100, sensitivity0To100))
      : this.DEFAULT_SLIDER_VALUE;
    const norm = clampedSlider / 100.0;
    const safeTarget = this.normalizeTargetFps(targetFps);
    const targetFpsFactor = 60.0 / safeTarget;
    const clampedActual =
      Number.isFinite(actualFps) && actualFps > 1.0
        ? Math.max(5.0, Math.min(safeTarget, actualFps))
        : safeTarget;
    const rawActualFpsFactor = 60.0 / clampedActual;
    const frameDropCompensation = clampedActual < safeTarget ? clampedActual / safeTarget : 1.0;
    const effectiveFactor = rawActualFpsFactor * frameDropCompensation;
    const effectiveDegPerPixel = this.BASE_DEG_PER_PIXEL_AT_60FPS * norm * effectiveFactor;
    return {
      normalizedSensitivity: norm,
      targetFpsFactor,
      rawActualFpsFactor,
      frameDropCompensation,
      effectiveDegPerPixel,
      effectiveRadPerPixel: effectiveDegPerPixel * DEG_TO_RAD,
    };
  },

  evaluateNormalized(
    sensitivity0To1: number,
    targetFps = 60,
    actualFps = 60,
  ): OfficialSensitivityResult {
    const clamped = Number.isFinite(sensitivity0To1)
      ? Math.max(0, Math.min(1, sensitivity0To1))
      : this.DEFAULT_NORMALIZED;
    return this.evaluate(Math.round(clamped * 100), targetFps, actualFps);
  },
} as const;

export type PointerButtonUpdate =
  | 'none'
  | 'left-pressed'
  | 'left-released'
  | 'right-pressed'
  | 'right-released';

export interface PointerButtonSyncResult {
  leftPressedEdge: boolean;
  leftReleasedEdge: boolean;
  rightPressedEdge: boolean;
  rightReleasedEdge: boolean;
  isLeftPressed: boolean;
  isRightPressed: boolean;
}

/**
 * 1:1 port of native `ViewportPointerButtonState` (`ViewportMouseCapturePolicy.cs`):
 * - Tracks simultaneous LMB/RMB edges cleanly across pointer events.
 * - Suppresses accidental LMB firing AND premature RMB auto-aim on the very click that
 *   acquires pointer lock (`suppressLeftUntilRelease` / `suppressRightUntilRelease`),
 *   requiring a fresh press after pointer lock is active.
 */
export class ViewportPointerButtonState {
  private leftPressed = false;
  private rightPressed = false;
  private suppressLeftUntilRelease = false;
  private suppressRightUntilRelease = false;
  private pendingLeftClick = false;

  get isLeftPressed(): boolean {
    return this.leftPressed && !this.suppressLeftUntilRelease;
  }

  get isRightPressed(): boolean {
    return this.rightPressed && !this.suppressRightUntilRelease;
  }

  get isRawLeftPressed(): boolean {
    return this.leftPressed;
  }

  get isRawRightPressed(): boolean {
    return this.rightPressed;
  }

  get isLeftSuppressedUntilRelease(): boolean {
    return this.suppressLeftUntilRelease;
  }

  get isRightSuppressedUntilRelease(): boolean {
    return this.suppressRightUntilRelease;
  }

  get hasPendingLeftClick(): boolean {
    return this.pendingLeftClick;
  }

  sync(
    isLeftButtonPressed: boolean,
    isRightButtonPressed: boolean,
    update: PointerButtonUpdate,
    _isMouseCaptured: boolean,
  ): PointerButtonSyncResult {
    const prevLeft = this.leftPressed;
    const prevRight = this.rightPressed;

    const nextLeft =
      update === 'left-pressed'
        ? true
        : update === 'left-released'
          ? false
          : isLeftButtonPressed;
    const nextRight =
      update === 'right-pressed'
        ? true
        : update === 'right-released'
          ? false
          : isRightButtonPressed;

    const leftPressedEdge = (!prevLeft && nextLeft) || update === 'left-pressed';
    const leftReleasedEdge = (prevLeft && !nextLeft) || update === 'left-released';
    const rightPressedEdge = (!prevRight && nextRight) || update === 'right-pressed';
    const rightReleasedEdge = (prevRight && !nextRight) || update === 'right-released';

    this.leftPressed = nextLeft;
    this.rightPressed = nextRight;

    if (leftReleasedEdge || !nextLeft) {
      this.suppressLeftUntilRelease = false;
    }
    if (rightReleasedEdge || !nextRight) {
      this.suppressRightUntilRelease = false;
    }

    if (leftPressedEdge && !this.suppressLeftUntilRelease) {
      this.pendingLeftClick = true;
    }

    const effectiveLeft = nextLeft && !this.suppressLeftUntilRelease;
    const effectiveRight = nextRight && !this.suppressRightUntilRelease;

    return {
      leftPressedEdge: leftPressedEdge && !this.suppressLeftUntilRelease,
      leftReleasedEdge,
      rightPressedEdge: rightPressedEdge && !this.suppressRightUntilRelease,
      rightReleasedEdge,
      isLeftPressed: effectiveLeft,
      isRightPressed: effectiveRight,
    };
  }

  markCaptureEnteredByLeftButton(): void {
    this.suppressLeftUntilRelease = true;
    this.pendingLeftClick = false;
  }

  markCaptureEnteredByRightButton(): void {
    this.suppressRightUntilRelease = true;
  }

  clearLeftSuppression(): void {
    this.suppressLeftUntilRelease = false;
  }

  clearRightSuppression(): void {
    this.suppressRightUntilRelease = false;
  }

  consumeLeftFireInput(): boolean {
    const fire = !this.suppressLeftUntilRelease && (this.leftPressed || this.pendingLeftClick);
    this.pendingLeftClick = false;
    return fire;
  }

  clearPendingClick(): void {
    this.pendingLeftClick = false;
  }

  onPointerCaptureLost(): void {
    this.leftPressed = false;
    this.rightPressed = false;
    this.suppressLeftUntilRelease = false;
    this.suppressRightUntilRelease = false;
    this.pendingLeftClick = false;
  }

  reset(): void {
    this.leftPressed = false;
    this.rightPressed = false;
    this.suppressLeftUntilRelease = false;
    this.suppressRightUntilRelease = false;
    this.pendingLeftClick = false;
  }
}

export interface MouseDragOutcome {
  applyRobotGimbalLook: boolean;
  applyCameraLook: boolean;
  applyTopDownPan: boolean;
  applySpectatorTpvOrbit: boolean;
}

/**
 * 1:1 port of native `ViewportMouseCapturePolicy` (`ViewportMouseCapturePolicy.cs`):
 * - Modes 1 (FPV) and 2 (TPV) for logged-in active drivers share unified capture rules.
 * - Modes 3 (Broadcast), 4 (TopDown), 5 (FreeFly), and Spectator NEVER capture mouse and NEVER drive robots.
 * - Two-stage ESC: 1st ESC releases capture without opening Pause Rail; 2nd ESC opens Pause Rail.
 */
export class ViewportMouseCapturePolicy {
  private captured = false;

  get isMouseCaptured(): boolean {
    return this.captured;
  }

  static isDrivingCameraMode(mode: CameraMode): boolean {
    return mode === 1 || mode === 2;
  }

  static canDriveRobot(
    isLoggedInPlayer: boolean,
    robotActiveOnline: boolean,
    allowDirectDrive: boolean,
    mode: CameraMode,
  ): boolean {
    return (
      isLoggedInPlayer &&
      robotActiveOnline &&
      allowDirectDrive &&
      ViewportMouseCapturePolicy.isDrivingCameraMode(mode)
    );
  }

  static canEnterMouseCapture(
    isLoggedInPlayer: boolean,
    robotActiveOnline: boolean,
    allowDirectDrive: boolean,
    mode: CameraMode,
  ): boolean {
    return ViewportMouseCapturePolicy.canDriveRobot(
      isLoggedInPlayer,
      robotActiveOnline,
      allowDirectDrive,
      mode,
    );
  }

  tryAutoCaptureOnArenaEntry(
    isLoggedInPlayer: boolean,
    robotActiveOnline: boolean,
    allowDirectDrive: boolean,
    mode: CameraMode,
  ): boolean {
    this.captured = ViewportMouseCapturePolicy.canEnterMouseCapture(
      isLoggedInPlayer,
      robotActiveOnline,
      allowDirectDrive,
      mode,
    );
    return this.captured;
  }

  onViewportLeftClick(
    isLoggedInPlayer: boolean,
    robotActiveOnline: boolean,
    allowDirectDrive: boolean,
    mode: CameraMode,
  ): boolean {
    return this.tryAutoCaptureOnArenaEntry(
      isLoggedInPlayer,
      robotActiveOnline,
      allowDirectDrive,
      mode,
    );
  }

  onViewportRightClick(
    isLoggedInPlayer: boolean,
    robotActiveOnline: boolean,
    allowDirectDrive: boolean,
    mode: CameraMode,
  ): boolean {
    return this.onViewportLeftClick(
      isLoggedInPlayer,
      robotActiveOnline,
      allowDirectDrive,
      mode,
    );
  }

  tryConsumeEscapeToReleaseCapture(): boolean {
    if (!this.captured) return false;
    this.captured = false;
    return true;
  }

  onEscapeOrPanelOpened(): void {
    this.captured = false;
  }

  onWindowDeactivated(): void {
    this.captured = false;
  }

  onLoggedOutOrEjected(): void {
    this.captured = false;
  }

  onCameraModeChanged(nextMode: CameraMode): void {
    if (!ViewportMouseCapturePolicy.isDrivingCameraMode(nextMode)) {
      this.captured = false;
    }
  }

  setCapturedFromBrowser(locked: boolean): void {
    this.captured = locked;
  }

  evaluatePointerMove(
    isLoggedInPlayer: boolean,
    robotActiveOnline: boolean,
    allowDirectDrive: boolean,
    mode: CameraMode,
    isLeftOrRightDrag: boolean,
    isTopDownPanDrag: boolean,
  ): MouseDragOutcome {
    if (!isLoggedInPlayer) {
      this.captured = false;
      if (mode === 1) {
        return {
          applyRobotGimbalLook: false,
          applyCameraLook: false,
          applyTopDownPan: false,
          applySpectatorTpvOrbit: false,
        };
      }
      if (isLeftOrRightDrag && mode === 2) {
        return {
          applyRobotGimbalLook: false,
          applyCameraLook: false,
          applyTopDownPan: false,
          applySpectatorTpvOrbit: true,
        };
      }
      if (isTopDownPanDrag && mode === 4) {
        return {
          applyRobotGimbalLook: false,
          applyCameraLook: false,
          applyTopDownPan: true,
          applySpectatorTpvOrbit: false,
        };
      }
      if (isLeftOrRightDrag) {
        return {
          applyRobotGimbalLook: false,
          applyCameraLook: true,
          applyTopDownPan: false,
          applySpectatorTpvOrbit: false,
        };
      }
      return {
        applyRobotGimbalLook: false,
        applyCameraLook: false,
        applyTopDownPan: false,
        applySpectatorTpvOrbit: false,
      };
    }

    if (ViewportMouseCapturePolicy.isDrivingCameraMode(mode)) {
      const canDrive = ViewportMouseCapturePolicy.canDriveRobot(
        isLoggedInPlayer,
        robotActiveOnline,
        allowDirectDrive,
        mode,
      );
      if ((this.captured || isLeftOrRightDrag) && canDrive) {
        return {
          applyRobotGimbalLook: true,
          applyCameraLook: false,
          applyTopDownPan: false,
          applySpectatorTpvOrbit: false,
        };
      }
      return {
        applyRobotGimbalLook: false,
        applyCameraLook: false,
        applyTopDownPan: false,
        applySpectatorTpvOrbit: false,
      };
    }

    this.captured = false;
    if (isTopDownPanDrag && mode === 4) {
      return {
        applyRobotGimbalLook: false,
        applyCameraLook: false,
        applyTopDownPan: true,
        applySpectatorTpvOrbit: false,
      };
    }
    if (isLeftOrRightDrag) {
      return {
        applyRobotGimbalLook: false,
        applyCameraLook: true,
        applyTopDownPan: false,
        applySpectatorTpvOrbit: false,
      };
    }
    return {
      applyRobotGimbalLook: false,
      applyCameraLook: false,
      applyTopDownPan: false,
      applySpectatorTpvOrbit: false,
    };
  }
}

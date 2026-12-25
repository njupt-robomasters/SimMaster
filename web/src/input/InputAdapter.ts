import {
  DEFAULT_KEY_BINDINGS,
  NATIVE_KEY_BINDINGS,
  type CameraMode,
  type ExtendedDirectControlInput,
  type InputDeviceKind,
  type KeyBindingsConfig,
  type LegStance,
  type NativeKeyBindingsConfig,
  type PlayerActionKind,
  type SpinDirection,
} from '@/contracts';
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

export interface TouchControlState {
  moveForward: number; // -1..1
  moveRight: number; // -1..1
  firePrimary: boolean;
  fireSecondary: boolean;
  spinTop: boolean;
  jump: boolean;
  crouchOrFold: boolean;
  boostCap: boolean;
}

export interface RobotInputCapabilities {
  canJump?: boolean;
  hasFold?: boolean;
  hasLegs?: boolean;
}

export interface InputAdapterCallbacks {
  onAction?: (action: PlayerActionKind) => void;
  onCameraModeChange?: (mode: CameraMode) => void;
  onCycleSpectatorTarget?: () => void;
  onOpenSettings?: () => void;
  onOpenPlayerSettings?: () => void;
  onOpenSupply?: () => void;
  onOpenRemoteExchange?: () => void;
  onOpenBuyRespawn?: () => void;
  onConfirm?: () => void;
  onCancel?: () => void;
  onOpenOscilloscope?: () => void;
  onOpenVt13?: () => void;
  onToggleFullscreen?: () => void;
  onWheelZoom?: (deltaY: number) => void;
  onLegStanceChange?: (stance: LegStance) => void;
  onFoldChange?: (wantFold: boolean) => void;
  onMouseButtonsChange?: (buttons: MouseButtonState) => void;
  onPointerLockChange?: (locked: boolean) => void;
  onActiveDeviceChange?: (device: InputDeviceKind) => void;
  onRuneHoldProgress?: (progress: number) => void;
}

export interface InputAdapterOptions {
  keyBindings?: Partial<NativeKeyBindingsConfig>;
  /** Direct radians per mouse pixel override; if omitted uses OfficialMouseSensitivity curve */
  mouseSensitivity?: number;
  /** Official 0..100 sensitivity slider (default 36 matching SimMaster desktop) */
  officialSensitivitySlider?: number;
  targetFps?: number;
  actualFps?: number;
  /** Radians per touch aim pad pixel delta */
  touchSensitivity?: number;
  /** Radians per second at full right-stick deflection */
  gamepadLookSpeedRadPerSec?: number;
  /** Radial deadzone (0..0.45) for gamepad thumbsticks */
  gamepadDeadzone?: number;
  invertYaw?: boolean;
  invertPitch?: boolean;
  initialCameraMode?: CameraMode;
  isLoggedInPlayer?: boolean;
  robotActiveOnline?: boolean;
  allowDirectDrive?: boolean;
  robotCapabilities?: RobotInputCapabilities;
  runeHoldDurationMs?: number;
  callbacks?: InputAdapterCallbacks;
}

export const RUNE_HOLD_DURATION_MS = 1000;
export const DEFAULT_MOUSE_SENSITIVITY = OfficialMouseSensitivity.evaluate(
  OfficialMouseSensitivity.DEFAULT_SLIDER_VALUE,
  60,
  60,
).effectiveRadPerPixel;
export const DEFAULT_TOUCH_SENSITIVITY = 0.0042;
export const DEFAULT_GAMEPAD_LOOK_SPEED = 2.6;
export const DEFAULT_GAMEPAD_DEADZONE = 0.15;

const CAMERA_MODE_CODES: Readonly<Record<string, CameraMode>> = {
  Digit1: 1,
  Digit2: 2,
  Digit3: 3,
  Digit4: 4,
  Digit5: 5,
};

const PREVENT_DEFAULT_CODES = new Set<string>([
  'Space',
  'Tab',
  'F1',
  'F9',
  'F10',
  'F11',
  'AltLeft',
  'AltRight',
]);

export function createIdleDirectControlInput(cameraMode: CameraMode = 1): ExtendedDirectControlInput {
  return {
    moveForward: 0,
    moveRight: 0,
    gimbalYawDeltaRad: 0,
    gimbalPitchDeltaRad: 0,
    firePrimary: false,
    fireSecondary: false,
    spinTop: false,
    spinDirection: 0,
    jump: false,
    jumpJustPressed: false,
    crouchOrFold: false,
    wantFold: false,
    legStance: 'middle',
    boostCap: false,
    cameraMode,
    freeFlyUp: 0,
    freeFlyFast: false,
    wheelDelta: 0,
    isDragLook: false,
  };
}

export function isEditableElement(target: EventTarget | null): boolean {
  if (!target || typeof HTMLElement === 'undefined') return false;
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target.isContentEditable;
}

export function isTouchEnvironment(): boolean {
  if (typeof window === 'undefined') return false;
  const coarse =
    typeof window.matchMedia === 'function'
      ? window.matchMedia('(pointer: coarse)').matches
      : false;
  const fineHover =
    typeof window.matchMedia === 'function'
      ? window.matchMedia('(hover: hover) and (pointer: fine)').matches
      : false;
  if (fineHover && window.innerWidth >= 1024) return false;
  const maxTouchPoints = typeof navigator !== 'undefined' ? navigator.maxTouchPoints || 0 : 0;
  return coarse && (maxTouchPoints > 0 || window.innerWidth <= 1024);
}

function clampAxis(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(-1, Math.min(1, value));
}

function applyRadialDeadzone(x: number, y: number, deadzone: number): [number, number] {
  const mag = Math.hypot(x, y);
  if (mag <= deadzone || mag < 1e-6) return [0, 0];
  const scaled = Math.min(1, (mag - deadzone) / (1 - deadzone));
  const factor = scaled / mag;
  return [x * factor, y * factor];
}

function isMatchingCode(eventCode: string, bindingCode: string | undefined): boolean {
  if (!bindingCode) return false;
  if (eventCode === bindingCode) return true;
  if (bindingCode === 'ControlLeft' && eventCode === 'ControlRight') return true;
  if (bindingCode === 'ShiftLeft' && eventCode === 'ShiftRight') return true;
  if (bindingCode === 'AltLeft' && eventCode === 'AltRight') return true;
  return false;
}

function readGamepadArray(): Array<Gamepad | null> {
  if (typeof navigator === 'undefined' || typeof navigator.getGamepads !== 'function') {
    return [];
  }
  try {
    const pads = navigator.getGamepads();
    return pads ? Array.from(pads) : [];
  } catch {
    return [];
  }
}

export class InputAdapter {
  private keyBindings: NativeKeyBindingsConfig;
  private explicitMouseSensitivityOverride: number | null;
  private officialSensitivitySlider: number;
  private targetFps: number;
  private actualFps: number;
  private touchSensitivity: number;
  private gamepadLookSpeedRadPerSec: number;
  private gamepadDeadzone: number;
  private invertYaw: boolean;
  private invertPitch: boolean;
  private runeHoldDurationMs: number;
  private callbacks: InputAdapterCallbacks;

  private cameraMode: CameraMode;
  private isLoggedInPlayer: boolean;
  private robotActiveOnline: boolean;
  private allowDirectDrive: boolean;
  private robotCapabilities: RobotInputCapabilities;
  private activeDevice: InputDeviceKind = 'keyboard-mouse';
  private suspended = false;

  private readonly pressedCodes = new Set<string>();
  private readonly pointerButtons = new ViewportPointerButtonState();
  private readonly capturePolicy = new ViewportMouseCapturePolicy();
  private readonly mouseButtons: MouseButtonState = { left: false, middle: false, right: false };
  private touchState: TouchControlState = {
    moveForward: 0,
    moveRight: 0,
    firePrimary: false,
    fireSecondary: false,
    spinTop: false,
    jump: false,
    crouchOrFold: false,
    boostCap: false,
  };

  private legStance: LegStance = 'middle';
  private wantFold = false;
  private pendingJumpEdge = false;
  private pendingYawDeltaRad = 0;
  private pendingPitchDeltaRad = 0;
  private pendingWheelDelta = 0;
  private pendingTopDownPanX = 0;
  private pendingTopDownPanY = 0;
  private pointerLocked = false;
  private dragPointerId: number | null = null;
  private dragMode: 'none' | 'look' | 'pan' = 'none';
  private lastDragX = 0;
  private lastDragY = 0;

  private runeKeyDownAtMs: number | null = null;
  private runeTriggeredForHold = false;
  private lastReportedRuneProgress = 0;

  private prevGamepadButtons = new Map<number, boolean>();
  private lastPollTimeMs: number | null = null;

  private hostWindow: Window | null = null;
  private hostDocument: Document | null = null;
  private pointerTarget: HTMLElement | null = null;
  private attached = false;

  private readonly handleKeyDownBound: (e: KeyboardEvent) => void;
  private readonly handleKeyUpBound: (e: KeyboardEvent) => void;
  private readonly handleMouseMoveBound: (e: MouseEvent) => void;
  private readonly handlePointerDownBound: (e: PointerEvent) => void;
  private readonly handlePointerMoveBound: (e: PointerEvent) => void;
  private readonly handlePointerUpBound: (e: PointerEvent) => void;
  private readonly handleWheelBound: (e: WheelEvent) => void;
  private readonly handleContextMenuBound: (e: MouseEvent) => void;
  private readonly handlePointerLockChangeBound: () => void;
  private readonly handlePointerLockErrorBound: () => void;
  private readonly handleBlurBound: () => void;
  private readonly handleVisibilityChangeBound: () => void;

  constructor(options: InputAdapterOptions = {}) {
    this.keyBindings = { ...DEFAULT_KEY_BINDINGS, ...options.keyBindings };
    this.explicitMouseSensitivityOverride =
      options.mouseSensitivity !== undefined ? options.mouseSensitivity : null;
    this.officialSensitivitySlider =
      options.officialSensitivitySlider ?? OfficialMouseSensitivity.DEFAULT_SLIDER_VALUE;
    this.targetFps = options.targetFps ?? 60;
    this.actualFps = options.actualFps ?? 60;
    this.touchSensitivity = options.touchSensitivity ?? DEFAULT_TOUCH_SENSITIVITY;
    this.gamepadLookSpeedRadPerSec =
      options.gamepadLookSpeedRadPerSec ?? DEFAULT_GAMEPAD_LOOK_SPEED;
    this.gamepadDeadzone = Math.max(
      0,
      Math.min(0.45, options.gamepadDeadzone ?? DEFAULT_GAMEPAD_DEADZONE),
    );
    this.invertYaw = Boolean(options.invertYaw);
    this.invertPitch = Boolean(options.invertPitch);
    this.runeHoldDurationMs = Math.max(100, options.runeHoldDurationMs ?? RUNE_HOLD_DURATION_MS);
    this.cameraMode = options.initialCameraMode ?? 1;
    this.isLoggedInPlayer = options.isLoggedInPlayer ?? true;
    this.robotActiveOnline = options.robotActiveOnline ?? true;
    this.allowDirectDrive = options.allowDirectDrive ?? true;
    this.robotCapabilities = { ...options.robotCapabilities };
    this.callbacks = options.callbacks ?? {};

    this.handleKeyDownBound = (e) => this.handleKeyDown(e);
    this.handleKeyUpBound = (e) => this.handleKeyUp(e);
    this.handleMouseMoveBound = (e) => this.handleMouseMove(e);
    this.handlePointerDownBound = (e) => this.handlePointerDown(e);
    this.handlePointerMoveBound = (e) => this.handlePointerMove(e);
    this.handlePointerUpBound = (e) => this.handlePointerUp(e);
    this.handleWheelBound = (e) => this.handleWheel(e);
    this.handleContextMenuBound = (e) => {
      if (!this.suspended) e.preventDefault();
    };
    this.handlePointerLockChangeBound = () => this.syncPointerLockState();
    this.handlePointerLockErrorBound = () => {
      this.pointerLocked = false;
      this.capturePolicy.setCapturedFromBrowser(false);
      this.callbacks.onPointerLockChange?.(false);
    };
    this.handleBlurBound = () => {
      this.capturePolicy.onWindowDeactivated();
      this.clearTransientInputs();
    };
    this.handleVisibilityChangeBound = () => {
      if (this.hostDocument?.hidden) {
        this.capturePolicy.onWindowDeactivated();
        this.clearTransientInputs();
      }
    };
  }

  public attach(pointerTarget: HTMLElement | null = null, win?: Window, doc?: Document): void {
    this.detach();
    this.hostWindow = win ?? (typeof window !== 'undefined' ? window : null);
    this.hostDocument = doc ?? (typeof document !== 'undefined' ? document : null);
    this.pointerTarget = pointerTarget;
    if (!this.hostWindow || !this.hostDocument) return;

    this.hostWindow.addEventListener('keydown', this.handleKeyDownBound, { passive: false });
    this.hostWindow.addEventListener('keyup', this.handleKeyUpBound);
    this.hostWindow.addEventListener('mousemove', this.handleMouseMoveBound);
    this.hostWindow.addEventListener('pointerup', this.handlePointerUpBound);
    this.hostWindow.addEventListener('pointercancel', this.handlePointerUpBound);
    this.hostWindow.addEventListener('blur', this.handleBlurBound);
    this.hostDocument.addEventListener('pointerlockchange', this.handlePointerLockChangeBound);
    this.hostDocument.addEventListener('pointerlockerror', this.handlePointerLockErrorBound);
    this.hostDocument.addEventListener('visibilitychange', this.handleVisibilityChangeBound);

    const target = this.pointerTarget ?? this.hostDocument.documentElement;
    if (target) {
      target.addEventListener('pointerdown', this.handlePointerDownBound as EventListener);
      target.addEventListener('pointermove', this.handlePointerMoveBound as EventListener);
      target.addEventListener('wheel', this.handleWheelBound as EventListener, { passive: false });
      target.addEventListener('contextmenu', this.handleContextMenuBound as EventListener);
    }

    this.attached = true;
    this.syncPointerLockState();
  }

  public detach(): void {
    if (!this.attached) return;
    if (this.hostWindow) {
      this.hostWindow.removeEventListener('keydown', this.handleKeyDownBound);
      this.hostWindow.removeEventListener('keyup', this.handleKeyUpBound);
      this.hostWindow.removeEventListener('mousemove', this.handleMouseMoveBound);
      this.hostWindow.removeEventListener('pointerup', this.handlePointerUpBound);
      this.hostWindow.removeEventListener('pointercancel', this.handlePointerUpBound);
      this.hostWindow.removeEventListener('blur', this.handleBlurBound);
    }
    if (this.hostDocument) {
      this.hostDocument.removeEventListener('pointerlockchange', this.handlePointerLockChangeBound);
      this.hostDocument.removeEventListener('pointerlockerror', this.handlePointerLockErrorBound);
      this.hostDocument.removeEventListener('visibilitychange', this.handleVisibilityChangeBound);
    }
    const target = this.pointerTarget ?? this.hostDocument?.documentElement ?? null;
    if (target) {
      target.removeEventListener('pointerdown', this.handlePointerDownBound as EventListener);
      target.removeEventListener('pointermove', this.handlePointerMoveBound as EventListener);
      target.removeEventListener('wheel', this.handleWheelBound as EventListener);
      target.removeEventListener('contextmenu', this.handleContextMenuBound as EventListener);
    }
    this.clearTransientInputs();
    this.pointerTarget = null;
    this.hostWindow = null;
    this.hostDocument = null;
    this.attached = false;
  }

  public dispose(): void {
    this.exitPointerLock();
    this.detach();
    this.callbacks = {};
  }

  public setCallbacks(callbacks: InputAdapterCallbacks): void {
    this.callbacks = callbacks;
  }

  public setKeyBindings(next: Partial<NativeKeyBindingsConfig>): void {
    this.keyBindings = { ...this.keyBindings, ...next };
  }

  public getKeyBindings(): NativeKeyBindingsConfig {
    return { ...this.keyBindings };
  }

  public setDriverContext(ctx: {
    isLoggedInPlayer?: boolean;
    robotActiveOnline?: boolean;
    allowDirectDrive?: boolean;
    robotCapabilities?: RobotInputCapabilities;
  }): void {
    if (ctx.isLoggedInPlayer !== undefined) this.isLoggedInPlayer = ctx.isLoggedInPlayer;
    if (ctx.robotActiveOnline !== undefined) this.robotActiveOnline = ctx.robotActiveOnline;
    if (ctx.allowDirectDrive !== undefined) this.allowDirectDrive = ctx.allowDirectDrive;
    if (ctx.robotCapabilities !== undefined) {
      this.setRobotCapabilities(ctx.robotCapabilities);
    }
    if (!this.canDriveRobot()) {
      this.capturePolicy.onLoggedOutOrEjected();
      this.exitPointerLock();
    }
  }

  public setRobotCapabilities(caps: RobotInputCapabilities): void {
    const prevHasFold = this.robotCapabilities.hasFold;
    this.robotCapabilities = { ...caps };
    if (caps.hasFold === false) {
      this.wantFold = false;
    } else if (caps.hasFold === true) {
      this.pendingJumpEdge = false;
      if (prevHasFold !== true) {
        this.wantFold = false;
      }
    }
  }

  public resetRobotMotionState(): void {
    this.wantFold = false;
    this.legStance = 'middle';
    this.pendingJumpEdge = false;
  }

  public getLegStance(): LegStance {
    return this.legStance;
  }

  public setLegStance(stance: LegStance): void {
    this.legStance = stance;
  }

  public getWantFold(): boolean {
    return this.wantFold;
  }

  public setWantFold(wantFold: boolean): void {
    this.wantFold = wantFold;
  }

  public getPointerButtonState(): ViewportPointerButtonState {
    return this.pointerButtons;
  }

  public getCapturePolicy(): ViewportMouseCapturePolicy {
    return this.capturePolicy;
  }

  public canDriveRobot(): boolean {
    return ViewportMouseCapturePolicy.canDriveRobot(
      this.isLoggedInPlayer,
      this.robotActiveOnline,
      this.allowDirectDrive,
      this.cameraMode,
    );
  }

  public setOfficialMouseSensitivity(
    slider0To100: number,
    targetFps?: number,
    actualFps?: number,
  ): void {
    this.explicitMouseSensitivityOverride = null;
    this.officialSensitivitySlider = Math.max(0, Math.min(100, slider0To100));
    if (targetFps !== undefined) this.targetFps = targetFps;
    if (actualFps !== undefined) this.actualFps = actualFps;
  }

  public updateFrameTiming(actualFps: number, targetFps?: number): void {
    if (Number.isFinite(actualFps) && actualFps > 0) this.actualFps = actualFps;
    if (targetFps !== undefined && Number.isFinite(targetFps) && targetFps > 0) {
      this.targetFps = targetFps;
    }
  }

  public getEffectiveMouseSensitivityRadPerPx(): number {
    if (this.explicitMouseSensitivityOverride !== null) {
      return this.explicitMouseSensitivityOverride;
    }
    return OfficialMouseSensitivity.evaluate(
      this.officialSensitivitySlider,
      this.targetFps,
      this.actualFps,
    ).effectiveRadPerPixel;
  }

  public setSensitivity(opts: {
    mouseSensitivity?: number;
    officialSensitivitySlider?: number;
    targetFps?: number;
    actualFps?: number;
    touchSensitivity?: number;
    gamepadLookSpeedRadPerSec?: number;
    invertYaw?: boolean;
    invertPitch?: boolean;
  }): void {
    if (opts.mouseSensitivity !== undefined) {
      this.explicitMouseSensitivityOverride = opts.mouseSensitivity;
    }
    if (opts.officialSensitivitySlider !== undefined) {
      this.explicitMouseSensitivityOverride = null;
      this.officialSensitivitySlider = opts.officialSensitivitySlider;
    }
    if (opts.targetFps !== undefined) this.targetFps = opts.targetFps;
    if (opts.actualFps !== undefined) this.actualFps = opts.actualFps;
    if (opts.touchSensitivity !== undefined) this.touchSensitivity = opts.touchSensitivity;
    if (opts.gamepadLookSpeedRadPerSec !== undefined) {
      this.gamepadLookSpeedRadPerSec = opts.gamepadLookSpeedRadPerSec;
    }
    if (opts.invertYaw !== undefined) this.invertYaw = opts.invertYaw;
    if (opts.invertPitch !== undefined) this.invertPitch = opts.invertPitch;
  }

  public setCameraMode(mode: CameraMode): void {
    this.cameraMode = mode;
    this.capturePolicy.onCameraModeChanged(mode);
    if (!ViewportMouseCapturePolicy.isDrivingCameraMode(mode)) {
      this.exitPointerLock();
    }
  }

  public getCameraMode(): CameraMode {
    return this.cameraMode;
  }

  public cycleCameraMode(): CameraMode {
    const next = (((this.cameraMode % 5) + 1) as CameraMode);
    this.setCameraMode(next);
    this.callbacks.onCameraModeChange?.(next);
    return next;
  }

  public setSuspended(suspended: boolean): void {
    this.suspended = suspended;
    if (suspended) {
      this.capturePolicy.onEscapeOrPanelOpened();
      this.clearTransientInputs();
      this.exitPointerLock();
    }
  }

  public isSuspended(): boolean {
    return this.suspended;
  }

  public getActiveDevice(): InputDeviceKind {
    return this.activeDevice;
  }

  public getMouseButtons(): MouseButtonState {
    return { ...this.mouseButtons };
  }

  public isPointerLocked(): boolean {
    return this.pointerLocked || this.capturePolicy.isMouseCaptured;
  }

  public canUsePointerLock(): boolean {
    if (!this.canDriveRobot()) return false;
    const target = this.pointerTarget ?? this.hostDocument?.documentElement;
    if (!target || typeof target.requestPointerLock !== 'function') return false;
    const win = this.hostWindow;
    if (win && win.isSecureContext === false) return false;
    return true;
  }

  public requestPointerLock(): boolean {
    if (this.suspended || !this.canDriveRobot()) return false;
    const allowed = this.capturePolicy.onViewportLeftClick(
      this.isLoggedInPlayer,
      this.robotActiveOnline,
      this.allowDirectDrive,
      this.cameraMode,
    );
    if (!allowed) return false;
    if (!this.canUsePointerLock()) {
      this.callbacks.onPointerLockChange?.(true);
      return true;
    }
    const target = this.pointerTarget ?? this.hostDocument?.documentElement;
    if (!target) return false;
    try {
      const result = target.requestPointerLock() as unknown as Promise<void> | undefined;
      if (result && typeof result.catch === 'function') {
        result.catch(() => {
          this.pointerLocked = false;
          this.capturePolicy.setCapturedFromBrowser(false);
          this.callbacks.onPointerLockChange?.(false);
        });
      }
      return true;
    } catch {
      return false;
    }
  }

  public exitPointerLock(): void {
    const wasCaptured = this.pointerLocked || this.capturePolicy.isMouseCaptured;
    this.capturePolicy.onEscapeOrPanelOpened();
    if (!this.hostDocument || !this.hostDocument.pointerLockElement) {
      if (wasCaptured) {
        this.pointerLocked = false;
        this.callbacks.onPointerLockChange?.(false);
      }
      return;
    }
    try {
      this.hostDocument.exitPointerLock?.();
    } catch {
      // Ignore browser exit errors
    }
  }

  public togglePointerLock(): boolean {
    if (this.isPointerLocked()) {
      this.exitPointerLock();
      return false;
    }
    return this.requestPointerLock();
  }

  /**
   * Two-Stage ESC:
   * - 1st ESC while captured/locked: releases pointer capture & returns true (does NOT open Pause Rail).
   * - 2nd ESC when not captured: returns false so caller toggles Pause Rail / Settings.
   */
  public tryConsumeEscapeToReleaseCapture(): boolean {
    if (this.pointerLocked || this.capturePolicy.isMouseCaptured) {
      this.exitPointerLock();
      this.clearTransientInputs();
      return true;
    }
    return false;
  }

  /** Direct state injection for mobile virtual controls (headless-testable without DOM). */
  public setTouchState(patch: Partial<TouchControlState>): void {
    this.touchState = { ...this.touchState, ...patch };
    if (patch.crouchOrFold !== undefined) {
      this.wantFold = patch.crouchOrFold;
    }
    if (
      (patch.moveForward !== undefined && Math.abs(patch.moveForward) > 0.01) ||
      (patch.moveRight !== undefined && Math.abs(patch.moveRight) > 0.01) ||
      patch.firePrimary ||
      patch.fireSecondary ||
      patch.spinTop ||
      patch.jump ||
      patch.crouchOrFold ||
      patch.boostCap
    ) {
      this.setActiveDevice('touch');
    }
  }

  public getTouchState(): TouchControlState {
    return { ...this.touchState };
  }

  public resetTouchState(): void {
    this.touchState = {
      moveForward: 0,
      moveRight: 0,
      firePrimary: false,
      fireSecondary: false,
      spinTop: false,
      jump: false,
      crouchOrFold: false,
      boostCap: false,
    };
  }

  /** Adds relative pixel delta from the right virtual aim pad. */
  public addTouchAimDelta(dxPx: number, dyPx: number): void {
    if (this.suspended) return;
    if (dxPx === 0 && dyPx === 0) return;
    this.accumulateLookDelta(dxPx, dyPx, this.touchSensitivity);
    this.setActiveDevice('touch');
  }

  /** Triggers an instant player action from a virtual control button. */
  public triggerTouchAction(action: PlayerActionKind): void {
    if (this.suspended) return;
    this.setActiveDevice('touch');
    this.callbacks.onAction?.(action);
  }

  public getRuneHoldProgress(nowMs: number = performance.now()): number {
    if (this.runeKeyDownAtMs === null) return 0;
    const elapsed = Math.max(0, nowMs - this.runeKeyDownAtMs);
    return Math.min(1, elapsed / this.runeHoldDurationMs);
  }

  /** Programmatic key injection for automated/headless tests. */
  public injectKeyDown(code: string, nowMs: number = performance.now(), repeat = false): void {
    if (code === 'F11') {
      this.callbacks.onToggleFullscreen?.();
      return;
    }
    if (isMatchingCode(code, this.keyBindings.openSettings)) {
      if (!repeat) this.handleEscapeKey();
      return;
    }
    if (this.suspended) return;
    this.processKeyDown(code, nowMs, repeat);
  }

  public injectKeyUp(code: string): void {
    this.processKeyUp(code);
  }

  /** Programmatic mouse wheel injection for automated/headless tests. */
  public injectWheel(deltaNotches: number): void {
    if (this.suspended || !Number.isFinite(deltaNotches) || deltaNotches === 0) return;
    this.pendingWheelDelta += deltaNotches;
    this.callbacks.onWheelZoom?.(deltaNotches);
  }

  /** Programmatic mouse button & look injection for automated/headless tests. */
  public injectMouseButton(button: 0 | 1 | 2, pressed: boolean, acquireCapture = false): void {
    const wasCaptured = this.isPointerLocked();
    if (pressed && acquireCapture && !wasCaptured && this.canDriveRobot()) {
      const entered =
        button === 0
          ? this.capturePolicy.onViewportLeftClick(
              this.isLoggedInPlayer,
              this.robotActiveOnline,
              this.allowDirectDrive,
              this.cameraMode,
            )
          : button === 2
            ? this.capturePolicy.onViewportRightClick(
                this.isLoggedInPlayer,
                this.robotActiveOnline,
                this.allowDirectDrive,
                this.cameraMode,
              )
            : false;
      if (entered) {
        if (button === 0) this.pointerButtons.markCaptureEnteredByLeftButton();
        else if (button === 2) this.pointerButtons.markCaptureEnteredByRightButton();
        this.callbacks.onPointerLockChange?.(true);
      }
    }

    let changed = false;
    if (button === 0) {
      if (this.mouseButtons.left !== pressed) {
        this.mouseButtons.left = pressed;
        changed = true;
      }
      this.pointerButtons.sync(
        pressed,
        this.mouseButtons.right,
        pressed ? 'left-pressed' : 'left-released',
        this.isPointerLocked(),
      );
    } else if (button === 1) {
      if (this.mouseButtons.middle !== pressed) {
        this.mouseButtons.middle = pressed;
        changed = true;
      }
    } else if (button === 2) {
      if (this.mouseButtons.right !== pressed) {
        this.mouseButtons.right = pressed;
        changed = true;
      }
      this.pointerButtons.sync(
        this.mouseButtons.left,
        pressed,
        pressed ? 'right-pressed' : 'right-released',
        this.isPointerLocked(),
      );
    }

    if (pressed) this.setActiveDevice('keyboard-mouse');
    if (changed) {
      this.callbacks.onMouseButtonsChange?.({ ...this.mouseButtons });
    }
  }

  public injectMouseDelta(dxPx: number, dyPx: number): void {
    if (this.suspended) return;
    this.accumulateLookDelta(dxPx, dyPx, this.getEffectiveMouseSensitivityRadPerPx());
    if (dxPx !== 0 || dyPx !== 0) {
      this.setActiveDevice('keyboard-mouse');
    }
  }

  /**
   * Produces the unified `ExtendedDirectControlInput` frame and consumes accumulated deltas.
   * CRITICAL: In Camera Modes 3 (Broadcast), 4 (TopDown), 5 (FreeFly), or Spectator,
   * robot combat/drive actions (fire/auto-aim/spin/jump/fold/boost) are STRICTLY BLOCKED;
   * WASD / Shift / Ctrl / Mouse / Wheel control ONLY the camera.
   */
  public poll(dtSec?: number, nowMs: number = performance.now()): ExtendedDirectControlInput {
    const resolvedDt =
      dtSec !== undefined
        ? Math.max(0, Math.min(0.1, dtSec))
        : this.lastPollTimeMs !== null
          ? Math.max(0, Math.min(0.1, (nowMs - this.lastPollTimeMs) / 1000))
          : 1 / 60;
    this.lastPollTimeMs = nowMs;

    if (this.suspended) {
      this.pendingYawDeltaRad = 0;
      this.pendingPitchDeltaRad = 0;
      this.pendingWheelDelta = 0;
      this.pendingTopDownPanX = 0;
      this.pendingTopDownPanY = 0;
      this.pendingJumpEdge = false;
      return createIdleDirectControlInput(this.cameraMode);
    }

    // Hold-1s power rune progress
    if (this.runeKeyDownAtMs !== null) {
      const progress = this.getRuneHoldProgress(nowMs);
      if (Math.abs(progress - this.lastReportedRuneProgress) > 0.005 || progress >= 1) {
        this.lastReportedRuneProgress = progress;
        this.callbacks.onRuneHoldProgress?.(progress);
      }
      if (!this.runeTriggeredForHold && progress >= 1) {
        this.runeTriggeredForHold = true;
        this.callbacks.onAction?.('trigger-power-rune');
      }
    }

    const kb = this.keyBindings;
    let kbForward = 0;
    let kbRight = 0;
    if (this.isCodePressed(kb.moveForward)) kbForward += 1;
    if (this.isCodePressed(kb.moveBackward)) kbForward -= 1;
    if (this.isCodePressed(kb.moveRight)) kbRight += 1;
    if (this.isCodePressed(kb.moveLeft)) kbRight -= 1;

    // Native Shift = Spin CCW (Modes 1-2) / Up (Modes 3-5)
    // Native Ctrl = Spin CW (Modes 1-2) / Down (Modes 3-5)
    const spinCcwCode = this.resolveSpinCcwCode();
    const spinCwCode = this.resolveSpinCwCode();
    const kbSpinCcw = this.isCodePressed(spinCcwCode);
    const kbSpinCw = this.isCodePressed(spinCwCode);

    // Native E = Jump (non-folding) / Fold (folding); Q = Unfold (folding)
    const jumpCode = this.resolveJumpCode();
    const kbJump = this.robotCapabilities.hasFold === true ? false : this.isCodePressed(jumpCode);

    const gp = this.sampleGamepad(resolvedDt);
    const ts = this.touchState;

    const moveForward = clampAxis(kbForward + gp.moveForward + ts.moveForward);
    const moveRight = clampAxis(kbRight + gp.moveRight + ts.moveRight);

    const gimbalYawDeltaRad = this.pendingYawDeltaRad + gp.yawDeltaRad;
    const gimbalPitchDeltaRad = this.pendingPitchDeltaRad + gp.pitchDeltaRad;
    const wheelDelta = this.pendingWheelDelta;
    const topDownPanDeltaPx =
      this.pendingTopDownPanX !== 0 || this.pendingTopDownPanY !== 0
        ? { x: this.pendingTopDownPanX, y: this.pendingTopDownPanY }
        : undefined;
    const jumpJustPressed = this.pendingJumpEdge;

    this.pendingYawDeltaRad = 0;
    this.pendingPitchDeltaRad = 0;
    this.pendingWheelDelta = 0;
    this.pendingTopDownPanX = 0;
    this.pendingTopDownPanY = 0;
    this.pendingJumpEdge = false;

    const canDrive = this.canDriveRobot();
    const isCameraFlightMode = this.cameraMode === 3 || this.cameraMode === 4 || this.cameraMode === 5;

    // Modes 3 (Broadcast), 4 (TopDown), 5 (FreeFly): Shift = Up/ZoomOut, Ctrl = Down/ZoomIn
    const freeFlyUp = isCameraFlightMode
      ? (this.isCodePressed('ShiftLeft') ? 1 : 0) + (this.isCodePressed('ControlLeft') ? -1 : 0)
      : 0;
    const freeFlyFast = this.cameraMode === 5 && this.isCodePressed('Space');

    if (!canDrive) {
      // Strictly block ALL robot combat / chassis drive toggles in Modes 3/4/5 or Spectator!
      this.pointerButtons.clearPendingClick();
      return {
        moveForward,
        moveRight,
        gimbalYawDeltaRad,
        gimbalPitchDeltaRad,
        firePrimary: false,
        fireSecondary: false,
        spinTop: false,
        spinDirection: 0,
        jump: false,
        jumpJustPressed: false,
        crouchOrFold: false,
        wantFold: this.wantFold,
        legStance: this.legStance,
        boostCap: false,
        cameraMode: this.cameraMode,
        freeFlyUp,
        freeFlyFast,
        wheelDelta,
        topDownPanDeltaPx,
        isDragLook: this.dragMode === 'look',
      };
    }

    // Signed Spin-Top: Shift -> +1 (CCW), Ctrl -> -1 (CW); both held cancels to 0
    let spinDirection: SpinDirection = 0;
    if (kbSpinCcw !== kbSpinCw) {
      spinDirection = kbSpinCcw ? 1 : -1;
    } else if (gp.spinTop || ts.spinTop) {
      spinDirection = 1;
    }
    const spinTop = spinDirection !== 0;

    // LMB respects ViewportPointerButtonState (suppresses accidental shot on capture click!)
    const mouseFire = this.pointerButtons.consumeLeftFireInput();
    const firePrimary = mouseFire || gp.firePrimary || ts.firePrimary;
    const fireSecondary = this.pointerButtons.isRightPressed || gp.fireSecondary || ts.fireSecondary;

    const jump = kbJump || gp.jump || ts.jump;
    const crouchOrFold = this.wantFold || gp.crouchOrFold || ts.crouchOrFold;
    const boostCap = gp.boostCap || ts.boostCap;

    return {
      moveForward,
      moveRight,
      gimbalYawDeltaRad,
      gimbalPitchDeltaRad,
      firePrimary,
      fireSecondary,
      spinTop,
      spinDirection,
      jump,
      jumpJustPressed: jumpJustPressed || (jump && !this.robotCapabilities.hasFold),
      crouchOrFold,
      wantFold: crouchOrFold,
      legStance: this.legStance,
      boostCap,
      cameraMode: this.cameraMode,
      freeFlyUp: 0,
      freeFlyFast: false,
      wheelDelta,
      topDownPanDeltaPx,
      isDragLook: this.dragMode === 'look',
    };
  }

  public clearTransientInputs(): void {
    this.pressedCodes.clear();
    this.dragPointerId = null;
    this.dragMode = 'none';
    this.pendingYawDeltaRad = 0;
    this.pendingPitchDeltaRad = 0;
    this.pendingWheelDelta = 0;
    this.pendingTopDownPanX = 0;
    this.pendingTopDownPanY = 0;
    this.pendingJumpEdge = false;
    if (this.runeKeyDownAtMs !== null) {
      this.runeKeyDownAtMs = null;
      this.runeTriggeredForHold = false;
      this.lastReportedRuneProgress = 0;
      this.callbacks.onRuneHoldProgress?.(0);
    }
    const hadMouse = this.mouseButtons.left || this.mouseButtons.middle || this.mouseButtons.right;
    this.mouseButtons.left = false;
    this.mouseButtons.middle = false;
    this.mouseButtons.right = false;
    this.pointerButtons.reset();
    if (hadMouse) {
      this.callbacks.onMouseButtonsChange?.({ ...this.mouseButtons });
    }
  }

  private resolveSpinCcwCode(): string {
    if (this.keyBindings.spinTopCcw) return this.keyBindings.spinTopCcw;
    if (this.keyBindings.spinTop && this.keyBindings.spinTop !== DEFAULT_KEY_BINDINGS.spinTop) {
      return this.keyBindings.spinTop;
    }
    return NATIVE_KEY_BINDINGS.spinTopCcw;
  }

  private resolveSpinCwCode(): string {
    return this.keyBindings.spinTopCw ?? NATIVE_KEY_BINDINGS.spinTopCw;
  }

  private resolveJumpCode(): string {
    if (this.keyBindings.jump && this.keyBindings.jump !== DEFAULT_KEY_BINDINGS.jump) {
      return this.keyBindings.jump;
    }
    return NATIVE_KEY_BINDINGS.jump;
  }

  private resolveFoldCode(): string {
    return this.keyBindings.fold ?? NATIVE_KEY_BINDINGS.fold;
  }

  private resolveUnfoldCode(): string {
    return this.keyBindings.unfold ?? NATIVE_KEY_BINDINGS.unfold;
  }

  private resolveLegLowCode(): string {
    return this.keyBindings.legLow ?? NATIVE_KEY_BINDINGS.legLow;
  }

  private resolveLegMiddleCode(): string {
    return this.keyBindings.legMiddle ?? NATIVE_KEY_BINDINGS.legMiddle;
  }

  private resolveLegHighCode(): string {
    return this.keyBindings.legHigh ?? NATIVE_KEY_BINDINGS.legHigh;
  }

  private resolvePlayerSettingsCode(): string {
    return this.keyBindings.playerSettings ?? NATIVE_KEY_BINDINGS.playerSettings;
  }

  private resolveConfirmCode(): string {
    return this.keyBindings.confirmAction ?? NATIVE_KEY_BINDINGS.confirmAction;
  }

  private resolveCancelCode(): string {
    return this.keyBindings.cancelAction ?? NATIVE_KEY_BINDINGS.cancelAction;
  }

  private setActiveDevice(device: InputDeviceKind): void {
    if (this.activeDevice === device) return;
    this.activeDevice = device;
    this.callbacks.onActiveDeviceChange?.(device);
  }

  private accumulateLookDelta(dxPx: number, dyPx: number, sensitivity: number): void {
    const yawSign = this.invertYaw ? -1 : 1;
    const pitchSign = this.invertPitch ? 1 : -1;
    this.pendingYawDeltaRad += dxPx * sensitivity * yawSign;
    this.pendingPitchDeltaRad += dyPx * sensitivity * pitchSign;
  }

  private isCodePressed(bindingCode: string | undefined): boolean {
    if (!bindingCode) return false;
    if (this.pressedCodes.has(bindingCode)) return true;
    if (bindingCode === 'ControlLeft') return this.pressedCodes.has('ControlRight');
    if (bindingCode === 'ShiftLeft') return this.pressedCodes.has('ShiftRight');
    if (bindingCode === 'AltLeft') return this.pressedCodes.has('AltRight');
    return false;
  }

  private handleEscapeKey(): void {
    // Two-Stage ESC:
    // Stage 1: If pointer-locked / captured -> release capture only, NEVER toggle Pause Rail!
    if (this.tryConsumeEscapeToReleaseCapture()) {
      return;
    }
    // Stage 2: Not captured -> toggle Pause Rail / Settings
    this.callbacks.onOpenSettings?.();
  }

  private handleKeyDown(e: KeyboardEvent): void {
    if (isEditableElement(e.target)) return;
    if (e.code === 'F11') {
      e.preventDefault();
      this.callbacks.onToggleFullscreen?.();
      return;
    }
    if (isMatchingCode(e.code, this.keyBindings.openSettings)) {
      if (!e.repeat) {
        e.preventDefault();
        this.handleEscapeKey();
      }
      return;
    }
    if (isMatchingCode(e.code, this.resolvePlayerSettingsCode())) {
      if (!e.repeat) {
        e.preventDefault();
        this.exitPointerLock();
        this.callbacks.onOpenPlayerSettings?.();
      }
      return;
    }
    if (this.suspended) return;

    if (PREVENT_DEFAULT_CODES.has(e.code) || this.isBoundCode(e.code)) {
      e.preventDefault();
    }
    this.processKeyDown(e.code, performance.now(), e.repeat);
  }

  private processKeyDown(code: string, nowMs: number, repeat: boolean): void {
    this.pressedCodes.add(code);
    this.setActiveDevice('keyboard-mouse');

    const kb = this.keyBindings;
    if (isMatchingCode(code, kb.powerRuneInteract)) {
      if (!repeat && this.runeKeyDownAtMs === null) {
        this.runeKeyDownAtMs = nowMs;
        this.runeTriggeredForHold = false;
        this.lastReportedRuneProgress = 0;
        this.callbacks.onRuneHoldProgress?.(0);
      }
      return;
    }

    if (repeat) return;

    // P: Player Settings (releases pointer capture)
    if (isMatchingCode(code, this.resolvePlayerSettingsCode())) {
      this.exitPointerLock();
      this.callbacks.onOpenPlayerSettings?.();
      return;
    }

    // Camera modes 1-5 (1=FPV, 2=TPV, 3=Broadcast, 4=TopDown, 5=FreeFly)
    const camMode = CAMERA_MODE_CODES[code];
    if (camMode !== undefined) {
      this.setCameraMode(camMode);
      this.callbacks.onCameraModeChange?.(camMode);
      return;
    }

    if (code === 'Tab') {
      this.callbacks.onCycleSpectatorTarget?.();
      return;
    }

    // Driving-only latched robot stance / fold / jump edge actions (blocked in Modes 3/4/5 & Spectator!)
    if (this.canDriveRobot()) {
      if (this.robotCapabilities.hasFold !== true && isMatchingCode(code, this.resolveJumpCode())) {
        this.pendingJumpEdge = true;
      }
      if (this.robotCapabilities.hasFold !== false && isMatchingCode(code, this.resolveFoldCode())) {
        if (!this.wantFold) {
          this.wantFold = true;
          this.callbacks.onFoldChange?.(true);
        }
      }
      if (this.robotCapabilities.hasFold !== false && isMatchingCode(code, this.resolveUnfoldCode())) {
        if (this.wantFold) {
          this.wantFold = false;
          this.callbacks.onFoldChange?.(false);
        }
      }
      if (this.robotCapabilities.hasFold !== true) {
        if (isMatchingCode(code, this.resolveLegLowCode())) {
          this.legStance = 'low';
          this.callbacks.onLegStanceChange?.('low');
          return;
        }
        if (isMatchingCode(code, this.resolveLegMiddleCode())) {
          this.legStance = 'middle';
          this.callbacks.onLegStanceChange?.('middle');
          return;
        }
        if (isMatchingCode(code, this.resolveLegHighCode())) {
          this.legStance = 'high';
          this.callbacks.onLegStanceChange?.('high');
          return;
        }
      }
    }

    // Single-source dispatch for Supply (O), Remote Exchange (H), Buy Respawn (F1), Confirm/Cancel (Y/N)
    if (isMatchingCode(code, kb.quickBuyAmmo)) {
      if (this.callbacks.onOpenSupply) this.callbacks.onOpenSupply();
      else this.callbacks.onAction?.('buy-ammo');
      return;
    }
    if (isMatchingCode(code, kb.quickBuyHp)) {
      if (this.callbacks.onOpenRemoteExchange) this.callbacks.onOpenRemoteExchange();
      else this.callbacks.onAction?.('buy-hp');
      return;
    }
    if (isMatchingCode(code, kb.quickRespawn)) {
      if (this.callbacks.onOpenBuyRespawn) this.callbacks.onOpenBuyRespawn();
      else this.callbacks.onAction?.('confirm-respawn');
      return;
    }
    if (isMatchingCode(code, this.resolveConfirmCode())) {
      this.callbacks.onConfirm?.();
      return;
    }
    if (isMatchingCode(code, this.resolveCancelCode())) {
      this.callbacks.onCancel?.();
      return;
    }
    if (isMatchingCode(code, kb.uprightRobot)) {
      this.callbacks.onAction?.('upright-robot');
      return;
    }
    if (isMatchingCode(code, kb.toggleCursor)) {
      this.togglePointerLock();
      return;
    }
    if (isMatchingCode(code, kb.openOscilloscope)) {
      this.callbacks.onOpenOscilloscope?.();
      return;
    }
    if (isMatchingCode(code, kb.openVt13)) {
      this.callbacks.onOpenVt13?.();
    }
  }

  private handleKeyUp(e: KeyboardEvent): void {
    this.processKeyUp(e.code);
  }

  private processKeyUp(code: string): void {
    this.pressedCodes.delete(code);
    if (isMatchingCode(code, this.keyBindings.powerRuneInteract)) {
      if (this.runeKeyDownAtMs !== null) {
        this.runeKeyDownAtMs = null;
        this.runeTriggeredForHold = false;
        this.lastReportedRuneProgress = 0;
        this.callbacks.onRuneHoldProgress?.(0);
      }
    }
  }

  private isBoundCode(code: string): boolean {
    if (Object.values(this.keyBindings).some((binding) => isMatchingCode(code, binding))) {
      return true;
    }
    return (
      isMatchingCode(code, this.resolveSpinCcwCode()) ||
      isMatchingCode(code, this.resolveSpinCwCode()) ||
      isMatchingCode(code, this.resolveJumpCode()) ||
      isMatchingCode(code, this.resolveFoldCode()) ||
      isMatchingCode(code, this.resolveUnfoldCode()) ||
      isMatchingCode(code, this.resolveLegLowCode()) ||
      isMatchingCode(code, this.resolveLegMiddleCode()) ||
      isMatchingCode(code, this.resolveLegHighCode()) ||
      isMatchingCode(code, this.resolvePlayerSettingsCode()) ||
      isMatchingCode(code, this.resolveConfirmCode()) ||
      isMatchingCode(code, this.resolveCancelCode())
    );
  }

  private handleWheel(e: WheelEvent): void {
    if (this.suspended) return;
    e.preventDefault();
    const raw = -e.deltaY / 100;
    const notches = Math.max(-3, Math.min(3, Math.abs(raw) < 0.05 ? -Math.sign(e.deltaY) : raw));
    if (notches === 0 || !Number.isFinite(notches)) return;
    this.pendingWheelDelta += notches;
    this.callbacks.onWheelZoom?.(notches);
  }

  private handleMouseMove(e: MouseEvent): void {
    if (this.suspended || !this.pointerLocked) return;
    if (e.movementX === 0 && e.movementY === 0) return;
    this.accumulateLookDelta(e.movementX, e.movementY, this.getEffectiveMouseSensitivityRadPerPx());
    this.setActiveDevice('keyboard-mouse');
  }

  private handlePointerDown(e: PointerEvent): void {
    if (this.suspended) return;
    if (isEditableElement(e.target)) return;

    if (e.pointerType === 'mouse') {
      const canDrive = this.canDriveRobot();
      const wasLocked = this.isPointerLocked();

      if (canDrive && !wasLocked && (e.button === 0 || e.button === 2)) {
        const entered =
          e.button === 0
            ? this.capturePolicy.onViewportLeftClick(
                this.isLoggedInPlayer,
                this.robotActiveOnline,
                this.allowDirectDrive,
                this.cameraMode,
              )
            : this.capturePolicy.onViewportRightClick(
                this.isLoggedInPlayer,
                this.robotActiveOnline,
                this.allowDirectDrive,
                this.cameraMode,
              );
        if (entered) {
          if (e.button === 0) {
            this.pointerButtons.markCaptureEnteredByLeftButton();
          } else {
            this.pointerButtons.markCaptureEnteredByRightButton();
          }
          if (this.canUsePointerLock() && e.target === this.pointerTarget) {
            this.requestPointerLock();
          } else {
            this.callbacks.onPointerLockChange?.(true);
          }
        }
      }

      if (e.button === 0 || e.button === 1 || e.button === 2) {
        this.injectMouseButton(e.button, true);
      }

      if (!this.pointerLocked) {
        this.dragPointerId = e.pointerId;
        this.dragMode = this.cameraMode === 4 && e.button === 0 ? 'pan' : 'look';
        this.lastDragX = e.clientX;
        this.lastDragY = e.clientY;
      }
    } else if (e.pointerType === 'touch' || e.pointerType === 'pen') {
      if (this.dragPointerId === null) {
        this.dragPointerId = e.pointerId;
        this.dragMode = 'look';
        this.lastDragX = e.clientX;
        this.lastDragY = e.clientY;
        this.setActiveDevice('touch');
      }
    }
  }

  private handlePointerMove(e: PointerEvent): void {
    if (this.suspended) return;
    if (e.pointerType === 'mouse') {
      // Sync simultaneous LMB/RMB state from browser bitmask
      const leftBit = (e.buttons & 1) !== 0;
      const rightBit = (e.buttons & 2) !== 0;
      const midBit = (e.buttons & 4) !== 0;
      if (
        leftBit !== this.mouseButtons.left ||
        rightBit !== this.mouseButtons.right ||
        midBit !== this.mouseButtons.middle
      ) {
        this.mouseButtons.left = leftBit;
        this.mouseButtons.right = rightBit;
        this.mouseButtons.middle = midBit;
        this.pointerButtons.sync(leftBit, rightBit, 'none', this.isPointerLocked());
        this.callbacks.onMouseButtonsChange?.({ ...this.mouseButtons });
      }
    }

    if (this.pointerLocked) return;
    if (this.dragPointerId !== e.pointerId) return;
    const dx = e.clientX - this.lastDragX;
    const dy = e.clientY - this.lastDragY;
    this.lastDragX = e.clientX;
    this.lastDragY = e.clientY;
    if (dx === 0 && dy === 0) return;

    if (this.dragMode === 'pan' && this.cameraMode === 4) {
      this.pendingTopDownPanX += dx;
      this.pendingTopDownPanY += dy;
      return;
    }

    const sens =
      e.pointerType === 'touch'
        ? this.touchSensitivity
        : this.getEffectiveMouseSensitivityRadPerPx();
    this.accumulateLookDelta(dx, dy, sens);
  }

  private handlePointerUp(e: PointerEvent): void {
    if (e.pointerType === 'mouse' && (e.button === 0 || e.button === 1 || e.button === 2)) {
      this.injectMouseButton(e.button, false);
    }
    if (this.dragPointerId === e.pointerId) {
      this.dragPointerId = null;
      this.dragMode = 'none';
    }
  }

  private syncPointerLockState(): void {
    const locked = Boolean(this.hostDocument?.pointerLockElement);
    if (this.pointerLocked !== locked) {
      this.pointerLocked = locked;
      this.capturePolicy.setCapturedFromBrowser(locked);
      if (locked) {
        this.dragPointerId = null;
        this.dragMode = 'none';
      }
      this.callbacks.onPointerLockChange?.(locked);
    }
  }

  private sampleGamepad(dtSec: number): {
    moveForward: number;
    moveRight: number;
    yawDeltaRad: number;
    pitchDeltaRad: number;
    firePrimary: boolean;
    fireSecondary: boolean;
    spinTop: boolean;
    jump: boolean;
    crouchOrFold: boolean;
    boostCap: boolean;
  } {
    const pad = readGamepadArray().find((g): g is Gamepad => Boolean(g && g.connected));
    if (!pad) {
      this.prevGamepadButtons.clear();
      return {
        moveForward: 0,
        moveRight: 0,
        yawDeltaRad: 0,
        pitchDeltaRad: 0,
        firePrimary: false,
        fireSecondary: false,
        spinTop: false,
        jump: false,
        crouchOrFold: false,
        boostCap: false,
      };
    }

    const [lx, ly] = applyRadialDeadzone(pad.axes[0] ?? 0, pad.axes[1] ?? 0, this.gamepadDeadzone);
    const [rx, ry] = applyRadialDeadzone(pad.axes[2] ?? 0, pad.axes[3] ?? 0, this.gamepadDeadzone);

    const btn = (index: number, threshold = 0.35): boolean => {
      const b = pad.buttons[index];
      if (!b) return false;
      return b.pressed || b.value > threshold;
    };
    const justPressed = (index: number): boolean => {
      const cur = btn(index);
      const prev = this.prevGamepadButtons.get(index) ?? false;
      this.prevGamepadButtons.set(index, cur);
      return cur && !prev;
    };

    const firePrimary = btn(7);
    const fireSecondary = btn(6);
    const jump = btn(0);
    const crouchOrFold = btn(1);
    const spinTop = btn(2);
    const boostCap = btn(4) || btn(5);

    if (justPressed(3)) this.callbacks.onAction?.('trigger-power-rune');
    if (justPressed(8)) this.callbacks.onOpenSettings?.();
    if (justPressed(9)) this.cycleCameraMode();
    if (justPressed(12)) this.callbacks.onAction?.('buy-ammo');
    if (justPressed(13)) this.callbacks.onAction?.('buy-hp');
    if (justPressed(14)) this.callbacks.onAction?.('upright-robot');
    if (justPressed(15)) this.callbacks.onAction?.('confirm-respawn');

    const yawSign = this.invertYaw ? -1 : 1;
    const pitchSign = this.invertPitch ? 1 : -1;
    const yawDeltaRad = rx * this.gamepadLookSpeedRadPerSec * dtSec * yawSign;
    const pitchDeltaRad = ry * this.gamepadLookSpeedRadPerSec * dtSec * pitchSign;

    const anyActive =
      lx !== 0 ||
      ly !== 0 ||
      rx !== 0 ||
      ry !== 0 ||
      firePrimary ||
      fireSecondary ||
      jump ||
      crouchOrFold ||
      spinTop ||
      boostCap;
    if (anyActive) this.setActiveDevice('gamepad');

    return {
      moveForward: -ly,
      moveRight: lx,
      yawDeltaRad,
      pitchDeltaRad,
      firePrimary,
      fireSecondary,
      spinTop,
      jump,
      crouchOrFold,
      boostCap,
    };
  }
}

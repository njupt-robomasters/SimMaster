import {
  NATIVE_KEY_BINDINGS,
  type CameraMode,
  type ExtendedDirectControlInput,
  type InputDeviceKind,
  type LegStance,
  type NativeKeyBindingsConfig,
  type PlayerActionKind,
  type SpinDirection,
} from '@/contracts';
import { ViewportMouseCapturePolicy, type ViewportPointerButtonState } from './NativeInputModels';
import { DEFAULT_GAMEPAD_DEADZONE, DEFAULT_GAMEPAD_LOOK_SPEED, GamepadSampler } from './GamepadSampler';
import {
  DEFAULT_MOUSE_SENSITIVITY,
  DEFAULT_TOUCH_SENSITIVITY,
  PointerCaptureController,
  isEditableElement,
  type MouseButtonState,
  type PointerCaptureCallbacks,
  type PointerDriverContext,
} from './PointerCaptureController';
import {
  IDLE_TOUCH_STATE,
  RUNE_HOLD_DURATION_MS,
  RobotActionLatchState,
  createIdleDirectControlInput,
  isBoundKeyCode,
  isMatchingKeyCode,
  isTouchEnvironment,
  resolveJumpCode,
  resolveSpinCcwCode,
  type RobotActionLatchCallbacks,
  type RobotInputCapabilities,
  type TouchControlState,
} from './RobotActionLatchState';

export {
  DEFAULT_GAMEPAD_DEADZONE,
  DEFAULT_GAMEPAD_LOOK_SPEED,
  DEFAULT_MOUSE_SENSITIVITY,
  DEFAULT_TOUCH_SENSITIVITY,
  RUNE_HOLD_DURATION_MS,
  createIdleDirectControlInput,
  isEditableElement,
  isTouchEnvironment,
  type MouseButtonState,
  type RobotInputCapabilities,
  type TouchControlState,
};

export const VT13_KEY_BIT_F = 0x0200; // Official RoboMaster VT13 / 0x0304 bit 9 (KeyF)

/**
 * Official RoboMaster 16-key VT13 / 0x0304 keyboard bitmask mapping
 * (`RobotInput.GetInputStatus @ 0x31B820`: W,S,A,D,Shift,Ctrl,Q,E,R,F,G,Z,X,C,V,B).
 */
export const VT13_KEY_BITMASK_MAP: Readonly<Record<string, number>> = {
  KeyW: 1 << 0,
  KeyS: 1 << 1,
  KeyA: 1 << 2,
  KeyD: 1 << 3,
  ShiftLeft: 1 << 4,
  ShiftRight: 1 << 4,
  ControlLeft: 1 << 5,
  ControlRight: 1 << 5,
  KeyQ: 1 << 6,
  KeyE: 1 << 7,
  KeyR: 1 << 8,
  KeyF: VT13_KEY_BIT_F, // bit 9 (0x0200) — dual-dispatched alongside Power Rune hold
  KeyG: 1 << 10,
  KeyZ: 1 << 11,
  KeyX: 1 << 12,
  KeyC: 1 << 13,
  KeyV: 1 << 14,
  KeyB: 1 << 15,
};

/** Computes the official 16-bit VT13 keyboard bitmask from currently pressed DOM key codes. */
export function computeVt13KeyboardMask(pressedCodes: ReadonlySet<string>): number {
  let mask = 0;
  for (const code of pressedCodes) {
    const bit = VT13_KEY_BITMASK_MAP[code];
    if (bit !== undefined) mask |= bit;
  }
  return mask;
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
  onOpenVt13?: () => void;
  onToggleFullscreen?: () => void;
  onWheelZoom?: (deltaY: number) => void;
  onLegStanceChange?: (stance: LegStance) => void;
  onFoldChange?: (wantFold: boolean) => void;
  onMouseButtonsChange?: (buttons: MouseButtonState) => void;
  onPointerLockChange?: (locked: boolean) => void;
  onActiveDeviceChange?: (device: InputDeviceKind) => void;
  onRuneHoldProgress?: (progress: number) => void;
  /** Fired whenever the official 16-bit VT13 keyboard bitmask changes (includes KeyF -> bit 9 0x0200). */
  onVt13KeysChange?: (keyMask: number, pressedCodes: ReadonlySet<string>) => void;
}

export interface DriverContext {
  isLoggedInPlayer?: boolean;
  robotActiveOnline?: boolean;
  allowDirectDrive?: boolean;
  allowExtraCameras?: boolean;
  allowRobotUpright?: boolean;
  /** True only when a spectator is actively following an online robot (unlocks 1 FPV / 2 TPV). */
  hasSpectatorFollowTarget?: boolean;
  autoAimMode?: 'off' | 'enemy' | 'both';
  isMcuMode?: boolean;
  canActivatePowerRune?: boolean;
  robotCapabilities?: RobotInputCapabilities;
}

export interface InputAdapterOptions {
  keyBindings?: Partial<NativeKeyBindingsConfig>;
  mouseSensitivity?: number;
  officialSensitivitySlider?: number;
  targetFps?: number;
  actualFps?: number;
  touchSensitivity?: number;
  gamepadLookSpeedRadPerSec?: number;
  gamepadDeadzone?: number;
  invertYaw?: boolean;
  invertPitch?: boolean;
  initialCameraMode?: CameraMode;
  isLoggedInPlayer?: boolean;
  robotActiveOnline?: boolean;
  allowDirectDrive?: boolean;
  allowExtraCameras?: boolean;
  allowRobotUpright?: boolean;
  hasSpectatorFollowTarget?: boolean;
  autoAimMode?: 'off' | 'enemy' | 'both';
  /** Official BigRuneStatus gate (logged-in alive Infantry + activatable rune). Defaults true for unit tests. */
  canActivatePowerRune?: boolean;
  robotCapabilities?: RobotInputCapabilities;
  runeHoldDurationMs?: number;
  callbacks?: InputAdapterCallbacks;
}

const CAMERA_MODE_CODES: Readonly<Record<string, CameraMode>> = {
  Digit1: 1, Digit2: 2, Digit3: 3, Digit4: 4, Digit5: 5,
};
const PREVENT_DEFAULT_CODES = new Set<string>([
  'Space', 'Tab', 'F1', 'F10', 'F11', 'AltLeft', 'AltRight',
]);

function clampAxis(value: number): number {
  return Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0;
}

/**
 * Facade orchestrating keyboard bindings, touch injection, pointer capture,
 * gamepad sampling, and latched robot posture state into a unified control frame.
 */
export class InputAdapter {
  private keyBindings: NativeKeyBindingsConfig;
  private callbacks: InputAdapterCallbacks;
  private cameraMode: CameraMode;
  private isLoggedInPlayer: boolean;
  private robotActiveOnline: boolean;
  private allowDirectDrive: boolean;
  private allowExtraCameras: boolean;
  private allowRobotUpright: boolean;
  private hasSpectatorFollowTarget: boolean;
  private autoAimMode: 'off' | 'enemy' | 'both';
  private isMcuMode = false;
  private canActivatePowerRune: boolean;
  private lastVt13KeyMask = 0;
  private activeDevice: InputDeviceKind = 'keyboard-mouse';
  private suspended = false;

  private readonly pressedCodes = new Set<string>();
  private readonly pointer: PointerCaptureController;
  private readonly gamepad: GamepadSampler;
  private readonly latch: RobotActionLatchState;
  private touchState: TouchControlState = { ...IDLE_TOUCH_STATE };
  private lastPollTimeMs: number | null = null;

  private hostWindow: Window | null = null;
  private hostDocument: Document | null = null;
  private attached = false;

  private readonly handleKeyDownBound = (e: KeyboardEvent) => this.handleKeyDown(e);
  private readonly handleKeyUpBound = (e: KeyboardEvent) => this.processKeyUp(e.code);
  private readonly handleBlurBound = () => {
    this.pointer.onWindowDeactivated(this.pointerCallbacks());
    this.clearTransientInputs();
  };
  private readonly handleVisibilityChangeBound = () => {
    if (this.hostDocument?.hidden) {
      this.pointer.onWindowDeactivated(this.pointerCallbacks());
      this.clearTransientInputs();
    }
  };

  constructor(options: InputAdapterOptions = {}) {
    this.keyBindings = InputAdapter.normalizeKeyBindings(options.keyBindings);
    this.cameraMode = options.initialCameraMode ?? 1;
    this.isLoggedInPlayer = options.isLoggedInPlayer ?? true;
    this.robotActiveOnline = options.robotActiveOnline ?? true;
    this.allowDirectDrive = options.allowDirectDrive ?? true;
    this.allowExtraCameras = options.allowExtraCameras ?? true;
    this.allowRobotUpright = options.allowRobotUpright ?? true;
    this.hasSpectatorFollowTarget = options.hasSpectatorFollowTarget ?? false;
    this.autoAimMode = options.autoAimMode ?? 'enemy';
    this.canActivatePowerRune = options.canActivatePowerRune ?? true;
    this.callbacks = options.callbacks ?? {};

    this.pointer = new PointerCaptureController({
      mouseSensitivity: options.mouseSensitivity,
      officialSensitivitySlider: options.officialSensitivitySlider,
      targetFps: options.targetFps,
      actualFps: options.actualFps,
      touchSensitivity: options.touchSensitivity,
      invertYaw: options.invertYaw,
      invertPitch: options.invertPitch,
    });
    this.gamepad = new GamepadSampler({
      lookSpeedRadPerSec: options.gamepadLookSpeedRadPerSec,
      deadzone: options.gamepadDeadzone,
      invertYaw: options.invertYaw,
      invertPitch: options.invertPitch,
    });
    this.latch = new RobotActionLatchState(options.robotCapabilities, options.runeHoldDurationMs);
  }

  public attach(pointerTarget: HTMLElement | null = null, win?: Window, doc?: Document): void {
    this.detach();
    this.hostWindow = win ?? (typeof window !== 'undefined' ? window : null);
    this.hostDocument = doc ?? (typeof document !== 'undefined' ? document : null);
    if (!this.hostWindow || !this.hostDocument) return;

    this.hostWindow.addEventListener('keydown', this.handleKeyDownBound, { passive: false });
    this.hostWindow.addEventListener('keyup', this.handleKeyUpBound);
    this.hostWindow.addEventListener('blur', this.handleBlurBound);
    this.hostDocument.addEventListener('visibilitychange', this.handleVisibilityChangeBound);
    this.pointer.attachDomListeners(pointerTarget, this.hostWindow, this.hostDocument, {
      isSuspended: () => this.suspended,
      getDriverContext: () => this.driverContext(),
      getCallbacks: () => this.pointerCallbacks(),
    });
    this.attached = true;
  }

  public detach(): void {
    if (!this.attached) return;
    this.hostWindow?.removeEventListener('keydown', this.handleKeyDownBound);
    this.hostWindow?.removeEventListener('keyup', this.handleKeyUpBound);
    this.hostWindow?.removeEventListener('blur', this.handleBlurBound);
    this.hostDocument?.removeEventListener('visibilitychange', this.handleVisibilityChangeBound);
    this.clearTransientInputs();
    this.pointer.detachDomListeners();
    this.hostWindow = null;
    this.hostDocument = null;
    this.attached = false;
  }

  public dispose(): void { this.exitPointerLock(); this.detach(); this.callbacks = {}; }
  public setCallbacks(callbacks: InputAdapterCallbacks): void { this.callbacks = callbacks; }
  public setKeyBindings(next: Partial<NativeKeyBindingsConfig>): void {
    this.keyBindings = InputAdapter.normalizeKeyBindings(next);
  }
  public getKeyBindings(): NativeKeyBindingsConfig { return { ...this.keyBindings }; }

  private static normalizeKeyBindings(
    next?: Partial<NativeKeyBindingsConfig>,
  ): NativeKeyBindingsConfig {
    const merged: NativeKeyBindingsConfig = { ...NATIVE_KEY_BINDINGS, ...next };
    if (next?.spinTop !== undefined && next.spinTopCcw === undefined) {
      merged.spinTopCcw = next.spinTop;
    } else if (next?.spinTopCcw !== undefined && next.spinTop === undefined) {
      merged.spinTop = next.spinTopCcw;
    }
    if (next?.fold !== undefined && next.crouchFold === undefined) {
      merged.crouchFold = next.fold;
    }
    return merged;
  }

  public setDriverContext(ctx: DriverContext): void {
    const wasCanDrive = this.canDriveRobot();
    if (ctx.isLoggedInPlayer !== undefined) this.isLoggedInPlayer = ctx.isLoggedInPlayer;
    if (ctx.robotActiveOnline !== undefined) this.robotActiveOnline = ctx.robotActiveOnline;
    if (ctx.allowDirectDrive !== undefined) this.allowDirectDrive = ctx.allowDirectDrive;
    if (ctx.allowExtraCameras !== undefined) this.allowExtraCameras = ctx.allowExtraCameras;
    if (ctx.allowRobotUpright !== undefined) this.allowRobotUpright = ctx.allowRobotUpright;
    if (ctx.hasSpectatorFollowTarget !== undefined) {
      this.hasSpectatorFollowTarget = ctx.hasSpectatorFollowTarget;
    } else if (ctx.isLoggedInPlayer === true) {
      this.hasSpectatorFollowTarget = false;
    }
    if (ctx.autoAimMode !== undefined) this.autoAimMode = ctx.autoAimMode;
    if (ctx.isMcuMode !== undefined) this.isMcuMode = ctx.isMcuMode;
    if (ctx.canActivatePowerRune !== undefined) {
      this.canActivatePowerRune = ctx.canActivatePowerRune;
    }
    if (!this.isLoggedInPlayer || !this.canActivatePowerRune) {
      this.latch.endRuneHold(this.latchCallbacks());
    }
    if (ctx.robotCapabilities !== undefined) this.latch.setRobotCapabilities(ctx.robotCapabilities);
    if (!this.canDriveRobot()) {
      if (wasCanDrive) {
        this.pointer.onDriverRevoked(this.pointerCallbacks());
      } else if (this.pointer.isPointerLocked()) {
        this.pointer.exitPointerLock(this.pointerCallbacks());
      }
    }
    this.emitVt13KeysIfChanged();
  }

  /** Returns the official 16-bit VT13 keyboard bitmask (0 when suspended or spectating). */
  public getVt13KeyboardMask(): number {
    if (this.suspended || !this.isLoggedInPlayer) return 0;
    return computeVt13KeyboardMask(this.pressedCodes);
  }

  public setRobotCapabilities(caps: RobotInputCapabilities): void { this.latch.setRobotCapabilities(caps); }
  public resetRobotMotionState(): void { this.latch.resetMotionState(); }
  public getLegStance(): LegStance { return this.latch.getLegStance(); }
  public setLegStance(stance: LegStance): void { this.latch.setLegStance(stance); }
  public getWantFold(): boolean { return this.latch.getWantFold(); }
  public setWantFold(wantFold: boolean): void { this.latch.setWantFold(wantFold); }
  public getPointerButtonState(): ViewportPointerButtonState { return this.pointer.getPointerButtonState(); }
  public getCapturePolicy(): ViewportMouseCapturePolicy { return this.pointer.getCapturePolicy(); }

  public canDriveRobot(): boolean {
    return ViewportMouseCapturePolicy.canDriveRobot(
      this.isLoggedInPlayer, this.robotActiveOnline, this.allowDirectDrive, this.cameraMode,
    );
  }

  public setOfficialMouseSensitivity(slider0To100: number, targetFps?: number, actualFps?: number): void {
    this.pointer.setOfficialMouseSensitivity(slider0To100, targetFps, actualFps);
  }
  public updateFrameTiming(actualFps: number, targetFps?: number): void { this.pointer.updateFrameTiming(actualFps, targetFps); }
  public getOfficialSensitivitySlider(): number { return this.pointer.getOfficialSensitivitySlider(); }
  public getEffectiveMouseSensitivityRadPerPx(): number { return this.pointer.getEffectiveMouseSensitivityRadPerPx(); }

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
    this.pointer.setSensitivity(opts);
    this.gamepad.configure({ lookSpeedRadPerSec: opts.gamepadLookSpeedRadPerSec, invertYaw: opts.invertYaw, invertPitch: opts.invertPitch });
  }

  public setCameraMode(mode: CameraMode): void {
    if (this.cameraMode === mode) return;
    this.cameraMode = mode;
    this.pointer.onCameraModeChanged(mode, this.pointerCallbacks());
  }
  public getCameraMode(): CameraMode { return this.cameraMode; }
  public cycleCameraMode(): CameraMode {
    if (this.isLoggedInPlayer && !this.allowExtraCameras) {
      if (this.cameraMode !== 1) {
        this.setCameraMode(1);
        this.callbacks.onCameraModeChange?.(1);
      }
      return 1;
    }
    if (!this.isLoggedInPlayer && !this.hasSpectatorFollowTarget) {
      const next: CameraMode =
        this.cameraMode === 3 ? 4 : this.cameraMode === 4 ? 5 : 3;
      this.setCameraMode(next);
      this.callbacks.onCameraModeChange?.(next);
      return next;
    }
    const next = ((this.cameraMode % 5) + 1) as CameraMode;
    if (!this.isLoggedInPlayer && (next === 3 || next === 4 || next === 5)) {
      this.hasSpectatorFollowTarget = false;
    }
    this.setCameraMode(next);
    this.callbacks.onCameraModeChange?.(next);
    return next;
  }

  public setSuspended(suspended: boolean): void {
    this.suspended = suspended;
    if (suspended) { this.exitPointerLock(); this.clearTransientInputs(); }
  }
  public isSuspended(): boolean { return this.suspended; }
  public getActiveDevice(): InputDeviceKind { return this.activeDevice; }
  public getMouseButtons(): MouseButtonState { return this.pointer.getMouseButtons(); }
  public isPointerLocked(): boolean { return this.pointer.isPointerLocked(); }
  public canUsePointerLock(): boolean { return this.pointer.canUsePointerLock(this.canDriveRobot()); }
  public requestPointerLock(): boolean { return this.pointer.requestPointerLock(this.suspended, this.driverContext(), this.pointerCallbacks()); }
  public exitPointerLock(): void { this.pointer.exitPointerLock(this.pointerCallbacks()); }
  public togglePointerLock(): boolean { return this.pointer.togglePointerLock(this.suspended, this.driverContext(), this.pointerCallbacks()); }

  public tryConsumeEscapeToReleaseCapture(): boolean {
    if (!this.pointer.tryConsumeEscapeToReleaseCapture(this.pointerCallbacks())) return false;
    this.clearTransientInputs();
    return true;
  }

  public setTouchState(patch: Partial<TouchControlState>): void {
    this.touchState = { ...this.touchState, ...patch };
    if (patch.crouchOrFold !== undefined) this.latch.setWantFold(patch.crouchOrFold);
    if (
      (patch.moveForward !== undefined && Math.abs(patch.moveForward) > 0.01) ||
      (patch.moveRight !== undefined && Math.abs(patch.moveRight) > 0.01) ||
      patch.firePrimary || patch.fireSecondary || patch.spinTop || patch.jump || patch.crouchOrFold || patch.boostCap
    ) {
      this.setActiveDevice('touch');
    }
  }
  public getTouchState(): TouchControlState { return { ...this.touchState }; }
  public resetTouchState(): void { this.touchState = { ...IDLE_TOUCH_STATE }; }
  public addTouchAimDelta(dxPx: number, dyPx: number): void { this.pointer.addTouchAimDelta(dxPx, dyPx, this.suspended, this.pointerCallbacks()); }
  public triggerTouchAction(action: PlayerActionKind): void {
    if (this.suspended || !this.isLoggedInPlayer) return;
    if (action === 'upright-robot' && !this.allowRobotUpright) return;
    this.setActiveDevice('touch');
    this.callbacks.onAction?.(action);
  }
  public getRuneHoldProgress(nowMs: number = performance.now()): number { return this.latch.getRuneHoldProgress(nowMs); }

  public injectKeyDown(code: string, nowMs: number = performance.now(), repeat = false): void {
    if (code === 'F11') { this.callbacks.onToggleFullscreen?.(); return; }
    if (isMatchingKeyCode(code, this.keyBindings.openSettings)) {
      if (!repeat) this.handleEscapeKey();
      return;
    }
    if (isMatchingKeyCode(code, this.keyBindings.playerSettings ?? NATIVE_KEY_BINDINGS.playerSettings)) {
      if (!repeat) { this.exitPointerLock(); this.callbacks.onOpenPlayerSettings?.(); }
      return;
    }
    if (this.suspended) {
      if (this.isLoggedInPlayer && !repeat) {
        if (this.callbacks.onOpenSupply && isMatchingKeyCode(code, this.keyBindings.quickBuyAmmo)) {
          this.callbacks.onOpenSupply();
        } else if (this.callbacks.onOpenRemoteExchange && isMatchingKeyCode(code, this.keyBindings.quickBuyHp)) {
          this.callbacks.onOpenRemoteExchange();
        }
      }
      return;
    }
    this.processKeyDown(code, nowMs, repeat);
  }
  public injectKeyUp(code: string): void { this.processKeyUp(code); }
  public injectWheel(deltaNotches: number): void { this.pointer.injectWheel(deltaNotches, this.suspended, this.pointerCallbacks()); }
  public injectMouseButton(button: 0 | 1 | 2, pressed: boolean, acquireCapture = false): void {
    this.pointer.injectMouseButton(button, pressed, acquireCapture, this.driverContext(), this.pointerCallbacks());
  }
  public injectMouseDelta(dxPx: number, dyPx: number): void { this.pointer.injectMouseDelta(dxPx, dyPx, this.suspended, this.pointerCallbacks()); }

  public poll(dtSec?: number, nowMs: number = performance.now()): ExtendedDirectControlInput {
    const resolvedDt = dtSec !== undefined
      ? Math.max(0, Math.min(0.1, dtSec))
      : this.lastPollTimeMs !== null ? Math.max(0, Math.min(0.1, (nowMs - this.lastPollTimeMs) / 1000)) : 1 / 60;
    this.lastPollTimeMs = nowMs;

    if (this.suspended) {
      this.pointer.discardDeltas();
      this.latch.clearJumpEdge();
      return createIdleDirectControlInput(this.cameraMode);
    }

    this.pointer.syncNativePointerLockIfLost(this.pointerCallbacks());
    this.latch.pollRuneHold(nowMs, this.latchCallbacks());
    const kb = this.keyBindings;
    // Last-key-wins opposing-key resolution (no dead-lock when holding A+D or W+S simultaneously).
    const kbForward = this.resolveOpposingAxis(kb.moveForward, kb.moveBackward);
    const kbRight = this.resolveOpposingAxis(kb.moveRight, kb.moveLeft);
    const kbSpinCcw = this.isCodePressed(resolveSpinCcwCode(kb));
    const kbSpinCw = this.isCodePressed(kb.spinTopCw ?? NATIVE_KEY_BINDINGS.spinTopCw);
    const kbJump = this.latch.isJumpBlockedByFold() ? false : this.isCodePressed(resolveJumpCode(kb));

    const gp = this.gamepad.sample(resolvedDt, {
      onAction: (a) => {
        if (!this.isLoggedInPlayer) return;
        if (a === 'upright-robot' && !this.allowRobotUpright) return;
        this.callbacks.onAction?.(a);
      },
      onOpenSettings: () => this.callbacks.onOpenSettings?.(),
      onCycleCameraMode: () => { this.cycleCameraMode(); },
      onActive: () => this.setActiveDevice('gamepad'),
    });
    const ts = this.touchState;
    const deltas = this.pointer.consumeDeltas();
    const jumpJustPressed = this.latch.consumeJumpEdge();

    const moveForward = clampAxis(kbForward + gp.moveForward + ts.moveForward);
    const moveRight = clampAxis(kbRight + gp.moveRight + ts.moveRight);
    const gimbalYawDeltaRad = deltas.yawDeltaRad + gp.yawDeltaRad;
    const gimbalPitchDeltaRad = deltas.pitchDeltaRad + gp.pitchDeltaRad;

    const isCameraFlightMode = this.cameraMode === 3 || this.cameraMode === 4 || this.cameraMode === 5;
    const freeFlyUp = isCameraFlightMode
      ? (this.isCodePressed('ShiftLeft') ? 1 : 0) + (this.isCodePressed('ControlLeft') ? -1 : 0) : 0;
    const freeFlyFast = this.cameraMode === 5 && this.isCodePressed('Space');

    if (!this.canDriveRobot()) {
      this.pointer.getPointerButtonState().clearPendingClick();
      return {
        moveForward, moveRight, gimbalYawDeltaRad, gimbalPitchDeltaRad,
        firePrimary: false, fireSecondary: false, spinTop: false, spinDirection: 0,
        jump: false, jumpJustPressed: false, crouchOrFold: false,
        wantFold: this.latch.getWantFold(), legStance: this.latch.getLegStance(),
        boostCap: false, cameraMode: this.cameraMode, freeFlyUp, freeFlyFast,
        wheelDelta: deltas.wheelDelta, mouseDxPx: deltas.mouseDxPx, mouseDyPx: deltas.mouseDyPx,
        topDownPanDeltaPx: deltas.topDownPanDeltaPx, isDragLook: deltas.isDragLook,
      };
    }

    let spinDirection: SpinDirection = 0;
    if (kbSpinCcw !== kbSpinCw) spinDirection = kbSpinCcw ? 1 : -1;
    else if (gp.spinTop || ts.spinTop) spinDirection = 1;

    const btnState = this.pointer.getPointerButtonState();
    const jump = kbJump || gp.jump || ts.jump;
    const crouchOrFold = this.latch.getWantFold() || gp.crouchOrFold || ts.crouchOrFold;

    return {
      moveForward, moveRight, gimbalYawDeltaRad, gimbalPitchDeltaRad,
      firePrimary: btnState.consumeLeftFireInput() || gp.firePrimary || ts.firePrimary,
      fireSecondary: btnState.isRightPressed || gp.fireSecondary || ts.fireSecondary,
      spinTop: spinDirection !== 0, spinDirection, jump,
      jumpJustPressed: jumpJustPressed || (jump && this.latch.allowsJumpFallbackEdge()),
      crouchOrFold, wantFold: crouchOrFold, legStance: this.latch.getLegStance(),
      boostCap: this.isCodePressed(kb.superCap) || gp.boostCap || ts.boostCap, cameraMode: this.cameraMode,
      freeFlyUp: 0, freeFlyFast: false,
      wheelDelta: deltas.wheelDelta, mouseDxPx: deltas.mouseDxPx, mouseDyPx: deltas.mouseDyPx,
      topDownPanDeltaPx: deltas.topDownPanDeltaPx, isDragLook: deltas.isDragLook,
    };
  }

  public clearTransientInputs(): void {
    this.pressedCodes.clear();
    this.touchState = { ...IDLE_TOUCH_STATE };
    this.gamepad.reset();
    this.latch.clearTransient(this.latchCallbacks());
    this.pointer.clearTransient(this.pointerCallbacks());
    this.emitVt13KeysIfChanged();
  }

  private resolveOpposingAxis(posCode: string | undefined, negCode: string | undefined): number {
    let result = 0;
    for (const code of this.pressedCodes) {
      if (isMatchingKeyCode(code, posCode)) result = 1;
      else if (isMatchingKeyCode(code, negCode)) result = -1;
    }
    return result;
  }

  private emitVt13KeysIfChanged(): void {
    const mask = this.getVt13KeyboardMask();
    if (mask === this.lastVt13KeyMask) return;
    this.lastVt13KeyMask = mask;
    this.callbacks.onVt13KeysChange?.(mask, new Set(this.pressedCodes));
  }

  private driverContext(): PointerDriverContext {
    return {
      cameraMode: this.cameraMode, isLoggedInPlayer: this.isLoggedInPlayer,
      robotActiveOnline: this.robotActiveOnline, allowDirectDrive: this.allowDirectDrive,
      autoAimMode: this.autoAimMode, isMcuMode: this.isMcuMode,
    };
  }
  private pointerCallbacks(): PointerCaptureCallbacks {
    return {
      onMouseButtonsChange: (b) => this.callbacks.onMouseButtonsChange?.(b),
      onPointerLockChange: (l) => this.callbacks.onPointerLockChange?.(l),
      onWheelZoom: (d) => this.callbacks.onWheelZoom?.(d),
      onActiveDevice: (d) => this.setActiveDevice(d),
    };
  }
  private latchCallbacks(): RobotActionLatchCallbacks {
    return {
      onLegStanceChange: (s) => this.callbacks.onLegStanceChange?.(s),
      onFoldChange: (f) => this.callbacks.onFoldChange?.(f),
      onRuneHoldProgress: (p) => this.callbacks.onRuneHoldProgress?.(p),
      onTriggerPowerRune: () => this.callbacks.onAction?.('trigger-power-rune'),
    };
  }
  private setActiveDevice(device: InputDeviceKind): void {
    if (this.activeDevice === device) return;
    this.activeDevice = device;
    this.callbacks.onActiveDeviceChange?.(device);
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
    if (!this.tryConsumeEscapeToReleaseCapture()) this.callbacks.onOpenSettings?.();
  }

  private handleKeyDown(e: KeyboardEvent): void {
    if (e.defaultPrevented) return;
    if (isEditableElement(e.target)) return;
    if (e.code === 'F11') { e.preventDefault(); this.callbacks.onToggleFullscreen?.(); return; }
    if (isMatchingKeyCode(e.code, this.keyBindings.openSettings)) {
      if (!e.repeat) { e.preventDefault(); this.handleEscapeKey(); }
      return;
    }
    if (
      !e.ctrlKey &&
      !e.altKey &&
      !e.metaKey &&
      isMatchingKeyCode(e.code, this.keyBindings.playerSettings ?? NATIVE_KEY_BINDINGS.playerSettings)
    ) {
      if (!e.repeat) { e.preventDefault(); this.exitPointerLock(); this.callbacks.onOpenPlayerSettings?.(); }
      return;
    }
    if (this.suspended) {
      if (this.isLoggedInPlayer && !e.repeat && !e.ctrlKey && !e.altKey && !e.metaKey) {
        if (this.callbacks.onOpenSupply && isMatchingKeyCode(e.code, this.keyBindings.quickBuyAmmo)) {
          e.preventDefault();
          this.callbacks.onOpenSupply();
        } else if (this.callbacks.onOpenRemoteExchange && isMatchingKeyCode(e.code, this.keyBindings.quickBuyHp)) {
          e.preventDefault();
          this.callbacks.onOpenRemoteExchange();
        }
      }
      return;
    }
    if (PREVENT_DEFAULT_CODES.has(e.code) || isBoundKeyCode(e.code, this.keyBindings)) e.preventDefault();
    this.processKeyDown(e.code, performance.now(), e.repeat);
  }

  private processKeyDown(code: string, nowMs: number, repeat: boolean): void {
    this.pressedCodes.add(code);
    this.setActiveDevice('keyboard-mouse');
    // Official RoboMasterClient parity: NEVER swallow KeyF before Power Rune hold,
    // and ALWAYS dual-dispatch KeyF (bit 9 = 0x0200) to the VT13 keyboard bitmask!
    this.emitVt13KeysIfChanged();
    const kb = this.keyBindings;
    if (isMatchingKeyCode(code, kb.powerRuneInteract)) {
      if (!repeat && this.isLoggedInPlayer && this.canActivatePowerRune) {
        this.latch.beginRuneHold(nowMs, this.latchCallbacks());
      }
      return;
    }
    if (repeat) return;

    if (isMatchingKeyCode(code, kb.playerSettings ?? NATIVE_KEY_BINDINGS.playerSettings)) {
      this.exitPointerLock();
      this.callbacks.onOpenPlayerSettings?.();
      return;
    }
    const camMode = CAMERA_MODE_CODES[code];
    if (camMode !== undefined) {
      if (this.isLoggedInPlayer && !this.allowExtraCameras && camMode !== 1) {
        return;
      }
      if (!this.isLoggedInPlayer) {
        if ((camMode === 1 || camMode === 2) && !this.hasSpectatorFollowTarget) {
          return;
        }
        if (camMode === 3 || camMode === 4 || camMode === 5) {
          this.hasSpectatorFollowTarget = false;
        }
      }
      this.setCameraMode(camMode);
      this.callbacks.onCameraModeChange?.(camMode);
      return;
    }
    if (code === 'Tab') { this.callbacks.onCycleSpectatorTarget?.(); return; }
    if (this.canDriveRobot() && this.latch.applyDrivingKeyDown(code, kb, this.latchCallbacks())) return;

    // Robot economy / supply / respawn / upright actions are strictly ignored for spectators (not logged into a robot).
    if (this.isLoggedInPlayer) {
      if (isMatchingKeyCode(code, kb.quickBuyAmmo)) {
        (this.callbacks.onOpenSupply ?? (() => this.callbacks.onAction?.('buy-ammo')))();
        return;
      }
      if (isMatchingKeyCode(code, kb.quickBuyHp)) {
        (this.callbacks.onOpenRemoteExchange ?? (() => this.callbacks.onAction?.('buy-hp')))();
        return;
      }
      if (isMatchingKeyCode(code, kb.quickRespawn)) {
        (this.callbacks.onOpenBuyRespawn ?? (() => this.callbacks.onAction?.('confirm-respawn')))();
        return;
      }
      if (isMatchingKeyCode(code, kb.confirmAction ?? NATIVE_KEY_BINDINGS.confirmAction)) {
        this.callbacks.onConfirm?.();
        return;
      }
      if (isMatchingKeyCode(code, kb.cancelAction ?? NATIVE_KEY_BINDINGS.cancelAction)) {
        this.callbacks.onCancel?.();
        return;
      }
      if (isMatchingKeyCode(code, kb.uprightRobot)) {
        if (this.allowRobotUpright) this.callbacks.onAction?.('upright-robot');
        return;
      }
    }

    if (isMatchingKeyCode(code, kb.toggleCursor)) this.togglePointerLock();
    else if (isMatchingKeyCode(code, kb.openVt13)) this.callbacks.onOpenVt13?.();
  }

  private processKeyUp(code: string): void {
    this.pressedCodes.delete(code);
    this.emitVt13KeysIfChanged();
    if (isMatchingKeyCode(code, this.keyBindings.powerRuneInteract)) this.latch.endRuneHold(this.latchCallbacks());
  }
}

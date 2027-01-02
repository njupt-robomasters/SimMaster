import {
  NATIVE_KEY_BINDINGS, type CameraMode, type ExtendedDirectControlInput, type InputDeviceKind,
  type LegStance, type NativeKeyBindingsConfig, type PlayerActionKind, type RobotControllerActionSpec,
} from '@/contracts';
import { isCameraModeAllowed } from '@/contracts/CameraPermissions';
import { ViewportMouseCapturePolicy, type ViewportPointerButtonState } from './NativeInputModels';
import { DEFAULT_GAMEPAD_DEADZONE, DEFAULT_GAMEPAD_LOOK_SPEED, GamepadSampler } from './GamepadSampler';
import {
  DEFAULT_MOUSE_SENSITIVITY, DEFAULT_TOUCH_SENSITIVITY, PointerCaptureController, isEditableElement,
} from './PointerCaptureController';
import {
  RUNE_HOLD_DURATION_MS, RobotActionLatchState, createIdleDirectControlInput, isTouchEnvironment,
  type RobotActionLatchCallbacks,
} from './RobotActionLatchState';
import { RobotActionState } from './RobotActionState';
import { KeyboardSampler } from './KeyboardSampler';
import { dispatchPlayerShortcut, isBoundKeyCode, isMatchingKeyCode } from './KeyboardBindings';
import { ControlFrameSampler } from './ControlFrameSampler';
import { TouchSampler } from './TouchSampler';
import type {
  DriverContext, InputAdapterCallbacks, InputAdapterOptions, MouseButtonState,
  PointerCaptureCallbacks, PointerDriverContext, RobotInputCapabilities, TouchControlState,
} from './InputTypes';

export { VT13_KEY_BIT_F, VT13_KEY_BITMASK_MAP, computeVt13KeyboardMask } from './KeyboardSampler';
export type { DriverContext, InputAdapterCallbacks, InputAdapterOptions } from './InputTypes';
export {
  DEFAULT_GAMEPAD_DEADZONE, DEFAULT_GAMEPAD_LOOK_SPEED, DEFAULT_MOUSE_SENSITIVITY, DEFAULT_TOUCH_SENSITIVITY,
  RUNE_HOLD_DURATION_MS, createIdleDirectControlInput, isEditableElement, isTouchEnvironment,
  type MouseButtonState, type RobotInputCapabilities, type TouchControlState,
};

type RuneSource = 'keyboard' | 'gamepad' | 'touch';

const CAMERA_MODE_CODES: Readonly<Record<string, CameraMode>> = {
  Digit1: 1, Digit2: 2, Digit3: 3, Digit4: 4, Digit5: 5,
};
const PREVENT_DEFAULT_CODES = new Set<string>([
  'Space', 'Tab', 'F1', 'F10', 'F11', 'AltLeft', 'AltRight',
]);

/**
 * Facade orchestrating keyboard bindings, touch injection, pointer capture,
 * gamepad sampling, and latched robot posture state into a unified control frame.
 */
export class InputAdapter {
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
  private runeSource: RuneSource | null = null;
  private activeDevice: InputDeviceKind = 'keyboard-mouse';
  private suspended = false;

  private readonly keyboard: KeyboardSampler;
  private readonly frames: ControlFrameSampler;
  private readonly pointer: PointerCaptureController;
  private readonly gamepad: GamepadSampler;
  private readonly latch: RobotActionLatchState;
  private readonly robotActions = new RobotActionState();
  private readonly touch = new TouchSampler();
  private lastPollTimeMs: number | null = null;

  private hostWindow: Window | null = null;
  private hostDocument: Document | null = null;
  private attached = false;

  private readonly handleKeyDownBound = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || isEditableElement(event.target) ||
        (typeof HTMLSelectElement !== 'undefined' && event.target instanceof HTMLSelectElement)) return;
    this.routeKeyDown(event.code, event.repeat, event);
  };
  private readonly handleKeyUpBound = (e: KeyboardEvent) => this.processKeyUp(e.code);
  private readonly handleBlurBound = () => {
    this.pointer.onWindowDeactivated(this.pointerCallbacks());
    this.clearTransientInputs();
  };
  private readonly handleVisibilityChangeBound = () => {
    if (this.hostDocument?.hidden) this.handleBlurBound();
  };

  constructor(options: InputAdapterOptions = {}) {
    this.keyboard = new KeyboardSampler(options.keyBindings);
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

    this.pointer = new PointerCaptureController(options);
    this.gamepad = new GamepadSampler({
      lookSpeedRadPerSec: options.gamepadLookSpeedRadPerSec,
      deadzone: options.gamepadDeadzone,
      invertYaw: options.invertYaw,
      invertPitch: options.invertPitch,
    });
    this.latch = new RobotActionLatchState(options.robotCapabilities, options.runeHoldDurationMs);
    this.frames = new ControlFrameSampler(this.keyboard, this.pointer, this.latch, this.robotActions);
    this.syncTouchAccess();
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
    const oldRuneKey = this.keyboard.bindings.powerRuneInteract;
    this.keyboard.setBindings(next);
    if (this.keyboard.bindings.powerRuneInteract !== oldRuneKey) this.releaseRune('keyboard');
  }
  public getKeyBindings(): NativeKeyBindingsConfig { return { ...this.keyboard.bindings }; }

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
    if (!this.canDriveRobot() || !this.canActivatePowerRune) {
      if (this.runeSource) this.releaseRune(this.runeSource);
    }
    if (ctx.robotCapabilities !== undefined) this.latch.setRobotCapabilities(ctx.robotCapabilities);
    if (!this.canDriveRobot()) {
      if (wasCanDrive) {
        this.pointer.onDriverRevoked(this.pointerCallbacks());
      } else if (this.pointer.isPointerLocked()) {
        this.pointer.exitPointerLock(this.pointerCallbacks());
      }
    }
    this.syncTouchAccess();
    this.emitVt13KeysIfChanged();
  }

  /** Returns the official 16-bit VT13 keyboard bitmask (0 when suspended or spectating). */
  public getVt13KeyboardMask(): number {
    if (this.suspended || !this.canDriveRobot()) return 0;
    return this.keyboard.getVt13Mask();
  }

  public setRobotCapabilities(caps: RobotInputCapabilities): void { this.latch.setRobotCapabilities(caps); }
  public resetRobotMotionState(): void {
    this.latch.resetMotionState();
    this.robotActions.resetMotionState();
  }
  public setRobotActions(
    profileId: string,
    actions: readonly RobotControllerActionSpec[],
    overrides?: Readonly<Record<string, string>>,
  ): void {
    this.robotActions.setActions(profileId, actions, overrides);
  }
  public readonly getRobotActions = (): readonly RobotControllerActionSpec[] => this.robotActions.getActions();
  public readonly subscribeRobotActions = (listener: () => void): (() => void) =>
    this.robotActions.subscribeActions(listener);
  public readonly getRobotActionState = (): Readonly<Record<string, boolean>> => this.robotActions.getActiveState();
  public readonly subscribeRobotActionState = (listener: () => void): (() => void) =>
    this.robotActions.subscribeState(listener);
  public setTouchActionPressed(actionId: string, pressed: boolean, edge?: 'press' | 'cancel'): void {
    if (this.suspended || !this.canDriveRobot()) return;
    if (this.robotActions.setTouchPressed(actionId, pressed, edge)) {
      this.setActiveDevice('touch');
    }
  }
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
    const switchControls = this.cameraMode >= 3 || mode >= 3;
    this.cameraMode = mode;
    if (switchControls) this.clearTransientInputs();
    this.pointer.onCameraModeChanged(mode, this.pointerCallbacks());
    this.syncTouchAccess();
  }
  public getCameraMode(): CameraMode { return this.cameraMode; }
  private cameraAllowed(mode: CameraMode) {
    return isCameraModeAllowed(mode, {
      isSpectator: !this.isLoggedInPlayer,
      hasSpectatorTarget: this.hasSpectatorFollowTarget,
      allowExtraCameras: this.allowExtraCameras,
    });
  }
  public cycleCameraMode(): CameraMode {
    if (!this.cameraAllowed(3)) {
      if (this.cameraMode !== 1) {
        this.setCameraMode(1);
        this.callbacks.onCameraModeChange?.(1);
      }
      return 1;
    }
    if (!this.cameraAllowed(1)) {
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
    this.syncTouchAccess();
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

  public readonly getTouchAccess = this.touch.getAccess;
  public readonly subscribeTouchAccess = this.touch.subscribe;
  private syncTouchAccess(): void {
    const drive = this.canDriveRobot();
    if (drive !== this.touch.getAccess().drive) this.resetTouchState();
    this.touch.setAccess({
      suspended: this.suspended, drive,
      camera: this.cameraAllowed(3),
      autoAim: this.autoAimMode !== 'off',
    });
  }
  public setTouchState(patch: Partial<TouchControlState>, edge?: 'press' | 'cancel'): void {
    if (this.suspended) return;
    if (patch.crouchOrFold !== undefined && this.canDriveRobot()) this.latch.setWantFold(patch.crouchOrFold);
    if (this.touch.update(patch, edge)) this.setActiveDevice('touch');
  }
  public getTouchState(): TouchControlState { return this.touch.read(); }
  public resetTouchState(): void {
    this.touch.reset();
    this.robotActions.resetTouch();
    this.pointer.discardTouchDeltas();
    this.releaseRune('touch');
  }
  public addTouchAimDelta(dxPx: number, dyPx: number, panOverview = false): void {
    this.pointer.addTouchAimDelta(dxPx, dyPx, this.suspended, this.pointerCallbacks(), panOverview && this.cameraMode === 4);
  }
  public setTouchRuneHeld(held: boolean, nowMs = performance.now()): void {
    if (!held || !this.canDriveRobot()) return this.releaseRune('touch');
    this.holdRune('touch', nowMs);
    if (this.runeSource === 'touch') this.setActiveDevice('touch');
  }
  public triggerTouchAction(action: PlayerActionKind): void {
    if (this.suspended || !this.isLoggedInPlayer) return;
    if ((action === 'trigger-power-rune' || action === 'upright-robot') && !this.canDriveRobot()) return;
    if (action === 'trigger-power-rune' && (!this.canActivatePowerRune || this.runeSource)) return;
    if (action === 'upright-robot' && !this.allowRobotUpright) return;
    this.setActiveDevice('touch');
    this.callbacks.onAction?.(action);
  }
  public getRuneHoldProgress(nowMs: number = performance.now()): number { return this.latch.getRuneHoldProgress(nowMs); }

  public injectKeyDown(code: string, nowMs: number = performance.now(), repeat = false): void {
    this.routeKeyDown(code, repeat, undefined, nowMs);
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
    const keys = this.keyboard.sample(this.latch.isJumpBlockedByFold());
    const gp = this.gamepad.sample(resolvedDt, {
      onRuneButtonChange: (pressed) => {
        if (pressed) this.holdRune('gamepad', nowMs);
        else this.releaseRune('gamepad');
      },
      onAction: (a) => {
        if (!this.isLoggedInPlayer) return;
        if (a === 'upright-robot' && (!this.allowRobotUpright || !this.canDriveRobot())) return;
        this.callbacks.onAction?.(a);
      },
      onOpenSettings: () => this.callbacks.onOpenSettings?.(),
      onCycleCameraMode: () => { this.cycleCameraMode(); },
      onActive: () => this.setActiveDevice('gamepad'),
    });
    this.latch.pollRuneHold(nowMs, this.latchCallbacks());
    return this.frames.compose(this.cameraMode, this.canDriveRobot(), keys, gp, this.touch.sample());
  }

  public clearTransientInputs(): void {
    this.keyboard.clear();
    this.touch.interrupt();
    this.gamepad.reset();
    this.runeSource = null;
    this.latch.clearTransient(this.latchCallbacks());
    this.robotActions.clearTransient();
    this.pointer.clearTransient(this.pointerCallbacks());
    this.emitVt13KeysIfChanged();
  }

  private emitVt13KeysIfChanged(): void {
    this.keyboard.emitVt13KeysIfChanged(this.getVt13KeyboardMask(), this.callbacks);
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
  private holdRune(source: RuneSource, nowMs: number): void {
    if (this.runeSource || this.suspended || !this.canDriveRobot() || !this.canActivatePowerRune) return;
    this.runeSource = source;
    this.latch.beginRuneHold(nowMs, this.latchCallbacks());
  }

  private releaseRune(source: RuneSource): void {
    if (source !== this.runeSource) return;
    this.runeSource = null;
    this.latch.endRuneHold(this.latchCallbacks());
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

  /** Injected and DOM keys share shortcuts. Only DOM events have browser defaults and modifiers. */
  private routeKeyDown(code: string, repeat: boolean, event?: KeyboardEvent, nowMs?: number): void {
    if (code === 'F11') {
      event?.preventDefault();
      this.callbacks.onToggleFullscreen?.();
      return;
    }
    const kb = this.keyboard.bindings;
    if (isMatchingKeyCode(code, kb.openSettings)) {
      if (!repeat) {
        event?.preventDefault();
        if (!this.tryConsumeEscapeToReleaseCapture()) this.callbacks.onOpenSettings?.();
      }
      return;
    }
    const unmodified = !event?.ctrlKey && !event?.altKey && !event?.metaKey;
    if (unmodified && isMatchingKeyCode(code, kb.playerSettings ?? NATIVE_KEY_BINDINGS.playerSettings)) {
      if (!repeat) {
        event?.preventDefault();
        this.exitPointerLock();
        this.callbacks.onOpenPlayerSettings?.();
      }
      return;
    }
    if (this.suspended) {
      if (this.isLoggedInPlayer && !repeat && unmodified) {
        if (this.callbacks.onOpenSupply && isMatchingKeyCode(code, kb.quickBuyAmmo)) {
          event?.preventDefault();
          this.callbacks.onOpenSupply();
        } else if (this.callbacks.onOpenRemoteExchange && isMatchingKeyCode(code, kb.quickBuyHp)) {
          event?.preventDefault();
          this.callbacks.onOpenRemoteExchange();
        }
      }
      return;
    }
    if (event && (PREVENT_DEFAULT_CODES.has(code) || isBoundKeyCode(code, kb) || this.robotActions.isBoundKeyCode(code))) event.preventDefault();
    this.processKeyDown(code, nowMs ?? performance.now(), repeat, unmodified);
  }

  private processKeyDown(code: string, nowMs: number, repeat: boolean, unmodified: boolean): void {
    if (repeat) return;
    this.keyboard.press(code);
    this.setActiveDevice('keyboard-mouse');
    // Publish VT13 bit 9 before starting the rune hold on the same KeyF press.
    this.emitVt13KeysIfChanged();
    const kb = this.keyboard.bindings;
    if (isMatchingKeyCode(code, kb.powerRuneInteract)) {
      if (unmodified) this.holdRune('keyboard', nowMs);
      return;
    }

    const camMode = CAMERA_MODE_CODES[code];
    if (camMode !== undefined) {
      if (!this.cameraAllowed(camMode)) return;
      if (!this.isLoggedInPlayer && camMode >= 3) this.hasSpectatorFollowTarget = false;
      if (camMode === this.cameraMode && (camMode === 3 || camMode === 4)) this.clearTransientInputs();
      this.setCameraMode(camMode);
      this.callbacks.onCameraModeChange?.(camMode);
      return;
    }
    if (code === 'Tab') { this.callbacks.onCycleSpectatorTarget?.(); return; }
    if (this.canDriveRobot()) {
      const handledDynamic = this.robotActions.handleKeyDown(code);
      if (this.latch.applyDrivingKeyDown(code, kb, this.latchCallbacks())) return;
      if (handledDynamic) return;
    }

    if (unmodified && this.isLoggedInPlayer && dispatchPlayerShortcut(code, kb, this.callbacks, this.allowRobotUpright && this.canDriveRobot())) return;

    if (isMatchingKeyCode(code, kb.toggleCursor)) this.togglePointerLock();
    else if (isMatchingKeyCode(code, kb.openVt13)) this.callbacks.onOpenVt13?.();
  }

  private processKeyUp(code: string): void {
    this.keyboard.release(code);
    this.robotActions.handleKeyUp(code);
    this.emitVt13KeysIfChanged();
    if (isMatchingKeyCode(code, this.keyboard.bindings.powerRuneInteract)) this.releaseRune('keyboard');
  }
}

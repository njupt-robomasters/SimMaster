import {
  DEFAULT_KEY_BINDINGS,
  type CameraMode,
  type DirectControlInput,
  type InputDeviceKind,
  type KeyBindingsConfig,
  type PlayerActionKind,
} from '@/contracts';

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

export interface InputAdapterCallbacks {
  onAction?: (action: PlayerActionKind) => void;
  onCameraModeChange?: (mode: CameraMode) => void;
  onCycleSpectatorTarget?: () => void;
  onOpenSettings?: () => void;
  onOpenOscilloscope?: () => void;
  onOpenVt13?: () => void;
  onToggleFullscreen?: () => void;
  onMouseButtonsChange?: (buttons: MouseButtonState) => void;
  onPointerLockChange?: (locked: boolean) => void;
  onActiveDeviceChange?: (device: InputDeviceKind) => void;
  onRuneHoldProgress?: (progress: number) => void;
}

export interface InputAdapterOptions {
  keyBindings?: Partial<KeyBindingsConfig>;
  /** Radians per mouse pixel delta (default ~0.0028 rad/px ≈ 0.16 deg/px) */
  mouseSensitivity?: number;
  /** Radians per touch aim pad pixel delta */
  touchSensitivity?: number;
  /** Radians per second at full right-stick deflection */
  gamepadLookSpeedRadPerSec?: number;
  /** Radial deadzone (0..0.45) for gamepad thumbsticks */
  gamepadDeadzone?: number;
  invertYaw?: boolean;
  invertPitch?: boolean;
  initialCameraMode?: CameraMode;
  runeHoldDurationMs?: number;
  callbacks?: InputAdapterCallbacks;
}

export const RUNE_HOLD_DURATION_MS = 1000;
export const DEFAULT_MOUSE_SENSITIVITY = 0.0028;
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

export function createIdleDirectControlInput(cameraMode: CameraMode = 1): DirectControlInput {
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
    cameraMode,
    freeFlyUp: 0,
    freeFlyFast: false,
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
  const coarse = typeof window.matchMedia === 'function'
    ? window.matchMedia('(pointer: coarse)').matches
    : false;
  const fineHover = typeof window.matchMedia === 'function'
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

function isMatchingCode(eventCode: string, bindingCode: string): boolean {
  if (eventCode === bindingCode) return true;
  // Treat Left/Right modifiers symmetrically when binding specifies Left variant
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
  private keyBindings: KeyBindingsConfig;
  private mouseSensitivity: number;
  private touchSensitivity: number;
  private gamepadLookSpeedRadPerSec: number;
  private gamepadDeadzone: number;
  private invertYaw: boolean;
  private invertPitch: boolean;
  private runeHoldDurationMs: number;
  private callbacks: InputAdapterCallbacks;

  private cameraMode: CameraMode;
  private activeDevice: InputDeviceKind = 'keyboard-mouse';
  private suspended = false;

  private readonly pressedCodes = new Set<string>();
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

  private pendingYawDeltaRad = 0;
  private pendingPitchDeltaRad = 0;
  private pointerLocked = false;
  private dragPointerId: number | null = null;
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
  private readonly handleContextMenuBound: (e: MouseEvent) => void;
  private readonly handlePointerLockChangeBound: () => void;
  private readonly handlePointerLockErrorBound: () => void;
  private readonly handleBlurBound: () => void;
  private readonly handleVisibilityChangeBound: () => void;

  constructor(options: InputAdapterOptions = {}) {
    this.keyBindings = { ...DEFAULT_KEY_BINDINGS, ...options.keyBindings };
    this.mouseSensitivity = options.mouseSensitivity ?? DEFAULT_MOUSE_SENSITIVITY;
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
    this.callbacks = options.callbacks ?? {};

    this.handleKeyDownBound = (e) => this.handleKeyDown(e);
    this.handleKeyUpBound = (e) => this.handleKeyUp(e);
    this.handleMouseMoveBound = (e) => this.handleMouseMove(e);
    this.handlePointerDownBound = (e) => this.handlePointerDown(e);
    this.handlePointerMoveBound = (e) => this.handlePointerMove(e);
    this.handlePointerUpBound = (e) => this.handlePointerUp(e);
    this.handleContextMenuBound = (e) => {
      if (!this.suspended) e.preventDefault();
    };
    this.handlePointerLockChangeBound = () => this.syncPointerLockState();
    this.handlePointerLockErrorBound = () => {
      this.pointerLocked = false;
      this.callbacks.onPointerLockChange?.(false);
    };
    this.handleBlurBound = () => this.clearTransientInputs();
    this.handleVisibilityChangeBound = () => {
      if (this.hostDocument?.hidden) {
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

  public setKeyBindings(next: Partial<KeyBindingsConfig>): void {
    this.keyBindings = { ...this.keyBindings, ...next };
  }

  public getKeyBindings(): KeyBindingsConfig {
    return { ...this.keyBindings };
  }

  public setSensitivity(opts: {
    mouseSensitivity?: number;
    touchSensitivity?: number;
    gamepadLookSpeedRadPerSec?: number;
    invertYaw?: boolean;
    invertPitch?: boolean;
  }): void {
    if (opts.mouseSensitivity !== undefined) this.mouseSensitivity = opts.mouseSensitivity;
    if (opts.touchSensitivity !== undefined) this.touchSensitivity = opts.touchSensitivity;
    if (opts.gamepadLookSpeedRadPerSec !== undefined) {
      this.gamepadLookSpeedRadPerSec = opts.gamepadLookSpeedRadPerSec;
    }
    if (opts.invertYaw !== undefined) this.invertYaw = opts.invertYaw;
    if (opts.invertPitch !== undefined) this.invertPitch = opts.invertPitch;
  }

  public setCameraMode(mode: CameraMode): void {
    this.cameraMode = mode;
  }

  public getCameraMode(): CameraMode {
    return this.cameraMode;
  }

  public cycleCameraMode(): CameraMode {
    const next = (((this.cameraMode % 5) + 1) as CameraMode);
    this.cameraMode = next;
    this.callbacks.onCameraModeChange?.(next);
    return next;
  }

  public setSuspended(suspended: boolean): void {
    this.suspended = suspended;
    if (suspended) {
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
    return this.pointerLocked;
  }

  public canUsePointerLock(): boolean {
    const target = this.pointerTarget ?? this.hostDocument?.documentElement;
    if (!target || typeof target.requestPointerLock !== 'function') return false;
    const win = this.hostWindow;
    if (win && win.isSecureContext === false) return false;
    return true;
  }

  public requestPointerLock(): boolean {
    if (this.suspended || !this.canUsePointerLock()) return false;
    const target = this.pointerTarget ?? this.hostDocument?.documentElement;
    if (!target) return false;
    try {
      const result = target.requestPointerLock() as unknown as Promise<void> | undefined;
      if (result && typeof result.catch === 'function') {
        result.catch(() => {
          // Pointer lock rejected (insecure context, touch, or iframe policy); drag-look remains active.
          this.pointerLocked = false;
          this.callbacks.onPointerLockChange?.(false);
        });
      }
      return true;
    } catch {
      return false;
    }
  }

  public exitPointerLock(): void {
    if (!this.hostDocument || !this.hostDocument.pointerLockElement) {
      if (this.pointerLocked) {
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
    if (this.pointerLocked) {
      this.exitPointerLock();
      return false;
    }
    return this.requestPointerLock();
  }

  /** Direct state injection for mobile virtual controls (headless-testable without DOM). */
  public setTouchState(patch: Partial<TouchControlState>): void {
    this.touchState = { ...this.touchState, ...patch };
    if (
      patch.moveForward !== undefined && Math.abs(patch.moveForward) > 0.01 ||
      patch.moveRight !== undefined && Math.abs(patch.moveRight) > 0.01 ||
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
    this.processKeyDown(code, nowMs, repeat);
  }

  public injectKeyUp(code: string): void {
    this.processKeyUp(code);
  }

  /** Programmatic mouse button & look injection for automated/headless tests. */
  public injectMouseButton(button: 0 | 1 | 2, pressed: boolean): void {
    let changed = false;
    if (button === 0 && this.mouseButtons.left !== pressed) {
      this.mouseButtons.left = pressed;
      changed = true;
    } else if (button === 1 && this.mouseButtons.middle !== pressed) {
      this.mouseButtons.middle = pressed;
      changed = true;
    } else if (button === 2 && this.mouseButtons.right !== pressed) {
      this.mouseButtons.right = pressed;
      changed = true;
    }
    if (pressed) this.setActiveDevice('keyboard-mouse');
    if (changed) {
      this.callbacks.onMouseButtonsChange?.({ ...this.mouseButtons });
    }
  }

  public injectMouseDelta(dxPx: number, dyPx: number): void {
    if (this.suspended) return;
    this.accumulateLookDelta(dxPx, dyPx, this.mouseSensitivity);
    if (dxPx !== 0 || dyPx !== 0) {
      this.setActiveDevice('keyboard-mouse');
    }
  }

  /**
   * Produces the unified `DirectControlInput` frame and consumes accumulated gimbal deltas.
   */
  public poll(dtSec?: number, nowMs: number = performance.now()): DirectControlInput {
    const resolvedDt = dtSec !== undefined
      ? Math.max(0, Math.min(0.1, dtSec))
      : this.lastPollTimeMs !== null
        ? Math.max(0, Math.min(0.1, (nowMs - this.lastPollTimeMs) / 1000))
        : 1 / 60;
    this.lastPollTimeMs = nowMs;

    if (this.suspended) {
      this.pendingYawDeltaRad = 0;
      this.pendingPitchDeltaRad = 0;
      return createIdleDirectControlInput(this.cameraMode);
    }

    // Check hold-1s power rune progress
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

    // Keyboard axes
    const kb = this.keyBindings;
    let kbForward = 0;
    let kbRight = 0;
    if (this.isCodePressed(kb.moveForward)) kbForward += 1;
    if (this.isCodePressed(kb.moveBackward)) kbForward -= 1;
    if (this.isCodePressed(kb.moveRight)) kbRight += 1;
    if (this.isCodePressed(kb.moveLeft)) kbRight -= 1;

    const kbSpin = this.isCodePressed(kb.spinTop);
    const kbJump = this.isCodePressed(kb.jump);
    const kbFold = this.isCodePressed(kb.crouchFold);
    const kbCap = this.isCodePressed(kb.superCap);

    // Gamepad axes & buttons
    const gp = this.sampleGamepad(resolvedDt);

    // Touch state
    const ts = this.touchState;

    // Unified fusion
    const moveForward = clampAxis(kbForward + gp.moveForward + ts.moveForward);
    const moveRight = clampAxis(kbRight + gp.moveRight + ts.moveRight);
    const spinTop = kbSpin || gp.spinTop || ts.spinTop;
    const jump = kbJump || gp.jump || ts.jump;
    const crouchOrFold = kbFold || gp.crouchOrFold || ts.crouchOrFold;
    const boostCap = kbCap || gp.boostCap || ts.boostCap;
    const firePrimary = this.mouseButtons.left || gp.firePrimary || ts.firePrimary;
    const fireSecondary = this.mouseButtons.right || gp.fireSecondary || ts.fireSecondary;

    const gimbalYawDeltaRad = this.pendingYawDeltaRad + gp.yawDeltaRad;
    const gimbalPitchDeltaRad = this.pendingPitchDeltaRad + gp.pitchDeltaRad;
    this.pendingYawDeltaRad = 0;
    this.pendingPitchDeltaRad = 0;

    const isFreeFly = this.cameraMode === 5;
    const freeFlyUp = isFreeFly ? (jump ? 1 : 0) + (crouchOrFold ? -1 : 0) : 0;
    const freeFlyFast = isFreeFly && boostCap;

    return {
      moveForward,
      moveRight,
      gimbalYawDeltaRad,
      gimbalPitchDeltaRad,
      firePrimary,
      fireSecondary,
      spinTop,
      jump: isFreeFly ? false : jump,
      crouchOrFold: isFreeFly ? false : crouchOrFold,
      boostCap: isFreeFly ? false : boostCap,
      cameraMode: this.cameraMode,
      freeFlyUp,
      freeFlyFast,
    };
  }

  public clearTransientInputs(): void {
    this.pressedCodes.clear();
    this.dragPointerId = null;
    this.pendingYawDeltaRad = 0;
    this.pendingPitchDeltaRad = 0;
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
    if (hadMouse) {
      this.callbacks.onMouseButtonsChange?.({ ...this.mouseButtons });
    }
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

  private isCodePressed(bindingCode: string): boolean {
    if (this.pressedCodes.has(bindingCode)) return true;
    if (bindingCode === 'ControlLeft') return this.pressedCodes.has('ControlRight');
    if (bindingCode === 'ShiftLeft') return this.pressedCodes.has('ShiftRight');
    if (bindingCode === 'AltLeft') return this.pressedCodes.has('AltRight');
    return false;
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
        this.callbacks.onOpenSettings?.();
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

    // Camera modes 1-5
    const camMode = CAMERA_MODE_CODES[code];
    if (camMode !== undefined) {
      this.cameraMode = camMode;
      this.callbacks.onCameraModeChange?.(camMode);
      return;
    }

    if (code === 'Tab') {
      this.callbacks.onCycleSpectatorTarget?.();
      return;
    }
    if (isMatchingCode(code, kb.quickBuyAmmo)) {
      this.callbacks.onAction?.('buy-ammo');
      return;
    }
    if (isMatchingCode(code, kb.quickBuyHp)) {
      this.callbacks.onAction?.('buy-hp');
      return;
    }
    if (isMatchingCode(code, kb.quickRespawn)) {
      this.callbacks.onAction?.('confirm-respawn');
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
    return Object.values(this.keyBindings).some((binding) => isMatchingCode(code, binding));
  }

  private handleMouseMove(e: MouseEvent): void {
    if (this.suspended || !this.pointerLocked) return;
    if (e.movementX === 0 && e.movementY === 0) return;
    this.accumulateLookDelta(e.movementX, e.movementY, this.mouseSensitivity);
    this.setActiveDevice('keyboard-mouse');
  }

  private handlePointerDown(e: PointerEvent): void {
    if (this.suspended) return;

    // Ignore clicks on UI buttons/inputs when attached to a broad container
    if (isEditableElement(e.target)) return;

    if (e.pointerType === 'mouse') {
      if (e.button === 0 || e.button === 1 || e.button === 2) {
        this.injectMouseButton(e.button, true);
      }
      if (!this.pointerLocked) {
        // Attempt pointer lock on primary viewport click in secure contexts; otherwise fall back to drag-look
        if (this.canUsePointerLock() && e.target === this.pointerTarget && e.button === 0) {
          this.requestPointerLock();
        }
        this.dragPointerId = e.pointerId;
        this.lastDragX = e.clientX;
        this.lastDragY = e.clientY;
      }
    } else if (e.pointerType === 'touch' || e.pointerType === 'pen') {
      // Touch drag-look fallback outside virtual controls
      if (this.dragPointerId === null) {
        this.dragPointerId = e.pointerId;
        this.lastDragX = e.clientX;
        this.lastDragY = e.clientY;
        this.setActiveDevice('touch');
      }
    }
  }

  private handlePointerMove(e: PointerEvent): void {
    if (this.suspended || this.pointerLocked) return;
    if (this.dragPointerId !== e.pointerId) return;
    const dx = e.clientX - this.lastDragX;
    const dy = e.clientY - this.lastDragY;
    this.lastDragX = e.clientX;
    this.lastDragY = e.clientY;
    if (dx === 0 && dy === 0) return;
    const sens = e.pointerType === 'touch' ? this.touchSensitivity : this.mouseSensitivity;
    this.accumulateLookDelta(dx, dy, sens);
  }

  private handlePointerUp(e: PointerEvent): void {
    if (e.pointerType === 'mouse' && (e.button === 0 || e.button === 1 || e.button === 2)) {
      this.injectMouseButton(e.button, false);
    }
    if (this.dragPointerId === e.pointerId) {
      this.dragPointerId = null;
    }
  }

  private syncPointerLockState(): void {
    const locked = Boolean(this.hostDocument?.pointerLockElement);
    if (this.pointerLocked !== locked) {
      this.pointerLocked = locked;
      if (locked) {
        this.dragPointerId = null;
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

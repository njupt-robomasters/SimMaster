import type {
  CameraMode,
  InputDeviceKind,
  LegStance,
  NativeKeyBindingsConfig,
  PlayerActionKind,
} from '@/contracts';

export interface TouchControlState {
  moveForward: number;
  moveRight: number;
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

interface DriverOptions {
  isLoggedInPlayer?: boolean;
  robotActiveOnline?: boolean;
  allowDirectDrive?: boolean;
  allowExtraCameras?: boolean;
  allowRobotUpright?: boolean;
  /** True only when a spectator is actively following an online robot (unlocks 1 FPV / 2 TPV). */
  hasSpectatorFollowTarget?: boolean;
  autoAimMode?: 'off' | 'enemy' | 'both';
  /** Official BigRuneStatus gate for logged-in players. */
  canActivatePowerRune?: boolean;
  robotCapabilities?: RobotInputCapabilities;
}

export interface DriverContext extends DriverOptions {
  isMcuMode?: boolean;
}

export interface InputAdapterOptions extends PointerCaptureOptions, DriverOptions {
  keyBindings?: Partial<NativeKeyBindingsConfig>;
  gamepadLookSpeedRadPerSec?: number;
  gamepadDeadzone?: number;
  initialCameraMode?: CameraMode;
  runeHoldDurationMs?: number;
  callbacks?: InputAdapterCallbacks;
}

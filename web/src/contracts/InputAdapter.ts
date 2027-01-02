import type { DirectControlInput } from './ISimulationSession';

export type InputDeviceKind = 'keyboard-mouse' | 'gamepad' | 'touch';

export type LegStance = 'low' | 'middle' | 'high';
export type SpinDirection = -1 | 0 | 1;

/**
 * Backward-compatible extension of `DirectControlInput` carrying native SimMaster
 * driving/camera semantics (signed spin direction, latched leg stance, explicit fold/unfold,
 * edge-triggered jump, mouse-wheel zoom, and TopDown drag pan) without breaking `ISimulationSession`.
 */
export interface ExtendedDirectControlInput extends DirectControlInput {
  /** Signed spin-top direction: +1 = CCW (Shift), -1 = CW (Ctrl), 0 = off */
  spinDirection?: SpinDirection;
  /** Latched wheel-leg stance (Z=low, X=middle, C=high) */
  legStance?: LegStance;
  /** Latched fold intent for folding robots (E=fold, Q=unfold) */
  wantFold?: boolean;
  /** True on the edge frame when jump was pressed */
  jumpJustPressed?: boolean;
  /** Accumulated mouse-wheel zoom notches (+scroll up / -scroll down) */
  wheelDelta?: number;
  /** Accumulated raw pointer horizontal delta in pixels (+right / -left) */
  mouseDxPx?: number;
  /** Accumulated raw pointer vertical delta in pixels (+down / -up, screen coords) */
  mouseDyPx?: number;
  /** TopDown left-drag pan delta in pixels */
  topDownPanDeltaPx?: { x: number; y: number };
  /** Whether camera look is coming from active pointer drag (non-captured modes) */
  isDragLook?: boolean;
  /** Active/latched state for dynamic robot controller actions exported by `local/controller.js` */
  robotActions?: Record<string, boolean>;
  /** Rising-edge action IDs triggered on this input poll */
  robotActionTriggers?: string[];
}

export type TouchControlId =
  | 'move-stick'
  | 'aim-pad'
  | 'btn-fire'
  | 'btn-autoaim'
  | 'btn-spin'
  | 'btn-jump'
  | 'btn-fold'
  | 'btn-cap'
  | 'btn-supply'
  | 'btn-rune'
  | 'btn-camera';

export interface TouchWidgetLayout {
  id: TouchControlId;
  label: string;
  /** Normalized screen position (0..1) relative to safe viewport */
  xPct: number;
  yPct: number;
  /** Scale multiplier (0.5..2.0) */
  scale: number;
  /** Opacity (0.15..1.0) */
  opacity: number;
  visible: boolean;
}

export interface TouchLayoutPreset {
  id: string;
  name: string;
  widgets: Record<TouchControlId, TouchWidgetLayout>;
}

export interface KeyBindingsConfig {
  moveForward: string;
  moveBackward: string;
  moveLeft: string;
  moveRight: string;
  spinTop: string;
  jump: string;
  crouchFold: string;
  superCap: string;
  powerRuneInteract: string;
  quickBuyAmmo: string;
  quickBuyHp: string;
  quickRespawn: string;
  uprightRobot: string;
  toggleCursor: string;
  openSettings: string;
  openOscilloscope?: string;
  openVt13: string;
}

/** Extended native SimMaster keybind configuration (backward-compatible superset of `KeyBindingsConfig`). */
export interface NativeKeyBindingsConfig extends KeyBindingsConfig {
  spinTopCcw?: string;
  spinTopCw?: string;
  fold?: string;
  unfold?: string;
  legLow?: string;
  legMiddle?: string;
  legHigh?: string;
  playerSettings?: string;
  confirmAction?: string;
  cancelAction?: string;
}

export const DEFAULT_KEY_BINDINGS: KeyBindingsConfig = {
  moveForward: 'KeyW',
  moveBackward: 'KeyS',
  moveLeft: 'KeyA',
  moveRight: 'KeyD',
  spinTop: 'ShiftLeft',
  jump: 'KeyE',
  crouchFold: 'ControlLeft',
  superCap: 'ShiftLeft',
  powerRuneInteract: 'KeyF',
  quickBuyAmmo: 'KeyO',
  quickBuyHp: 'KeyH',
  quickRespawn: 'F1',
  uprightRobot: 'KeyR',
  toggleCursor: 'AltLeft',
  openSettings: 'Escape',
  openVt13: 'F10',
};

/**
 * Exact 1:1 native SimMaster desktop keybind profile:
 * - W/A/S/D: Move / Camera Pan
 * - Shift: Spin-Top CCW (Modes 1-2) / FreeFly Up (Mode 5)
 * - Ctrl: Spin-Top CW (Modes 1-2) / FreeFly Down (Mode 5)
 * - E: Jump (jumping robots) / Fold (folding robots)
 * - Q: Unfold (folding robots)
 * - Z/X/C: Latched Low / Mid / High leg stance
 * - P: PlayerSettings, O: Supply, H: Remote Exchange, F1: Buy Respawn, Y/N: Confirm/Cancel
 */
export const NATIVE_KEY_BINDINGS: Required<Omit<NativeKeyBindingsConfig, 'openOscilloscope'>> = {
  moveForward: 'KeyW',
  moveBackward: 'KeyS',
  moveLeft: 'KeyA',
  moveRight: 'KeyD',
  spinTop: 'ShiftLeft',
  spinTopCcw: 'ShiftLeft',
  spinTopCw: 'ControlLeft',
  jump: 'KeyE',
  crouchFold: 'KeyE',
  fold: 'KeyE',
  unfold: 'KeyQ',
  legLow: 'KeyZ',
  legMiddle: 'KeyX',
  legHigh: 'KeyC',
  superCap: 'ShiftLeft',
  powerRuneInteract: 'KeyF',
  quickBuyAmmo: 'KeyO',
  quickBuyHp: 'KeyH',
  quickRespawn: 'F1',
  uprightRobot: 'KeyR',
  toggleCursor: 'AltLeft',
  openSettings: 'Escape',
  openVt13: 'F10',
  playerSettings: 'KeyP',
  confirmAction: 'KeyY',
  cancelAction: 'KeyN',
};

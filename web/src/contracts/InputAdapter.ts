export type InputDeviceKind = 'keyboard-mouse' | 'gamepad' | 'touch';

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
  openOscilloscope: string;
  openVt13: string;
}

export const DEFAULT_KEY_BINDINGS: KeyBindingsConfig = {
  moveForward: 'KeyW',
  moveBackward: 'KeyS',
  moveLeft: 'KeyA',
  moveRight: 'KeyD',
  spinTop: 'KeyQ',
  jump: 'Space',
  crouchFold: 'ControlLeft',
  superCap: 'ShiftLeft',
  powerRuneInteract: 'KeyF',
  quickBuyAmmo: 'KeyO',
  quickBuyHp: 'KeyH',
  quickRespawn: 'F1',
  uprightRobot: 'KeyR',
  toggleCursor: 'AltLeft',
  openSettings: 'Escape',
  openOscilloscope: 'F9',
  openVt13: 'F10',
};

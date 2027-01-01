import type { PlayerActionKind } from '@/contracts';

export const DEFAULT_GAMEPAD_LOOK_SPEED = 2.6;
export const DEFAULT_GAMEPAD_DEADZONE = 0.15;

export interface GamepadSampleFrame {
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
}

export interface GamepadActionCallbacks {
  onAction?: (action: PlayerActionKind) => void;
  onRuneButtonChange?: (pressed: boolean) => void;
  onOpenSettings?: () => void;
  onCycleCameraMode?: () => void;
  onActive?: () => void;
}

export interface GamepadSamplerOptions {
  lookSpeedRadPerSec?: number;
  deadzone?: number;
  invertYaw?: boolean;
  invertPitch?: boolean;
}

const IDLE_GAMEPAD_FRAME: GamepadSampleFrame = {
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

export function applyRadialDeadzone(
  x: number,
  y: number,
  deadzone: number,
): [number, number] {
  const mag = Math.hypot(x, y);
  if (mag <= deadzone || mag < 1e-6) return [0, 0];
  const scaled = Math.min(1, (mag - deadzone) / (1 - deadzone));
  const factor = scaled / mag;
  return [x * factor, y * factor];
}

export function readGamepadArray(): Array<Gamepad | null> {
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

/**
 * Samples standard dual-stick browser Gamepad state with radial deadzone filtering
 * and edge-triggered button actions.
 */
export class GamepadSampler {
  private lookSpeedRadPerSec: number;
  private deadzone: number;
  private invertYaw: boolean;
  private invertPitch: boolean;
  private readonly prevButtons = new Map<number, boolean>();
  private runePad: number | null = null;

  constructor(options: GamepadSamplerOptions = {}) {
    this.lookSpeedRadPerSec = options.lookSpeedRadPerSec ?? DEFAULT_GAMEPAD_LOOK_SPEED;
    this.deadzone = Math.max(0, Math.min(0.45, options.deadzone ?? DEFAULT_GAMEPAD_DEADZONE));
    this.invertYaw = Boolean(options.invertYaw);
    this.invertPitch = Boolean(options.invertPitch);
  }

  public configure(options: GamepadSamplerOptions): void {
    if (options.lookSpeedRadPerSec !== undefined) {
      this.lookSpeedRadPerSec = options.lookSpeedRadPerSec;
    }
    if (options.deadzone !== undefined) {
      this.deadzone = Math.max(0, Math.min(0.45, options.deadzone));
    }
    if (options.invertYaw !== undefined) this.invertYaw = options.invertYaw;
    if (options.invertPitch !== undefined) this.invertPitch = options.invertPitch;
  }

  public reset(): void {
    this.prevButtons.clear();
    // A held rune button must be released before the next match or focus can arm it again.
  }

  private updateRuneButton(pad: number | null, callbacks: GamepadActionCallbacks): void {
    if (this.runePad === pad) return;
    if (this.runePad !== null) callbacks.onRuneButtonChange?.(false);
    this.runePad = pad;
    if (pad !== null) callbacks.onRuneButtonChange?.(true);
  }

  public sample(dtSec: number, callbacks: GamepadActionCallbacks): GamepadSampleFrame {
    const pad = readGamepadArray().find((g): g is Gamepad => Boolean(g && g.connected));
    if (!pad) {
      this.updateRuneButton(null, callbacks);
      this.prevButtons.clear();
      return { ...IDLE_GAMEPAD_FRAME };
    }

    const [lx, ly] = applyRadialDeadzone(pad.axes[0] ?? 0, pad.axes[1] ?? 0, this.deadzone);
    const [rx, ry] = applyRadialDeadzone(pad.axes[2] ?? 0, pad.axes[3] ?? 0, this.deadzone);

    const btn = (index: number, threshold = 0.35): boolean => {
      const b = pad.buttons[index];
      if (!b) return false;
      return b.pressed || b.value > threshold;
    };
    const justPressed = (index: number): boolean => {
      const cur = btn(index);
      const prev = this.prevButtons.get(index) ?? false;
      this.prevButtons.set(index, cur);
      return cur && !prev;
    };

    const firePrimary = btn(7);
    const fireSecondary = btn(6);
    const jump = btn(0);
    const crouchOrFold = btn(1);
    const spinTop = btn(2);
    const boostCap = btn(4) || btn(5);

    const rune = btn(3);
    this.updateRuneButton(rune ? pad.index : null, callbacks);
    if (justPressed(8)) callbacks.onOpenSettings?.();
    if (justPressed(9)) callbacks.onCycleCameraMode?.();
    if (justPressed(12)) callbacks.onAction?.('buy-ammo');
    if (justPressed(13)) callbacks.onAction?.('buy-hp');
    if (justPressed(14)) callbacks.onAction?.('upright-robot');
    if (justPressed(15)) callbacks.onAction?.('confirm-respawn');

    const yawSign = this.invertYaw ? -1 : 1;
    const pitchSign = this.invertPitch ? 1 : -1;
    const yawDeltaRad = rx * this.lookSpeedRadPerSec * dtSec * yawSign;
    const pitchDeltaRad = ry * this.lookSpeedRadPerSec * dtSec * pitchSign;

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
      boostCap || rune;
    if (anyActive) callbacks.onActive?.();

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

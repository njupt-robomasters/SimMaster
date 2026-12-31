import { NATIVE_KEY_BINDINGS, type NativeKeyBindingsConfig } from '@/contracts';
import type { InputAdapterCallbacks } from './InputTypes';
import {
  isMatchingKeyCode, normalizeKeyBindings, resolveJumpCode, resolveSpinCcwCode, rightModifierFor,
} from './KeyboardBindings';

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

export interface KeyboardSampleFrame {
  moveForward: number;
  moveRight: number;
  spinCcw: boolean;
  spinCw: boolean;
  jump: boolean;
  superCapCode: string;
}

/** Key order decides opposing axes. VT13 uses physical codes independently of player bindings. */
export class KeyboardSampler {
  private readonly pressedCodes = new Set<string>();
  private lastVt13KeyMask = 0;
  private keyBindings: NativeKeyBindingsConfig;

  constructor(bindings?: Partial<NativeKeyBindingsConfig>) {
    this.keyBindings = normalizeKeyBindings(bindings);
  }

  public get bindings(): Readonly<NativeKeyBindingsConfig> { return this.keyBindings; }
  public setBindings(next: Partial<NativeKeyBindingsConfig>): void {
    this.keyBindings = normalizeKeyBindings(next);
  }

  public press(code: string): void { this.pressedCodes.add(code); }
  public release(code: string): void { this.pressedCodes.delete(code); }
  public clear(): void { this.pressedCodes.clear(); }
  public getVt13Mask(): number { return computeVt13KeyboardMask(this.pressedCodes); }

  public emitVt13KeysIfChanged(mask: number, callbacks: InputAdapterCallbacks): void {
    if (mask === this.lastVt13KeyMask) return;
    this.lastVt13KeyMask = mask;
    callbacks.onVt13KeysChange?.(mask, new Set(this.pressedCodes));
  }

  public sample(jumpBlocked: boolean): KeyboardSampleFrame {
    const kb = this.keyBindings;
    return {
      moveForward: this.resolveOpposingAxis(kb.moveForward, kb.moveBackward),
      moveRight: this.resolveOpposingAxis(kb.moveRight, kb.moveLeft),
      spinCcw: this.isCodePressed(resolveSpinCcwCode(kb)),
      spinCw: this.isCodePressed(kb.spinTopCw ?? NATIVE_KEY_BINDINGS.spinTopCw),
      jump: !jumpBlocked && this.isCodePressed(resolveJumpCode(kb)),
      // Gamepad callbacks can clear held keys before the boost state is read.
      superCapCode: kb.superCap,
    };
  }

  public isCodePressed(bindingCode: string | undefined): boolean {
    if (!bindingCode) return false;
    if (this.pressedCodes.has(bindingCode)) return true;
    const alternate = rightModifierFor(bindingCode);
    return alternate !== undefined && this.pressedCodes.has(alternate);
  }

  private resolveOpposingAxis(posCode: string | undefined, negCode: string | undefined): number {
    let result = 0;
    for (const code of this.pressedCodes) {
      if (isMatchingKeyCode(code, posCode)) result = 1;
      else if (isMatchingKeyCode(code, negCode)) result = -1;
    }
    return result;
  }
}

import type { CameraMode, ExtendedDirectControlInput } from '@/contracts';
import type { TouchControlState } from './InputTypes';

export { isBoundKeyCode, isMatchingKeyCode, resolveSpinCcwCode } from './KeyboardBindings';
export type { RobotInputCapabilities, TouchControlState } from './InputTypes';

export const RUNE_HOLD_DURATION_MS = 1000;

export const IDLE_TOUCH_STATE: TouchControlState = {
  moveForward: 0,
  moveRight: 0,
  firePrimary: false,
  fireSecondary: false,
  spinTop: false,
  jump: false,
  crouchOrFold: false,
  boostCap: false,
};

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

export interface RobotActionLatchCallbacks {
  onRuneHoldProgress?: (progress: number) => void;
  onTriggerPowerRune?: () => void;
}

export function createIdleDirectControlInput(
  cameraMode: CameraMode = 1,
): ExtendedDirectControlInput {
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
    boostCap: false,
    cameraMode,
    freeFlyUp: 0,
    freeFlyFast: false,
    wheelDelta: 0,
    isDragLook: false,
    robotActions: {},
    robotActionTriggers: [],
  };
}

/**
 * Tracks referee-level 1-second Power Rune hold-to-activate progress timer.
 * Vehicle-specific actions live exclusively in dynamic `RobotActionState`.
 */
export class RobotActionLatchState {
  private readonly runeHoldDurationMs: number;
  private runeKeyDownAtMs: number | null = null;
  private runeTriggeredForHold = false;
  private lastReportedRuneProgress = 0;

  constructor(runeHoldDurationMs: number = RUNE_HOLD_DURATION_MS) {
    this.runeHoldDurationMs = Math.max(100, runeHoldDurationMs);
  }

  public beginRuneHold(nowMs: number, callbacks: RobotActionLatchCallbacks): void {
    if (this.runeKeyDownAtMs !== null) return;
    this.runeKeyDownAtMs = nowMs;
    this.runeTriggeredForHold = false;
    this.lastReportedRuneProgress = 0;
    callbacks.onRuneHoldProgress?.(0);
  }

  public endRuneHold(callbacks: RobotActionLatchCallbacks): void {
    if (this.runeKeyDownAtMs === null) return;
    this.runeKeyDownAtMs = null;
    this.runeTriggeredForHold = false;
    this.lastReportedRuneProgress = 0;
    callbacks.onRuneHoldProgress?.(0);
  }

  public getRuneHoldProgress(nowMs: number = performance.now()): number {
    if (this.runeKeyDownAtMs === null) return 0;
    return Math.min(1, Math.max(0, nowMs - this.runeKeyDownAtMs) / this.runeHoldDurationMs);
  }

  public pollRuneHold(nowMs: number, callbacks: RobotActionLatchCallbacks): void {
    if (this.runeKeyDownAtMs === null) return;
    const progress = this.getRuneHoldProgress(nowMs);
    if (Math.abs(progress - this.lastReportedRuneProgress) > 0.005 || progress >= 1) {
      this.lastReportedRuneProgress = progress;
      callbacks.onRuneHoldProgress?.(progress);
    }
    if (!this.runeTriggeredForHold && progress >= 1) {
      this.runeTriggeredForHold = true;
      callbacks.onTriggerPowerRune?.();
    }
  }

  public clearTransient(callbacks: RobotActionLatchCallbacks): void {
    this.endRuneHold(callbacks);
  }
}

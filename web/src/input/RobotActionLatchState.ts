import {
  DEFAULT_KEY_BINDINGS,
  NATIVE_KEY_BINDINGS,
  type CameraMode,
  type ExtendedDirectControlInput,
  type LegStance,
  type NativeKeyBindingsConfig,
} from '@/contracts';

export const RUNE_HOLD_DURATION_MS = 1000;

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

export interface RobotInputCapabilities {
  canJump?: boolean;
  hasFold?: boolean;
  hasLegs?: boolean;
}

export interface RobotActionLatchCallbacks {
  onLegStanceChange?: (stance: LegStance) => void;
  onFoldChange?: (wantFold: boolean) => void;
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
    legStance: 'middle',
    boostCap: false,
    cameraMode,
    freeFlyUp: 0,
    freeFlyFast: false,
    wheelDelta: 0,
    isDragLook: false,
  };
}

export function isMatchingKeyCode(eventCode: string, bindingCode: string | undefined): boolean {
  if (!bindingCode) return false;
  if (eventCode === bindingCode) return true;
  if (bindingCode === 'ControlLeft' && eventCode === 'ControlRight') return true;
  if (bindingCode === 'ShiftLeft' && eventCode === 'ShiftRight') return true;
  if (bindingCode === 'AltLeft' && eventCode === 'AltRight') return true;
  return false;
}

export function resolveSpinCcwCode(kb: NativeKeyBindingsConfig): string {
  if (kb.spinTopCcw) return kb.spinTopCcw;
  if (kb.spinTop && kb.spinTop !== DEFAULT_KEY_BINDINGS.spinTop) return kb.spinTop;
  return NATIVE_KEY_BINDINGS.spinTopCcw;
}

export function resolveJumpCode(kb: NativeKeyBindingsConfig): string {
  return kb.jump && kb.jump !== DEFAULT_KEY_BINDINGS.jump ? kb.jump : NATIVE_KEY_BINDINGS.jump;
}

export function isBoundKeyCode(code: string, kb: NativeKeyBindingsConfig): boolean {
  if (Object.values(kb).some((binding) => isMatchingKeyCode(code, binding))) return true;
  const fallbacks = [
    resolveSpinCcwCode(kb),
    kb.spinTopCw ?? NATIVE_KEY_BINDINGS.spinTopCw,
    resolveJumpCode(kb),
    kb.fold ?? NATIVE_KEY_BINDINGS.fold,
    kb.unfold ?? NATIVE_KEY_BINDINGS.unfold,
    kb.legLow ?? NATIVE_KEY_BINDINGS.legLow,
    kb.legMiddle ?? NATIVE_KEY_BINDINGS.legMiddle,
    kb.legHigh ?? NATIVE_KEY_BINDINGS.legHigh,
    kb.playerSettings ?? NATIVE_KEY_BINDINGS.playerSettings,
    kb.confirmAction ?? NATIVE_KEY_BINDINGS.confirmAction,
    kb.cancelAction ?? NATIVE_KEY_BINDINGS.cancelAction,
  ];
  return fallbacks.some((binding) => isMatchingKeyCode(code, binding));
}

/**
 * Tracks capability-gated latched robot posture/action state:
 * - Wheel-leg three-level stance (`low` / `middle` / `high`)
 * - Folding robot latch (`wantFold`) and non-folding jump edge (`pendingJumpEdge`)
 * - 1-second Power Rune hold-to-activate progress timer
 */
export class RobotActionLatchState {
  private robotCapabilities: RobotInputCapabilities;
  private readonly runeHoldDurationMs: number;
  private legStance: LegStance = 'middle';
  private wantFold = false;
  private pendingJumpEdge = false;

  private runeKeyDownAtMs: number | null = null;
  private runeTriggeredForHold = false;
  private lastReportedRuneProgress = 0;

  constructor(
    capabilities: RobotInputCapabilities = {},
    runeHoldDurationMs: number = RUNE_HOLD_DURATION_MS,
  ) {
    this.robotCapabilities = { ...capabilities };
    this.runeHoldDurationMs = Math.max(100, runeHoldDurationMs);
  }

  public setRobotCapabilities(caps: RobotInputCapabilities): void {
    const prevHasFold = this.robotCapabilities.hasFold;
    this.robotCapabilities = { ...caps };
    if (caps.hasFold === false) {
      this.wantFold = false;
    } else if (caps.hasFold === true) {
      this.pendingJumpEdge = false;
      if (prevHasFold !== true) this.wantFold = false;
    }
  }

  public getRobotCapabilities(): RobotInputCapabilities {
    return { ...this.robotCapabilities };
  }

  public isJumpBlockedByFold(): boolean {
    return this.robotCapabilities.hasFold === true;
  }

  public allowsJumpFallbackEdge(): boolean {
    return !this.robotCapabilities.hasFold;
  }

  public resetMotionState(): void {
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

  public consumeJumpEdge(): boolean {
    const value = this.pendingJumpEdge;
    this.pendingJumpEdge = false;
    return value;
  }

  public clearJumpEdge(): void {
    this.pendingJumpEdge = false;
  }

  /**
   * Processes driving-only edge key actions (Jump, Fold/Unfold, Leg Stance).
   * Returns `true` when a terminal stance key was handled.
   */
  public applyDrivingKeyDown(
    code: string,
    kb: NativeKeyBindingsConfig,
    callbacks: RobotActionLatchCallbacks,
  ): boolean {
    if (this.robotCapabilities.hasFold !== true && isMatchingKeyCode(code, resolveJumpCode(kb))) {
      this.pendingJumpEdge = true;
    }
    if (
      this.robotCapabilities.hasFold !== false &&
      isMatchingKeyCode(code, kb.fold ?? NATIVE_KEY_BINDINGS.fold)
    ) {
      if (!this.wantFold) {
        this.wantFold = true;
        callbacks.onFoldChange?.(true);
      }
    }
    if (
      this.robotCapabilities.hasFold !== false &&
      isMatchingKeyCode(code, kb.unfold ?? NATIVE_KEY_BINDINGS.unfold)
    ) {
      if (this.wantFold) {
        this.wantFold = false;
        callbacks.onFoldChange?.(false);
      }
    }
    if (this.robotCapabilities.hasFold !== true) {
      if (isMatchingKeyCode(code, kb.legLow ?? NATIVE_KEY_BINDINGS.legLow)) {
        this.legStance = 'low';
        callbacks.onLegStanceChange?.('low');
        return true;
      }
      if (isMatchingKeyCode(code, kb.legMiddle ?? NATIVE_KEY_BINDINGS.legMiddle)) {
        this.legStance = 'middle';
        callbacks.onLegStanceChange?.('middle');
        return true;
      }
      if (isMatchingKeyCode(code, kb.legHigh ?? NATIVE_KEY_BINDINGS.legHigh)) {
        this.legStance = 'high';
        callbacks.onLegStanceChange?.('high');
        return true;
      }
    }
    return false;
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
    this.pendingJumpEdge = false;
    this.endRuneHold(callbacks);
  }
}

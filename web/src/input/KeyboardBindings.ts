import { NATIVE_KEY_BINDINGS, type NativeKeyBindingsConfig } from '@/contracts';
import type { InputAdapterCallbacks } from './InputTypes';

/** A binding to a left modifier accepts either side. An explicit right binding stays right-only. */
export function rightModifierFor(bindingCode: string): string | undefined {
  if (bindingCode === 'ControlLeft') return 'ControlRight';
  if (bindingCode === 'ShiftLeft') return 'ShiftRight';
  if (bindingCode === 'AltLeft') return 'AltRight';
  return undefined;
}

export function isMatchingKeyCode(eventCode: string, bindingCode: string | undefined): boolean {
  if (!bindingCode) return false;
  if (eventCode === bindingCode) return true;
  const alternate = rightModifierFor(bindingCode);
  return alternate !== undefined && eventCode === alternate;
}

export function resolveSpinCcwCode(kb: NativeKeyBindingsConfig): string {
  return kb.spinTopCcw || kb.spinTop || NATIVE_KEY_BINDINGS.spinTopCcw;
}

/**
 * Checks whether `code` matches any universal driving/camera/referee shortcut.
 * Vehicle-specific actions are matched dynamically by `RobotActionState.isBoundKeyCode`.
 */
export function isBoundKeyCode(code: string, kb: NativeKeyBindingsConfig): boolean {
  const universal = [
    kb.moveForward,
    kb.moveBackward,
    kb.moveLeft,
    kb.moveRight,
    resolveSpinCcwCode(kb),
    kb.spinTopCw ?? NATIVE_KEY_BINDINGS.spinTopCw,
    kb.superCap,
    kb.powerRuneInteract,
    kb.quickBuyAmmo,
    kb.quickBuyHp,
    kb.quickRespawn,
    kb.uprightRobot,
    kb.toggleCursor,
    kb.openSettings,
    kb.openVt13,
    kb.playerSettings ?? NATIVE_KEY_BINDINGS.playerSettings,
    kb.confirmAction ?? NATIVE_KEY_BINDINGS.confirmAction,
    kb.cancelAction ?? NATIVE_KEY_BINDINGS.cancelAction,
  ];
  return universal.some((binding) => isMatchingKeyCode(code, binding));
}

export function normalizeKeyBindings(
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

/** Dispatch robot-only shortcuts after checking driving bindings. */
export function dispatchPlayerShortcut(
  code: string,
  kb: NativeKeyBindingsConfig,
  callbacks: InputAdapterCallbacks,
  allowRobotUpright: boolean,
): boolean {
  if (isMatchingKeyCode(code, kb.quickBuyAmmo)) {
    (callbacks.onOpenSupply ?? (() => callbacks.onAction?.('buy-ammo')))();
  } else if (isMatchingKeyCode(code, kb.quickBuyHp)) {
    (callbacks.onOpenRemoteExchange ?? (() => callbacks.onAction?.('buy-hp')))();
  } else if (isMatchingKeyCode(code, kb.quickRespawn)) {
    (callbacks.onOpenBuyRespawn ?? (() => callbacks.onAction?.('buy-respawn')))();
  } else if (isMatchingKeyCode(code, kb.confirmAction ?? NATIVE_KEY_BINDINGS.confirmAction)) {
    callbacks.onConfirm?.();
  } else if (isMatchingKeyCode(code, kb.cancelAction ?? NATIVE_KEY_BINDINGS.cancelAction)) {
    callbacks.onCancel?.();
  } else if (isMatchingKeyCode(code, kb.uprightRobot)) {
    if (allowRobotUpright) callbacks.onAction?.('upright-robot');
  } else {
    return false;
  }
  return true;
}

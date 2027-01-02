import { NATIVE_KEY_BINDINGS, type NativeKeyBindingsConfig } from '@/contracts';
import { isMatchingKeyCode } from '@/input/KeyboardBindings';
import { isTextEntryTarget } from '@/ui/common/isTextEntryTarget';
import type { DerivedSupplyModalsState } from './supplyModalState';
import { remoteShortcut, type RemoteOrderKind } from './RemoteOrderCards';

const blockingPanels = [
  '[data-handheld-drawer]', '[data-handheld-map]', '[data-mobile-rotation]',
  '[data-keybind-capturing="true"]', '[data-settings-overlay]', '[data-identity-modal]',
  '[data-desktop-handoff-overlay]', '[data-player-settings-panel]',
  '[data-quick-graphics-popover]', '[data-quick-sim-popover]',
  '[data-official-aux-panel="map"]', '[data-settlement-overlay]',
  '[data-room-popover]', '[data-robot-context-menu]',
  '[data-round-editor-popup]', '[data-value-editor-popup]',
].join(',');

export function supplyShortcutBlocked(): boolean {
  return typeof document !== 'undefined' && document.querySelector(blockingPanels) !== null;
}

export function supplyBindings(keys: NativeKeyBindingsConfig) {
  return {
    ammo: keys.quickBuyAmmo,
    remote: keys.quickBuyHp,
    buyback: keys.quickRespawn,
    confirm: keys.confirmAction ?? NATIVE_KEY_BINDINGS.confirmAction,
    cancel: keys.cancelAction ?? NATIVE_KEY_BINDINGS.cancelAction,
  };
}

export function keyCaption(code: string): string {
  return code.replace(/^(Key|Digit)/, '');
}

type SupplyHotkey = 'close' | 'back' | 'confirm' | 'step' | 'buy-respawn' | 'confirm-respawn' | RemoteOrderKind;

export function supplyHotkey(
  event: KeyboardEvent,
  bindings: ReturnType<typeof supplyBindings>,
  state: DerivedSupplyModalsState,
  confirming: boolean,
): SupplyHotkey | undefined {
  const { code, ctrlKey, altKey, metaKey } = event;
  if (event.isComposing || event.defaultPrevented || altKey || metaKey) return;
  if (isTextEntryTarget(event.target)) return;
  if (ctrlKey) {
    if (state.supplyModal === 'hp' && !confirming) return remoteShortcut(code);
    return;
  }
  if (state.showRespawnModal) {
    if (isMatchingKeyCode(code, bindings.confirm)) return 'confirm-respawn';
    if (isMatchingKeyCode(code, bindings.buyback)) return 'buy-respawn';
    return;
  }
  if (state.supplyModal === 'none') return;
  const closeCode = state.supplyModal === 'hp' ? bindings.remote : state.isHero ? 'KeyI' : bindings.ammo;
  if (event.key === 'Escape' || code === 'Escape' || isMatchingKeyCode(code, closeCode)) return 'close';
  if (confirming) {
    if (isMatchingKeyCode(code, bindings.confirm) || code === 'Enter') return 'confirm';
    if (isMatchingKeyCode(code, bindings.cancel)) return 'back';
  } else if (state.supplyModal === 'ammo' && code === 'Enter') return 'step';
}

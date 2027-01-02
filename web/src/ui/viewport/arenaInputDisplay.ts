import type { MouseButtonState } from '@/input';

export interface ArenaInputDisplayStore {
  getMouseInput: () => MouseButtonState;
  getPointerCaptured: () => boolean;
  getRuneHoldProgress: () => number;
  setMouseInput: (next: MouseButtonState) => void;
  setPointerCaptured: (captured: boolean) => void;
  setRuneHoldProgress: (progress: number) => void;
  subscribeMouseInput: (listener: () => void) => () => void;
  subscribePointerCaptured: (listener: () => void) => () => void;
  subscribeRuneHoldProgress: (listener: () => void) => () => void;
}

const INITIAL_MOUSE: MouseButtonState = { left: false, middle: false, right: false };

/**
 * Isolated external pub/sub channel for high-frequency local input display state
 * (mouse buttons, pointer lock, F-key rune hold) so `ArenaViewport` root never
 * re-renders on clicks, keystrokes, or pointer-lock transitions.
 */
export function createArenaInputDisplayStore(): ArenaInputDisplayStore {
  let mouseInput: MouseButtonState = INITIAL_MOUSE;
  let pointerCaptured = false;
  let runeHoldProgress = 0;

  const mouseListeners = new Set<() => void>();
  const pointerListeners = new Set<() => void>();
  const runeListeners = new Set<() => void>();

  const emit = (listeners: Set<() => void>) => {
    for (const fn of listeners) fn();
  };

  return {
    getMouseInput: () => mouseInput,
    getPointerCaptured: () => pointerCaptured,
    getRuneHoldProgress: () => runeHoldProgress,
    setMouseInput: (next) => {
      if (
        mouseInput.left === next.left &&
        mouseInput.middle === next.middle &&
        mouseInput.right === next.right
      ) {
        return;
      }
      mouseInput = next;
      emit(mouseListeners);
    },
    setPointerCaptured: (next) => {
      if (pointerCaptured === next) return;
      pointerCaptured = next;
      emit(pointerListeners);
    },
    setRuneHoldProgress: (next) => {
      if (runeHoldProgress === next) return;
      runeHoldProgress = next;
      emit(runeListeners);
    },
    subscribeMouseInput: (listener) => {
      mouseListeners.add(listener);
      return () => mouseListeners.delete(listener);
    },
    subscribePointerCaptured: (listener) => {
      pointerListeners.add(listener);
      return () => pointerListeners.delete(listener);
    },
    subscribeRuneHoldProgress: (listener) => {
      runeListeners.add(listener);
      return () => runeListeners.delete(listener);
    },
  };
}

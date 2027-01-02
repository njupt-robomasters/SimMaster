import { useCallback, useEffect, useRef, useState } from 'react';
import { isMatchingKeyCode } from '@/input/KeyboardBindings';
import { POWER_RUNE_HOLD_TRIGGER_SECONDS } from '@/sim/referee/RuleSet2027';
import { useAppStore } from '@/store';
import { keyCaption, supplyShortcutBlocked } from './supplyHotkeys';

type HoldSource = 'keyboard' | 'pointer';

/** The viewport handles keyboard timing. An independently mounted HUD can still receive F. */
export function useRuneHold(
  available: boolean,
  robotId: number | undefined,
  externalProgress: number | undefined,
  onTrigger: (() => void) | undefined,
  allowInHandheldDrawer = false,
) {
  const binding = useAppStore((st) => st.keyBindings.powerRuneInteract);
  const trigger = useRef(onTrigger);
  trigger.current = onTrigger;
  const frame = useRef<number | null>(null);
  const holding = useRef<HoldSource | null>(null);
  const [progress, setProgress] = useState(0);
  const stop = useCallback(() => {
    if (frame.current !== null) window.cancelAnimationFrame(frame.current);
    frame.current = null;
    holding.current = null;
    setProgress(0);
  }, []);

  const begin = useCallback((source: HoldSource) => {
    const blocked = !(allowInHandheldDrawer && source === 'pointer') && supplyShortcutBlocked();
    if (!available || holding.current || blocked) return;
    holding.current = source;
    const start = performance.now();
    const tick = () => {
      if (!(allowInHandheldDrawer && source === 'pointer') && supplyShortcutBlocked()) {
        stop();
        return;
      }
      const fraction = Math.min(1, (performance.now() - start) / (1000 * POWER_RUNE_HOLD_TRIGGER_SECONDS));
      setProgress(fraction);
      if (fraction < 1) {
        frame.current = window.requestAnimationFrame(tick);
      } else {
        frame.current = null;
        trigger.current?.();
      }
    };
    frame.current = window.requestAnimationFrame(tick);
  }, [allowInHandheldDrawer, available, stop]);

  const keyboardExternal = externalProgress !== undefined;
  useEffect(() => {
    if (!available) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (keyboardExternal || e.repeat || e.isComposing || e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey ||
          !isMatchingKeyCode(e.code, binding)) return;
      const target = e.target as HTMLElement | null;
      if (target?.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target?.tagName ?? '')) return;
      if (document.querySelector('[role="dialog"], [aria-modal="true"]')) return;
      begin('keyboard');
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (holding.current === 'keyboard' && isMatchingKeyCode(e.code, binding)) stop();
    };
    window.addEventListener('blur', stop);
    document.addEventListener('visibilitychange', stop);
    if (!keyboardExternal) {
      window.addEventListener('keydown', onKeyDown);
      window.addEventListener('keyup', onKeyUp);
    }
    return () => {
      window.removeEventListener('blur', stop);
      document.removeEventListener('visibilitychange', stop);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      stop();
    };
  }, [available, begin, binding, keyboardExternal, robotId, stop]);

  return {
    key: keyCaption(binding),
    progress: Math.min(1, Math.max(progress, externalProgress ?? 0)),
    startPointerHold: () => { if (!externalProgress) begin('pointer'); },
    stopPointerHold: () => { if (holding.current === 'pointer') stop(); },
  };
}

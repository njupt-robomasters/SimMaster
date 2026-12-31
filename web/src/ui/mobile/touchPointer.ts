import { useLayoutEffect, type PointerEvent as ReactPointerEvent } from 'react';

export function capturePointer({ currentTarget, pointerId }: ReactPointerEvent): void {
  try {
    currentTarget.setPointerCapture?.(pointerId);
  } catch {
    // Synthetic events may not have a live pointer to capture.
  }
}

export function releasePointer({ currentTarget, pointerId }: Pick<ReactPointerEvent, 'currentTarget' | 'pointerId'>): void {
  try {
    if (currentTarget.hasPointerCapture?.(pointerId)) {
      currentTarget.releasePointerCapture?.(pointerId);
    }
  } catch {
    // The browser can release capture before the cancellation event arrives.
  }
}

export type PointerEnd = Pick<PointerEvent, 'pointerId' | 'type'>;

/** Release outside the element if capture was unavailable. No event means all active pointers were interrupted. */
export function useTouchTermination(finish: (event?: PointerEnd) => void) {
  useLayoutEffect(() => {
    const interrupt = () => finish();
    const visibility = () => { if (document.hidden) interrupt(); };
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    window.addEventListener('blur', interrupt);
    window.addEventListener('resize', interrupt);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      window.removeEventListener('blur', interrupt);
      window.removeEventListener('resize', interrupt);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [finish]);
}

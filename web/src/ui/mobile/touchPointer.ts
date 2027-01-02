import { useLayoutEffect, type PointerEvent as ReactPointerEvent } from 'react';

/** Small vertical-only resize threshold (mobile browser address-bar show/hide). */
const ADDRESS_BAR_RESIZE_MAX_PX = 120;

export function capturePointer({ currentTarget, pointerId }: ReactPointerEvent): void {
  try {
    currentTarget.setPointerCapture?.(pointerId);
  } catch { /* intentionally ignored: synthetic events may not have a live pointer to capture */ }
}

export function releasePointer({ currentTarget, pointerId }: Pick<ReactPointerEvent, 'currentTarget' | 'pointerId'>): void {
  try {
    if (currentTarget.hasPointerCapture?.(pointerId)) {
      currentTarget.releasePointerCapture?.(pointerId);
    }
  } catch { /* intentionally ignored: the browser can release capture before the cancellation event arrives */ }
}

export type PointerEnd = Pick<PointerEvent, 'pointerId' | 'type'>;

/** Release outside the element if capture was unavailable. No event means all active pointers were interrupted. */
export function useTouchTermination(finish: (event?: PointerEnd) => void) {
  useLayoutEffect(() => {
    const interrupt = () => finish();
    const visibility = () => { if (document.hidden) interrupt(); };
    const prev = { width: window.innerWidth, height: window.innerHeight };
    const onResize = () => {
      const width = window.innerWidth;
      const height = window.innerHeight;
      const dw = Math.abs(width - prev.width);
      const dh = Math.abs(height - prev.height);
      const orientationChanged = (width > height) !== (prev.width > prev.height);
      prev.width = width;
      prev.height = height;
      // Mobile browser address-bar show/hide changes only height by a small delta; keep live touch intact.
      if (dw === 0 && dh > 0 && dh <= ADDRESS_BAR_RESIZE_MAX_PX && !orientationChanged) return;
      interrupt();
    };
    window.addEventListener('pointerup', finish);
    window.addEventListener('pointercancel', finish);
    window.addEventListener('blur', interrupt);
    window.addEventListener('resize', onResize);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      window.removeEventListener('pointerup', finish);
      window.removeEventListener('pointercancel', finish);
      window.removeEventListener('blur', interrupt);
      window.removeEventListener('resize', onResize);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [finish]);
}

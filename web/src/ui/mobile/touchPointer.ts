import type { PointerEvent } from 'react';

export function capturePointer({ currentTarget, pointerId }: PointerEvent): void {
  try {
    currentTarget.setPointerCapture?.(pointerId);
  } catch {
    // Synthetic events may not have a live pointer to capture.
  }
}

export function releasePointer({ currentTarget, pointerId }: PointerEvent): void {
  try {
    if (currentTarget.hasPointerCapture?.(pointerId)) {
      currentTarget.releasePointerCapture?.(pointerId);
    }
  } catch {
    // The browser can release capture before the cancellation event arrives.
  }
}

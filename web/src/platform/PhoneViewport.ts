const coarsePointer = '(pointer: coarse)';
const phoneShortEdge = 540;
const subscribers = new Set<() => void>();
let pointer: MediaQueryList | undefined;
let landscapeRequested = false;

export interface LogicalViewportElement {
  clientWidth?: number;
  clientHeight?: number;
  getBoundingClientRect?: () => { width: number; height: number };
}

export function isLandscapeFallback(): boolean {
  return typeof window !== 'undefined' && landscapeRequested && window.innerHeight > window.innerWidth;
}

/** Convert screen coordinates to the clockwise-rotated arena's CSS coordinates. */
export function landscapePoint(clientX: number, clientY: number) {
  return isLandscapeFallback() ? { x: clientY, y: window.innerWidth - clientX } : { x: clientX, y: clientY };
}

export function landscapeRect(rect: DOMRect): DOMRect {
  return isLandscapeFallback()
    ? new DOMRect(rect.top, window.innerWidth - rect.right, rect.height, rect.width)
    : rect;
}

/** Measure untransformed CSS layout dimensions, matching ResizeObserver.contentRect under 90° fallback rotation. */
export function measureLogicalViewportSize(
  el: LogicalViewportElement | null | undefined,
): { width: number; height: number } | null {
  if (!el) return null;
  const clientW = el.clientWidth ?? 0;
  const clientH = el.clientHeight ?? 0;
  if (clientW > 0 && clientH > 0) {
    return { width: Math.max(1, Math.round(clientW)), height: Math.max(1, Math.round(clientH)) };
  }
  const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
  if (rect && rect.width > 0 && rect.height > 0) {
    const rotated = isLandscapeFallback();
    const width = rotated ? rect.height : rect.width;
    const height = rotated ? rect.width : rect.height;
    return { width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)) };
  }
  return null;
}

/** Keep the phone layout during a fullscreen transition, even if emulation changes the short edge. */
export function phoneViewport() {
  if (typeof window === 'undefined') return null;
  if (landscapeRequested) return 'landscape';
  const { innerWidth: width, innerHeight: height } = window;
  const edge = Math.min(width, height);
  if (edge <= 0 || edge > phoneShortEdge || !(pointer ?? window.matchMedia?.(coarsePointer))?.matches) return null;
  return height > width ? 'portrait' : 'landscape';
}

function notify() {
  if (typeof document !== 'undefined') {
    document.documentElement.toggleAttribute('data-landscape-fallback', isLandscapeFallback());
  }
  subscribers.forEach(change => change());
}

export function requestPhoneLandscape(requested: boolean) {
  if (landscapeRequested === requested) return;
  landscapeRequested = requested;
  notify();
}

export function subscribePhoneViewport(change: () => void) {
  if (!subscribers.size && typeof window !== 'undefined') {
    pointer = window.matchMedia?.(coarsePointer);
    window.addEventListener('resize', notify);
    window.addEventListener('orientationchange', notify);
    if (typeof document !== 'undefined') {
      document.addEventListener('fullscreenchange', notify);
    }
    pointer?.addEventListener?.('change', notify);
  }
  subscribers.add(change);
  return () => {
    subscribers.delete(change);
    if (subscribers.size || typeof window === 'undefined') return;
    window.removeEventListener('resize', notify);
    window.removeEventListener('orientationchange', notify);
    if (typeof document !== 'undefined') {
      document.removeEventListener('fullscreenchange', notify);
    }
    pointer?.removeEventListener?.('change', notify);
    pointer = undefined;
  };
}

export function isMobileArena(): boolean {
  return phoneViewport() !== null;
}

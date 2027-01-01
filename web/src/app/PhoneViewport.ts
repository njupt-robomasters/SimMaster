const coarsePointer = '(pointer: coarse)';
const phoneShortEdge = 540;
const subscribers = new Set<() => void>();
let pointer: MediaQueryList | undefined;
let landscapeRequested = false;

export function isLandscapeFallback(): boolean {
  return landscapeRequested && window.innerHeight > window.innerWidth;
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
  document.documentElement.toggleAttribute('data-landscape-fallback', isLandscapeFallback());
  subscribers.forEach(change => change());
}

export function requestPhoneLandscape(requested: boolean) {
  if (landscapeRequested === requested) return;
  landscapeRequested = requested;
  notify();
}

export function subscribePhoneViewport(change: () => void) {
  if (!subscribers.size) {
    pointer = window.matchMedia?.(coarsePointer);
    window.addEventListener('resize', notify);
    pointer?.addEventListener?.('change', notify);
  }
  subscribers.add(change);
  return () => {
    subscribers.delete(change);
    if (subscribers.size) return;
    window.removeEventListener('resize', notify);
    pointer?.removeEventListener?.('change', notify);
    pointer = undefined;
  };
}

export function isMobileArena(): boolean {
  return phoneViewport() !== null;
}

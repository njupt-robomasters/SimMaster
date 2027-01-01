const coarsePointer = '(pointer: coarse)';
const phoneShortEdge = 540;
const subscribers = new Set<() => void>();
let pointer: MediaQueryList | undefined;

/** CSS viewport, independent of DPR and user-agent. Keep a rotated phone in the same session. */
export function phoneViewport() {
  if (typeof window === 'undefined') return null;
  const { innerWidth: width, innerHeight: height } = window;
  const edge = Math.min(width, height);
  if (edge <= 0 || edge > phoneShortEdge || !(pointer ?? window.matchMedia?.(coarsePointer))?.matches) return null;
  return height > width ? 'portrait' : 'landscape';
}

const notify = () => subscribers.forEach(change => change());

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

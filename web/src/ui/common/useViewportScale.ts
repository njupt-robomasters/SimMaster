import { useSyncExternalStore } from 'react';

interface ViewportSnapshot {
  width: number;
  height: number;
}

const DEFAULT_SNAPSHOT: ViewportSnapshot = { width: 1920, height: 1080 };
let currentSnapshot: ViewportSnapshot = readViewportSnapshot();
const listeners = new Set<() => void>();
let windowBound = false;

function readViewportSnapshot(): ViewportSnapshot {
  if (typeof window === 'undefined' || window.innerWidth <= 0 || window.innerHeight <= 0) {
    return DEFAULT_SNAPSHOT;
  }
  return { width: window.innerWidth, height: window.innerHeight };
}

function handleWindowResize(): void {
  const next = readViewportSnapshot();
  if (next.width === currentSnapshot.width && next.height === currentSnapshot.height) return;
  currentSnapshot = next;
  for (const listener of listeners) listener();
}

function subscribeViewport(listener: () => void): () => void {
  listeners.add(listener);
  if (typeof window !== 'undefined' && !windowBound) {
    windowBound = true;
    currentSnapshot = readViewportSnapshot();
    window.addEventListener('resize', handleWindowResize, { passive: true });
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && windowBound && typeof window !== 'undefined') {
      windowBound = false;
      window.removeEventListener('resize', handleWindowResize);
    }
  };
}

function getViewportSnapshot(): ViewportSnapshot {
  if (typeof window !== 'undefined') {
    const w = window.innerWidth;
    const h = window.innerHeight;
    if (w > 0 && h > 0 && (w !== currentSnapshot.width || h !== currentSnapshot.height)) {
      currentSnapshot = { width: w, height: h };
    }
  }
  return currentSnapshot;
}

function getServerSnapshot(): ViewportSnapshot {
  return DEFAULT_SNAPSHOT;
}

export function computeViewportHudScale(
  width: number,
  height: number,
  referenceWidth = 1920,
  referenceHeight = 1080,
  minScale = 0.5,
  maxScale = 2.0,
): number {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return 1;
  }
  const raw = Math.min(width / referenceWidth, height / referenceHeight);
  return Math.max(minScale, Math.min(maxScale, raw));
}

/**
 * Shared singleton viewport HUD scale hook backed by one `window.resize` listener
 * across the entire application via `useSyncExternalStore`.
 */
export function useViewportHudScale(
  referenceWidth = 1920,
  referenceHeight = 1080,
  minScale = 0.5,
  maxScale = 2.0,
): number {
  const viewport = useSyncExternalStore(subscribeViewport, getViewportSnapshot, getServerSnapshot);
  return computeViewportHudScale(
    viewport.width,
    viewport.height,
    referenceWidth,
    referenceHeight,
    minScale,
    maxScale,
  );
}

export function useHudScale(): number {
  return useViewportHudScale(1920, 1080, 0.5, 2.0);
}

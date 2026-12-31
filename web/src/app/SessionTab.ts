import type { SessionNavigationType } from '@/contracts/SessionPersistenceTypes';
import type { UnifiedMultiplayerManager } from '@/net/UnifiedMultiplayerManager';

export const SESSION_STORAGE_KEY = 'SIMMASTER_SESSION_V2';
export const RESUME_STORAGE_KEY = 'SIMMASTER_RESUME_V1';

/**
 * Detects the current browser navigation type using the Navigation Timing Level 2 API.
 * Returns `'unknown'` when unavailable (e.g. SSR or headless jsdom tests).
 */
export function detectNavigationType(): SessionNavigationType {
  if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') {
    return 'unknown';
  }
  try {
    const entries = performance.getEntriesByType('navigation');
    if (entries && entries.length > 0) {
      const navType = (entries[0] as PerformanceNavigationTiming).type;
      if (
        navType === 'navigate' ||
        navType === 'reload' ||
        navType === 'back_forward' ||
        navType === 'prerender'
      ) {
        return navType;
      }
    }
  } catch {
    // Ignore unsupported performance entry types
  }
  return 'unknown';
}

/** Distinguish same-tab reload from a cloned sessionStorage snapshot in a new tab. */
export function isReloadNavigation(navigationType?: SessionNavigationType): boolean {
  const resolved = navigationType ?? detectNavigationType();
  return resolved === 'reload';
}

let active = true;

export function ownsResumeSession(): boolean {
  return active;
}

/** Each tab may resume its own explicit join. A copied or reopened tab starts at the menu. */
export function claimSessionTab(): void {
  active = true;
  const clearTab = () => {
    try { window.sessionStorage.removeItem(SESSION_STORAGE_KEY); }
    catch { /* Storage denied. Reload will start at the menu. */ }
  };
  if (!isReloadNavigation()) clearTab();
  window.addEventListener('pagehide', () => { active = false; }, { once: true });
  window.addEventListener('pageshow', (event) => {
    if (!event.persisted) return;
    // History navigation restores a stale transport. Clear before reloading it.
    clearTab();
    window.location.reload();
  });
}

type ExitSource = Pick<UnifiedMultiplayerManager, 'getSnapshot' | 'getSelfPeerId' | 'subscribe' | 'dispose'>;

/** Web browsers own the native prompt. No async resignation is inferred from pagehide. */
export function bindRoomUnloadGuard(source: ExitSource, lifetime: AbortSignal, prompt = true): void {
  if (typeof window === 'undefined' || lifetime.aborted) return;
  let attached = false;
  const warn = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    event.returnValue = true;
  };
  const update = (room: ReturnType<ExitSource['getSnapshot']>) => {
    const self = room.roomCode && room.members.find(m => m.uid === source.getSelfPeerId());
    const costly = prompt && !!(self && self.isVerifiedIdentity && (self.uid === room.hostUid ||
      self.isAdmin || (self.role === 0 && self.robotId > 0)));
    if (costly === attached) return;
    attached = costly;
    if (costly) window.addEventListener('beforeunload', warn);
    else window.removeEventListener('beforeunload', warn);
  };
  const unsubscribe = source.subscribe(update);
  const stop = () => {
    unsubscribe();
    window.removeEventListener('beforeunload', warn);
    window.removeEventListener('pagehide', close);
    lifetime.removeEventListener('abort', stop);
  };
  const close = () => {
    stop();
    // Close the links synchronously without sending a voluntary seat release on refresh.
    void source.dispose();
  };
  update(source.getSnapshot());
  lifetime.addEventListener('abort', stop, { once: true });
  window.addEventListener('pagehide', close, { once: true });
}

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

const LEASE_KEY = 'simmaster.resume.writer';
let primary = true;

export function ownsResumeSession(): boolean {
  return primary;
}

/** Acquire before importing the store. Even a duplicated tab can contain a full copy of sessionStorage. */
export async function claimSessionTab(): Promise<void> {
  primary = false;
  const clearTab = () => {
    try { window.sessionStorage.removeItem(SESSION_STORAGE_KEY); }
    catch { /* Storage denied. Reload will start at the menu. */ }
  };
  if (!isReloadNavigation()) clearTab();
  window.addEventListener('pageshow', (event) => {
    // A BFCache restore has stale transports and no lock. Its clean reload must
    // never convert an ordinary back/forward navigation into an automatic rejoin.
    if (event.persisted) {
      clearTab();
      window.location.reload();
    }
  });
  if (navigator.locks) {
    try {
      await new Promise<void>((ready, reject) => {
        void navigator.locks.request(LEASE_KEY, { ifAvailable: true }, (lock) => {
          primary = Boolean(lock);
          if (!primary) clearTab();
          ready();
          if (!lock) return;
          return new Promise<void>((release) => {
            window.addEventListener('pagehide', () => {
              primary = false;
              release();
            }, { once: true });
          });
        }).catch(reject);
      });
      return;
    } catch {
      // Some embedded browsers expose the API but deny the lock request.
    }
  }

  // Insecure LAN origins do not expose Web Locks. Keep one expiring lease per origin.
  const owner = crypto.getRandomValues(new Uint32Array(4)).join('-');
  try {
    const current = localStorage.getItem(LEASE_KEY);
    if (current && Number(current.split(':')[1]) > Date.now()) return clearTab();
    const renew = () => localStorage.setItem(LEASE_KEY, owner + ':' + (Date.now() + 75_000));
    const held = () => localStorage.getItem(LEASE_KEY)?.startsWith(owner + ':');
    renew();
    // Concurrent opens may both have read the empty lease before the first write.
    await new Promise((resolve) => setTimeout(resolve, 40));
    if (!held()) return clearTab();
    primary = true;
    const timer = window.setInterval(() => {
      if (held()) renew();
      else stop();
    }, 15_000);
    const changed = (event: StorageEvent) => {
      if (event.key === LEASE_KEY && !held()) stop();
    };
    function stop() {
      primary = false;
      window.clearInterval(timer);
      window.removeEventListener('storage', changed);
      if (held()) localStorage.removeItem(LEASE_KEY);
    }
    window.addEventListener('storage', changed);
    window.addEventListener('pagehide', stop, { once: true });
  } catch {
    clearTab();
  }
}

type ExitSource = Pick<UnifiedMultiplayerManager, 'getSnapshot' | 'getSelfPeerId' | 'subscribe'>;

/** Web browsers own the native prompt. No async resignation is inferred from pagehide. */
export function bindRoomUnloadGuard(source: ExitSource, lifetime: AbortSignal): void {
  if (typeof window === 'undefined' || lifetime.aborted) return;
  let attached = false;
  const warn = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    event.returnValue = true;
  };
  const update = (room: ReturnType<ExitSource['getSnapshot']>) => {
    const self = room.roomId && room.members.find(m => m.peerId === source.getSelfPeerId());
    const costly = !!(self && self.isVerifiedIdentity && (self.isOwner || self.isActingHost ||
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
    window.removeEventListener('pagehide', stop);
    lifetime.removeEventListener('abort', stop);
  };
  update(source.getSnapshot());
  lifetime.addEventListener('abort', stop, { once: true });
  window.addEventListener('pagehide', stop, { once: true });
}

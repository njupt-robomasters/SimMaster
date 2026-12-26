const LEASE_KEY = 'simmaster.resume.writer';
let primary = true;

export function ownsResumeSession(): boolean {
  return primary;
}

/** Acquire before importing the store. Even a duplicated tab can contain a full copy of sessionStorage. */
export async function claimSessionTab(): Promise<void> {
  primary = false;
  window.addEventListener('pageshow', (event) => {
    // The transports and lock were released on pagehide, including in the back/forward cache.
    if (event.persisted) window.location.reload();
  });
  if (navigator.locks) {
    try {
      await new Promise<void>((ready, reject) => {
        void navigator.locks.request(LEASE_KEY, { ifAvailable: true }, (lock) => {
          primary = Boolean(lock);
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
    if (current && Number(current.split(':')[1]) > Date.now()) return;
    const renew = () => localStorage.setItem(LEASE_KEY, owner + ':' + (Date.now() + 75_000));
    const held = () => localStorage.getItem(LEASE_KEY)?.startsWith(owner + ':');
    renew();
    // Concurrent opens may both have read the empty lease before the first write.
    await new Promise((resolve) => setTimeout(resolve, 40));
    if (!held()) return;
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
    // A storage-restricted tab can still use its tab-local slot.
  }
}

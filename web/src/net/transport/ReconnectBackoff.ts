/**
 * Shared self-healing reconnection primitives:
 * - Bounded exponential backoff with jitter
 * - Leak-free bounded timeout racing
 * - Browser `online` / `offline` event monitoring with strict teardown cleanup
 */

export interface BackoffOptions {
  baseDelayMs?: number;
  maxDelayMs?: number;
  factor?: number;
  jitterRatio?: number;
  randomFn?: () => number;
}

export function computeBackoffDelayMs(attempt: number, options: BackoffOptions = {}): number {
  const base = Math.max(50, options.baseDelayMs ?? 1000);
  const max = Math.max(base, options.maxDelayMs ?? 15_000);
  const factor = Math.max(1.1, options.factor ?? 2);
  const jitterRatio = Math.min(0.5, Math.max(0, options.jitterRatio ?? 0.2));
  const rand = options.randomFn ?? Math.random;

  const safeAttempt = Math.max(0, Math.floor(attempt));
  const raw = Math.min(max, base * Math.pow(factor, safeAttempt));
  if (jitterRatio === 0) return Math.round(raw);
  const spread = raw * jitterRatio;
  const jitter = (rand() * 2 - 1) * spread;
  return Math.max(50, Math.min(max, Math.round(raw + jitter)));
}

export class ExponentialBackoffScheduler {
  private readonly options: BackoffOptions;
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: BackoffOptions = {}) {
    this.options = options;
  }

  getAttemptCount(): number {
    return this.attempt;
  }

  isScheduled(): boolean {
    return this.timer !== null;
  }

  schedule(task: () => void, overrideDelayMs?: number): number {
    this.cancel();
    const delayMs =
      typeof overrideDelayMs === 'number' && Number.isFinite(overrideDelayMs)
        ? Math.max(0, Math.round(overrideDelayMs))
        : computeBackoffDelayMs(this.attempt, this.options);
    this.attempt += 1;
    this.timer = setTimeout(() => {
      this.timer = null;
      task();
    }, delayMs);
    return delayMs;
  }

  reset(): void {
    this.attempt = 0;
    this.cancel();
  }

  cancel(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

/**
 * Races `promise` against a bounded timeout, ALWAYS clearing the timer when settled
 * so tests and short-lived sessions never leak open timer handles.
 */
export async function withBoundedTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  fallbackValue: T,
): Promise<T> {
  const safeTimeout = Math.max(10, Math.floor(timeoutMs));
  return new Promise<T>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(fallbackValue);
      }
    }, safeTimeout);

    void promise
      .then((value) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(value);
        }
      })
      .catch(() => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(fallbackValue);
        }
      });
  });
}

export interface OnlineNetworkWatcherCallbacks {
  onOnline?: () => void;
  onOffline?: () => void;
}

/**
 * Subscribes safely to `window` `'online'` and `'offline'` events when running in a browser,
 * with guaranteed listener cleanup on `dispose()`.
 */
export class OnlineNetworkWatcher {
  private onlineHandler: (() => void) | null = null;
  private offlineHandler: (() => void) | null = null;
  private disposed = false;

  constructor(callbacks: OnlineNetworkWatcherCallbacks) {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
      return;
    }
    if (callbacks.onOnline) {
      this.onlineHandler = () => {
        if (!this.disposed) callbacks.onOnline?.();
      };
      window.addEventListener('online', this.onlineHandler);
    }
    if (callbacks.onOffline) {
      this.offlineHandler = () => {
        if (!this.disposed) callbacks.onOffline?.();
      };
      window.addEventListener('offline', this.offlineHandler);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      if (this.onlineHandler) window.removeEventListener('online', this.onlineHandler);
      if (this.offlineHandler) window.removeEventListener('offline', this.offlineHandler);
    }
    this.onlineHandler = null;
    this.offlineHandler = null;
  }
}

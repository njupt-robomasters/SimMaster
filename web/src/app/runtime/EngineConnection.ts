import type { LocalEngineClient } from '@/net';
import type { ExtendedDesktopBridge } from './EngineContext';
import type { EngineContext } from './EngineContext';

const ELECTRON_BOOT_RETRY_DELAYS_MS = [250, 500, 1000, 1500, 2000, 2500] as const;
const ELECTRON_SLOW_POLL_DELAY_MS = 2000;
const ELECTRON_SLOW_POLL_MAX_ATTEMPTS = 30;
const ELECTRON_READY_CONNECT_TIMEOUT_MS = 2000;
const ELECTRON_BOOT_FAST_PROBE_TIMEOUT_MS = 600;

export class EngineConnection {
  constructor(
    private readonly context: EngineContext,
  ) {}

  activeEnsureCancels = new Set<() => void>();
  retryTimer: ReturnType<typeof setTimeout> | null = null;
  knownReadyEnginePort: number | null = null;
  pendingReadyEndpointPort: number | null = null;
  pendingReadyDrainScheduled = false;
  reconnectAfterDisconnectScheduled = false;
  electronProbeCompletedOnce = false;

  probeSilently(): void {
    // Pure Web and Desktop App run completely independently; never silently auto-connect
    // to a running localhost Desktop engine on Web page boot (connect only during explicit handoff).
    if (!this.context.shell.isElectron()) {
      return;
    }
    void this.probeElectronEngineWithBackoff(0);
  }

  isEngineConnectedOrConnecting(): boolean {
    if (this.context.localEngine.isConnected()) return true;
    if (typeof (this.context.localEngine as { isConnecting?: () => boolean }).isConnecting === 'function') {
      if ((this.context.localEngine as { isConnecting: () => boolean }).isConnecting()) return true;
    }
    const status =
      typeof this.context.localEngine.getSnapshot === 'function'
        ? this.context.localEngine.getSnapshot()?.status
        : undefined;
    return status === 'handshaking' || status === 'probing';
  }

  schedulePendingReadyEndpointDrain(): void {
    if (this.pendingReadyDrainScheduled || this.context.disposed) return;
    this.pendingReadyDrainScheduled = true;
    // Wait two microtasks so LocalEngineClient's .finally() clears activeProbePromise/activeConnectPromise.
    void Promise.resolve()
      .then(() => Promise.resolve())
      .then(() => {
        this.pendingReadyDrainScheduled = false;
        if (this.context.disposed || this.context.localEngine.isConnected()) {
          this.pendingReadyEndpointPort = null;
          return;
        }
        if (this.isEngineConnectedOrConnecting()) return;
        const nextPort = this.pendingReadyEndpointPort;
        if (nextPort === null) return;
        this.pendingReadyEndpointPort = null;
        void this.connectToReadyEnginePort(nextPort);
      });
  }

  scheduleElectronReconnectAfterDisconnect(): void {
    if (this.reconnectAfterDisconnectScheduled || this.context.disposed || !this.context.shell.isElectron()) return;
    this.reconnectAfterDisconnectScheduled = true;
    void Promise.resolve()
      .then(() => Promise.resolve())
      .then(async () => {
        this.reconnectAfterDisconnectScheduled = false;
        if (this.context.disposed || this.isEngineConnectedOrConnecting()) return;
        const rawBridge = this.context.shell.getBridge() as ExtendedDesktopBridge | undefined;
        let ep: { port?: number; ready?: boolean; running?: boolean } | null | undefined = null;
        try {
          ep = await rawBridge?.getEngineEndpoint?.();
        } catch {
          ep = null;
        }
        if (this.context.disposed || this.isEngineConnectedOrConnecting()) return;
        if (ep && ep.running === false) return;
        void this.probeElectronEngineWithBackoff(0);
      });
  }

  async connectToReadyEnginePort(port: number): Promise<boolean> {
    if (this.context.disposed) return false;
    if (this.context.localEngine.isConnected()) return true;
    if (this.isEngineConnectedOrConnecting()) {
      this.pendingReadyEndpointPort = port;
      return false;
    }

    this.clearRetryTimer();
    try {
      await this.context.localEngine.connectToPort(port, ELECTRON_READY_CONNECT_TIMEOUT_MS);
      return true;
    } catch {
      if (this.context.disposed || this.context.localEngine.isConnected()) {
        return this.context.localEngine.isConnected();
      }
      if (this.pendingReadyEndpointPort !== null) {
        this.schedulePendingReadyEndpointDrain();
        return false;
      }
      this.scheduleNextElectronRetry(0, true);
      return false;
    }
  }

  private scheduleNextElectronRetry(attempt: number, engineRunningOrUnknown: boolean): void {
    if (this.context.disposed || this.context.localEngine.isConnected()) return;
    let delayMs: number | null = null;
    if (attempt < ELECTRON_BOOT_RETRY_DELAYS_MS.length) {
      delayMs = ELECTRON_BOOT_RETRY_DELAYS_MS[attempt];
    } else if (
      engineRunningOrUnknown &&
      attempt < ELECTRON_BOOT_RETRY_DELAYS_MS.length + ELECTRON_SLOW_POLL_MAX_ATTEMPTS
    ) {
      delayMs = ELECTRON_SLOW_POLL_DELAY_MS;
    }
    if (delayMs === null) return;
    this.clearRetryTimer();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.probeElectronEngineWithBackoff(attempt + 1);
    }, delayMs);
  }

  async probeElectronEngineWithBackoff(attempt: number): Promise<void> {
    if (this.context.disposed || this.isEngineConnectedOrConnecting()) return;

    const rawBridge = this.context.shell.getBridge() as ExtendedDesktopBridge | undefined;
    let ep: { port?: number; ready?: boolean; running?: boolean } | null | undefined = null;
    try {
      ep = await rawBridge?.getEngineEndpoint?.();
    } catch {
      ep = null;
    }
    if (this.context.disposed || this.isEngineConnectedOrConnecting()) return;

    if (ep?.ready && typeof ep.port === 'number' && ep.port > 0) {
      this.knownReadyEnginePort = ep.port;
    }

    // 1. Always try a known-ready port directly first (no multi-port scan delay).
    const readyPort =
      this.pendingReadyEndpointPort ??
      (ep?.ready && typeof ep.port === 'number' && ep.port > 0 ? ep.port : null) ??
      this.knownReadyEnginePort;

    if (readyPort !== null) {
      if (this.pendingReadyEndpointPort === readyPort) {
        this.pendingReadyEndpointPort = null;
      }
      try {
        await this.context.localEngine.connectToPort(readyPort, ELECTRON_READY_CONNECT_TIMEOUT_MS);
        return;
      } catch {
        if (this.context.disposed || this.context.localEngine.isConnected()) return;
        if (this.pendingReadyEndpointPort !== null) {
          this.schedulePendingReadyEndpointDrain();
          return;
        }
        if (!ep?.ready && this.knownReadyEnginePort === readyPort) {
          this.knownReadyEnginePort = null;
        }
      }
    }

    if (this.context.disposed || this.isEngineConnectedOrConnecting()) return;

    const engineRunningOrUnknown = ep ? Boolean(ep.running) : true;
    const isPeriodicFallbackScan =
      attempt >= ELECTRON_BOOT_RETRY_DELAYS_MS.length &&
      (attempt - ELECTRON_BOOT_RETRY_DELAYS_MS.length) % 5 === 0;

    // 2. While the embedded engine is running and still cold-booting, run a fast single-port check
    //    (600ms) instead of scanning all 5 closed ports and starving onEngineEndpoint notifications.
    if (ep && ep.running && !ep.ready && !isPeriodicFallbackScan) {
      if (typeof ep.port === 'number' && ep.port > 0) {
        try {
          await this.context.localEngine.connectToPort(ep.port, ELECTRON_BOOT_FAST_PROBE_TIMEOUT_MS);
          return;
        } catch {
          // Expected while cold-booting; wait for onEngineEndpoint or next retry.
        }
      }
      if (this.context.disposed || this.context.localEngine.isConnected()) return;
      if (this.pendingReadyEndpointPort !== null) {
        this.schedulePendingReadyEndpointDrain();
        return;
      }
      this.scheduleNextElectronRetry(attempt, true);
      return;
    }

    // 3. Fallback port-range scan (when endpoint IPC is unavailable, engine isn't marked running, or periodic late check).
    const probeMode =
      attempt === 0 && !this.electronProbeCompletedOnce ? 'auto-silent' : 'manual-full';
    this.electronProbeCompletedOnce = true;
    const welcome = await this.context.localEngine
      .probeAndConnect({ mode: probeMode })
      .catch(() => null);
    if (welcome || this.context.disposed || this.context.localEngine.isConnected()) return;

    if (this.pendingReadyEndpointPort !== null) {
      this.schedulePendingReadyEndpointDrain();
      return;
    }

    if (this.isEngineConnectedOrConnecting()) return;
    this.scheduleNextElectronRetry(attempt, engineRunningOrUnknown);
  }
  /**
   * Attempts an on-demand connection to the embedded Electron `SimMaster.Engine` within `timeoutMs`,
   * cooperating with any in-flight boot probe or incoming `onEngineEndpoint` ready event.
   */

  async ensureElectronEngineConnected(timeoutMs = 8000): Promise<boolean> {
    if (this.context.disposed || !this.context.shell.isElectron()) return false;
    if (this.context.localEngine.isConnected()) return true;

    const effectiveTimeoutMs = Math.max(250, timeoutMs);
    const deadlineMs = Date.now() + effectiveTimeoutMs;

    return new Promise<boolean>((resolve) => {
      let settled = false;
      let pollTimer: ReturnType<typeof setTimeout> | null = null;
      let unsubClient: (() => void) | null = null;
      let triedDirectNonReadyPort = false;

      const finish = (connected: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(overallTimer);
        if (pollTimer !== null) {
          clearTimeout(pollTimer);
          pollTimer = null;
        }
        unsubClient?.();
        this.activeEnsureCancels.delete(cancelOnDispose);
        resolve(connected);
      };

      const cancelOnDispose = () => finish(false);
      this.activeEnsureCancels.add(cancelOnDispose);

      const overallTimer = setTimeout(() => {
        finish(this.context.localEngine.isConnected());
      }, effectiveTimeoutMs);

      unsubClient = this.context.localEngine.subscribe((snap) => {
        if (this.context.disposed) {
          finish(false);
          return;
        }
        if (snap.status === 'connected') {
          finish(true);
        }
      });

      const tryStep = async () => {
        if (settled || this.context.disposed) return;
        if (this.context.localEngine.isConnected()) {
          finish(true);
          return;
        }
        if (Date.now() >= deadlineMs) {
          finish(false);
          return;
        }

        if (!this.isEngineConnectedOrConnecting()) {
          const rawBridge = this.context.shell.getBridge() as ExtendedDesktopBridge | undefined;
          let ep: { port?: number; ready?: boolean; running?: boolean } | null | undefined = null;
          try {
            ep = await rawBridge?.getEngineEndpoint?.();
          } catch {
            ep = null;
          }
          if (settled || this.context.disposed) return;
          if (this.context.localEngine.isConnected()) {
            finish(true);
            return;
          }

          if (ep?.ready && typeof ep.port === 'number' && ep.port > 0) {
            this.knownReadyEnginePort = ep.port;
          }

          const readyPort =
            this.pendingReadyEndpointPort ??
            (ep?.ready && typeof ep.port === 'number' && ep.port > 0 ? ep.port : null) ??
            this.knownReadyEnginePort;

          if (!this.isEngineConnectedOrConnecting()) {
            if (readyPort !== null) {
              if (this.pendingReadyEndpointPort === readyPort) {
                this.pendingReadyEndpointPort = null;
              }
              const stepTimeout = Math.min(
                ELECTRON_READY_CONNECT_TIMEOUT_MS,
                Math.max(250, deadlineMs - Date.now()),
              );
              try {
                await this.context.localEngine.connectToPort(readyPort, stepTimeout);
                finish(true);
                return;
              } catch {
                if (!ep?.ready && this.knownReadyEnginePort === readyPort) {
                  this.knownReadyEnginePort = null;
                }
              }
            } else if (
              typeof ep?.port === 'number' &&
              ep.port > 0 &&
              (ep.running || !triedDirectNonReadyPort)
            ) {
              triedDirectNonReadyPort = true;
              const stepTimeout = Math.min(
                ELECTRON_BOOT_FAST_PROBE_TIMEOUT_MS,
                Math.max(250, deadlineMs - Date.now()),
              );
              try {
                await this.context.localEngine.connectToPort(ep.port, stepTimeout);
                finish(true);
                return;
              } catch {
                // Engine still starting; keep waiting until deadline.
              }
            } else {
              const welcome = await this.context.localEngine
                .probeAndConnect({ mode: 'manual-full' })
                .catch(() => null);
              if (welcome || this.context.localEngine.isConnected()) {
                finish(true);
                return;
              }
            }
          }
        }

        if (settled || this.context.disposed) return;
        if (this.context.localEngine.isConnected()) {
          finish(true);
          return;
        }
        const remainingMs = deadlineMs - Date.now();
        if (remainingMs <= 0) {
          finish(false);
          return;
        }
        pollTimer = setTimeout(() => {
          pollTimer = null;
          void tryStep();
        }, Math.min(350, remainingMs));
      };

      void tryStep();
    });
  }

  clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }
}

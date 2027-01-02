import type { EmbeddedEndpoint, EngineContext, EngineServiceLifecycle, ExtendedDesktopBridge } from './EngineContext';

type ReadyEndpoint = EmbeddedEndpoint & { port: number };
const ready = (ep: EmbeddedEndpoint | null | undefined): ep is ReadyEndpoint =>
  ep?.ready === true && typeof ep.port === 'number' && ep.port > 0 && ep.port <= 65535;

const ELECTRON_BOOT_RETRY_DELAYS_MS = [250, 500, 1000, 1500, 2000, 2500] as const;
const ELECTRON_SLOW_POLL_DELAY_MS = 2000;
const ELECTRON_SLOW_POLL_MAX_ATTEMPTS = 30;
const ELECTRON_READY_CONNECT_TIMEOUT_MS = 2000;

export class EngineConnection implements EngineServiceLifecycle {
  constructor(
    private readonly context: EngineContext,
  ) {}

  private readonly activeEnsureCancels = new Set<() => void>();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private revision = 0;
  private known: ReadyEndpoint | null = null;
  private pending: ReadyEndpoint | null = null;
  private pendingReadyDrainScheduled = false;
  private reconnectAfterDisconnectScheduled = false;

  onConnected(): void {
    this.clearRetryTimer();
  }

  onDisconnected(wasPreviouslyConnected: boolean): void {
    if (this.context.disposed || !this.context.shell.isElectron()) return;
    if (this.pending !== null) {
      this.schedulePendingReadyEndpointDrain();
    } else if (wasPreviouslyConnected) {
      this.scheduleElectronReconnectAfterDisconnect();
    }
  }

  dispose(): void {
    this.clearEndpoint();
    this.pendingReadyDrainScheduled = false;
    this.reconnectAfterDisconnectScheduled = false;
    this.clearRetryTimer();
    for (const cancel of Array.from(this.activeEnsureCancels)) {
      cancel();
    }
    this.activeEnsureCancels.clear();
  }
  clearEndpoint(): void {
    ++this.revision;
    this.known = this.pending = null;
    this.context.localEngine.setToken?.(undefined);
  }

  onEndpoint(ep: EmbeddedEndpoint): void {
    if (this.context.disposed) return;
    if (!ready(ep)) {
      this.clearEndpoint();
      if (this.isEngineConnectedOrConnecting()) this.context.localEngine.disconnect();
      return;
    }
    ++this.revision;
    const old = this.known;
    this.known = ep;
    if (this.context.localEngine.isConnected() && old?.port === ep.port && old.token === ep.token) return;
    this.pending = ep;
    if (old && (old.port !== ep.port || old.token !== ep.token) && this.isEngineConnectedOrConnecting()) {
      this.context.localEngine.disconnect();
    }
    if (this.isEngineConnectedOrConnecting()) return;
    this.pending = null;
    void this.connectToReadyEndpoint(ep);
  }

  private async endpoint(): Promise<ReadyEndpoint | null> {
    const revision = this.revision;
    const bridge = this.context.shell.getBridge() as ExtendedDesktopBridge | undefined;
    const ep = await bridge?.getEngineEndpoint?.().catch(() => undefined);
    if (this.context.disposed) return null;
    if (revision === this.revision && ep) {
      if (ready(ep)) this.known = ep;
      else this.clearEndpoint();
    }
    return this.pending ?? this.known;
  }

  private connect(ep: ReadyEndpoint, timeout: number) {
    if (this.pending === ep) this.pending = null;
    this.context.localEngine.setToken?.(ep.token);
    return this.context.localEngine.connectToPort(ep.port, timeout);
  }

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
          this.pending = null;
          return;
        }
        if (this.isEngineConnectedOrConnecting()) return;
        const nextEndpoint = this.pending;
        if (nextEndpoint === null) return;
        this.pending = null;
        void this.connectToReadyEndpoint(nextEndpoint);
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
        let ep: EmbeddedEndpoint | null | undefined = null;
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

  private async connectToReadyEndpoint(ep: ReadyEndpoint): Promise<boolean> {
    if (this.context.disposed) return false;
    if (this.context.localEngine.isConnected()) return true;
    if (this.isEngineConnectedOrConnecting()) {
      this.pending = ep;
      return false;
    }

    this.clearRetryTimer();
    try {
      await this.connect(ep, ELECTRON_READY_CONNECT_TIMEOUT_MS);
      return true;
    } catch {
      if (this.context.disposed || this.context.localEngine.isConnected()) {
        return this.context.localEngine.isConnected();
      }
      if (this.pending !== null) {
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

    const ep = await this.endpoint();
    if (this.context.disposed || this.isEngineConnectedOrConnecting()) return;
    if (ep) {
      try {
        await this.connect(ep, ELECTRON_READY_CONNECT_TIMEOUT_MS);
        return;
      } catch {
        if (this.pending) return this.schedulePendingReadyEndpointDrain();
      }
    }
    this.scheduleNextElectronRetry(attempt, true);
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
          const ep = await this.endpoint();
          if (settled || this.context.disposed) return;
          if (ep && !this.isEngineConnectedOrConnecting()) {
            const timeout = Math.min(ELECTRON_READY_CONNECT_TIMEOUT_MS, Math.max(250, deadlineMs - Date.now()));
            try {
              await this.connect(ep, timeout);
              finish(true);
              return;
            } catch {
              if (this.pending) this.schedulePendingReadyEndpointDrain();
            }
          }
        }
        if (settled || this.context.disposed) return;
        if (this.context.localEngine.isConnected()) return finish(true);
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

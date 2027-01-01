import { offlineLogger } from '@/logging';
import { useAppStore } from '@/store';
import { beginDesktopHandoff, markDesktopHandoffNotInstalled } from '../desktopHandoff';
import { patchUserPreferences, readUserPreferences } from '../UserPreferencesStore';
import type { EngineContext } from './EngineContext';
import type { EngineConnection } from './EngineConnection';

const LAUNCH_URI = 'simmaster-engine://launch';
const RETRY_DELAYS_MS = [200, 450, 900, 1400, 1800];
type DiscoveryMode = 'detect' | 'launch' | 'detect-then-launch';

function hasActivation(trustedClick = false): boolean {
  // Browsers without UserActivation can only launch synchronously from a trusted button.
  return typeof navigator !== 'undefined' && (navigator.userActivation?.isActive ?? trustedClick);
}

function waitForStartup(delay: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    }
    const timer = setTimeout(finish, delay);
    signal.addEventListener('abort', finish, { once: true });
  });
}

function rememberRegistration(registered: boolean, port?: number): void {
  const prefs = readUserPreferences();
  if (registered !== Boolean(prefs.engineProtocolRegistered) || (port !== undefined && port !== prefs.engineLoopbackPort)) {
    patchUserPreferences({ engineProtocolRegistered: registered, engineLoopbackPort: port });
  }
}

/** A successful loopback handshake may follow registration after the engine cached its startup state. */
export function onStandaloneWelcome(registered: boolean | undefined, port: number | null): void {
  if (registered === undefined || port === null) return;
  const state = useAppStore.getState().desktopHandoffState;
  rememberRegistration(registered || (state.status === 'requesting' && state.launchUrl === LAUNCH_URI), port);
}

/** One explicit browser action, at most one protocol prompt, then bounded loopback discovery. */
export class StandaloneEngineDiscovery {
  private active: AbortController | null = null;

  constructor(
    private readonly context: EngineContext,
    private readonly connection: EngineConnection,
  ) {}

  cancel(): void {
    const active = this.active;
    if (!active) return;
    this.active = null;
    active.abort();
    const store = useAppStore.getState();
    if (this.context.disposed && store.desktopHandoffState.status === 'requesting') store.resetDesktopHandoff();
  }

  async request(intent: 'connect' | 'launch', trustedClick = false): Promise<void> {
    const { shell, localEngine } = this.context;
    if (this.active || this.context.disposed || shell.isElectron() || this.connection.isEngineConnectedOrConnecting()) return;
    const store = useAppStore.getState();
    const previous = store.desktopHandoffState;
    const retry = previous.status === 'not-installed-fallback';
    if (!retry && previous.status !== 'idle') return;
    const browser = localEngine.clientKind === 'browser';
    if (browser && localEngine.isPaired()) return;
    if (intent === 'launch' && (!browser || !retry || !hasActivation(trustedClick))) return;
    // The retry button remains detection-only, including after a rejected launch.
    const prefs = readUserPreferences();
    const autoLaunch = !retry && browser && prefs.engineProtocolRegistered && hasActivation();
    const mode = intent === 'launch' ? 'launch' : autoLaunch ? 'detect-then-launch' : 'detect';

    this.connection.clearRetryTimer();
    const controller = this.active = new AbortController();
    const { signal } = controller;
    const cancelled = new Promise<boolean>(resolve => {
      signal.addEventListener('abort', () => {
        localEngine.cancelProbe();
        resolve(false);
      }, { once: true });
    });
    const deadline = setTimeout(() => controller.abort(), this.context.handoffTimeoutMs);
    store.setDesktopHandoffState({ ...beginDesktopHandoff(previous), launchUrl: null });
    const connected = await Promise.race([cancelled, this.discover(signal, mode, prefs.engineLoopbackPort)]);
    clearTimeout(deadline);
    if (this.active !== controller) return;
    this.active = null;
    const state = useAppStore.getState();
    if (this.context.disposed || state.desktopHandoffState.status !== 'requesting') return;
    if (connected) {
      state.resetDesktopHandoff();
      return;
    }
    const reason = state.desktopHandoffState.launchUrl === LAUNCH_URI ? 'engine-launch-failed' : 'engine-not-detected';
    state.setDesktopHandoffState(markDesktopHandoffNotInstalled(state.desktopHandoffState, reason));
  }

  private async discover(signal: AbortSignal, mode: DiscoveryMode, preferredLoopbackPort?: number): Promise<boolean> {
    if (signal.aborted) return false;
    const client = this.context.localEngine;
    const probe = async () => {
      const welcome = await client.probeAndConnect({ mode: 'manual-full', preferredLoopbackPort }).catch(() => null);
      return Boolean(welcome) || client.isConnected();
    };
    if (mode !== 'launch' && await probe()) return true;
    if (mode === 'detect' || (mode === 'detect-then-launch' && !hasActivation())) return false;
    const store = useAppStore.getState();
    if (signal.aborted || store.desktopHandoffState.status !== 'requesting' ||
        client.isPaired() || this.connection.isEngineConnectedOrConnecting()) return false;

    // Forget a stale registration on rejection or timeout. Only a welcome can re-arm it.
    rememberRegistration(false);
    store.setDesktopHandoffState({ ...store.desktopHandoffState, launchUrl: LAUNCH_URI });
    if (signal.aborted) return false;
    offlineLogger.info('ENGINE', 'Engine launch', {
      mode: 'standalone', phase: 'launch', reason: mode === 'launch' ? 'manual' : 'registered',
    });
    try {
      this.context.triggerProtocolUriFn(LAUNCH_URI);
    } catch {
      offlineLogger.warn('ENGINE', 'Engine launch', { mode: 'standalone', phase: 'launch', reason: 'blocked' });
      return false;
    }

    for (const delay of RETRY_DELAYS_MS) {
      if (signal.aborted) return false;
      await waitForStartup(delay, signal);
      if (signal.aborted || client.isPaired() || useAppStore.getState().desktopHandoffState.status !== 'requesting') return false;
      if (await probe()) return true;
    }
    return false;
  }
}

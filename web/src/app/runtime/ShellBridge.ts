import { audioManager } from '@/audio';
import { createLanguageTranslator } from '@/i18n';
import { offlineLogger } from '@/logging';
import { useAppStore } from '@/store';
import type { DesktopUpdateState } from '@/store/types';
import { APP_BUILD_VERSION, FALLBACK_PACKAGE_VERSION } from '@/version';
import { beginDesktopHandoff, cancelOrResumeWebHandoff, DEFAULT_DESKTOP_RELEASES_URL, DESKTOP_LAUNCH_URI, markDesktopHandoffParked } from '../desktopHandoff';
import type { EngineContext, EngineServiceLifecycle, EngineWelcomeContext, ExtendedDesktopBridge } from './EngineContext';
import type { McuHilClient } from './McuHilClient';
import type { EngineConnection } from './EngineConnection';
import { onStandaloneWelcome } from './StandaloneEngineDiscovery';
import { StandaloneEngineDiscovery } from './StandaloneEngineDiscovery';

function resolveComparableWebVersion(appVersionOverride?: string): string {
  const candidate = (appVersionOverride ?? APP_BUILD_VERSION).trim();
  if (/^v?\d+\.\d+/i.test(candidate)) {
    return candidate;
  }
  return FALLBACK_PACKAGE_VERSION;
}


export class ShellBridge implements EngineServiceLifecycle {
  constructor(
    private readonly context: EngineContext,
    private readonly connection: EngineConnection,
    private readonly hil: McuHilClient,
  ) {
    this.standalone = new StandaloneEngineDiscovery(context, connection);
  }

  readonly standalone: StandaloneEngineDiscovery;
  private parkedAudioByHandoff = false;
  private manualUpdateCheckInFlight = false;

  onConnected(welcome: EngineWelcomeContext): void {
    if (welcome.hostMode !== 'standalone') return;
    onStandaloneWelcome(welcome.protocolRegistered, welcome.connectedPort);
    const status = useAppStore.getState().desktopHandoffState.status;
    if (status === 'requesting' || status === 'not-installed-fallback') {
      this.reclaimFromDesktop();
    }
  }

  dispose(): void {
    this.parkedAudioByHandoff = false;
    this.manualUpdateCheckInFlight = false;
    this.standalone.cancel();
  }

  applyDesktopUpdateStateFromShell(
    nextState: DesktopUpdateState,
    options?: { forceShowBanner?: boolean },
  ): void {
    const st = useAppStore.getState();
    const prev = st.desktopUpdateState;
    if (nextState.status !== prev?.status) st.dismissToastByKey('desktop:update-check');
    const isActiveProgress =
      nextState.stage === 'downloading' ||
      nextState.stage === 'verifying' ||
      nextState.stage === 'extracting' ||
      nextState.stage === 'restarting' ||
      nextState.stage === 'readonly-fallback' ||
      nextState.stage === 'error';
    const forceShow = Boolean(options?.forceShowBanner || this.manualUpdateCheckInFlight);
    const keepDismissed =
      !forceShow &&
      !isActiveProgress &&
      prev?.mode === 'desktop-release' &&
      prev.dismissed === true &&
      prev.latestVersion === nextState.latestVersion;
    st.setDesktopUpdateState({
      ...nextState,
      mode: 'desktop-release',
      dismissed: keepDismissed,
    });
  }

  // Desktop handoff is an explicit user action. Discovery never stops the active browser.
  switchToDesktop(): void {
    if (this.context.shell.isElectron() || this.context.localEngine.isConnected()) return;
    const st = useAppStore.getState();
    if (st.desktopHandoffState.status !== 'not-installed-fallback') return;
    this.context.triggerProtocolUriFn(DESKTOP_LAUNCH_URI);
    st.setDesktopHandoffState(beginDesktopHandoff(st.desktopHandoffState));
    this.parkWebSessionForDesktop();
  }

  private parkWebSessionForDesktop(): void {
    this.connection.clearRetryTimer();
    this.standalone.cancel();
    this.hil.clearMcuConfigDebounceTimer();

    const s = useAppStore.getState();
    // Transition into parked-in-desktop FIRST so render loop, BGM sync, and leaveRoom guards observe it immediately.
    if (s.desktopHandoffState.status === 'requesting') {
      s.setDesktopHandoffState(markDesktopHandoffParked(s.desktopHandoffState));
    }

    // Stop Web audio immediately before changing screen, without clobbering saved user mute pref.
    audioManager.stopCue();
    audioManager.stopBgm(0);
    audioManager.setMuted(true, { persist: false });
    this.parkedAudioByHandoff = true;

    // Stop active solo simulation, MuJoCo WASM worker, lobby discovery, and multiplayer connections.
    this.context.onParkWebSession?.();

    // Ensure multiplayer room state & commands are also torn down cleanly (including standalone bridge tests).
    if (s.currentRoom || s.roomMembers.length > 0) {
      if (s.commands.leaveRoom) {
        void s.commands.leaveRoom();
      }
      s.setCurrentRoom(null);
      s.setRoomMembers([]);
    }

    s.setSelectedTeam('spectator');
    s.setSelectedRobotId(0);
    s.closeAllOverlays();
    s.setScreen('menu');

    // Close the probe WebSocket in pure Web mode (Web and Desktop run independently).
    if (!this.context.shell.isElectron()) {
      if (typeof this.context.localEngine.disconnect === 'function') {
        try {
          this.context.localEngine.disconnect();
        } catch { /* intentionally ignored: disconnect errors on mock clients */ }
      }
      if (useAppStore.getState().capabilities.localEngineConnected) {
        useAppStore.getState().clearLocalEngineConnection();
      }
    }

    if (typeof document !== 'undefined' && document.pointerLockElement) {
      try {
        document.exitPointerLock?.();
      } catch { /* intentionally ignored: pointer-lock exit errors in headless environments */ }
    }
  }

  async launchLocalEngine(): Promise<void> {
    if (this.context.disposed) return;
    if (this.context.localEngine.isConnected()) {
      if (!this.context.shell.isElectron() && useAppStore.getState().desktopHandoffState.status !== 'idle')
        this.reclaimFromDesktop();
      return;
    }
    offlineLogger.info('ENGINE', 'Connecting to local engine');

    if (this.context.shell.isElectron()) {
      const connected = await this.connection.ensureElectronEngineConnected(5000);
      if (!connected) {
        void this.connection.probeElectronEngineWithBackoff(0);
      }
      return;
    }

    return this.standalone.request('connect');
  }

  async wakeupLocalEngine(): Promise<void> {
    return this.launchLocalEngine();
  }

  reclaimFromDesktop(): void {
    this.standalone.cancel();
    this.connection.clearRetryTimer();
    this.hil.clearMcuConfigDebounceTimer();
    const st = useAppStore.getState();
    const wasParked = st.desktopHandoffState.status === 'parked-in-desktop';
    if (this.parkedAudioByHandoff) {
      this.parkedAudioByHandoff = false;
      audioManager.setMuted(!st.audioConfig.enabled, { persist: false });
    }
    st.setDesktopHandoffState(cancelOrResumeWebHandoff(st.desktopHandoffState));
    if (wasParked) {
      st.setScreen('menu');
    }
  }

  cancelDesktopHandoff(): void {
    // Inspecting an existing connection never started discovery or paused the web session.
    const state = useAppStore.getState();
    if (state.desktopHandoffState.status === 'engine-status') {
      state.resetDesktopHandoff();
      return;
    }
    this.reclaimFromDesktop();
  }

  async checkDesktopUpdates(): Promise<void> {
    const rawBridge = this.context.shell.getBridge() as ExtendedDesktopBridge | undefined;
    if (!this.context.shell.isElectron() || !rawBridge?.checkForUpdates) return;
    if (this.manualUpdateCheckInFlight) return;

    const stBefore = useAppStore.getState();
    const prev = stBefore.desktopUpdateState;
    if (
      prev?.mode === 'desktop-release' &&
      (prev.stage === 'downloading' ||
        prev.stage === 'verifying' ||
        prev.stage === 'extracting' ||
        prev.stage === 'restarting')
    ) {
      return;
    }

    this.manualUpdateCheckInFlight = true;
    stBefore.dismissToastByKey('desktop:update-check');
    stBefore.setDesktopUpdateState({
      ...(prev?.mode === 'desktop-release' ? prev : {}),
      mode: 'desktop-release',
      status: 'checking',
      currentVersion: prev?.currentVersion || resolveComparableWebVersion(this.context.appVersionOverride),
      stage: 'idle',
      errorMessage: null,
    });

    try {
      const state = await rawBridge.checkForUpdates().catch(() => null);
      if (this.context.disposed) return;
      const st = useAppStore.getState();
      const t = createLanguageTranslator(st.language);
      if (state) {
        this.applyDesktopUpdateStateFromShell(state, { forceShowBanner: true });
        if (state.status === 'up-to-date') {
          st.pushToast(
            'info',
            t('web.desktopUpdate.upToDate'),
            3000,
            'desktop:update-check',
          );
        } else if (state.status === 'offline') {
          st.pushToast(
            'warning',
            t('web.desktopUpdate.serverOffline'),
            3600,
            'desktop:update-check',
          );
        }
      } else {
        const cur = st.desktopUpdateState;
        st.setDesktopUpdateState({
          ...(cur?.mode === 'desktop-release' ? cur : {}),
          mode: 'desktop-release',
          status: 'offline',
          currentVersion: cur?.currentVersion || resolveComparableWebVersion(this.context.appVersionOverride),
          stage: 'idle',
        });
        st.pushToast(
          'warning',
          t('web.desktopUpdate.serverOffline'),
          3600,
          'desktop:update-check',
        );
      }
    } finally {
      this.manualUpdateCheckInFlight = false;
    }
  }

  async downloadAndInstallDesktopUpdate(): Promise<void> {
    const rawBridge = this.context.shell.getBridge() as ExtendedDesktopBridge | undefined;
    if (!this.context.shell.isElectron() || !rawBridge?.downloadAndInstallUpdate) return;
    const res = await rawBridge.downloadAndInstallUpdate().catch((err) => ({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }));
    if (!this.context.disposed && res && 'state' in res && res.state) {
      this.applyDesktopUpdateStateFromShell(res.state);
    }
  }

  openManualDownload(url?: string): void {
    const targetUrl =
      typeof url === 'string' && /^https?:\/\//i.test(url.trim())
        ? url.trim()
        : DEFAULT_DESKTOP_RELEASES_URL;
    const rawBridge = this.context.shell.getBridge() as ExtendedDesktopBridge | undefined;
    if (this.context.shell.isElectron() && rawBridge?.openManualDownload) {
      void rawBridge.openManualDownload(targetUrl).catch(() => {});
      return;
    }
    if (typeof window !== 'undefined' && typeof window.open === 'function') {
      window.open(targetUrl, '_blank', 'noopener,noreferrer');
    }
  }

  openDesktopDownload(): void {
    this.openManualDownload(DEFAULT_DESKTOP_RELEASES_URL);
    const st = useAppStore.getState();
    const t = createLanguageTranslator(st.language);
    st.pushToast(
      'info',
      t('web.desktopUpdate.downloadOpened'),
      3600,
      'desktop:download',
    );
  }
}

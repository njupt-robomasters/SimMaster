import { audioManager } from '@/audio';
import { resolveLanguagePreference } from '@/i18n';
import { offlineLogger } from '@/logging';
import { useAppStore } from '@/store';
import type { DesktopUpdateState } from '@/store/types';
import { APP_BUILD_VERSION, FALLBACK_PACKAGE_VERSION } from '@/version';
import { beginDesktopHandoff, cancelOrResumeWebHandoff, compareProtocolOrAppVersion, DEFAULT_DESKTOP_RELEASES_URL, DESKTOP_LAUNCH_URI, markDesktopHandoffNotInstalled, markDesktopHandoffParked } from '../desktopHandoff';
import type { ExtendedDesktopBridge } from './EngineContext';
import type { EngineContext } from './EngineContext';
import type { McuHilClient } from './McuHilClient';
import type { EngineConnection } from './EngineConnection';

const WAKEUP_RETRY_DELAYS_MS = [1200, 1400, 1600, 1600] as const;

function resolveComparableWebVersion(appVersionOverride?: string): string {
  const candidate = (appVersionOverride ?? APP_BUILD_VERSION).trim();
  if (/^v?\d+\.\d+/i.test(candidate)) {
    return candidate;
  }
  return FALLBACK_PACKAGE_VERSION;
}


export class ShellBridge {
  constructor(
    private readonly context: EngineContext,
    private readonly connection: EngineConnection,
    private readonly hil: McuHilClient,
  ) {}

  private handoffTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  parkedAudioByHandoff = false;
  manualUpdateCheckInFlight = false;

  applyDesktopUpdateStateFromShell(
    nextState: DesktopUpdateState,
    options?: { forceShowBanner?: boolean },
  ): void {
    const st = useAppStore.getState();
    const prev = st.desktopUpdateState;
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

  evaluateWebDesktopVersion(engineVersion: string): void {
    const webVersion = resolveComparableWebVersion(this.context.appVersionOverride);
    const desktopVersion = String(engineVersion || '').trim();
    if (!desktopVersion || !/^v?\d+\.\d+/i.test(desktopVersion)) return;

    const cmp = compareProtocolOrAppVersion(webVersion, desktopVersion);
    const st = useAppStore.getState();
    if (cmp === 'remote-outdated') {
      const prev = st.desktopUpdateState;
      const alreadyDismissedSame =
        prev?.mode === 'web-desktop-outdated' &&
        prev.dismissed === true &&
        prev.currentVersion === desktopVersion &&
        prev.latestVersion === webVersion;
      st.setDesktopUpdateState({
        mode: 'web-desktop-outdated',
        status: 'update-available',
        currentVersion: desktopVersion,
        latestVersion: webVersion,
        releaseUrl: DEFAULT_DESKTOP_RELEASES_URL,
        stage: 'idle',
        dismissed: alreadyDismissedSame,
      });
    } else if (st.desktopUpdateState?.mode === 'web-desktop-outdated') {
      st.setDesktopUpdateState(null);
    }
  }

  parkWebSessionForDesktop(): void {
    this.connection.clearRetryTimer();
    this.clearHandoffTimeoutTimer();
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
        } catch {
          // Ignore disconnect errors on mock clients
        }
      }
      if (useAppStore.getState().capabilities.localEngineConnected) {
        useAppStore.getState().clearLocalEngineConnection();
      }
    }

    if (typeof document !== 'undefined' && document.pointerLockElement) {
      try {
        document.exitPointerLock?.();
      } catch {
        // Ignore pointer-lock exit errors in headless environments
      }
    }
  }

  private startHandoffFallbackTimer(): void {
    this.clearHandoffTimeoutTimer();
    this.handoffTimeoutTimer = setTimeout(() => {
      this.handoffTimeoutTimer = null;
      if (this.context.disposed) return;
      const st = useAppStore.getState();
      if (st.desktopHandoffState.status === 'requesting') {
        this.connection.clearRetryTimer();
        st.setDesktopHandoffState(
          markDesktopHandoffNotInstalled(st.desktopHandoffState, 'desktop-not-detected'),
        );
      }
    }, this.context.handoffTimeoutMs);
  }

  private scheduleWakeupFollowup(attempt: number): void {
    if (this.context.disposed || this.context.localEngine.isConnected()) return;
    if (attempt >= WAKEUP_RETRY_DELAYS_MS.length) return;
    this.connection.clearRetryTimer();
    this.connection.retryTimer = setTimeout(() => {
      this.connection.retryTimer = null;
      if (this.context.disposed || this.context.localEngine.isConnected()) return;
      if (!this.context.shell.isElectron() && useAppStore.getState().desktopHandoffState.status !== 'requesting') {
        return;
      }
      void this.context.localEngine
        .probeAndConnect({ mode: 'manual-full' })
        .then((welcome) => {
          if (this.context.disposed) return;
          if (welcome) {
            if (welcome.hostMode === 'standalone') return this.reclaimFromDesktop();
            if (!this.context.shell.isElectron()) {
              this.evaluateWebDesktopVersion(welcome.engineVersion);
              this.parkWebSessionForDesktop();
            } else {
              offlineLogger.info('ENGINE', `Connected to local desktop engine v${welcome.engineVersion}`);
            }
          } else {
            this.scheduleWakeupFollowup(attempt + 1);
          }
        })
        .catch(() => {
          this.scheduleWakeupFollowup(attempt + 1);
        });
    }, WAKEUP_RETRY_DELAYS_MS[attempt]);
  }

  clearHandoffTimeoutTimer(): void {
    if (this.handoffTimeoutTimer !== null) {
      clearTimeout(this.handoffTimeoutTimer);
      this.handoffTimeoutTimer = null;
    }
  }

  async launchLocalEngine(): Promise<void> {
    offlineLogger.info('ENGINE', 'Attempting desktop client launch');

    if (this.context.shell.isElectron()) {
      const connected = await this.connection.ensureElectronEngineConnected(5000);
      if (!connected) {
        void this.connection.probeElectronEngineWithBackoff(0);
      }
      return;
    }

    this.connection.clearRetryTimer();
    this.clearHandoffTimeoutTimer();

    const nextState = beginDesktopHandoff(useAppStore.getState().desktopHandoffState);
    useAppStore.getState().setDesktopHandoffState(nextState);

    this.context.triggerProtocolUriFn(DESKTOP_LAUNCH_URI);

    const welcome = await this.context.localEngine.probeAndConnect({ mode: 'manual-full' }).catch(() => null);
    if (this.context.disposed) return;
    if (useAppStore.getState().desktopHandoffState.status !== 'requesting') {
      return;
    }

    if (welcome) {
      if (welcome.hostMode === 'standalone') return this.reclaimFromDesktop();
      this.evaluateWebDesktopVersion(welcome.engineVersion);
      this.parkWebSessionForDesktop();
      return;
    }

    this.startHandoffFallbackTimer();
    this.scheduleWakeupFollowup(0);
  }

  async wakeupLocalEngine(): Promise<void> {
    return this.launchLocalEngine();
  }

  reclaimFromDesktop(): void {
    this.connection.clearRetryTimer();
    this.clearHandoffTimeoutTimer();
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
      const isEn = resolveLanguagePreference(st.language) === 'en-US';
      if (state) {
        this.applyDesktopUpdateStateFromShell(state, { forceShowBanner: true });
        if (state.status === 'up-to-date') {
          st.pushToast(
            'info',
            isEn ? 'You are on the latest version' : '当前已是最新版本',
            3000,
            'desktop:update-check',
          );
        } else if (state.status === 'offline') {
          st.pushToast(
            'warning',
            isEn ? 'Unable to connect to the update server' : '暂时无法连接更新服务器',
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
          isEn ? 'Unable to connect to the update server' : '暂时无法连接更新服务器',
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
    const isEn = useAppStore.getState().language === 'en-US';
    useAppStore
      .getState()
      .pushToast(
        'info',
        isEn ? 'Opened SimMaster Desktop download page' : '已打开 SimMaster 桌面端下载页',
        3600,
        'desktop:download',
      );
  }
}

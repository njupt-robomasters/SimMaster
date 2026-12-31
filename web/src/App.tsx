import React, { Suspense, lazy, useCallback, useEffect, useState } from 'react';
import type { AssetLoadProgress } from '@/contracts';
import { playerScreenMask } from '@/app/runtime/PlayerScreen';
import { I18nProvider, useI18n, loadLanguageDictionary, type SupportedLanguage } from '@/i18n';
import { AssetLoadingOverlay, assetManager } from '@/assets';
import { DEFAULT_DESKTOP_RELEASES_URL } from '@/app/desktopHandoff';
import { webGpuRecoveryMessageKey } from '@/app/WebGpuRecovery';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { bindDesktopRoomExit, type DesktopRoomExitPrompt } from '@/app/DesktopRoomExit';
import { RoomBlockingDialog } from '@/ui/common/RoomBlockingDialog';
import { useAppStore } from '@/store';
import { ControlLeaseBanner, ToastStack } from '@/ui/common';
import { useBottomOverlayInset } from '@/ui/common/useBottomOverlayInset';
import { DesktopUpdateBanner } from '@/ui/common/DesktopUpdateBanner';
import { APP_BUILD_VERSION } from '@/version';
import { MainMenuPanel } from '@/ui/panels/MainMenuPanel';
import {
  loadIdentityModal,
  loadSettingsOverlay,
  loadSoloSetupPanel,
  loadUnifiedMultiplayerLobby,
  preloadIdentityModal,
  preloadMenuSubpages,
  preloadSettingsOverlay,
  preloadSoloSetupPanel,
  preloadUnifiedMultiplayerLobby,
  scheduleMenuSubpagePreload,
} from '@/ui/panels/menuSubpagePreload';
import { shouldDisplaySplash, SplashView } from '@/ui/panels/SplashView';
import { ArenaViewport } from '@/ui/ArenaViewport';
import { RayTracingStartupOverlay } from '@/ui/arena/RayTracingStartupOverlay';

export {
  preloadIdentityModal,
  preloadMenuSubpages,
  preloadSettingsOverlay,
  preloadSoloSetupPanel,
  preloadUnifiedMultiplayerLobby,
};

const SettingsOverlay = lazy(loadSettingsOverlay);
const OscilloscopeOverlay = lazy(() =>
  import('@/ui/panels/OscilloscopeOverlay').then((m) => ({ default: m.OscilloscopeOverlay })),
);
const PositionIndicatorsOverlay = lazy(() =>
  import('@/ui/panels/PositionIndicatorsOverlay').then((m) => ({
    default: m.PositionIndicatorsOverlay,
  })),
);
const Vt13Overlay = lazy(() =>
  import('@/ui/panels/Vt13Overlay').then((m) => ({ default: m.Vt13Overlay })),
);
const TouchLayoutEditor = lazy(() =>
  import('@/ui/mobile/TouchLayoutEditor').then((m) => ({ default: m.TouchLayoutEditor })),
);
const UnifiedMultiplayerLobby = lazy(loadUnifiedMultiplayerLobby);
const SoloSetupPanel = lazy(loadSoloSetupPanel);
const DesktopHandoffOverlay = lazy(() =>
  import('@/ui/common/DesktopHandoffOverlay').then((m) => ({ default: m.DesktopHandoffOverlay })),
);
const IdentityModal = lazy(loadIdentityModal);

const TOP_POPOVER_SELECTOR =
  '[data-quick-graphics-popover], [data-quick-sim-popover]';

const FLOATING_DISMISSIBLE_SELECTOR =
  `${TOP_POPOVER_SELECTOR}, [data-room-popover], [data-official-aux-panel="map"], [data-hud-modal="supply-ammo"], [data-hud-modal="remote-exchange"], [data-robot-context-menu], [data-value-editor-popup], [data-round-editor-popup]`;

const SYSTEM_PAGE_POPOVER_SELECTOR =
  '[data-system-preferences-page] [data-quick-graphics-popover], [data-system-preferences-page] [data-quick-sim-popover]';

const POINTER_LOCK_ESCAPE_COOLDOWN_MS = 250;

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    const inputType = (target as HTMLInputElement).type?.toLowerCase() ?? 'text';
    return !['range', 'checkbox', 'radio', 'button'].includes(inputType);
  }
  return false;
}

type DesktopShellUpdateBridge = {
  downloadAndInstallUpdate?: () => Promise<unknown>;
  openManualDownload?: (url?: string) => Promise<unknown>;
};

async function readCoreText(path: string): Promise<string | null> {
  await simMasterRuntime.waitForBootAssetsReady();
  return assetManager.getText(path);
}

async function loadCoreDictionary(language: SupportedLanguage): Promise<Record<string, string>> {
  const text = await readCoreText(`i18n/${language}.json`);
  return text === null ? loadLanguageDictionary(language) : JSON.parse(text);
}

function SimMasterShell() {
  const screen = useAppStore((s) => s.screen);
  const showRobotTools = useAppStore((s) => {
    if (s.selectedTeam === 'spectator' || s.selectedRobotId <= 0) return false;
    const snap = s.matchSnapshot;
    return !snap || !playerScreenMask(snap.stage, snap.robots.find(r => r.robotId === s.selectedRobotId));
  });
  const isMcuVt13DockEligible = useAppStore(
    (s) =>
      s.screen === 'arena' &&
      s.controlSource === 'mcu' &&
      s.selectedTeam !== 'spectator' &&
      s.selectedRobotId > 0,
  );
  const openOverlays = useAppStore((s) => s.openOverlays);
  const settingsOverlayMode = useAppStore((s) => s.settingsOverlayMode);
  const bootDecision = useAppStore((s) => s.bootDecision);
  const desktopUpdateState = useAppStore((s) => s.desktopUpdateState);
  const desktopHandoffState = useAppStore((s) => s.desktopHandoffState);
  const closeOverlay = useAppStore((s) => s.closeOverlay);
  const [desktopExit, setDesktopExit] = useState<DesktopRoomExitPrompt | null>(null);
  const blockingReason = useAppStore((s) => s.roomConnectionNotice?.blocking ? s.roomConnectionNotice.reason : null);
  const connectionBlocked = Boolean(blockingReason);
  const roomDialogOpen = Boolean(desktopExit) || connectionBlocked;
  const [loadProgress, setLoadProgress] = useState<AssetLoadProgress | null>(
    () => simMasterRuntime.getLastLoadProgress?.() ?? null,
  );

  const { t } = useI18n();
  const recoveryShown = React.useRef(false);
  useEffect(() => {
    const messageKey = webGpuRecoveryMessageKey();
    if (!messageKey || recoveryShown.current || !bootDecision || shouldDisplaySplash(bootDecision, loadProgress)) return;
    recoveryShown.current = true;
    useAppStore.getState().pushToast('warning', t(messageKey), 7000, 'gpu:recovery');
  }, [bootDecision, loadProgress, t]);

  const handleOpenSystemPreferences = useCallback(() => {
    useAppStore.getState().openSystemPreferences();
  }, []);

  const handleAutoUpdateDesktop = useCallback(async () => {
    const st = useAppStore.getState();
    if (st.commands.downloadAndInstallDesktopUpdate) {
      await st.commands.downloadAndInstallDesktopUpdate();
      return;
    }
    const bridge =
      typeof window !== 'undefined'
        ? (window.simmasterDesktop as DesktopShellUpdateBridge | undefined)
        : undefined;
    await bridge?.downloadAndInstallUpdate?.();
  }, []);

  const handleManualDownloadDesktop = useCallback((releaseUrl: string) => {
    const targetUrl = releaseUrl || DEFAULT_DESKTOP_RELEASES_URL;
    const st = useAppStore.getState();
    if (st.commands.openDesktopManualDownload) {
      st.commands.openDesktopManualDownload(targetUrl);
      return;
    }
    const bridge =
      typeof window !== 'undefined'
        ? (window.simmasterDesktop as DesktopShellUpdateBridge | undefined)
        : undefined;
    if (bridge?.openManualDownload) {
      void bridge.openManualDownload(targetUrl);
      return;
    }
    if (typeof window !== 'undefined' && typeof window.open === 'function') {
      window.open(targetUrl, '_blank', 'noopener,noreferrer');
    }
  }, []);

  const handleDismissDesktopUpdate = useCallback(() => {
    useAppStore.getState().dismissDesktopUpdateBanner();
  }, []);

  const handleCancelDesktopHandoff = useCallback(() => {
    const st = useAppStore.getState();
    if (st.commands.cancelDesktopHandoff) {
      st.commands.cancelDesktopHandoff();
      return;
    }
    st.resetDesktopHandoff();
  }, []);

  const handleReclaimFromDesktop = useCallback(() => {
    const st = useAppStore.getState();
    if (st.commands.reclaimFromDesktop) {
      st.commands.reclaimFromDesktop();
      return;
    }
    st.resetDesktopHandoff();
  }, []);

  const handleRetryDesktopWakeup = useCallback(() => {
    const st = useAppStore.getState();
    const fn = st.commands.launchLocalEngine ?? st.commands.wakeupLocalEngine;
    if (fn) {
      void fn();
    }
  }, []);

  useEffect(() => bindDesktopRoomExit(setDesktopExit), []);

  useEffect(() => {
    if (connectionBlocked) useAppStore.getState().closeAllOverlays();
  }, [connectionBlocked]);

  useEffect(() => {
    const unsub = simMasterRuntime.subscribeLoadProgress(setLoadProgress);
    void simMasterRuntime.bootstrap();
    return unsub;
  }, []);

  // Warm main-menu sub-page chunks after initial paint so clicking 「开始比赛」/「加入比赛」/「系统设置」 is instant
  useEffect(() => {
    if (screen === 'arena') {
      void simMasterRuntime.multiplayer.stopLobbyDiscovery?.();
      return;
    }
    if (screen !== 'menu' || loadProgress?.isBlocking || desktopHandoffState.status !== 'idle') return;
    return scheduleMenuSubpagePreload(() => {
      void preloadMenuSubpages();
      void simMasterRuntime.multiplayer.startLobbyDiscovery();
    });
  }, [screen, loadProgress?.isBlocking, desktopHandoffState.status]);

  // Unified screen-aware ESC router strictly following visual z-index priority:
  // 1. Keybind capture (`[data-keybind-capturing="true"]`) always cancels capture first
  // 2. Blocking modals (`identityModal` z-60 > `settings` / `playerSettings` / `touchEditor` z-50)
  // 3. Floating popovers & windows (`top-chrome` z-48 > `HudRoomPanel` z-45)
  // 4. Non-modal HUD tools (`oscilloscope` / `vt13` z-40)
  // 5. Screen navigation (Main Menu: no-op; Sub-pages: back to Menu; Arena: open ArenaEscConfirmModal)
  useEffect(() => {
    let wasPointerLocked = Boolean(typeof document !== 'undefined' && document.pointerLockElement);
    let pointerLockReleasedAtMs = 0;
    let consumedByFloatingEvent: KeyboardEvent | null = null;

    const onPointerLockChange = () => {
      const nowLocked = Boolean(typeof document !== 'undefined' && document.pointerLockElement);
      if (wasPointerLocked && !nowLocked) {
        pointerLockReleasedAtMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      }
      wasPointerLocked = nowLocked;
    };

    const onEscapeCapture = (e: KeyboardEvent) => {
      if ((e.key !== 'Escape' && e.code !== 'Escape') || e.repeat || isEditableEventTarget(e.target)) {
        return;
      }
      if (typeof document !== 'undefined' && document.querySelector('[data-keybind-capturing="true"]')) {
        consumedByFloatingEvent = e;
        return;
      }

      const st = useAppStore.getState();

      const roomDialog = document.querySelector<HTMLDialogElement>('[data-room-dialog]');
      if (roomDialog && (roomDialog.dataset.roomDialog === 'exit' || st.desktopHandoffState.status === 'idle')) {
        if (roomDialog.querySelector(TOP_POPOVER_SELECTOR)) {
          consumedByFloatingEvent = e;
          return;
        }
        e.preventDefault();
        e.stopImmediatePropagation();
        const cancel = roomDialog.querySelector<HTMLButtonElement>('[data-room-exit-cancel]');
        if (cancel) cancel.click();
        else if (st.openOverlays.identityModal) st.closeOverlay('identityModal');
        else if (st.openOverlays.settings) st.closeOverlay('settings');
        return;
      }

      // Priority 0: z-[120] Desktop handoff overlay blocks ESC from leaking into arena/menu modals
      if (st.desktopHandoffState.status !== 'idle') {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (
          st.desktopHandoffState.status === 'requesting' ||
          st.desktopHandoffState.status === 'not-installed-fallback'
        ) {
          handleCancelDesktopHandoff();
        }
        return;
      }

      // Priority 0.5: z-[95] SettlementOverlay closes strictly via ESC without leaking to lower modals or ArenaEscConfirmModal
      if (typeof document !== 'undefined' && document.querySelector('[data-settlement-overlay]')) {
        consumedByFloatingEvent = e;
        return;
      }

      // Priority 1: z-[60] IdentityModal
      if (st.openOverlays.identityModal) {
        e.preventDefault();
        e.stopImmediatePropagation();
        st.closeOverlay('identityModal');
        return;
      }

      // Priority 2: z-50 blocking modals (yield only if SystemPreferencesPage's own top popover is open)
      if (st.openOverlays.settings) {
        if (
          st.settingsOverlayMode === 'system-preferences' &&
          typeof document !== 'undefined' &&
          document.querySelector(SYSTEM_PAGE_POPOVER_SELECTOR)
        ) {
          consumedByFloatingEvent = e;
          return;
        }
        e.preventDefault();
        e.stopImmediatePropagation();
        st.closeOverlay('settings');
        return;
      }
      if (st.openOverlays.playerSettings) {
        e.preventDefault();
        e.stopImmediatePropagation();
        st.closeOverlay('playerSettings');
        return;
      }
      if (st.openOverlays.touchEditor) {
        e.preventDefault();
        e.stopImmediatePropagation();
        st.closeOverlay('touchEditor');
        return;
      }

      // Priority 3: z-[45]..z-[48] floating popovers, BigMap, HUD supply modals & scoreboard popups
      if (typeof document !== 'undefined' && document.querySelector(FLOATING_DISMISSIBLE_SELECTOR)) {
        consumedByFloatingEvent = e;
        return;
      }

      // Priority 4: z-40 non-blocking diagnostic windows
      if (st.openOverlays.positionIndicators) {
        e.preventDefault();
        e.stopImmediatePropagation();
        st.closeOverlay('positionIndicators');
        return;
      }
      if (st.openOverlays.oscilloscope) {
        e.preventDefault();
        e.stopImmediatePropagation();
        st.closeOverlay('oscilloscope');
        return;
      }
      if (st.openOverlays.vt13) {
        e.preventDefault();
        e.stopImmediatePropagation();
        st.closeOverlay('vt13');
        return;
      }

      // Yield to Stage-1 pointer capture release before opening ArenaEscConfirmModal
      if (
        typeof document !== 'undefined' &&
        (Boolean(document.pointerLockElement) ||
          Boolean(document.querySelector('[data-pointer-captured="true"]')))
      ) {
        consumedByFloatingEvent = e;
        return;
      }

      if (st.screen === 'menu') {
        e.stopImmediatePropagation();
        return;
      }

      if (st.screen === 'solo-setup') {
        e.preventDefault();
        e.stopImmediatePropagation();
        st.setScreen('menu');
        return;
      }

      if (st.screen === 'lobby') {
        const subModal =
          typeof document !== 'undefined'
            ? document.querySelector<HTMLElement>('.fixed.inset-0.z-50')
            : null;
        if (subModal) {
          const closeBtn = subModal.querySelector<HTMLButtonElement>('button[aria-label]');
          if (closeBtn) {
            e.preventDefault();
            e.stopImmediatePropagation();
            closeBtn.click();
          }
          return;
        }
        e.preventDefault();
        e.stopImmediatePropagation();
        st.setScreen('menu');
        return;
      }

      if (st.screen === 'room') {
        const subModal =
          typeof document !== 'undefined'
            ? document.querySelector<HTMLElement>('.fixed.inset-0.z-50')
            : null;
        if (subModal) {
          const closeBtn = subModal.querySelector<HTMLButtonElement>('button[aria-label]');
          if (closeBtn) {
            e.preventDefault();
            e.stopImmediatePropagation();
            closeBtn.click();
          }
          return;
        }
        e.stopImmediatePropagation();
      }
    };

    const onEscapeBubble = (e: KeyboardEvent) => {
      if (
        (e.key !== 'Escape' && e.code !== 'Escape') ||
        e.repeat ||
        e.defaultPrevented ||
        e === consumedByFloatingEvent ||
        isEditableEventTarget(e.target)
      ) {
        return;
      }
      const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (
        pointerLockReleasedAtMs > 0 &&
        nowMs - pointerLockReleasedAtMs < POINTER_LOCK_ESCAPE_COOLDOWN_MS
      ) {
        pointerLockReleasedAtMs = 0;
        e.preventDefault();
        return;
      }
      if (
        typeof document !== 'undefined' &&
        (Boolean(document.pointerLockElement) ||
          Boolean(document.querySelector('[data-pointer-captured="true"]')))
      ) {
        return;
      }
      const st = useAppStore.getState();
      if (st.screen !== 'arena') return;
      if (
        st.openOverlays.settings ||
        st.openOverlays.playerSettings ||
        st.openOverlays.oscilloscope ||
        st.openOverlays.positionIndicators ||
        st.openOverlays.vt13 ||
        st.openOverlays.identityModal ||
        st.openOverlays.touchEditor
      ) {
        return;
      }
      if (
        typeof document !== 'undefined' &&
        document.querySelector(`${FLOATING_DISMISSIBLE_SELECTOR}, [data-keybind-capturing="true"]`)
      ) {
        return;
      }
      e.preventDefault();
      st.openArenaEscModal();
    };

    window.addEventListener('keydown', onEscapeCapture, true);
    window.addEventListener('keydown', onEscapeBubble);
    if (typeof document !== 'undefined') {
      document.addEventListener('pointerlockchange', onPointerLockChange);
    }
    return () => {
      window.removeEventListener('keydown', onEscapeCapture, true);
      window.removeEventListener('keydown', onEscapeBubble);
      if (typeof document !== 'undefined') {
        document.removeEventListener('pointerlockchange', onPointerLockChange);
      }
    };
  }, [handleCancelDesktopHandoff]);

  const showNonBlockingSwitchBar = Boolean(loadProgress && !loadProgress.isBlocking);
  const showSplash = shouldDisplaySplash(bootDecision, loadProgress);
  const progressInset = useBottomOverlayInset('progress');
  const hidePreArenaLayerForSystemPrefs =
    openOverlays.settings && settingsOverlayMode === 'system-preferences';
  const showDesktopUpdateBanner =
    screen === 'menu' &&
    !hidePreArenaLayerForSystemPrefs &&
    Boolean(desktopUpdateState) &&
    !desktopUpdateState?.dismissed &&
    (desktopUpdateState?.mode === 'web-desktop-outdated' ||
      desktopUpdateState?.status === 'update-available');

  const sharedOverlayOpen = hidePreArenaLayerForSystemPrefs || openOverlays.identityModal || desktopHandoffState.status !== 'idle';
  const sharedOverlays = (
    <Suspense fallback={null}>
      {openOverlays.settings && <SettingsOverlay isOpen onClose={() => closeOverlay('settings')} />}
      {openOverlays.identityModal && <IdentityModal />}
      {/* Global Web -> Desktop Launch / Parked Overlay */}
      {desktopHandoffState.status !== 'idle' && (
        <DesktopHandoffOverlay
          status={desktopHandoffState.status}
          onCancel={handleCancelDesktopHandoff}
          onReturnToMenu={handleReclaimFromDesktop}
          onRetryWakeup={handleRetryDesktopWakeup}
          onContinueWeb={handleCancelDesktopHandoff}
          onDownloadDesktop={() => handleManualDownloadDesktop(DEFAULT_DESKTOP_RELEASES_URL)}
        />
      )}
    </Suspense>
  );

  return (
    <div className="relative w-full h-full overflow-hidden bg-[#05080d] text-slate-100">
      {/* Layer 0: Persistent Live 3D Arena Canvas (OrbitMenu behind menus, Full Gameplay in Arena) */}
      <ArenaViewport
        blockingSplash={showSplash}
        assetProgressVisible={showNonBlockingSwitchBar}
        roomDialogOpen={roomDialogOpen}
      />

      {/* Layer 10: Pre-Arena Native Views Transparently Mounted Over Live 3D Arena */}
      {screen !== 'arena' && !hidePreArenaLayerForSystemPrefs && (
        <div className="relative z-10 w-full h-full pointer-events-auto">
          {screen === 'menu' && <MainMenuPanel onOpenSettings={handleOpenSystemPreferences} readSplashText={readCoreText} />}
          <Suspense fallback={null}>
            {screen === 'solo-setup' && <SoloSetupPanel />}
            {(screen === 'lobby' || screen === 'room') && <UnifiedMultiplayerLobby />}
          </Suspense>
        </div>
      )}

      {/* Desktop Release Auto-Update / Web Outdated-Desktop Notice Banner on Main Menu */}
      {showDesktopUpdateBanner && desktopUpdateState && (
        <div className="fixed right-4 top-28 sm:top-32 md:top-[62px] min-[1360px]:left-1/2 min-[1360px]:-translate-x-1/2 z-[42] w-[min(560px,calc(100vw-2rem))] md:w-[min(560px,calc(100vw-26rem))] pointer-events-auto">
          <DesktopUpdateBanner
            updateInfo={
              desktopUpdateState.mode === 'desktop-release'
                ? {
                    status: 'update-available',
                    currentVersion: desktopUpdateState.currentVersion,
                    latestVersion: desktopUpdateState.latestVersion,
                    tagName: desktopUpdateState.tagName,
                    releaseUrl: desktopUpdateState.releaseUrl,
                    releaseNotes: desktopUpdateState.releaseNotes,
                    assetName: desktopUpdateState.assetName,
                    assetUrl: desktopUpdateState.assetUrl,
                    assetSizeBytes: desktopUpdateState.assetSizeBytes,
                    sha256Url: desktopUpdateState.sha256Url,
                  }
                : null
            }
            desktopOutdated={
              desktopUpdateState.mode === 'web-desktop-outdated'
                ? {
                    desktopVersion: desktopUpdateState.currentVersion,
                    latestVersion: desktopUpdateState.latestVersion || APP_BUILD_VERSION,
                    releaseUrl: desktopUpdateState.releaseUrl,
                    releaseNotes: desktopUpdateState.releaseNotes,
                  }
                : null
            }
            progress={
              desktopUpdateState.mode === 'desktop-release'
                ? {
                    stage: desktopUpdateState.stage ?? 'idle',
                    downloadedBytes: desktopUpdateState.downloadedBytes,
                    totalBytes: desktopUpdateState.totalBytes,
                    percent: desktopUpdateState.percent,
                    bytesPerSec: desktopUpdateState.bytesPerSec,
                    errorMessage: desktopUpdateState.errorMessage,
                  }
                : null
            }
            onAutoUpdate={
              desktopUpdateState.mode === 'desktop-release' ? handleAutoUpdateDesktop : undefined
            }
            onManualDownload={handleManualDownloadDesktop}
            onDismiss={handleDismissDesktopUpdate}
          />
        </div>
      )}

      {/* Seamless Single-Controller Lease Takeover Banner */}
      <ControlLeaseBanner />

      {/* Global Overlays & Diagnostics */}
      {!roomDialogOpen && sharedOverlays}
      <Suspense fallback={null}>
        {(openOverlays.vt13 || isMcuVt13DockEligible) && showRobotTools && <Vt13Overlay />}
        {openOverlays.oscilloscope && showRobotTools && <OscilloscopeOverlay />}
        {openOverlays.positionIndicators && showRobotTools && <PositionIndicatorsOverlay />}
        {openOverlays.touchEditor && (
          <TouchLayoutEditor
            open={openOverlays.touchEditor}
            onClose={() => closeOverlay('touchEditor')}
          />
        )}
      </Suspense>

      {/* Native-Styled SplashView (strictly skipped on zero-splash cache-hit browser refreshes!) */}
      <SplashView
        progress={loadProgress}
        bootDecision={bootDecision}
        updateReason={
          bootDecision?.mode === 'full-reload-updated'
            ? '检测到资源更新，正在同步最新素材'
            : undefined
        }
        onCancel={() => simMasterRuntime.cancelActiveAssetLoad()}
        onRetry={() => window.location.reload()}
      />

      {/* Non-Blocking Stage 2 Mid-Match Arena Hot-Switch Progress Pill */}
      {showNonBlockingSwitchBar && (
        <AssetLoadingOverlay
          className={progressInset}
          progress={loadProgress}
          onCancel={() => simMasterRuntime.cancelActiveAssetLoad()}
        />
      )}

      {/* Ray Tracing Renderer Startup & Shader Compilation Progress Overlay */}
      {!showSplash && !showNonBlockingSwitchBar && <RayTracingStartupOverlay />}

      {/* Global Toast Notifications (in-arena gameplay toasts are hosted by ArenaHudRoot's unified under-gold stack) */}
      {desktopExit ? (
        <RoomBlockingDialog blocker={{ exit: desktopExit }} />
      ) : blockingReason ? (
        <RoomBlockingDialog blocker={{ reason: blockingReason }}>
          {sharedOverlayOpen && sharedOverlays}
        </RoomBlockingDialog>
      ) : (
        <ToastStack
          hideInArena={!openOverlays.settings && !openOverlays.identityModal}
          className={showNonBlockingSwitchBar && screen !== 'arena' ? '-translate-y-24' : undefined}
        />
      )}
    </div>
  );
}

export function App() {
  const language = useAppStore((s) => s.language);
  const setLanguage = useAppStore((s) => s.setLanguage);

  return (
    <I18nProvider language={language} onLanguageChange={setLanguage} loadDictionary={loadCoreDictionary}>
      <SimMasterShell />
    </I18nProvider>
  );
}

import React, { useCallback, useEffect, useState } from 'react';
import type { AssetLoadProgress } from '@/contracts';
import { I18nProvider } from '@/i18n';
import { AssetLoadingOverlay } from '@/assets';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { useAppStore } from '@/store';
import { ControlLeaseBanner, ToastStack } from '@/ui/common';
import {
  IdentityModal,
  MainMenuPanel,
  OscilloscopeOverlay,
  SettingsOverlay,
  SoloSetupPanel,
  SplashView,
  UnifiedMultiplayerLobby,
  Vt13Overlay,
} from '@/ui/panels';
import { TouchLayoutEditor } from '@/ui/mobile';
import { ArenaViewport } from '@/ui/ArenaViewport';

const TOP_POPOVER_SELECTOR =
  '[data-quick-graphics-popover], [data-quick-sim-popover], [data-quick-audio-popover]';

const FLOATING_DISMISSIBLE_SELECTOR =
  `${TOP_POPOVER_SELECTOR}, [data-mesh-topology-window], [data-room-popover], [data-official-aux-panel="map"], [data-hud-modal], [data-robot-context-menu], [data-value-editor-popup], [data-round-editor-popup]`;

const SYSTEM_PAGE_POPOVER_SELECTOR =
  '[data-system-preferences-page] [data-quick-graphics-popover], [data-system-preferences-page] [data-quick-sim-popover], [data-system-preferences-page] [data-quick-audio-popover]';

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

function SimMasterShell() {
  const screen = useAppStore((s) => s.screen);
  const openOverlays = useAppStore((s) => s.openOverlays);
  const settingsOverlayMode = useAppStore((s) => s.settingsOverlayMode);
  const bootDecision = useAppStore((s) => s.bootDecision);
  const closeOverlay = useAppStore((s) => s.closeOverlay);
  const [loadProgress, setLoadProgress] = useState<AssetLoadProgress | null>(() =>
    simMasterRuntime.getLastLoadProgress?.() ?? null,
  );

  const handleOpenSystemPreferences = useCallback(() => {
    useAppStore.getState().openSystemPreferences();
  }, []);

  useEffect(() => {
    const unsub = simMasterRuntime.subscribeLoadProgress(setLoadProgress);
    void simMasterRuntime.bootstrap();
    return unsub;
  }, []);

  // Unified screen-aware ESC router strictly following visual z-index priority:
  // 1. Keybind capture (`[data-keybind-capturing="true"]`) always cancels capture first
  // 2. Blocking modals (`identityModal` z-60 > `settings` / `playerSettings` / `touchEditor` z-50)
  // 3. Floating popovers & windows (`top-chrome` z-48 > `MeshTopologyWindow` z-46 > `HudRoomPanel` z-45)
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
  }, []);

  const showNonBlockingSwitchBar = Boolean(loadProgress && !loadProgress.isBlocking);
  const hidePreArenaLayerForSystemPrefs =
    openOverlays.settings && settingsOverlayMode === 'system-preferences';

  return (
    <div className="relative w-full h-full overflow-hidden bg-[#070B12] text-slate-100">
      {/* Layer 0: Persistent Live 3D Arena Canvas (OrbitMenu behind menus, Full Gameplay in Arena) */}
      <ArenaViewport />

      {/* Layer 10: Pre-Arena Native Views Transparently Mounted Over Live 3D Arena */}
      {screen !== 'arena' && !hidePreArenaLayerForSystemPrefs && (
        <div className="relative z-10 w-full h-full pointer-events-auto">
          {screen === 'menu' && <MainMenuPanel onOpenSettings={handleOpenSystemPreferences} />}
          {screen === 'solo-setup' && <SoloSetupPanel />}
          {(screen === 'lobby' || screen === 'room') && <UnifiedMultiplayerLobby />}
        </div>
      )}

      {/* Seamless Single-Controller Lease Takeover Banner */}
      <ControlLeaseBanner />

      {/* Global Overlays & Diagnostics */}
      {openOverlays.settings && (
        <SettingsOverlay
          isOpen={openOverlays.settings}
          onClose={() => closeOverlay('settings')}
        />
      )}
      {openOverlays.identityModal && <IdentityModal />}
      {openOverlays.vt13 && <Vt13Overlay />}
      {openOverlays.oscilloscope && <OscilloscopeOverlay />}
      <TouchLayoutEditor
        open={openOverlays.touchEditor}
        onClose={() => closeOverlay('touchEditor')}
      />

      {/* Native-Styled SplashView (strictly skipped on zero-splash cache-hit browser refreshes!) */}
      <SplashView
        progress={loadProgress}
        bootDecision={bootDecision}
        updateReason={
          bootDecision?.mode === 'full-reload-updated'
            ? '检测到版本或云端资源更新，正在同步最新资源包'
            : undefined
        }
        onCancel={() => simMasterRuntime.cancelActiveAssetLoad()}
      />

      {/* Non-Blocking Stage 2 Mid-Match Arena Hot-Switch Progress Pill */}
      {showNonBlockingSwitchBar && (
        <AssetLoadingOverlay
          progress={loadProgress}
          onCancel={() => simMasterRuntime.cancelActiveAssetLoad()}
        />
      )}

      {/* Global Toast Notifications */}
      <ToastStack />
    </div>
  );
}

export function App() {
  const language = useAppStore((s) => s.language);
  const setLanguage = useAppStore((s) => s.setLanguage);

  return (
    <I18nProvider language={language} onLanguageChange={setLanguage}>
      <SimMasterShell />
    </I18nProvider>
  );
}

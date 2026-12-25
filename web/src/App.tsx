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

export const OPEN_SETTINGS_EXPANDED_EVENT = 'simmaster:open-settings-expanded';

const TOP_POPOVER_SELECTOR =
  '[data-quick-graphics-popover], [data-quick-sim-popover], [data-quick-audio-popover]';

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function SimMasterShell() {
  const screen = useAppStore((s) => s.screen);
  const openOverlays = useAppStore((s) => s.openOverlays);
  const bootDecision = useAppStore((s) => s.bootDecision);
  const closeOverlay = useAppStore((s) => s.closeOverlay);
  const [loadProgress, setLoadProgress] = useState<AssetLoadProgress | null>(null);

  const handleOpenSystemPreferences = useCallback(() => {
    const st = useAppStore.getState();
    st.setSettingsTab('system');
    st.openOverlay('settings');
  }, []);

  useEffect(() => {
    const unsub = simMasterRuntime.subscribeLoadProgress(setLoadProgress);
    void simMasterRuntime.bootstrap();
    return unsub;
  }, []);

  useEffect(() => {
    const onDirectOpen = () => handleOpenSystemPreferences();
    window.addEventListener(OPEN_SETTINGS_EXPANDED_EVENT, onDirectOpen);
    return () => window.removeEventListener(OPEN_SETTINGS_EXPANDED_EVENT, onDirectOpen);
  }, [handleOpenSystemPreferences]);

  // Unified screen-aware ESC router:
  // - Main Menu: ESC does NOTHING (blocks ArenaViewport's InputAdapter from opening settings)
  // - Create Room / Join Match / Standalone System Page: ESC cleanly returns to Main Menu
  // - Inside Arena: 1st ESC (when no other modal is open) opens ArenaEscConfirmModal; 2nd ESC dismisses it
  useEffect(() => {
    const onEscapeCapture = (e: KeyboardEvent) => {
      if ((e.key !== 'Escape' && e.code !== 'Escape') || e.repeat || isEditableEventTarget(e.target)) {
        return;
      }
      if (typeof document !== 'undefined' && document.querySelector(TOP_POPOVER_SELECTOR)) {
        return;
      }

      const st = useAppStore.getState();

      if (st.openOverlays.identityModal) {
        e.preventDefault();
        e.stopImmediatePropagation();
        st.closeOverlay('identityModal');
        return;
      }
      if (st.openOverlays.settings) {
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
      if (st.openOverlays.touchEditor) {
        e.preventDefault();
        e.stopImmediatePropagation();
        st.closeOverlay('touchEditor');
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
        isEditableEventTarget(e.target)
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
        document.querySelector(`${TOP_POPOVER_SELECTOR}, [data-mesh-topology-window]`)
      ) {
        return;
      }
      e.preventDefault();
      st.openOverlay('settings');
    };

    window.addEventListener('keydown', onEscapeCapture, true);
    window.addEventListener('keydown', onEscapeBubble);
    return () => {
      window.removeEventListener('keydown', onEscapeCapture, true);
      window.removeEventListener('keydown', onEscapeBubble);
    };
  }, []);

  const showNonBlockingSwitchBar = Boolean(loadProgress && !loadProgress.isBlocking);

  return (
    <div className="relative w-full h-full overflow-hidden bg-[#070B12] text-slate-100">
      {/* Layer 0: Persistent Live 3D Arena Canvas (OrbitMenu behind menus, Full Gameplay in Arena) */}
      <ArenaViewport />

      {/* Layer 10: Pre-Arena Native Views Transparently Mounted Over Live 3D Arena */}
      {screen !== 'arena' && (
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

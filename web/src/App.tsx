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

function SimMasterShell() {
  const screen = useAppStore((s) => s.screen);
  const openOverlays = useAppStore((s) => s.openOverlays);
  const bootDecision = useAppStore((s) => s.bootDecision);
  const closeOverlay = useAppStore((s) => s.closeOverlay);
  const openOverlay = useAppStore((s) => s.openOverlay);
  const [loadProgress, setLoadProgress] = useState<AssetLoadProgress | null>(null);
  const [settingsExpandedOnOpen, setSettingsExpandedOnOpen] = useState(false);

  const handleOpenSettingsExpanded = useCallback(() => {
    setSettingsExpandedOnOpen(true);
    const st = useAppStore.getState();
    st.setSettingsTab('graphics');
    st.openOverlay('settings');
  }, []);

  useEffect(() => {
    const unsub = simMasterRuntime.subscribeLoadProgress(setLoadProgress);
    void simMasterRuntime.bootstrap();
    return unsub;
  }, []);

  useEffect(() => {
    if (!openOverlays.settings) {
      setSettingsExpandedOnOpen(false);
    }
  }, [openOverlays.settings]);

  useEffect(() => {
    const onDirectOpen = () => handleOpenSettingsExpanded();
    window.addEventListener(OPEN_SETTINGS_EXPANDED_EVENT, onDirectOpen);
    return () => window.removeEventListener(OPEN_SETTINGS_EXPANDED_EVENT, onDirectOpen);
  }, [handleOpenSettingsExpanded]);

  const showNonBlockingSwitchBar = Boolean(loadProgress && !loadProgress.isBlocking);

  return (
    <div className="relative w-full h-full overflow-hidden bg-[#070B12] text-slate-100">
      {/* Layer 0: Persistent Live 3D Arena Canvas (OrbitMenu behind menus, Full Gameplay in Arena) */}
      <ArenaViewport />

      {/* Layer 10: Pre-Arena Native Views Transparently Mounted Over Live 3D Arena */}
      {screen !== 'arena' && (
        <div className="relative z-10 w-full h-full pointer-events-auto">
          {screen === 'menu' && <MainMenuPanel onOpenSettings={handleOpenSettingsExpanded} />}
          {screen === 'solo-setup' && <SoloSetupPanel />}
          {(screen === 'lobby' || screen === 'room') && <UnifiedMultiplayerLobby />}
        </div>
      )}

      {/* Seamless Single-Controller Lease Takeover Banner */}
      <ControlLeaseBanner />

      {/* Global Overlays & Diagnostics */}
      {openOverlays.settings && (
        <SettingsOverlay
          key={settingsExpandedOnOpen ? 'settings-expanded' : 'settings-rail'}
          isOpen={openOverlays.settings}
          defaultExpanded={settingsExpandedOnOpen}
          onClose={() => {
            setSettingsExpandedOnOpen(false);
            closeOverlay('settings');
          }}
          onOpenPlayerSettings={() => {
            setSettingsExpandedOnOpen(false);
            closeOverlay('settings');
            openOverlay('playerSettings');
          }}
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

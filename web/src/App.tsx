import React, { useEffect, useState } from 'react';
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
  UnifiedMultiplayerLobby,
  Vt13Overlay,
} from '@/ui/panels';
import { TouchLayoutEditor } from '@/ui/mobile';
import { ArenaViewport } from '@/ui/ArenaViewport';

function SimMasterShell() {
  const screen = useAppStore((s) => s.screen);
  const openOverlays = useAppStore((s) => s.openOverlays);
  const closeOverlay = useAppStore((s) => s.closeOverlay);
  const [loadProgress, setLoadProgress] = useState<AssetLoadProgress | null>(null);

  useEffect(() => {
    const unsub = simMasterRuntime.subscribeLoadProgress(setLoadProgress);
    void simMasterRuntime.bootstrap();
    return unsub;
  }, []);

  return (
    <div className="relative w-full h-full overflow-hidden bg-[#070B12] text-slate-100">
      {/* Active Screen */}
      {screen === 'menu' && <MainMenuPanel />}
      {screen === 'solo-setup' && <SoloSetupPanel />}
      {(screen === 'lobby' || screen === 'room') && <UnifiedMultiplayerLobby />}
      {screen === 'arena' && <ArenaViewport />}

      {/* Seamless Single-Controller Lease Takeover Banner */}
      <ControlLeaseBanner />

      {/* Global Overlays & Debug Tools */}
      {openOverlays.settings && <SettingsOverlay />}
      {openOverlays.identityModal && <IdentityModal />}
      {openOverlays.vt13 && <Vt13Overlay />}
      {openOverlays.oscilloscope && <OscilloscopeOverlay />}
      <TouchLayoutEditor
        open={openOverlays.touchEditor}
        onClose={() => closeOverlay('touchEditor')}
      />

      {/* Stage 0 Launch Animation & Stage 2 Non-Blocking Hot-Switch Asset Progress */}
      <AssetLoadingOverlay
        progress={loadProgress}
        onCancel={() => simMasterRuntime.cancelActiveAssetLoad()}
      />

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

/// <reference types="vite/client" />

declare global {
  const __SIMMASTER_BUILD_VERSION__: string | undefined;
  const __SIMMASTER_BUILD_ID__: string | undefined;

  interface Window {
    __SIMMASTER_DIAG__?: {
      getState: () => unknown;
      enterArena: (arenaId: string, profileId?: string, robotId?: number) => Promise<void>;
      setCameraMode?: (mode: number) => void;
      openOverlay: (id: string) => void;
      closeOverlay: (id: string) => void;
      setScreen: (screen: string) => void;
      toggleAimbotPreview: (enabled?: boolean) => void;
      switchRenderBackend: (id: string) => Promise<void>;
      exportLogsPreview: () => Promise<{ sizeBytes: number; files: string[] }>;
      getAssetCacheSummary: () => Promise<unknown>;
      triggerTestSlowdown: (enabled: boolean) => void;
      verifyIdentityRoundTrip: (name: string) => Promise<{ publicPlayerId: string; importedId: string; matched: boolean }>;
    };
  }
}

export {};

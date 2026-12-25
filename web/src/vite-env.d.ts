/// <reference types="vite/client" />

declare global {
  interface Window {
    __SIMMASTER_DIAG__?: {
      getState: () => unknown;
      enterArena: (arenaId: string, profileId?: string, robotId?: number) => Promise<void>;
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

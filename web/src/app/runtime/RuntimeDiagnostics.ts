import type { ArenaId, CameraMode, RenderBackendId } from '@/contracts';
import type { AssetManager } from '@/assets';
import { identityService } from '@/identity';
import type { WebLocalSession } from '@/sim';
import { useAppStore } from '@/store';
import type { LocalEngineBridge } from './LocalEngineBridge';
import type { StartSoloCommandParams } from './RuntimeCommandRegistrar';

export interface RuntimeDiagnosticsDeps {
  session: WebLocalSession;
  assets: AssetManager;
  engineBridge: LocalEngineBridge;
  startSoloSession: (params: StartSoloCommandParams) => Promise<void>;
  setTestSlowdownEnabled: (enabled: boolean) => void;
}

/**
 * Installs read-only & automation diagnostic hooks on `window.__SIMMASTER_DIAG__`
 * for E2E parity audits without cluttering `SimMasterRuntime`.
 */
export function installRuntimeDiagnostics(deps: RuntimeDiagnosticsDeps): void {
  if (typeof window === 'undefined') return;

  window.__SIMMASTER_DIAG__ = {
    getState: () => {
      const s = useAppStore.getState();
      return {
        screen: s.screen,
        arenaId: s.arenaId,
        venueId: s.venueId,
        cameraMode: s.cameraMode,
        bootDecision: s.bootDecision?.mode ?? null,
        selectedProfileId: s.selectedProfileId,
        selectedRobotId: s.selectedRobotId,
        activeRenderBackendId: s.activeRenderBackendId,
        renderStats: s.renderStats,
        perfStats: s.perfStats,
        capabilities: s.capabilities,
        identity: s.identity
          ? { publicPlayerId: s.identity.publicPlayerId, displayName: s.identity.displayName }
          : null,
        previewAimbotCamera: s.renderQuality.previewAimbotCamera,
        openOverlays: s.openOverlays,
        matchStage: s.matchSnapshot?.stage ?? null,
        localRobotHp:
          s.matchSnapshot?.robots.find((r) => r.robotId === s.selectedRobotId)?.hp ?? null,
        autoAimTelemetry: deps.session.getAutoAimTelemetry(),
      };
    },

    enterArena: async (arenaId: string, profileId?: string, robotId = 3) => {
      const st = useAppStore.getState();
      const resolvedProfileId =
        profileId ?? st.selectedProfileId ?? st.robotCatalog[0]?.profileId ?? '';
      await deps.startSoloSession({
        arenaId: arenaId as ArenaId,
        venueId: arenaId === 'rmuc2027_7v7' ? 'default_studio' : 'none',
        profileId: resolvedProfileId,
        robotId,
        team: robotId <= 0 ? 'spectator' : robotId >= 100 ? 'blue' : 'red',
        controlSource: 'direct',
      });
    },

    setCameraMode: (mode: number) => {
      const clamped = Math.max(1, Math.min(5, Math.round(mode))) as CameraMode;
      deps.session.setCameraMode(clamped);
      useAppStore.getState().setCameraMode(clamped);
    },

    openOverlay: (id: string) => {
      useAppStore.getState().openOverlay(id as never);
    },

    closeOverlay: (id: string) => {
      useAppStore.getState().closeOverlay(id as never);
    },

    setScreen: (screen: string) => {
      useAppStore.getState().setScreen(screen as never);
    },

    toggleAimbotPreview: (enabled?: boolean) => {
      const cur = useAppStore.getState().renderQuality.previewAimbotCamera;
      useAppStore.getState().patchRenderQuality({
        previewAimbotCamera: enabled !== undefined ? enabled : !cur,
      });
    },

    switchRenderBackend: async (id: string) => {
      await deps.engineBridge.switchRenderBackend(id as RenderBackendId);
    },

    exportLogsPreview: async () => {
      const res = await deps.engineBridge.exportDiagnosticLogs({
        autoDownload: false,
        notifyToast: false,
      });
      return { sizeBytes: res?.sizeBytes ?? 0, files: res?.files ?? [] };
    },

    getAssetCacheSummary: () => deps.assets.getCacheSummary(),

    triggerTestSlowdown: (enabled: boolean) => {
      deps.setTestSlowdownEnabled(enabled);
    },

    verifyIdentityRoundTrip: async (name: string) => {
      const created = await identityService.createIdentity(name);
      const imported = await identityService.importIdentityCode(created.identityCode);
      useAppStore.getState().setIdentity(imported);
      return {
        publicPlayerId: created.publicPlayerId,
        importedId: imported.publicPlayerId,
        matched: created.publicPlayerId === imported.publicPlayerId,
      };
    },
  };
}

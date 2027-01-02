import {
  exposureEvToMs,
  exposureMsToEv,
  type CameraImagingPreset,
  type GpuAdapterInfo,
  type RenderBackendId,
  type RenderQualityConfig,
  type RenderStats,
} from '@/contracts';
import { displayRenderQuality, patchUserPreferences, readUserPreferences } from '@/app/UserPreferencesStore';
import { logUserAction } from '@/logging';
import { normalizeAutoAimFovDeg } from '@/sim/autoaim/AutoAimProjection';
import type { AppStoreData, CreateActions } from './appState';

export interface RenderActions {
  setHandheld: (handheld: boolean) => void;
  setRenderQuality: (quality: RenderQualityConfig) => void;
  patchRenderQuality: (patch: Partial<RenderQualityConfig>) => void;
  patchMainImaging: (patch: Partial<CameraImagingPreset>) => void;
  patchAimbotImaging: (patch: Partial<CameraImagingPreset>) => void;
  /** Live one-way sync from external GenICam / UVC camera registers (does not overwrite persisted preferences). */
  applyCameraLiveImaging: (patch: {
    exposureMs: number;
    gainDb: number;
    autoExposure: boolean;
    exposureEv?: number;
  }) => void;
  togglePreviewAimbotCamera: () => void;
  setActiveRenderBackendId: (backendId: RenderBackendId) => void;
  requestRenderBackendSwitch: (backendId: RenderBackendId) => void;
  rebuildRenderContext: () => void;
  setRenderStarting: (starting: boolean) => void;
  setRenderStats: (stats: RenderStats) => void;
  setAvailableGpus: (gpus: GpuAdapterInfo[]) => void;
  setAutoAimFovPreviewDeg: (deg: number | null) => void;
}

function qualityPatch(state: AppStoreData, renderQuality: RenderQualityConfig) {
  const rebuild = state.activeRenderBackendId === 'render-shm' &&
    state.renderQuality.selectedAdapterId !== renderQuality.selectedAdapterId;
  return { renderQuality, renderContextRevision: state.renderContextRevision + (rebuild ? 1 : 0) };
}

export const createRenderActions: CreateActions<RenderActions> = (set, get) => ({
  setHandheld: (handheld) => {
    const state = get();
    if (state.handheld === handheld) return;
    const renderQuality = displayRenderQuality(handheld, readUserPreferences());
    set({
      handheld,
      ...qualityPatch(state, renderQuality),
      openOverlays: {
        ...state.openOverlays, touchEditor: false,
        ...(handheld && { vt13: false, oscilloscope: false, positionIndicators: false }),
      },
    });
    get().commands.applyRenderQuality?.(renderQuality);
  },

  setRenderQuality: (renderQuality) => {
    const state = get();
    const prevPreset = state.renderQuality.preset;
    set(qualityPatch(state, renderQuality));
    patchUserPreferences(state.handheld ? { mobileRenderQuality: renderQuality } : { renderQuality });
    get().commands.applyRenderQuality?.(renderQuality);
    if (renderQuality.preset !== prevPreset) {
      logUserAction('render.preset', { from: prevPreset, to: renderQuality.preset });
    }
  },

  patchRenderQuality: (patch) => {
    const current = get().renderQuality;
    let next: RenderQualityConfig = { ...current, ...patch };
    if (patch.aimbotExposureMs !== undefined && !patch.aimbotImaging) {
      const syncedEv = exposureMsToEv(patch.aimbotExposureMs);
      next = {
        ...next,
        aimbotExposureMs: patch.aimbotExposureMs,
        aimbotImaging: {
          ...next.aimbotImaging,
          exposureEv: syncedEv,
          exposureMs: patch.aimbotExposureMs,
        },
      };
    }
    get().setRenderQuality(next);
  },

  patchMainImaging: (patch) => {
    const current = get().renderQuality;
    const next: RenderQualityConfig = {
      ...current,
      mainImaging: { ...current.mainImaging, ...patch },
    };
    get().setRenderQuality(next);
  },

  patchAimbotImaging: (patch) => {
    const current = get().renderQuality;
    const nextAimbot: CameraImagingPreset = { ...current.aimbotImaging, ...patch };
    let nextMs =
      current.aimbotExposureMs ??
      nextAimbot.exposureMs ??
      exposureEvToMs(nextAimbot.exposureEv);
    if (patch.exposureMs !== undefined && patch.exposureEv === undefined) {
      nextAimbot.exposureEv = exposureMsToEv(patch.exposureMs);
      nextAimbot.exposureMs = patch.exposureMs;
      nextMs = patch.exposureMs;
    } else if (patch.exposureEv !== undefined && patch.exposureMs === undefined) {
      nextMs = exposureEvToMs(patch.exposureEv);
      nextAimbot.exposureMs = nextMs;
    }
    const next: RenderQualityConfig = {
      ...current,
      aimbotExposureMs: nextMs,
      aimbotImaging: nextAimbot,
    };
    get().setRenderQuality(next);
  },

  applyCameraLiveImaging: (patch) => {
    const current = get().renderQuality;
    const clampedMs = Number.isFinite(patch.exposureMs)
      ? Math.max(0.01, Math.min(1000, patch.exposureMs))
      : (current.aimbotImaging.exposureMs ?? current.aimbotExposureMs ?? 2.0);
    const clampedGain = Number.isFinite(patch.gainDb)
      ? Math.max(0, Math.min(48, patch.gainDb))
      : (current.aimbotImaging.gainDb ?? 0);
    const nextAuto = Boolean(patch.autoExposure);
    const nextEv =
      typeof patch.exposureEv === 'number' && Number.isFinite(patch.exposureEv)
        ? patch.exposureEv
        : Number((Math.log2(clampedMs / 16.0) + clampedGain / 6.0206).toFixed(3));
    const prevAimbot = current.aimbotImaging;
    if (
      prevAimbot.exposureMs === clampedMs &&
      prevAimbot.gainDb === clampedGain &&
      prevAimbot.autoExposure === nextAuto &&
      prevAimbot.exposureEv === nextEv &&
      current.aimbotExposureMs === clampedMs
    ) {
      return;
    }
    const next: RenderQualityConfig = {
      ...current,
      aimbotExposureMs: clampedMs,
      aimbotImaging: {
        ...prevAimbot,
        exposureMs: clampedMs,
        gainDb: clampedGain,
        autoExposure: nextAuto,
        exposureEv: nextEv,
      },
    };
    set({ renderQuality: next });
    get().commands.applyRenderQuality?.(next);
  },

  togglePreviewAimbotCamera: () => {
    const current = get().renderQuality;
    const next: RenderQualityConfig = {
      ...current,
      previewAimbotCamera: !current.previewAimbotCamera,
    };
    get().setRenderQuality(next);
  },

  setActiveRenderBackendId: (activeRenderBackendId) => {
    patchUserPreferences({ activeRenderBackendId });
    set((s) => (s.activeRenderBackendId === activeRenderBackendId ? s : { activeRenderBackendId }));
  },

  requestRenderBackendSwitch: (backendId) => {
    const switchCmd = get().commands.switchRenderBackend;
    if (switchCmd) {
      void switchCmd(backendId);
      return;
    }
    patchUserPreferences({ activeRenderBackendId: backendId });
    set((s) => (s.activeRenderBackendId === backendId ? s : { activeRenderBackendId: backendId }));
  },

  rebuildRenderContext: () => set((s) => ({ renderContextRevision: s.renderContextRevision + 1 })),

  setRenderStarting: (renderStarting) =>
    set((s) => (s.renderStarting === renderStarting ? s : { renderStarting })),

  setRenderStats: (renderStats) => set({ renderStats }),
  setAvailableGpus: (availableGpus) => set({ availableGpus }),
  setAutoAimFovPreviewDeg: (deg) => {
    const normalized = deg !== null && Number.isFinite(deg) ? normalizeAutoAimFovDeg(deg) : null;
    set((s) => (s.autoAimFovPreviewDeg === normalized ? s : { autoAimFovPreviewDeg: normalized }));
  },
});

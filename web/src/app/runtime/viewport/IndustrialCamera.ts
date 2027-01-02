import type { IRenderBackend, RenderQualityConfig } from '@/contracts';
import { shouldShowOverheadHealthBars } from '@/contracts/CameraPermissions';
import { packSmicFrameInto } from '@/render/SmicPacker';
import { useAppStore } from '@/store';
import type { SimMasterRuntime } from '../../SimMasterRuntime';

export interface ViewportIndustrialCameraConfig {
  enabled: boolean;
  width: number;
  height: number;
  targetFps: number;
  exposureEv: number;
  cameraMode?: 'uvc-mjpeg' | 'hikvision-u3v';
}

/**
 * Clamps industrial camera capture dimensions to even `64..1920` and FPS to `10..240`
 * for Three.js offscreen capture parity with GenICam / UVC negotiated settings.
 */
export function normalizeIndustrialCameraConfig(
  cfg: ViewportIndustrialCameraConfig,
): ViewportIndustrialCameraConfig {
  const rawW = Number.isFinite(cfg.width) && cfg.width > 0 ? Math.round(cfg.width) : 640;
  const rawH = Number.isFinite(cfg.height) && cfg.height > 0 ? Math.round(cfg.height) : 480;
  const width = Math.max(64, Math.min(1920, rawW)) & ~1;
  const height = Math.max(64, Math.min(1920, rawH)) & ~1;
  const rawFps = Number.isFinite(cfg.targetFps) && cfg.targetFps > 0 ? cfg.targetFps : 30;
  const targetFps = Math.max(10, Math.min(240, Math.round(rawFps)));
  const exposureEv = Number.isFinite(cfg.exposureEv) ? cfg.exposureEv : -3.0;
  return {
    enabled: Boolean(cfg.enabled),
    width,
    height,
    targetFps,
    exposureEv,
    ...(cfg.cameraMode ? { cameraMode: cfg.cameraMode } : {}),
  };
}

/**
 * Resolves live industrial camera capture settings from store state, preferring authoritative
 * device-driven `sensorsStatus.cameraLiveSettings` (GenICam/UVC) when present.
 */
export function resolveIndustrialCameraConfigFromState(
  st: Pick<
    ReturnType<typeof useAppStore.getState>,
    'capabilities' | 'sensorsStatus' | 'renderQuality' | 'lease'
  >,
): ViewportIndustrialCameraConfig {
  const live = st.sensorsStatus.cameraLiveSettings;
  const width =
    live && Number.isFinite(live.width) && live.width > 0
      ? live.width
      : st.sensorsStatus.cameraWidth || 640;
  const height =
    live && Number.isFinite(live.height) && live.height > 0
      ? live.height
      : st.sensorsStatus.cameraHeight || 480;
  const targetFps =
    live && Number.isFinite(live.frameRate) && live.frameRate > 0
      ? live.frameRate
      : st.sensorsStatus.cameraFps || 30;
  return normalizeIndustrialCameraConfig({
    enabled: Boolean(st.capabilities.localEngineConnected && st.lease.isSelfActiveController && st.sensorsStatus.enabled && live?.streaming === true),
    width,
    height,
    targetFps,
    exposureEv: st.renderQuality.aimbotImaging.exposureEv,
    cameraMode: st.sensorsStatus.cameraMode,
  });
}

/** Retain the requested device settings across surfaces, streaming only from the active one. */
export class IndustrialCamera {
  private backend: IRenderBackend | null = null;
  private unsubIndustrial: (() => void) | null = null;
  private unsubIndustrialSync: (() => void) | null = null;
  private lastIndustrialCameraCfg: ViewportIndustrialCameraConfig | null = null;
  private lastAppliedIndustrialBackend: IRenderBackend | null = null;
  private lastAppliedIndustrialKey = '';
  private smicPackBuffer: Uint8Array | null = null;

  constructor(private readonly runtime: Pick<SimMasterRuntime, 'localEngine'>) {}

  bind(applyRenderQuality: (quality: RenderQualityConfig) => void): void {
    this.unsubIndustrialSync = useAppStore.subscribe((state, prevState) => {
      if (!this.unsubIndustrialSync) return;
      const aimbotChanged = state.renderQuality.aimbotImaging !== prevState.renderQuality.aimbotImaging;
      const sensorsChanged =
        state.sensorsStatus !== prevState.sensorsStatus ||
        state.lease.isSelfActiveController !== prevState.lease.isSelfActiveController ||
        state.capabilities.localEngineConnected !== prevState.capabilities.localEngineConnected;
      if (aimbotChanged) {
        const isSpectator = state.selectedTeam === 'spectator' || state.selectedRobotId <= 0;
        applyRenderQuality({
          ...state.renderQuality,
          showOverheadHealthBars: shouldShowOverheadHealthBars({
            isSpectator,
            renderQualityEnabled: state.renderQuality.showOverheadHealthBars,
            assistInfoEnhanced: state.lobbyRules.assistInfoEnhanced,
          }),
        });
      }
      if (sensorsChanged || aimbotChanged) {
        this.configure(resolveIndustrialCameraConfigFromState(state));
      }
    });
  }

  activate(backend: IRenderBackend): void {
    this.backend = backend;
    this.unsubIndustrial?.();
    this.unsubIndustrial = null;
    const camSrc = backend.getIndustrialCameraSource();
    if (camSrc) {
      this.configure(this.lastIndustrialCameraCfg ?? resolveIndustrialCameraConfigFromState(useAppStore.getState()));
      this.unsubIndustrial = camSrc.subscribe((pkt) => {
        const current = useAppStore.getState();
        if (this.backend !== backend || !this.runtime.localEngine.isConnected() ||
          !current.lease.isSelfActiveController || current.sensorsStatus.cameraLiveSettings?.streaming !== true) return;
        const packed = packSmicFrameInto(pkt, this.smicPackBuffer);
        this.smicPackBuffer = packed.buffer;
        this.runtime.localEngine.sendSmicFrame(packed.packet);
      });
    }
  }

  detach(): void {
    this.unsubIndustrial?.();
    this.unsubIndustrial = null;
    this.lastAppliedIndustrialBackend = null;
    this.backend = null;
  }

  dispose(): void {
    this.detach();
    this.unsubIndustrialSync?.();
    this.unsubIndustrialSync = null;
    this.lastAppliedIndustrialKey = '';
    this.smicPackBuffer = null;
  }

  configure(cfg: ViewportIndustrialCameraConfig): void {
    const normalized = normalizeIndustrialCameraConfig(cfg);
    this.lastIndustrialCameraCfg = normalized;
    const backend = this.backend;
    const src = backend?.getIndustrialCameraSource?.();
    if (!src || !backend) return;
    // Hikvision U3V streams native 8-bit BayerRG8 (1 B/px -> 4x smaller GPU readback & WS payload than RGBA8).
    const codec =
      normalized.cameraMode === 'hikvision-u3v' &&
      (normalized.width & 3) === 0 &&
      (normalized.height & 1) === 0
        ? 'bayer_rg8'
        : 'mjpeg';
    const key = `${normalized.enabled ? 1 : 0}|${normalized.width}x${normalized.height}@${normalized.targetFps}|${normalized.exposureEv}|${codec}`;
    if (this.lastAppliedIndustrialBackend === backend && this.lastAppliedIndustrialKey === key) {
      return;
    }
    this.lastAppliedIndustrialBackend = backend;
    this.lastAppliedIndustrialKey = key;
    src.configure({
      enabled: normalized.enabled,
      width: normalized.width,
      height: normalized.height,
      targetFps: normalized.targetFps,
      codec,
      jpegQuality: 0.78,
      exposureEv: normalized.exposureEv,
      reusePayloadBuffer: true,
    });
  }
}

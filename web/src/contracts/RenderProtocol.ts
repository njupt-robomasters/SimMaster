import type {
  CameraImagingPreset, RenderQualityConfig, RobotAppearanceConfig,
} from './IRenderBackend';
import type { RenderAdapterDetail, RenderRayFallback, RenderStatus } from './LocalEngineProtocol';

export type RenderTransportKind = 'ws' | 'shm' | 'webrtc';
export interface RenderSize { width: number; height: number }

export interface NativeRenderSettings {
  quality: Pick<RenderQualityConfig,
    'preset' | 'msaa' | 'shadows' | 'bloom' | 'rayTracing' | 'simulatedRayTracing' | 'maxFps' | 'planarReflections'>;
  appearance: RobotAppearanceConfig;
  mainImaging: CameraImagingPreset;
  aimbotImaging: CameraImagingPreset;
  previewAimbotCamera: boolean;
  venueId: string;
}

/** Keep the control payload and the displayed pipeline in sync without mutating saved preferences. */
export function resolveNativeLighting(quality: RenderQualityConfig, status: RenderStatus) {
  // Before session.ready send the requested settings. The selected adapter is not known yet.
  const pbr = quality.preset !== 'low';
  const planar = pbr && status.supportsPlanarReflections !== false;
  const simulated = pbr && status.supportsSimulatedRayTracing !== false;
  const hardware = pbr && status.hwRtCapable !== false;
  const fallback = quality.rayTracing && !hardware
    ? status.rayFallback ?? (simulated ? 'simulated' : 'off')
    : undefined;
  return {
    pbr, planar, simulated, hardware,
    settings: {
      shadows: pbr && quality.shadows,
      bloom: pbr && quality.bloom,
      planarReflections: planar && fallback !== 'off' && quality.planarReflections,
      simulatedRayTracing: simulated && (fallback ? fallback === 'simulated' : quality.simulatedRayTracing),
      rayTracing: hardware && quality.rayTracing,
    },
  };
}

interface TransportRequest extends RenderSize {
  transport: RenderTransportKind;
  surfaceSeq: number;
  codecs?: string[];
}

export interface RenderControl {
  'session.init': TransportRequest & {
    protocolVersion: 2; switchEpoch: number; cameraSeq: number;
    arenaId: string; adapterId: string; settings: NativeRenderSettings;
  };
  /** A query carries a JSON-RPC id and returns RenderAdapterDetail[]. */
  'adapters.list': Record<string, never>;
  'arena.load': { arenaId: string };
  'robot.load': { profileId: string };
  'settings.apply': NativeRenderSettings;
  'transport.select': TransportRequest;
  'session.shutdown': Record<string, never>;
}

export type RenderSurface = RenderSize & { switchEpoch: number; surfaceSeq: number } & (
  | { kind: 'ws'; format: 'BGRA8' }
  | { kind: 'ws'; format: 'annex-b'; codec: string; encoder: string }
  | { kind: 'shm'; format: 'BGRA8'; name: string; slotBytes: number; stride: number }
);

export interface RenderNotifications {
  'session.ready': {
    protocolVersion: 2; backend: string; activeAdapterIndex: number;
    adapterDetails: RenderAdapterDetail[]; adapterFallback: boolean;
    supportsPlanarReflections: boolean; supportsSimulatedRayTracing: boolean;
  };
  'surface.ready': RenderSurface;
  'render.videoFallback': { surfaceSeq: number };
  'load.progress': {
    stage: string; progress: number; current?: number; total?: number; coldCompile?: boolean; label?: string;
  };
  'frame.stats': {
    fps: number; renderWorkMs: number; frameIntervalP95Ms: number;
    frameIntervalP99Ms: number; onePercentLowFps: number;
    gpuUtilizationPct?: number; vramUsedMb?: number;
  };
  'render.rayFallback': { reason: string; hwRtCapable: boolean; rayTracing: RenderRayFallback };
  'session.error': { message: string };
}

export type RenderNotification = {
  [K in keyof RenderNotifications]: { jsonrpc: '2.0'; method: K; params: RenderNotifications[K] };
}[keyof RenderNotifications];

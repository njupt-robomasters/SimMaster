import type {
  CameraImagingPreset, IndustrialCameraConfig, RenderQualityConfig, RobotAppearanceConfig,
} from './IRenderBackend';
import type { RenderAdapterDetail } from './LocalEngineProtocol';

export type RenderTransportKind = 'ws' | 'shm' | 'webrtc';
export interface RenderSize { width: number; height: number }

export interface NativeRenderSettings {
  quality: Pick<RenderQualityConfig,
    'preset' | 'msaa' | 'shadows' | 'bloom' | 'rayTracing' | 'simulatedRayTracing' | 'maxFps' | 'planarReflections'>;
  appearance: RobotAppearanceConfig;
  mainImaging: CameraImagingPreset;
  aimbotImaging: CameraImagingPreset;
  previewAimbotCamera: boolean;
  industrial?: Pick<IndustrialCameraConfig, 'enabled' | 'width' | 'height' | 'targetFps'>;
  venueId: string;
}

interface TransportRequest extends RenderSize {
  transport: RenderTransportKind;
  surfaceSeq: number;
}

export interface RenderControl {
  'session.init': TransportRequest & {
    protocolVersion: 2; switchEpoch: number; cameraSeq: number;
    arenaId: string; adapterId: string; settings: NativeRenderSettings;
  };
  'arena.load': { arenaId: string };
  'robot.load': { profileId: string };
  'settings.apply': NativeRenderSettings;
  'transport.select': TransportRequest;
  'session.shutdown': Record<string, never>;
}

export type RenderSurface = RenderSize & {
  switchEpoch: number; surfaceSeq: number; format: 'BGRA8';
} & ({ kind: 'ws' } | { kind: 'shm'; name: string; slotBytes: number; stride: number });

export interface RenderNotifications {
  'session.ready': {
    protocolVersion: 2; backend: string; activeAdapterIndex: number;
    adapterDetails: RenderAdapterDetail[]; adapterFallback: boolean;
  };
  'surface.ready': RenderSurface;
  'load.progress': {
    stage: string; progress: number; current?: number; total?: number; coldCompile?: boolean; label?: string;
  };
  'frame.stats': { fps: number; renderWorkMs: number; gpuUtilizationPct?: number };
  'render.rayFallback': { reason: string; hwRtCapable?: boolean; rayTracing?: string };
  'session.error': { message: string };
}

export type RenderNotification = {
  [K in keyof RenderNotifications]: { jsonrpc: '2.0'; method: K; params: RenderNotifications[K] };
}[keyof RenderNotifications];

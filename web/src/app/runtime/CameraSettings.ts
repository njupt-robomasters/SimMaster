import { type CameraLiveSettings } from '@/contracts';

export interface NormalizedCameraLiveSettings {
  width: number;
  height: number;
  frameRate: number;
  exposureMs: number;
  gainDb: number;
  autoExposure: boolean;
  exposureEv: number;
  streaming: boolean;
  revision: number;
}

/**
 * Normalizes authoritative device-side GenICam / UVC live camera settings
 * received from `SimMaster.Engine` for one-way sync into Three.js industrial camera imaging & capture.
 */
export function normalizeCameraLiveSettings(
  live: CameraLiveSettings,
): NormalizedCameraLiveSettings {
  const rawW = Number.isFinite(live.width) && live.width > 0 ? Math.round(live.width) : 640;
  const rawH = Number.isFinite(live.height) && live.height > 0 ? Math.round(live.height) : 480;
  const width = Math.max(64, Math.min(1920, rawW)) & ~1;
  const height = Math.max(64, Math.min(1920, rawH)) & ~1;
  const rawFps = Number.isFinite(live.frameRate) && live.frameRate > 0 ? live.frameRate : 30;
  const frameRate = Math.max(10, Math.min(120, Math.round(rawFps)));
  const rawExposureMs =
    Number.isFinite(live.exposureUs) && live.exposureUs > 0 ? live.exposureUs / 1000 : 2.0;
  const exposureMs = Number(Math.max(0.01, Math.min(1000, rawExposureMs)).toFixed(3));
  const rawGainDb = Number.isFinite(live.gainDb) ? live.gainDb : 0;
  const gainDb = Number(Math.max(0, Math.min(48, rawGainDb)).toFixed(2));
  const autoExposure = Boolean(live.autoExposure);
  const exposureEv = Number((Math.log2(exposureMs / 16.0) + gainDb / 6.0206).toFixed(3));
  const revision = Number.isFinite(live.revision) ? Math.max(0, Math.trunc(live.revision)) : 0;
  return {
    width,
    height,
    frameRate,
    exposureMs,
    gainDb,
    autoExposure,
    exposureEv,
    streaming: Boolean(live.streaming),
    revision,
  };
}

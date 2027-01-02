import { useState } from 'react';
import type { SensorsBridgeStatus } from '@/contracts';
import {
  formatNumberDraft, readUsbIdentity, useAdvancedSettings, useSensorDraft, type SensorEditor,
} from './useSensorDraft';

export const CAMERA_RESOLUTION_PRESETS: ReadonlyArray<{ width: number; height: number; label: string }> = [
  { width: 1440, height: 1080, label: '1440 × 1080' },
  { width: 1280, height: 1024, label: '1280 × 1024' },
  { width: 1280, height: 720, label: '1280 × 720' },
  { width: 640, height: 480, label: '640 × 480' },
];

export const DEFAULT_HIK_VID_PID = '2bdf:0001';
const DEFAULT_HIK_MODEL = 'MV-CS016-10UC';
const DEFAULT_HIK_SERIAL = 'DA0000001';
const DEFAULT_UVC_DEVICE_NAME = 'USB Camera';
const DEFAULT_UVC_VID_PID = '0c45:6366';
const DEFAULT_EXPOSURE_MS = 2.0;
const DEFAULT_GAIN_DB = 0.0;
const DEFAULT_TARGET_FPS = 60;
const STRICT_INT_RE = /^[+-]?\d+$/;
const STRICT_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

function parseStrictInt(raw: string): number {
  const trimmed = raw.trim();
  return STRICT_INT_RE.test(trimmed) ? Number(trimmed) : Number.NaN;
}

function parseStrictNumber(raw: string): number {
  const trimmed = raw.trim();
  return STRICT_NUMBER_RE.test(trimmed) ? Number(trimmed) : Number.NaN;
}

/**
 * Resolves the clean integer configured target FPS (`10..240`), preferring authoritative
 * `cameraLiveSettings.frameRate` so measured fractional capture FPS (e.g. `6.07`) never
 * pollutes the `目标帧率 (FPS)` input field.
 */
export function resolveTargetCameraFps(sensorsStatus: SensorsBridgeStatus): number {
  const liveRate = sensorsStatus.cameraLiveSettings?.frameRate;
  const raw =
    liveRate !== undefined && Number.isFinite(liveRate) && liveRate > 0
      ? liveRate
      : sensorsStatus.cameraFps;
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_TARGET_FPS;
  return Math.max(10, Math.min(240, Math.round(raw)));
}

function useCameraResolution({ sensorsStatus, onConfigure, showNotice, t }: SensorEditor) {
  const [customSizeExplicit, setCustomSizeExplicit] = useState(false);
  const width = useSensorDraft(sensorsStatus.cameraWidth);
  const height = useSensorDraft(sensorsStatus.cameraHeight);
  const matchedPreset = CAMERA_RESOLUTION_PRESETS.find(
    (p) => p.width === sensorsStatus.cameraWidth && p.height === sensorsStatus.cameraHeight,
  );
  const isCustomSize = customSizeExplicit || !matchedPreset;
  const resolutionSelectValue = isCustomSize
    ? 'custom'
    : `${matchedPreset.width}x${matchedPreset.height}`;

  function select(value: string) {
    if (value === 'custom') {
      setCustomSizeExplicit(true);
      return;
    }
    const preset = CAMERA_RESOLUTION_PRESETS.find((p) => `${p.width}x${p.height}` === value);
    if (preset) {
      setCustomSizeExplicit(false);
      onConfigure({ cameraWidth: preset.width, cameraHeight: preset.height });
    }
  }

  function commit() {
    const w = parseStrictInt(width.value);
    const h = parseStrictInt(height.value);
    if (Number.isFinite(w) && Number.isFinite(h) &&
        w >= 64 && w <= 1440 && h >= 64 && h <= 1080 && w % 2 === 0 && h % 2 === 0) {
      if (w === sensorsStatus.cameraWidth && h === sensorsStatus.cameraHeight) return;
      onConfigure({ cameraWidth: w, cameraHeight: h });
      return;
    }
    showNotice(t('web.sensors.invalidResolution'));
    width.reset();
    height.reset();
  }

  return { width, height, value: resolutionSelectValue, isCustomSize, select, commit };
}

function useCameraTuning({ sensorsStatus, onConfigure, showNotice, t }: SensorEditor) {
  const targetFps = resolveTargetCameraFps(sensorsStatus);
  const fps = useSensorDraft(targetFps);
  const exposure = useSensorDraft(sensorsStatus.cameraExposureMs, (v) => formatNumberDraft(v ?? DEFAULT_EXPOSURE_MS, 3));
  const gain = useSensorDraft(sensorsStatus.cameraGainDb, (v) => formatNumberDraft(v ?? DEFAULT_GAIN_DB, 2));
  const rangeNotice = t('web.sensors.invalidCameraTuning');

  function commitFps() {
    const v = parseStrictNumber(fps.value);
    if (Number.isFinite(v) && v >= 10 && v <= 240) {
      const rounded = Math.round(v);
      fps.setValue(String(rounded));
      if (rounded === targetFps) return;
      onConfigure({ cameraFps: rounded });
      return;
    }
    showNotice(rangeNotice);
    fps.reset();
  }

  function commitExposure() {
    const v = parseStrictNumber(exposure.value);
    if (Number.isFinite(v) && v >= 0.01 && v <= 1000) {
      const saved = sensorsStatus.cameraExposureMs ?? DEFAULT_EXPOSURE_MS;
      if (Math.abs(v - saved) < 1e-6) return;
      onConfigure({ cameraExposureMs: v });
      return;
    }
    showNotice(rangeNotice);
    exposure.reset();
  }

  function commitGain() {
    const v = parseStrictNumber(gain.value);
    if (Number.isFinite(v) && v >= 0 && v <= 48) {
      const saved = sensorsStatus.cameraGainDb ?? DEFAULT_GAIN_DB;
      if (Math.abs(v - saved) < 1e-6) return;
      onConfigure({ cameraGainDb: v });
      return;
    }
    showNotice(rangeNotice);
    gain.reset();
  }

  return { fps, exposure, gain, commitFps, commitExposure, commitGain };
}

function useHikIdentity({ sensorsStatus, onConfigure }: SensorEditor) {
  const model = useSensorDraft(sensorsStatus.cameraModelName, (v) => v ?? DEFAULT_HIK_MODEL);
  const serial = useSensorDraft(sensorsStatus.cameraSerialNumber, (v) => v ?? DEFAULT_HIK_SERIAL);
  const name = useSensorDraft(sensorsStatus.cameraCustomName, (v) => v ?? '');

  function commit() {
    const nextModel = model.value.trim() || DEFAULT_HIK_MODEL;
    const nextSerial = serial.value.trim() || DEFAULT_HIK_SERIAL;
    const nextName = name.value.trim();
    const savedModel = (sensorsStatus.cameraModelName ?? DEFAULT_HIK_MODEL).trim() || DEFAULT_HIK_MODEL;
    const savedSerial = (sensorsStatus.cameraSerialNumber ?? DEFAULT_HIK_SERIAL).trim() || DEFAULT_HIK_SERIAL;
    const savedName = (sensorsStatus.cameraCustomName ?? '').trim();
    if (nextModel === savedModel && nextSerial === savedSerial && nextName === savedName) return;
    onConfigure({
      cameraModelName: nextModel,
      cameraSerialNumber: nextSerial,
      cameraCustomName: nextName,
    });
  }
  return { model, serial, name, commit };
}

function useUvcIdentity({ sensorsStatus, onConfigure, showNotice, t }: SensorEditor) {
  const name = useSensorDraft(sensorsStatus.cameraDeviceName, (v) => v ?? DEFAULT_UVC_DEVICE_NAME);
  const vidPid = useSensorDraft(sensorsStatus.cameraVendorProduct, (v) => v ?? DEFAULT_UVC_VID_PID);
  const serial = useSensorDraft(sensorsStatus.cameraSerialNumber, (v) => v ?? '');
  const symlink = useSensorDraft(sensorsStatus.cameraSymlink, (v) => v ?? '');

  function commit() {
    const usb = readUsbIdentity(vidPid, symlink, DEFAULT_UVC_VID_PID, showNotice, t);
    if (!usb) return;
    const nextName = name.value.trim() || DEFAULT_UVC_DEVICE_NAME;
    const nextVidPid = usb.vidPid || DEFAULT_UVC_VID_PID;
    const nextSerial = serial.value.trim();
    const nextSymlink = usb.symlink;
    const savedName = (sensorsStatus.cameraDeviceName ?? DEFAULT_UVC_DEVICE_NAME).trim() || DEFAULT_UVC_DEVICE_NAME;
    const savedVidPid = (sensorsStatus.cameraVendorProduct ?? DEFAULT_UVC_VID_PID).trim().toLowerCase();
    const savedSerial = (sensorsStatus.cameraSerialNumber ?? '').trim();
    const savedSymlink = (sensorsStatus.cameraSymlink ?? '').trim();
    if (
      nextName === savedName &&
      nextVidPid.toLowerCase() === savedVidPid &&
      nextSerial === savedSerial &&
      nextSymlink === savedSymlink
    ) {
      return;
    }
    onConfigure({
      cameraDeviceName: nextName,
      cameraVendorProduct: nextVidPid,
      cameraSerialNumber: nextSerial,
      cameraSymlink: nextSymlink,
    });
  }
  return { name, vidPid, serial, symlink, commit };
}

export function useCameraSettings(editor: SensorEditor) {
  const advanced = useAdvancedSettings();
  const resolution = useCameraResolution(editor);
  const tuning = useCameraTuning(editor);
  const hik = useHikIdentity(editor);
  const uvc = useUvcIdentity(editor);
  const selectMode = (cameraMode: SensorsBridgeStatus['cameraMode']) => editor.onConfigure({ cameraMode });
  return { advanced, resolution, tuning, hik, uvc, selectMode };
}

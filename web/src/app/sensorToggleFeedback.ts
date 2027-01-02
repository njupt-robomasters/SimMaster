import type { SensorsBridgeStatus } from '@/contracts';
import type { LanguagePreference } from '@/i18n';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import type { SensorPeripheralKey, ToastKind } from '@/store/types';

export interface SensorToggleToastSpec {
  kind: ToastKind;
  message: string;
  durationMs: number;
  dedupeKey: string;
}

export type TranslateFn = (key: string, ...args: unknown[]) => string;

/**
 * Builds a concise user-facing toast specification for USB serial / industrial camera / MID-360 LiDAR
 * mount/unmount completion or failure.
 */
export function buildSensorToggleToast(
  key: SensorPeripheralKey,
  targetEnabled: boolean,
  settledStatus: SensorsBridgeStatus | null | undefined,
  error: unknown,
  t: TranslateFn,
  language?: LanguagePreference,
): SensorToggleToastSpec {
  const dedupeKey = `sensors:${key}`;
  const checkDesktopWsl = t('web.sensors.toast.checkDesktopWsl');
  const checkWsl = t('web.sensors.toast.checkWsl');
  const checkNetworkWsl = t('web.sensors.toast.checkNetworkWsl');
  const resolvedLang: LanguagePreference | undefined =
    language ?? (checkWsl && !/[\u4e00-\u9fff]/.test(checkWsl) ? 'en-US' : undefined);

  if (error !== undefined && error !== null) {
    const detail = localizeRuntimeError(error, checkDesktopWsl, resolvedLang);
    const msgKey =
      key === 'serial'
        ? 'web.sensors.toast.serialFailed'
        : key === 'camera'
          ? 'web.sensors.toast.cameraFailed'
          : 'web.sensors.toast.lidarFailed';
    return {
      kind: 'error',
      message: t(msgKey, detail),
      durationMs: 4200,
      dedupeKey,
    };
  }

  if (!targetEnabled) {
    const msgKey =
      key === 'serial'
        ? 'web.sensors.toast.serialUnmounted'
        : key === 'camera'
          ? 'web.sensors.toast.cameraUnmounted'
          : 'web.sensors.toast.lidarDisabled';
    return {
      kind: 'info',
      message: t(msgKey),
      durationMs: 2400,
      dedupeKey,
    };
  }

  const lastError = settledStatus?.lastError?.trim() || '';

  if (key === 'serial') {
    const nodes = settledStatus?.serialNodes ?? [];
    const devPath = nodes
      .map((n) => n.devicePath?.trim() || '')
      .filter((p) => p.length > 0)
      .join(', ');
    if (lastError && !settledStatus?.cdcSerialAttached && nodes.length === 0) {
      return {
        kind: 'error',
        message: t('web.sensors.toast.serialFailed', localizeRuntimeError(lastError, lastError, resolvedLang)),
        durationMs: 4200,
        dedupeKey,
      };
    }
    if (devPath) {
      return {
        kind: 'success',
        message: t('web.sensors.toast.serialMountedPath', devPath),
        durationMs: 2800,
        dedupeKey,
      };
    }
    if (settledStatus?.cdcSerialAttached) {
      return {
        kind: 'success',
        message: t('web.sensors.toast.serialMounted'),
        durationMs: 2800,
        dedupeKey,
      };
    }
    return {
      kind: 'info',
      message: t('web.sensors.toast.serialEnabledWaiting'),
      durationMs: 2800,
      dedupeKey,
    };
  }

  if (key === 'camera') {
    const nodes = settledStatus?.cameraNodes ?? [];
    const nodePath = nodes[0]?.trim() || '';
    if (
      !settledStatus?.enabled ||
      (lastError && nodes.length === 0 && !settledStatus.usbipListening)
    ) {
      const detail = lastError ? localizeRuntimeError(lastError, lastError, resolvedLang) : checkWsl;
      return {
        kind: 'error',
        message: t('web.sensors.toast.cameraFailed', detail),
        durationMs: 4200,
        dedupeKey,
      };
    }
    if (lastError) {
      return {
        kind: 'warning',
        message: t('web.sensors.toast.cameraFailed', localizeRuntimeError(lastError, lastError, resolvedLang)),
        durationMs: 4000,
        dedupeKey,
      };
    }
    if (nodePath) {
      return {
        kind: 'success',
        message: t('web.sensors.toast.cameraMountedPath', nodePath),
        durationMs: 2800,
        dedupeKey,
      };
    }
    return {
      kind: 'success',
      message: t('web.sensors.toast.cameraMounted'),
      durationMs: 2800,
      dedupeKey,
    };
  }

  // key === 'mid360'
  if (!settledStatus?.mid360UdpEnabled) {
    const lidarError = settledStatus?.lidarError?.trim() || lastError;
    const detail = lidarError
      ? localizeRuntimeError(lidarError, lidarError, resolvedLang)
      : checkNetworkWsl;
    return {
      kind: 'error',
      message: t('web.sensors.toast.lidarFailed', detail),
      durationMs: 4200,
      dedupeKey,
    };
  }
  const lidarIp = settledStatus.lidarSourceIp?.trim() || '';
  if (lidarIp) {
    return {
      kind: 'success',
      message: t('web.sensors.toast.lidarEnabledIp', lidarIp),
      durationMs: 2800,
      dedupeKey,
    };
  }
  return {
    kind: 'success',
    message: t('web.sensors.toast.lidarEnabled'),
    durationMs: 2800,
    dedupeKey,
  };
}

import { useCallback, useEffect, useRef, useState } from 'react';
import { buildSensorToggleToast } from '@/app/sensorToggleFeedback';
import type { SensorsBridgeStatus } from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import type { SensorPendingAction, SensorPendingTransitions, SensorPeripheralKey } from '@/store/types';
import type { AlgorithmPeripheralsSectionProps } from '../AlgorithmPeripheralsSection';

type ToggleOptions = Pick<AlgorithmPeripheralsSectionProps,
  'sensorsStatus' | 'pendingTransitions' | 'unlocked' | 'onConfigure' | 'onNotifyToast'
> & {
  readLidarEnablePatch?: () => { valid: false } | { valid: true; patch: Partial<SensorsBridgeStatus> | null };
};

export interface SensorToggle {
  sensor: SensorPeripheralKey;
  pending: SensorPendingAction | null;
  checked: boolean;
  disabled: boolean;
  unlocked: boolean;
  onChange: (checked: boolean) => void;
}

function isPromiseLike<T>(value: unknown): value is PromiseLike<T> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/** Each switch holds its requested state until its own mount or unmount finishes. */
export function useSensorToggles({
  sensorsStatus, pendingTransitions, unlocked, onConfigure, onNotifyToast, readLidarEnablePatch,
}: ToggleOptions) {
  const { t, language } = useI18n();
  const [localPending, setLocalPending] = useState<SensorPendingTransitions>({});
  const pendingSeqRef = useRef<Record<SensorPeripheralKey, number>>({ serial: 0, camera: 0, mid360: 0 });
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const clearLocalPending = useCallback((key: SensorPeripheralKey, seq: number) => {
    if (!mountedRef.current || pendingSeqRef.current[key] !== seq) return;
    setLocalPending((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);

  function toggleFor(
    sensor: SensorPeripheralKey,
    current: boolean,
    makePatch: (checked: boolean) => Partial<SensorsBridgeStatus> | null,
  ): SensorToggle {
    const pending = localPending[sensor] ?? pendingTransitions?.[sensor] ?? null;
    const disabled = !unlocked || pending !== null;

    function onChange(checked: boolean) {
      if (disabled) return;
      const patch = makePatch(checked);
      if (!patch) return;
      function notify(status: SensorsBridgeStatus | null, error: unknown) {
        const toast = buildSensorToggleToast(sensor, checked, status, error, t, language);
        const emit = onNotifyToast ?? useAppStore.getState().pushToast;
        emit(toast.kind, toast.message, toast.durationMs, toast.dedupeKey);
      }

      let result: ReturnType<ToggleOptions['onConfigure']>;
      try {
        result = onConfigure(patch);
      } catch (err) {
        notify(null, err);
        return;
      }
      if (!isPromiseLike<SensorsBridgeStatus | null | void>(result)) return;

      const seq = ++pendingSeqRef.current[sensor];
      const action: SensorPendingAction = checked ? 'mounting' : 'unmounting';
      setLocalPending((prev) => ({ ...prev, [sensor]: action }));
      void Promise.resolve(result).then(
        (settled) => {
          clearLocalPending(sensor, seq);
          if (pendingSeqRef.current[sensor] !== seq) return;
          const status = settled && typeof settled === 'object' ? settled : useAppStore.getState().sensorsStatus;
          notify(status, null);
        },
        (err: unknown) => {
          clearLocalPending(sensor, seq);
          if (pendingSeqRef.current[sensor] === seq) notify(null, err);
        },
      );
    }

    return {
      sensor, pending, disabled, unlocked, onChange,
      checked: unlocked && (pending === null ? current : pending === 'mounting'),
    };
  }

  return {
    serial: toggleFor('serial', Boolean(sensorsStatus.cdcSerialEnabled ?? sensorsStatus.cdcSerialAttached),
      (cdcSerialEnabled) => ({ cdcSerialEnabled })),
    camera: toggleFor('camera', Boolean(sensorsStatus.enabled), (enabled) => ({ enabled })),
    lidar: toggleFor('mid360', Boolean(sensorsStatus.mid360UdpEnabled), (mid360UdpEnabled) => {
      if (!mid360UdpEnabled || !readLidarEnablePatch) return { mid360UdpEnabled };
      const pending = readLidarEnablePatch();
      if (!pending.valid) return null;
      return pending.patch ? { ...pending.patch, mid360UdpEnabled } : { mid360UdpEnabled };
    }),
  };
}

import { useRef, type FocusEvent } from 'react';
import type { SensorsBridgeStatus } from '@/contracts';
import { localizeRuntimeError, useI18n } from '@/i18n';
import {
  AdvancedField, AdvancedPanel, COPY_CHIP_CLASS, PendingBadge, PeripheralCard, type SensorCardProps,
} from './PeripheralCard';
import { formatNumberDraft, useAdvancedSettings, useSensorDraft, type SensorEditor } from './useSensorDraft';

const DEFAULT_LIDAR_SOURCE_IP = '127.0.0.101';
const STRICT_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const IPV4_RE =
  /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

function isUsableIpv4Host(host: string): boolean {
  if (!IPV4_RE.test(host) || host === '0.0.0.0') return false;
  const firstOctet = Number.parseInt(host.split('.')[0] ?? '', 10);
  return firstOctet < 224;
}

export type PendingLidarHostsResult =
  | { valid: false }
  | { valid: true; patch: Partial<SensorsBridgeStatus> | null };

export function useLidarSettings({ sensorsStatus, onConfigure, showNotice, t, language }: SensorEditor) {
  const raw = sensorsStatus.lidarError?.trim();
  const error = raw ? localizeRuntimeError(raw, raw, language) : '';
  const advanced = useAdvancedSettings();
  const hostPairRef = useRef<HTMLDivElement | null>(null);
  const sourceHost = useSensorDraft(sensorsStatus.mid360SourceHost, (v) => v ?? '');
  const targetHost = useSensorDraft(sensorsStatus.mid360TargetHost, (v) => v ?? '');
  const noise = useSensorDraft(sensorsStatus.lidarNoiseMm, (v) => formatNumberDraft(v ?? 0, 1));

  function validateHosts(): { valid: false } | { valid: true; target: string; source: string } {
    const target = targetHost.value.trim();
    const source = sourceHost.value.trim();
    if (target && !isUsableIpv4Host(target)) {
      showNotice(t('web.sensors.invalidHostIp'));
      targetHost.reset();
      return { valid: false };
    }
    if (source && !isUsableIpv4Host(source)) {
      showNotice(t('web.sensors.invalidLidarIp'));
      sourceHost.reset();
      return { valid: false };
    }
    return { valid: true, target, source };
  }

  function readPendingHostsPatch(): PendingLidarHostsResult {
    const checked = validateHosts();
    if (!checked.valid) return checked;
    const savedTarget = (sensorsStatus.mid360TargetHost ?? '').trim();
    const savedSource = (sensorsStatus.mid360SourceHost ?? '').trim();
    if (checked.target === savedTarget && checked.source === savedSource) {
      return { valid: true, patch: null };
    }
    return {
      valid: true,
      patch: { mid360SourceHost: checked.source, mid360TargetHost: checked.target },
    };
  }

  function commitHosts(event?: FocusEvent<HTMLInputElement>) {
    if (event) {
      const next = event.relatedTarget;
      // Moving focus between target/source inputs or straight onto the MID-360 toggle switch
      // must not submit a half-edited IP pair or race a separate blur configure against enable.
      if (next instanceof Node) {
        if (hostPairRef.current?.contains(next)) return;
        if (next instanceof Element && next.closest('[data-sensor-card="lidar"] [role="switch"]')) return;
      }
      const pending = readPendingHostsPatch();
      if (!pending.valid || !pending.patch) return;
      onConfigure(pending.patch);
      return;
    }
    const checked = validateHosts();
    if (!checked.valid) return;
    onConfigure({ mid360SourceHost: checked.source, mid360TargetHost: checked.target });
  }

  function resetHosts() {
    sourceHost.setValue('');
    targetHost.setValue('');
    noise.setValue(formatNumberDraft(0, 1));
    onConfigure({
      mid360SourceHost: '',
      mid360TargetHost: '',
      mid360TargetPort: 56301,
      lidarNoiseMm: 0,
    });
  }

  function commitNoise() {
    const trimmed = noise.value.trim();
    const v = STRICT_NUMBER_RE.test(trimmed) ? Number(trimmed) : Number.NaN;
    if (Number.isFinite(v) && v >= 0 && v <= 50) {
      const saved = sensorsStatus.lidarNoiseMm ?? 0;
      if (Math.abs(v - saved) < 1e-6) return;
      onConfigure({ lidarNoiseMm: v });
      return;
    }
    showNotice(t('web.sensors.invalidLidarNoise'));
    noise.reset();
  }

  return {
    advanced, error, hostPairRef, sourceHost, targetHost, noise,
    commitHosts, readPendingHostsPatch, resetHosts, commitNoise,
  };
}

interface LidarCardProps extends SensorCardProps {
  settings: ReturnType<typeof useLidarSettings>;
}

export function LidarCard({ sensorsStatus, toggle, settings, handleCopy }: LidarCardProps) {
  const { t } = useI18n();
  const { advanced, error, hostPairRef, sourceHost, targetHost, noise, commitHosts, resetHosts, commitNoise } = settings;
  const lidarIp = sensorsStatus.lidarSourceIp?.trim() || sensorsStatus.mid360SourceHost?.trim() || DEFAULT_LIDAR_SOURCE_IP;
  const lidarPointHz = Math.round(
    sensorsStatus.lidarPointHz ??
      (sensorsStatus.mid360PointsPerSec > 0
        ? Math.min(10, Math.max(1, Math.round(sensorsStatus.mid360PointsPerSec / 20000)))
        : 0),
  );
  const lidarImuHz = Math.round(sensorsStatus.lidarImuHz ?? 0);

  return (
    <PeripheralCard title={t('web.sensors.lidarTitle')} toggle={toggle}>
      <div className="space-y-2" data-sensor-lidar-body>
        {/* Status Row (visible only while enabled or mounting) */}
        {(toggle.checked || toggle.pending === 'mounting') && (
          <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 min-h-[22px]">
            {toggle.pending === 'mounting' ? (
              <PendingBadge toggle={toggle} />
            ) : (
              <span className="text-[11px] text-[#36D97C] whitespace-nowrap">{t('web.sensors.enabled')}</span>
            )}
            <div className="min-w-0 flex items-center">
              {toggle.pending !== 'mounting' && (
                <button
                  type="button"
                  title={t('web.sensors.clickToCopyPath')}
                  onClick={() => void handleCopy(lidarIp)}
                  className={COPY_CHIP_CLASS}
                  data-lidar-ip-chip
                >
                  {lidarIp}
                </button>
              )}
            </div>
            <span className="shrink-0 font-mono text-[10.5px] font-semibold text-[#7CE6FC] tabular-nums whitespace-nowrap">
              {t('web.sensors.lidarRates', lidarPointHz, lidarImuHz)}
            </span>
          </div>
        )}

        {/* Common IP configuration directly visible without expanding */}
        <div ref={hostPairRef} className="space-y-1.5" data-lidar-host-pair>
          <AdvancedField label={t('web.sensors.hostIp')} draft={targetHost} commit={commitHosts}
            placeholder={t('web.sensors.autoIpPlaceholder', '127.0.0.1')} data-lidar-target-host-input />
          <AdvancedField label={t('web.sensors.lidarIp')} draft={sourceHost} commit={commitHosts}
            placeholder={t('web.sensors.autoIpPlaceholder', DEFAULT_LIDAR_SOURCE_IP)} data-lidar-source-host-input />
        </div>

        {!toggle.pending && error && (
          <div className="text-[10.5px] text-[#F4C461] leading-snug break-words" data-lidar-error-row>
            {error}
          </div>
        )}

        <AdvancedPanel sensor="lidar" state={advanced}>
          <AdvancedField label={t('web.sensors.lidarNoiseMm')} draft={noise} commit={commitNoise} inputMode="decimal" />
          <div className="flex justify-end">
            <button type="button" className={COPY_CHIP_CLASS} onClick={resetHosts} data-lidar-reset-btn>{t('web.sensors.resetDefaults')}</button>
          </div>
        </AdvancedPanel>
      </div>
    </PeripheralCard>
  );
}

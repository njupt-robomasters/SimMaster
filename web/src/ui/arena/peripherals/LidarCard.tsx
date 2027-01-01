import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import {
  AdvancedField, AdvancedPanel, COPY_CHIP_CLASS, PendingBadge, PeripheralCard, type SensorCardProps,
} from './PeripheralCard';
import { formatNumberDraft, useAdvancedSettings, useSensorDraft, type SensorEditor } from './useSensorDraft';

const DEFAULT_LIDAR_SOURCE_IP = '127.0.0.101';
const IPV4_RE =
  /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

function isUsableIpv4Host(host: string): boolean {
  if (!IPV4_RE.test(host) || host === '0.0.0.0') return false;
  const firstOctet = Number.parseInt(host.split('.')[0] ?? '', 10);
  return firstOctet < 224;
}

export function useLidarSettings({ sensorsStatus, onConfigure, showNotice }: SensorEditor) {
  const raw = sensorsStatus.lidarError?.trim();
  const error = raw ? localizeRuntimeError(raw, raw) : '';
  const advanced = useAdvancedSettings(error);
  const sourceHost = useSensorDraft(sensorsStatus.mid360SourceHost, (v) => v ?? '');
  const targetHost = useSensorDraft(sensorsStatus.mid360TargetHost, (v) => v ?? '');
  const noise = useSensorDraft(sensorsStatus.lidarNoiseMm, (v) => formatNumberDraft(v ?? 0, 1));

  function commitHosts() {
    const target = targetHost.value.trim();
    const source = sourceHost.value.trim();
    if (target && !isUsableIpv4Host(target)) {
      showNotice('主机 IP 格式无效，请输入有效的 IPv4 单播地址或留空自动探测');
      targetHost.reset();
      return;
    }
    if (source && !isUsableIpv4Host(source)) {
      showNotice('雷达 IP 格式无效，请输入有效的 IPv4 单播地址或留空使用默认值');
      sourceHost.reset();
      return;
    }
    onConfigure({ mid360SourceHost: source, mid360TargetHost: target });
  }

  function resetHosts() {
    sourceHost.setValue('');
    targetHost.setValue('');
    onConfigure({ mid360SourceHost: '', mid360TargetHost: '', mid360TargetPort: 56301 });
  }

  function commitNoise() {
    const v = Number(noise.value.trim());
    if (Number.isFinite(v) && v >= 0 && v <= 50) {
      onConfigure({ lidarNoiseMm: v });
      return;
    }
    showNotice('测距噪声范围 0–50 mm');
    noise.reset();
  }

  return { advanced, error, sourceHost, targetHost, noise, commitHosts, resetHosts, commitNoise };
}

interface LidarCardProps extends SensorCardProps {
  settings: ReturnType<typeof useLidarSettings>;
}

export function LidarCard({ sensorsStatus, toggle, settings, handleCopy }: LidarCardProps) {
  const { advanced, error, sourceHost, targetHost, noise, commitHosts, resetHosts, commitNoise } = settings;
  const lidarIp = sensorsStatus.lidarSourceIp?.trim() || sensorsStatus.mid360SourceHost?.trim() || DEFAULT_LIDAR_SOURCE_IP;
  const lidarPointHz = Math.round(
    sensorsStatus.lidarPointHz ??
      (sensorsStatus.mid360PointsPerSec > 0
        ? Math.min(10, Math.max(1, Math.round(sensorsStatus.mid360PointsPerSec / 20000)))
        : 0),
  );
  const lidarImuHz = Math.round(sensorsStatus.lidarImuHz ?? 0);

  const controls = (
    <fieldset disabled={toggle.disabled} className="min-w-0 space-y-1">
      {!toggle.pending && error && (
        <div className="text-[10.5px] text-[#F4C461] leading-snug break-words" data-lidar-error-row>
          {error}
        </div>
      )}
      <AdvancedPanel sensor="lidar" state={advanced}>
        <AdvancedField label="主机 IP" draft={targetHost} commit={commitHosts}
          placeholder="留空自动（127.0.0.1）" data-lidar-target-host-input />
        <AdvancedField label="雷达 IP" draft={sourceHost} commit={commitHosts}
          placeholder="留空自动（127.0.0.101）" data-lidar-source-host-input />
        <AdvancedField label="测距噪声 (mm)" draft={noise} commit={commitNoise} inputMode="decimal" />
        <div className="flex justify-end">
          <button type="button" className={COPY_CHIP_CLASS} onClick={resetHosts} data-lidar-reset-btn>重置默认</button>
        </div>
      </AdvancedPanel>
    </fieldset>
  );

  return (
    <PeripheralCard title="MID-360 雷达" toggle={toggle} footer={controls}>
      <div className="space-y-2" data-sensor-lidar-body>
        {/* Status Row */}
        <div className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 min-h-[22px]">
          {toggle.pending === 'mounting' ? (
            <PendingBadge toggle={toggle} />
          ) : (
            <span className="text-[11px] text-[#36D97C] whitespace-nowrap">已开启</span>
          )}
          <div className="min-w-0 flex items-center">
            {toggle.pending !== 'mounting' && (
              <button
                type="button"
                title="点击复制地址或设备路径"
                onClick={() => void handleCopy(lidarIp)}
                className={COPY_CHIP_CLASS}
                data-lidar-ip-chip
              >
                {lidarIp}
              </button>
            )}
          </div>
          <span className="shrink-0 font-mono text-[10.5px] font-semibold text-[#7CE6FC] tabular-nums whitespace-nowrap">
            点云 {lidarPointHz} Hz · 惯导 {lidarImuHz} Hz
          </span>
        </div>
      </div>
    </PeripheralCard>
  );
}

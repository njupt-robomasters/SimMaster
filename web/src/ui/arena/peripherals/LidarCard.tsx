import {
  AdvancedField, AdvancedPanel, COPY_CHIP_CLASS, PendingBadge, PeripheralCard, type SensorCardProps,
} from './PeripheralCard';
import { formatNumberDraft, useAdvancedSettings, useSensorDraft, type SensorEditor } from './useSensorDraft';

const DEFAULT_LIDAR_SOURCE_IP = '192.168.1.12';
const IPV4_RE =
  /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

export function useLidarSettings({ sensorsStatus, onConfigure, showNotice }: SensorEditor) {
  const advanced = useAdvancedSettings();
  const targetHost = useSensorDraft(sensorsStatus.mid360TargetHost, (v) => v ?? '');
  const noise = useSensorDraft(sensorsStatus.lidarNoiseMm, (v) => formatNumberDraft(v ?? 0, 1));

  function commitHost() {
    const host = targetHost.value.trim();
    if (host && !IPV4_RE.test(host)) {
      showNotice('请输入可达的 IPv4 地址，留空自动探测');
      targetHost.reset();
      return;
    }
    onConfigure({ mid360TargetHost: host });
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

  return { advanced, targetHost, noise, commitHost, commitNoise };
}

interface LidarCardProps extends SensorCardProps {
  settings: ReturnType<typeof useLidarSettings>;
}

export function LidarCard({ sensorsStatus, toggle, settings, handleCopy }: LidarCardProps) {
  const { advanced, targetHost, noise, commitHost, commitNoise } = settings;
  const lidarIp = sensorsStatus.lidarSourceIp?.trim() || DEFAULT_LIDAR_SOURCE_IP;
  const lidarPointHz = Math.round(
    sensorsStatus.lidarPointHz ??
      (sensorsStatus.mid360PointsPerSec > 0
        ? Math.min(10, Math.max(1, Math.round(sensorsStatus.mid360PointsPerSec / 20000)))
        : 0),
  );
  const lidarImuHz = Math.round(sensorsStatus.lidarImuHz ?? 0);

  return (
    <PeripheralCard title="MID-360 雷达" toggle={toggle}>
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

        <AdvancedPanel sensor="lidar" state={advanced}>
          <AdvancedField label="主机 IP" draft={targetHost} commit={commitHost} placeholder="自动探测" />
          <AdvancedField label="雷达 IP" readOnlyValue={lidarIp} />
          <AdvancedField label="测距噪声 (mm)" draft={noise} commit={commitNoise} inputMode="decimal" />
        </AdvancedPanel>
      </div>
    </PeripheralCard>
  );
}

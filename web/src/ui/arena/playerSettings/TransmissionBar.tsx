import { MatchStage, type SensorsBridgeStatus } from '@/contracts';
import { useAppStore } from '@/store';

function StatusDot({ online }: { online: boolean }) {
  return <span className="h-[7px] w-[7px] rounded-full" style={{ backgroundColor: online ? '#36D97C' : '#C84048' }} />;
}

export function TransmissionBar({ loggedIn, sensorsStatusOverride }: {
  loggedIn: boolean;
  sensorsStatusOverride?: SensorsBridgeStatus;
}) {
  const sensorsStatus = useAppStore((s) => sensorsStatusOverride ?? s.sensorsStatus);
  const connected = useAppStore((s) => s.capabilities.localEngineConnected);
  const stage = useAppStore((s) => s.matchSnapshot?.stage);
  const hasActiveCamera = sensorsStatus.enabled && sensorsStatus.cameraBandwidthMbps > 0;
  const cameraOnline = hasActiveCamera || loggedIn;
  const indicators = [
    ['图传串口', sensorsStatus.cdcSerialAttached || loggedIn],
    ['图传USB口', cameraOnline],
    ['连接状态', loggedIn || (connected && (sensorsStatus.enabled || sensorsStatus.cdcSerialAttached))],
  ] as const;

  return (
    <div className="h-[40px] px-[24px] bg-[#16191F] border-t border-[#313640] flex items-center justify-between text-[12px]">
      <div className="flex items-center gap-[16px]">
        <span className="text-[13.5px] font-bold text-[#EFF4F8]">图传</span>
        {indicators.map(([label, online]) => (
          <span key={label} className="inline-flex items-center gap-[6px] text-[#C8D0DA]">
            <StatusDot online={online} />
            <span>{label}</span>
          </span>
        ))}
      </div>

      <div className="flex items-center gap-[20px]">
        <span className="inline-flex items-center gap-[6px]">
          <span className="text-[#8F99A6]">信道模式</span>
          <span className="text-[#DCE4EE]">{loggedIn ? '自动' : '-'}</span>
        </span>
        <span className="inline-flex items-center gap-[6px]">
          <span className="text-[#8F99A6]">速率</span>
          <StatusDot online={cameraOnline} />
          <span className="font-mono text-[#DCE4EE]">
            {hasActiveCamera ? `${sensorsStatus.cameraBandwidthMbps.toFixed(1)} Mbps` : '-'}
          </span>
        </span>
        <span className="inline-flex items-center gap-[6px]">
          <span className="text-[#8F99A6]">温度</span>
          <span className="text-[#DCE4EE]">-</span>
        </span>
        <span className="inline-flex items-center gap-[6px]">
          <span className="text-[#8F99A6]">模式</span>
          <span className="font-semibold text-[#EFF4F8]">
            {stage === MatchStage.InProgress ? '正赛' : '备赛'}
          </span>
        </span>
        <span className="inline-flex items-center gap-[6px]">
          <span className="text-[#8F99A6]">信道</span>
          <span className="text-[#DCE4EE]">{loggedIn ? '自动' : '-'}</span>
        </span>
      </div>
    </div>
  );
}

import { MatchStage, type SensorsBridgeStatus } from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';

function StatusDot({ online }: { online: boolean }) {
  return <span className="h-[7px] w-[7px] rounded-full" style={{ backgroundColor: online ? '#36D97C' : '#C84048' }} />;
}

export function TransmissionBar({ loggedIn, sensorsStatusOverride }: {
  loggedIn: boolean;
  sensorsStatusOverride?: SensorsBridgeStatus;
}) {
  const { t } = useI18n();
  const sensorsStatus = useAppStore((s) => sensorsStatusOverride ?? s.sensorsStatus);
  const connected = useAppStore((s) => s.capabilities.localEngineConnected);
  const stage = useAppStore((s) => s.matchSnapshot?.stage);
  const hasActiveCamera = sensorsStatus.enabled && sensorsStatus.cameraBandwidthMbps > 0;
  const cameraOnline = hasActiveCamera || loggedIn;
  const indicators = [
    [t('web.playerSettings.vtmSerial'), sensorsStatus.cdcSerialAttached || loggedIn],
    [t('web.playerSettings.vtmUsb'), cameraOnline],
    [t('web.playerSettings.vtmConnection'), loggedIn || (connected && (sensorsStatus.enabled || sensorsStatus.cdcSerialAttached))],
  ] as const;

  return (
    <div className="h-[40px] px-[24px] bg-[#16191F] border-t border-[#313640] flex items-center justify-between text-[12px]">
      <div className="flex items-center gap-[16px]">
        <span className="text-[13.5px] font-bold text-[#EFF4F8]">{t('web.playerSettings.vtmTitle')}</span>
        {indicators.map(([label, online]) => (
          <span key={label} className="inline-flex items-center gap-[6px] text-[#C8D0DA]">
            <StatusDot online={online} />
            <span>{label}</span>
          </span>
        ))}
      </div>

      <div className="flex items-center gap-[20px]">
        <span className="inline-flex items-center gap-[6px]">
          <span className="text-[#8F99A6]">{t('web.playerSettings.vtmChannelMode')}</span>
          <span className="text-[#DCE4EE]">{loggedIn ? t('web.playerSettings.autoShort') : '-'}</span>
        </span>
        <span className="inline-flex items-center gap-[6px]">
          <span className="text-[#8F99A6]">{t('web.playerSettings.vtmRate')}</span>
          <StatusDot online={cameraOnline} />
          <span className="font-mono text-[#DCE4EE]">
            {hasActiveCamera ? `${sensorsStatus.cameraBandwidthMbps.toFixed(1)} Mbps` : '-'}
          </span>
        </span>
        <span className="inline-flex items-center gap-[6px]">
          <span className="text-[#8F99A6]">{t('web.playerSettings.vtmTemp')}</span>
          <span className="text-[#DCE4EE]">-</span>
        </span>
        <span className="inline-flex items-center gap-[6px]">
          <span className="text-[#8F99A6]">{t('web.playerSettings.vtmMode')}</span>
          <span className="font-semibold text-[#EFF4F8]">
            {t(stage === MatchStage.InProgress ? 'web.playerSettings.vtmModeLive' : 'web.playerSettings.vtmModePrep')}
          </span>
        </span>
        <span className="inline-flex items-center gap-[6px]">
          <span className="text-[#8F99A6]">{t('web.playerSettings.vtmChannel')}</span>
          <span className="text-[#DCE4EE]">{loggedIn ? t('web.playerSettings.autoShort') : '-'}</span>
        </span>
      </div>
    </div>
  );
}

import { useState } from 'react';
import { ArrowRightLeft, MonitorSmartphone } from 'lucide-react';
import { useI18n } from '@/i18n';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import { useMobileArena } from '@/mobileArena';
import { useAppStore } from '@/store';
import { TacticalButton } from './TacticalButton';
import { Z_INDEX } from './zIndex';

export interface ControlLeaseBannerProps {
  className?: string;
}

export function ControlLeaseBanner({ className = '' }: ControlLeaseBannerProps) {
  const { t, language } = useI18n();
  const isEn = language === 'en-US';
  const handheld = useMobileArena();
  const screen = useAppStore((s) => s.screen);
  const capabilities = useAppStore((s) => s.capabilities);
  const lease = useAppStore((s) => s.lease);
  const commands = useAppStore((s) => s.commands);
  const pushToast = useAppStore((s) => s.pushToast);
  const [takingOver, setTakingOver] = useState(false);

  const showBanner =
    capabilities.localEngineConnected &&
    !lease.isSelfActiveController &&
    lease.activeControllerClientId !== null;

  if (!showBanner) return null;

  const rawOwner = lease.activeControllerLabel?.trim() || lease.activeControllerClientId?.trim() || '';
  const ownerLabel =
    !rawOwner || /^unknown$/i.test(rawOwner)
      ? isEn
        ? 'Other Client'
        : '其他客户端'
      : rawOwner;
  const ownerKind =
    lease.activeControllerKind === 'electron'
      ? isEn
        ? 'Desktop App'
        : '桌面端'
      : lease.activeControllerKind === 'browser'
        ? isEn
          ? 'Web Browser'
          : '网页端'
        : isEn
          ? 'Other Client'
          : '其他客户端';

  const handleTakeover = async () => {
    setTakingOver(true);
    try {
      await commands.requestControlTakeover?.();
    } catch (err) {
      pushToast('error', localizeRuntimeError(err, '接管控制权失败，请稍后重试'));
    } finally {
      setTakingOver(false);
    }
  };

  const isArena = screen === 'arena';
  const positionClass = isArena
    ? 'left-1/2 -translate-x-1/2 bottom-[44px] w-[min(640px,calc(100vw-2rem))]'
    : handheld
      ? 'left-1/2 -translate-x-1/2 top-[calc(env(safe-area-inset-top,0px)+60px)] w-[min(640px,calc(100vw-1.5rem))]'
      : 'right-4 top-[48px] w-[min(700px,calc(100vw-2rem))] md:w-[min(700px,calc(100vw-30rem))]';

  return (
    <div
      role="status"
      data-control-lease-banner
      style={{ zIndex: Z_INDEX.controlLeaseBanner }}
      className={`fixed z-[44] pointer-events-auto flex flex-wrap sm:flex-nowrap items-center justify-between gap-3 rounded-[6px] px-3.5 py-2 bg-[#1D150B]/94 border border-[#F4A261]/60 text-[#FDE4C8] backdrop-blur-md shadow-[0_12px_32px_rgba(2,6,14,0.72)] ${positionClass} ${className}`}
    >
      <div className="flex items-center gap-2.5 min-w-0 flex-1">
        <MonitorSmartphone className="w-5 h-5 text-[#F4A261] shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5 text-xs font-semibold tracking-wide">
            <span>{t('web.lease.title')}</span>
            <span className="px-1.5 py-0.5 rounded-[2px] bg-[#F4A261]/20 text-[#FFD0A3] sm-mono text-[10px]">
              {t('web.lease.owner', ownerLabel, ownerKind)}
            </span>
            <span className="text-[#F4A261]/80 sm-mono text-[10px]">
              {t('web.lease.clientsCount', lease.connectedClientsCount)}
            </span>
          </div>
          <p className="text-[11px] text-[#E6C7A3]/85 truncate">{t('web.lease.subtitle')}</p>
        </div>
      </div>

      <TacticalButton
        variant="amber"
        size="sm"
        className="shrink-0"
        loading={takingOver}
        leftIcon={<ArrowRightLeft className="w-3.5 h-3.5" />}
        onClick={() => void handleTakeover()}
      >
        {t('web.lease.takeover')}
      </TacticalButton>
    </div>
  );
}

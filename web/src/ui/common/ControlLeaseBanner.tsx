import React, { useState } from 'react';
import { ArrowRightLeft, MonitorSmartphone } from 'lucide-react';
import { useI18n } from '@/i18n';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import { useAppStore } from '@/store';
import { TacticalButton } from './TacticalButton';

export interface ControlLeaseBannerProps {
  className?: string;
}

export function ControlLeaseBanner({ className = '' }: ControlLeaseBannerProps) {
  const { t, language } = useI18n();
  const isEn = language === 'en-US';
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

  return (
    <div
      role="status"
      className={`flex flex-wrap items-center justify-between gap-3 px-4 py-2 bg-[#1D150B]/92 border-b border-[#F4A261]/55 text-[#FDE4C8] backdrop-blur-md shadow-lg ${className}`}
    >
      <div className="flex items-center gap-3 min-w-0">
        <MonitorSmartphone className="w-5 h-5 text-[#F4A261] shrink-0" />
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2 text-xs font-semibold tracking-wide">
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
        loading={takingOver}
        leftIcon={<ArrowRightLeft className="w-3.5 h-3.5" />}
        onClick={() => void handleTakeover()}
      >
        {t('web.lease.takeover')}
      </TacticalButton>
    </div>
  );
}

import React, { useState } from 'react';
import { ArrowRightLeft, MonitorSmartphone } from 'lucide-react';
import { useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { TacticalButton } from './TacticalButton';

export interface ControlLeaseBannerProps {
  className?: string;
}

export function ControlLeaseBanner({ className = '' }: ControlLeaseBannerProps) {
  const { t } = useI18n();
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

  const ownerLabel = lease.activeControllerLabel ?? lease.activeControllerClientId ?? 'Unknown';
  const ownerKind = lease.activeControllerKind === 'electron' ? 'Electron' : 'Browser';

  const handleTakeover = async () => {
    setTakingOver(true);
    try {
      await commands.requestControlTakeover?.();
      pushToast('success', t('web.lease.takeover'));
    } catch (err) {
      pushToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setTakingOver(false);
    }
  };

  return (
    <div
      role="status"
      className={`flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 bg-amber-950/90 border-b border-amber-400/50 text-amber-100 backdrop-blur-md shadow-lg ${className}`}
    >
      <div className="flex items-center gap-3 min-w-0">
        <MonitorSmartphone className="w-5 h-5 text-amber-300 shrink-0" />
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2 text-xs font-semibold tracking-wide">
            <span>{t('web.lease.title')}</span>
            <span className="px-1.5 py-0.5 rounded bg-amber-400/20 text-amber-200 font-mono text-[10px]">
              {t('web.lease.owner', ownerLabel, ownerKind)}
            </span>
            <span className="text-amber-300/80 font-mono text-[10px]">
              {t('web.lease.clientsCount', lease.connectedClientsCount)}
            </span>
          </div>
          <p className="text-[11px] text-amber-200/80 truncate">{t('web.lease.subtitle')}</p>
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

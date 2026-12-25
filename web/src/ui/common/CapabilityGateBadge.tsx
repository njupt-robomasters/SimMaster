import React from 'react';
import { CheckCircle2, Download, Lock, Zap } from 'lucide-react';
import type { EngineCapabilities } from '@/contracts';
import { useI18n } from '@/i18n';
import { useAppStore, type EngineCapabilityKey } from '@/store';
import { TacticalButton } from './TacticalButton';

export interface CapabilityGateBadgeProps {
  /** Reads directly from `EngineCapabilities` in the store unless `capabilities` is passed */
  requiredCapability?: EngineCapabilityKey;
  /** Optional explicit override computed by caller from capabilities */
  allowed?: boolean;
  capabilities?: EngineCapabilities;
  labelReady?: string;
  labelLocked?: string;
  showActions?: boolean;
  compact?: boolean;
  className?: string;
}

export function triggerLocalEngineWakeup(
  wakeupFn?: () => Promise<void> | void
): void {
  if (wakeupFn) {
    void wakeupFn();
    return;
  }
  if (typeof window !== 'undefined') {
    window.location.href = 'simmaster://launch';
  }
}

export function triggerDesktopDownload(downloadFn?: () => void): void {
  if (downloadFn) {
    downloadFn();
    return;
  }
  if (typeof window !== 'undefined') {
    window.open('https://github.com/SimMaster/SimMaster-Web/releases/latest', '_blank', 'noopener,noreferrer');
  }
}

export function CapabilityGateBadge({
  requiredCapability,
  allowed,
  capabilities: capsProp,
  labelReady,
  labelLocked,
  showActions = true,
  compact = false,
  className = '',
}: CapabilityGateBadgeProps) {
  const { t } = useI18n();
  const storeCaps = useAppStore((s) => s.capabilities);
  const commands = useAppStore((s) => s.commands);
  const pushToast = useAppStore((s) => s.pushToast);

  const caps = capsProp ?? storeCaps;
  const isAllowed =
    typeof allowed === 'boolean'
      ? allowed
      : requiredCapability
        ? Boolean(caps[requiredCapability])
        : caps.localEngineConnected;

  if (isAllowed) {
    return (
      <span
        className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium bg-emerald-500/15 text-emerald-300 border border-emerald-400/30 ${className}`}
      >
        <CheckCircle2 className="w-3 h-3 shrink-0" />
        {labelReady ?? t('web.capability.ready')}
      </span>
    );
  }

  return (
    <div className={`inline-flex flex-wrap items-center gap-1.5 ${className}`}>
      <span className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium bg-amber-500/15 text-amber-300 border border-amber-400/30">
        <Lock className="w-3 h-3 shrink-0" />
        {labelLocked ?? t('web.capability.requiresLocalEngine')}
      </span>
      {showActions && (
        <>
          <TacticalButton
            variant="amber"
            size="xs"
            cutSize={4}
            leftIcon={<Zap className="w-3 h-3" />}
            onClick={() => {
              triggerLocalEngineWakeup(commands.wakeupLocalEngine);
              pushToast('info', `${t('web.capability.wakeupEngine')} (simmaster://)`);
            }}
          >
            {compact ? t('web.capability.wakeupProtocol') : `${t('web.capability.wakeupEngine')} (simmaster://)`}
          </TacticalButton>
          {!compact && (
            <TacticalButton
              variant="secondary"
              size="xs"
              cutSize={4}
              leftIcon={<Download className="w-3 h-3" />}
              onClick={() => triggerDesktopDownload(commands.openDesktopDownload)}
            >
              {t('web.capability.downloadDesktop')}
            </TacticalButton>
          )}
        </>
      )}
    </div>
  );
}

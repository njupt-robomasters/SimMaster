import React from 'react';
import { RefreshCw } from 'lucide-react';
import { useI18n } from '@/i18n';
import { NAT_STYLES } from '@/ui/common/NatBadge';
import { useNatProbe } from '@/ui/common/useNatProbe';

export function LobbyNatStatus() {
  const { t } = useI18n();
  const { report, status, run } = useNatProbe(true);
  const type = report?.natType ?? 'unknown';
  const testing = status === 'testing';
  const name = !report ? t('web.nat.pending') : t(NAT_STYLES[type].label);
  const hint = status === 'failed' ? t('web.nat.detectFailed') : t(NAT_STYLES[type].hint);

  return (
    <button
      type="button"
      data-lobby-nat-retest
      data-nat-type={type}
      className="inline-flex items-center gap-1.5 rounded-[3px] px-2 h-[26px] text-[11px] text-[#9EB5CE] hover:bg-[#1D2C42] hover:text-white cursor-pointer whitespace-nowrap disabled:cursor-wait"
      title={hint}
      aria-label={t('web.nat.retest')}
      aria-busy={testing}
      disabled={testing}
      onClick={() => void run()}
    >
      {t('web.nat.local')}
      <span className="font-mono font-semibold" style={{ color: NAT_STYLES[type].color }}>
        {testing && type === 'unknown' ? t('web.nat.testing') : name}
      </span>
      <RefreshCw aria-hidden className={testing ? 'w-3 h-3 animate-spin' : 'w-3 h-3'} />
    </button>
  );
}

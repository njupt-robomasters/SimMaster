import React from 'react';
import { RefreshCw } from 'lucide-react';
import type { NatSummary, NatType } from '@/contracts/NatTypes';
import { useI18n } from '@/i18n';
import { NAT_STYLES } from '@/ui/common/NatBadge';
import { useNatProbe } from '@/ui/common/useNatProbe';

export function LobbyNatStatus() {
  const { t } = useI18n();
  const { report, status, run } = useNatProbe(true);
  const type = report?.natType ?? 'unknown';
  const testing = status === 'testing';
  const unknown = report ? t('web.nat.inconclusive') : t('web.nat.pending');
  const name = type === 'unknown' ? unknown : type;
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
        {testing && !report ? t('web.nat.testing') : name}
      </span>
      <RefreshCw aria-hidden className={testing ? 'w-3 h-3 animate-spin' : 'w-3 h-3'} />
    </button>
  );
}

const NAT_ORDER = Object.keys(NAT_STYLES) as NatType[];

export function RoomNatSummary({ summary = {} }: { summary?: NatSummary }) {
  const { t } = useI18n();
  const types = NAT_ORDER.filter((type) => (summary[type] ?? 0) > 0);
  const labels = types.map((type) => t('web.nat.count', type === 'unknown' ? t('web.nat.inconclusive') : type, summary[type]));
  return (
    <div
      data-lobby-nat-summary
      className="truncate font-mono text-[10.5px] text-[#9EB5CE] leading-tight"
      title={labels.join(' · ')}
    >
      {types.length === 0 && t('web.nat.pending')}
      {types.map((type, index) => (
        <React.Fragment key={type}>
          {index > 0 && ' · '}
          <span style={{ color: NAT_STYLES[type].color }}>{labels[index]}</span>
        </React.Fragment>
      ))}
    </div>
  );
}

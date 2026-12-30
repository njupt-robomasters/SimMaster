import React from 'react';
import { RefreshCw, ScanLine } from 'lucide-react';
import type { NatReport, StunProbeResult } from '@/contracts/NatTypes';
import { useI18n, type I18nContextValue } from '@/i18n';
import { TacticalActionBtn } from '@/ui/arena/arenaTheme';
import { NAT_STYLES } from '@/ui/common/NatBadge';
import { useNatProbe } from '@/ui/common/useNatProbe';

type Translate = I18nContextValue['t'];

function reflectedAddress(result: StunProbeResult, t: Translate): string {
  if (result.reachable && result.address && result.port) {
    const host = result.address.includes(':') ? '[' + result.address + ']' : result.address;
    return host + ':' + result.port;
  }
  switch (result.error) {
    case null: return '…';
    case 'cancelled': return t('web.nat.skipped');
    case 'timeout': return t('web.nat.timeout');
    case 'unsupported': return t('web.nat.unsupported');
    case 'invalid-url': return t('web.nat.invalidUrl');
    case 'no-srflx': return t('web.nat.noAddress');
    default: return result.error || t('web.network.statusOffline');
  }
}

function relayStatus(available: boolean | null, error: string | undefined, t: Translate): string {
  if (error === 'TURN_NOT_CONFIGURED' || error === 'EMPTY_ICE_SERVERS') return t('web.nat.unconfigured');
  if (error === 'TURN_FETCH_TIMEOUT') return t('web.nat.timeout');
  if (error === 'host-local-secret') return t('web.nat.turnIncomplete');
  if (error) return t('web.nat.turnFailed');
  if (available === null) return t('web.nat.unconfigured');
  return available ? t('web.nat.available') : t('web.nat.unavailable');
}

function ProbeResults({ report, turnError }: { report: NatReport; turnError?: string }) {
  const { t } = useI18n();
  const { natType, mappingConsistent, hasPublicIPv6, relayAvailable, stunResults } = report;
  const { color, hint, label } = NAT_STYLES[natType];
  const waiting = report.probing && natType === 'unknown';
  const mapping = mappingConsistent === null
    ? waiting ? '…' : t('web.nat.insufficient')
    : t(mappingConsistent ? 'web.nat.consistent' : 'web.nat.inconsistent');
  const replies = stunResults.filter((result) => result.reachable).length;
  const unknownHint = replies >= 2
    ? 'web.nat.hiddenMapping'
    : 'web.nat.needSamples';

  return (
    <div className="space-y-2.5 text-[11px] text-[#B4C6DA]" data-nat-results>
      <div className="flex gap-2 items-baseline leading-relaxed">
        <strong className="shrink-0 font-mono text-xs whitespace-nowrap" style={{ color }} data-nat-type={natType}>
          {waiting ? t('web.nat.replies', replies, stunResults.length) : t(label)}
        </strong>
        {!waiting && <span>{t(natType === 'unknown' ? unknownHint : hint)}</span>}
      </div>
      <dl className="grid grid-cols-3 divide-x divide-[#243850] rounded-[3px] border border-[#243850] bg-[#070C15]/85 py-2 text-center">
        <div className="px-1">
          <dt className="text-[#95ABC6]">{t('web.nat.mapping')}</dt>
          <dd className="font-semibold text-[#DCE8F5]">{mapping}</dd>
        </div>
        <div className="px-1">
          <dt className="text-[#95ABC6]">{t('web.nat.ipv6')}</dt>
          <dd className="font-semibold text-[#DCE8F5]">{report.probing && !hasPublicIPv6 ? '…' : t(hasPublicIPv6 ? 'web.nat.detected' : 'web.nat.absent')}</dd>
        </div>
        <div className="px-1">
          <dt className="text-[#95ABC6]">{t('web.nat.relay')}</dt>
          <dd className="font-semibold text-[#DCE8F5]" data-nat-turn-status>{report.relayPending || report.probing && relayAvailable === false ? '…' : relayStatus(relayAvailable, turnError, t)}</dd>
        </div>
      </dl>
      <ul className="divide-y divide-[#243850] font-mono text-[10.5px] select-text">
        {stunResults.map((result) => (
          <li key={result.url} data-nat-stun={result.url} className="grid grid-cols-[1fr_auto] items-center gap-x-2 py-1.5">
            <span className="break-all text-[#DCE8F5]">{result.url}</span>
            <span className="tabular-nums text-[#95ABC6]">{(result.reachable || result.error) && result.error !== 'cancelled' && Math.round(result.elapsedMs) + ' ms'}</span>
            <span className={'col-span-2 break-all ' + (result.reachable ? 'text-[#69DBC2]' : result.error && result.error !== 'cancelled' ? 'text-[#F4DB75]' : 'text-[#95ABC6]')}>
              {reflectedAddress(result, t)}
            </span>
          </li>
        ))}
      </ul>
      {report.iceCandidateErrors.length > 0 && (
        <details className="text-[#9EB5CE]">
          <summary className="cursor-pointer">{t('web.nat.candidateErrors', report.iceCandidateErrors.length)}</summary>
          <ul className="mt-1.5 space-y-1 font-mono text-[10.5px] break-all select-text">
            {report.iceCandidateErrors.map(({ url, errorCode, errorText }, index) => (
              <li key={index}>{url} · {errorCode} {errorText}</li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

export function NatDiagnostics() {
  const { t } = useI18n();
  const { report, status, run, turnError } = useNatProbe();
  const testing = status === 'testing';
  return (
    <section className="space-y-2.5" aria-live="polite" aria-busy={testing}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-[13.5px] font-bold text-[#F1F6FC]">
          <ScanLine className="w-4 h-4 text-[#38C8E8]" />
          {t('web.nat.title')}
        </h2>
        <TacticalActionBtn
          data-nat-test-btn
          variant="primary"
          className="py-1 px-2.5 text-[11px]"
          disabled={testing}
          onClick={() => void run()}
        >
          <RefreshCw className={testing ? 'w-3 h-3 animate-spin' : 'w-3 h-3'} />
          {t(testing ? 'web.nat.testing' : 'web.nat.start')}
        </TacticalActionBtn>
      </div>
      {status === 'failed' && <p className="text-[11px] text-[#E5AB77]">{t('web.nat.detectFailed')}</p>}
      {report && (report.probing || status === 'idle') && <ProbeResults report={report} turnError={turnError} />}
    </section>
  );
}

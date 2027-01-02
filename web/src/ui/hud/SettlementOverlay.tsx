import emblem from '@/assets/images/brand/emblem.png';
import { useState } from 'react';
import { createPortal } from 'react-dom';
import { RotateCcw, X } from 'lucide-react';
import type { MatchSnapshot, TeamSide } from '@/contracts';
import { createLanguageTranslator, resolveLanguagePreference, useI18n } from '@/i18n';
import { useAppStore } from '@/store';
import { formatMatchClock } from './hudUtils';
import { SettlementBreakdown } from './settlement/SettlementBreakdown';
import { SettlementBurstCanvas } from './settlement/SettlementBurstCanvas';
import { settlementReason } from './settlement/settlementStats';
import { useSettlementPlayback } from './settlement/useSettlementPlayback';

export interface SettlementOverlayProps {
  handheld?: boolean;
  snapshot: MatchSnapshot;
  viewerTeam: TeamSide;
  /** Optional stage override (1 = dramatic burst, 2 = stats panel) */
  stageOverride?: 1 | 2;
  /** Whether local user is Host/Admin (or Solo) allowed to reset the match (defaults to true) */
  canManageRoom?: boolean;
  /** Whether currently in a multiplayer room (defaults to false) */
  isMultiplayer?: boolean;
  onRematch?: () => void;
  onClose?: () => void;
  onReturnToLobby?: () => void;
}

function WinnerLabel({ red }: { red: boolean }) {
  return (
    <span
      className={`bg-gradient-to-b from-[#FFFCE4] via-[#FFDF92] to-[#B27B3D] bg-clip-text font-mono text-sm font-black italic tracking-wider text-transparent max-[60rem]:absolute max-[60rem]:bottom-full min-[60rem]:text-4xl ${red ? 'right-0' : 'left-0'}`}
      style={{ filter: 'drop-shadow(0 0 12px rgba(255,191,80,0.70))' }}
    >
      WINNER
    </span>
  );
}

export function SettlementOverlay({
  handheld = false,
  snapshot,
  viewerTeam,
  stageOverride,
  canManageRoom = true,
  isMultiplayer = false,
  onRematch,
  onClose,
}: SettlementOverlayProps) {
  const [emblemErr, setEmblemErr] = useState(false);
  const { language: i18nLanguage, languagePreference } = useI18n();
  const storeLanguage = useAppStore((s) => s.language);
  const effectiveLang =
    languagePreference !== 'auto'
      ? i18nLanguage
      : resolveLanguagePreference(storeLanguage);
  const en = effectiveLang === 'en-US';
  const t = createLanguageTranslator(effectiveLang);
  const {
    visible,
    showBurst,
    showPanel,
    initialPanelFade,
    staticBurstTime,
    readElapsedSec,
    burstWrapRef,
    panelRef,
    skipBurst,
    dismiss,
  } = useSettlementPlayback(snapshot, stageOverride, onClose);
  if (!visible) return null;

  const reason = settlementReason(snapshot);
  const renderEmblem = (side: 'Red' | 'Blue') => !emblemErr ? (
    <img
      src={emblem}
      alt={side}
      onError={() => setEmblemErr(true)}
      className="h-5 w-5 object-contain min-[60rem]:h-10 min-[60rem]:w-10"
    />
  ) : (
    <span className="font-mono text-2xl font-black italic text-white">S</span>
  );

  const teamScore = (red: boolean) => (
    <div className={`relative flex items-center gap-1 sm:gap-3 min-[60rem]:gap-5 ${red ? 'flex-row-reverse' : ''}`}>
      <span className={`font-mono text-2xl font-black sm:text-4xl min-[60rem]:text-7xl ${red ? 'text-[#FF625B]' : 'text-[#56C3FF]'}`}>
        {red ? snapshot.redScore : snapshot.blueScore}
      </span>
      <div className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full min-[60rem]:h-[66px] min-[60rem]:w-[66px] ${red ? 'bg-[#EB403A]' : 'bg-[#148CDA]'}`}>
        {renderEmblem(red ? 'Red' : 'Blue')}
      </div>
      {!reason.isAborted && snapshot.winnerTeam === (red ? 1 : 2) && <WinnerLabel red={red} />}
    </div>
  );

  const overlayContent = (
    <div
      className="pointer-events-auto fixed inset-0 z-[95] flex flex-col items-center justify-center overflow-hidden bg-[#02070E]/75"
      data-settlement-overlay
      data-handheld-settlement={handheld || undefined}
    >
      {showBurst && (
        <div
          ref={burstWrapRef}
          className="absolute inset-0 cursor-pointer"
          style={{ opacity: 1 - initialPanelFade }}
          onClick={skipBurst}
          title={t('web.settlement.skipBurstTitle')}
        >
          <SettlementBurstCanvas
            winnerTeam={snapshot.winnerTeam}
            viewerTeam={viewerTeam}
            reason={reason}
            language={effectiveLang}
            elapsedSec={staticBurstTime}
            readElapsedSec={readElapsedSec}
          />
        </div>
      )}

      {showPanel && (
        <div
          ref={panelRef}
          className="relative flex max-h-[calc(100dvh-24px)] w-[calc(100%-24px)] max-w-[1160px] flex-col overflow-hidden px-2 py-3 text-[#F7FBFF] shadow-2xl sm:px-6 [@media(min-height:820px)]:py-5"
          style={{
            opacity: initialPanelFade,
            transform: `translateY(${((1 - initialPanelFade) * 24).toFixed(1)}px)`,
            background:
              'linear-gradient(180deg, rgba(30,40,52,0.94) 0%, rgba(13,19,28,0.94) 38%, rgba(3,7,10,0.94) 100%)',
            clipPath:
              'polygon(20px 0, calc(100% - 20px) 0, 100% 20px, 100% calc(100% - 20px), calc(100% - 20px) 100%, 20px 100%, 0 calc(100% - 20px), 0 20px)',
            borderLeft: '3px solid #EF524C',
            borderRight: '3px solid #54BFFF',
            borderTop: '1px solid rgba(148, 163, 184, 0.25)',
            borderBottom: '1px solid rgba(148, 163, 184, 0.25)',
          }}
          role="dialog"
          aria-label={t('web.settlement.dialogLabel')}
          data-settlement-stage="2"
        >
          {!handheld && (
            <button
              type="button"
              onClick={dismiss}
              data-settlement-close-btn
              aria-label={t('web.settlement.closeAria')}
              title={t('web.settlement.closeTitle')}
              className="absolute right-4 top-3 z-20 inline-flex h-8 w-8 items-center justify-center rounded-[4px] border border-[#475D78]/70 bg-[#121B28]/85 text-[#C8D8E8] transition hover:border-[#7CE6FC]/75 hover:bg-[#1B2A3E] hover:text-white cursor-pointer"
            >
              <X className="h-4 w-4" />
            </button>
          )}
          <div data-settlement-scroll className="min-h-0 overflow-y-auto overscroll-contain [scrollbar-width:thin]">
            <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-1 sm:gap-3 min-[60rem]:gap-5">
              {teamScore(true)}
              <div className="flex flex-col items-center sm:px-2">
                <span className="rounded-full bg-white px-2 py-0.5 text-xs font-black text-[#10151E] sm:px-4 sm:text-sm">
                  {t('web.settlement.roundBadge', Math.max(1, snapshot.currentRound), Math.max(1, snapshot.totalRounds))}
                </span>
                <span className="mt-1 text-[12px] text-[#B9C6CF]">{t('web.settlement.roundDuration')}</span>
                <span className="font-mono text-2xl font-black leading-tight text-white sm:text-3xl">
                  {formatMatchClock(snapshot.elapsedSeconds)}
                </span>
              </div>
              {teamScore(false)}
            </div>

            <div className="my-2 flex items-center gap-4 [@media(min-height:820px)]:my-3">
              <div className="h-px flex-1 bg-[#42505D]" />
              <span className="text-[16px] font-semibold text-[#F6DC96]">
                {en ? reason.labelEn : reason.labelZh}
              </span>
              <div className="h-px flex-1 bg-[#42505D]" />
            </div>

            <SettlementBreakdown snapshot={snapshot} />
          </div>

          <div className={handheld ? 'mt-2 flex shrink-0 items-center justify-center gap-4 border-t border-slate-600/40 pt-2'
            : 'mt-3 flex shrink-0 flex-col items-center justify-center gap-1 border-t border-slate-600/40 pt-2 [@media(min-height:820px)]:mt-5 [@media(min-height:820px)]:gap-2.5 [@media(min-height:820px)]:pt-4'}>
            {canManageRoom && onRematch ? (
              <button
                type="button"
                onClick={onRematch}
                data-settlement-reset-btn
                className="inline-flex items-center gap-2 rounded-[4px] border border-sky-400/80 bg-sky-600/85 px-5 py-2 text-sm font-bold text-white transition hover:bg-sky-500 cursor-pointer"
              >
                <RotateCcw className="h-4 w-4" />
                {t('web.settlement.resetMatch')}
              </button>
            ) : isMultiplayer && !canManageRoom ? (
              <div
                data-settlement-wait-host
                className="rounded-[4px] border border-amber-400/45 bg-amber-950/45 px-4 py-1.5 text-[13px] font-semibold text-amber-200"
              >
                {t('web.settlement.waitingHostReset')}
              </div>
            ) : null}
            {handheld ? (
              <button type="button" data-handheld-close onClick={dismiss}
                className="min-h-11 min-w-24 rounded-md border border-[#446888] bg-[#142639] px-4 text-sm font-semibold">
                {t('web.common.close')}
              </button>
            ) : <div
              data-settlement-esc-hint
              className="text-center text-[12px] font-semibold tracking-wide text-slate-400"
            >
              {t('web.settlement.escCloseHint')}
            </div>}
          </div>
        </div>
      )}
    </div>
  );

  if (typeof document !== 'undefined' && document.body) {
    return createPortal(overlayContent, document.body);
  }
  return overlayContent;
}

import React from 'react';
import { createLanguageTranslator, useI18n, type SupportedLanguage } from '@/i18n';
import type { PlayerActionKind } from '@/contracts';
import type { SupplyModalMode } from '../hudTypes';
import { HandheldRespawnActions } from '@/ui/handheld/HandheldRespawnActions';

export interface TacticalChamferModalProps {
  width: number;
  accentColor: string;
  borderColor: string;
  children: React.ReactNode;
  ariaLabel: string;
  dataAttr?: string;
}

export interface RespawnCardModalProps {
  handheld?: boolean;
  language?: SupportedLanguage;
  confirmKey?: string;
  buybackKey?: string;
  isPractice?: boolean;
  paused?: boolean;
  is7v7: boolean;
  timedRespawn: boolean;
  automaticRespawn?: boolean;
  respawnCost: number;
  respawnRemaining: number;
  respawnReady: boolean;
  respawnPct: number;
  canBuyImmediateRespawn: boolean;
  onPlayerAction?: (action: PlayerActionKind, amount?: number) => void;
  onModalChange?: (mode: SupplyModalMode) => void;
}

/** Shared chamfered frame shell for supply, remote exchange, and respawn dialogs. */
export function TacticalChamferModal({
  width,
  accentColor,
  borderColor,
  children,
  ariaLabel,
  dataAttr,
}: TacticalChamferModalProps) {
  return (
    <div
      className="pointer-events-auto relative w-full text-slate-100 shadow-2xl"
      style={{
        maxWidth: width,
        scale: 'var(--player-mask-scale, 1)',
        background: 'rgba(13, 21, 33, 0.94)',
        border: `1px solid ${borderColor}`,
        boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.06), 0 20px 48px rgba(2, 6, 14, 0.72)',
        clipPath:
          'polygon(10px 0, calc(100% - 10px) 0, 100% 10px, 100% calc(100% - 10px), calc(100% - 10px) 100%, 10px 100%, 0 calc(100% - 10px), 0 10px)',
        padding: '16px 22px',
      }}
      role="dialog"
      aria-label={ariaLabel}
      data-hud-modal={dataAttr}
    >
      <div
        className="pointer-events-none absolute inset-x-3 top-0 h-[2px]"
        style={{ background: accentColor, boxShadow: `0 0 10px ${accentColor}` }}
      />
      {children}
    </div>
  );
}

/** Respawn countdown and confirmation modal (free respawn or immediate gold buyout). */
export function RespawnCardModal({
  handheld = false,
  language: languageProp,
  confirmKey = 'Y',
  buybackKey = 'F1',
  isPractice = false,
  paused = false,
  is7v7,
  timedRespawn,
  automaticRespawn = false,
  respawnCost,
  respawnRemaining,
  respawnReady,
  respawnPct,
  canBuyImmediateRespawn,
  onPlayerAction,
  onModalChange,
}: RespawnCardModalProps) {
  const { language: ctxLanguage } = useI18n();
  const effectiveLang = languageProp ?? ctxLanguage;
  const t = createLanguageTranslator(effectiveLang);
  const eliminated = !isPractice && !timedRespawn;
  const title = eliminated ? t('web.respawn.eliminated')
    : paused ? t('web.respawn.matchPaused')
    : automaticRespawn ? t('web.respawn.autoRespawn')
    : respawnReady ? t('web.respawn.ready')
    : t('web.respawn.respawning');
  const freeHint = isPractice
    ? t('web.respawn.practiceHint')
    : is7v7
      ? t('web.respawn.freeHint7v7')
      : t('web.respawn.freeHintAuto');
  return (
    <div
      className={`pointer-events-none fixed inset-0 z-[8] flex items-center justify-center ${handheld ? 'hh-respawn' : 'p-4'}`}
      style={{ background: 'radial-gradient(ellipse at center, #777B7F 0%, #55595D 65%, #292E33 100%)' }}
      data-respawn-screen
    >
      <TacticalChamferModal
        width={496}
        accentColor="#36D97C"
        borderColor="rgba(54, 217, 124, 0.48)"
        ariaLabel={eliminated ? title : t('web.respawn.dialogAria')}
        dataAttr="respawn-card"
      >
        <div className={`flex flex-col ${handheld ? 'gap-2.5' : 'gap-[16px]'}`}>
          <div className="flex items-center justify-center gap-2.5">
            <span className="text-[22px] font-bold text-[#F4F8FC]">
              {title}
            </span>
            {!eliminated && !respawnReady && respawnRemaining > 0 && (
              <span className="font-mono text-[22px] font-black text-[#48E89A]">
                {Math.ceil(respawnRemaining)}s
              </span>
            )}
          </div>
          {!eliminated && <>
            <div className="h-[10px] w-full rounded-[4px] bg-[#1D2A38] p-[1px]">
              <div
                className="h-full rounded-[3px] bg-[#36D97C] transition-[width] duration-150"
                style={{ width: `${respawnPct.toFixed(1)}%` }}
              />
            </div>
            {!automaticRespawn && handheld && (
              <HandheldRespawnActions key={`${canBuyImmediateRespawn}-${respawnCost}`}
                language={effectiveLang} respawnReady={respawnReady} canBuyImmediateRespawn={canBuyImmediateRespawn}
                respawnCost={respawnCost} onPlayerAction={onPlayerAction} onModalChange={onModalChange} />
            )}
            {!automaticRespawn && !handheld && <div className="grid grid-cols-2 gap-3.5">
              {is7v7 && (
                <button
                  type="button"
                  data-respawn-buyback-btn
                  disabled={!canBuyImmediateRespawn}
                  onClick={() => {
                    onPlayerAction?.('buy-respawn');
                    onModalChange?.('none');
                  }}
                  className="h-[40px] cursor-pointer rounded-[4px] border border-[#D8A73C] bg-[#36280E] px-3 text-[13.5px] font-bold text-[#FFE599] transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-42"
                >
                  <span>{t('web.respawn.buybackBtn', buybackKey)}</span>
                  <span className="ml-1.5 font-mono text-[11.5px] opacity-85">({t('web.supply.goldCost', respawnCost)})</span>
                </button>
              )}
              <button
                type="button"
                data-respawn-free-btn
                disabled={!respawnReady}
                onClick={() => {
                  onPlayerAction?.('confirm-respawn');
                  onModalChange?.('none');
                }}
                className={`h-[40px] cursor-pointer rounded-[4px] border border-[#3AD684] bg-[#18382C] px-3 text-[13.5px] font-bold text-[#E8FFF4] transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-42 ${is7v7 ? '' : 'col-span-2'}`}
              >
                {timedRespawn ? t('web.respawn.freeBtn', confirmKey) : t('web.respawn.confirmBtn', confirmKey)}
              </button>
            </div>}
            <div className="flex items-start gap-2.5 rounded-[4px] border border-[#334A62] bg-[#182434]/35 px-3 py-2.5">
              <span className="mt-0.5 shrink-0 rounded-[3px] bg-[#E88A2E] px-1.5 py-0.5 text-[10.5px] font-black text-[#10141B]">
                {t('web.respawn.tipBadge')}
              </span>
              <div className="flex flex-1 flex-col gap-0.5 text-[11.5px] text-[#B4C6DA]">
                <span>{freeHint}</span>
                {is7v7 && <span>{t('web.respawn.buybackHint')}</span>}
              </div>
            </div>
          </>}
        </div>
      </TacticalChamferModal>
    </div>
  );
}

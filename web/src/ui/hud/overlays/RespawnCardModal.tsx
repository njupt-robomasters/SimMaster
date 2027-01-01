import React from 'react';
import type { SupportedLanguage } from '@/i18n';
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
  language = 'zh-CN',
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
  const en = language === 'en-US';
  const eliminated = !isPractice && !timedRespawn;
  const title = eliminated ? (en ? 'Eliminated' : '已阵亡')
    : paused ? (en ? 'Match paused' : '比赛暂停')
    : automaticRespawn ? (en ? 'Auto respawn' : '自动复活')
    : respawnReady ? (en ? 'Ready to respawn' : '复活读条完成')
    : (en ? 'Respawning' : '复活中');
  const freeHint = isPractice
    ? (en ? 'Free respawn restores full HP immediately.' : '练习阶段免费复活立即满血')
    : is7v7
      ? (en
        ? 'Free respawn grants at least 10s of invincibility. Clear weakness at your supply zone, outpost or base.'
        : '免费复活后至少无敌 10 秒，返回己方补给区、前哨站或基地解除虚弱')
      : (en
        ? 'Return to your supply zone to end weakness and invincibility.'
        : '自动复活后返回己方补给区解除虚弱与无敌');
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
        ariaLabel={eliminated ? title : en ? 'Respawn' : '复活确认'}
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
                language={language} respawnReady={respawnReady} canBuyImmediateRespawn={canBuyImmediateRespawn}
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
                  <span>{en ? `Buyback [${buybackKey}]` : `买活[ ${buybackKey} ]`}</span>
                  <span className="ml-1.5 font-mono text-[11.5px] opacity-85">({respawnCost} {en ? 'gold' : '金币'})</span>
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
                {timedRespawn ? (en ? `Free respawn [${confirmKey}]` : `免费复活[ ${confirmKey} ]`) : (en ? `Respawn [${confirmKey}]` : `确认复活[ ${confirmKey} ]`)}
              </button>
            </div>}
            <div className="flex items-start gap-2.5 rounded-[4px] border border-[#334A62] bg-[#182434]/35 px-3 py-2.5">
              <span className="mt-0.5 shrink-0 rounded-[3px] bg-[#E88A2E] px-1.5 py-0.5 text-[10.5px] font-black text-[#10141B]">
                {en ? 'Tip' : '提示'}
              </span>
              <div className="flex flex-1 flex-col gap-0.5 text-[11.5px] text-[#B4C6DA]">
                <span>{freeHint}</span>
                {is7v7 && <span>{en
                  ? 'Buyback restores full HP, grants 3s of invincibility and doubles chassis power for 4s.'
                  : '买活后满血，无敌 3 秒，底盘功率翻倍 4 秒'}</span>}
              </div>
            </div>
          </>}
        </div>
      </TacticalChamferModal>
    </div>
  );
}

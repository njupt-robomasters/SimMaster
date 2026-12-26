import React from 'react';
import type { PlayerActionKind } from '@/contracts';
import type { SupplyModalMode } from '../hudTypes';

export interface TacticalChamferModalProps {
  width: number;
  accentColor: string;
  borderColor: string;
  children: React.ReactNode;
  ariaLabel: string;
  dataAttr?: string;
}

export interface RespawnCardModalProps {
  is7v7: boolean;
  isDeadOverlay: boolean;
  timedRespawn: boolean;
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
      className="relative w-full text-slate-100 shadow-2xl"
      style={{
        maxWidth: width,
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
  is7v7,
  isDeadOverlay,
  timedRespawn,
  respawnCost,
  respawnRemaining,
  respawnReady,
  respawnPct,
  canBuyImmediateRespawn,
  onPlayerAction,
  onModalChange,
}: RespawnCardModalProps) {
  return (
    <div className="pointer-events-none fixed inset-0 z-40 flex items-center justify-center bg-[#080C12]/55 p-4 backdrop-blur-[2px]">
      <div className="pointer-events-auto flex w-full justify-center">
        <TacticalChamferModal
          width={496}
          accentColor="#36D97C"
          borderColor="rgba(54, 217, 124, 0.48)"
          ariaLabel="复活确认"
          dataAttr="respawn-card"
        >
          <div className="flex flex-col gap-[16px]">
            <div className="flex items-center justify-center gap-2.5">
              <span className="text-[22px] font-bold text-[#F4F8FC]">
                {respawnReady ? '复活读条完成' : '复活中'}
              </span>
              {!respawnReady && (
                <span className="font-mono text-[22px] font-black text-[#48E89A]">
                  {Math.ceil(respawnRemaining)}s
                </span>
              )}
            </div>

            <div className="h-[10px] w-full rounded-[4px] bg-[#1D2A38] p-[1px]">
              <div
                className="h-full rounded-[3px] bg-[#36D97C] transition-[width] duration-150"
                style={{ width: `${respawnPct.toFixed(1)}%` }}
              />
            </div>

            <div className="grid grid-cols-2 gap-3.5">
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
                  <span>买活[ F1 ]</span>
                  <span className="ml-1.5 font-mono text-[11.5px] opacity-85">({respawnCost} 金币)</span>
                </button>
              )}
              <button
                type="button"
                data-respawn-free-btn
                disabled={isDeadOverlay && !respawnReady}
                onClick={() => {
                  if (isDeadOverlay) onPlayerAction?.('confirm-respawn');
                  else if (canBuyImmediateRespawn) onPlayerAction?.('buy-respawn');
                  onModalChange?.('none');
                }}
                className={`h-[40px] cursor-pointer rounded-[4px] border border-[#3AD684] bg-[#18382C] px-3 text-[13.5px] font-bold text-[#E8FFF4] transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-42 ${is7v7 ? '' : 'col-span-2'}`}
              >
                {timedRespawn ? '免费复活[ Y ]' : '确认复活[ Y ]'}
              </button>
            </div>

            <div className="flex items-start gap-2.5 rounded-[4px] border border-[#334A62] bg-[#182434]/35 px-3 py-2.5">
              <span className="mt-0.5 shrink-0 rounded-[3px] bg-[#E88A2E] px-1.5 py-0.5 text-[10.5px] font-black text-[#10141B]">
                提示
              </span>
              <div className="flex flex-1 flex-col gap-0.5 text-[11.5px] text-[#B4C6DA]">
                <span>
                  {is7v7
                    ? '免费复活后进入虚弱与无敌状态，返回己方补给/前哨/基地解除'
                    : '免费复活后进入虚弱与无敌状态，返回己方补给区解除'}
                </span>
                {is7v7 && <span>立即复活后满血，无敌 3 秒，底盘功率翻倍 4 秒</span>}
              </div>
              {!isDeadOverlay && (
                <button
                  type="button"
                  onClick={() => onModalChange?.('none')}
                  className="shrink-0 cursor-pointer rounded border border-slate-500/60 bg-slate-800/80 px-2 py-0.5 text-[11px] font-semibold text-slate-200 hover:bg-slate-700"
                >
                  关闭 (N)
                </button>
              )}
            </div>
          </div>
        </TacticalChamferModal>
      </div>
    </div>
  );
}

import { useState } from 'react';
import { createPortal } from 'react-dom';
import { RotateCcw } from 'lucide-react';
import type { MatchSnapshot, TeamSide } from '@/contracts';
import { formatMatchClock, getWinReasonInfo } from './hudUtils';
import { SettlementBreakdown } from './settlement/SettlementBreakdown';
import { SettlementBurstCanvas } from './settlement/SettlementBurstCanvas';
import { useLastLiveAmmo, useSettlementPlayback } from './settlement/useSettlementPlayback';

export interface SettlementOverlayProps {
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

function WinnerLabel() {
  return (
    <span
      className="bg-gradient-to-b from-[#FFFCE4] via-[#FFDF92] to-[#B27B3D] bg-clip-text font-mono text-2xl font-black italic tracking-wider text-transparent sm:text-4xl"
      style={{ filter: 'drop-shadow(0 0 12px rgba(255,191,80,0.70))' }}
    >
      WINNER
    </span>
  );
}

export function SettlementOverlay({
  snapshot,
  viewerTeam,
  stageOverride,
  canManageRoom = true,
  isMultiplayer = false,
  onRematch,
  onClose,
}: SettlementOverlayProps) {
  const [emblemErr, setEmblemErr] = useState(false);
  const lastLiveAmmo = useLastLiveAmmo(snapshot);
  const { visible, panelFade, effectiveTime, skipBurst } = useSettlementPlayback(
    snapshot,
    stageOverride,
    onClose,
  );
  if (!visible) return null;

  const reason = getWinReasonInfo(snapshot.winReasonCode);
  const renderEmblem = (side: 'Red' | 'Blue') => !emblemErr ? (
    <img
      src="./assets/images/brand/emblem.png"
      alt={side}
      onError={() => setEmblemErr(true)}
      className="h-10 w-10 object-contain"
    />
  ) : (
    <span className="font-mono text-2xl font-black italic text-white">S</span>
  );

  const overlayContent = (
    <div
      className="pointer-events-auto fixed inset-0 z-[95] flex flex-col items-center justify-center overflow-hidden bg-[#02070E]/75"
      data-settlement-overlay
    >
      {panelFade < 1 && (
        <div
          className="absolute inset-0 cursor-pointer"
          style={{ opacity: 1 - panelFade }}
          onClick={skipBurst}
          title="点击查看详细战绩"
        >
          <SettlementBurstCanvas
            winnerTeam={snapshot.winnerTeam}
            viewerTeam={viewerTeam}
            reason={reason}
            elapsedSec={effectiveTime}
          />
        </div>
      )}

      {panelFade > 0 && (
        <div
          className="relative mx-4 flex max-h-[90vh] w-full max-w-[1160px] flex-col overflow-y-auto px-6 py-5 text-[#F7FBFF] shadow-2xl"
          style={{
            opacity: panelFade,
            transform: `translateY(${((1 - panelFade) * 24).toFixed(1)}px)`,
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
          aria-label="比赛结算统计"
          data-settlement-stage="2"
        >
          <div className="grid grid-cols-[1fr_auto_auto_auto_auto_auto_1fr] items-center gap-3 sm:gap-5">
            <div className="flex justify-end">
              {!reason.isAborted && snapshot.winnerTeam === 1 && <WinnerLabel />}
            </div>

            <div className="flex h-[56px] w-[56px] items-center justify-center rounded-full bg-[#EB403A] sm:h-[66px] sm:w-[66px]">
              {renderEmblem('Red')}
            </div>

            <span className="font-mono text-5xl font-black text-[#FF625B] sm:text-7xl">
              {snapshot.redScore}
            </span>

            <div className="flex flex-col items-center px-2">
              <span className="rounded-full bg-white px-4 py-0.5 text-sm font-black text-[#10151E]">
                第 {Math.max(1, snapshot.currentRound)}/{Math.max(1, snapshot.totalRounds)} 局
              </span>
              <span className="mt-1 text-[12px] text-[#B9C6CF]">本局用时</span>
              <span className="font-mono text-3xl font-black leading-tight text-white">
                {formatMatchClock(snapshot.elapsedSeconds)}
              </span>
            </div>

            <span className="font-mono text-5xl font-black text-[#56C3FF] sm:text-7xl">
              {snapshot.blueScore}
            </span>

            <div className="flex h-[56px] w-[56px] items-center justify-center rounded-full bg-[#148CDA] sm:h-[66px] sm:w-[66px]">
              {renderEmblem('Blue')}
            </div>

            <div className="flex justify-start">
              {!reason.isAborted && snapshot.winnerTeam === 2 && <WinnerLabel />}
            </div>
          </div>

          <div className="my-3 flex items-center gap-4">
            <div className="h-px flex-1 bg-[#42505D]" />
            <span className="text-[16px] font-semibold text-[#F6DC96]">{reason.labelZh}</span>
            <div className="h-px flex-1 bg-[#42505D]" />
          </div>

          <SettlementBreakdown snapshot={snapshot} lastLiveAmmo={lastLiveAmmo} />

          {/* Native-Aligned Footer: ESC-only panel close + Host/Solo reset or Guest wait status */}
          <div className="mt-5 flex flex-col items-center justify-center gap-2.5 border-t border-slate-600/40 pt-4">
            {canManageRoom && onRematch ? (
              <button
                type="button"
                onClick={onRematch}
                data-settlement-reset-btn
                className="inline-flex items-center gap-2 rounded-[4px] border border-sky-400/80 bg-sky-600/85 px-5 py-2 text-sm font-bold text-white transition hover:bg-sky-500 cursor-pointer"
              >
                <RotateCcw className="h-4 w-4" />
                重置比赛
              </button>
            ) : isMultiplayer && !canManageRoom ? (
              <div
                data-settlement-wait-host
                className="rounded-[4px] border border-amber-400/45 bg-amber-950/45 px-4 py-1.5 text-[13px] font-semibold text-amber-200"
              >
                等待房主重置比赛
              </div>
            ) : null}
            <div
              data-settlement-esc-hint
              className="text-center text-[12px] font-semibold tracking-wide text-slate-400"
            >
              按下 ESC 关闭该面板
            </div>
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

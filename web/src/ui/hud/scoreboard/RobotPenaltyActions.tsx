import { useState } from 'react';
import { SENTRY_CARD_CUT_SECONDS, YELLOW_CARD_SCREEN_SECONDS, isSentryId } from '@/sim/referee/RuleSet2027';
import type { ArenaHudRootProps } from '../hudTypes';
import type { RosterSlotMeta } from '../hudUtils';

interface RobotPenaltyActionsProps {
  meta: RosterSlotMeta;
  ejected: boolean;
  yellowCards: number;
  onRefereeAction?: ArenaHudRootProps['onRefereeAction'];
  onClose: () => void;
}

export function RobotPenaltyActions({ meta, ejected, yellowCards, onRefereeAction, onClose }: RobotPenaltyActionsProps) {
  const [confirming, setConfirming] = useState(false);
  const { robotId, shortCode } = meta;
  const sentry = isSentryId(robotId);
  const yellowEffect = sentry
    ? `底盘断电 ${SENTRY_CARD_CUT_SECONDS}s`
    : `界面遮挡 ${YELLOW_CARD_SCREEN_SECONDS}s`;
  const issueYellow = () => {
    if (!ejected) onRefereeAction?.('yellow-card', robotId);
  };

  return (
    <div className="mt-2 grid grid-cols-3 gap-1.5 border-t border-[#22344D] pt-2">
      {confirming && !ejected ? (
        <>
          <span className="self-center text-center text-[11px] font-bold text-rose-200">罚下 {shortCode}？</span>
          <button
            type="button" data-action="cancel-red-card"
            onClick={() => setConfirming(false)}
            className="rounded-[3px] bg-slate-700 py-1 text-[10.5px] font-bold text-white hover:brightness-110"
          >
            取消
          </button>
          <button
            type="button" data-action="confirm-red-card"
            onClick={() => {
              onRefereeAction?.('red-card', robotId);
              onClose();
            }}
            className="rounded-[3px] bg-[#E03B34] py-1 text-[10.5px] font-bold text-white hover:brightness-110"
          >
            确认罚下
          </button>
        </>
      ) : (
        <>
          <button
            type="button" data-action="yellow-card" disabled={ejected} title={yellowEffect}
            onClick={issueYellow}
            onContextMenu={(event) => {
              event.preventDefault();
              event.stopPropagation();
              issueYellow();
            }}
            className="rounded-[3px] border border-[#8F6A2E] bg-[#5C431C] py-1 text-[10.5px] font-bold text-[#E8C37D] hover:brightness-110 disabled:opacity-40"
          >
            {yellowCards > 0 ? `黄牌 (${yellowCards}/3)` : sentry
              ? `黄牌断电 ${SENTRY_CARD_CUT_SECONDS}s` : `黄牌 ${YELLOW_CARD_SCREEN_SECONDS}s`}
          </button>
          <button
            type="button" data-action="red-card" disabled={ejected}
            onClick={() => setConfirming(true)}
            className="rounded-[3px] bg-[#E03B34] py-1 text-[10.5px] font-bold text-white hover:brightness-110 disabled:opacity-40"
          >
            红牌罚下
          </button>
          <button
            type="button" data-action="revive"
            onClick={() => onRefereeAction?.('revive', robotId)}
            className="rounded-[3px] bg-[#F2F5F8] py-1 text-[10.5px] font-bold text-[#151922] hover:brightness-95"
          >
            复活
          </button>
        </>
      )}
    </div>
  );
}

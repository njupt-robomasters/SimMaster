import { useState } from 'react';
import { useI18n } from '@/i18n';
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
  const { t } = useI18n();
  const [confirming, setConfirming] = useState(false);
  const { robotId, shortCode } = meta;
  const sentry = isSentryId(robotId);
  const yellowEffect = sentry
    ? t('web.penalty.sentryCutTooltip', SENTRY_CARD_CUT_SECONDS)
    : t('web.penalty.screenMaskTooltip', YELLOW_CARD_SCREEN_SECONDS);
  const issueYellow = () => {
    if (!ejected) onRefereeAction?.('yellow-card', robotId);
  };

  return (
    <div className="mt-2 grid grid-cols-3 gap-1.5 border-t border-[#22344D] pt-2">
      {confirming && !ejected ? (
        <>
          <span className="self-center text-center text-[11px] font-bold text-rose-200">{t('web.penalty.ejectConfirmPrompt', shortCode)}</span>
          <button
            type="button" data-action="cancel-red-card"
            onClick={() => setConfirming(false)}
            className="rounded-[3px] bg-slate-700 py-1 text-[10.5px] font-bold text-white hover:brightness-110"
          >
            {t('web.common.cancel')}
          </button>
          <button
            type="button" data-action="confirm-red-card"
            onClick={() => {
              onRefereeAction?.('red-card', robotId);
              onClose();
            }}
            className="rounded-[3px] bg-[#E03B34] py-1 text-[10.5px] font-bold text-white hover:brightness-110"
          >
            {t('web.penalty.confirmEject')}
          </button>
        </>
      ) : (
        <>
          <button
            type="button" data-action="yellow-card" disabled={ejected} title={yellowEffect}
            onClick={issueYellow}
            className="rounded-[3px] border border-[#8F6A2E] bg-[#5C431C] py-1 text-[10.5px] font-bold text-[#E8C37D] hover:brightness-110 disabled:opacity-40"
          >
            {yellowCards > 0
              ? t('web.penalty.yellowCount', yellowCards)
              : sentry
                ? t('web.penalty.yellowCutBtn', SENTRY_CARD_CUT_SECONDS)
                : t('web.penalty.yellowMaskBtn', YELLOW_CARD_SCREEN_SECONDS)}
          </button>
          <button
            type="button" data-action="red-card" disabled={ejected}
            onClick={() => setConfirming(true)}
            className="rounded-[3px] bg-[#E03B34] py-1 text-[10.5px] font-bold text-white hover:brightness-110 disabled:opacity-40"
          >
            {t('web.penalty.redCardBtn')}
          </button>
          <button
            type="button" data-action="revive"
            onClick={() => onRefereeAction?.('revive', robotId)}
            className="rounded-[3px] bg-[#F2F5F8] py-1 text-[10.5px] font-bold text-[#151922] hover:brightness-95"
          >
            {t('web.penalty.reviveBtn')}
          </button>
        </>
      )}
    </div>
  );
}

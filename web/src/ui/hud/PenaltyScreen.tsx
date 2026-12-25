import React from 'react';
import type { PenaltyScreenState } from './hudTypes';

export interface PenaltyScreenProps {
  penalty: PenaltyScreenState | null;
}

/**
 * 1:1 port of `MainWindow.axaml` `PenaltyScreen`:
 * - Official RoboMaster 5-second Yellow Card full-screen black/red radial warning screen
 *   with centered crimson gradient banner, 4 amber bracket ticks, skewed yellow card emblem,
 *   offender violation title, and shield countdown.
 * - Also renders the official Red Card ejection notice banner when a robot is ejected.
 */
export function PenaltyScreen({ penalty }: PenaltyScreenProps) {
  if (!penalty) return null;

  const isRedCard = penalty.kind === 'red';
  const isBlueOffender =
    /^B\d/i.test(penalty.offenderLabel.trim()) || penalty.robotName.trim().startsWith('蓝');
  const offenderTitleColor = isBlueOffender ? '#26A8FF' : '#FF4236';
  const offenderTitleShadow = isBlueOffender
    ? '0 0 20px rgba(38, 168, 255, 0.55)'
    : '0 0 20px rgba(255, 66, 54, 0.55)';
  const remainingCeil = Math.max(0, Math.ceil(penalty.remainingSeconds));
  const detailText = isRedCard
    ? `${penalty.robotName} 已被红牌罚下，本局无法继续上场`
    : `${penalty.robotName}，扣血 ${penalty.penaltyPercent}%，视野屏蔽倒计时 ${Math.max(0, penalty.remainingSeconds).toFixed(1)}s（${remainingCeil}s 后解除界面遮挡）`;

  return (
    <div
      className="pointer-events-none fixed inset-0 z-[45] flex items-center justify-center"
      style={{
        background:
          'radial-gradient(ellipse 69% 69% at 50% 50%, #040305 0%, #0D0405 63%, #560C09 93%, #AA2410 100%)',
      }}
      data-penalty-screen={penalty.kind}
      data-offender-team={isBlueOffender ? 'blue' : 'red'}
      role="alert"
    >
      <div className="flex w-full max-w-[1600px] flex-col items-center px-6">
        {/* Top Violation Headline (matching PenaltyTitle Margin="0,0,0,282") */}
        <div
          className="mb-12 text-center text-[32px] font-black tracking-wide sm:text-[42px]"
          style={{
            color: offenderTitleColor,
            textShadow: offenderTitleShadow,
          }}
        >
          {isRedCard ? `${penalty.offenderLabel} 红牌罚下` : `${penalty.offenderLabel} 违规`}
        </div>

        {/* Center 584x138 Crimson Warning Plaque */}
        <div
          className="relative flex h-[138px] w-full max-w-[584px] flex-col items-center justify-center px-6"
          style={{
            background:
              'linear-gradient(90deg, #A81A0D 0%, #310908 22%, #130609 50%, #310908 78%, #A81A0D 100%)',
            borderTop: '1px solid #DE3524',
            borderBottom: '1px solid #DE3524',
            borderLeft: '2px solid #DE3524',
            borderRight: '2px solid #DE3524',
            boxShadow: '0 0 28px 0 rgba(237, 37, 21, 0.50)',
          }}
        >
          {/* Four #FFB154 Vertical Edge Ticks (exact Path M0,22 V58 M0,80 V116 M584,22 V58 M584,80 V116) */}
          <span
            className="absolute left-[-2px] top-[22px] h-[36px] w-[5px]"
            style={{ background: '#FFB154' }}
          />
          <span
            className="absolute left-[-2px] top-[80px] h-[36px] w-[5px]"
            style={{ background: '#FFB154' }}
          />
          <span
            className="absolute right-[-2px] top-[22px] h-[36px] w-[5px]"
            style={{ background: '#FFB154' }}
          />
          <span
            className="absolute right-[-2px] top-[80px] h-[36px] w-[5px]"
            style={{ background: '#FFB154' }}
          />

          <div className="flex items-center justify-center gap-3">
            {/* Skewed Chamfered Card Icon (Yellow #FFD04D or Red #FF3B42) */}
            <svg width="26" height="31" viewBox="0 0 24 29" style={{ transform: 'skewX(-9deg)' }}>
              <path
                d="M5,0 H24 V29 H0 V5 Z"
                fill={isRedCard ? '#FF3B42' : '#FFD04D'}
              />
            </svg>
            <span className="text-[28px] font-black tracking-wider text-[#FFF5E6] sm:text-[30px]">
              {isRedCard ? '红牌罚下' : '黄牌警告'}
            </span>
          </div>

          <div className="mt-2.5 text-center text-[16px] font-semibold text-[#FFE8DE] sm:text-[19px]">
            {detailText}
          </div>
        </div>
      </div>
    </div>
  );
}

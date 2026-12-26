import React from 'react';
import type { PenaltyScreenState } from './hudTypes';

export interface PenaltyScreenProps {
  penalty: PenaltyScreenState | null;
}

/**
 * Formats concise Yellow Card shield countdown copy (single source of truth for easy wording adjustments).
 */
export function formatYellowCardCountdownText(remainingSeconds: number): string {
  const remainingCeil = Math.max(0, Math.ceil(remainingSeconds));
  return `${remainingCeil} 秒后解除遮挡`;
}

/**
 * Viewport-only 5-second Yellow Card warning shield:
 * - Covers strictly the 3D / FPV video viewport layer (`z-[8]`, `pointer-events-none`) so ALL HUD
 *   panels, top scoreboard, robot right-click referee menu, referee/props console, minimap, and
 *   P/ESC modals render cleanly & clickably on top.
 * - Renders `null` for Red Card (`penalty.kind === 'red'`): Red Card ejects without obscuring vision.
 */
export function PenaltyScreen({ penalty }: PenaltyScreenProps) {
  if (!penalty || penalty.kind === 'red') return null;

  const isBlueOffender =
    /^B\d/i.test(penalty.offenderLabel.trim()) || penalty.robotName.trim().startsWith('蓝');
  const offenderTitleColor = isBlueOffender ? '#26A8FF' : '#FF4236';
  const offenderTitleShadow = isBlueOffender
    ? '0 0 20px rgba(38, 168, 255, 0.55)'
    : '0 0 20px rgba(255, 66, 54, 0.55)';
  const detailText = formatYellowCardCountdownText(penalty.remainingSeconds);

  return (
    <div
      className="pointer-events-none fixed inset-0 z-[8] flex items-center justify-center"
      style={{
        background:
          'radial-gradient(ellipse 69% 69% at 50% 50%, #040305 0%, #0D0405 63%, #560C09 93%, #AA2410 100%)',
      }}
      data-penalty-screen={penalty.kind}
      data-offender-team={isBlueOffender ? 'blue' : 'red'}
      role="alert"
    >
      <div className="flex w-full max-w-[1600px] flex-col items-center px-6">
        {/* Top Violation Headline */}
        <div
          className="mb-12 text-center text-[32px] font-black tracking-wide sm:text-[42px]"
          style={{
            color: offenderTitleColor,
            textShadow: offenderTitleShadow,
          }}
        >
          {`${penalty.offenderLabel} 违规`}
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
          {/* Four #FFB154 Vertical Edge Ticks */}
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
            {/* Skewed Chamfered Yellow Card Icon (#FFD04D) */}
            <svg width="26" height="31" viewBox="0 0 24 29" style={{ transform: 'skewX(-9deg)' }}>
              <path
                d="M5,0 H24 V29 H0 V5 Z"
                fill="#FFD04D"
              />
            </svg>
            <span className="text-[28px] font-black tracking-wider text-[#FFF5E6] sm:text-[30px]">
              黄牌警告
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
